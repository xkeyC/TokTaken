import { chmod, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolvePluginCoreUrl, formatJsPluginVersionHeader, resolvePackageVersion } from '@toktaken/harness-core/hook'
import {
  OPENCODE_HARNESS_ID,
  OPENCODE_PLUGIN_FILENAME,
  OPENCODE_PLUGIN_ID,
  OPENCODE_PLUGIN_MARKER,
} from './types.js'

const DEFAULT_OPENCODE_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

export type JsonObject = Record<string, unknown>

/**
 * Generates a fail-open OpenCode v2 plugin exporting `{ id, setup(ctx) }`.
 *
 * - Uses the installed harness-core to mask and route step and assistant updates to
 *   the singleton local `relay.sock` (1.5s in-memory coalescing, `outputTokens = output + reasoning`,
 *   zero SQLite reads and zero subprocess spawns per message!).
 * - Subscribes to `session.idle` and `session.execution.*` terminal events and triggers
 *   `toktaken hook opencode <event>` asynchronously for durable turn accounting.
 */
export function buildOpenCodePluginSource(
  nodePath: string,
  cliEntryPath: string,
  dbPath?: string,
  pluginVersion = DEFAULT_OPENCODE_PLUGIN_VERSION
): string {
  const coreUrl = resolvePluginCoreUrl(cliEntryPath)
  const serializedNode = JSON.stringify(nodePath)
  const serializedCli = JSON.stringify(cliEntryPath)
  const serializedHarness = JSON.stringify(OPENCODE_HARNESS_ID)
  const serializedPluginId = JSON.stringify(OPENCODE_PLUGIN_ID)
  const serializedDbPath = dbPath ? JSON.stringify(dbPath) : 'undefined'
  const versionHeader = formatJsPluginVersionHeader(pluginVersion)

  return `// ${OPENCODE_PLUGIN_MARKER}
${versionHeader}
// Managed by TokTaken harness reporter (${OPENCODE_HARNESS_ID}). Do not edit; re-run \`toktaken install ${OPENCODE_HARNESS_ID}\`.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const CORE_URL = ${JSON.stringify(coreUrl)}
const NODE_PATH = ${serializedNode}
const CLI_ENTRY_PATH = ${serializedCli}
const HARNESS_ID = ${serializedHarness}
const DB_PATH = ${serializedDbPath}

const TERMINAL_EVENTS = new Set([
  'session.idle',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
])
const EFFORT_SUFFIXES = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const PROVIDER_PREFIXES = new Set([
  'google',
  'vertex',
  'anthropic',
  'openai',
  'deepseek',
  'openrouter',
  'bedrock',
  'azure',
  'xai',
  'mistral',
  'moonshot',
  'qwen',
])

const pendingByProject = new Map()
const lastTotalByRequestId = new Map()
let coalesceTimer = null

function isDisabled() {
  const raw = process.env.TOKTAKEN_DISABLED?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function resolveCoalesceMs() {
  const raw = Number(process.env.TOKTAKEN_PLUGIN_COALESCE_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 1500
}

function toInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function normalizeModel(rawModel) {
  let cleaned = typeof rawModel === 'string' ? rawModel.trim() : ''
  if (!cleaned) return 'unknown'
  const slashIdx = cleaned.indexOf('/')
  if (slashIdx > 0) {
    const prefix = cleaned.slice(0, slashIdx).trim().toLowerCase()
    const rest = cleaned.slice(slashIdx + 1).trim()
    if (rest && PROVIDER_PREFIXES.has(prefix)) {
      cleaned = rest
    }
  }
  const parenMatch = /^(.*?)\\s*\\((none|low|medium|high|xhigh|max)\\)$/i.exec(cleaned)
  if (parenMatch?.[1]) {
    cleaned = parenMatch[1].trim()
  } else {
    const dashIdx = cleaned.lastIndexOf('-')
    if (dashIdx > 0) {
      const suffix = cleaned.slice(dashIdx + 1).toLowerCase()
      const base = cleaned.slice(0, dashIdx)
      if (EFFORT_SUFFIXES.has(suffix) && base.length >= 3) {
        cleaned = base
      }
    }
  }
  return cleaned.slice(0, 128) || 'unknown'
}

async function sendBatchesToRelay(batches) {
  if (!batches.length || isDisabled()) return
  const core = await import(CORE_URL)
  const paths = core.resolveReporterPaths()
  const config = await core.loadReporterConfig({ paths })
  const pulses = await core.prepareRealtime(config, batches.map(({ cwd, ...batch }) => ({
    ...batch, projectKey: core.resolveProjectKey(undefined, cwd),
  })), core.createReporterLogger({ logFile: paths.logFile }))
  const relay = new core.RelayClient({ socketPath: paths.relaySocketPath })
  await relay.sendRealtime(pulses, { nodePath: NODE_PATH, cliEntryPath: CLI_ENTRY_PATH })
}

function flushCoalescedRealtime() {
  if (coalesceTimer) {
    clearTimeout(coalesceTimer)
    coalesceTimer = null
  }
  if (pendingByProject.size === 0) return
  const batches = []
  for (const [projectKey, map] of pendingByProject.entries()) {
    const [sessionId, cwd] = JSON.parse(projectKey)
    const requests = Array.from(map.values())
    for (let i = 0; i < requests.length; i += 100) {
      batches.push({
        harness: HARNESS_ID,
        sessionId, cwd,
        requests: requests.slice(i, i + 100),
      })
    }
  }
  pendingByProject.clear()
  void sendBatchesToRelay(batches).catch(() => {})
}

// V2 puts the model on the start event, and usage on the matching end/failure.
// assistantMessageID matches session_message.id used by durable SQLite imports.
function handleStep(event, ctx, models) {
  const data = event.data
  if (typeof data?.sessionID !== 'string' || typeof data.assistantMessageID !== 'string') return
  const key = data.sessionID + ':' + data.assistantMessageID
  if (event.type === 'session.step.started') {
    if (models.size >= 500) models.delete(models.keys().next().value)
    models.set(key, data.model)
    return
  }
  const model = data.model ?? models.get(key)
  models.delete(key)
  if (!data.tokens) return
  handleUsage({
    sessionID: data.sessionID,
    id: data.assistantMessageID,
    model,
    directory: event.location?.directory,
    time: { completed: event.created },
    tokens: data.tokens,
  }, event, ctx)
}

function handleUsage(info, event, ctx) {
  try {
    if (isDisabled()) return
    const tokens = info.tokens
    if (!tokens || typeof tokens !== 'object') return

    const inputTokens = toInt(tokens.input)
    // OpenCode records reasoning separately from output; canonical outputTokens = output + reasoning.
    const outputTokens = toInt(tokens.output) + toInt(tokens.reasoning)
    const cacheReadTokens = toInt(tokens.cache?.read ?? tokens.cacheRead)
    const cacheWriteTokens = toInt(tokens.cache?.write ?? tokens.cacheWrite)
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    if (totalTokens <= 0) return

    const sessionId =
      (typeof info.sessionID === 'string' && info.sessionID.trim()) ||
      (typeof info.sessionId === 'string' && info.sessionId.trim()) ||
      extractSessionId(event)
    const msgId =
      (typeof info.id === 'string' && info.id.trim()) ||
      (typeof info.messageID === 'string' && info.messageID.trim()) ||
      (typeof info.messageId === 'string' && info.messageId.trim()) ||
      (typeof event?.properties?.messageID === 'string' && event.properties.messageID.trim())
    if (!sessionId || !msgId) return

    const requestId = \`\${sessionId}:\${msgId}\`
    if (lastTotalByRequestId.get(requestId) === totalTokens) {
      return
    }
    if (lastTotalByRequestId.size >= 500) {
      const oldestKey = lastTotalByRequestId.keys().next().value
      if (oldestKey !== undefined) lastTotalByRequestId.delete(oldestKey)
    }
    lastTotalByRequestId.set(requestId, totalTokens)

    const rawModel =
      (typeof info.modelID === 'string' && info.modelID) ||
      (typeof info.model?.modelID === 'string' && info.model.modelID) ||
      (typeof info.model?.id === 'string' && info.model.id) ||
      (typeof info.model === 'string' && info.model) ||
      'unknown'
    const model = normalizeModel(rawModel)

    const rawDir =
      info.path?.cwd ||
      info.path?.root ||
      info.directory ||
      ctx?.directory ||
      ctx?.project?.worktree ||
      ctx?.cwd
    const projectKey = JSON.stringify([sessionId, rawDir])

    const createdMs = info.time?.completed ?? info.time?.created
    const occurredAt =
      typeof createdMs === 'number' && Number.isFinite(createdMs) && createdMs > 0
        ? createdMs
        : Date.now()

    let group = pendingByProject.get(projectKey)
    if (!group) {
      group = new Map()
      pendingByProject.set(projectKey, group)
    }
    group.set(requestId, {
      requestId,
      model,
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      occurredAt,
    })

    if (!coalesceTimer) {
      coalesceTimer = setTimeout(flushCoalescedRealtime, resolveCoalesceMs())
      coalesceTimer.unref?.()
    }
  } catch {
    // Fail open: never disrupt OpenCode.
  }
}

function dispatchHook(eventType, sessionId) {
  try {
    flushCoalescedRealtime()
    if (!sessionId || !existsSync(NODE_PATH) || !existsSync(CLI_ENTRY_PATH)) return
    const payload = JSON.stringify({
      event: eventType,
      sessionId,
      ...(DB_PATH ? { dbPath: DB_PATH } : {}),
    })
    const child = spawn(NODE_PATH, [CLI_ENTRY_PATH, 'hook', HARNESS_ID, eventType], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: process.env,
    })
    child.on('error', () => {})
    if (child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(payload)
    }
    child.unref()
  } catch {
    // Fail open: never disrupt OpenCode.
  }
}

function extractSessionId(event) {
  if (!event || typeof event !== 'object') return undefined
  if (typeof event.sessionID === 'string' && event.sessionID) return event.sessionID
  if (typeof event.sessionId === 'string' && event.sessionId) return event.sessionId
  if (event.properties && typeof event.properties.sessionID === 'string') {
    return event.properties.sessionID
  }
  if (event.data && typeof event.data.sessionID === 'string') {
    return event.data.sessionID
  }
  return undefined
}

export default {
  id: ${serializedPluginId},
  setup(ctx) {
    if (!ctx?.event || typeof ctx.event.subscribe !== 'function') {
      return () => {}
    }
    const models = new Map()
    const controller = new AbortController()
    const stream = ctx.event.subscribe({ signal: controller.signal })
    ;(async () => {
      try {
        for await (const event of stream) {
          const eventType = typeof event?.type === 'string' ? event.type : undefined
          if (!eventType) continue
          if (eventType === 'message.updated') {
            const info = event.properties?.info ?? event.info ?? event.data
            if (info?.role === 'assistant' || info?.type === 'assistant') handleUsage(info, event, ctx)
            continue
          }
          if (eventType === 'session.step.started' || eventType === 'session.step.ended' || eventType === 'session.step.failed') {
            handleStep(event, ctx, models)
            continue
          }
          if (!TERMINAL_EVENTS.has(eventType)) continue
          const sessionId = extractSessionId(event)
          if (sessionId) {
            dispatchHook(eventType, sessionId)
          }
        }
      } catch {
        // Stream aborted or closed during reload/shutdown.
      }
    })()
    return () => {
      try {
        flushCoalescedRealtime()
        controller.abort()
      } catch {
        // Ignore abort errors on dispose.
      }
    }
  },
}
`
}

function isManagedPath(value: string): boolean {
  return path.win32.basename(value) === OPENCODE_PLUGIN_FILENAME
}

export function isTokTakenOpenCodePluginEntry(entry: unknown): boolean {
  if (typeof entry === 'string') {
    return isManagedPath(entry) || entry === OPENCODE_PLUGIN_ID
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>
    const candidate = record.target ?? record.path ?? record.id
    if (typeof candidate === 'string') {
      return isManagedPath(candidate) || candidate === OPENCODE_PLUGIN_ID
    }
  }
  return false
}

export function mergeTokTakenOpenCodePlugin(
  config: JsonObject,
  _pluginPath: string
): { config: JsonObject; changed: boolean } {
  const existing = config.plugins
  if (existing !== undefined && !Array.isArray(existing)) {
    throw new Error('OpenCode config "plugins" is not an array; refusing to modify it.')
  }
  // V2 auto-discovers our file. Explicit plugins must refer to directories or packages.
  const pruned = pruneTokTakenOpenCodePlugin(config)
  return { config: pruned.config, changed: pruned.removed > 0 }
}

export function pruneTokTakenOpenCodePlugin(config: JsonObject): {
  config: JsonObject
  removed: number
} {
  if (!Array.isArray(config.plugins)) {
    return { config, removed: 0 }
  }
  const kept = config.plugins.filter((entry) => !isTokTakenOpenCodePluginEntry(entry))
  const removed = config.plugins.length - kept.length
  if (removed === 0) return { config, removed: 0 }
  const next: JsonObject = { ...config }
  if (kept.length > 0) {
    next.plugins = kept
  } else {
    delete next.plugins
  }
  return { config: next, removed }
}

export function hasTokTakenOpenCodePlugin(config: JsonObject): boolean {
  return Array.isArray(config.plugins) && config.plugins.some(isTokTakenOpenCodePluginEntry)
}

/**
 * Parses `opencode.json` (tolerating JSONC single-line comments and trailing commas,
 * which OpenCode's own config loader supports). Throws if the file is not a JSON object.
 */
export async function readOpenCodeConfigFile(
  filePath: string
): Promise<{ config: JsonObject; existed: boolean }> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: {}, existed: false }
    throw error
  }
  if (!raw.trim()) return { config: {}, existed: true }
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

export async function writeOpenCodeConfigFile(filePath: string, config: JsonObject): Promise<void> {
  const target = await realpath(filePath).catch(() => filePath)
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  let mode = 0o600
  try {
    mode = (await stat(target)).mode & 0o777
  } catch {
    // New file: keep 0600.
  }
  const tmpPath = `${target}.toktaken-${process.pid}-${Date.now()}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode })
  await chmod(tmpPath, mode)
  await rename(tmpPath, target)
}

/**
 * Strips JSONC `//` / `/* ... *\/` comments and trailing commas outside string literals.
 */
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
