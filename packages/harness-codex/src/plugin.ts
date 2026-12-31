import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CODEX_HOOK_EVENTS } from './types.js'
import type { CodexHarnessAdapter } from './adapter.js'
import { codexRequest } from './codex-app-server.js'
import { mergeTokTakenCodexHooks } from './hooks-config.js'

const market = 'toktaken-reporter'
const name = 'toktaken'
export const CODEX_PLUGIN_ID = `${name}@${market}`
export function codexPluginHookKey(event: string) {
  const key = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  return `${CODEX_PLUGIN_ID}:hooks/hooks.json:${key}:0:0`
}
const manifest = '.codex-plugin/plugin.json'
const catalog = '.agents/plugins/marketplace.json'
const hooks = 'hooks/hooks.json'
const json = (value: object) => JSON.stringify(value, null, 2) + '\n'
const marketplace = json({
  name: market,
  plugins: [
    {
      name,
      source: { source: 'local', path: './plugins/toktaken' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
})

interface Config {
  marketplaces?: Record<string, { source_type: string; source: string }>
  plugins?: Record<string, { enabled: boolean }>
}

interface Plugin {
  summary: {
    id: string
    source: { type: string; path: string }
    installed: boolean
    enabled: boolean
  }
  hooks: { key: string; eventName: string }[]
}

export function pluginRoot(home: string) {
  return path.join(home, market)
}

export async function pluginPaths(adapter: CodexHarnessAdapter, targetDir?: string) {
  const home = await realpath(adapter.getCodexHome(targetDir))
  const root = pluginRoot(home)
  const source = path.join(root, 'plugins', name)
  const marketplacePath = path.join(root, catalog)
  const filename = path.basename(adapter.getRunnerPath())
  const request = <T>(method: Parameters<typeof codexRequest>[1], params: object) =>
    codexRequest<T>(adapter, method, params, home)
  const params = { marketplacePath, pluginName: name }

  function cache(version: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(version))
      throw new Error('Invalid Codex plugin version')
    const dir = path.join(home, 'plugins', 'cache', market, name, version)
    return { dir, runner: path.join(dir, filename), hooksPath: path.join(dir, hooks) }
  }

  async function read() {
    const { plugin } = await request<{ plugin: Plugin }>('plugin/read', params)
    const summary = plugin.summary
    if (
      summary.id !== CODEX_PLUGIN_ID ||
      summary.source.type !== 'local' ||
      summary.source.path !== source
    ) {
      throw new Error('Unexpected Codex plugin source')
    }
    return plugin
  }

  async function registration() {
    const { config } = await request<{ config: Config }>('config/read', {})
    const entry = config.marketplaces?.[market]
    const plugin = config.plugins?.[CODEX_PLUGIN_ID]
    if ((entry && (entry.source_type !== 'local' || entry.source !== root)) || (!entry && plugin)) {
      throw new Error(`Codex marketplace conflict: ${market}`)
    }
    return { registered: Boolean(entry), disabled: plugin?.enabled === false }
  }

  async function current() {
    const data = JSON.parse(await readFile(path.join(source, manifest), 'utf8'))
    if (data.name !== name || typeof data.version !== 'string')
      throw new Error('Invalid TokTaken manifest')
    return cache(data.version)
  }

  // Reject extra files (including additional plugin capabilities) and symbolic links.
  const allowed = [
    catalog,
    ...[manifest, hooks, filename].map((file) => 'plugins/toktaken/' + file),
  ]
  async function checkSource(dir = root, prefix = ''): Promise<void> {
    if ((await lstat(dir)).isSymbolicLink()) throw new Error(`Unexpected symlink: ${dir}`)
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix + item.name
      if (item.isDirectory() && allowed.some((file) => file.startsWith(relative + '/'))) {
        await checkSource(path.join(dir, item.name), relative + '/')
      } else if (!item.isFile() || !allowed.includes(relative)) {
        throw new Error(`Unexpected Codex plugin file: ${relative}`)
      }
    }
    if (dir === root && (await readFile(marketplacePath, 'utf8')) !== marketplace) {
      throw new Error(`Refusing to replace an unknown marketplace at ${root}`)
    }
  }

  async function install(nodePath: string, runner: string, version: string) {
    const { registered, disabled } = await registration()
    if (disabled) throw new Error('TokTaken 插件已禁用，请先在 Codex 中手动启用。')
    const target = cache(version)
    const files = new Map([
      [
        manifest,
        json({ name, version, description: 'TokTaken usage reporting for Codex CLI and App' }),
      ],
      [
        hooks,
        json(
          mergeTokTakenCodexHooks({}, adapter.getHookEntries(nodePath, home, target.runner)).config
        ),
      ],
      [filename, runner],
    ])
    if (existsSync(root)) {
      await checkSource()
    } else {
      await mkdir(path.dirname(marketplacePath), { recursive: true, mode: 0o700 })
      await writeFile(marketplacePath, marketplace, { flag: 'wx' })
    }
    for (const [file, content] of files) {
      const dest = path.join(source, file)
      if ((await readFile(dest, 'utf8').catch(() => null)) === content) continue
      await mkdir(path.dirname(dest), { recursive: true })
      await rm(dest, { force: true })
      await writeFile(dest, content, { flag: 'wx', mode: file === filename ? 0o755 : 0o644 })
    }
    if (process.platform !== 'win32') await chmod(path.join(source, filename), 0o755)
    if (!registered) {
      const added = await request<{ marketplaceName: string; installedRoot: string }>(
        'marketplace/add',
        { source: root }
      )
      if (added.marketplaceName !== market || added.installedRoot !== root)
        throw new Error('Unexpected Codex marketplace')
    }
    const matches = async () => {
      for (const [file, content] of files) {
        const dest = path.join(target.dir, file)
        if (
          (await readFile(dest, 'utf8').catch(() => null)) !== content ||
          (await realpath(dest)) !== dest
        )
          return false
      }
      return true
    }
    const { summary } = await read()
    if (summary.installed && !summary.enabled) throw new Error('Codex plugin is disabled')
    if (!summary.installed || !(await matches())) await request('plugin/install', params)
    const installed = await read()
    if (!installed.summary.installed || !installed.summary.enabled || !(await matches())) {
      throw new Error('Unable to verify installed Codex plugin')
    }
    return target.hooksPath
  }

  async function uninstall() {
    await checkSource()
    const { registered } = await registration()
    const { summary } = await read()
    // Codex retains trust across reinstall. Keep user choices such as enabled=false.
    const edits = CODEX_HOOK_EVENTS.flatMap((event) =>
      ['trusted_hash', 'trusted_content_hash'].map((field) => ({
        keyPath: `hooks.state.${JSON.stringify(codexPluginHookKey(event))}.${field}`,
        value: null,
        mergeStrategy: 'upsert',
      }))
    )
    await request('config/batchWrite', { edits })
    if (summary.installed) await request('plugin/uninstall', { pluginId: CODEX_PLUGIN_ID })
    if (registered) await request('marketplace/remove', { marketplaceName: market })
    await rm(root, { recursive: true })
  }

  return { root, read, current, install, uninstall }
}
