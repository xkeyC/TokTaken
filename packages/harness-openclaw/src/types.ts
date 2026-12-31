export const OPENCLAW_HARNESS_ID = 'openclaw'
export const OPENCLAW_PLUGIN_ID = 'toktaken-telemetry'
export const OPENCLAW_PLUGIN_NAME = 'TokTaken Telemetry'
export const OPENCLAW_PLUGIN_MARKER = 'toktaken-openclaw-plugin'
export const OPENCLAW_VERIFIED_HOST_VERSION = '2026.12.23'
export const OPENCLAW_COMPAT_API_RANGE = '>=2026.11.0'

export const OPENCLAW_HOOK_EVENTS = [
  'agent_end',
  'llm_output',
  'session_end',
] as const

export type OpenClawHookEvent = (typeof OPENCLAW_HOOK_EVENTS)[number]

/**
 * Policy when OpenClaw delegates execution to an external harness (such as
 * `codex`, `claude-cli`, or `pi`) that may already be tracked by a dedicated
 * TokTaken adapter on the same machine.
 *
 * - `auto` (default): skip turns delegated to an external harness if the
 *   corresponding TokTaken adapter is installed on disk; otherwise record them.
 * - `skip`: always skip turns delegated to external harnesses.
 * - `include`: always record turns regardless of delegated harness.
 */
export type OpenClawDelegatedHarnessMode = 'auto' | 'skip' | 'include'

export interface OpenClawPluginRuntimeConfig {
  delegatedHarnessMode?: OpenClawDelegatedHarnessMode
  coalesceMs?: number
  llmOutputGraceMs?: number
}

/**
 * Strictly whitelisted OpenClaw hook context fields.
 * Intentionally excludes user/channel PII (`senderId`, `senderExternalId`,
 * `chatId`, `accountId`, `channelContext`, `inputProvenance`).
 */
export interface OpenClawWhitelistedAgentContext {
  runId?: string
  agentId?: string
  sessionKey?: string
  sessionId?: string
  workspaceDir?: string
  modelProviderId?: string
  modelId?: string
  agentHarnessId?: string
  completedTurn?: {
    sessionId?: string
    entryId?: string
  }
}

export interface OpenClawModelCallStartedEvent {
  runId?: string
  callId?: string
  sessionKey?: string
  sessionId?: string
  provider?: string
  model?: string
}

export interface OpenClawModelCallEndedEvent extends OpenClawModelCallStartedEvent {
  durationMs?: number
  outcome?: 'completed' | 'error'
  errorCategory?: string
  failureKind?: string
  timeToFirstByteMs?: number
  upstreamRequestIdHash?: string
}

export interface OpenClawToolCallEvent {
  toolName?: string
  runId?: string
  toolCallId?: string
  durationMs?: number
  hasError?: boolean
}

export interface OpenClawToolContext {
  agentId?: string
  sessionKey?: string
  sessionId?: string
  runId?: string
  toolName?: string
  toolCallId?: string
}

export interface OpenClawSubagentSpawnedEvent {
  runId?: string
  childSessionKey?: string
  agentId?: string
  mode?: string
  resolvedModel?: string
  resolvedProvider?: string
}

export interface OpenClawSubagentProgressEvent {
  phase?: 'started' | 'ended'
  runId?: string
  childSessionKey?: string
  outcome?: string
}

export interface OpenClawSubagentEndedEvent {
  targetSessionKey?: string
  targetKind?: string
  runId?: string
  endedAt?: number
  outcome?: string
}

export interface OpenClawSubagentContext {
  runId?: string
  childSessionKey?: string
  requesterSessionKey?: string
}

export interface OpenClawLlmOutputEvent {
  runId?: string
  sessionId?: string
  provider?: string
  model?: string
  resolvedRef?: string
  harnessId?: string
  lastAssistant?: unknown
  usage?: unknown
  reasoningEffort?: string
}

export interface OpenClawAgentEndEvent {
  runId?: string
  messages?: unknown[]
  success?: boolean
  durationMs?: number
  modelIterations?: number
  /** Boolean presence only; raw error text is never read or stored. */
  hasError?: boolean
}

export interface OpenClawSessionEvent {
  sessionId?: string
  sessionKey?: string
  reason?: string
}

export interface OpenClawRunStoppedEvent {
  source?: string
  sessions?: Array<{
    agentId?: string
    sessionKey?: string
  }>
  runIds?: string[]
}

export interface OpenClawSessionWindowRow {
  sessionId: string
  sessionKey?: string
  agentId: string
  agentHarnessId?: string
  parentSessionKey?: string
  spawnedBy?: string
  modelProvider?: string
  model?: string
  status?: string
  workspaceDir?: string
  startedAt?: number
  endedAt?: number
  createdAt?: number
  updatedAt?: number
}

export interface OpenClawTranscriptRow {
  seq: number
  createdAt?: number
  entry: Record<string, unknown>
}

export interface OpenClawStoredSession {
  source: 'sqlite' | 'jsonl'
  sourcePath: string
  agentId: string
  session: OpenClawSessionWindowRow
  rows: OpenClawTranscriptRow[]
  /** True when a SQLite session window exists without transcript_events rows. */
  summaryOnly?: boolean
  /** Lowest sequence number of an undecodable (e.g. Zstd unavailable/corrupt) event row. */
  incompleteGapSeq?: number
  /** Sorted sequence numbers of all undecodable event rows in this session. */
  incompleteGapSeqs?: number[]
}
