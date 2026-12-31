export const PI_HARNESS_ID = 'pi'
export const PI_HOOK_EVENTS = ['agent_end', 'session_shutdown'] as const
export type PiHookEvent = (typeof PI_HOOK_EVENTS)[number]

/** Filename of the TokTaken-managed Pi auto-discovered extension inside `<agentDir>/extensions/`. */
export const PI_EXTENSION_FILENAME = 'toktaken-telemetry.js'
export const PI_EXTENSION_MARKER = 'TOKTAKEN_PI_EXTENSION_V1'

/** Stdin payload forwarded by our Pi extension to `toktaken hook pi <event>`. */
export interface PiHookStdin {
  event?: string
  sessionId?: string
  sessionFile?: string
  cwd?: string
  model?: string
  provider?: string
  thinkingLevel?: string
}

export interface PiUsage {
  input?: number | null
  output?: number | null
  cacheRead?: number | null
  cacheWrite?: number | null
  cacheWrite1h?: number | null
  reasoning?: number | null
  totalTokens?: number | null
}

export interface PiMessagePayload {
  role?: string
  content?: Array<{ type?: string; id?: string; name?: string }> | string
  toolCallId?: string
  toolName?: string
  api?: string
  provider?: string
  model?: string
  usage?: PiUsage | null
  stopReason?: string
  rawStopReason?: string
  errorMessage?: string
  timestamp?: number
  responseId?: string
  durationMs?: number
  thinkingLevel?: string
}

export interface PiSessionEntry {
  type?: string
  version?: number
  id?: string
  parentId?: string | null
  parentSession?: string
  timestamp?: string
  cwd?: string
  provider?: string
  modelId?: string
  thinkingLevel?: string
  message?: PiMessagePayload
  usage?: PiUsage | null
  model?: string
}
