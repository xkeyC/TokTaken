import { identities } from './wire-fixture.js'
import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import {
  DiskSpoolStore,
  FileCursorStore,
  resolveReporterPaths,
  updateStoredConfig,
  upsertUpstreamConfig,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import { createDefaultHarnessRegistry } from '../src/registry.js'
import { runHistoricalSync, type RunHistoricalSyncOptions } from '../src/sync-runner.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const sid = 'session-one'
const start = Date.parse('2026-01-02T00:00:00Z')
const time = (ms: number) => new Date(start + ms).toISOString()
const rows = (...lines: unknown[]) =>
  lines.map((line) => JSON.stringify(line)).join('\r\n') + '\r\n'
const prompt = (id: string | undefined, ms = 0) => ({
  type: 'user',
  uuid: id,
  timestamp: time(ms),
  sessionId: sid,
  message: { role: 'user', content: '多字节 🎯' },
})
const reply = (id: string | undefined, ms = 2000, stop = 'end_turn') => ({
  type: 'assistant',
  timestamp: time(ms),
  sessionId: sid,
  message: {
    id,
    model: 'claude-opus',
    stop_reason: stop,
    usage: {
      input_tokens: 157,
      output_tokens: 10,
      cache_read_input_tokens: 11,
      cache_creation_input_tokens: 10,
      cache_creation: { ephemeral_1h_input_tokens: 4 },
      output_tokens_details: { thinking_tokens: 6 },
    },
  },
})
const complete = (id: string, ms = 0) => rows(prompt(id, ms), reply('msg-' + id, ms + 2000))

async function fixture(t: TestContext, id = 'claude-code') {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-scan-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const dataDir = path.join(homeDir, 'data')
  const project = path.join(dataDir, 'project')
  await mkdir(project, { recursive: true })
  const file = path.join(project, sid + '.jsonl')
  const adapter = createDefaultHarnessRegistry({ homeDir }).require(id)
  const manifest = path.join(paths.scanStateDir, id + '.json')
  const store = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
  const cursor = () => store.getSession(id, sid)
  await updateStoredConfig({ apiUrl: 'https://primary.test', deviceKey: 'tt_dev_abcdefgh' }, paths)
  const ids = await identities(paths)
  const accepted = new Set<string>()
  const uploaded: Turn[] = []
  let failure = ''
  const fetchImpl: typeof fetch = async (input, init) => {
    const host = new URL(String(input)).hostname
    if (host === failure) return new Response(null, { status: 503 })
    const body = JSON.parse(String(init?.body))
    if (body.labels) return Response.json({ data: body })
    const turns: Turn[] = body.turns ?? [body]
    uploaded.push(...turns)
    const results = turns.map(({ sessionId, turnId }) => {
      const identity = JSON.stringify([host, sessionId, turnId])
      const duplicate = accepted.has(identity)
      accepted.add(identity)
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
  const sync = async (options: Partial<RunHistoricalSyncOptions> = {}) => {
    uploaded.length = 0
    const result = await runHistoricalSync({
      paths,
      env: {},
      adapters: [adapter],
      dataDir,
      writeOut() {},
      fetchImpl,
      ...options,
    })
    return { ...result, scan: result.adapterStats[0]?.scan }
  }
  const fresh = async () => {
    const result = await adapter.collectTurns!(
      { dataDir, includeReported: true },
      { cursorStore: store, logger }
    )
    return result.turns.map(ids.turn)
  }
  const ordered = (turns: Turn[]) => [...turns].sort((a, b) => a.turnId.localeCompare(b.turnId))
  const parity = async (from = 0) =>
    assert.deepEqual(ordered(uploaded), ordered((await fresh()).slice(from)))
  return {
    paths,
    file,
    project,
    dataDir,
    manifest, ids,
    cursor,
    store,
    sync,
    fresh,
    parity,
    uploaded,
    accepted,
    fail: (host: string) => {
      failure = host
    },
  }
}

test('Claude cold, skip, append and pending completion preserve every field and absolute line ID', async (t) => {
  const f = await fixture(t)
  const prefix =
    rows({
      type: 'summary',
      version: '1.2.3',
      cwd: '/tmp/workspace',
      hidden: 'sensitive transcript text'.repeat(900),
    }) +
    complete('one') +
    '\r\n{bad}\n'
  const tail = complete('two', 5000)
  await writeFile(f.file, prefix + tail)
  assert.equal((await f.sync()).totalTurns, 2)
  await f.parity()
  const cache = await readFile(f.manifest, 'utf8')
  assert.doesNotMatch(cache, /sensitive transcript|多字节/)
  if (process.platform !== 'win32') {
    assert.equal((await stat(f.paths.scanStateDir)).mode & 0o777, 0o700)
    assert.equal((await stat(f.manifest)).mode & 0o777, 0o600)
  }
  const repeat = await f.sync()
  assert.equal(repeat.totalTurns, 0)
  assert.equal(repeat.scan?.skipped, 1)
  assert.equal(repeat.scan?.transcriptBytes, 0)
  assert.equal(await readFile(f.manifest, 'utf8'), cache)

  const third = rows(prompt(undefined, 9000), reply(undefined, 10000))
  await appendFile(f.file, third)
  const appended = await f.sync()
  assert.equal(appended.scan?.resumed, 1)
  assert.equal(appended.scan?.transcriptBytes, Buffer.byteLength(tail + third))
  await f.parity(2)
  assert.equal(f.uploaded[0]?.harnessVersion, '1.2.3')
  assert.match(f.uploaded[0]!.turnId, /^[a-f0-9]{32}$/)
  assert.match(f.uploaded[0]!.requests[0]!.requestId!, /^[a-f0-9]{32}$/)

  const pending = rows(
    prompt('pending', 11000),
    { type: 'api-request', id: 'api', timestamp: time(11001) },
    {
      ...reply('req', 12000, 'tool_use'),
      requestRef: 'api',
      message: {
        ...reply('req', 12000, 'tool_use').message,
        content: [{ type: 'tool_use', id: 'tool', name: 'AskUserQuestion' }],
      },
    }
  )
  const finish = rows(
    {
      type: 'user',
      timestamp: time(7_212_000),
      sourceToolUseID: 'tool',
      toolUseResult: {},
      permissionDecision: { source: 'user' },
    },
    reply('final', 7_214_000)
  )
  await appendFile(f.file, pending + finish.slice(0, 17))
  assert.equal((await f.sync()).totalTurns, 0)
  assert.equal((await f.sync()).scan?.skipped, 0)
  await appendFile(f.file, finish.slice(17))
  const completed = await f.sync()
  assert.equal(completed.totalTurns, 1)
  assert.equal(completed.scan?.resumed, 1)
  assert.equal(completed.scan?.transcriptBytes, Buffer.byteLength(pending + finish))
  assert.equal(f.uploaded[0]?.requests.length, 2)
  assert.ok(f.uploaded[0]!.durationMs < 10_000)
  await f.parity(3)
})

test('Claude resumes implicit assistant turns with the preceding timing context', async (t) => {
  const f = await fixture(t)
  await writeFile(
    f.file,
    rows({ ...prompt('meta'), isMeta: true }, reply('in-progress', 1000, 'tool_use'))
  )
  assert.equal((await f.sync()).totalTurns, 0)
  assert.equal(await f.cursor(), null)
  await appendFile(f.file, rows(reply('final', 2000)))
  assert.equal((await f.sync()).scan?.resumed, 1)
  assert.equal(f.uploaded[0]?.requests[0]?.durationMs, 1000)
  await f.parity()
})

test('unchanged Claude parent retains links and metadata for an appended child and new subagent', async (t) => {
  const f = await fixture(t)
  const dir = path.join(f.project, sid, 'subagents')
  await mkdir(dir, { recursive: true })
  const child = path.join(dir, 'agent-a.jsonl')
  await writeFile(
    f.file,
    rows(
      { ...prompt('spawn'), cwd: '/tmp/main', version: '3.0' },
      { type: 'user', toolUseResult: { agentId: 'a' } },
      { type: 'user', toolUseResult: { agentId: 'b' } },
      reply('parent')
    ) + complete('last')
  )
  await writeFile(child, complete('child'))
  await writeFile(path.join(dir, 'agent-a.meta.json'), JSON.stringify({ agentType: 'worker' }))
  assert.equal((await f.sync()).totalTurns, 3)
  await appendFile(f.file, complete('new-parent'))
  assert.equal((await f.sync()).totalTurns, 1)
  await appendFile(
    child,
    rows({ ...prompt('child2'), version: '4.0', cwd: '/tmp/agent' }, reply('msg-child2'))
  )
  await writeFile(path.join(dir, 'agent-b.jsonl'), complete('first-b'))
  const result = await f.sync()
  assert.equal(result.totalTurns, 2)
  assert.equal(result.scan?.skipped, 1)
  assert.equal(result.scan?.resumed, 1)
  const expected = await f.fresh()
  for (const item of f.uploaded) {
    assert.deepEqual(
      item,
      expected.find((turn) => turn.turnId === item.turnId)
    )
    assert.equal(item.parentTurnId, f.ids.id(sid + ':spawn'))
    assert.equal(item.harnessVersion, item.turnId === f.ids.id(sid + ':agent:a:child2') ? '4.0' : '3.0')
  }
  assert.equal((await f.sync()).scan?.skipped, 3)
})

test('truncation, inode replacement and same-size/same-mtime rewrites reset stale high offsets', async (t) => {
  const f = await fixture(t)
  const coarse = new Date('2026-01-01T12:00:00Z')
  await writeFile(f.file, complete('one') + complete('two') + complete('end'))
  await f.sync()
  assert.equal((await f.cursor())?.lastStepIndex, 5)
  await writeFile(f.file, complete('new'))
  await utimes(f.file, coarse, coarse)
  const saved = await readFile(f.manifest, 'utf8')
  assert.equal((await f.sync({ dryRun: true })).totalTurns, 1)
  assert.equal((await f.cursor())?.lastStepIndex, 5)
  assert.equal(await readFile(f.manifest, 'utf8'), saved)
  assert.equal((await f.sync()).scan?.full, 1)
  assert.equal((await f.cursor())?.lastStepIndex, 1)
  await f.parity()
  const before = await stat(f.file)
  await writeFile(f.file, complete('alt'))
  await utimes(f.file, coarse, coarse)
  const replaced = await stat(f.file)
  assert.equal(replaced.size, before.size)
  assert.equal(replaced.mtimeMs, before.mtimeMs)
  assert.equal(replaced.ino, before.ino)
  assert.equal((await f.sync()).totalTurns, 1)
  await f.parity()
  await writeFile(f.file + '.tmp', complete('rep'))
  await utimes(f.file + '.tmp', coarse, coarse)
  await rename(f.file + '.tmp', f.file)
  if (before.ino) assert.notEqual((await stat(f.file)).ino, before.ino)
  assert.equal((await f.sync()).totalTurns, 1)
  await f.parity()
  await appendFile(f.file, complete('next'))
  assert.equal((await f.sync()).totalTurns, 1)
  await f.parity(1)
})

test('mismatched Claude anchor, corrupted manifest, rollback and cursor deletion fall back to byte zero', async (t) => {
  const f = await fixture(t)
  const prefix = complete('prefix') + rows({ padding: 'a'.repeat(12000) })
  const suffix = rows({ padding: 'z'.repeat(60000) })
  await writeFile(f.file, prefix + complete('old') + suffix)
  await f.sync()
  await writeFile(f.file, prefix + complete('new') + suffix + complete('third'))
  const recovery = async () => {
    const result = await f.sync()
    assert.equal(result.scan?.transcriptBytes, (await stat(f.file)).size)
    assert.equal(result.scan?.resumed, 0)
    await f.parity()
  }
  await recovery()
  await writeFile(f.manifest, '{"version":')
  await recovery()
  await f.store.resetSessions('claude-code', [(await f.cursor())!])
  await f.store.setSessions('claude-code', [
    { sessionId: sid, lastStepIndex: 1, updatedAt: time(0) },
  ])
  await recovery()
  await unlink(path.join(f.paths.cursorDir, 'claude-code.json'))
  await recovery()
  assert.equal((await f.sync()).scan?.skipped, 1)
})

test('filtered, dry-run, include-reported and failed multi-upstream scans cannot publish a fingerprint', async (t) => {
  const f = await fixture(t)
  await writeFile(f.file, complete('old', -2 * 366 * 86_400_000) + complete('recent'))
  assert.equal((await f.sync({ dryRun: true })).totalTurns, 2)
  assert.equal((await f.sync({ since: new Date('2025-01-01') })).totalTurns, 1)
  await assert.rejects(stat(f.manifest), { code: 'ENOENT' })
  assert.equal(await f.cursor(), null)
  const all = await f.sync()
  assert.equal(all.flushSummary?.duplicates, 1)
  await f.parity()
  assert.equal(f.accepted.size, 2)
  const original = await readFile(f.manifest, 'utf8')
  assert.equal((await f.sync({ includeReported: true })).totalTurns, 2)
  assert.equal(await readFile(f.manifest, 'utf8'), original)
  await appendFile(f.file, complete('later'))
  assert.equal((await f.sync({ dryRun: true })).totalTurns, 1)
  assert.equal(await readFile(f.manifest, 'utf8'), original)
  await upsertUpstreamConfig(
    { name: 'other', apiUrl: 'https://other.test', deviceKey: 'tt_dev_secondary' },
    f.paths
  )
  f.fail('other.test')
  const failed = await f.sync()
  assert.equal(failed.exitCode, 1)
  assert.equal((await f.cursor())?.lastStepIndex, 3)
  assert.equal(await readFile(f.manifest, 'utf8'), original)
  assert.equal(await new DiskSpoolStore(f.paths).count(), 1)
  f.fail('')
  const retry = await f.sync()
  assert.equal(retry.totalTurns, 1)
  assert.equal(retry.flushSummary?.sent, 1)
  assert.equal(f.uploaded.length, 2)
  assert.notEqual(f.uploaded[0]!.sessionId, f.uploaded[1]!.sessionId)
  assert.equal(retry.flushSummary?.duplicates, 1)
  assert.equal((await f.sync()).scan?.skipped, 1)
})

test('OpenCode WAL-only writes trigger queries, validate logical prefixes and deliver just the new turn', async (t) => {
  const f = await fixture(t, 'opencode')
  const dbPath = path.join(f.dataDir, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;' +
        'CREATE TABLE session (id, parent_id, directory, version, time_created, time_updated);' +
        'CREATE TABLE message (id, session_id, time_created, time_updated, data);' +
        'CREATE TABLE part (session_id, message_id, time_created, data);'
    )
    db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)').run(
      sid,
      '',
      '1',
      start,
      start + 10_000
    )
    const msg = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
    const insert = (id: string, ms: number) => {
      const ts = start + ms
      msg.run('u' + id, sid, ts, ts, JSON.stringify({ role: 'user' }))
      msg.run(
        'a' + id,
        sid,
        ts + 1,
        ts + 100,
        JSON.stringify({
          role: 'assistant',
          time: { created: ts + 1, streamed: ts + 3, completed: ts + 100 },
          modelID: 'gpt-5',
          providerID: 'openai',
          finish: 'stop',
          tokens: { input: 7, output: 5 },
        })
      )
    }
    insert('one', 1000)
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity()
    assert.equal((await f.sync()).scan?.skipped, 1)
    const before = await stat(dbPath)
    const walSize = (await stat(dbPath + '-wal')).size
    insert('two', 2000)
    assert.equal((await stat(dbPath)).mtimeMs, before.mtimeMs)
    assert.equal((await stat(dbPath)).size, before.size)
    assert.ok((await stat(dbPath + '-wal')).size > walSize)
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity(1)
    db.exec("DELETE FROM message WHERE id IN ('uone','aone')")
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity()
    assert.equal((await f.cursor())?.lastStepIndex, 2)
    assert.equal((await f.sync()).scan?.skipped, 1)

    db.exec("DELETE FROM message; UPDATE session SET id = 'replacement'")
    assert.equal((await f.sync()).totalTurns, 0)
    assert.equal(await f.cursor(), null)
    db.exec("UPDATE session SET id = 'session-one'")
    insert('recreated', 3000)
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity()
  } finally {
    db.close()
  }
})

test('Antigravity detects sidecar changes in both SQLite sources without touching the transcript', async (t) => {
  const f = await fixture(t, 'antigravity-cli')
  const logs = path.join(f.dataDir, 'brain', sid, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(
    path.join(logs, 'transcript.jsonl'),
    rows(
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: time(0) },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini',
        input_tokens: 11,
        output_tokens: 7,
        created_at: time(2000),
      }
    )
  )
  await mkdir(path.join(f.dataDir, 'conversations'))
  const db = new DatabaseSync(path.join(f.dataDir, 'conversation_summaries.db'))
  const steps = new DatabaseSync(path.join(f.dataDir, 'conversations', sid + '.db'))
  try {
    db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;' +
        'CREATE TABLE conversation_summaries(conversation_id, workspace_uris, source, agent_name, parent_conversation_id, spawner_conversation_id)'
    )
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, NULL)').run(
      sid,
      '[]',
      'agent',
      'worker',
      'parent-a'
    )
    steps.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE steps(idx,metadata)'
    )
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity()
    assert.equal((await f.sync()).scan?.skipped, 1)
    db.exec("UPDATE conversation_summaries SET parent_conversation_id = 'parent-b'")
    assert.equal((await f.sync()).totalTurns, 1)
    await f.parity()
    assert.equal(f.uploaded[0]?.parentTurnId, undefined)
    assert.equal(f.uploaded[0]?.tags?.parentSessionId, f.ids.id('parent-b', 'session'))
    steps.exec('INSERT INTO steps VALUES(0, NULL)')
    const changed = await f.sync()
    assert.equal(changed.scan?.full, 1)
    assert.equal(changed.totalTurns, 0)
    assert.equal((await f.sync()).scan?.skipped, 1)
  } finally {
    steps.close()
    db.close()
  }
})

test('one rejected session holds only its own fingerprint and cursor', async (t) => {
  const f = await fixture(t)
  await writeFile(f.file, complete('good'))
  await writeFile(
    path.join(f.project, 'rejected.jsonl'),
    complete('bad').replaceAll(sid, 'rejected')
  )
  const failed = await f.sync({
    fetchImpl: async (_, init) => {
      const payload = JSON.parse(String(init?.body))
    if (payload.labels) return Response.json({ data: payload })
      if (payload.turns || payload.sessionId === f.ids.id('rejected', 'session'))
        return new Response(null, { status: 422 })
      return Response.json({ data: { sessionId: payload.sessionId, turnId: payload.turnId, duplicate: false } })
    },
  })
  assert.equal(failed.exitCode, 1)
  assert.equal(failed.flushSummary?.sent, 1)
  assert.equal(failed.flushSummary?.dropped, 1)
  const retry = await f.sync()
  assert.equal(retry.scan?.skipped, 1)
  assert.equal(retry.totalTurns, 1)
  assert.equal(f.uploaded[0]?.sessionId, f.ids.id('rejected', 'session'))
  assert.equal((await f.sync()).scan?.skipped, 2)
})

test('upgrade ignores every old checkpoint and backlog once, then skips the unchanged file', async (t) => {
  const f = await fixture(t)
  const old = path.dirname(f.paths.stateDir)
  assert.equal(path.basename(f.paths.stateDir), 'v2')
  await writeFile(f.file, complete('upgrade'))
  // A valid previous snapshot for the exact same source file must not affect V2.
  await f.sync()
  for (const dir of ['scan-state', 'cursors']) {
    await rename(path.join(f.paths.stateDir, dir), path.join(old, dir))
  }
  for (const dir of ['realtime-cursors', 'spool', 'dead-letter']) {
    await mkdir(path.join(old, dir), { recursive: true })
    await writeFile(path.join(old, dir, 'claude-code.json'), '{"old":"unmasked"}')
  }
  await writeFile(path.join(old, 'spool', '.retry-after-old'), String(Date.now() + 60000))
  const fresh = await f.sync()
  assert.equal(fresh.totalTurns, 1)
  assert.equal(fresh.scan?.skipped, 0)
  assert.equal(f.uploaded.length, 1)
  assert.equal(f.uploaded[0]?.identityVersion, 2)
  assert.equal(await new DiskSpoolStore(f.paths).count(), 0)
  assert.equal((await f.sync()).scan?.skipped, 1)
  assert.equal(f.uploaded.length, 0)
  assert.equal(await readFile(path.join(old, 'spool', 'claude-code.json'), 'utf8'), '{"old":"unmasked"}')
})
