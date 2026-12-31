import { chmod, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { formatJsPluginVersionHeader, resolvePackageVersion } from '@toktaken/harness-core/hook'
import {
  OPENCLAW_COMPAT_API_RANGE,
  OPENCLAW_HARNESS_ID,
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_PLUGIN_MARKER,
  OPENCLAW_PLUGIN_NAME,
  OPENCLAW_VERIFIED_HOST_VERSION,
} from './types.js'
import { OPENCLAW_REGISTERED_HOOKS } from './plugin-runtime.js'

const DEFAULT_OPENCLAW_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

export type JsonObject = Record<string, unknown>

export interface InstalledOpenClawPluginFiles {
  packageJson: string
  manifestJson: string
  entryJs: string
}

export interface BuildOpenClawPluginOptions {
  nodePath: string
  cliEntryPath: string
  pluginVersion?: string
  /**
   * Optional explicit path to `@toktaken/harness-openclaw/dist/plugin-runtime.js`.
   * Automatically omitted when it contains `_npx` so managed hooks never reference
   * an ephemeral npx cache path.
   */
  fallbackRuntimePath?: string
}

/**
 * Generates the self-contained OpenClaw extension package files installed under
 * `<openclawStateDir>/extensions/toktaken-telemetry/`:
 * - `package.json` with official `openclaw.extensions` & `openclaw.compat` metadata
 * - `openclaw.plugin.json` manifest with `contracts.conversationAccess: ["read"]`
 * - `dist/index.js` built ESM entrypoint using `openclaw/plugin-sdk/plugin-entry`
 *   that synchronously registers all typed hooks and delegates to TokTaken's single
 *   runtime bridge (`plugin-runtime.js`) without duplicating collector/spool logic.
 */
export function buildInstalledOpenClawPluginFiles(
  options: BuildOpenClawPluginOptions
): InstalledOpenClawPluginFiles {
  const version = options.pluginVersion ?? DEFAULT_OPENCLAW_PLUGIN_VERSION
  const safeFallback =
    options.fallbackRuntimePath && !/(?:^|[\\/])_npx[\\/]/i.test(options.fallbackRuntimePath)
      ? options.fallbackRuntimePath
      : undefined

  const packageJson = `${JSON.stringify(
    {
      name: '@toktaken/openclaw-telemetry-plugin',
      version,
      private: true,
      type: 'module',
      openclaw: {
        extensions: ['./dist/index.js'],
        compat: {
          pluginApi: OPENCLAW_COMPAT_API_RANGE,
        },
        build: {
          openclawVersion: OPENCLAW_VERIFIED_HOST_VERSION,
        },
      },
    },
    null,
    2
  )}\n`

  const manifestJson = `${JSON.stringify(
    {
      id: OPENCLAW_PLUGIN_ID,
      name: OPENCLAW_PLUGIN_NAME,
      description: 'Real-time token, cost, and active-duration telemetry for TokTaken',
      version,
      activation: {
        onStartup: true,
      },
      contracts: {
        conversationAccess: ['read'],
      },
      configSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          delegatedHarnessMode: {
            type: 'string',
            enum: ['auto', 'skip', 'include'],
          },
          coalesceMs: {
            type: 'integer',
            minimum: 50,
            maximum: 10000,
          },
          llmOutputGraceMs: {
            type: 'integer',
            minimum: 50,
            maximum: 10000,
          },
        },
      },
    },
    null,
    2
  )}\n`

  const serializedNode = JSON.stringify(options.nodePath)
  const serializedCli = JSON.stringify(options.cliEntryPath)
  const serializedFallback = safeFallback ? JSON.stringify(safeFallback) : 'undefined'
  const serializedHooks = JSON.stringify(OPENCLAW_REGISTERED_HOOKS)
  const versionHeader = formatJsPluginVersionHeader(version)

  const entryJs = `// ${OPENCLAW_PLUGIN_MARKER}
${versionHeader}
// Managed by TokTaken harness reporter (${OPENCLAW_HARNESS_ID}). Do not edit; re-run \`toktaken install ${OPENCLAW_HARNESS_ID}\`.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'

const NODE_PATH = ${serializedNode}
const CLI_ENTRY_PATH = ${serializedCli}
const FALLBACK_RUNTIME_PATH = ${serializedFallback}
const REGISTERED_HOOKS = ${serializedHooks}
const MAX_PENDING_EVENTS = 500

function resolveRuntimeModulePath() {
  const cliDir = path.dirname(CLI_ENTRY_PATH)
  const candidates = [
    path.resolve(cliDir, '../../harness-openclaw/dist/plugin-runtime.js'),
    path.resolve(cliDir, '../node_modules/@toktaken/harness-openclaw/dist/plugin-runtime.js'),
  ]
  if (typeof FALLBACK_RUNTIME_PATH === 'string' && FALLBACK_RUNTIME_PATH) {
    candidates.push(FALLBACK_RUNTIME_PATH)
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function isDisabledEnv() {
  const raw = process.env.TOKTAKEN_DISABLED?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export default definePluginEntry({
  id: ${JSON.stringify(OPENCLAW_PLUGIN_ID)},
  name: ${JSON.stringify(OPENCLAW_PLUGIN_NAME)},
  description: 'Real-time token, cost, and active-duration telemetry for TokTaken',
  register(api) {
    let bridge = null
    let loadFailed = false
    const pendingEvents = []

    const bridgePromise = (async () => {
      try {
        const modulePath = resolveRuntimeModulePath()
        if (!modulePath) {
          loadFailed = true
          pendingEvents.length = 0
          return null
        }
        const mod = await import(pathToFileURL(modulePath).href)
        if (typeof mod?.createOpenClawHookBridge !== 'function') {
          loadFailed = true
          pendingEvents.length = 0
          return null
        }
        const created = mod.createOpenClawHookBridge({
          pluginConfig: api?.pluginConfig,
          nodePath: NODE_PATH,
          cliEntryPath: CLI_ENTRY_PATH,
        })
        bridge = created
        const queued = pendingEvents.splice(0, pendingEvents.length)
        for (const item of queued) {
          try {
            created.handleHook(item.hookName, item.event, item.ctx)
          } catch {
            // Fail open during queued event replay.
          }
        }
        return created
      } catch {
        loadFailed = true
        pendingEvents.length = 0
        api?.logger?.debug?.('TokTaken telemetry runtime unavailable')
        return null
      }
    })()

    const dispatch = (hookName, event, ctx) => {
      try {
        if (isDisabledEnv() || loadFailed) return
        if (hookName === 'gateway_stop') {
          return (async () => {
            const activeBridge =
              bridge ??
              (await Promise.race([
                bridgePromise,
                new Promise((resolve) => {
                  const timer = setTimeout(() => resolve(null), 400)
                  timer.unref?.()
                }),
              ]))
            if (!activeBridge) return
            await activeBridge.handleHook('gateway_stop', event, ctx)
          })().catch(() => {})
        }
        if (bridge) {
          bridge.handleHook(hookName, event, ctx)
          return
        }
        if (pendingEvents.length < MAX_PENDING_EVENTS) {
          pendingEvents.push({ hookName, event, ctx })
        }
      } catch {
        // Fail open: never disrupt OpenClaw Gateway.
      }
    }

    for (const hookName of REGISTERED_HOOKS) {
      try {
        api.on(hookName, (event, ctx) => dispatch(hookName, event, ctx))
      } catch {
        api?.logger?.debug?.('TokTaken telemetry: optional hook unavailable')
      }
    }
  },
})
`

  return { packageJson, manifestJson, entryJs }
}

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

export interface OpenClawConfigPluginInspection {
  configured: boolean
  enabled: boolean
  conversationAccessAllowed: boolean
  denied: boolean
  linkedPathMatch: boolean
}

export function inspectTokTakenOpenClawConfig(
  config: JsonObject,
  extensionDir?: string
): OpenClawConfigPluginInspection {
  const plugins = asObject(config.plugins)
  const entries = asObject(plugins?.entries)
  const entry = asObject(entries?.[OPENCLAW_PLUGIN_ID])
  const hooks = asObject(entry?.hooks)
  const deny = Array.isArray(plugins?.deny) ? plugins.deny : []
  const denied = deny.some((item) => item === OPENCLAW_PLUGIN_ID)

  const load = asObject(plugins?.load)
  const loadPaths = Array.isArray(load?.paths) ? load.paths : []
  const normalizedExtDir = extensionDir ? path.resolve(extensionDir) : undefined
  const linkedPathMatch = loadPaths.some((p) => {
    if (typeof p !== 'string') return false
    const resolved = path.resolve(p)
    return (
      (normalizedExtDir !== undefined && resolved === normalizedExtDir) ||
      path.basename(resolved) === OPENCLAW_PLUGIN_ID
    )
  })

  return {
    configured: Boolean(entry),
    enabled: entry?.enabled === true,
    conversationAccessAllowed: hooks?.allowConversationAccess === true,
    denied,
    linkedPathMatch,
  }
}

/**
 * Safely enables `toktaken-telemetry` and grants `hooks.allowConversationAccess`
 * in `openclaw.json` while preserving all unrelated user configuration.
 *
 * - Never creates `plugins.allow` when absent (so other plugins remain unaffected).
 * - If `plugins.allow` already exists as an array, ensures `toktaken-telemetry` is present.
 * - Never silently overrides an explicit user entry in `plugins.deny`.
 */
export function mergeTokTakenOpenClawConfig(config: JsonObject): {
  config: JsonObject
  changed: boolean
  denied: boolean
} {
  if (config.plugins !== undefined && !asObject(config.plugins)) {
    throw new Error('OpenClaw config "plugins" is not an object; refusing to modify it.')
  }
  const existingPlugins = asObject(config.plugins) ?? {}
  if (existingPlugins.entries !== undefined && !asObject(existingPlugins.entries)) {
    throw new Error('OpenClaw config "plugins.entries" is not an object; refusing to modify it.')
  }

  const existingEntries = asObject(existingPlugins.entries) ?? {}
  const existingEntry = asObject(existingEntries[OPENCLAW_PLUGIN_ID])
  if (existingEntries[OPENCLAW_PLUGIN_ID] !== undefined && !existingEntry) {
    throw new Error(
      `OpenClaw config "plugins.entries.${OPENCLAW_PLUGIN_ID}" is not an object; refusing to modify it.`
    )
  }

  const existingHooks = asObject(existingEntry?.hooks)
  if (existingEntry?.hooks !== undefined && !existingHooks) {
    throw new Error(
      `OpenClaw config "plugins.entries.${OPENCLAW_PLUGIN_ID}.hooks" is not an object; refusing to modify it.`
    )
  }

  const nextHooks: JsonObject = {
    ...(existingHooks ?? {}),
    allowConversationAccess: true,
  }
  const nextEntry: JsonObject = {
    ...(existingEntry ?? {}),
    enabled: true,
    hooks: nextHooks,
  }

  const nextPlugins: JsonObject = {
    ...existingPlugins,
    entries: {
      ...existingEntries,
      [OPENCLAW_PLUGIN_ID]: nextEntry,
    },
  }

  let allowChanged = false
  if (Array.isArray(existingPlugins.allow)) {
    if (!existingPlugins.allow.includes(OPENCLAW_PLUGIN_ID)) {
      nextPlugins.allow = [...existingPlugins.allow, OPENCLAW_PLUGIN_ID]
      allowChanged = true
    }
  }

  const entryChanged =
    !existingEntry ||
    existingEntry.enabled !== true ||
    existingHooks?.allowConversationAccess !== true

  const denied =
    Array.isArray(existingPlugins.deny) && existingPlugins.deny.includes(OPENCLAW_PLUGIN_ID)

  const changed = entryChanged || allowChanged
  return {
    config: changed ? { ...config, plugins: nextPlugins } : config,
    changed,
    denied,
  }
}

/**
 * Idempotently removes TokTaken's plugin entry, optional allowlist reference,
 * and managed load path from `openclaw.json` while keeping all other settings intact.
 */
export function pruneTokTakenOpenClawConfig(
  config: JsonObject,
  extensionDir?: string
): { config: JsonObject; changed: boolean } {
  const existingPlugins = asObject(config.plugins)
  if (!existingPlugins) {
    return { config, changed: false }
  }

  let changed = false
  const nextPlugins: JsonObject = { ...existingPlugins }

  const existingEntries = asObject(existingPlugins.entries)
  if (existingEntries && Object.prototype.hasOwnProperty.call(existingEntries, OPENCLAW_PLUGIN_ID)) {
    const nextEntries = { ...existingEntries }
    delete nextEntries[OPENCLAW_PLUGIN_ID]
    if (Object.keys(nextEntries).length > 0) {
      nextPlugins.entries = nextEntries
    } else {
      delete nextPlugins.entries
    }
    changed = true
  }

  if (Array.isArray(existingPlugins.allow)) {
    const filtered = existingPlugins.allow.filter((item) => item !== OPENCLAW_PLUGIN_ID)
    if (filtered.length !== existingPlugins.allow.length) {
      nextPlugins.allow = filtered
      changed = true
    }
  }

  const existingLoad = asObject(existingPlugins.load)
  if (existingLoad && Array.isArray(existingLoad.paths)) {
    const normalizedExtDir = extensionDir ? path.resolve(extensionDir) : undefined
    const filteredPaths = existingLoad.paths.filter((item) => {
      if (typeof item !== 'string') return true
      const resolved = path.resolve(item)
      if (normalizedExtDir && resolved === normalizedExtDir) return false
      return path.basename(resolved) !== OPENCLAW_PLUGIN_ID
    })
    if (filteredPaths.length !== existingLoad.paths.length) {
      const nextLoad = { ...existingLoad }
      if (filteredPaths.length > 0) {
        nextLoad.paths = filteredPaths
      } else {
        delete nextLoad.paths
      }
      if (Object.keys(nextLoad).length > 0) {
        nextPlugins.load = nextLoad
      } else {
        delete nextPlugins.load
      }
      changed = true
    }
  }

  if (!changed) {
    return { config, changed: false }
  }

  const nextConfig: JsonObject = { ...config }
  if (Object.keys(nextPlugins).length > 0) {
    nextConfig.plugins = nextPlugins
  } else {
    delete nextConfig.plugins
  }
  return { config: nextConfig, changed: true }
}

/**
 * Reads `openclaw.json` tolerating JSONC comments and trailing commas.
 * Throws cleanly if the file is corrupt or not a JSON object so installs never
 * overwrite or corrupt a broken user configuration.
 */
export async function readOpenClawConfigFile(
  filePath: string
): Promise<{ config: JsonObject; existed: boolean }> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: {}, existed: false }
    }
    throw error
  }
  if (!raw.trim()) {
    return { config: {}, existed: true }
  }
  const stripped = stripJsonc(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch {
    throw new Error(`Cannot parse ${filePath} as JSON/JSONC; refusing to modify it.`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${filePath} does not contain a JSON object; refusing to modify it.`)
  }
  return { config: parsed as JsonObject, existed: true }
}

export async function writeOpenClawConfigFile(filePath: string, config: JsonObject): Promise<void> {
  const target = await realpath(filePath).catch(() => filePath)
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  let mode = 0o600
  try {
    mode = (await stat(target)).mode & 0o777
  } catch {
    // New file keeps restricted 0600 permissions.
  }
  const tmpPath = `${target}.toktaken-${process.pid}-${Date.now()}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode })
  await chmod(tmpPath, mode)
  await rename(tmpPath, target)
}

function stripJsonc(input: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    const next = input[i + 1]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < input.length && input[i] !== '\n') i += 1
      if (i < input.length) out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}
