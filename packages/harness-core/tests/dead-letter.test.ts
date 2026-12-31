import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import {
  DiskSpoolStore,
  inspectDeadLetters,
  loadReporterConfig,
  repairDeadLetters,
  resolveReporterPaths,
  TelemetryReporter,
  type SpoolEntry,
} from '../src/index.js'

function turn(turnId: string): Turn {
  return {
    harness: 'pi',
    sessionId: 'session',
    turnId,
    parentTurnId: 'parent',
    endedAt: '2026-04-12T10:00:00.000Z',
    durationSource: 'native',
    durationMs: 15,
    requests: [
      {
        requestId: 'request-' + turnId,
        sequence: 0,
        type: 'main',
        model: 'model',
        durationMs: 12,
        ttftMs: 8,
        usage: { inputTokens: 10, outputTokens: 3 },
      },
    ],
  }
}

const dropped = { status: 'dropped', attempts: 20, lastError: 'HTTP_500' } as const
const sent = { status: 'sent', attempts: 3, lastAttemptAt: '2026-04-12T10:01:00Z' } as const
const pending = { status: 'pending', attempts: 0 } as const

async function fixture(t: TestContext, names = ['primary']) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'tt-repair-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const spool = new DiskSpoolStore(paths)
  const config = await loadReporterConfig({
    paths,
    env: {
      TOKTAKEN_UPSTREAMS: JSON.stringify(
        names.map((name) => ({
          name,
          apiUrl: 'https://' + name + '.test',
          deviceKey: 'tt_dev_fixture',
        }))
      ),
    },
  })
  const options = { paths, upstreams: config.upstreams }
  const calls: { name: string; payload: Turn }[] = []
  const reporter = new TelemetryReporter({
    config,
    spool,
    logger: { debug() {}, warn() {}, error() {}, info() {} },
    clients: Object.fromEntries(
      names.map((name) => [
        name,
        {
          async ingestTurn(payload: Turn) {
            calls.push({ name, payload })
            return {
              sessionId: payload.sessionId,
              turnId: payload.turnId,
              duplicate: false,
              deviceId: 'dev',
              acceptedRequests: payload.requests.length,
              driver: 'test',
            }
          },
        },
      ])
    ),
  })
  const archive = async (file: string, data: unknown) => {
    await mkdir(paths.deadLetterDir, { recursive: true })
    await writeFile(
      path.join(paths.deadLetterDir, file),
      typeof data === 'string' ? data : JSON.stringify(data)
    )
  }
  const snapshot = async () => {
    const files = await readdir(paths.deadLetterDir)
    return Promise.all(
      files
        .sort()
        .map(async (file) => [file, await readFile(path.join(paths.deadLetterDir, file), 'utf8')])
    )
  }
  return { paths, spool, options, reporter, calls, archive, snapshot }
}

test('only one V2 binding can recover a turn, and repair preserves its complete wire payload', async (t) => {
  const { spool, options, reporter, calls, snapshot } = await fixture(t, ['primary', 'secondary'])
  await reporter.enqueueTurns([turn('multi')])
  const entries = await spool.list()
  assert.equal(entries.length, 2)
  assert.notEqual(entries[0]!.payload.sessionId, entries[1]!.payload.sessionId)
  for (const entry of entries) await spool.moveToDeadLetter(entry, 'HTTP_500')
  const before = await snapshot()
  assert.equal((await inspectDeadLetters(options)).repairable, 2)
  assert.deepEqual(await snapshot(), before)
  const result = await repairDeadLetters({ ...options, upstream: 'secondary' })
  assert.equal(result.skipped, 1)
  assert.equal(result.repaired, 1)
  assert.equal(calls.length, 0)
  const secondary = entries.find((e) => e.deliveries?.secondary)!
  assert.deepEqual((await spool.list())[0]!.payload, secondary.payload)
  assert.equal((await reporter.flush()).sent, 1)
  assert.deepEqual(calls, [{ name: 'secondary', payload: secondary.payload }])
  assert.equal((await repairDeadLetters(options)).repaired, 1)
  assert.equal((await reporter.flush()).sent, 1)
})

test('interrupted repair remains idempotent and never echoes filesystem errors', async (t) => {
  const { spool, options, reporter, snapshot } = await fixture(t)
  await reporter.enqueueTurns([turn('disk-full')])
  const entry = (await spool.list())[0]!
  await spool.moveToDeadLetter(entry, 'HTTP_500')
  const before = await snapshot()
  const write = t.mock.method(DiskSpoolStore.prototype, 'updateEntry', async () => {
    throw new Error('injected disk full /private/customer')
  })
  const report = await repairDeadLetters(options)
  assert.equal(report.failed, 1)
  assert.doesNotMatch(JSON.stringify(report), /customer/)
  assert.deepEqual(await snapshot(), before)
  write.mock.restore()
  await spool.updateEntry(entry)
  assert.equal((await repairDeadLetters(options)).repaired, 1)
  assert.equal(await spool.count(), 1)
  assert.deepEqual((await spool.list())[0]!.payload, entry.payload)
})

test('invalid, unbound, cross-account and old archives are never sent', async (t) => {
  const { spool, options, reporter, archive, snapshot } = await fixture(t)
  await reporter.enqueueTurns([turn('archive')])
  const entry = (await spool.list())[0]!
  await spool.remove(entry.id)
  const bad = [
    null,
    '{',
    { ...entry, payload: turn('raw') },
    { ...entry, upstreamId: 'f'.repeat(32) },
    { ...entry, deliveries: undefined },
    { ...entry, deliveries: { primary: sent } },
    { ...entry, deliveries: { primary: pending, second: dropped } },
    { ...entry, payload: { ...entry.payload, requests: [] } },
    { ...entry, payload: { ...entry.payload, projectKey: 'private' } },
    { ...entry, payload: { ...entry.payload, tags: { notes: 'private' } } },
    { ...entry, payload: { ...entry.payload, tags: { source: '/private/path' } } },
    { ...entry, payload: { ...entry.payload, extra: 'private' } },
    {
      ...entry,
      payload: {
        ...entry.payload,
        requests: [{ ...entry.payload.requests[0]!, extra: 'private' }],
      },
    },
  ]
  for (const [i, value] of bad.entries()) await archive(i + '.json', value)
  const before = await snapshot()
  const result = await repairDeadLetters(options)
  assert.equal(result.unrepairable, bad.length)
  assert.equal(await spool.count(), 0)
  assert.deepEqual(await snapshot(), before)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  await assert.rejects(
    spool.enqueue(turn('raw'), { upstreamId: entry.upstreamId!, targetUpstreams: ['primary'] })
  )
})
