import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import zlib from 'node:zlib'
import { createClaudeCodeAdapter } from '@toktaken/harness-claude-code'
import { FileRealtimeCursorStore, resolveReporterPaths } from '@toktaken/harness-core'
import { createPiAdapter } from '@toktaken/harness-pi'
import { CLI_VERSION, createDefaultHarnessRegistry, runCli } from '../src/index.js'
import { isNpxPath, runtimePath, runtimeWorks } from '../src/runtime.js'

it('installs all plugins outside npx, survives eviction, and diagnoses missing dependencies', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toktaken npx-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cache = path.join(dir, '_npx', 'cache-id', 'node_modules', '@toktaken', 'harness-cli')
  await mkdir(cache, { recursive: true })
  await cp(new URL('../../package.json', import.meta.url), path.join(cache, 'package.json'))
  await cp(new URL('../src/', import.meta.url), path.join(cache, 'dist'), { recursive: true })
  const cliEntryPath = path.join(cache, 'dist', 'bin.js')
  assert.equal(isNpxPath('C:\\npm-cache\\_npx\\id\\bin.js'), true)
  const registry = createDefaultHarnessRegistry({ homeDir: dir })
  const paths = resolveReporterPaths({ homeDir: dir, env: {} })
  let output = ''
  const run = (...argv: string[]) =>
    runCli({
      argv,
      cliEntryPath,
      registry,
      paths,
      env: {},
      stdout: (chunk) => {
        output += chunk
      },
      fetchImpl: async () => Response.json({ data: { service: 'api' } }),
    })
  assert.equal(await run('install', 'all'), 0)
  await rm(path.join(dir, '_npx'), { recursive: true })
  assert.equal(registry.listPlugins().length, 6)
  assert.equal((await registry.require('dsh').getStatus()).installed, false)
  for (const adapter of registry.listPlugins()) {
    assert.equal((await adapter.getStatus()).hookRuntime, 'managed', adapter.id)
  }
  const stable = runtimePath(paths.stateDir)
  assert.equal(
    execFileSync(process.execPath, [stable, '--version'], { encoding: 'utf8' }).trim(),
    CLI_VERSION
  )
  assert.equal(
    execFileSync(process.execPath, [stable, 'hook', 'claude-code', 'Stop'], {
      encoding: 'utf8',
      input: '{}',
      cwd: dir,
      env: {
        HOME: dir,
        USERPROFILE: dir,
        TOKTAKEN_DISABLED: '1',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    }),
    '{}\n'
  )
  assert.equal(await run('doctor'), 0)
  assert.match(output, /startup OK/)
  await rm(path.join(paths.stateDir, 'runtime', CLI_VERSION, 'node_modules', 'ws'), {
    recursive: true,
  })
  assert.equal(await runtimeWorks(stable), false)
  assert.equal(await run('doctor'), 0)
  assert.match(output, /Managed CLI failed startup check/)
})

it('does not suggest Claude Code or Pi for shared skills directories alone', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-skills-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const options = { homeDir, binaryName: null }
  const claude = createClaudeCodeAdapter(options)
  const pi = createPiAdapter(options)
  for (const folder of [claude.getClaudeDir(), pi.getAgentDir()]) {
    await mkdir(path.join(folder, 'skills'), { recursive: true })
  }
  for (const adapter of [claude, pi]) {
    const status = await adapter.getStatus()
    assert.equal(status.detected, false)
    assert.equal(status.configDirOnly, true)
    await mkdir(status.dataPath!, { recursive: true })
    assert.equal((await adapter.getStatus()).detected, true)
  }
})

it('keeps a realtime cursor unchanged until the local relay accepts usage', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-retry-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const registry = createDefaultHarnessRegistry({ homeDir })
  const transcript = path.join(homeDir, 'rollout.jsonl')
  const cursor = new FileRealtimeCursorStore(paths.realtimeCursorDir, { configDir: paths.configDir })
  const input = JSON.stringify({ session_id: 'test', transcript_path: transcript })
  const invoke = () =>
    runCli({
      argv: ['hook', 'codex', 'PostToolUse'],
      paths,
      registry,
      env: {},
      stdinText: input,
      stdout: () => {},
      fetchImpl: async () => {
        throw new Error('unexpected fetch')
      },
    })
  const context =
    JSON.stringify({ type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5' } }) + '\n'
  await writeFile(transcript, context)
  assert.equal(await invoke(), 0)
  const previous = await cursor.get('codex', 'test')
  assert.equal(previous?.byteOffset, Buffer.byteLength(context))
  await writeFile(
    transcript,
    context +
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: new Date().toISOString(),
        payload: {
          turn_id: 't1',
          response_id: 'resp',
          usage: { input_tokens: 120, output_tokens: 5 },
        },
      }) +
      '\n'
  )
  assert.equal(await invoke(), 0)
  assert.deepEqual(await cursor.get('codex', 'test'), previous)
})

it('fails explicit DSH sync but continues sync all without Zstandard', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-no-zstd-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const original = Object.getOwnPropertyDescriptor(zlib, 'zstdDecompressSync')
  if (original) {
    t.after(() => {
      Object.defineProperty(zlib, 'zstdDecompressSync', original)
      syncBuiltinESMExports()
    })
    Reflect.deleteProperty(zlib, 'zstdDecompressSync')
    syncBuiltinESMExports()
  }
  const registry = createDefaultHarnessRegistry({ homeDir })
  const paths = resolveReporterPaths({ homeDir, env: {} })
  let output = ''
  const run = (target: string) => runCli({
    argv: ['sync', target, '--dry-run', '--data-dir', homeDir],
    registry, paths, env: {},
    stdout: (chunk) => { output += chunk },
    stderr: (chunk) => { output += chunk },
    fetchImpl: async () => assert.fail('Unexpected HTTP request'),
  })
  assert.equal(await run('dsh'), 1)
  assert.match(output, /Zstandard/)
  assert.match(output, /Upgrade to Node.js/)
  output = ''
  assert.equal(await run('all'), 0)
  assert.match(output, /Skipped deepseek-harness/)
  assert.match(output, /Zstandard/)
  assert.match(output, /\[claude-code\] Scanned/)
})

it('keeps DeepSeek Harness out of hook installation and delivery', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-dsh-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const registry = createDefaultHarnessRegistry({ homeDir })
  const paths = resolveReporterPaths({ homeDir, env: {} })
  let output = ''
  let error = ''
  const run = (...argv: string[]) =>
    runCli({
      argv, registry, paths, env: {},
      stdout: (chunk) => { output += chunk },
      stderr: (chunk) => { error += chunk },
      fetchImpl: async () => assert.fail('Unexpected HTTP request'),
    })
  assert.equal(await run('install', 'dsh'), 1)
  assert.match(error, /sync dsh/)
  assert.equal(await run('hook', 'deepseek-harness', 'Stop'), 0)
  assert.equal(output, '{}\n')
  assert.equal(registry.listPlugins().some((adapter) => adapter.id === 'deepseek-harness'), false)
  assert.deepEqual(registry.require('dsh').supportedEvents, [])
})
