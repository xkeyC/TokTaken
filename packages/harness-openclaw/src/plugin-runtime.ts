import type { RelaySpawnSpec, ReporterLogger, ReporterPaths } from '@toktaken/harness-core'
import { OpenClawTelemetryCollector } from './collector.js'
import { OpenClawPluginDelivery } from './plugin-delivery.js'
import { isRecord, isSiblingTokTakenHarnessInstalled, readFiniteNumber, readString } from './privacy.js'
import type { OpenClawDelegatedHarnessMode, OpenClawPluginRuntimeConfig } from './types.js'

/**
 * Full set of OpenClaw typed lifecycle hooks consumed by the TokTaken plugin.
 * Each hook is registered individually inside a fail-open guard so older or
 * newer OpenClaw hosts missing an optional hook remain fully functional.
 */
export const OPENCLAW_REGISTERED_HOOKS = [
  'model_call_started',
  'model_call_ended',
  'before_tool_call',
  'after_tool_call',
  'subagent_spawned',
  'subagent_progress',
  'subagent_ended',
  'llm_output',
  'agent_end',
  'session_start',
  'session_end',
  'run_stopped',
  'gateway_stop',
] as const

export type OpenClawRegisteredHookName = (typeof OPENCLAW_REGISTERED_HOOKS)[number]

export interface OpenClawPluginApiLike {
  pluginConfig?: Record<string, unknown>
  logger?: {
    debug?: (message: string) => void
    info?: (message: string) => void
    warn?: (message: string) => void
    error?: (message: string) => void
  }
  on: (
    hookName: string,
    handler: (event: unknown, ctx?: unknown) => unknown,
    opts?: { priority?: number }
  ) => void
}

export interface OpenClawHookBridgeOptions {
  pluginConfig?: unknown
  nodePath?: string
  cliEntryPath?: string
  homeDir?: string
  paths?: ReporterPaths
  env?: NodeJS.ProcessEnv
  harnessVersion?: string
  logger?: ReporterLogger
  delivery?: Pick<OpenClawPluginDelivery, 'enqueueEmission' | 'flush' | 'dispose'>
  now?: () => number
}

export interface OpenClawHookBridge {
  readonly collector: OpenClawTelemetryCollector
  readonly delivery: Pick<OpenClawPluginDelivery, 'enqueueEmission' | 'flush' | 'dispose'>
  handleHook(hookName: string, event: unknown, ctx?: unknown): Promise<void> | void
  dispose(timeoutMs?: number): Promise<void>
}

export function parseOpenClawPluginConfig(raw: unknown): OpenClawPluginRuntimeConfig {
  if (!isRecord(raw)) return {}
  const modeRaw = readString(raw.delegatedHarnessMode)
  const delegatedHarnessMode: OpenClawDelegatedHarnessMode | undefined =
    modeRaw === 'auto' || modeRaw === 'skip' || modeRaw === 'include' ? modeRaw : undefined

  const coalesceRaw = readFiniteNumber(raw.coalesceMs)
  const coalesceMs =
    coalesceRaw !== undefined && coalesceRaw >= 50 && coalesceRaw <= 10_000
      ? Math.round(coalesceRaw)
      : undefined

  const graceRaw = readFiniteNumber(raw.llmOutputGraceMs)
  const llmOutputGraceMs =
    graceRaw !== undefined && graceRaw >= 50 && graceRaw <= 10_000
      ? Math.round(graceRaw)
      : undefined

  return {
    ...(delegatedHarnessMode ? { delegatedHarnessMode } : {}),
    ...(coalesceMs !== undefined ? { coalesceMs } : {}),
    ...(llmOutputGraceMs !== undefined ? { llmOutputGraceMs } : {}),
  }
}

/**
 * Creates a fail-open OpenClaw hook bridge connecting `OpenClawTelemetryCollector`
 * to TokTaken's `DiskSpoolStore` + singleton local `RelayClient`.
 */
export function createOpenClawHookBridge(options: OpenClawHookBridgeOptions = {}): OpenClawHookBridge {
  const cfg = parseOpenClawPluginConfig(options.pluginConfig)
  const spawnSpec: RelaySpawnSpec | undefined =
    options.nodePath && options.cliEntryPath
      ? {
          nodePath: options.nodePath,
          cliEntryPath: options.cliEntryPath,
          ...(options.env ? { env: options.env } : {}),
        }
      : undefined

  const delivery =
    options.delivery ??
    new OpenClawPluginDelivery({
      ...(options.paths ? { paths: options.paths } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(cfg.coalesceMs !== undefined ? { coalesceMs: cfg.coalesceMs } : {}),
      ...(spawnSpec ? { spawnSpec } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    })

  const collector = new OpenClawTelemetryCollector({
    ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
    ...(cfg.delegatedHarnessMode ? { delegatedHarnessMode: cfg.delegatedHarnessMode } : {}),
    ...(cfg.llmOutputGraceMs !== undefined ? { llmOutputGraceMs: cfg.llmOutputGraceMs } : {}),
    isSiblingHarnessInstalled: (sibling) =>
      isSiblingTokTakenHarnessInstalled(sibling, options.homeDir),
    onEmission: (emission) => {
      void delivery.enqueueEmission(emission)
    },
    ...(options.now ? { now: options.now } : {}),
  })

  const handleHook = (hookName: string, event: unknown, ctx?: unknown): Promise<void> | void => {
    try {
      switch (hookName) {
        case 'model_call_started':
          collector.onModelCallStarted(event, ctx)
          return
        case 'model_call_ended':
          collector.onModelCallEnded(event, ctx)
          return
        case 'before_tool_call':
          collector.onBeforeToolCall(event, ctx)
          return
        case 'after_tool_call':
          collector.onAfterToolCall(event, ctx)
          return
        case 'subagent_spawned':
          collector.onSubagentSpawned(event, ctx)
          return
        case 'subagent_progress':
          collector.onSubagentProgress(event, ctx)
          return
        case 'subagent_ended':
          collector.onSubagentEnded(event, ctx)
          return
        case 'llm_output':
          collector.onLlmOutput(event, ctx)
          return
        case 'agent_end':
          collector.onAgentEnd(event, ctx)
          return
        case 'session_start':
          collector.onSessionStart(event)
          return
        case 'session_end':
          collector.onSessionEnd(event, ctx)
          return
        case 'run_stopped':
          collector.onRunStopped(event)
          return
        case 'gateway_stop':
          collector.onGatewayStop()
          collector.dispose()
          return delivery.dispose()
        default:
          return
      }
    } catch {
      // Fail open: never disrupt OpenClaw Gateway execution.
      return
    }
  }

  return {
    collector,
    delivery,
    handleHook,
    async dispose(timeoutMs?: number): Promise<void> {
      collector.onGatewayStop()
      collector.dispose()
      await delivery.dispose(timeoutMs)
    },
  }
}

/**
 * Synchronously registers all TokTaken typed hooks on an OpenClaw plugin API
 * instance, tolerating older/newer OpenClaw versions where optional hooks may
 * not exist.
 */
export function registerOpenClawHooks(
  api: OpenClawPluginApiLike,
  options: Omit<OpenClawHookBridgeOptions, 'pluginConfig'> = {}
): OpenClawHookBridge {
  const bridge = createOpenClawHookBridge({
    ...options,
    pluginConfig: api.pluginConfig,
  })

  for (const hookName of OPENCLAW_REGISTERED_HOOKS) {
    try {
      api.on(hookName, (event, ctx) => bridge.handleHook(hookName, event, ctx))
    } catch {
      api.logger?.debug?.(`TokTaken telemetry: optional hook "${hookName}" unavailable`)
    }
  }

  return bridge
}
