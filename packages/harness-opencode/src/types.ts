export const OPENCODE_HARNESS_ID = 'opencode'
export const OPENCODE_HOOK_EVENTS = [
  'session.idle',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
] as const
export type OpenCodeHookEvent = (typeof OPENCODE_HOOK_EVENTS)[number]

/** Plugin filename written into `<configDir>/plugins/`. */
export const OPENCODE_PLUGIN_FILENAME = 'toktaken-telemetry.js'
export const OPENCODE_PLUGIN_ID = 'toktaken-telemetry'
export const OPENCODE_PLUGIN_MARKER = 'TOKTAKEN_OPENCODE_PLUGIN_V1'

/** Stdin payload forwarded by our OpenCode plugin to `toktaken hook opencode <event>`. */
export interface OpenCodeHookStdin {
  event?: string
  sessionId?: string
  dbPath?: string
}

export interface OpenCodeTokenUsage {
  input?: number | null
  output?: number | null
  reasoning?: number | null
  cache?: {
    read?: number | null
    write?: number | null
  } | null
  cacheRead?: number | null
  cacheWrite?: number | null
}

export interface OpenCodeModelRef {
  id?: string
  providerID?: string
  variant?: string
}

export interface OpenCodeSessionRecord {
  id: string
  parentId?: string
  directory?: string
  version?: string
  agent?: string
  model?: OpenCodeModelRef
  timeCreated?: number
  timeUpdated?: number
  timeIdle?: number
  idleOutcome?: string
}

export interface OpenCodeToolTiming {
  id: string
  name: string
  start: number
  end?: number
}

export interface OpenCodeMessageRecord {
  tools?: OpenCodeToolTiming[]
  id: string
  sessionId: string
  type: 'user' | 'assistant' | 'idle' | 'system' | 'synthetic' | string
  seq: number
  timeCreated?: number
  timeCompleted?: number
  timeStreamed?: number
  agent?: string
  model?: OpenCodeModelRef
  finish?: string
  rawFinish?: string
  error?: {
    type?: string
    message?: string
  }
  outcome?: string
  tokens?: OpenCodeTokenUsage
}
