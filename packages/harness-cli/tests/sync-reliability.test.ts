import { identities } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import * as zlib from 'node:zlib'
import {
  DiskSpoolStore,
  FileCursorStore,
  HarnessRegistry, loadReporterConfig, TelemetryReporter,
  resolveReporterPaths,
  updateStoredConfig,
  upsertUpstreamConfig,
  type HarnessAdapter,
  type SessionCursor,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import { createDefaultHarnessRegistry } from '../src/registry.js'
import { runHook } from '../src/hook.js'
import { runHistoricalSync, type RunHistoricalSyncOptions } from '../src/sync-runner.js'

const recent = '2026-01-02T00:00:00.000Z'
const since = new Date('2025-01-01')
const key = 'tt_dev_reliability_test'
const logger = { debug() {}, warn() {}, info() {}, error() {} }

function turn(sessionId: string, turnId: string, endedAt = recent): Turn {
  return {
    harness: 'pi',
    sessionId,
    turnId,
    endedAt,
    durationMs: 100,
    requests: [
      {
        requestId: 'r-' + turnId,
        type: 'main',
        model: 'model',
        durationMs: 100,
        usage: { inputTokens: 2, outputTokens: 1 },
      },
    ],
  }
}

function adapterFor(input: Turn[], extraKeys: string[] = []): HarnessAdapter {
  const unsupported = async (): Promise<never> => {
    throw new Error('unused')
  }
  return {
    id: 'pi',
    displayName: 'Pi',
    description: '',
    supportedEvents: [],
    install: unsupported,
    uninstall: unsupported,
    getStatus: unsupported,
    handleHook: unsupported,
    async collectTurns(options, { cursorStore }) {
      const turns: Turn[] = []
      const updates = new Map<string, SessionCursor>()
      for (const [index, item] of input.entries()) {
        const cursor = await cursorStore.getSession('pi', item.sessionId)
        if (!options.includeReported && cursor && cursor.lastStepIndex >= index) continue
        if (options.since && Date.parse(item.endedAt) < options.since.getTime()) continue
        turns.push(item)
        updates.set(item.sessionId, {
          sessionId: item.sessionId,
          lastStepIndex: index,
          updatedAt: recent,
        })
      }
      for (const sessionId of extraKeys) {
        updates.set(sessionId, { sessionId, lastStepIndex: 99, updatedAt: recent })
      }
      // Emulate an older adapter that supplies ordinary cursorUpdates under --since.
      return { scannedSessions: updates.size, turns, cursorUpdates: [...updates.values()] }
    },
  }
}

type Fault = (batch: Turn[], host: string) => Response | undefined
async function setup(t: TestContext, multi = false) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sync-reliability-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  await updateStoredConfig({ apiUrl: 'https://primary.test', deviceKey: key }, paths)
  if (multi)
    await upsertUpstreamConfig(
      { name: 'secondary', apiUrl: 'https://secondary.test', deviceKey: key },
      paths
    )
  const spool = new DiskSpoolStore(paths)
  const config = await loadReporterConfig({ paths, env: {} })
  const reporter = new TelemetryReporter({ config, spool, logger })
  const ids = await identities(paths)
  const secondary = multi ? await identities(paths, {}, 1) : ids
  const cursors = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
  const seen = new Set<string>()
  const calls: string[] = []
  const output: string[] = []
  let fault: Fault = () => undefined
  const fetchImpl: typeof fetch = async (input, init) => {
    const host = new URL(String(input)).hostname
    const payload = JSON.parse(String(init?.body))
    if (payload.labels) return Response.json({ data: payload })
    const batch: Turn[] = payload.turns ?? [payload]
    calls.push(host)
    const failed = fault(batch, host)
    if (failed) return failed
    const results = batch.map(({ sessionId, turnId }) => {
      const identity = JSON.stringify([host, sessionId, turnId])
      const duplicate = seen.has(identity)
      seen.add(identity)
      return { sessionId, turnId, duplicate }
    })
    const duplicateTurns = results.filter((item) => item.duplicate).length
    return Response.json({
      data: payload.turns
        ? {
            results,
            totalTurns: batch.length,
            acceptedTurns: batch.length - duplicateTurns,
            duplicateTurns,
          }
        : results[0],
    })
  }
  const sync = (adapter: HarnessAdapter, options: Partial<RunHistoricalSyncOptions> = {}) =>
    runHistoricalSync({
      paths,
      env: {},
      writeOut: (value) => output.push(value),
      adapters: [adapter],
      fetchImpl,
      ...options,
    })
  return {
    paths,
    homeDir, ids, secondary, reporter,
    calls,
    seen,
    spool,
    cursors,
    output,
    sync,
    fail: (fn: Fault) => {
      fault = fn
    },
  }
}

test('malformed HTTP success keeps every cursor and every spool file until an idempotent retry', async (t) => {
  const f = await setup(t)
  const input = Array.from({ length: 8 }, (_, i) => turn('s' + i, 't' + i))
  const adapter = adapterFor(input)
  for (const problem of ['empty', 'short', 'wrong-id', 'wrong-session', 'nonboolean', 'totals']) {
    f.fail((batch, host) => {
      const results = batch.map(({ sessionId, turnId }) => {
        // The server committed the batch, but its reply cannot be trusted.
        f.seen.add(JSON.stringify([host, sessionId, turnId]))
        return { sessionId, turnId, duplicate: false }
      })
      if (problem === 'empty') results.length = 0
      if (problem === 'short') results.pop()
      if (problem === 'wrong-id') results[7]!.turnId = 'other'
      if (problem === 'wrong-session') results[7]!.sessionId = 'other'
      if (problem === 'nonboolean') Object.assign(results[7]!, { duplicate: 0 })
      return Response.json({
        data: {
          results,
          totalTurns: 8,
          acceptedTurns: problem === 'totals' ? 7 : 8,
          duplicateTurns: 0,
        },
      })
    })
    const result = await f.sync(adapter)
    assert.equal(result.exitCode, 1)
    assert.equal(result.flushSummary?.deferred, 8)
    const queue = await f.spool.list()
    assert.equal(queue.length, 8)
    assert.ok(
      queue.every((item) => item.attempts === 0 && item.deliveries?.default?.status === 'pending')
    )
    for (const item of input) assert.equal(await f.cursors.getSession('pi', item.sessionId), null)
  }
  f.fail(() => undefined)
  const recovered = await f.sync(adapter)
  assert.equal(recovered.exitCode, 0)
  assert.equal(recovered.flushSummary?.duplicates, 8)
  assert.equal(await f.spool.count(), 0)
  assert.equal((await f.sync(adapter)).totalTurns, 0)
  assert.equal(f.seen.size, 8)
})

test('site-wide 500 pauses after two calls, leaves 100 pending and resumes after restart', async (t) => {
  const f = await setup(t)
  const adapter = adapterFor(Array.from({ length: 100 }, (_, i) => turn('same', 't-' + i)))
  f.fail(() => new Response(null, { status: 500 }))
  const result = await f.sync(adapter)
  assert.equal(result.exitCode, 1)
  assert.equal(result.flushSummary?.dropped, 0)
  assert.equal(result.flushSummary?.deferred, 100)
  assert.equal(f.calls.length, 2)
  assert.equal(await f.spool.count(), 100)
  assert.equal(await f.cursors.getSession('pi', 'same'), null)
  f.fail(() => undefined)
  const recovered = await f.sync(adapter, { chunkSize: 25 })
  assert.equal(recovered.exitCode, 0)
  assert.equal(recovered.flushSummary?.sent, 100)
  assert.equal(recovered.flushSummary?.duplicates, 0)
  assert.equal((await f.cursors.getSession('pi', 'same'))?.lastStepIndex, 99)
  assert.equal(await f.spool.count(), 0)
})

test('empty sync drains selected pending targets, dry-run and disabled leave them intact', async (t) => {
  const f = await setup(t, true)
  const empty = adapterFor([])
  await f.reporter.enqueueTurns([turn('s', 'queued')])
  assert.equal((await f.sync(empty, { dryRun: true })).exitCode, 0)
  assert.equal((await f.sync(empty, { env: { TOKTAKEN_DISABLED: '1' } })).exitCode, 0)
  assert.equal(f.calls.length, 0)
  f.fail(() => new Response(null, { status: 503 }))
  const failed = await f.sync(empty, { targetUpstreams: ['secondary'] })
  assert.equal(failed.exitCode, 1)
  assert.equal(failed.flushSummary?.deferred, 1)
  assert.deepEqual(f.calls, ['secondary.test'])
  f.fail(() => undefined)
  const recovered = await f.sync(empty, { targetUpstreams: ['secondary'] })
  assert.equal(recovered.exitCode, 0)
  assert.equal(recovered.flushSummary?.sent, 1)
  assert.equal(await f.spool.count(), 1)
  const rest = await f.sync(empty)
  assert.equal(rest.exitCode, 0)
  assert.equal(rest.flushSummary?.sent, 1)
  assert.equal(await f.spool.count(), 0)
  assert.match(f.output.join(''), /Flush result: sent=1/)
})

test('partial progress never shadows full history, even with legacy cursor metadata', async (t) => {
  const f = await setup(t)
  const adapter = adapterFor([turn('s', 'old', '2024-01-01'), turn('s', 'new')])
  const partial = await f.sync(adapter, { since })
  assert.equal(partial.totalTurns, 1)
  assert.equal(partial.exitCode, 0)
  assert.equal(await f.cursors.getSession('pi', 's'), null)
  const window = new FileCursorStore(f.paths.cursorDir, { configDir: f.paths.configDir, since })
  assert.equal((await window.getSession('pi', 's'))?.lastStepIndex, 1)
  assert.equal((await f.sync(adapter, { since })).totalTurns, 0)
  assert.equal(
    (await f.sync(adapter, { since: new Date('2023-01-01'), dryRun: true })).totalTurns,
    2
  )
  const full = await f.sync(adapter)
  assert.equal(full.totalTurns, 2)
  assert.equal(full.flushSummary?.sent, 1)
  assert.equal(full.flushSummary?.duplicates, 1)
  assert.equal(f.seen.size, 2)
  assert.equal((await f.sync(adapter)).totalTurns, 0)
  await f.cursors.setSessions('pi', [{ sessionId: 's', lastStepIndex: 0, updatedAt: recent }])
  assert.equal(
    (await new FileCursorStore(f.paths.cursorDir, { configDir: f.paths.configDir }).getSession('pi', 's'))?.lastStepIndex,
    1
  )
})

for (const status of [422, 500]) {
  test(
    'holds only sessions with unconfirmed ' + status + ' across chunks, aliases and upstreams',
    async (t) => {
      const f = await setup(t, true)
      const adapter = adapterFor(
        [
          turn('blocked', 'bad'),
          turn('healthy', 'good'),
          turn('healthy', 'also-good'),
          turn('blocked', 'later'),
          turn('other', 'third'),
          turn('other', 'fourth'),
        ],
        [
          'healthy:agent:one',
          'healthy:subagent:two',
          'blocked:agent:one',
          'blocked:subagent:two',
          'unknown',
        ]
      )
      f.fail((batch, host) =>
        host === 'secondary.test' && batch.some((item) => item.turnId === f.secondary.id('bad'))
          ? new Response(null, { status })
          : undefined
      )
      const failed = await f.sync(adapter, { chunkSize: 3 })
      assert.equal(failed.exitCode, 1)
      assert.equal(failed.flushSummary?.sent, 11)
      assert.equal(failed.flushSummary?.dropped, status === 422 ? 1 : 0)
      assert.equal(failed.flushSummary?.deferred, status === 500 ? 1 : 0)
      for (const id of ['healthy', 'healthy:agent:one', 'healthy:subagent:two', 'other']) {
        assert.ok(await f.cursors.getSession('pi', id), id)
      }
      for (const id of ['unknown', 'blocked', 'blocked:agent:one', 'blocked:subagent:two']) {
        assert.equal(await f.cursors.getSession('pi', id), null, id)
      }
      f.fail(() => undefined)
      const recovered = await f.sync(adapter, { chunkSize: 3 })
      assert.equal(recovered.totalTurns, 2)
      assert.equal(recovered.exitCode, 0)
      assert.equal(f.seen.size, 12)
      assert.equal(await f.spool.count(), 0)
      assert.ok(await f.cursors.getSession('pi', 'blocked:agent:one'))
      assert.equal((await f.sync(adapter)).totalTurns, 0)
    }
  )
}

test('selective sync cannot claim delivery to every enabled upstream', async (t) => {
  const f = await setup(t, true)
  const adapter = adapterFor([turn('s', 'a')])
  assert.equal((await f.sync(adapter, { targetUpstreams: ['default'] })).exitCode, 0)
  assert.equal(await f.cursors.getSession('pi', 's'), null)
  assert.equal((await f.sync(adapter)).flushSummary?.duplicates, 1)
  assert.ok(await f.cursors.getSession('pi', 's'))
  assert.equal(f.seen.size, 2)
})

test('all seven adapters isolate partial progress, skip verified inputs and recover rolled-back cursors', async (t) => {
  const f = await setup(t)
  const registry = createDefaultHarnessRegistry({ homeDir: f.homeDir })
  const ts = Date.parse(recent)
  const sid = '11111111-2222-3333-4444-555555555555'
  const fixtures = new Map<string, [string, unknown[]]>([
    [
      'antigravity-cli',
      [
        'brain/' + sid + '/.system_generated/logs/transcript.jsonl',
        [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: recent },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: recent,
            model: 'gemini',
            input_tokens: 10,
            output_tokens: 1,
          },
        ],
      ],
    ],
    [
      'claude-code',
      [
        'project/' + sid + '.jsonl',
        [
          {
            type: 'user',
            uuid: 'user',
            sessionId: sid,
            timestamp: recent,
            message: { role: 'user', content: 'hi' },
          },
          {
            type: 'assistant',
            uuid: 'assistant',
            sessionId: sid,
            timestamp: recent,
            message: {
              id: 'msg',
              model: 'claude',
              stop_reason: 'end_turn',
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        ],
      ],
    ],
    [
      'codex',
      [
        'rollout-test.jsonl',
        [
          { type: 'session_meta', timestamp: recent, payload: { id: sid, source: 'cli' } },
          { type: 'turn_context', timestamp: recent, payload: { turn_id: 't', model: 'gpt-5' } },
          {
            type: 'token_usage_record',
            timestamp: recent,
            payload: {
              turn_id: 't',
              response_id: 'r',
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
          {
            type: 'event_msg',
            timestamp: recent,
            payload: { type: 'task_complete', turn_id: 't' },
          },
        ],
      ],
    ],
    [
      'pi',
      [
        'pi-session.jsonl',
        [
          { type: 'session', id: sid, version: 3, timestamp: recent },
          {
            type: 'message',
            id: 'u',
            timestamp: recent,
            message: { role: 'user', content: 'hi', timestamp: ts },
          },
          {
            type: 'message',
            id: 'a',
            timestamp: recent,
            message: {
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-5',
              timestamp: ts,
              stopReason: 'stop',
              usage: { input: 10, output: 1 },
            },
          },
        ],
      ],
    ],
    [
      'openclaw',
      [
        'agents/main/sessions/openclaw-session.jsonl',
        [
          { type: 'session', id: sid, timestamp: recent },
          {
            type: 'message',
            id: 'u',
            timestamp: recent,
            message: { role: 'user', content: 'hi', timestamp: ts },
          },
          {
            type: 'message',
            id: 'a',
            parentId: 'u',
            timestamp: recent,
            message: {
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-5',
              timestamp: ts + 10,
              stopReason: 'end_turn',
              usage: { input: 10, output: 1 },
            },
          },
        ],
      ],
    ],
    [
      'deepseek-harness',
      [
        'session.v4.jsonl.zstd',
        [
          { type: 'session', version: 4, id: sid, origin: 'main', isSeeded: false },
          { type: 'turn/start', seq: 1, time: ts, data: {} },
          {
            type: 'assistant/message',
            seq: 2,
            time: ts + 1,
            data: {
              message: { source: { model: 'deepseek-flash', provider: 'deepseek-official' } },
              usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
            },
          },
          { type: 'turn/end', seq: 3, time: ts + 2, data: {} },
        ],
      ],
    ],
  ])
  for (const id of [...fixtures.keys(), 'opencode']) {
    if (id === 'deepseek-harness' && typeof zlib.zstdCompressSync !== 'function') continue
    const dataDir = path.join(f.homeDir, id)
    await mkdir(dataDir, { recursive: true })
    if (id === 'opencode') {
      const db = new DatabaseSync(path.join(dataDir, 'opencode.db'))
      try {
        db.exec(
          'CREATE TABLE session (id, parent_id, directory, version, time_created, time_updated);' +
            'CREATE TABLE message (id, session_id, time_created, time_updated, data);' +
            'CREATE TABLE part (session_id, message_id, time_created, data);'
        )
        db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)').run(sid, '', '1', ts, ts + 2)
        const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
        message.run('u', sid, ts, ts, JSON.stringify({ role: 'user' }))
        message.run(
          'a',
          sid,
          ts + 1,
          ts + 2,
          JSON.stringify({
            role: 'assistant',
            time: { created: ts + 1, completed: ts + 2 },
            finish: 'stop',
            tokens: { output: 1 },
          })
        )
      } finally {
        db.close()
      }
    } else {
      const [relative, rows] = fixtures.get(id)!
      const file = path.join(dataDir, relative)
      await mkdir(path.dirname(file), { recursive: true })
      const jsonl = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
      await writeFile(file, id === 'deepseek-harness' ? zlib.zstdCompressSync(jsonl) : jsonl)
    }
    const adapter = registry.require(id)
    const partial = await adapter.collectTurns!(
      { dataDir, since },
      { cursorStore: f.cursors, logger }
    )
    assert.equal(partial.turns.length, 1, id)
    assert.deepEqual(partial.cursorUpdates, [], id)
    assert.equal(partial.partialCursorUpdates?.length, 1, id)
    const sessionId = partial.partialCursorUpdates![0]!.sessionId
    assert.equal((await f.sync(adapter, { dataDir, since })).exitCode, 0, id)
    assert.equal(await f.cursors.getSession(id, sessionId), null, id)
    assert.ok(await new FileCursorStore(f.paths.cursorDir, { configDir: f.paths.configDir, since }).getSession(id, sessionId), id)
    assert.equal((await f.sync(adapter, { dataDir })).totalTurns, 1, id)
    assert.ok(await f.cursors.getSession(id, sessionId), id)
    const repeat = await f.sync(adapter, { dataDir })
    assert.equal(repeat.totalTurns, 0, id)
    assert.equal(repeat.adapterStats[0]?.scan?.skipped, 1, id)
    assert.equal(repeat.adapterStats[0]?.scan?.full, 0, id)
    await f.cursors.resetSessions(id, [(await f.cursors.getSession(id, sessionId))!])
    const rollback = await f.sync(adapter, { dataDir })
    assert.equal(rollback.totalTurns, 1, id)
    assert.equal(rollback.flushSummary?.duplicates, 1, id)
    assert.equal(rollback.adapterStats[0]?.scan?.skipped, 0, id)

    if (id === 'opencode' || id === 'claude-code') continue // dedicated WAL and anchor tests
    const [relative, events] = fixtures.get(id)!
    const more = events.slice(id === 'antigravity-cli' ? 0 : 1).map((row, i) => {
      const event = row as Record<string, unknown>
      switch (id) {
        case 'deepseek-harness':
          return { ...event, seq: i + 4, time: ts + 100 + i }
        case 'pi':
          return { ...event, id: 'extra-' + i }
        case 'openclaw':
          return {
            ...event,
            id: 'extra-' + i,
            ...(event.parentId ? { parentId: 'extra-' + (i - 1) } : { parentId: 'a' }),
          }
        case 'antigravity-cli':
          return { ...event, step_index: i + 2 }
        case 'codex':
          return {
            ...event,
            payload: { ...(event.payload as object), turn_id: 'next', response_id: 'extra' },
          }
        default:
          throw new Error(id)
      }
    })
    const appended = more.map((row) => JSON.stringify(row)).join('\n') + '\n'
    const file = path.join(dataDir, relative)
    await appendFile(file, id === 'deepseek-harness' ? zlib.zstdCompressSync(appended) : appended)
    const reference = await adapter.collectTurns!(
      { dataDir, includeReported: true },
      { cursorStore: f.cursors, logger }
    )
    assert.equal(reference.turns.length, 2, id)
    const wire: Turn[] = []
    f.fail((batch) => {
      wire.push(...batch)
      return undefined
    })
    assert.equal((await f.sync(adapter, { dataDir })).totalTurns, 1, id)
    assert.deepEqual(wire, reference.turns.slice(1).map(f.ids.turn), id)
    assert.equal((await f.sync(adapter, { dataDir })).adapterStats[0]?.scan?.skipped, 1, id)
    const original = events.map((row) => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(file, id === 'deepseek-harness' ? zlib.zstdCompressSync(original) : original)
    wire.length = 0
    assert.equal((await f.sync(adapter, { dataDir })).totalTurns, 1, id)
    assert.deepEqual(wire, reference.turns.slice(0, 1).map(f.ids.turn), id)
  }
})

test('singleton chunks allow one independent 500 probe across staging boundaries', async (t) => {
  const f = await setup(t)
  const adapter = adapterFor([turn('bad', 'a'), turn('good', 'b'), turn('good', 'c')])
  f.fail(() => new Response(null, { status: 500 }))
  const outage = await f.sync(adapter, { chunkSize: 1 })
  assert.equal(outage.exitCode, 1)
  assert.equal(f.calls.length, 2)
  assert.equal(await f.cursors.getSession('pi', 'good'), null)
  f.fail((batch) =>
    batch.some((item) => item.turnId === f.ids.id('a')) ? new Response(null, { status: 500 }) : undefined
  )
  const isolated = await f.sync(adapter, { chunkSize: 1 })
  assert.equal(isolated.exitCode, 1)
  assert.equal(isolated.flushSummary?.sent, 2)
  assert.equal(await f.cursors.getSession('pi', 'bad'), null)
  assert.equal((await f.cursors.getSession('pi', 'good'))?.lastStepIndex, 2)
})

test('selective replay sends only its own V2 payload while a sibling remains pending', async (t) => {
  const f = await setup(t, true)
  const input = turn('s', 'a')
  await f.reporter.enqueueTurns([input], { targetUpstreams: ['secondary'] })
  const result = await f.sync(adapterFor([input]), { targetUpstreams: ['default'] })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(f.calls, ['primary.test'])
  assert.equal(await f.spool.count(), 1)
  assert.equal(await f.cursors.getSession('pi', 's'), null)
})

test('a deferred backlog item holds the same session even if its newer turn succeeds', async (t) => {
  const f = await setup(t)
  await f.reporter.enqueueTurns([turn('same', 'old')])
  f.fail((batch) =>
    batch.some((item) => item.turnId === f.ids.id('old')) ? new Response(null, { status: 413 }) : undefined
  )
  const result = await f.sync(adapterFor([turn('same', 'new'), turn('other', 'good')]))
  assert.equal(result.exitCode, 1)
  assert.equal(result.flushSummary?.sent, 2)
  assert.equal(result.flushSummary?.deferred, 1)
  assert.equal(await f.cursors.getSession('pi', 'same'), null)
  assert.ok(await f.cursors.getSession('pi', 'other'))
})

test('runHook with all upstreams disabled does not advance cursor so sync recovers after re-enabling', async (t) => {
  const f = await setup(t)
  await upsertUpstreamConfig(
    { name: 'default', apiUrl: 'https://primary.test', deviceKey: key, enabled: false },
    f.paths
  )

  const inputTurn = turn('hook-sess-1', 'hook-turn-1')
  const registry = new HarnessRegistry()
  const hookAdapter: HarnessAdapter = {
    ...adapterFor([inputTurn]),
    id: 'pi',
    async handleHook() {
      return {
        turns: [inputTurn],
        cursorUpdates: [
          {
            sessionId: inputTurn.sessionId,
            lastStepIndex: 1,
            lastTurnId: inputTurn.turnId,
            updatedAt: recent,
          },
        ],
        stdoutJson: {},
      }
    },
  }
  registry.register(hookAdapter)

  let out = ''
  const exitCode = await runHook({
    argv: ['hook', 'pi', 'Stop'],
    paths: f.paths,
    env: {},
    registry,
    stdinText: '{}',
    stdout: (chunk) => {
      out += chunk
    },
  })
  assert.equal(exitCode, 0)
  assert.equal(out.trim(), '{}')
  assert.equal(await f.spool.count(), 0)
  assert.equal(await f.cursors.getSession('pi', inputTurn.sessionId), null)

  // Re-enable upstream and run normal sync -> turn is recovered cleanly without data loss
  await upsertUpstreamConfig(
    { name: 'default', apiUrl: 'https://primary.test', deviceKey: key, enabled: true },
    f.paths
  )
  const recovered = await f.sync(hookAdapter)
  assert.equal(recovered.exitCode, 0)
  assert.equal(recovered.totalTurns, 1)
  assert.equal(f.seen.size, 1)
  assert.equal((await f.cursors.getSession('pi', inputTurn.sessionId))?.lastStepIndex, 0)
})
