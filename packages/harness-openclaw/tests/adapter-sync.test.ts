import { transformPulseToV2, transformTurnToV2, deriveWireId, upstreamMaskKey } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import zlib from 'node:zlib'
import {
  DiskSpoolStore,
  FileCursorStore,
  FileScanState,
  RelayClient,
  RelayServer,
  createReporterLogger,
  loadReporterConfig,
  resolveReporterPaths,
  writeStoredConfig,
} from '@toktaken/harness-core'
import type { TelemetryRealtimeIngestInput, TelemetryTurnIngestInput } from '@toktaken/shared'
import {
  OpenClawTelemetryCollector,
  createOpenClawAdapter,
  createOpenClawHookBridge,
  discoverOpenClawDataSources,
  extractTurnsFromOpenClawSession,
  readOpenClawSqliteSessions,
} from '../src/index.js'

const require = createRequire(import.meta.url)

interface DatabaseSyncCtor {
  new (location: string): {
    exec(sql: string): void
    prepare(sql: string): { run(...params: unknown[]): void }
    close(): void
  }
}

function getDatabaseSync(): DatabaseSyncCtor | null {
  try {
    return (require('node:sqlite') as { DatabaseSync: DatabaseSyncCtor }).DatabaseSync
  } catch {
    return null
  }
}

function seedOpenClawSqlite(dbPath: string, options: { useZstd?: boolean } = {}): void {
  const DatabaseSync = getDatabaseSync()
  if (!DatabaseSync) throw new Error('node:sqlite unavailable in test runtime')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_windows (
        session_id TEXT PRIMARY KEY,
        session_key TEXT,
        agent_harness_id TEXT,
        parent_session_key TEXT,
        spawned_by TEXT,
        model_provider TEXT,
        model TEXT,
        status TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        created_at INTEGER,
        updated_at INTEGER
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT,
        event_zstd BLOB,
        created_at INTEGER
      );
    `)

    const t0 = Date.parse('2026-12-27T09:00:00.000Z')
    const insertWin = db.prepare(
      'INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    const insertEv = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)')

    const putEvent = (sessionId: string, seq: number, event: Record<string, unknown>, createdAt: number) => {
      const json = JSON.stringify(event)
      if (options.useZstd && typeof zlib.zstdCompressSync === 'function') {
        insertEv.run(sessionId, seq, null, zlib.zstdCompressSync(Buffer.from(json, 'utf8')), createdAt)
      } else {
        insertEv.run(sessionId, seq, json, null, createdAt)
      }
    }

    // 1. Normal persistent session with a rewound/abandoned branch and human-wait tool
    insertWin.run(
      'sess-sql-1',
      'agent:main:main',
      'openclaw',
      null,
      null,
      'anthropic',
      'claude-sonnet-4-6',
      'completed',
      t0,
      t0 + 70_000,
      t0,
      t0 + 70_000
    )

    putEvent('sess-sql-1', 1, { type: 'session', id: 'sess-sql-1', cwd: '/Users/dev/toktaken', timestamp: t0 }, t0)
    putEvent(
      'sess-sql-1',
      2,
      { type: 'message', id: 'u1', parentId: null, timestamp: t0, message: { role: 'user', content: 'SECRET_SQL_PROMPT' } },
      t0
    )
    // Abandoned branch (should NOT be counted once active branch diverges from u1 -> a1_active!)
    putEvent(
      'sess-sql-1',
      3,
      {
        type: 'message',
        id: 'a1_abandoned',
        parentId: 'u1',
        timestamp: t0 + 500,
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          stopReason: 'end_turn',
          usage: { input: 99999, output: 99999 },
        },
      },
      t0 + 500
    )
    // Active branch: a1_active -> ask_user (60s human wait) -> a2_final
    putEvent(
      'sess-sql-1',
      4,
      {
        type: 'message',
        id: 'a1_active',
        parentId: 'u1',
        timestamp: t0 + 1000,
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          durationMs: 1000,
          stopReason: 'tool_use',
          content: [{ type: 'toolCall', id: 'tc-wait', name: 'ask_user', arguments: { q: 'SECRET_Q' } }],
          usage: { input: 800, output: 200, cacheRead: 100 },
        },
      },
      t0 + 1000
    )
    putEvent(
      'sess-sql-1',
      5,
      {
        type: 'message',
        id: 'tr-wait',
        parentId: 'a1_active',
        timestamp: t0 + 61_000,
        message: {
          role: 'toolResult',
          toolCallId: 'tc-wait',
          toolName: 'ask_user',
          content: 'SECRET_ANSWER',
        },
      },
      t0 + 61_000
    )
    putEvent(
      'sess-sql-1',
      6,
      {
        type: 'message',
        id: 'a2_final',
        parentId: 'tr-wait',
        timestamp: t0 + 62_500,
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          durationMs: 1500,
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'SECRET_SQL_REPLY' }],
          usage: { input: 1200, output: 300 },
        },
      },
      t0 + 62_500
    )

    // 2. Summary-only window with NO transcript_events -> MUST be skipped (never fabricate!)
    insertWin.run(
      'sess-summary-only',
      'agent:main:summary',
      'openclaw',
      null,
      null,
      'openai',
      'gpt-5.4',
      'completed',
      t0,
      t0 + 5000,
      t0,
      t0 + 5000
    )
  } finally {
    db.close()
  }
}

describe('OpenClawHarnessAdapter install, sync, and offline recovery', () => {
  it('installs, reports status, preserves unrelated openclaw.json config, rejects corrupt JSON, and uninstalls idempotently', async (t) => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-install-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    const adapter = createOpenClawAdapter({ homeDir: tmpHome, binaryName: null })
    const configPath = adapter.getConfigPath()
    const managedCli = path.join(
      tmpHome,
      '.local',
      'state',
      'toktaken',
      'runtime',
      '0.3.2',
      'node_modules',
      '@toktaken',
      'harness-cli',
      'dist',
      'bin.js'
    )

    // 1. Corrupt openclaw.json MUST abort before writing any plugin files
    await mkdir(path.dirname(configPath), { recursive: true })
    await writeFile(configPath, '{ invalid json', 'utf8')
    await assert.rejects(
      () => adapter.install({ nodePath: process.execPath, cliEntryPath: managedCli }),
      /Cannot parse/
    )
    assert.equal((await adapter.getStatus()).installed, false)

    // 2. Valid JSONC user config with unrelated keys + existing plugins.allow is preserved
    await writeFile(
      configPath,
      `{
        // Existing user comment
        "gateway": { "port": 18789 },
        "plugins": {
          "allow": ["existing-plugin"],
          "entries": {
            "existing-plugin": { "enabled": true, "config": { "foo": "bar" } }
          }
        },
      }\n`,
      'utf8'
    )

    const res1 = await adapter.install({
      nodePath: process.execPath,
      cliEntryPath: managedCli,
      pluginVersion: '0.3.2',
    })
    assert.equal(res1.installed, true)

    const status = await adapter.getStatus({ expectedPluginVersion: '0.3.2' })
    assert.equal(status.installed, true)
    assert.equal(status.detected, true)
    assert.equal(status.hookRuntime, 'managed')
    assert.equal(status.installedPluginVersion, '0.3.2')
    assert.equal(status.pluginUpdateAvailable, false)

    const savedConfig = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(savedConfig.gateway, { port: 18789 })
    const plugins = savedConfig.plugins as Record<string, unknown>
    assert.deepEqual(plugins.allow, ['existing-plugin', 'toktaken-telemetry'])
    const entries = plugins.entries as Record<string, Record<string, unknown>>
    assert.deepEqual(entries['existing-plugin'], { enabled: true, config: { foo: 'bar' } })
    assert.deepEqual(entries['toktaken-telemetry'], {
      enabled: true,
      hooks: { allowConversationAccess: true },
    })

    // Idempotent second install
    const res2 = await adapter.install({
      nodePath: process.execPath,
      cliEntryPath: managedCli,
      pluginVersion: '0.3.2',
    })
    assert.equal(res2.installed, true)
    const savedConfig2 = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual((savedConfig2.plugins as Record<string, unknown>).allow, [
      'existing-plugin',
      'toktaken-telemetry',
    ])

    // Uninstall removes only TokTaken entries & files, keeping user config intact
    const un1 = await adapter.uninstall()
    assert.equal(un1.removed, true)
    const afterUn = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(afterUn.gateway, { port: 18789 })
    assert.deepEqual((afterUn.plugins as Record<string, unknown>).allow, ['existing-plugin'])
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        (afterUn.plugins as Record<string, Record<string, unknown>>).entries,
        'toktaken-telemetry'
      ),
      false
    )
    assert.equal((await adapter.getStatus()).installed, false)

    // Idempotent second uninstall
    const un2 = await adapter.uninstall()
    assert.equal(un2.removed, false)
  })

  it('syncs SQLite (with WAL, active branch, incognito ignore, summary-only skip) and matches live plugin IDs 100%', async (t) => {
    if (!getDatabaseSync()) {
      t.skip('node:sqlite unavailable')
      return
    }
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-sync-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    const agentDir = path.join(tmpHome, '.openclaw', 'agents', 'main', 'agent')
    await mkdir(agentDir, { recursive: true })
    const dbPath = path.join(agentDir, 'openclaw-agent.sqlite')
    const incognitoPath = path.join(agentDir, 'incognito-openclaw-agent.sqlite')
    seedOpenClawSqlite(dbPath)
    seedOpenClawSqlite(incognitoPath)

    // Incognito DB must NEVER be discovered or read
    const sources = await discoverOpenClawDataSources(path.join(tmpHome, '.openclaw'))
    assert.equal(sources.length, 1)
    assert.equal(sources[0]!.filePath, dbPath)

    const adapter = createOpenClawAdapter({ homeDir: tmpHome, binaryName: null })
    const paths = resolveReporterPaths({ homeDir: tmpHome, env: {} })
    const cursorStore = new FileCursorStore(paths.cursorDir)
    const logger = createReporterLogger()

    const scan1 = await FileScanState.open(paths.scanStateDir, 'openclaw', cursorStore)
    const out1 = await adapter.collectTurns(
      { scanState: scan1 },
      { cursorStore, logger }
    )

    assert.equal(out1.turns.length, 1)
    const turn = out1.turns[0]!
    assert.equal(turn.sessionId, 'sess-sql-1')
    assert.equal(turn.turnId, 'sess-sql-1:entry:a2_final')
    assert.equal(turn.projectKey, 'toktaken')
    // Active branch only (a1_abandoned excluded!): 800+1200 input, 200+300 output
    assert.equal(turn.requests.length, 2)
    assert.equal(turn.requests[0]!.requestId, 'sess-sql-1:a1_active')
    assert.equal(turn.requests[1]!.requestId, 'sess-sql-1:a2_final')
    // Active duration = 1000ms + 1500ms = 2500ms (60s ask_user human wait excluded!)
    assert.equal(turn.durationMs, 2500)
    // No secret transcript text leaked
    const serialized = JSON.stringify(turn)
    assert.equal(serialized.includes('SECRET_SQL_'), false)
    assert.equal(serialized.includes('SECRET_Q'), false)
    assert.equal(serialized.includes('SECRET_ANSWER'), false)

    // Verify 100% identity parity against live OpenClawTelemetryCollector
    const liveCollector = new OpenClawTelemetryCollector({ llmOutputGraceMs: 500 })
    const liveEmission = liveCollector.onAgentEnd(
      {
        runId: 'live-parity-run',
        success: true,
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1_active', role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-6', usage: { input: 800, output: 200 } },
          { id: 'a2_final', role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-6', usage: { input: 1200, output: 300 } },
        ],
      },
      {
        runId: 'live-parity-run',
        sessionId: 'sess-sql-1',
        completedTurn: { sessionId: 'sess-sql-1', entryId: 'a2_final' },
      }
    )
    assert.ok(liveEmission)
    assert.equal(liveEmission.turn.sessionId, turn.sessionId)
    assert.equal(liveEmission.turn.turnId, turn.turnId)
    assert.deepEqual(
      liveEmission.turn.requests.map((r) => r.requestId),
      turn.requests.map((r) => r.requestId)
    )
    const key = Buffer.alloc(32)
    const historical = transformTurnToV2(turn, key)
    assert.ok(historical.ok && liveEmission.realtime)
    const pulse = transformPulseToV2({ ...liveEmission.realtime, sessionId: liveEmission.turn.sessionId }, key)
    assert.deepEqual(pulse?.requests.map((r) => r.requestId), historical.payload.requests.map((r) => r.requestId))
    liveCollector.dispose()

    // Persist cursors + scan state; on a cleanly checkpointed WAL DB the first readOnly open
    // creates the empty -wal/-shm sidecars, so run one stabilizing scan and confirm the next skips.
    await cursorStore.setSessions('openclaw', out1.cursorUpdates)
    scan1.confirm(out1.cursorUpdates)
    await scan1.commit(true)

    const scan2 = await FileScanState.open(paths.scanStateDir, 'openclaw', cursorStore)
    const out2 = await adapter.collectTurns({ scanState: scan2 }, { cursorStore, logger })
    assert.equal(out2.turns.length, 0)
    await scan2.commit(true)

    const scan3 = await FileScanState.open(paths.scanStateDir, 'openclaw', cursorStore)
    const out3 = await adapter.collectTurns({ scanState: scan3 }, { cursorStore, logger })
    assert.equal(out3.turns.length, 0)
    assert.equal(scan3.stats.skipped, 1)

    // Verify --since returns partialCursorUpdates and leaves cursorUpdates empty
    const outSince = await adapter.collectTurns(
      { since: new Date('2026-12-27T00:00:00.000Z'), includeReported: true },
      { cursorStore, logger }
    )
    assert.equal(outSince.turns.length, 1)
    assert.equal(outSince.cursorUpdates.length, 0)
    assert.equal(outSince.partialCursorUpdates?.length, 1)

    // Also test Zstandard-compressed SQLite events when Node supports zstd
    if (typeof zlib.zstdCompressSync === 'function') {
      const zstdDb = path.join(tmpHome, 'zstd-agent.sqlite')
      seedOpenClawSqlite(zstdDb, { useZstd: true })
      const zstdSessions = readOpenClawSqliteSessions(zstdDb, 'main')
      const sql1 = zstdSessions.find((s) => s.session.sessionId === 'sess-sql-1')
      assert.ok(sql1)
      const extracted = extractTurnsFromOpenClawSession(sql1)
      assert.equal(extracted.turns.length, 1)
      assert.equal(extracted.turns[0]!.turnId, 'sess-sql-1:entry:a2_final')
    }
  })

  it('buffers offline plugin hook events in DiskSpoolStore and recovers via local RelayServer to mock upstream', async (t) => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-relay-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    // Start local mock TokTaken API server
    const receivedTurns: TelemetryTurnIngestInput[] = []
    const receivedRealtime: TelemetryRealtimeIngestInput[] = []
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(404)
        res.end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>

      if (req.url === '/api/v1/ingest/turns/batch') {
        const turns = (body.turns ?? []) as TelemetryTurnIngestInput[]
        receivedTurns.push(...turns)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: {
              totalTurns: turns.length,
              acceptedTurns: turns.length,
              duplicateTurns: 0,
              acceptedRequests: turns.reduce((acc, item) => acc + item.requests.length, 0),
              driver: 'mock',
              results: turns.map((item) => ({
                sessionId: item.sessionId,
                turnId: item.turnId,
                deviceId: 'dev-mock',
                acceptedRequests: item.requests.length,
                duplicate: false,
                driver: 'mock',
              })),
            },
          })
        )
        return
      }
      if (req.url === '/api/v1/ingest/turns') {
        const turn = body as unknown as TelemetryTurnIngestInput
        receivedTurns.push(turn)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: {
              sessionId: turn.sessionId,
              turnId: turn.turnId,
              deviceId: 'dev-mock',
              acceptedRequests: turn.requests.length,
              duplicate: false,
              driver: 'mock',
            },
          })
        )
        return
      }
      if (req.url === '/api/v1/ingest/realtime') {
        receivedRealtime.push(body as unknown as TelemetryRealtimeIngestInput)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { acceptedRequests: (body.requests as unknown[])?.length ?? 0 } }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as { port: number }).port

    const paths = resolveReporterPaths({ homeDir: tmpHome, env: {} })
    await writeStoredConfig(
      {
        upstreams: [
          {
            name: 'primary',
            apiUrl: `http://127.0.0.1:${port}`,
            deviceKey: 'tt_dev_openclaw_test_key',
            enabled: true,
          },
        ],
      },
      paths
    )

    // Phase 1: Relay is NOT running (offline) — hook bridge writes durably to DiskSpoolStore without throwing!
    const bridge = createOpenClawHookBridge({
      homeDir: tmpHome,
      paths,
      env: {},
      pluginConfig: { coalesceMs: 50, llmOutputGraceMs: 50 },
    })

    const t0 = Date.parse('2026-12-28T15:00:00.000Z')
    bridge.handleHook(
      'model_call_ended',
      { runId: 'r-offline', callId: 'c1', provider: 'openai', model: 'gpt-5.4', durationMs: 420, outcome: 'completed' },
      { runId: 'r-offline', sessionId: 'sess-offline-1', workspaceDir: '/tmp/my-app' }
    )
    bridge.handleHook(
      'agent_end',
      {
        runId: 'r-offline',
        success: true,
        messages: [
          { id: 'm1', role: 'assistant', provider: 'openai', model: 'gpt-5.4', usage: { input: 350, output: 150 } },
        ],
      },
      {
        runId: 'r-offline',
        sessionId: 'sess-offline-1',
        workspaceDir: '/tmp/my-app',
        completedTurn: { sessionId: 'sess-offline-1', entryId: 'm1' },
      }
    )

    await bridge.delivery.flush(1000)

    const spool = new DiskSpoolStore({ spoolDir: paths.spoolDir, deadLetterDir: paths.deadLetterDir })
    assert.equal(await spool.count(), 1, 'Offline turn must be safely persisted in DiskSpoolStore')
    assert.equal(receivedTurns.length, 0)

    // Phase 2: Start local singleton RelayServer and drain backlog + live realtime pulse!
    const relayServer = new RelayServer({
      paths,
      env: {},
      coalesceMs: 50,
      idleTimeoutMs: 60_000,
    })
    await relayServer.start()
    t.after(() => relayServer.stop())

    // Trigger live second turn while relay is up
    bridge.handleHook(
      'agent_end',
      {
        runId: 'r-online',
        success: true,
        messages: [
          { id: 'm2', role: 'assistant', provider: 'openai', model: 'gpt-5.4', usage: { input: 600, output: 250 } },
        ],
      },
      {
        runId: 'r-online',
        sessionId: 'sess-offline-1',
        workspaceDir: '/tmp/my-app',
        completedTurn: { sessionId: 'sess-offline-1', entryId: 'm2' },
      }
    )
    await bridge.dispose(1000)

    const relayClient = new RelayClient({ socketPath: paths.relaySocketPath })
    const flushRes = await relayClient.requestFlush({ wait: true })
    assert.equal(flushRes.ok, true)
    assert.equal(flushRes.viaRelay, true)
    // Stop relay cleanly so its 50ms realtime coalescer drains before asserting
    await relayServer.stop()

    assert.equal(await spool.count(), 0)
    assert.equal(receivedTurns.length, 2)
    const key = await upstreamMaskKey((await loadReporterConfig({ paths, env: {} })).upstreams[0]!)
    assert.deepEqual(
      receivedTurns.map((item) => item.turnId).sort(),
      ['sess-offline-1:entry:m1', 'sess-offline-1:entry:m2'].map((id) => {
        const wire = deriveWireId(key, 'turn', id)
        assert.ok(wire.ok)
        return wire.wireId
      }).sort()
    )
    assert.ok(receivedRealtime.length >= 1)
    assert.equal(receivedRealtime[0]!.harness, 'openclaw')
  })

  it('syncs legacy JSONL transcripts and supports fail-open CLI handleHook fallback', async (t) => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-jsonl-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    const sessionsDir = path.join(tmpHome, '.openclaw', 'agents', 'ops', 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    const t0 = Date.parse('2026-12-27T16:00:00.000Z')
    const jsonlPath = path.join(sessionsDir, 'sess-jsonl-99.jsonl')
    await writeFile(
      jsonlPath,
      [
        JSON.stringify({ type: 'session', id: 'sess-jsonl-99', cwd: '/work/demo-app', timestamp: t0 }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: t0,
          message: { role: 'user', content: 'PRIVATE_JSONL_PROMPT' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: t0 + 900,
          message: {
            role: 'assistant',
            provider: 'google',
            model: 'gemini-2.5-pro',
            durationMs: 900,
            stopReason: 'end_turn',
            content: 'PRIVATE_JSONL_REPLY',
            usage: { input: 450, output: 180, cacheRead: 50 },
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    const adapter = createOpenClawAdapter({ homeDir: tmpHome, binaryName: null })
    const paths = resolveReporterPaths({ homeDir: tmpHome, env: {} })
    const cursorStore = new FileCursorStore(paths.cursorDir)
    const logger = createReporterLogger()
    const config = await loadReporterConfig({ paths, env: {} })

    const hookOut = await adapter.handleHook({
      event: 'agent_end',
      rawStdin: JSON.stringify({ sessionId: 'sess-jsonl-99' }),
      cliCommand: { nodePath: process.execPath, cliEntryPath: 'toktaken' },
      config,
      cursorStore,
      logger,
      now: new Date(t0 + 1000),
    })
    assert.equal(hookOut.turns.length, 1)
    assert.equal(hookOut.turns[0]!.sessionId, 'sess-jsonl-99')
    assert.equal(hookOut.turns[0]!.turnId, 'sess-jsonl-99:entry:a1')
    assert.equal(hookOut.turns[0]!.projectKey, 'demo-app')
    assert.equal(hookOut.turns[0]!.requests[0]!.usage.inputTokens, 450)
    assert.equal(JSON.stringify(hookOut).includes('PRIVATE_JSONL_'), false)

    // Corrupt stdin fails open with empty turns
    const badOut = await adapter.handleHook({
      event: 'agent_end',
      rawStdin: '{not-json',
      cliCommand: { nodePath: process.execPath, cliEntryPath: 'toktaken' },
      config,
      cursorStore,
      logger,
      now: new Date(t0 + 1000),
    })
    assert.equal(badOut.turns.length, 0)
  })

  it('isolates SQLite and legacy JSONL cursors when SQLite seq exceeds legacy line indices', async (t) => {
    const DatabaseSync = getDatabaseSync()
    if (!DatabaseSync) {
      t.skip('node:sqlite unavailable in runtime')
      return
    }

    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-source-isolation-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    const agentDir = path.join(tmpHome, '.openclaw', 'agents', 'main', 'agent')
    const sessionsDir = path.join(tmpHome, '.openclaw', 'agents', 'main', 'sessions')
    await mkdir(agentDir, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })

    const dbPath = path.join(agentDir, 'openclaw-agent.sqlite')
    const t0 = Date.parse('2026-12-28T10:00:00.000Z')
    const sharedSessionId = 'sess-dual-source-1'

    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session_windows (
          session_id TEXT PRIMARY KEY,
          session_key TEXT,
          agent_harness_id TEXT,
          model_provider TEXT,
          model TEXT,
          status TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE transcript_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_json TEXT,
          event_zstd BLOB,
          created_at INTEGER
        );
      `)
      db.prepare('INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        sharedSessionId,
        'agent:main:main',
        'openclaw',
        'anthropic',
        'claude-sonnet-4-6',
        'completed',
        t0,
        t0 + 2_000,
        t0,
        t0 + 2_000
      )
      const insertEv = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)')
      insertEv.run(
        sharedSessionId,
        101,
        JSON.stringify({ type: 'session', id: sharedSessionId, cwd: '/work/app', timestamp: t0 }),
        null,
        t0
      )
      insertEv.run(
        sharedSessionId,
        102,
        JSON.stringify({
          type: 'message',
          id: 'u-sql',
          parentId: null,
          timestamp: t0,
          message: { role: 'user', content: 'hi' },
        }),
        null,
        t0
      )
      insertEv.run(
        sharedSessionId,
        103,
        JSON.stringify({
          type: 'message',
          id: 'a-sql-high',
          parentId: 'u-sql',
          timestamp: t0 + 1_200,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 1_200,
            stopReason: 'end_turn',
            usage: { input: 500, output: 120 },
          },
        }),
        null,
        t0 + 1_200
      )
    } finally {
      db.close()
    }

    const adapter = createOpenClawAdapter({ homeDir: tmpHome, binaryName: null })
    const paths = resolveReporterPaths({ homeDir: tmpHome, env: {} })
    const cursorStore = new FileCursorStore(paths.cursorDir)
    const logger = createReporterLogger()

    // First sync: only SQLite exists with high seq=103 -> commits SQLite source cursor
    const firstScan = await FileScanState.open(paths.scanStateDir, adapter.id, cursorStore)
    const first = await adapter.collectTurns(
      { scanState: firstScan },
      { cursorStore, logger }
    )
    assert.equal(first.turns.length, 1)
    assert.equal(first.turns[0]!.turnId, `${sharedSessionId}:entry:a-sql-high`)
    await cursorStore.setSessions(adapter.id, first.cursorUpdates)
    firstScan.confirm(first.cursorUpdates)
    await firstScan.commit(true)

    // Legacy JSONL for the SAME session appears later with 0-based line indices (0, 1, 2) < 103
    const jsonlPath = path.join(sessionsDir, `${sharedSessionId}.jsonl`)
    await writeFile(
      jsonlPath,
      [
        JSON.stringify({ type: 'session', id: sharedSessionId, cwd: '/work/app', timestamp: t0 }),
        JSON.stringify({
          type: 'message',
          id: 'u-jsonl',
          timestamp: t0 + 5_000,
          message: { role: 'user', content: 'legacy prompt' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-jsonl-low',
          parentId: 'u-jsonl',
          timestamp: t0 + 6_000,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 1_000,
            stopReason: 'end_turn',
            usage: { input: 300, output: 90 },
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    )

    // Second sync: JSONL has seq=2 (< SQLite 103) and MUST NOT be filtered by SQLite's cursor!
    const secondScan = await FileScanState.open(paths.scanStateDir, adapter.id, cursorStore)
    const second = await adapter.collectTurns(
      { scanState: secondScan },
      { cursorStore, logger }
    )
    assert.equal(second.turns.length, 1)
    assert.equal(second.turns[0]!.turnId, `${sharedSessionId}:entry:a-jsonl-low`)
    await cursorStore.setSessions(adapter.id, second.cursorUpdates)
    secondScan.confirm(second.cursorUpdates)
    await secondScan.commit(true)

    // Third sync: both sources are warm and emit 0 duplicate turns
    const thirdScan = await FileScanState.open(paths.scanStateDir, adapter.id, cursorStore)
    const third = await adapter.collectTurns(
      { scanState: thirdScan },
      { cursorStore, logger }
    )
    assert.equal(third.turns.length, 0)
    const snapshot = await cursorStore.snapshot(adapter.id)
    assert.equal(
      Object.keys(snapshot).filter((k) => k.startsWith(`${sharedSessionId}:source:`)).length,
      2
    )
  })

  it('holds OpenClaw cursor before undecodable Zstd gaps and recovers once decompression succeeds', async (t) => {
    const DatabaseSync = getDatabaseSync()
    if (!DatabaseSync || typeof zlib.zstdCompressSync !== 'function') {
      t.skip('node:sqlite or zlib.zstdCompressSync unavailable in runtime')
      return
    }

    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'tt-openclaw-zstd-gap-'))
    t.after(() => rm(tmpHome, { recursive: true, force: true }))

    const agentDir = path.join(tmpHome, '.openclaw', 'agents', 'main', 'agent')
    await mkdir(agentDir, { recursive: true })
    const dbPath = path.join(agentDir, 'openclaw-agent.sqlite')
    const t0 = Date.parse('2026-12-28T11:00:00.000Z')
    const sid = 'sess-zstd-gap-1'

    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session_windows (
          session_id TEXT PRIMARY KEY,
          session_key TEXT,
          agent_harness_id TEXT,
          model_provider TEXT,
          model TEXT,
          status TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE transcript_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_json TEXT,
          event_zstd BLOB,
          created_at INTEGER
        );
      `)
      db.prepare('INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        sid,
        'agent:main:main',
        'openclaw',
        'anthropic',
        'claude-sonnet-4-6',
        'completed',
        t0,
        t0 + 10_000,
        t0,
        t0 + 10_000
      )
      const insertEv = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)')
      const putPlain = (seq: number, event: Record<string, unknown>, ts: number) =>
        insertEv.run(sid, seq, JSON.stringify(event), null, ts)
      const putZstd = (seq: number, event: Record<string, unknown>, ts: number) =>
        insertEv.run(
          sid,
          seq,
          null,
          zlib.zstdCompressSync(Buffer.from(JSON.stringify(event), 'utf8')),
          ts
        )

      putPlain(1, { type: 'session', id: sid, cwd: '/work/zstd', timestamp: t0 }, t0)
      // Turn 1 (plaintext, before gap): seq 2..3
      putPlain(2, { type: 'message', id: 'u1', parentId: null, timestamp: t0, message: { role: 'user', content: 't1' } }, t0)
      putPlain(
        3,
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: t0 + 1_000,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 1_000,
            stopReason: 'end_turn',
            usage: { input: 100, output: 20 },
          },
        },
        t0 + 1_000
      )
      // Turn 2 (straddling Zstd gap at seq 5): seq 4 plaintext user, seq 5 Zstd assistant step 1, seq 6 plaintext assistant final
      putPlain(4, { type: 'message', id: 'u2', parentId: 'a1', timestamp: t0 + 2_000, message: { role: 'user', content: 't2' } }, t0 + 2_000)
      putZstd(
        5,
        {
          type: 'message',
          id: 'a2-step1',
          parentId: 'u2',
          timestamp: t0 + 3_000,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 800,
            stopReason: 'tool_use',
            usage: { input: 200, output: 50 },
          },
        },
        t0 + 3_000
      )
      putPlain(
        6,
        {
          type: 'message',
          id: 'a2-final',
          parentId: 'a2-step1',
          timestamp: t0 + 4_000,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 900,
            stopReason: 'end_turn',
            usage: { input: 300, output: 60 },
          },
        },
        t0 + 4_000
      )
      // Turn 3 (complete plaintext turn cleanly after gap): seq 7..8
      putPlain(7, { type: 'message', id: 'u3', parentId: 'a2-final', timestamp: t0 + 5_000, message: { role: 'user', content: 't3' } }, t0 + 5_000)
      putPlain(
        8,
        {
          type: 'message',
          id: 'a3',
          parentId: 'u3',
          timestamp: t0 + 6_000,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            durationMs: 700,
            stopReason: 'end_turn',
            usage: { input: 400, output: 80 },
          },
        },
        t0 + 6_000
      )
    } finally {
      db.close()
    }

    const paths = resolveReporterPaths({ homeDir: tmpHome, env: {} })
    const cursorStore = new FileCursorStore(paths.cursorDir)
    const logger = createReporterLogger()

    // Pass 1: Zstd unavailable -> emits Turn 1 & Turn 3 (never emits truncated Turn 2),
    // holds watermark at seq=3 (< gap seq=5), and keeps scan-state pending!
    const noZstdAdapter = createOpenClawAdapter({
      homeDir: tmpHome,
      binaryName: null,
      decompressZstd: () => null,
    })
    const scan1 = await FileScanState.open(paths.scanStateDir, noZstdAdapter.id, cursorStore)
    const pass1 = await noZstdAdapter.collectTurns({ scanState: scan1 }, { cursorStore, logger })
    assert.deepEqual(
      pass1.turns.map((turn) => turn.turnId),
      [`${sid}:entry:a1`, `${sid}:entry:a3`]
    )
    assert.equal(pass1.cursorUpdates.length, 1)
    assert.equal(pass1.cursorUpdates[0]!.lastStepIndex, 3)
    await cursorStore.setSessions(noZstdAdapter.id, pass1.cursorUpdates)
    scan1.confirm(pass1.cursorUpdates)
    await scan1.commit(true)

    // Pass 2: Zstd is now available (no file modification!) -> scan-state MUST NOT skip,
    // and Turn 2 is recovered completely with BOTH requests (a2-step1 + a2-final)!
    const zstdAdapter = createOpenClawAdapter({ homeDir: tmpHome, binaryName: null })
    const scan2 = await FileScanState.open(paths.scanStateDir, zstdAdapter.id, cursorStore)
    const pass2 = await zstdAdapter.collectTurns({ scanState: scan2 }, { cursorStore, logger })
    assert.deepEqual(
      pass2.turns.map((turn) => turn.turnId),
      [`${sid}:entry:a2-final`, `${sid}:entry:a3`]
    )
    const recoveredTurn2 = pass2.turns[0]!
    assert.equal(recoveredTurn2.requests.length, 2)
    assert.equal(recoveredTurn2.requests[0]!.usage.inputTokens, 200)
    assert.equal(recoveredTurn2.requests[1]!.usage.inputTokens, 300)
    assert.equal(pass2.cursorUpdates[0]!.lastStepIndex, 8)
    await cursorStore.setSessions(zstdAdapter.id, pass2.cursorUpdates)
    scan2.confirm(pass2.cursorUpdates)
    await scan2.commit(true)

    // Pass 3: Now fully decoded and committed -> warm scan skips cleanly
    const scan3 = await FileScanState.open(paths.scanStateDir, zstdAdapter.id, cursorStore)
    const pass3 = await zstdAdapter.collectTurns({ scanState: scan3 }, { cursorStore, logger })
    assert.equal(pass3.turns.length, 0)
    assert.equal(scan3.stats.skipped, 1)
  })
})
