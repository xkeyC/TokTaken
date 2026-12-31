import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import * as nodeModule from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDefaultHarnessRegistry } from '../src/registry.js'

const trace = `
import {registerHooks} from 'node:module'
const loaded = []
registerHooks({load(url, context, next) {
  if (url.startsWith('file:')) loaded.push(url)
  if (process.env.FAIL && url.includes('/harness-claude-code/')) throw new Error('simulated module failure')
  return next(url, context)
}})
process.on('exit', () => console.log(JSON.stringify(loaded)))
`

test(
  'fresh hook processes load only the selected adapter and skip all UI and server modules',
  {
    skip: typeof nodeModule.registerHooks !== 'function',
  },
  async (t) => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-lazy-'))
    t.after(() => rm(homeDir, { recursive: true, force: true }))
    const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url))
    const preloader = 'data:text/javascript,' + encodeURIComponent(trace)
    function invoke(args: string[], fail = false) {
      const output = execFileSync(process.execPath, ['--import', preloader, bin, ...args], {
        encoding: 'utf8',
        input: '{}',
        cwd: homeDir,
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          PATH: path.dirname(process.execPath),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          TOKTAKEN_DISABLED: '1',
          ...(fail ? { FAIL: '1' } : {}),
        },
      })
        .trimEnd()
        .split('\n')
      const modules = JSON.parse(output.pop()!) as string[]
      const packages = new Set(
        modules
          .map((url) => url.match(/\/harness-([^/]+)\//)?.[1])
          .filter((name) => name && name !== 'cli' && name !== 'core')
      )
      return { output: output.join('\n'), modules, packages: [...packages] }
    }
    const registry = createDefaultHarnessRegistry({ homeDir })
    for (const adapter of registry.list()) {
      for (const name of [adapter.id, ...(adapter.aliases ?? [])]) {
        const { output, modules, packages } = invoke(['hook', name, 'Stop'])
        const expected = adapter.id.replace('antigravity-cli', 'antigravity')
        assert.deepEqual(packages, adapter.syncOnly ? [] : [expected], name)
        assert.deepEqual(JSON.parse(output), adapter.defaultHookStdout ?? {}, name)
        assert.doesNotMatch(
          modules.join('\n'),
          /\/(?:hub|setup-wizard|prompts|viewport|browser|progress|sync-runner|commands|cli|relay-server|ws-ingest-client)\.js/
        )
        if (adapter.syncOnly) assert.doesNotMatch(modules.join('\n'), /\/harness-core\//)
      }
    }
    for (const name of [
      'antigravity',
      'pi-coding-agent',
      'codex-cli',
      'codex-app',
      'dsh',
      'deepseek',
    ])
      assert.ok(registry.get(name))
    assert.equal(invoke(['hook', 'unknown']).output, '{}')
    assert.equal(invoke(['hook', 'claude-code', 'Stop'], true).output, '{}')
    for (const cmd of ['sync', 'install', 'update', 'uninstall']) {
      const result = invoke([
        cmd,
        'pi-coding-agent',
        ...(cmd === 'sync' ? ['--dry-run', '--concurrency', '2'] : []),
      ])
      assert.deepEqual(result.packages, ['pi'], cmd)
    }
  }
)
