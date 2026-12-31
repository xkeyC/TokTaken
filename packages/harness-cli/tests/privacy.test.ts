import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createReporterLogger,
  DiskSpoolStore,
  FileCursorStore,
  FileRealtimeCursorStore,
  FileScanState,
  HarnessRegistry,
  loadReporterConfig,
  prepareRealtime,
  readStoredConfig,
  RelayClient,
  RelayServer,
  removeUpstreamConfig,
  resolveRelaySocketPath,
  resolveReporterPaths,
  safeErrorCode,
  TelemetryReporter,
  upstreamMaskKey,
  upsertUpstreamConfig,
  updateUpstreamConfig,
  writeStoredConfig,
  type SpoolEntry,
} from '@toktaken/harness-core'
import type { ProjectLabelsRequest, TelemetryTurnIngestInput } from '@toktaken/shared'
import { runCli } from '../src/index.js'

const secret = 'E_PRIVATE_REFLECTED_VALUE'
const deviceKey = 'tt_dev_private_credential_string'
const sessionId = 'private-session-id'
const turnId = 'private-turn-id'
const requestId = 'private-request-id'
const projectKey = 'private-namespace/SecretProjectName'
const parentTurnId = 'private-parent-reference'
const raw: TelemetryTurnIngestInput = {
  harness: 'pi',
  sessionId,
  turnId,
  parentTurnId,
  projectKey,
  durationMs: 100,
  endedAt: '2026-03-01T12:00:00.000Z',
  tags: { parentSessionId: sessionId, unknown: secret, source: 'free text in tag' },
  requests: [
    {
      model: 'gpt-5',
      type: 'main',
      requestId,
      durationMs: 100,
      tags: { agentId: 'private-agent-id', untrusted: secret },
      usage: { inputTokens: 2, outputTokens: 3 },
    },
  ],
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tt-sensitive-location-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir: root, env: {} })
  const registry = new HarnessRegistry()
  registry.register({
    id: 'pi',
    displayName: 'Pi',
    description: 'Pi',
    supportedEvents: [],
    async install() {
      throw Error()
    },
    async uninstall() {
      throw Error()
    },
    async getStatus() {
      return {
        harness: 'pi',
        displayName: 'Pi',
        detected: true,
        installed: false,
        dataPath: root,
        installPath: root,
        details: [secret],
      }
    },
    async handleHook() {
      return { turns: [], stdoutJson: {} }
    },
    async collectTurns() {
      return { turns: [raw], scannedSessions: 1, cursorUpdates: [] }
    },
  })
  await writeStoredConfig(
    {
      upstreams: ['primary', 'secondary'].map((name) => ({
        name,
        apiUrl: 'https://' + name + '.example/' + secret,
        deviceKey,
      })),
    },
    paths
  )
  const load = () => loadReporterConfig({ paths, env: {} })
  const config = await load()
  const logger = createReporterLogger({ logFile: paths.logFile, debug: true })
  const spool = new DiskSpoolStore(paths)
  const bodies: string[] = []
  let timeout = true
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({ data: { service: secret, telemetryDriver: root } })
    bodies.push(String(init?.body))
    if (String(url).endsWith('/project-labels')) {
      if (timeout) throw Error(secret)
      return Response.json({ data: JSON.parse(String(init?.body)) })
    }
    return Response.json({ error: { code: secret, message: root } }, { status: 422 })
  }
  const reporter = new TelemetryReporter({ config, spool, logger, fetchImpl })
  async function cli(...argv: string[]) {
    let output = ''
    const write = (chunk: string) => {
      output += chunk
    }
    const code = await runCli({
      argv,
      registry,
      paths,
      env: {},
      fetchImpl,
      useColor: false,
      stdout: write,
      stderr: write,
    })
    return { code, output }
  }
  return {
    root,
    paths,
    registry,
    config,
    logger,
    spool,
    bodies,
    reporter,
    cli,
    load,
    fetchImpl,
    allowLabels: () => {
      timeout = false
    },
  }
}

test('synthetic V2 delivery leaves no source IDs, paths, untrusted errors, tags or keys in state or diagnostics', async (t) => {
  const { root, paths, config, logger, spool, bodies, reporter, cli } = await fixture(t)
  const entries: SpoolEntry[] = []
  const invalid = { ...raw, sessionId: sessionId + '\0' }
  await reporter.enqueueTurns([raw, invalid], { onPersisted: (entry) => entries.push(entry) })
  assert.equal(entries.length, 2)
  assert.equal(safeErrorCode(secret), 'E_INGEST_FAILED')
  const pulses = await prepareRealtime(config, [
    {
      sessionId,
      projectKey,
      harness: 'pi',
      requests: [{ requestId, model: 'gpt-5', inputTokens: 2, outputTokens: 3 }],
    },
  ])
  assert.equal(pulses.length, 2)
  assert.notEqual(pulses[0]!.requests[0]!.requestId, pulses[1]!.requests[0]!.requestId)
  for (const pulse of pulses) {
    const { payload } = entries.find((entry) => entry.upstreamId === pulse.upstreamId)!
    assert.equal(pulse.requests[0]!.requestId, payload.requests[0]!.requestId)
    assert.equal(pulse.projectId, payload.projectId)
    assert.equal(payload.tags?.parentSessionId, payload.sessionId)
  }
  const attempt = await spool.updateAttempt(entries[0]!, secret)
  assert.equal(attempt.lastError, 'E_INGEST_FAILED')
  await spool.deferUpstream(attempt.upstreamId!, 60000)
  await reporter.flush()
  assert.equal(await spool.count(), 1)
  assert.equal((await readdir(paths.deadLetterDir)).length, 1)
  logger.debug('Dropped request', { sessionId, path: root, error: secret, [secret]: 42 })
  assert.match(await readFile(paths.logFile, 'utf8'), /invalid_id/)
  const opts = { configDir: paths.configDir }
  const cursor = { sessionId, lastStepIndex: 1, lastTurnId: turnId, updatedAt: raw.endedAt }
  const cursors = new FileCursorStore(paths.cursorDir, opts)
  await cursors.setSessions('pi', [cursor])
  const input = path.join(root, 'private-source.jsonl')
  await writeFile(input, JSON.stringify(raw))
  const scan = await FileScanState.open(paths.scanStateDir, 'pi', cursors)
  await (await scan.inspect(input))!.stage([{ sessionId, cursor }], false)
  await scan.commit(true)
  assert.equal((await readdir(paths.scanStateDir)).length, 1)
  await new FileRealtimeCursorStore(paths.realtimeCursorDir, opts).setMany('pi', [
    {
      key: input,
      byteOffset: 10,
      updatedAt: raw.endedAt,
      meta: { sessionId, projectKey, requestId },
    },
  ])
  const outputs = [JSON.stringify(pulses), ...bodies]
  for (const argv of [
    ['doctor'],
    ['status', '--json'],
    ['relay', 'status', '--json'],
    ['sync', 'pi', '--dry-run'],
  ]) {
    const { code, output } = await cli(...argv)
    assert.equal(code, 0)
    outputs.push(output)
  }
  const secrets = [
    secret,
    sessionId,
    parentTurnId,
    turnId,
    requestId,
    'private-agent-id',
    ...projectKey.split('/'),
    'free text in tag',
    deviceKey,
    'tt-sensitive-location-',
    'private-source.jsonl',
  ]
  const keys = await Promise.all(
    config.upstreams.map(async (u) => Buffer.from(await upstreamMaskKey(u)))
  )
  for (const key of keys) secrets.push(key.toString('base64'), key.toString('hex'))
  for (const file of await readdir(paths.stateDir, { recursive: true })) {
    const full = path.join(paths.stateDir, file)
    if (!(await stat(full)).isFile()) continue
    const data = await readFile(full)
    for (const key of keys) assert.equal(data.includes(key), false)
    outputs.push(file, data.toString())
  }
  for (const value of secrets)
    assert.equal(
      outputs.some((s) => s.includes(value)),
      false
    )
})

test('a mode switch clears only the intended upstream and failed clears remain visible until delivered', async (t) => {
  const { reporter, cli, bodies, allowLabels, config, load, paths } = await fixture(t)
  await reporter.enqueueTurns([raw])
  await reporter.flushProjectLabels([config.upstreams[1]!])
  const mode = (name: string) =>
    cli('config', 'set', '--project-name-mode', name, '--upstream', 'secondary')
  assert.equal((await mode('full')).code, 0)
  const status = async () => JSON.parse((await cli('status', '--json')).output).upstreams
  assert.deepEqual(
    (await status()).map((u: { pendingClears: number }) => u.pendingClears),
    [0, 1]
  )
  allowLabels()
  await reporter.flushProjectLabels([config.upstreams[1]!])
  assert.equal((await status())[1].pendingClears, 0)
  const sent = bodies.map((body) => (JSON.parse(body) as ProjectLabelsRequest).labels[0]!)
  assert.deepEqual(
    sent.map((item) => item.maskedLabel),
    ['Se****me', null, null]
  )
  assert.ok(sent[1]!.labelRevision > sent[0]!.labelRevision)
  assert.equal(sent[2]!.labelRevision, sent[1]!.labelRevision)
  await updateUpstreamConfig(
    'secondary',
    { deviceKey: 'changed', apiUrl: 'https://new.example' },
    paths
  )
  const rotated = (await load()).upstreams[1]!
  assert.equal(rotated.localId, config.upstreams[1]!.localId)
  assert.equal(rotated.projectNameMode, 'full')
  assert.equal((await mode(secret)).code, 1)
  assert.equal(
    JSON.stringify(await readStoredConfig(paths)).includes('"projectNameMode":"' + secret),
    false
  )
  const next = await load()
  const pulse = await prepareRealtime(next, [
    { sessionId, requests: [{ requestId, model: 'gpt-5', inputTokens: 1, outputTokens: 2 }] },
  ])
  assert.deepEqual(
    pulse.map((b) => b.upstreamId),
    [config.upstreams[0]!.localId]
  )
  await removeUpstreamConfig('secondary', paths)
  await upsertUpstreamConfig({ name: 'secondary', apiUrl: rotated.apiUrl, deviceKey }, paths)
  assert.notEqual((await load()).upstreams[1]!.localId, rotated.localId)
})

test('update stops the old socket, starts a V2 relay and leaves it in place on a second update', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tt-relay-upgrade-'))
  const paths = resolveReporterPaths({ homeDir: root, env: {} })
  const legacySocket = resolveRelaySocketPath(path.dirname(paths.stateDir))
  const env = {
    ...process.env,
    TOKTAKEN_DISABLED: '1',
    TOKTAKEN_RELAY_IDLE_MS: '15000',
    HOME: root,
  }
  const legacy = new RelayServer({ paths: { ...paths, relaySocketPath: legacySocket }, env })
  const current = new RelayClient({ socketPath: paths.relaySocketPath })
  t.after(async () => {
    await current.stop()
    await legacy.stop()
    await rm(root, { recursive: true, force: true })
  })
  await legacy.start()
  const cliEntryPath = fileURLToPath(new URL('../src/bin.js', import.meta.url))
  const update = () =>
    runCli({
      argv: ['update'],
      registry: new HarnessRegistry(),
      paths,
      env,
      cliEntryPath,
      stdout() {},
    })
  assert.equal(await update(), 0)
  assert.equal(await new RelayClient({ socketPath: legacySocket }).ping(), null)
  const started = await current.ping()
  assert.ok(started)
  assert.equal(await update(), 0)
  assert.equal((await current.ping())?.pid, started.pid)
})
