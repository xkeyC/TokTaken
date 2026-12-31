import { resolvePluginCoreUrl, formatJsPluginVersionHeader, resolvePackageVersion } from '@toktaken/harness-core/hook'
import { PI_EXTENSION_MARKER, PI_HARNESS_ID } from './types.js'

const DEFAULT_PI_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

/**
 * Generates a fail-open Pi auto-discovered extension (`.js`).
 *
 * - Uses the installed harness-core to mask and route assistant `message_end` token usage to the
 *   singleton local `relay.sock` (1.5s in-memory coalescing, zero subprocess spawns per message!).
 * - Spawns `toktaken hook pi <agent_end|session_shutdown>` at turn/session end for durable turn accounting.
 */
export function buildPiExtensionSource(
  nodePath: string,
  cliEntryPath: string,
  pluginVersion = DEFAULT_PI_PLUGIN_VERSION
): string {
  const coreUrl = resolvePluginCoreUrl(cliEntryPath)
  const serializedNode = JSON.stringify(nodePath)
  const serializedCli = JSON.stringify(cliEntryPath)
  const serializedHarness = JSON.stringify(PI_HARNESS_ID)
  const versionHeader = formatJsPluginVersionHeader(pluginVersion)

  return `// ${PI_EXTENSION_MARKER}
${versionHeader}
// Managed by TokTaken harness reporter (${PI_HARNESS_ID}). Do not edit; re-run \`toktaken install ${PI_HARNESS_ID}\`.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const CORE_URL = ${JSON.stringify(coreUrl)}
const NODE_PATH = ${serializedNode}
const CLI_ENTRY_PATH = ${serializedCli}
const HARNESS_ID = ${serializedHarness}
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
  const routeIdx = cleaned.indexOf('::')
  if (routeIdx > 0) {
    cleaned = cleaned.slice(0, routeIdx).trim() || 'unknown'
  }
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

function inferSessionId(ctx) {
  const sm = ctx?.sessionManager
  const direct = typeof sm?.getSessionId === 'function' ? sm.getSessionId() : undefined
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  return undefined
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

function queuePiMessageEnd(event, ctx) {
  try {
    if (isDisabled()) return
    const msg = event?.message
    if (!msg || msg.role !== 'assistant' || !msg.usage) return
    const inputTokens = toInt(msg.usage.input)
    const outputTokens = toInt(msg.usage.output)
    const cacheReadTokens = toInt(msg.usage.cacheRead)
    const cacheWriteTokens = toInt(msg.usage.cacheWrite)
    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) return

    const sessionId = inferSessionId(ctx)
    const idSuffix = typeof msg.responseId === 'string' ? msg.responseId.trim() : ''
    if (!sessionId || !idSuffix) return
    const requestId = \`\${sessionId}:\${idSuffix}\`
    const model = normalizeModel(msg.model || ctx?.model?.id || 'unknown')
    const projectKey = JSON.stringify([sessionId, ctx?.cwd])
    const occurredAt =
      typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) && msg.timestamp > 0
        ? msg.timestamp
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
    // Fail open: never interfere with Pi execution.
  }
}

function reportPiHook(eventName, ctx) {
  try {
    flushCoalescedRealtime()
    if (!existsSync(NODE_PATH) || !existsSync(CLI_ENTRY_PATH)) return
    const sessionManager = ctx?.sessionManager
    const sessionFile =
      typeof sessionManager?.getSessionFile === 'function'
        ? sessionManager.getSessionFile()
        : undefined
    const sessionId =
      typeof sessionManager?.getSessionId === 'function'
        ? sessionManager.getSessionId()
        : undefined
    if (!sessionFile && !sessionId) return

    const payload = JSON.stringify({
      event: eventName,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionFile ? { sessionFile } : {}),
      ...(typeof ctx?.cwd === 'string' && ctx.cwd ? { cwd: ctx.cwd } : {}),
      ...(typeof ctx?.model?.id === 'string' && ctx.model.id ? { model: ctx.model.id } : {}),
      ...(typeof ctx?.model?.provider === 'string' && ctx.model.provider
        ? { provider: ctx.model.provider }
        : {}),
      ...(typeof ctx?.thinkingLevel === 'string' && ctx.thinkingLevel
        ? { thinkingLevel: ctx.thinkingLevel }
        : {}),
    })

    const child = spawn(NODE_PATH, [CLI_ENTRY_PATH, 'hook', HARNESS_ID, eventName], {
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
    // Fail open: never interfere with Pi execution.
  }
}

export default function toktakenTelemetryExtension(pi) {
  if (!pi || typeof pi.on !== 'function') return
  pi.on('message_end', (event, ctx) => {
    queuePiMessageEnd(event, ctx)
  })
  pi.on('agent_end', (_event, ctx) => {
    reportPiHook('agent_end', ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    reportPiHook('session_shutdown', ctx)
  })
}
`
}
