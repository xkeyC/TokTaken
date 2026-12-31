import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  canonicalProjectKey,
  deriveRequestWireId,
  deriveWireId,
  loadOrCreateMaskKey,
  maskProjectLabel,
  nextLabelRevision,
  normalizeProjectKey,
  resolveMaskKeyPath,
  transformTurnToV2,
  loadReporterConfig,
  resolveReporterPaths,
  upstreamMaskKey,
  isProjectHint,
} from '../src/hook.js'

const key = new Uint8Array(32)

test('zero-key cross-language vectors and domain separation', () => {
  for (const [domain, raw, wireId] of [
    ['project', 'Hanmo123/TokTaken', '3e134aa70a2f26692776b5c7fb29a622'],
    ['session', 'sess-1', '0b2e1ffa30d6b9ad7700d3b85366c3ca'],
    ['turn', 'turn-1', 'ac1a0b3eb8aca4c4e8b39021c297a685'],
  ] as const) {
    assert.deepEqual(deriveWireId(key, domain, raw), { ok: true, wireId })
  }
  const request = deriveRequestWireId(key, 'sess-1', 'req-1')
  assert.deepEqual(request, { ok: true, wireId: '7a88f235860502de8f499c4a4313d70c' })
  assert.notDeepEqual(request, deriveRequestWireId(key, 'sess-2', 'req-1'))
  assert.notDeepEqual(deriveWireId(key, 'agent', 'a'), deriveWireId(key, 'turn', 'a'))
  assert.equal(deriveRequestWireId(key, 'a\0b', 'c').ok, false)
  assert.equal(deriveRequestWireId(key, 'a', 'b\0c').ok, false)
  assert.equal(deriveWireId(new Uint8Array(31), 'agent', 'a').ok, false)
})

test('shared V2 turn conversion matches all wire vectors and removes local identity data', () => {
  const result = transformTurnToV2(
    {
      sessionId: 'sess-1',
      turnId: 'turn-1',
      harness: 'test',
      endedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 0,
      projectKey: 'Hanmo123/TokTaken',
      tags: { source: 'hook', arbitrary: '/private/path', parentSessionId: 'parent-1' },
      requests: [
        {
          requestId: 'req-1',
          sequence: 0,
          model: 'model',
          type: 'main',
          durationMs: 0,
          usage: { inputTokens: 1, outputTokens: 2 },
          tags: { agentId: 'agent-1', prompt: 'secret text' },
        },
      ],
    },
    key
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.payload.identityVersion, 2)
  assert.equal(result.payload.sessionId, '0b2e1ffa30d6b9ad7700d3b85366c3ca')
  assert.equal(result.payload.turnId, 'ac1a0b3eb8aca4c4e8b39021c297a685')
  assert.equal(result.payload.projectId, '3e134aa70a2f26692776b5c7fb29a622')
  assert.equal(result.payload.requests[0]?.requestId, '7a88f235860502de8f499c4a4313d70c')
  const parent = deriveWireId(key, 'session', 'parent-1')
  const agent = deriveWireId(key, 'agent', 'agent-1')
  assert.ok(parent.ok && agent.ok)
  assert.deepEqual(result.payload.tags, { source: 'hook', parentSessionId: parent.wireId })
  assert.deepEqual(result.payload.requests[0]?.tags, { agentId: agent.wireId })
  assert.equal('projectKey' in result.payload, false)
  assert.equal(result.projectLabel, 'To****en')
})

test('V2 conversion uses full IDs, separates sessions, and is deterministic for retries', () => {
  const longId = 'x'.repeat(300)
  const makeTurn = (sessionId: string) => ({
    sessionId,
    turnId: longId,
    harness: 'test',
    endedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 0,
    requests: [
      {
        requestId: longId,
        sequence: 0,
        model: 'm',
        type: 'main' as const,
        durationMs: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    ],
  })
  const one = transformTurnToV2(makeTurn('s-one'), key)
  const same = transformTurnToV2(makeTurn('s-one'), key)
  const other = transformTurnToV2(makeTurn('s-two'), key)
  assert.equal(
    one.ok && same.ok && JSON.stringify(one.payload) === JSON.stringify(same.payload),
    true
  )
  assert.equal(
    one.ok &&
      other.ok &&
      one.payload.requests[0]?.requestId !== other.payload.requests[0]?.requestId,
    true
  )
  const direct = deriveWireId(key, 'turn', longId)
  assert.equal(one.ok && direct.ok && one.payload.turnId, direct.ok ? direct.wireId : '')
})

test('full canonical values, separate byte budgets and safe failure', () => {
  const raw = '😀'.repeat(1024)
  const id = deriveWireId(key, 'session', raw)
  assert.deepEqual(id, {
    ok: true,
    wireId: createHmac('sha256', key)
      .update('toktaken\0v2\0session\0' + raw)
      .digest('hex')
      .slice(0, 32),
  })
  assert.notDeepEqual(id, deriveWireId(key, 'session', raw.slice(0, -2) + 'x'))
  assert.ok(deriveRequestWireId(key, raw, raw).ok)
  const failure = { ok: false, reason: 'id_too_long' }
  assert.deepEqual(deriveWireId(key, 'turn', raw + 'a'), failure)
  assert.deepEqual(deriveRequestWireId(key, raw + 'a', 'r'), failure)
  assert.deepEqual(deriveRequestWireId(key, 's', raw + 'a'), failure)
})

test('project selection preserves complete namespace without URL credentials or query', () => {
  const slug = 'Team/' + 'x'.repeat(200) + '/TokTaken'
  assert.equal(
    canonicalProjectKey('https://u:p@example.org/' + slug + '.git?x=y#abc', 'root'),
    slug
  )
  assert.equal(canonicalProjectKey('git@example.org:' + slug + '.git/'), slug)
  assert.equal(canonicalProjectKey('bad', 'root', 'work'), 'root')
  assert.equal(canonicalProjectKey(null, null, 'work'), 'work')
  assert.equal(canonicalProjectKey(), null)
  assert.equal(normalizeProjectKey('Org/ Cafe\u0301Demo.git //'), 'Org/CaféDemo')
  assert.notDeepEqual(
    deriveWireId(key, 'project', 'A/TokTaken'),
    deriveWireId(key, 'project', 'B/TokTaken')
  )
})

test('partial label examples, extended graphemes and privacy fallbacks', () => {
  for (const [input, expected] of [
    ['company/TokTaken', 'To****en'],
    ['支付交易平台', '支****台'],
    ['👩🏽‍💻代码平台', '👩🏽‍💻****台'],
    ['Cafe\u0301Demo', 'Ca****mo'],
    ['e\u0301abcd', 'é****d'],
    ['group/sub/1234567.git///', '1****7'],
    ['12345678', '12****78'],
    ['ab*cd', 'a****d'],
  ])
    assert.equal(maskProjectLabel(input), expected)
  for (const input of [
    'API',
    'abcd',
    '👩🏽‍💻123',
    'a',
    null,
    undefined,
    '',
    ' ',
    '/',
    '.git',
    '/local/folder',
    '../private',
    '~/private',
    'C:\\private',
    'a/../private',
    'https://u:p@host/repo.git',
    'git@host:owner/project',
    'repo?token=abc',
    '*abcd',
    'abcd*',
    'ab****yz',
    'ab\ncd',
    'ab\u202ecd',
    'x\ud800abcd',
    'a' + '\u0301'.repeat(80) + 'bcde',
  ])
    assert.equal(maskProjectLabel(input), null)
})

test('label revision advances during clock rollback and equal timestamps', () => {
  assert.equal(nextLabelRevision(10, 5), 11)
  assert.equal(nextLabelRevision(10, 10), 11)
  assert.equal(nextLabelRevision(undefined, 20), 20)
  assert.throws(() => nextLabelRevision(Number.MAX_SAFE_INTEGER))
})

test('independent processes share one exclusive key and reject corrupt files', async (t) => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-mask-'))
  t.after(() => rm(configDir, { recursive: true, force: true }))
  const options = { env: { TOKTAKEN_CONFIG_DIR: configDir } }
  const file = resolveMaskKeyPath('local-1', options)
  assert.equal(file, path.join(configDir, 'privacy', 'local-1', 'mask.key'))
  assert.throws(() => resolveMaskKeyPath('../escape', options))
  const module = new URL('../src/mask-key.js', import.meta.url)
  const script = `
    import { loadOrCreateMaskKey } from '${module.href}'
    import { createHash } from 'node:crypto'
    const key = await loadOrCreateMaskKey('local-1')
    process.stdout.write(createHash('sha256').update(key).digest('hex'))
  `
  const children = await Promise.all(
    Array.from({ length: 8 }, () =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, ...options.env },
      })
    )
  )
  assert.equal(new Set(children.map((child) => child.stdout)).size, 1)
  const saved = await loadOrCreateMaskKey('local-1', options)
  assert.equal(saved.length, 32)
  assert.ok(!Buffer.from(saved).equals(await loadOrCreateMaskKey('local-2', options)))
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700)
    await symlink(path.dirname(file), path.join(configDir, 'privacy', 'link'))
    await assert.rejects(loadOrCreateMaskKey('link', options))
  }
  await writeFile(file, 'invalid secret')
  await assert.rejects(loadOrCreateMaskKey('local-1', options), {
    message: 'Cannot safely load or create the local mask key',
  })
})

test('request fallbacks, repeated IDs and real parent turns use the complete logical values', () => {
  const request = {
    model: 'm',
    type: 'main' as const,
    durationMs: 0,
    usage: { inputTokens: 1, outputTokens: 1 },
  }
  const value = 'response'.repeat(50)
  const raw = {
    sessionId: 'source',
    turnId: 'turn',
    parentTurnId: 'parent',
    harness: 'test',
    endedAt: new Date().toISOString(),
    durationMs: 0,
    requests: [
      { ...request, sequence: 7 },
      ...[value, value + ':3', value].map((requestId) => ({ ...request, requestId })),
    ],
  }
  const result = transformTurnToV2(raw, key)
  assert.ok(result.ok)
  const parent = deriveWireId(key, 'turn', 'parent')
  assert.ok(parent.ok)
  assert.equal(result.payload.parentTurnId, parent.wireId)
  assert.equal(result.payload.projectId, undefined)
  assert.deepEqual(
    result.payload.requests.map((r) => r.requestId),
    ['turn:7', value, value + ':3', value + ':3:2'].map((v) => {
      const id = deriveRequestWireId(key, 'source', v)
      assert.ok(id.ok)
      return id.wireId
    })
  )
  assert.equal(transformTurnToV2(result.payload, key).ok, false)
})

test('simultaneous first loads share one binding without persisting environment credentials', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'tt-profiles-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const env = {
    TOKTAKEN_DEVICE_KEY: 'private-device-key',
    TOKTAKEN_API_URL: 'https://private.example',
  }
  const profiles = await Promise.all(
    Array.from({ length: 6 }, async () => (await loadReporterConfig({ paths, env })).upstreams[0]!)
  )
  assert.equal(new Set(profiles.map((p) => p.localId)).size, 1)
  const keys = await Promise.all(profiles.map(upstreamMaskKey))
  assert.ok(keys.every((key) => Buffer.from(key).equals(keys[0]!)))
  assert.doesNotMatch(await readFile(paths.configFile, 'utf8'), /private/)
  await writeFile(paths.configFile, '{"incomplete":')
  await assert.rejects(loadReporterConfig({ paths, env }), /Cannot read TokTaken configuration/)
  assert.equal(await readFile(paths.configFile, 'utf8'), '{"incomplete":')
})

test('local label transport excludes unmasked strings and paths', () => {
  for (const value of [null, 'To****en', '👩🏽‍💻****台']) assert.equal(isProjectHint(value), true)
  for (const value of ['TokTaken', 'To***en', 'a/To****en', 'a\\To****en'])
    assert.equal(isProjectHint(value), false)
})
