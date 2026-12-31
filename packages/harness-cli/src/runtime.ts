import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CLI_VERSION } from './ui.js'

const exec = promisify(execFile)
const entry = path.join('node_modules', '@toktaken', 'harness-cli', 'dist', 'bin.js')

export function isNpxPath(file: string): boolean {
  return /(?:^|[\\/])_npx[\\/]/i.test(file)
}

export function runtimePath(stateDir: string, version = CLI_VERSION): string {
  return path.join(stateDir, 'runtime', version, entry)
}

export async function runtimeWorks(bin: string, version = CLI_VERSION): Promise<boolean> {
  if (!existsSync(bin)) return false
  try {
    const { stdout } = await exec(process.execPath, [bin, '--version'], {
      timeout: 5000,
      windowsHide: true,
    })
    return stdout.trim() === version
  } catch {
    return false
  }
}

/** Copy only the published runtime files, never the rest of the user's npx cache. */
async function copyRuntime(source: string, destination: string): Promise<void> {
  const modules = path.join(destination, 'node_modules')
  const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  const roots = new Map([['@toktaken/harness-cli', source]])
  for (const name of Object.keys(manifest.dependencies)) {
    if (!name.startsWith('@toktaken/')) throw new Error(`Unexpected CLI dependency: ${name}`)
    roots.set(name, path.dirname(path.dirname(fileURLToPath(import.meta.resolve(name)))))
  }
  for (const [name, root] of roots) {
    const target = path.join(modules, name)
    await mkdir(target, { recursive: true })
    await cp(path.join(root, 'package.json'), path.join(target, 'package.json'))
    await cp(path.join(root, 'dist'), path.join(target, 'dist'), { recursive: true })
    if (existsSync(path.join(root, 'openclaw.plugin.json'))) {
      await cp(path.join(root, 'openclaw.plugin.json'), path.join(target, 'openclaw.plugin.json'))
    }
  }
  // ws is harness-core's only external runtime dependency. Resolve it from core
  // so nested npm installations and hoisted ones both work.
  const core = createRequire(import.meta.resolve('@toktaken/harness-core'))
  const ws = path.dirname(core.resolve('ws/package.json'))
  await cp(ws, path.join(modules, 'ws'), {
    recursive: true,
    filter: (file) => path.basename(file) !== 'node_modules',
  })
}

export async function prepareHookRuntime(bin: string, stateDir: string): Promise<string> {
  if (!isNpxPath(bin)) return bin
  const parent = path.join(stateDir, 'runtime')
  const target = path.join(parent, CLI_VERSION)
  const stable = runtimePath(stateDir)
  if (await runtimeWorks(stable)) return stable
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const temp = await mkdtemp(path.join(parent, '.install-'))
  try {
    await copyRuntime(path.dirname(path.dirname(bin)), temp)
    if (!(await runtimeWorks(path.join(temp, entry)))) {
      throw new Error('Cannot start the copied TokTaken CLI. Hooks were left unchanged.')
    }
    // Another installer may have completed while we were copying.
    if (await runtimeWorks(stable)) return stable
    if (existsSync(target)) {
      const backup = await mkdtemp(path.join(parent, '.repair-'))
      await rename(target, path.join(backup, 'previous'))
    }
    await rename(temp, target)
    return stable
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
