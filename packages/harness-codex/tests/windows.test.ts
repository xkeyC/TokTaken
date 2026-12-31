import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { CODEX_HOOK_EVENTS, createCodexAdapter } from '../src/index.js'
import { findWindowsCodex } from '../src/windows-codex.js'
import { windowsHookCommand } from '../src/windows-runner.js'

it('prefers codex.exe on PATH and only queries the desktop package when missing', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'toktaken 路径 with spaces-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = path.join(root, 'app', 'resources')
  await mkdir(resources, { recursive: true })
  const desktop = path.join(resources, 'codex.exe')
  await writeFile(desktop, '')
  const standalone = path.join(root, 'codex.exe')
  await writeFile(standalone, '')
  const search = `;${path.join(root, 'missing')};"${root}"`
  assert.equal(
    await findWindowsCodex(search, async () => assert.fail('Unexpected AppX query')),
    standalone
  )
  await rm(standalone)
  assert.equal(await findWindowsCodex(search, async () => root), desktop)
  await rm(desktop)
  assert.equal(await findWindowsCodex(search, async () => root), null)
})

it('falls back to manual review when desktop discovery fails or returns a relative path', async () => {
  assert.equal(
    await findWindowsCodex('', async () => {
      throw new Error('Access denied')
    }),
    null
  )
  assert.equal(await findWindowsCodex('', async () => ''), null)
  assert.equal(await findWindowsCodex('', async () => 'relative'), null)
})

it('keeps explicit binary overrides and opt-outs independent of Windows discovery', async () => {
  for (const binaryName of [null, 'custom-codex.exe']) {
    const adapter = createCodexAdapter({ platform: 'win32', binaryName })
    assert.equal(await adapter.resolveBinary(), binaryName)
  }
  assert.equal(await createCodexAdapter({ platform: 'linux' }).resolveBinary(), 'codex')
})

it('quotes Windows paths as PowerShell literals and invokes Node explicitly', () => {
  assert.equal(
    windowsHookCommand(
      'C:\\Program Files\\nodejs\\node.exe',
      "D:\\李 O'Neil\\$env & (test)\\hooks\\toktaken-codex-hook.mjs",
      'PostToolUse'
    ),
    "& 'C:\\Program Files\\nodejs\\node.exe' 'D:\\李 O''Neil\\$env & (test)\\hooks\\toktaken-codex-hook.mjs' PostToolUse"
  )
})

it('migrates same-version Unix hooks once on Windows and preserves user hooks', async (t) => {
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-migrate-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))
  const options = { codexHome, binaryName: null }
  const unix = createCodexAdapter({ ...options, platform: 'linux' })
  const win = createCodexAdapter({ ...options, platform: 'win32' })
  const install = { nodePath: process.execPath, cliEntryPath: 'cli.js', pluginVersion: '0.3.1' }
  const hooksPath = win.getHooksConfigPath()
  const original = {
    extra: true,
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node my-toktaken-codex-hook.mjs' }] }] },
  }
  await writeFile(hooksPath, JSON.stringify(original))
  await unix.install(install)
  const status = { expectedPluginVersion: install.pluginVersion }
  assert.equal((await win.getStatus(status)).pluginUpdateAvailable, true)
  await win.install(install)
  assert.equal(existsSync(unix.getRunnerPath()), false)
  assert.equal(existsSync(win.getRunnerPath()), true)
  const installed = await win.getStatus(status)
  assert.equal(installed.installed, true)
  assert.equal(installed.installedPluginVersion, install.pluginVersion)
  assert.equal(installed.pluginUpdateAvailable, false)
  const saved = await readFile(hooksPath, 'utf8')
  await win.install(install)
  assert.equal(await readFile(hooksPath, 'utf8'), saved)
  assert.doesNotMatch(saved, /toktaken-codex-hook\.sh/)
  for (const event of CODEX_HOOK_EVENTS) {
    const groups = JSON.parse(saved).hooks[event]
    assert.equal(groups.at(-1).hooks[0].timeout, event === 'SessionEnd' ? 3 : 15)
    assert.equal(groups.length, event === 'Stop' ? 2 : 1)
    assert.equal(
      groups.at(-1).hooks[0].command,
      windowsHookCommand(process.execPath, win.getRunnerPath(), event)
    )
  }
  await win.uninstall()
  assert.equal(existsSync(win.getRunnerPath()), false)
  assert.deepEqual(JSON.parse(await readFile(hooksPath, 'utf8')), original)
})

it('forwards stdin and arguments, throttles pulses and isolates failures on Windows', async (t) => {
  const codexHome = await mkdtemp(path.join(os.tmpdir(), "toktaken 李 O'Neil & $-"))
  t.after(() => rm(codexHome, { recursive: true, force: true }))
  const adapter = createCodexAdapter({ platform: 'win32', codexHome, binaryName: null })
  const cliEntryPath = path.join(codexHome, 'fake cli.cjs')
  const log = path.join(codexHome, 'hits.jsonl')
  await writeFile(
    cliEntryPath,
    [
      "const fs = require('node:fs')",
      "const input = fs.readFileSync(0, 'utf8')",
      'const hit = JSON.stringify({ args: process.argv.slice(2), input })',
      "fs.appendFileSync(process.env.TEST_LOG, hit + '\\n')",
      "console.log('ignored')",
      "console.error('ignored')",
      'process.exitCode = 1',
    ].join('\n')
  )
  await adapter.install({ nodePath: process.execPath, cliEntryPath })
  const env = {
    ...process.env,
    TEST_LOG: log,
    TOKTAKEN_PULSE_STAMP_FILE: path.join(codexHome, 'stamp'),
  }
  const input = JSON.stringify({ transcript_path: path.join(codexHome, '测试.jsonl') }) + '\r\n'
  function invoke(event: string) {
    const output = execFileSync(process.execPath, [adapter.getRunnerPath(), event], { input, env })
    assert.equal(output.toString(), '{}\n')
  }
  for (const event of CODEX_HOOK_EVENTS) invoke(event)
  invoke('PostToolUse')
  const hits = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  const deadline = Date.now() + 3000
  while ((await hits()).length < 4 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual(
    await hits(),
    CODEX_HOOK_EVENTS.map((event) => ({ args: ['hook', 'codex', event], input }))
  )
  await rm(cliEntryPath)
  invoke('Stop')
})
