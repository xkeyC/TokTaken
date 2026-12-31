import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  DiskSpoolStore,
  HarnessRegistry,
  loadReporterConfig,
  resolveReporterPaths,
  TelemetryReporter,
  writeStoredConfig,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import { createCliUi, renderDoctorReport, runCli } from '../src/index.js'

function turn(turnId: string): Turn {
  return {
    sessionId: 'session',
    turnId,
    harness: 'pi',
    durationMs: 24,
    endedAt: '2026-03-01T12:00:00.000Z',
    requests: [
      {
        model: 'test',
        type: 'main',
        requestId: 'request-' + turnId,
        durationMs: 12,
        usage: { inputTokens: 3, outputTokens: 2 },
      },
    ],
  }
}

async function fixture(t: TestContext, names = ['primary']) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'tt-doctor-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const env = {}
  const paths = resolveReporterPaths({ homeDir, env })
  const registry = new HarnessRegistry()
  const spool = new DiskSpoolStore(paths)
  await writeStoredConfig(
    {
      upstreams: names.map((name) => ({
        name,
        apiUrl: 'https://' + name + '.test',
        deviceKey: 'tt_dev_fixture',
      })),
    },
    paths
  )
  const config = await loadReporterConfig({ paths, env })
  const stage = new TelemetryReporter({ config, spool, logger: { debug() {}, info() {}, warn() {}, error() {} } })
  const enqueue = async (raw: Turn, name = 'primary') => {
    const entries: import('@toktaken/harness-core').SpoolEntry[] = []
    await stage.enqueueTurns([raw], { targetUpstreams: [name], onPersisted: (e) => entries.push(e) })
    return entries[0]!
  }
  const requests: string[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push(`${init?.method} ${url}`)
    return Response.json({ data: { service: 'toktaken-api' } })
  }
  const run = async (...args: string[]) => {
    let out = ''
    let err = ''
    const code = await runCli({
      argv: ['doctor', ...args],
      paths,
      registry,
      env,
      fetchImpl,
      useColor: false,
      stdout: (chunk) => {
        out += chunk
      },
      stderr: (chunk) => {
        err += chunk
      },
    })
    return { code, out, err }
  }
  const snapshot = async () => {
    const files = (await readdir(homeDir, { recursive: true })).sort()
    return Promise.all(
      files.map(async (file) => {
        const full = path.join(homeDir, file)
        const info = await stat(full)
        return [file, info.mtimeMs, info.ino, info.isFile() ? await readFile(full) : null]
      })
    )
  }
  return { paths, registry, env, spool, enqueue, requests, fetchImpl, run, snapshot }
}

test('default and embedded doctor report mixed failures without modifying any reporter files', async (t) => {
  const { paths, registry, env, spool, enqueue, requests, fetchImpl, run, snapshot } = await fixture(t)
  await mkdir(paths.cursorDir, { recursive: true })
  await writeFile(path.join(paths.cursorDir, 'pi.json'), '{}')
  await enqueue(turn('pending'))
  const dirty = turn('dirty')
  const malformedTiming = await enqueue(dirty)
  malformedTiming.payload.durationMs = Number.MAX_SAFE_INTEGER
  await spool.moveToDeadLetter(malformedTiming, 'HTTP_422: invalid timing')
  const entry = await enqueue(turn('retry'))
  entry.deliveries!.primary!.attempts = 20
  await spool.moveToDeadLetter({ ...entry, attempts: 19 }, 'HTTP_500')
  const invalid = {
    'broken.json': '{"payload":',
    'missing.json': '{}',
    'empty.json': JSON.stringify({ ...entry, payload: { ...entry.payload, requests: [] } }),
    'removed.json': JSON.stringify({ ...entry, failedUpstream: 'removed' }),
  }
  for (const [file, content] of Object.entries(invalid)) {
    await writeFile(path.join(paths.deadLetterDir, file), content)
  }
  const before = await snapshot()
  const { code, out } = await run()
  assert.equal(code, 0)
  assert.match(out, /OK \(toktaken-api/)
  assert.match(out, /1 pending, 6 dead-letter/)
  assert.match(out, /Relay\s+:\s+stopped/)
  assert.match(out, /Harnesses/)
  assert.match(out, /6 files · 2 repairable · 4 unrepairable/)
  assert.doesNotMatch(out, /invalid timing/)
  assert.match(out, /out-of-range-timing=1/)
  assert.match(out, /retry-exhausted=1/)
  assert.match(out, /toktaken doctor --repair/)
  assert.doesNotMatch(out, /broken.json|tt-doctor-|tt_dev_fixture|invalid timing/)
  assert.match(out, /corrupt-json=1/)
  assert.deepEqual(requests, ['GET https://primary.test/api/v1/health'])
  assert.deepEqual(await snapshot(), before)
  let embedded = ''
  await renderDoctorReport({
    paths,
    registry,
    env,
    fetchImpl,
    embedded: true,
    ui: createCliUi({ useColor: false }),
    writeOut: (chunk) => {
      embedded += chunk
    },
  })
  assert.match(embedded, /2 repairable · 4 unrepairable/)
  assert.deepEqual(await snapshot(), before)

  const repair = await run('--repair')
  assert.equal(repair.code, 0)
  assert.match(repair.out, /2 repaired · 0 skipped · 4 unrepairable/)
  assert.match(repair.out, /toktaken flush/)
  assert.equal(requests.length, 2)
  for (const [file, content] of Object.entries(invalid)) {
    assert.equal(await readFile(path.join(paths.deadLetterDir, file), 'utf8'), content)
    assert.ok(!repair.out.includes(file))
  }
  const after = await snapshot()
  assert.match((await run('--repair')).out, /0 repaired · 0 skipped · 4 unrepairable/)
  assert.deepEqual(await snapshot(), after)
  assert.equal(await spool.count(), 3)
  await assert.rejects(access(paths.relaySocketPath))
})

test('filtered doctor repair works offline and reporter flush sends only to the selected upstream', async (t) => {
  const { paths, spool, env, enqueue, requests, run } = await fixture(t, [
    'primary',
    'secondary',
    'tertiary',
  ])
  const second = await enqueue(turn('multi'), 'secondary')
  const entry = await enqueue(turn('multi'), 'tertiary')
  await spool.writeDeadLetterForUpstream(second, 'secondary', 'HTTP_500')
  await spool.writeDeadLetterForUpstream(entry, 'tertiary', 'HTTP_500')
  await spool.remove(second.id)
  await spool.remove(entry.id)
  const sibling = path.join(paths.deadLetterDir, entry.id + '.tertiary.json')
  const before = await readFile(sibling)
  const result = await run('--repair', '--upstream', 'secondary')
  assert.equal(result.code, 0)
  assert.match(result.out, /1 repaired · 1 skipped · 0 unrepairable/)
  assert.deepEqual(requests, [])
  await assert.rejects(access(paths.relaySocketPath))
  assert.deepEqual(await readFile(sibling), before)
  const calls: string[] = []
  const reporter = new TelemetryReporter({
    config: await loadReporterConfig({ paths, env }),
    spool,
    logger: { debug() {}, warn() {}, error() {}, info() {} },
    fetchImpl: async (url) => {
      calls.push(new URL(url.toString()).hostname)
      return Response.json({ data: { sessionId: second.payload.sessionId, turnId: second.payload.turnId, duplicate: false } })
    },
  })
  assert.equal((await reporter.flush()).sent, 1)
  assert.deepEqual(calls, ['secondary.test'])
  assert.equal(await spool.count(), 0)
  assert.deepEqual(await readFile(sibling), before)
})

test('missing queues stay absent and malformed repair options never broaden the selection', async (t) => {
  const { run, snapshot, spool, enqueue } = await fixture(t)
  const initial = await snapshot()
  assert.match((await run()).out, /0 files · 0 repairable · 0 unrepairable/)
  assert.match((await run('--repair')).out, /0 repaired/)
  assert.deepEqual(await snapshot(), initial)
  await spool.moveToDeadLetter(await enqueue(turn('keep')), 'timeout')
  const before = await snapshot()
  for (const args of [
    ['--upstream', 'primary'],
    ['--repair', '--upstream'],
    ['--repair', '--upstream='],
    ['--repair', '--upsteam', 'primary'],
    ['--repair', '--upstream', 'a,b'],
    ['--repair', '--upstream', 'a', '--upstream', 'primary'],
  ]) {
    const result = await run(...args)
    assert.equal(result.code, 1)
    assert.match(result.err, /Usage: toktaken doctor/)
  }
  assert.match((await run('--repair', '--help')).out, /Usage: toktaken doctor/)
  assert.deepEqual(await snapshot(), before)
})
