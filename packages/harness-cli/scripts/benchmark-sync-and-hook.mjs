// Run from a frozen workspace install with Node 24. No remote access or user data.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { corpusBytes, generateCorpus } from './benchmark-corpus.mjs'

const baseline = 'c05cd0f68d12ae4bfb02db7010ff4fa5642d6e7f'
const script = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(script), '../../..')
const corpus = { sessions: Number(process.env.BENCH_SESSIONS ?? 60), turns: 10, requests: 10 }
const repeats = Number(process.env.BENCH_REPEATS ?? 3)
const delayMs = 5
const versions = ['before', 'after']
const childEnv = (home) => ({
  HOME: home,
  USERPROFILE: home,
  PATH: path.dirname(process.execPath),
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  NODE_NO_WARNINGS: '1',
  LANG: 'C',
  TZ: 'UTC',
})

// Export both builds into identical layouts with the same installed compiler and
// runtime dependencies. No npm scripts, branch switching or prebuilt dist files.
async function build(root, before) {
  await mkdir(root, { recursive: true })
  const packages = [
    'shared',
    'harness-core',
    ...(await readdir(path.join(repo, 'packages'))).filter(
      (name) => name.startsWith('harness-') && !['harness-core', 'harness-cli'].includes(name)
    ),
    'harness-cli',
  ]
  if (before) {
    const input = execFileSync(
      'git',
      ['archive', baseline, ...packages.map((name) => 'packages/' + name)],
      { cwd: repo, maxBuffer: 64 * 1024 * 1024 }
    )
    execFileSync('tar', ['-xf', '-'], { cwd: root, input })
  } else {
    for (const name of packages) {
      for (const part of ['package.json', 'tsconfig.json', 'src']) {
        const relative = path.join('packages', name, part)
        await cp(path.join(repo, relative), path.join(root, relative), { recursive: true })
      }
    }
  }
  const modules = path.join(root, 'node_modules')
  await mkdir(path.join(modules, '@toktaken'), { recursive: true })
  const installed = path.join(repo, 'packages/harness-core/node_modules')
  for (const name of ['@types', 'ws']) {
    await symlink(await realpath(path.join(installed, name)), path.join(modules, name), 'junction')
  }
  for (const name of packages) {
    const dir = path.join(root, 'packages', name)
    await symlink(dir, path.join(modules, '@toktaken', name), 'junction')
    execFileSync(
      process.execPath,
      [path.join(installed, 'typescript/bin/tsc'), '-p', 'tsconfig.json'],
      { cwd: dir, stdio: 'inherit', env: childEnv(root) }
    )
  }
}

async function worker(root, data, mode) {
  const tmp = path.dirname(root)
  assert.match(path.basename(tmp), /^toktaken-benchmark-/)
  assert.equal(path.dirname(os.homedir()), tmp)
  assert.equal(path.join(tmp, 'data'), data)
  const dist = (name) => pathToFileURL(path.join(root, 'packages', name, 'dist/index.js')).href
  const { createDefaultHarnessRegistry, runHistoricalSync } = await import(dist('harness-cli'))
  const { resolveReporterPaths, FileCursorStore } = await import(dist('harness-core'))
  const paths = resolveReporterPaths()
  const hash = createHash('sha256')
  const observe = (batch) => {
    for (const turn of batch.turns) hash.update(JSON.stringify(turn)).update('\n')
    return batch
  }
  const adapters = createDefaultHarnessRegistry({ homeDir: os.homedir() }).list()
  for (const adapter of adapters) {
    const dataDir = path.join(data, adapter.id)
    if (adapter.streamTurns) {
      const stream = adapter.streamTurns.bind(adapter)
      adapter.streamTurns = async function* (options, deps) {
        for await (const batch of stream({ ...options, dataDir }, deps)) yield observe(batch)
      }
    } else {
      const collect = adapter.collectTurns.bind(adapter)
      adapter.collectTurns = async (options, deps) =>
        observe(await collect({ ...options, dataDir }, deps))
    }
  }
  let calls = 0
  const start = performance.now()
  const result = await runHistoricalSync({
    adapters,
    paths,
    env: { TOKTAKEN_API_URL: 'https://benchmark.invalid', TOKTAKEN_DEVICE_KEY: 'tt_dev_benchmark' },
    writeOut() {},
    dryRun: mode === 'full',
    fetchImpl: async (_, init) => {
      calls++
      const body = JSON.parse(init.body)
      if (mode === 'upload') await delay(delayMs)
      const results = (body.turns ?? [body]).map(({ sessionId, turnId }) => ({
        sessionId,
        turnId,
        duplicate: false,
      }))
      return Response.json({
        data: body.turns
          ? {
              results,
              totalTurns: results.length,
              acceptedTurns: results.length,
              duplicateTurns: 0,
            }
          : results[0],
      })
    },
  })
  const ms = performance.now() - start
  const rss = process.resourceUsage().maxRSS / 1024
  assert.equal(result.exitCode, 0)
  if (mode === 'upload' || mode === 'append')
    assert.equal(result.flushSummary?.sent, result.totalTurns)
  const store = new FileCursorStore(paths.cursorDir)
  for (const { id } of adapters) {
    const cursors = await store.snapshot(id)
    for (const key of Object.keys(cursors).sort()) {
      const { updatedAt, ...cursor } = cursors[key]
      hash.update(JSON.stringify([id, cursor]))
    }
  }
  console.log(
    JSON.stringify({
      ms,
      rss,
      calls,
      hash: hash.digest('hex'),
      turns: result.totalTurns,
      requests: result.totalRequests,
      counts: result.adapterStats.map((s) => [
        s.harness,
        s.scannedSessions,
        s.turnsFound,
        s.requestsFound,
      ]),
    })
  )
}

function median(items) {
  const sorted = [...items].sort((a, b) => a - b)
  const mid = Math.floor(items.length / 2)
  return Number(((sorted[mid] + sorted[Math.floor((items.length - 1) / 2)]) / 2).toFixed(2))
}

async function benchmark() {
  assert.ok([repeats, corpus.sessions].every((n) => Number.isInteger(n) && n > 0))
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'toktaken-benchmark-'))
  try {
    for (const version of versions) await build(path.join(tmp, version), version === 'before')
    const data = path.join(tmp, 'data')
    await generateCorpus(data, corpus)
    console.log(
      JSON.stringify({
        baseline,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0].model,
        bytes: await corpusBytes(data),
        corpus,
        repeats,
        delayMs,
      })
    )
    const loader = path.join(tmp, 'measure.mjs')
    await writeFile(
      loader,
      `
      let modules = 0
      if (process.env.TRACE) {
        const {registerHooks} = await import('node:module')
        registerHooks({load(url, context, next) {
          if (url.startsWith('file:')) modules++
          return next(url, context)
        }})
      }
      process.on('exit',()=>console.log(JSON.stringify({rss:process.resourceUsage().maxRSS/1024, modules})))
    `
    )
    const rows = []
    const perMode = new Map()
    for (const mode of [
      'full',
      'upload',
      'warm',
      'append',
      'claude-code',
      'codex',
      'deepseek-harness',
    ]) {
      if (mode === 'append') await generateCorpus(data, corpus, true)
      const hook = !['full', 'upload', 'warm', 'append'].includes(mode)
      const results = { before: [], after: [] }
      const times = hook ? Math.max(repeats, 9) : repeats
      for (let i = 0; i < times; i++) {
        for (const version of i % 2 ? versions.toReversed() : versions) {
          const root = path.join(tmp, version)
          const home = path.join(tmp, version + '-home-' + i)
          await mkdir(home, { recursive: true })
          const env = childEnv(home)
          const args = hook
            ? [
                '--import',
                pathToFileURL(loader).href,
                path.join(root, 'packages/harness-cli/dist/bin.js'),
                'hook',
                mode,
                'Stop',
              ]
            : [script, 'worker', root, data, mode]
          const execute = (trace = false) => {
            const start = performance.now()
            const out = execFileSync(process.execPath, args, {
              cwd: tmp,
              env: trace ? { ...env, TRACE: '1' } : env,
              input: '{}',
              encoding: 'utf8',
            })
            const ms = performance.now() - start
            const lines = out.trim().split('\n')
            if (hook) assert.equal(lines[0], '{}')
            const metrics = JSON.parse(lines.at(-1))
            if (hook) metrics.ms = ms
            return metrics
          }
          const metrics = execute()
          if (hook && i === 0) metrics.modules = execute(true).modules
          if (!hook) {
            const { ms, rss, calls, ...proof } = metrics
            if (!perMode.has(mode)) perMode.set(mode, proof)
            assert.deepEqual(proof, perMode.get(mode), version + ' ' + mode + ' parity')
            const n =
              mode === 'warm'
                ? 0
                : mode === 'append'
                  ? Math.ceil(corpus.sessions / 10)
                  : corpus.sessions * corpus.turns
            assert.equal(proof.turns, 8 * n, JSON.stringify(proof.counts))
            assert.equal(proof.requests, 8 * n * corpus.requests, JSON.stringify(proof.counts))
          }
          results[version].push(metrics)
        }
      }
      const row = { mode, runs: times }
      for (const version of versions) {
        const samples = results[version]
        row[version] = {
          ms: median(samples.map((s) => s.ms)),
          peakMiB: median(samples.map((s) => s.rss)),
          ...(hook ? { fileModules: samples[0].modules } : { calls: samples[0].calls }),
        }
      }
      rows.push(row)
      console.log(JSON.stringify({ ...row, proof: perMode.get(mode) }))
    }
    return rows
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

if (process.argv[2] === 'worker') await worker(...process.argv.slice(3))
else await benchmark()
