import type { WireId } from './identity.js'

export const NANO_USD_PER_USD = 1_000_000_000

/**
 * Converts integer Nano-USD (`1 USD = 1_000_000_000` nano-USD) to 4-decimal USD.
 */
export function nanoUsdToUsd(nanoUsd: number): number {
  return !Number.isFinite(nanoUsd) || nanoUsd <= 0
    ? 0
    : Math.round((nanoUsd / NANO_USD_PER_USD) * 10_000) / 10_000
}

export interface CacheWriteTier {
  /** Positive integer TTL in seconds (e.g. 300 for 5m, 3600 for 1h) */
  ttlSeconds: number
  tokens: number
}

export type TelemetryRequestType = 'main' | 'subagent' | 'compact' | 'other'

export type TelemetryRequestStatus = 'ok' | 'error' | 'rate_limited' | 'timeout' | 'cancelled'

export type TelemetryStopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'stop_sequence'
  | 'error'
  | 'other'

export const TURN_DURATION_SOURCES = ['native', 'derived', 'estimated', 'unknown'] as const
export type TurnDurationSource = (typeof TURN_DURATION_SOURCES)[number]
export const LOW_CONFIDENCE_TURN_CAP_MS = 30 * 60 * 1000
/** Physical sanity bound for individual observations, independent of analytics capping. */
export const MAX_TELEMETRY_TIMING_MS = 366 * 86_400_000

export function isTelemetryTiming(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TELEMETRY_TIMING_MS
  )
}

export type TelemetryTurnStatus = 'completed' | 'error' | 'cancelled' | 'max_steps'

/**
 * Canonical request-level token usage input.
 * - `inputTokens` MUST represent uncached normal input tokens ONLY (excludes cache read & cache write).
 * - `reasoningTokens` is a subset of `outputTokens` (`0 <= reasoningTokens <= outputTokens`) and is NOT added again to `totalTokens`.
 * - If `cacheWriteTokens` is omitted while `cacheWriteTiers` is provided, the server derives `cacheWriteTokens` as the sum of tier tokens.
 */
export interface RequestTokenUsageInput {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWriteTiers?: CacheWriteTier[]
  reasoningTokens?: number
}

/**
 * Normalized, storage-ready token usage metrics.
 * - `inputTokens`: mutually exclusive uncached normal input tokens ONLY (excludes `cacheReadTokens` and `cacheWriteTokens`).
 *   Total input = `inputTokens + cacheReadTokens + cacheWriteTokens`.
 * - `outputTokens`: total output tokens, including `reasoningTokens` as a subset (`0 <= reasoningTokens <= outputTokens`).
 * - `totalTokens`: `inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens` (does NOT double-count `reasoningTokens`).
 */
export interface NormalizedTokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Canonical TTL seconds (as stringified integer keys, e.g. "300", "3600") -> token count */
  cacheWriteByTtl: Record<string, number>
  /** Subset of `outputTokens` */
  reasoningTokens: number
  /** `inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens` */
  totalTokens: number
}

export interface TelemetryRequestInput {
  requestId?: string
  sequence?: number
  model: string
  provider?: string
  type: TelemetryRequestType
  subagentRole?: string
  /** Provider-agnostic thinking/reasoning effort level (e.g. "low", "medium", "high", "xhigh", "max", "none") */
  reasoningEffort?: string
  status?: TelemetryRequestStatus
  errorCode?: string
  httpStatus?: number
  stopReason?: TelemetryStopReason
  streaming?: boolean
  startedAt?: string
  ttftMs?: number | null
  durationMs: number
  usage: RequestTokenUsageInput
  tags?: Record<string, string>
}

export interface TelemetryTurnIngestInput {
  sessionId: string
  turnId: string
  parentTurnId?: string
  harness: string
  harnessVersion?: string
  /** @deprecated V2 ingest rejects this legacy field. */
  projectKey?: string
  /** V2: wire ID of the project. Replaces projectKey, which V2 clients never send. */
  projectId?: string | null
  /** V2 protocol discriminator. sessionId, turnId, parentTurnId and requestId then carry wire IDs. */
  identityVersion?: 2
  status?: TelemetryTurnStatus
  startedAt?: string
  endedAt: string
  /** Autonomous work within this turn, excluding human waits. Zero means unknown. */
  durationMs: number
  /** Absent/null is legacy and subject to the low-confidence cap. */
  durationSource?: TurnDurationSource | null
  requests: TelemetryRequestInput[]
  tags?: Record<string, string>
}

/**
 * Flat, append-only, server-attributed request telemetry record.
 * Designed to map cleanly to PostgreSQL/TimescaleDB (JSONB) and Apache Doris (MAP<INT, BIGINT>).
 */
export interface TelemetryRequestRecord {
  occurredAt: string
  ingestedAt: string
  deviceId: string
  ownerUserId: number
  sessionId: string
  turnId: string
  requestId: string
  sequence: number
  harness: string
  harnessVersion: string | null
  projectId: WireId | null
  provider: string | null
  model: string
  type: TelemetryRequestType
  subagentRole: string | null
  /** Provider-agnostic thinking/reasoning effort level (e.g. "low", "medium", "high", "xhigh", "max", "none") */
  reasoningEffort: string | null
  status: TelemetryRequestStatus
  errorCode: string | null
  httpStatus: number | null
  stopReason: TelemetryStopReason | null
  streaming: boolean | null
  startedAt: string | null
  ttftMs: number | null
  durationMs: number
  usage: NormalizedTokenUsage
  costNanoUsd: number
  cacheSavingsNanoUsd: number
  tags: Record<string, string> | null
}

/**
 * Flat, append-only, server-attributed turn telemetry record.
 * Aggregates the 1..N requests reported within a logical agent turn.
 */
export interface TelemetryTurnRecord {
  occurredAt: string
  ingestedAt: string
  deviceId: string
  ownerUserId: number
  sessionId: string
  turnId: string
  parentTurnId: string | null
  harness: string
  harnessVersion: string | null
  projectId: WireId | null
  status: TelemetryTurnStatus
  startedAt: string | null
  endedAt: string
  /** Autonomous work within this turn, excluding human waits. Zero means unknown. */
  durationMs: number
  /** Absent/null is legacy and subject to the low-confidence cap. */
  durationSource?: TurnDurationSource | null
  requestCount: number
  errorRequestCount: number
  usage: NormalizedTokenUsage
  costNanoUsd: number
  cacheSavingsNanoUsd: number
  tags: Record<string, string> | null
}

export interface TelemetryTurnIngestRecord {
  turn: TelemetryTurnRecord
  requests: TelemetryRequestRecord[]
}

export interface TelemetryTurnIngestResponse {
  turnId: string
  sessionId: string
  deviceId: string
  acceptedRequests: number
  duplicate: boolean
  driver: string
}

export interface TelemetryTurnBatchIngestInput {
  turns: TelemetryTurnIngestInput[]
}

export interface TelemetryTurnBatchIngestResponse {
  totalTurns: number
  acceptedTurns: number
  duplicateTurns: number
  acceptedRequests: number
  driver: string
  results: TelemetryTurnIngestResponse[]
}
