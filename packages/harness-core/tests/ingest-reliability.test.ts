import { encode } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import { WebSocketServer } from 'ws'
import {
  DiskSpoolStore,
  FileCursorStore,
  FlushRun,
  IngestHttpError,
  inspectDeadLetters,
  loadReporterConfig,
  repairDeadLetters,
  resolveReporterPaths,
  retryAfterMs,
  sanitizeTurnPayload, transformTurnToV2, upstreamMaskKey,
  TelemetryReporter,
  TokTakenIngestClient,
  UpstreamWsIngestClient,
} from '../src/index.js'

const logger = { debug() {}, warn() {}, error() {}, info() {} }
const turns = (n: number): Turn[] =>
  Array.from({ length: n }, (_, i) => ({
    turnId: 'turn-' + i,
    sessionId: 's',
    harness: 'pi',
    endedAt: '2026-01-02T00:00:00Z',
    durationMs: 50,
    durationSource: 'derived',
    requests: [
      {
        requestId: 'r-' + i,
        type: 'main',
        model: 'model',
        durationMs: 42,
        usage: { inputTokens: 10, outputTokens: 1 },
      },
    ],
  }))

function ack(batch: readonly Turn[], duplicate = false) {
  const results = batch.map(({ sessionId, turnId }) => ({
    sessionId,
    turnId,
    duplicate,
    deviceId: 'dev',
    acceptedRequests: 1,
    driver: 'test',
  }))
  return {
    results,
    totalTurns: batch.length,
    acceptedTurns: duplicate ? 0 : batch.length,
    duplicateTurns: duplicate ? batch.length : 0,
    acceptedRequests: batch.length,
    driver: 'test',
  }
}

function transport(reply: (batch: Turn[], url: string) => Response | undefined): typeof fetch {
  return async (input, init) => {
    const payload = JSON.parse(String(init?.body))
    const batch = payload.turns ?? [payload]
    const success = ack(batch)
    return (
      reply(batch, String(input)) ??
      Response.json({ data: payload.turns ? success : success.results[0] })
    )
  }
}

async function setup(t: TestContext, multi = false) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'ingest-reliability-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const spool = new DiskSpoolStore(paths)
  const config = await loadReporterConfig({
    paths,
    env: { TOKTAKEN_UPSTREAMS: JSON.stringify([
      { name: 'default', apiUrl: 'https://primary.test', deviceKey: 'tt_dev_abcdefgh' },
      ...(multi ? [{ name: 'secondary', apiUrl: 'https://secondary.test', deviceKey: 'tt_dev_secondary' }] : []),
    ]) },
  })
  const key = await upstreamMaskKey(config.upstreams[0]!)
  const seed = async (count: number) => {
    for (const upstream of config.upstreams) {
      const mask = await upstreamMaskKey(upstream)
      await spool.enqueueBatch(turns(count).map((t) => encode(t, mask)), {
        upstreamId: upstream.localId!, deliveries: { [upstream.name]: { status: 'pending', attempts: 19 } },
      })
    }
  }
  const reporter = (fetchImpl: typeof fetch) =>
    new TelemetryReporter({ config, spool, logger, fetchImpl })
  const dead = () => readdir(paths.deadLetterDir).catch(() => [])
  return { config, paths, spool, reporter, dead, seed, key }
}

for (const status of [400, 422, 500]) {
  for (const position of [0, 49, 99]) {
    test('bisects one ' + status + ' at spool index ' + position + ' in 100 turns', async (t) => {
      const f = await setup(t)
      let poison = ''
      let calls = 0
      const delivered: string[] = []
      const reporter = f.reporter(
        transport((batch) => {
          calls++
          if (batch.some((turn) => turn.turnId === poison)) return new Response(null, { status })
          delivered.push(...batch.map((turn) => turn.turnId))
        })
      )
      await reporter.enqueueTurns(turns(100))
      poison = (await f.spool.list())[position]!.payload.turnId
      const run = new FlushRun()
      const summary = await reporter.flush({ run })
      assert.equal(summary.sent, 99)
      assert.equal(delivered.length, 99)
      assert.equal(new Set(delivered).size, 99)
      assert.ok(!delivered.includes(poison))
      assert.ok(calls <= 16, String(calls))
      assert.equal(summary.dropped, status === 500 ? 0 : 1)
      assert.equal(summary.deferred, status === 500 ? 1 : 0)
      assert.equal((await f.dead()).length, summary.dropped)
      assert.equal(await f.spool.count(), summary.deferred)
      if (status === 500) {
        const [item] = await f.spool.list()
        assert.equal(item?.payload.turnId, poison)
        assert.equal(item?.deliveries?.default?.attempts, 1)
        const before = calls
        await reporter.flush({ run })
        assert.equal(calls, before)
        poison = ''
        assert.equal((await reporter.flush()).sent, 1)
      }
    })
  }
}

test('a global 500 allows one bootstrap probe and no payload retries, including at the retry limit', async (t) => {
  const f = await setup(t)
  let down = true
  let calls = 0
  const reporter = f.reporter(
    transport(() => {
      calls++
      if (down) return new Response(null, { status: 500 })
    })
  )
  await f.seed(100)
  const before = await f.spool.list()
  const result = await reporter.flush()
  assert.equal(calls, 2)
  assert.equal(result.deferred, 100)
  assert.deepEqual(await f.spool.list(), before)
  assert.equal((await f.dead()).length, 0)
  down = false
  assert.equal((await reporter.flush()).sent, 100)
  assert.equal(await f.spool.count(), 0)
})

test('large spool drains in bounded pages with one failure budget and independent upstreams', async (t) => {
  const f = await setup(t, true)
  let down = true
  let primaryCalls = 0
  let observed = 0
  const entries = f.spool.entries.bind(f.spool)
  f.spool.entries = async function* () {
    for await (const entry of entries()) {
      observed++
      yield entry
    }
  }
  const delivered = new Set<string>()
  const reporter = f.reporter(
    transport((batch, url) => {
      if (url.startsWith('https://primary.test')) {
        primaryCalls++
        if (down) return new Response(null, { status: 500 })
      } else {
        for (const turn of batch) delivered.add(turn.turnId)
      }
    })
  )
  await reporter.enqueueTurns(turns(405))
  const progress: number[] = []
  const failed = await reporter.flush({
    onProgress({ completed }) {
      if (!progress.length) assert.equal(observed, 200)
      progress.push(completed)
    },
  })
  assert.equal(primaryCalls, 2)
  assert.equal(progress.at(-1), 810)
  assert.equal(delivered.size, 405)
  assert.equal(failed.sent, 405)
  assert.equal(failed.deferred, 405)
  const pending = await f.spool.list()
  assert.equal(pending.length, 405)
  for (const item of pending) {
    assert.equal(item.deliveries?.default?.attempts, 0)
    assert.equal(item.deliveries?.secondary, undefined)
  }
  down = false
  const limited = await reporter.flush({ maxItems: 205 })
  assert.equal(limited.sent, 205)
  assert.equal(limited.remaining, 200)
  assert.equal((await reporter.flush()).sent, 200)
  assert.equal(await f.spool.count(), 0)
})

test('a site outage after a healthy batch and widespread 422s both have hard probe limits', async (t) => {
  for (const status of [500, 422]) {
    const f = await setup(t)
    let calls = 0
    const reporter = f.reporter(
      transport(() => {
        if (++calls > 1) return new Response(null, { status })
      })
    )
    await reporter.enqueueTurns(turns(150))
    const result = await reporter.flush()
    assert.equal(result.sent, 50)
    assert.equal(result.remaining, 100)
    assert.equal(result.dropped, 0)
    assert.ok(calls <= (status === 500 ? 6 : 22))
    assert.ok((await f.spool.list()).every((item) => item.attempts === 0))
  }
})

test('parses delay seconds and HTTP dates with a bounded maximum', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  assert.equal(retryAfterMs('120', now), 120_000)
  assert.equal(retryAfterMs(new Date(now + 120_000).toUTCString(), now), 120_000)
  assert.equal(retryAfterMs('99999999999', now), 3_600_000)
  assert.equal(retryAfterMs(null, now), 1000)
})

for (const fault of ['401', '403', '429', '429-date', 'network', '408', '503']) {
  test(
    'pauses ' + fault + ' without spending attempts or interrupting a healthy sibling',
    async (t) => {
      const f = await setup(t, true)
      let failedCalls = 0
      let healthy = 0
      const fetch = transport((batch, url) => {
        if (url.startsWith('https://secondary.test')) {
          healthy += batch.length
          return
        }
        failedCalls++
        if (fault === 'network') throw new Error('connection reset')
        const retry = fault === '429-date' ? new Date(Date.now() + 60_000).toUTCString() : '60'
        return new Response(null, {
          status: parseInt(fault, 10),
          headers: { 'retry-after': retry },
        })
      })
      const reporter = f.reporter(fetch)
      await f.seed(65)
      const result = await reporter.flush()
      assert.equal(result.sent, 65)
      assert.equal(result.deferred, 65)
      assert.equal(result.dropped, 0)
      assert.equal(failedCalls, 1)
      assert.equal(healthy, 65)
      const entries = await f.spool.list()
      assert.equal(entries.length, 65)
      for (const item of entries) {
        assert.equal(item.deliveries?.default?.attempts, 19)
        assert.equal(item.deliveries?.secondary, undefined)
      }
      if (fault.startsWith('429')) {
        const retry = await f.reporter(fetch).flush()
        assert.equal(retry.deferred, 65)
        assert.equal(failedCalls, 1)
      } else {
        assert.equal((await f.reporter(transport(() => undefined)).flush()).sent, 65)
      }
      assert.equal((await f.dead()).length, 0)
    }
  )
}

test('rejects malformed logical IDs before spooling and preserves long IDs up to the byte limit', async (t) => {
  const f = await setup(t)
  const raw = turns(1)[0]!
  for (const sessionId of ['a\0b', 'x'.repeat(4097), '  ']) {
    const bad = { ...raw, sessionId }
    assert.equal(transformTurnToV2(bad, f.key).ok, false)
    assert.equal(await f.reporter(transport(() => undefined)).enqueueTurns([bad]), 0)
  }
  const long = { ...raw, sessionId: 'a'.repeat(4096) }
  assert.equal(sanitizeTurnPayload(long).sessionId.length, 4096)
  assert.notEqual(encode(long, f.key).sessionId, encode({ ...long, sessionId: 'a'.repeat(4095) }, f.key).sessionId)
  assert.equal(await f.spool.count(), 0)
})

const invalidAcks = [
  { results: [] },
  { results: ack(turns(7)).results },
  { results: ack(turns(8)).results.reverse() },
  { totalTurns: 9 },
  { duplicateTurns: 1, acceptedTurns: 7 },
  { acceptedTurns: 7 },
  ...[{ sessionId: 'wrong' }, { turnId: 'wrong' }, { duplicate: 'false' }].map((change) => ({
    change,
  })),
]

for (const mode of ['http', 'ws']) {
  test(
    mode + ' rejects the entire malformed ACK, retains 8 records, then confirms duplicates',
    async (t) => {
      const f = await setup(t)
      let fault: (typeof invalidAcks)[number] | undefined
      function reply(batch: Turn[]) {
        const result = ack(batch, !fault)
        if (!fault) return result
        if ('change' in fault) {
          Object.assign(result.results.at(-1)!, fault.change)
          return result
        }
        if ('results' in fault && fault.results?.length === 8) result.results.reverse()
        else Object.assign(result, fault)
        return result
      }
      const http = new TokTakenIngestClient({
        apiUrl: f.config.apiUrl,
        deviceKey: f.config.deviceKey,
        fetchImpl: transport((batch) => {
          const result = reply(batch)
          return Response.json({ data: batch.length === 1 ? result.results[0] : result })
        }),
      })
      let client: TokTakenIngestClient | UpstreamWsIngestClient = http
      if (mode === 'ws') {
        const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
        await once(server, 'listening')
        server.on('connection', (socket) =>
          socket.on('message', (data) => {
            const { seq, turns } = JSON.parse(data.toString())
            socket.send(JSON.stringify({ type: 'turns_ack', seq, data: reply(turns) }))
          })
        )
        const ws = new UpstreamWsIngestClient({
          apiUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
          deviceKey: f.config.deviceKey,
          fetchImpl: async () => {
            throw new Error('unexpected HTTP fallback')
          },
        })
        t.after(async () => {
          await ws.close()
          server.close()
        })
        client = ws
      }
      const reporter = new TelemetryReporter({ config: f.config, spool: f.spool, logger, client })
      const input = turns(8)
      await reporter.enqueueTurns(input)
      const before = await f.spool.list()
      const isInvalid = (e: unknown) =>
        e instanceof IngestHttpError && e.code === 'E_INVALID_ACK' && e.retryable
      for (fault of invalidAcks) {
        await assert.rejects(client.ingestTurnsBatch(before.map((e) => e.payload)), isInvalid)
        const result = await reporter.flush()
        assert.deepEqual(
          [result.sent, result.duplicates, result.dropped, result.deferred],
          [0, 0, 0, 8]
        )
        assert.deepEqual(await f.spool.list(), before)
      }
      for (fault of [{ results: [] }, ...invalidAcks.filter((entry) => 'change' in entry)]) {
        await assert.rejects(client.ingestTurn(before[0]!.payload), isInvalid)
        assert.equal((await reporter.reportTurnSync(input[0]!)).status, 'spooled')
        assert.deepEqual(await f.spool.list(), before)
      }
      fault = undefined
      assert.equal((await reporter.flush()).duplicates, 8)
      assert.equal(await f.spool.count(), 0)
    }
  )
}

test('a custom transport cannot confirm a malformed ACK or lose the write-first record', async (t) => {
  const f = await setup(t)
  let staged = 0
  const reporter = new TelemetryReporter({
    config: f.config,
    spool: f.spool,
    logger,
    client: {
      ingestTurn: async () => {
        staged = await f.spool.count()
        return ack(turns(2)).results[1]!
      },
      ingestTurnsBatch: async (batch) => ({ ...ack(batch), results: [] }),
    },
  })
  assert.equal((await reporter.reportTurnSync(turns(1)[0]!)).status, 'spooled')
  assert.equal(staged, 1)
  await reporter.enqueueTurns(turns(8))
  assert.equal((await reporter.flush()).deferred, 8)
  assert.equal(await f.spool.count(), 8)
})

test('a poisoned bootstrap sample rotates on the next run without spending a payload attempt', async (t) => {
  const f = await setup(t)
  const batches: string[][] = []
  const poison = encode(turns(8)[7]!, f.key).turnId
  const fetch = transport((batch) => {
    batches.push(batch.map((item) => item.turnId))
    if (batch.some((item) => item.turnId === poison)) return new Response(null, { status: 500 })
  })
  await f.reporter(fetch).enqueueTurns(turns(8))
  assert.equal((await f.reporter(fetch).flush()).deferred, 8)
  assert.equal(batches.length, 2)
  assert.deepEqual(batches[1], [poison])
  assert.ok((await f.spool.list()).every((entry) => entry.deliveries?.default?.attempts === 0))
  const recovered = await f.reporter(fetch).flush()
  assert.equal(recovered.sent, 7)
  assert.equal(recovered.deferred, 1)
  assert.equal((await f.spool.list())[0]?.deliveries?.default?.attempts, 1)
})

test('only an individually isolated 500 can spend the last payload attempt', async (t) => {
  const f = await setup(t)
  const reporter = f.reporter(
    transport((batch) => {
      if (batch.some((item) => item.turnId === encode(turns(1)[0]!, f.key).turnId)) return new Response(null, { status: 500 })
    })
  )
  await f.seed(8)
  const result = await reporter.flush()
  assert.equal(result.sent, 7)
  assert.equal(result.dropped, 1)
  assert.equal(result.remaining, 0)
  assert.equal((await f.dead()).length, 1)
})

test('a rate-limited WS upgrade honors Retry-After without an immediate HTTP replay', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(429, { 'retry-after': '120' })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let fallbacks = 0
  const client = new UpstreamWsIngestClient({
    apiUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    deviceKey: 'test',
    fetchImpl: async () => {
      fallbacks++
      return new Response(null, { status: 429 })
    },
  })
  t.after(async () => {
    await client.close()
    server.close()
  })
  const limited = (e: unknown) =>
    e instanceof IngestHttpError && e.status === 429 && e.retryAfterMs === 120_000
  await assert.rejects(client.ingestTurnsBatch(turns(2).map((t) => encode(t))), limited)
  await assert.rejects(client.ingestTurn(encode(turns(1)[0]!)), limited)
  assert.equal(fallbacks, 0)
})

test('the upstream isolation budget is shared by all staging chunks of a run', async (t) => {
  const f = await setup(t)
  let calls = 0
  const reporter = f.reporter(
    transport((batch) => {
      calls++
      if (batch.length > 1) return new Response(null, { status: 422 })
    })
  )
  const run = new FlushRun()
  for (let i = 0; i < 34; i++) {
    await reporter.enqueueTurns(turns(2).map((item) => ({ ...item, sessionId: 'chunk-' + i })))
    await reporter.flush({ run })
  }
  // 32 rejected batches with two successful child requests each, then one
  // rejection at the budget boundary. Further chunks stay on disk.
  assert.equal(calls, 32 * 3 + 1)
  assert.equal(await f.spool.count(), 4)
  assert.equal((await f.dead()).length, 0)
  assert.equal((await reporter.flush()).sent, 4)
})

test('trims non-NUL whitespace IDs to match API validation while keeping NUL IDs distinct', () => {
  const padded = sanitizeTurnPayload({
    ...turns(1)[0]!,
    sessionId: '  sess-1  ',
    turnId: '  turn-1  ',
    parentTurnId: '  parent-1  ',
    requests: [{ ...turns(1)[0]!.requests[0]!, requestId: '  req-1  ' }],
  })
  assert.equal(padded.sessionId, 'sess-1')
  assert.equal(padded.turnId, 'turn-1')
  assert.equal(padded.parentTurnId, 'parent-1')
  assert.equal(padded.requests[0]?.requestId, 'req-1')

  const blank = sanitizeTurnPayload({
    ...turns(1)[0]!,
    sessionId: '   ',
    turnId: '   ',
    parentTurnId: '   ',
    requests: [{ ...turns(1)[0]!.requests[0]!, requestId: '   ' }],
  })
  assert.equal(blank.sessionId, 'unknown-session')
  assert.equal(blank.turnId, 'unknown-session:turn')
  assert.equal(blank.parentTurnId, undefined)
  assert.equal(blank.requests[0]?.requestId, 'unknown-session:turn:0')

  const nulOnly = sanitizeTurnPayload({
    ...turns(1)[0]!,
    sessionId: ' \0 ',
    turnId: '\0',
  })
  assert.equal(transformTurnToV2(nulOnly, Buffer.alloc(32)).ok, false)
})

test('spool capacity backpressure rejects excess turns without deleting unconfirmed files', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'spool-cap-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const spool = new DiskSpoolStore({
    spoolDir: paths.spoolDir,
    deadLetterDir: paths.deadLetterDir,
    maxEntries: 2,
  })
  const config = await loadReporterConfig({
    paths,
    env: { TOKTAKEN_API_URL: 'https://primary.test', TOKTAKEN_DEVICE_KEY: 'tt_dev_abcdefgh' },
  })
  const reporter = new TelemetryReporter({ config, spool, logger, fetchImpl: transport(() => undefined) })

  const rejectedIds: string[] = []
  const batch = turns(3)
  const mask = await upstreamMaskKey(config.upstreams[0]!)
  const wire = batch.map((t) => encode(t, mask))
  const stored = await spool.enqueueBatch(wire, {
    upstreamId: config.upstreams[0]!.localId!,
    targetUpstreams: ['default'],
    onRejected: (payload, reason) => {
      assert.equal(reason, 'spool_full')
      rejectedIds.push(payload.turnId)
    },
  })
  assert.equal(stored.length, 2)
  assert.deepEqual(rejectedIds, [wire[2]!.turnId])

  // Original unconfirmed turns 0 and 1 remain intact on disk; turn 2 was never silently evicted over them.
  const onDisk = await spool.list()
  assert.deepEqual(
    onDisk.map((e) => e.payload.turnId).sort(),
    wire.slice(0, 2).map((t) => t.turnId).sort()
  )

  // Updating an existing pending turn while at capacity still succeeds via deduplication.
  const dedup = await reporter.enqueueTurnsDetailed([batch[0]!, batch[2]!])
  assert.equal(dedup.queued, 1)
  assert.equal(dedup.rejected, 1)
  assert.equal(dedup.persistedTurnKeys.size, 1)

  // Once resolved entries are drained, new turns can be enqueued cleanly.
  assert.equal((await reporter.flush()).sent, 2)
  const afterDrain = await reporter.enqueueTurnsDetailed([batch[2]!])
  assert.equal(afterDrain.queued, 1)
  assert.equal(afterDrain.rejected, 0)
  assert.equal((await reporter.flush()).sent, 1)
})

test('spool deduplication distinguishes colon-boundary sessionId/turnId pairs and rejects legacy data', async (t) => {
  const f = await setup(t)
  const turnA: Turn = { ...turns(1)[0]!, sessionId: 'x:y', turnId: 'z' }
  const turnB: Turn = { ...turns(1)[0]!, sessionId: 'x', turnId: 'y:z' }

  const options = { upstreamId: f.config.upstreams[0]!.localId!, targetUpstreams: ['default'] }
  const wire = [turnA, turnB].map((turn) => encode(turn, f.key))
  const stored = await f.spool.enqueueBatch(wire, options)
  assert.equal(stored.length, 2)
  assert.notEqual(stored[0]!.id, stored[1]!.id)
  assert.notEqual(wire[0]!.requests[0]!.requestId, wire[1]!.requests[0]!.requestId)
  const dedupA = await f.spool.enqueueBatch([wire[0]!], options)
  assert.equal(dedupA[0]!.id, stored[0]!.id)
  await assert.rejects(f.spool.enqueue(turnA, options), /Invalid V2/)
  const legacyTurn = turnA
  await mkdir(f.paths.deadLetterDir, { recursive: true })
  await writeFile(
    path.join(f.paths.deadLetterDir, 'dead-legacy.json'),
    JSON.stringify({
      id: 'dead-legacy',
      createdAt: '2026-01-02T00:00:00.000Z',
      attempts: 1,
      lastError: 'HTTP 422',
      payload: legacyTurn,
      deliveries: { default: { status: 'dropped', attempts: 1, lastError: 'HTTP 422' } },
    }),
    'utf8'
  )
  const diag = await inspectDeadLetters({ paths: f.paths, upstreams: f.config.upstreams })
  assert.equal(diag.totalFiles, 1)
  const repair = await repairDeadLetters({ paths: f.paths, upstreams: f.config.upstreams })
  assert.equal(repair.repaired, 0)
  assert.equal((await f.spool.list()).length, 2)
})

test('concurrent FileCursorStore writes preserve all sessions without clobbering or regressing', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cursor-lock-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })

  const writers = Array.from({ length: 16 }, (_, idx) => {
    const store = new FileCursorStore(paths.cursorDir)
    return store.setSessions('codex', [
      {
        sessionId: `sess-${idx}`,
        lastStepIndex: idx + 1,
        lastTurnId: `turn-${idx}`,
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ])
  })
  await Promise.all(writers)

  const reader = new FileCursorStore(paths.cursorDir)
  const snap = await reader.snapshot('codex')
  assert.equal(Object.keys(snap).length, 16)
  for (let idx = 0; idx < 16; idx += 1) {
    assert.equal(snap[`sess-${idx}`]?.lastStepIndex, idx + 1)
  }

  // Concurrent updates on the SAME session never regress a higher step index
  await Promise.all([
    new FileCursorStore(paths.cursorDir).setSessions('codex', [
      { sessionId: 'sess-race', lastStepIndex: 10, lastTurnId: 't10', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]),
    new FileCursorStore(paths.cursorDir).setSessions('codex', [
      { sessionId: 'sess-race', lastStepIndex: 3, lastTurnId: 't3', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]),
    new FileCursorStore(paths.cursorDir).setSessions('codex', [
      { sessionId: 'sess-race', lastStepIndex: 7, lastTurnId: 't7', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]),
  ])
  assert.equal((await reader.getSession('codex', 'sess-race'))?.lastStepIndex, 10)
})

for (const mode of ['http', 'http-426', 'turns_error', 'error', 'close', 'close-on-connect'] as const) {
  test(mode + ' upgrade refusal pauses the binding without fallback, splitting or retries', async (t) => {
    const f = await setup(t)
    let frames = 0
    let posts = 0
    const fetchImpl: typeof fetch = async () => {
      posts++
      if (mode === 'http-426') return new Response(null, { status: 426 })
      // Even a proxy mapping this to a validation status cannot trigger bisection.
      return Response.json({ error: { code: 'E_CLIENT_UPGRADE_REQUIRED' } }, { status: 422 })
    }
    let reporter = f.reporter(fetchImpl)
    if (!mode.startsWith('http')) {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      await once(server, 'listening')
      server.on('connection', (socket) => {
        // A bare policy close frame, without any JSON error, is also a final refusal.
        if (mode === 'close-on-connect') socket.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
        socket.on('message', (raw) => {
        frames++
        if (mode === 'close') return socket.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
        const { seq } = JSON.parse(raw.toString())
        socket.send(JSON.stringify({ type: mode, code: 'E_CLIENT_UPGRADE_REQUIRED', seq, retryable: true }))
        socket.close(1008)
      })})
      const client = new UpstreamWsIngestClient({
        apiUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
        deviceKey: f.config.deviceKey, fetchImpl,
      })
      t.after(async () => { await client.close(); server.close() })
      reporter = new TelemetryReporter({ config: f.config, spool: f.spool, logger, client })
    }
    await reporter.enqueueTurns(turns(8))
    const before = await f.spool.list()
    const summary = await reporter.flush({ historical: true })
    assert.equal(summary.upstreams?.[0]?.pauseReason, 'E_CLIENT_UPGRADE_REQUIRED')
    assert.equal(summary.deferred, 8)
    assert.equal((await f.reporter(fetchImpl).flush()).deferred, 8)
    assert.equal(posts, mode.startsWith('http') ? 1 : 0)
    assert.equal(frames, mode.startsWith('http') || mode === 'close-on-connect' ? 0 : 1)
    assert.deepEqual(await f.spool.list(), before)
    assert.equal((await f.dead()).length, 0)
  })
}

test('historical HTTP 429 waits for Retry-After and resends exactly the pending wire batch', async (t) => {
  const f = await setup(t)
  const times: number[] = []
  const batches: Turn[][] = []
  const reporter = f.reporter(transport((batch) => {
    times.push(Date.now())
    batches.push(batch)
    if (times.length === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
  }))
  await reporter.enqueueTurns(turns(55))
  assert.equal((await reporter.flush({ historical: true })).sent, 55)
  assert.deepEqual(batches.map((b) => b.length), [50, 5, 5])
  assert.deepEqual(batches[1], batches[2])
  assert.ok(times[2]! - times[1]! >= 990)
  assert.equal(await f.spool.count(), 0)
})

test('WS throttle hints defer durable requests independently of realtime', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const frames: string[] = []
  server.on('connection', (socket) => socket.on('message', (raw) => {
    const { seq, type } = JSON.parse(raw.toString())
    frames.push(type)
    socket.send(JSON.stringify({ type: 'turns_error', code: 'E_RATE_LIMIT_EXCEEDED',
      seq, retryable: true, retryAfterMs: 5500 }))
  }))
  const client = new UpstreamWsIngestClient({
    apiUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, deviceKey: 'device',
  })
  t.after(async () => { await client.close(); server.close() })
  const turn = encode(turns(1)[0]!)
  await assert.rejects(client.ingestTurn(turn), (err: unknown) =>
    err instanceof IngestHttpError && err.retryable && err.status === 429 && err.retryAfterMs === 5500)
  await client.sendRealtime({ identityVersion: 2, requests: [{
    requestId: turn.requests[0]!.requestId!, model: 'model', inputTokens: 1, outputTokens: 2,
  }] })
  await t.waitFor(() => assert.deepEqual(frames, ['turns', 'realtime']))
})
