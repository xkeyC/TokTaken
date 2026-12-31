import { encode, expectedIds } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { access, appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
  REALTIME_HTTP_INGEST_PATH,
  REALTIME_MAX_REQUESTS_PER_BATCH,
  REALTIME_WS_INGEST_PATH,
  type TelemetryIngestWsClientMessage,
  type TelemetryIngestWsServerMessage,
  type TelemetryRealtimeIngestInput,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  DiskSpoolStore, prepareRealtime, loadReporterConfig, TelemetryReporter, createReporterLogger, type ReporterPaths,
  FileCursorStore,
  FileRealtimeCursorStore,
  readIncrementalJsonlLines,
  RelayClient,
  RelayServer,
  REPORTER_VERSION,
  resolveRelaySocketPath,
  resolveReporterPaths,
  updateStoredConfig,
  upsertUpstreamConfig,
  UpstreamWsIngestClient,
} from '../src/index.js'

async function pulse(paths: ReporterPaths, client: RelayClient, batches: TelemetryRealtimeIngestInput[], spec?: Parameters<RelayClient['sendRealtime']>[1]) {
  const config = await loadReporterConfig({ paths, env: {} })
  return client.sendRealtime(await prepareRealtime(config, batches.map((batch) => ({ ...batch, sessionId: 'test' }))), spec)
}

async function queue(paths: ReporterPaths, spool: DiskSpoolStore, turn: TelemetryTurnIngestInput) {
  const config = await loadReporterConfig({ paths, env: {} })
  const reporter = new TelemetryReporter({ config, spool, logger: createReporterLogger() })
  await reporter.enqueueTurns([turn])
}

function sampleTurn(turnId: string): TelemetryTurnIngestInput {
  return {
    sessionId: 'sess-relay-1',
    turnId,
    harness: 'claude-code',
    projectKey: 'TokTaken',
    status: 'completed',
    startedAt: '2026-12-28T00:00:00.000Z',
    endedAt: '2026-12-28T00:00:03.000Z',
    durationMs: 3000,
    requests: [
      {
        requestId: `${turnId}:req:0`,
        sequence: 0,
        model: 'claude-opus-4-6',
        provider: 'anthropic',
        type: 'main',
        status: 'ok',
        durationMs: 3000,
        usage: {
          inputTokens: 400,
          outputTokens: 120,
          cacheReadTokens: 1000,
        },
      },
    ],
  }
}

interface MockIngestServerOptions {
  expectedDeviceKeys?: ReadonlySet<string>
  disableWebSocket?: boolean
  wsUpgradeStatus?: number
  failTurnsRetryable?: boolean
  ignorePings?: boolean
}

async function startMockIngestServer(options: MockIngestServerOptions = {}) {
  let wsUpgrades = 0
  let wsConnections = 0
  let pingFrames = 0
  let pingJsonMessages = 0
  const upgradeHeaders: Array<{
    auth: string | undefined
    userAgent: string | undefined
    clientVersion: string | string[] | undefined
  }> = []
  const wsRealtimePayloads: TelemetryRealtimeIngestInput[] = []
  const wsTurnBatches: TelemetryTurnIngestInput[][] = []
  const httpRealtimePayloads: TelemetryRealtimeIngestInput[] = []
  const httpTurnBatches: TelemetryTurnIngestInput[][] = []
  const activeWsClients = new Set<WebSocket>()

  let failTurnsRetryable = Boolean(options.failTurnsRetryable)
  let ignorePings = Boolean(options.ignorePings)

  const wss = new WebSocketServer({ noServer: true })

  wss.on('connection', (ws) => {
    wsConnections += 1
    activeWsClients.add(ws)

    ws.on('ping', () => {
      pingFrames += 1
    })

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as TelemetryIngestWsClientMessage
      if (msg.type === 'ping') {
        pingJsonMessages += 1
        if (!ignorePings) {
          const pong: TelemetryIngestWsServerMessage = {
            type: 'pong',
            ...(msg.ts !== undefined ? { ts: msg.ts } : {}),
          }
          ws.send(JSON.stringify(pong))
        }
        return
      }

      if (msg.type === 'realtime') {
        wsRealtimePayloads.push(msg.payload)
        if (msg.seq !== undefined) {
          const ack: TelemetryIngestWsServerMessage = {
            type: 'realtime_ack',
            seq: msg.seq,
            acceptedRequests: msg.payload.requests.length,
          }
          ws.send(JSON.stringify(ack))
        }
        return
      }

      if (msg.type === 'turns') {
        wsTurnBatches.push(msg.turns)
        if (failTurnsRetryable) {
          const errMsg: TelemetryIngestWsServerMessage = {
            type: 'turns_error',
            seq: msg.seq,
            code: 'E_UPSTREAM_BUSY',
            message: 'Temporary overload',
            retryable: true,
          }
          ws.send(JSON.stringify(errMsg))
          return
        }

        const ack: TelemetryIngestWsServerMessage = {
          type: 'turns_ack',
          seq: msg.seq,
          data: {
            totalTurns: msg.turns.length,
            acceptedTurns: msg.turns.length,
            duplicateTurns: 0,
            acceptedRequests: msg.turns.reduce((sum, t) => sum + t.requests.length, 0),
            driver: 'postgres',
            results: msg.turns.map((t) => ({
              turnId: t.turnId,
              sessionId: t.sessionId,
              deviceId: 'dev_ws',
              acceptedRequests: t.requests.length,
              duplicate: false,
              driver: 'postgres',
            })),
          },
        }
        ws.send(JSON.stringify(ack))
      }
    })

    ws.on('close', () => {
      activeWsClients.delete(ws)
    })
  })

  const httpServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization
    const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
    if (options.expectedDeviceKeys && !options.expectedDeviceKeys.has(token)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: { code: 'E_UNAUTHORIZED', message: 'Bad key' },
        })
      )
      return
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const body = Buffer.concat(chunks)
    const rawBody = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString('utf8')

    if (req.method === 'POST' && req.url === REALTIME_HTTP_INGEST_PATH) {
      httpRealtimePayloads.push(JSON.parse(rawBody) as TelemetryRealtimeIngestInput)
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'POST' && req.url === '/api/v1/ingest/turns/batch') {
      const parsed = JSON.parse(rawBody) as {
        turns: TelemetryTurnIngestInput[]
      }
      httpTurnBatches.push(parsed.turns)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: {
            totalTurns: parsed.turns.length,
            acceptedTurns: parsed.turns.length,
            duplicateTurns: 0,
            acceptedRequests: parsed.turns.reduce((s, t) => s + t.requests.length, 0),
            driver: 'postgres',
            results: parsed.turns.map((t) => ({
              turnId: t.turnId,
              sessionId: t.sessionId,
              deviceId: 'dev_http',
              acceptedRequests: t.requests.length,
              duplicate: false,
              driver: 'postgres',
            })),
          },
        })
      )
      return
    }

    if (req.method === 'POST' && req.url === '/api/v1/ingest/turns') {
      const single = JSON.parse(rawBody) as TelemetryTurnIngestInput
      httpTurnBatches.push([single])
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: {
            turnId: single.turnId,
            sessionId: single.sessionId,
            deviceId: 'dev_http',
            acceptedRequests: single.requests.length,
            duplicate: false,
            driver: 'postgres',
          },
        })
      )
      return
    }

    res.writeHead(404)
    res.end()
  })

  httpServer.on('upgrade', (req, socket, head) => {
    wsUpgrades += 1
    upgradeHeaders.push({
      auth: req.headers.authorization,
      userAgent: req.headers['user-agent'],
      clientVersion: req.headers['x-toktaken-client-version'],
    })

    if (options.disableWebSocket || req.url !== REALTIME_WS_INGEST_PATH) {
      const status = options.wsUpgradeStatus ?? 404
      socket.write(`HTTP/1.1 ${status} Not Supported\r\nConnection: close\r\n\r\n`)
      socket.destroy()
      return
    }

    const auth = req.headers.authorization
    const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
    if (options.expectedDeviceKeys && !options.expectedDeviceKeys.has(token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (ignorePings) {
        // Disable automatic protocol-level pong replies from `ws` when simulating a dead CDN tunnel.
        ;(ws as unknown as { pong: () => void }).pong = () => {}
      }
      wss.emit('connection', ws, req)
    })
  })

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (httpServer.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl,
    get wsUpgrades() {
      return wsUpgrades
    },
    get wsConnections() {
      return wsConnections
    },
    get pingFrames() {
      return pingFrames
    },
    get pingJsonMessages() {
      return pingJsonMessages
    },
    setFailTurnsRetryable(next: boolean) {
      failTurnsRetryable = next
    },
    setIgnorePings(next: boolean) {
      ignorePings = next
      for (const client of activeWsClients) {
        if (next) {
          ;(client as unknown as { pong: () => void }).pong = () => {}
        }
      }
    },
    upgradeHeaders,
    wsRealtimePayloads,
    wsTurnBatches,
    httpRealtimePayloads,
    httpTurnBatches,
    async close() {
      for (const ws of activeWsClients) {
        ws.terminate()
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}

function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await predicate()) {
          resolve()
          return
        }
      } catch (err) {
        reject(err)
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition not met within ${timeoutMs}ms`))
        return
      }
      setTimeout(tick, stepMs)
    }
    void tick()
  })
}

describe('resolveRelaySocketPath & readIncrementalJsonlLines', () => {
  it('Shortens >90-byte Unix sun_path into os.tmpdir() and uses named pipes on Windows', () => {
    const shortUnix = resolveRelaySocketPath('/tmp/tt-short', 'linux')
    assert.equal(shortUnix, '/tmp/tt-short/relay.sock')

    const deepDir = `/tmp/${'very-deep-nested-directory-segment/'.repeat(4)}state`
    const shortenedUnix = resolveRelaySocketPath(deepDir, 'darwin')
    assert.ok(Buffer.byteLength(shortenedUnix, 'utf8') <= 100)
    assert.match(shortenedUnix, /tt-relay-[0-9a-f]{16}\.sock$/)
    assert.equal(shortenedUnix, resolveRelaySocketPath(deepDir, 'darwin'))

    const winPipe = resolveRelaySocketPath('C:\\Users\\alice\\AppData\\Local\\toktaken', 'win32')
    assert.match(winPipe, /^\\\\\.\\pipe\\toktaken-relay-[0-9a-f]{16}$/)
  })

  it('reads appended JSONL bytes incrementally, holds partial trailing lines, and resets on truncation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-inc-jsonl-'))
    try {
      const jsonlFile = path.join(tmpDir, 'transcript.jsonl')
      const rtStore = new FileRealtimeCursorStore(path.join(tmpDir, 'rt-cursors'))
      const turnCursorStore = new FileCursorStore(path.join(tmpDir, 'turn-cursors'))

      await turnCursorStore.setSessions('claude-code', [
        {
          sessionId: 's1',
          lastStepIndex: 3,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ])

      // 1. Write 1 complete line + 1 incomplete trailing line (no '\n').
      await writeFile(jsonlFile, '{"step":1}\n{"step":2,"partial":', 'utf8')

      const first = await readIncrementalJsonlLines(jsonlFile, null)
      assert.deepEqual(first.lines, ['{"step":1}'])
      await rtStore.setMany('claude-code', [
        {
          key: 's1',
          byteOffset: first.nextByteOffset,
          updatedAt: new Date().toISOString(),
        },
      ])

      // Re-reading before partial line finishes yields 0 lines and keeps offset unchanged.
      const cursor1 = await rtStore.get('claude-code', 's1')
      const mid = await readIncrementalJsonlLines(jsonlFile, cursor1)
      assert.deepEqual(mid.lines, [])
      assert.equal(mid.nextByteOffset, first.nextByteOffset)

      // 2. Finish line 2 and append line 3 -> reads line 2 cleanly without corruption!
      await appendFile(jsonlFile, 'true}\n{"step":3}\n', 'utf8')
      const second = await readIncrementalJsonlLines(jsonlFile, cursor1)
      assert.deepEqual(second.lines, ['{"step":2,"partial":true}', '{"step":3}'])

      await rtStore.setMany('claude-code', [
        {
          key: 's1',
          byteOffset: second.nextByteOffset,
          updatedAt: new Date().toISOString(),
        },
      ])

      // 3. Truncate/replace file with smaller content -> automatically resets offset to 0.
      await writeFile(jsonlFile, '{"reset":true}\n', 'utf8')
      const cursor2 = await rtStore.get('claude-code', 's1')
      const afterTruncate = await readIncrementalJsonlLines(jsonlFile, cursor2)
      assert.deepEqual(afterTruncate.lines, ['{"reset":true}'])

      // Durable turn SessionCursor remained 100% isolated.
      const durable = await turnCursorStore.getSession('claude-code', 's1')
      assert.equal(durable?.lastStepIndex, 3)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('RelayServer, RelayClient & UpstreamWsIngestClient', () => {
  it('answers IPC stop promptly and closes half-open clients without waiting for net.Server.close', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-stop-ipc-'))
    const paths = resolveReporterPaths({
      env: {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      },
    })
    const relay = new RelayServer({
      paths,
      env: {},
      idleTimeoutMs: 60_000,
      socketCloseGraceMs: 50,
    })
    try {
      await relay.start()
      const idleSocket = net.createConnection(paths.relaySocketPath)
      await new Promise<void>((resolve, reject) => {
        idleSocket.once('connect', resolve)
        idleSocket.once('error', reject)
      })

      const beganAt = Date.now()
      const stopResponse = await new RelayClient({
        socketPath: paths.relaySocketPath,
      }).stop(500)
      assert.equal(stopResponse, true)
      await relay.waitUntilStopped()
      assert.ok(Date.now() - beganAt < 1_000)
      await assert.rejects(access(paths.relaySocketPath))
      assert.equal(idleSocket.destroyed, true)
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('makes repeated and concurrent IPC stop requests idempotent', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-stop-duplicates-'))
    const paths = resolveReporterPaths({
      env: {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      },
    })
    const relay = new RelayServer({ paths, env: {}, idleTimeoutMs: 60_000 })
    try {
      await relay.start()
      const sockets = [net.createConnection(paths.relaySocketPath), net.createConnection(paths.relaySocketPath)]
      await Promise.all(
        sockets.map(
          (socket) =>
            new Promise<void>((resolve, reject) => {
              socket.once('connect', resolve)
              socket.once('error', reject)
            })
        )
      )
      const readStopReply = (socket: net.Socket) =>
        new Promise<boolean>((resolve, reject) => {
          socket.setEncoding('utf8')
          let data = ''
          socket.on('data', (chunk: string) => {
            data += chunk
            const idx = data.indexOf('\n')
            if (idx >= 0) {
              try {
                resolve((JSON.parse(data.slice(0, idx)) as { ok?: boolean }).ok === true)
              } catch (error) {
                reject(error)
              }
            }
          })
          socket.write('{"type":"stop"}\n')
        })
      const replies = await Promise.all(sockets.map(readStopReply))
      await Promise.all([relay.stop('manual'), relay.stop('signal')])
      await relay.waitUntilStopped()
      assert.deepEqual(replies, [true, true])
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('stops on a signal with an idle IPC client still connected', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-stop-signal-'))
    const paths = resolveReporterPaths({
      env: {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      },
    })
    const relay = new RelayServer({ paths, env: {}, idleTimeoutMs: 60_000 })
    try {
      await relay.start()
      const socket = net.createConnection(paths.relaySocketPath)
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })
      await relay.stop('signal')
      await relay.waitUntilStopped()
      assert.equal(socket.destroyed, true)
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('bounds a stalled spool drain and leaves unconfirmed durable turns on disk', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-stop-drain-'))
    const paths = resolveReporterPaths({
      env: {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      },
    })
    await updateStoredConfig(
      {
        apiUrl: 'http://127.0.0.1:1',
        deviceKey: 'tt_dev_stalled_drain',
        timeoutMs: 250,
      },
      paths
    )
    const spool = new DiskSpoolStore({
      spoolDir: paths.spoolDir,
      deadLetterDir: paths.deadLetterDir,
    })
    await queue(paths, spool, sampleTurn('stop:durable:pending'))
    const relay = new RelayServer({
      paths,
      env: {},
      idleTimeoutMs: 60_000,
      stopDrainTimeoutMs: 30,
      fetchImpl: ((_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true })
        })) as typeof fetch,
    })
    try {
      await relay.start()
      const idleSocket = net.createConnection(paths.relaySocketPath)
      await new Promise<void>((resolve, reject) => {
        idleSocket.once('connect', resolve)
        idleSocket.once('error', reject)
      })
      const client = new RelayClient({ socketPath: paths.relaySocketPath })
      const scheduled = await client.requestFlush({ wait: false })
      assert.equal(scheduled.scheduled, true)
      await new Promise((resolve) => setTimeout(resolve, 10))

      const beganAt = Date.now()
      await relay.stop('manual')
      await relay.waitUntilStopped()
      assert.ok(Date.now() - beganAt < 800)
      assert.equal(await spool.count(), 1)
      assert.equal((await spool.list())[0]?.payload.turnId, (await expectedIds(paths))('stop:durable:pending'))
      assert.equal(idleSocket.destroyed, true)
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-stops after idle with an upstream socket open and preserves queued durable turns', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-stop-idle-'))
    const upstream = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_idle_stop']),
    })
    const paths = resolveReporterPaths({
      env: {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      },
    })
    await updateStoredConfig({ apiUrl: upstream.baseUrl, deviceKey: 'tt_dev_idle_stop' }, paths)
    const spool = new DiskSpoolStore({
      spoolDir: paths.spoolDir,
      deadLetterDir: paths.deadLetterDir,
    })
    await queue(paths, spool, sampleTurn('idle:durable:pending'))
    const relay = new RelayServer({
      paths,
      env: {},
      coalesceMs: 10,
      idleTimeoutMs: 100,
    })
    try {
      await relay.start()
      const idleSocket = net.createConnection(paths.relaySocketPath)
      await new Promise<void>((resolve, reject) => {
        idleSocket.once('connect', resolve)
        idleSocket.once('error', reject)
      })
      const client = new RelayClient({ socketPath: paths.relaySocketPath })
      assert.equal(
        await pulse(paths, client, [
          {
            harness: 'codex',
            requests: [
              {
                requestId: 'idle:r1',
                model: 'gpt-5.4',
                inputTokens: 4,
                outputTokens: 2,
              },
            ],
          },
        ]),
        true
      )
      await waitFor(() => upstream.wsRealtimePayloads.length === 1)
      await waitFor(() => upstream.wsConnections === 1)

      await relay.waitUntilStopped()
      assert.ok(upstream.wsConnections >= 1)
      assert.equal(idleSocket.destroyed, true)
      assert.equal(await spool.count(), 1)
      assert.equal((await spool.list())[0]?.payload.turnId, (await expectedIds(paths))('idle:durable:pending'))
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await upstream.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('multiplexes coalesced/chunked realtime pulses and serialized spool flushes over 1 persistent WebSocket', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), `toktaken-relay-mux-${'deep-'.repeat(16)}`))
    const mockServer = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_ws_mux_key_123456']),
    })
    let relay: RelayServer | null = null

    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      // Verify deep temp path triggered sun_path shortening automatically!
      assert.ok(Buffer.byteLength(paths.relaySocketPath, 'utf8') <= 100)

      await updateStoredConfig({ apiUrl: mockServer.baseUrl, deviceKey: 'tt_dev_ws_mux_key_123456' }, paths)

      relay = new RelayServer({
        paths,
        env: {},
        coalesceMs: 50,
        idleTimeoutMs: 60_000,
      })
      const started = await relay.start()
      assert.equal(started.status, 'started')

      // Singleton probe prevents a second RelayServer from clobbering the live socket.
      const duplicateRelay = new RelayServer({ paths, env: {} })
      const dupStart = await duplicateRelay.start()
      assert.equal(dupStart.status, 'already_running')
      assert.equal(dupStart.pid, process.pid)

      const client = new RelayClient({ socketPath: paths.relaySocketPath })
      const ping1 = await client.ping()
      assert.equal(ping1?.ok, true)
      assert.equal(ping1?.pid, process.pid)

      // Send 2 rapid realtime pulses with overlapping `req-1` (latest wins) plus >100 items to verify chunking.
      const bulkItems = Array.from({ length: 105 }, (_, i) => ({
        requestId: `sess:req-${i + 1}`,
        model: 'claude-opus-4-6',
        inputTokens: 10 + i,
        outputTokens: 5,
      }))

      assert.equal(
        await pulse(paths, client, [
          {
            harness: 'claude-code',
            projectKey: 'TokTaken',
            requests: [
              {
                requestId: 'sess:req-1',
                model: 'claude-opus-4-6',
                inputTokens: 5,
                outputTokens: 1,
              },
            ],
          },
        ]),
        true
      )
      assert.equal(
        await pulse(paths, client, [
          {
            harness: 'claude-code',
            projectKey: 'TokTaken',
            requests: bulkItems, // overwrites sess:req-1 with inputTokens=10, outputTokens=5
          },
        ]),
        true
      )

      await waitFor(() => mockServer.wsRealtimePayloads.length === 2)
      assert.equal(mockServer.wsRealtimePayloads[0]?.requests.length, REALTIME_MAX_REQUESTS_PER_BATCH)
      assert.equal(mockServer.wsRealtimePayloads[1]?.requests.length, 5)
      assert.equal(mockServer.wsRealtimePayloads[0]?.requests[0]?.requestId, (await expectedIds(paths))('sess:req-1', 'test'))
      assert.equal(mockServer.wsRealtimePayloads[0]?.requests[0]?.inputTokens, 10)

      // Enqueue 2 durable turns in DiskSpoolStore and trigger concurrent flushes through RelayClient.
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      await queue(paths, spool, sampleTurn('mux:turn:1'))
      await queue(paths, spool, sampleTurn('mux:turn:2'))

      const [asyncFlush, syncFlush] = await Promise.all([
        client.requestFlush({ wait: false }),
        client.requestFlush({ wait: true }),
      ])
      assert.equal(asyncFlush.viaRelay, true)
      assert.equal(asyncFlush.scheduled, true)
      assert.equal(syncFlush.viaRelay, true)
      assert.equal(await spool.count(), 0)
      assert.equal(mockServer.wsTurnBatches.flat().length, 2)

      // CRITICAL: Both realtime micro-batches AND turn spool batches shared 1 single WS Upgrade!
      assert.equal(mockServer.wsUpgrades, 1)
      assert.equal(mockServer.wsConnections, 1)
      assert.equal(mockServer.upgradeHeaders[0]?.auth, 'Bearer tt_dev_ws_mux_key_123456')
      assert.equal(mockServer.upgradeHeaders[0]?.userAgent, `toktaken-harness-relay/${REPORTER_VERSION}`)
      assert.equal(mockServer.upgradeHeaders[0]?.clientVersion, REPORTER_VERSION)
      assert.equal(mockServer.httpRealtimePayloads.length, 0)
      assert.equal(mockServer.httpTurnBatches.length, 0)

      // Stop drains a newly queued realtime micro-batch and a scheduled durable flush.
      await pulse(paths, client, [
        {
          harness: 'claude-code',
          projectKey: 'TokTaken',
          requests: [
            {
              requestId: 'shutdown:req:1',
              model: 'claude-opus-4-6',
              inputTokens: 7,
              outputTokens: 3,
            },
          ],
        },
      ])
      await queue(paths, spool, sampleTurn('mux:turn:3'))
      assert.equal((await client.requestFlush({ wait: false })).scheduled, true)

      assert.equal(await client.stop(), true)
      await relay.waitUntilStopped()
      relay = null
      assert.equal(await spool.count(), 0)
      assert.equal(mockServer.wsTurnBatches.flat().length, 3)
      const shutdown = (await expectedIds(paths))('shutdown:req:1', 'test')
      assert.equal(
        mockServer.wsRealtimePayloads
          .flatMap((batch) => batch.requests)
          .some((req) => req.requestId === shutdown),
        true
      )
    } finally {
      await relay?.stop()
      await mockServer.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('isolates multi-upstream failures and live-reloads config.json when credentials rotate', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-multi-'))
    const prodServer = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_prod_ok']),
    })
    const stagingServer = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_staging_rotated']),
    })
    let relay: RelayServer | null = null

    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })

      // Configure prod with valid key and staging with an expired/bad key initially.
      await updateStoredConfig({ apiUrl: prodServer.baseUrl, deviceKey: 'tt_dev_prod_ok' }, paths)
      await upsertUpstreamConfig(
        {
          name: 'staging',
          apiUrl: stagingServer.baseUrl,
          deviceKey: 'tt_dev_staging_bad',
        },
        paths
      )

      relay = new RelayServer({
        paths,
        env: {},
        coalesceMs: 30,
        configCheckIntervalMs: 10,
      })
      await relay.start()
      const client = new RelayClient({ socketPath: paths.relaySocketPath })

      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      await queue(paths, spool, sampleTurn('multi-ws:turn:1'))

      await pulse(paths, client, [
        {
          harness: 'codex-app',
          projectKey: 'Demo',
          requests: [
            {
              requestId: 'r1',
              model: 'gpt-5.4',
              inputTokens: 100,
              outputTokens: 25,
            },
          ],
        },
      ])
      await waitFor(() => prodServer.wsRealtimePayloads.length === 1)
      assert.equal(stagingServer.wsRealtimePayloads.length, 0)

      const firstFlush = await client.requestFlush({ wait: true })
      assert.equal(firstFlush.summary?.sent, 1) // prod delivered
      assert.equal(firstFlush.summary?.deferred, 1) // staging deferred on 401
      assert.equal(firstFlush.summary?.remaining, 1)

      // Rotate staging key on disk while RelayServer is running -> live config mtime reload recovers staging!
      await new Promise((r) => setTimeout(r, 25))
      await upsertUpstreamConfig(
        {
          name: 'staging',
          apiUrl: stagingServer.baseUrl,
          deviceKey: 'tt_dev_staging_rotated',
        },
        paths
      )

      const secondFlush = await client.requestFlush({ wait: true })
      assert.equal(secondFlush.summary?.sent, 1)
      assert.equal(secondFlush.summary?.remaining, 0)
      assert.equal(prodServer.wsTurnBatches.flat().length, 1) // prod NOT duplicated!
      assert.equal(stagingServer.wsTurnBatches.flat().length, 1)
    } finally {
      await relay?.stop()
      await prodServer.close()
      await stagingServer.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('falls back seamlessly to HTTP /api/v1/ingest/realtime and /turns/batch when WS Upgrade is blocked, and auto-exits on idle', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-http-fallback-'))
    const httpOnlyServer = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_http_fallback']),
      disableWebSocket: true,
      wsUpgradeStatus: 404,
    })
    let relay: RelayServer | null = null

    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      await updateStoredConfig({ apiUrl: httpOnlyServer.baseUrl, deviceKey: 'tt_dev_http_fallback' }, paths)

      relay = new RelayServer({
        paths,
        env: {},
        coalesceMs: 25,
        idleTimeoutMs: 120,
      })
      await relay.start()
      const client = new RelayClient({ socketPath: paths.relaySocketPath })

      await pulse(paths, client, [
        {
          harness: 'antigravity-cli',
          projectKey: 'TokTaken',
          requests: [
            {
              requestId: 'conv:step:1',
              model: 'gemini-4-neon',
              inputTokens: 300,
              outputTokens: 60,
            },
          ],
        },
      ])
      await waitFor(() => httpOnlyServer.httpRealtimePayloads.length === 1)
      assert.equal(httpOnlyServer.httpRealtimePayloads[0]?.requests[0]?.requestId, (await expectedIds(paths))('conv:step:1', 'test'))

      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      await queue(paths, spool, sampleTurn('http-fb:turn:1'))
      await queue(paths, spool, sampleTurn('http-fb:turn:2'))

      const flushed = await client.requestFlush({ wait: true })
      assert.equal(flushed.summary?.sent, 2)
      assert.equal(flushed.summary?.remaining, 0)
      assert.equal(httpOnlyServer.httpTurnBatches.flat().length, 2)

      // Wait for automatic idle shutdown (~120ms) and verify relay exits cleanly.
      await relay.waitUntilStopped()
      relay = null
      assert.equal(await client.ping(), null)
    } finally {
      await relay?.stop()
      await httpOnlyServer.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('sends keep-alive pings and terminates/reconnects when upstream pong times out', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-keepalive-'))
    const server = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_ka']),
    })
    let relay: RelayServer | null = null

    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      await updateStoredConfig({ apiUrl: server.baseUrl, deviceKey: 'tt_dev_ka' }, paths)

      relay = new RelayServer({
        paths,
        env: {},
        coalesceMs: 15,
        keepAliveIntervalMs: 40,
        keepAliveTimeoutMs: 25,
      })
      await relay.start()
      const client = new RelayClient({ socketPath: paths.relaySocketPath })

      await pulse(paths, client, [
        {
          harness: 'pi',
          requests: [
            {
              requestId: 'ka:1',
              model: 'gpt-5.4',
              inputTokens: 10,
              outputTokens: 5,
            },
          ],
        },
      ])
      await waitFor(() => server.wsConnections === 1 && server.pingFrames >= 1)
      assert.ok(server.pingJsonMessages >= 1)

      // Simulate silent network drop (ignore pings) -> client terminates and reconnects!
      server.setIgnorePings(true)
      await waitFor(() => server.wsConnections >= 2)
    } finally {
      await relay?.stop()
      await server.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-spawns detached `relay serve --quiet` via spawnSpec on ENOENT and retries connection', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-relay-autospawn-'))
    const server = await startMockIngestServer({
      expectedDeviceKeys: new Set(['tt_dev_autospawn']),
    })
    const state: { spawnedRelay: RelayServer | null } = { spawnedRelay: null }

    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      await updateStoredConfig({ apiUrl: server.baseUrl, deviceKey: 'tt_dev_autospawn' }, paths)

      const fakeCliPath = path.join(tmpDir, 'fake-cli.js')
      await writeFile(fakeCliPath, '// placeholder\n', 'utf8')

      const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = []
      const client = new RelayClient({
        socketPath: paths.relaySocketPath,
        spawnImpl: ((cmd: string, args?: readonly string[]) => {
          spawnCalls.push({ cmd, args: args ?? [] })
          // Simulate the spawned `relay serve --quiet` process starting asynchronously after 40ms.
          setTimeout(() => {
            const nextRelay = new RelayServer({
              paths,
              env: {},
              coalesceMs: 20,
            })
            state.spawnedRelay = nextRelay
            void nextRelay.start()
          }, 40)
          return {
            on: () => undefined,
            unref: () => undefined,
          } as unknown as ReturnType<typeof import('node:child_process').spawn>
        }) as typeof import('node:child_process').spawn,
      })

      const ok = await pulse(paths, client,
        [
          {
            harness: 'claude-code',
            projectKey: 'AutoSpawn',
            requests: [
              {
                requestId: 'as:1',
                model: 'claude-opus-4-6',
                inputTokens: 80,
                outputTokens: 20,
              },
            ],
          },
        ],
        {
          nodePath: process.execPath,
          cliEntryPath: fakeCliPath,
        }
      )

      assert.equal(ok, true)
      assert.equal(spawnCalls.length, 1)
      assert.deepEqual(spawnCalls[0]?.args, [fakeCliPath, 'relay', 'serve', '--quiet'])

      await waitFor(() => server.wsRealtimePayloads.length === 1)
      assert.equal(server.wsRealtimePayloads[0]?.requests[0]?.requestId, (await expectedIds(paths))('as:1', 'test'))

      assert.equal(await client.stop(), true)
      await state.spawnedRelay?.waitUntilStopped()
      state.spawnedRelay = null
    } finally {
      await state.spawnedRelay?.stop()
      await server.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

it('sends a turn larger than a WS frame via gzip HTTP and reuses the socket', async (t) => {
  const server = await startMockIngestServer()
  const client = new UpstreamWsIngestClient({
    apiUrl: server.baseUrl,
    deviceKey: 'tt_dev_synthetic',
  })
  t.after(async () => {
    await client.close()
    await server.close()
  })
  let turn = sampleTurn('long')
  const request = turn.requests[0]!
  turn.requests = Array.from({ length: 6000 }, (_, sequence) => ({
    ...request,
    model: '模'.repeat(100),
    requestId: 'id' + sequence,
    sequence,
  }))
  turn = encode(turn)
  assert.ok(Buffer.byteLength(JSON.stringify(turn)) > 2 * 1024 * 1024)
  assert.equal((await client.ingestTurn(turn)).acceptedRequests, 6000)
  const next = {
    ...turn,
    turnId: encode(sampleTurn('next')).turnId,
    requests: turn.requests.slice(0, 501),
  }
  assert.equal((await client.ingestTurn(next)).acceptedRequests, 501)
  assert.equal(server.wsConnections, 1)
  assert.deepEqual(server.wsTurnBatches, [[next]])
  assert.deepEqual(server.httpTurnBatches, [[turn]])
})
