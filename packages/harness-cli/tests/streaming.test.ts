import { identities } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import * as zlib from 'node:zlib'
import {
  collectSessionBatches,
  DiskSpoolStore,
  FileCursorStore,
  orderedMap,
  resolveReporterPaths,
  sessionBatch,
  type HarnessAdapter,
  type SessionCursor,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import { createDefaultHarnessRegistry } from '../src/registry.js'
import { runHistoricalSync } from '../src/sync-runner.js'

const stamp = '2026-01-01T00:00:00.000Z'
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const env = { TOKTAKEN_API_URL: 'https://test.invalid', TOKTAKEN_DEVICE_KEY: 'tt_dev_test_harness' }
async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-stream-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const store = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
  const registry = createDefaultHarnessRegistry({ homeDir })
  const accepted = new Map<string, Turn>()
  const wire: Turn[] = []
  function ack(init?: RequestInit, reject?: (turns: Turn[]) => Response | undefined) {
    const body = JSON.parse(String(init?.body))
    if (body.labels) return Response.json({ data: body })
    const turns: Turn[] = body.turns ?? [body]
    const fault = reject?.(turns)
    if (fault) return fault
    const results = turns.map((turn) => {
      const { harness, sessionId, turnId } = turn
      const key = JSON.stringify([harness, sessionId, turnId])
      const duplicate = accepted.has(key)
      if (duplicate) assert.deepEqual(accepted.get(key), turn)
      accepted.set(key, turn)
      wire.push(turn)
      return { sessionId, turnId, duplicate }
    })
    const duplicateTurns = results.filter((r) => r.duplicate).length
    return Response.json({
      data: body.turns
        ? {
            results,
            totalTurns: turns.length,
            duplicateTurns,
            acceptedTurns: turns.length - duplicateTurns,
          }
        : results[0],
    })
  }
  return { homeDir, paths, store, registry, accepted, wire, ack, ids: await identities(paths, env) }
}

const hasZstd = typeof zlib.zstdCompressSync === 'function'
async function seed(homeDir: string, append = false) {
  const script = new URL('../../scripts/benchmark-corpus.mjs', import.meta.url)
  const { generateCorpus } = await import(script.href)
  await generateCorpus(homeDir, { sessions: 5, turns: 4, requests: 3 }, append)
}
function cursors(rows: SessionCursor[]) {
  return rows
    .map(({ updatedAt, ...rest }) => rest)
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
}
function ordered(turns: Turn[]) {
  return [...turns].sort((a, b) =>
    JSON.stringify([a.sessionId, a.turnId]).localeCompare(JSON.stringify([b.sessionId, b.turnId]))
  )
}

test(
  'seven adapters preserve full payloads and cursors across serial, parallel, warm and append scans',
  { skip: !hasZstd },
  async (t) => {
    const f = await fixture(t)
    const deps = { cursorStore: f.store, logger }
    for (const append of [false, true]) {
      await seed(f.homeDir, append)
      for (const adapter of f.registry.list()) {
        const dataDir = path.join(f.homeDir, adapter.id)
        const opts = { dataDir, concurrency: 1 }
        const serial = await adapter.collectTurns!(opts, deps)
        const parallel = await collectSessionBatches(
          adapter.streamTurns!({ ...opts, concurrency: 4 }, deps)
        )
        assert.deepEqual(parallel.turns, serial.turns, adapter.id)
        assert.deepEqual(cursors(parallel.cursorUpdates), cursors(serial.cursorUpdates))
        assert.equal(serial.turns.length, (append ? 1 : 20) * (adapter.id === 'openclaw' ? 2 : 1))
        const sync = () =>
          runHistoricalSync({
            paths: f.paths,
            env,
            adapters: [adapter],
            dataDir,
            writeOut() {},
            chunkSize: 3,
            concurrency: 4,
            fetchImpl: async (_, init) => f.ack(init),
          })
        f.wire.length = 0
        const result = await sync()
        assert.equal(result.exitCode, 0)
        assert.equal(result.totalSessions, serial.scannedSessions)
        assert.equal(result.totalRequests, serial.turns.length * 3)
        assert.deepEqual(f.wire, serial.turns.map(f.ids.turn), adapter.id)
        const snapshot = await f.store.snapshot(adapter.id)
        const reference = await adapter.collectTurns!({ ...opts, includeReported: true }, deps)
        assert.deepEqual(
          cursors(Object.values(snapshot)),
          cursors(reference.cursorUpdates),
          adapter.id
        )
        assert.deepEqual(
          ordered(
            [...f.accepted.values()].filter((turn) => turn.harness === reference.turns[0]!.harness)
          ),
          ordered(reference.turns.map(f.ids.turn)),
          adapter.id
        )
        const warm = await sync()
        assert.equal(warm.totalTurns, 0)
        assert.equal(warm.adapterStats[0]?.scan?.full, 0)
        assert.deepEqual(await f.store.snapshot(adapter.id), snapshot)
      }
    }
    assert.equal(f.accepted.size, 168)
  }
)

for (const fault of ['rejection', 'interruption'] as const) {
  test(
    `OpenClaw isolates SQLite and legacy JSONL cursors through second-source ${fault}`,
    { skip: !hasZstd },
    async (t) => {
      const f = await fixture(t)
      await seed(f.homeDir)
      const adapter = f.registry.require('openclaw')
      const dataDir = path.join(f.homeDir, adapter.id)
      const legacy = path.join(dataDir, 'agents', 'main', 'sessions', 'session-xxxx0.jsonl')
      const id = 'db-session-xxxx0'
      // Same session ID across SQLite and legacy JSONL, with three mirrored turns
      // and one independent terminal branch known only to the legacy transcript.
      const text = await readFile(legacy, 'utf8')
      await writeFile(legacy, text.replace('session-xxxx0', id).replace('a3-2', 'legacy-terminal'))
      const options = { paths: f.paths, env, dataDir, chunkSize: 4, concurrency: 1, writeOut() {} }
      const stream = adapter.streamTurns!.bind(adapter)
      const wrapped = Object.create(adapter) as HarnessAdapter
      const findSourceCursor = async (sessionPrefix: string, source: 'sqlite' | 'jsonl') => {
        const snapshot = await f.store.snapshot(adapter.id)
        const key = Object.keys(snapshot).find((k) =>
          k.startsWith(`${sessionPrefix}:source:${source}:`)
        )
        return key ? snapshot[key] ?? null : null
      }
      let reachedLegacy = false
      wrapped.streamTurns = async function* (opts, deps) {
        for await (const batch of stream(opts, deps)) {
          if (batch.turns.some((turn) => turn.turnId.endsWith('legacy-terminal'))) {
            reachedLegacy = true
            assert.equal(f.accepted.size, 20)
            // SQLite source is already durably ACKed; legacy JSONL source is not committed yet.
            assert.ok(await findSourceCursor(id, 'sqlite'))
            assert.equal(await findSourceCursor(id, 'jsonl'), null)
            if (fault === 'interruption') throw new Error('interrupted before JSONL')
          }
          yield batch
        }
      }
      const start = () =>
        runHistoricalSync({
          ...options,
          adapters: [wrapped],
          fetchImpl: async (_, init) =>
            f.ack(init, (turns) =>
              turns.some((turn) => turn.turnId === f.ids.id(id + ':entry:legacy-terminal'))
                ? new Response(null, { status: 422 })
                : undefined
            ),
        })
      if (fault === 'interruption') await assert.rejects(start, /interrupted before JSONL/)
      else {
        assert.equal((await start()).exitCode, 1)
        assert.ok(await findSourceCursor('db-session-xxxx1', 'sqlite'))
        assert.equal(f.wire.length, 36)
      }
      assert.ok(reachedLegacy)
      assert.ok(await findSourceCursor(id, 'sqlite'))
      assert.equal(await findSourceCursor(id, 'jsonl'), null)
      const retry = () =>
        runHistoricalSync({
          ...options,
          adapters: [adapter],
          fetchImpl: async (_, init) => f.ack(init),
        })
      assert.equal((await retry()).exitCode, 0)
      assert.equal(f.accepted.size, 37)
      assert.ok((await findSourceCursor(id, 'jsonl'))?.lastTurnId?.endsWith('legacy-terminal'))
      assert.equal((await retry()).totalTurns, 0)
    }
  )
}

test('blocked ACK bounds the producer to the upload chunk plus the ordered prefetch window', async (t) => {
  const f = await fixture(t)
  const adapter = f.registry.require('pi')
  let produced = 0
  let read = 0
  let active = 0
  let peak = 0
  let finished = false
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    started = resolve
  })
  const stream: HarnessAdapter = {
    ...adapter,
    getStatus: adapter.getStatus.bind(adapter),
    handleHook: adapter.handleHook.bind(adapter),
    install: adapter.install.bind(adapter),
    uninstall: adapter.uninstall.bind(adapter),
    async *streamTurns(opts) {
      try {
        const inputs = Array.from({ length: 40 }, (_, i) => i)
        const reads = orderedMap(inputs, opts.concurrency, async (index) => {
          read++
          peak = Math.max(peak, ++active)
          await setImmediate()
          active--
          return index
        })
        for await (const index of reads) {
          assert.equal(index, produced++)
          const sessionId = 's' + index
          yield sessionBatch(
            undefined,
            [
              {
                sessionId,
                harness: 'pi',
                turnId: 'turn',
                endedAt: stamp,
                durationMs: 10,
                requests: [
                  {
                    requestId: 'r' + index,
                    type: 'main',
                    model: 'test',
                    durationMs: 10,
                    usage: { inputTokens: 10, outputTokens: 5 },
                  },
                ],
              },
            ],
            [{ sessionId, lastStepIndex: 1, updatedAt: stamp }]
          )
        }
      } finally {
        finished = true
      }
    },
  }
  const result = runHistoricalSync({
    paths: f.paths,
    env,
    adapters: [stream],
    writeOut() {},
    chunkSize: 5,
    concurrency: 3,
    fetchImpl: async (_, init) => {
      started()
      await gate
      return f.ack(init)
    },
  })
  await blocked
  try {
    await setImmediate()
    assert.equal(produced, 5)
    assert.equal(read, 7)
    assert.equal(peak, 3)
    assert.equal(await new DiskSpoolStore(f.paths).count(), 5)
    assert.deepEqual(await f.store.snapshot('pi'), {})
  } finally {
    release()
  }
  assert.equal((await result).flushSummary?.sent, 40)
  assert.equal(finished, true)
  assert.equal(active, 0)
})

test('early return observes later read failures and settles already started reads', async () => {
  let finished = 0
  const iterator = orderedMap([0, 1, 2, 3, 4], 3, async (i) => {
    try {
      if (i === 1) throw Error('unconsumed')
      if (i === 2) await setImmediate()
      return i
    } finally {
      finished++
    }
  })
  assert.equal((await iterator.next()).value, 0)
  await iterator.return(undefined)
  assert.equal(finished, 3)
  await assert.rejects(async () => {
    for await (const value of orderedMap([1, 2, 3], 2, async (i) => {
      if (i === 2) throw Error('failed read')
      return i
    }))
      assert.equal(value, 1)
  }, /failed read/)
})

for (const fault of [422, 500, 'empty ACK', 'interrupt'] as const) {
  test(
    `stream restart after ${fault} never commits a partial session or hides it in scan-state`,
    { skip: !hasZstd },
    async (t) => {
      const f = await fixture(t)
      await seed(f.homeDir)
      const adapter = f.registry.require('claude-code')
      const dataDir = path.join(f.homeDir, adapter.id)
      const opts = { paths: f.paths, env, dataDir, chunkSize: 3, concurrency: 2, writeOut() {} }
      const stream = adapter.streamTurns!.bind(adapter)
      const interrupted = Object.create(adapter) as HarnessAdapter
      let closed = false
      let yielded = 0
      interrupted.streamTurns = async function* (options, deps) {
        try {
          for await (const batch of stream(options, deps)) {
            yielded++
            yield batch
            if (fault === 'interrupt' && yielded === 2) throw Error('simulated interruption')
          }
        } finally {
          closed = true
        }
      }
      const start = () =>
        runHistoricalSync({
          ...opts,
          adapters: [interrupted],
          fetchImpl: async (_, init) =>
            f.ack(init, (turns) => {
              if (
                !turns.some(
                  (turn) => turn.sessionId === f.ids.id('session-xxxx1', 'session') && turn.turnId === f.ids.id('session-xxxx1:u1')
                )
              )
                return
              if (fault === 'empty ACK')
                return Response.json({
                  data: {
                    totalTurns: turns.length,
                    acceptedTurns: turns.length,
                    duplicateTurns: 0,
                    results: [],
                  },
                })
              if (typeof fault === 'number') return new Response(null, { status: fault })
            }),
        })
      if (fault === 'interrupt') await assert.rejects(start, /simulated interruption/)
      else assert.equal((await start()).exitCode, 1)
      assert.equal(closed, true)
      assert.equal(await f.store.getSession('claude-code', 'session-xxxx1'), null)
      if (fault === 'empty ACK') assert.equal(yielded, 2)
      const retry = () =>
        runHistoricalSync({
          ...opts,
          adapters: [adapter],
          fetchImpl: async (_, init) => f.ack(init),
        })
      assert.equal((await retry()).exitCode, 0)
      assert.equal(f.accepted.size, 20)
      assert.equal(await new DiskSpoolStore(f.paths).count(), 0)
      assert.equal(Object.keys(await f.store.snapshot('claude-code')).length, 5)
      const warm = await retry()
      assert.equal(warm.totalTurns, 0)
      assert.equal(warm.adapterStats[0]?.scan?.skipped, 5)
    }
  )
}
