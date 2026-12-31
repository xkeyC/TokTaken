import { readFile } from 'node:fs/promises'
import { isTelemetryTiming } from '@toktaken/shared'
import type {
  TelemetryRequestInput,
  TelemetryRequestStatus,
  TelemetryStopReason,
  TelemetryTurnIngestInput,
  TelemetryTurnStatus,
} from '@toktaken/shared'
import {
  elapsedMs,
  estimateGapMs,
  normalizeModelIdentifier,
  toValidIsoTimestamp,
  TurnActivity,
} from '@toktaken/harness-core/hook'
import type { AntigravityStepSqliteEnrichment, AntigravityTranscriptStep } from './types.js'

export interface ExtractTurnsOptions {
  conversationId: string
  harness: string
  harnessVersion?: string
  projectKey?: string
  /** Optional parent conversation ID when this transcript belongs to a subagent */
  parentConversationId?: string
  /** Optional subagent role/name */
  subagentRole?: string
  /** Only emit turns whose last step_index is strictly greater than this watermark */
  afterStepIndex?: number
  /** Fallback model name from hook stdin when transcript step omits `model` */
  fallbackModel?: string
  /** Optional hook-reported termination reason for the latest turn */
  latestTerminationReason?: string
  /**
   * Optional real-time completion timestamp (e.g. Stop hook `ctx.now`) used ONLY for the latest
   * segment when SQLite enrichment does not provide exact `completedAtIso`. Omit during
   * historical backfill. Never substitute the scanner clock for missing evidence.
   */
  latestEndedAtIso?: string
  deferLatest?: boolean
  /** Optional per-step high-precision metadata from Antigravity's conversation SQLite DB */
  sqliteEnrichments?: ReadonlyMap<number, AntigravityStepSqliteEnrichment>
}

export interface ExtractedTurnsResult {
  turns: TelemetryTurnIngestInput[]
  highestStepIndex: number
  highestReportedStepIndex: number | null
  pending?: boolean
}

interface RawTurnSegment {
  anchorStepIndex: number
  turnUuid?: string
  steps: AntigravityTranscriptStep[]
  plannerSteps: AntigravityTranscriptStep[]
  errorSteps: AntigravityTranscriptStep[]
}

export async function parseTranscriptFile(
  transcriptPath: string
): Promise<AntigravityTranscriptStep[]> {
  const raw = await readFile(transcriptPath, 'utf8')
  return parseTranscriptContent(raw)
}

export function parseTranscriptContent(raw: string): AntigravityTranscriptStep[] {
  const steps: AntigravityTranscriptStep[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as Partial<AntigravityTranscriptStep>
      if (typeof parsed.step_index === 'number' && typeof parsed.type === 'string') {
        steps.push(parsed as AntigravityTranscriptStep)
      }
    } catch {
      // Skip partially flushed or malformed lines gracefully.
    }
  }
  steps.sort((a, b) => a.step_index - b.step_index)
  return steps
}

/**
 * Groups Antigravity transcript steps into logical user/agent turns and maps each
 * `PLANNER_RESPONSE` step into a canonical TokTaken `TelemetryRequestInput`.
 */
export function extractTurnsFromSteps(
  steps: readonly AntigravityTranscriptStep[],
  options: ExtractTurnsOptions
): ExtractedTurnsResult {
  if (steps.length === 0) {
    return { turns: [], highestStepIndex: -1, highestReportedStepIndex: null }
  }

  const highestStepIndex = steps[steps.length - 1]?.step_index ?? -1
  const segments = segmentStepsIntoTurns(steps, options.sqliteEnrichments)
  const turns: TelemetryTurnIngestInput[] = []
  let highestReportedStepIndex: number | null = null

  const lastSegmentIndex = segments.length - 1
  let pending = false

  for (const [segmentIdx, segment] of segments.entries()) {
    if (segment.plannerSteps.length === 0) {
      if (segmentIdx === lastSegmentIndex) pending = true
      continue
    }

    const newPlannerSteps =
      options.afterStepIndex !== undefined
        ? segment.plannerSteps.filter((step) => step.step_index > options.afterStepIndex!)
        : segment.plannerSteps

    if (newPlannerSteps.length === 0) {
      continue
    }

    const isContinuation = newPlannerSteps.length < segment.plannerSteps.length
    const effectiveSegment: RawTurnSegment = isContinuation
      ? {
          ...segment,
          steps: segment.steps.filter((step) => step.step_index >= newPlannerSteps[0]!.step_index),
          plannerSteps: newPlannerSteps,
        }
      : segment

    const lastPlannerStep = newPlannerSteps[newPlannerSteps.length - 1]
    const segmentWatermarkStep = lastPlannerStep?.step_index ?? -1

    const isLatestSegment = segmentIdx === lastSegmentIndex
    const latestEndedAtIso = isLatestSegment ? options.latestEndedAtIso : undefined
    const lastStep = segment.steps.at(-1)
    const awaitingTool =
      lastPlannerStep?.tool_calls?.length &&
      lastStep?.type !== 'ERROR_MESSAGE' &&
      mapStepStatus(lastStep?.status) === 'ok'
    if (
      isLatestSegment &&
      (options.deferLatest ||
        (!latestEndedAtIso && (lastStep?.status === 'RUNNING' || awaitingTool)))
    ) {
      pending = true
      continue
    }

    const activity = new TurnActivity()
    const requests = buildRequestsForSegment(effectiveSegment, options, activity, latestEndedAtIso)
    if (requests.length === 0) {
      continue
    }

    const baseTurnId = `${options.conversationId}:t:${segment.anchorStepIndex}`
    const turnId = isContinuation
      ? `${baseTurnId}:c:${newPlannerSteps[0]!.step_index}`
      : baseTurnId
    const parentTurnId = isContinuation ? baseTurnId : undefined

    const turnTiming = computeTurnTiming(
      effectiveSegment,
      activity,
      options.sqliteEnrichments,
      latestEndedAtIso
    )
    const turnStatus = resolveTurnStatus(
      effectiveSegment,
      isLatestSegment ? options.latestTerminationReason : undefined
    )

    const tags: Record<string, string> = {}
    if (isLatestSegment && options.latestTerminationReason) {
      tags.terminationReason = options.latestTerminationReason
    }
    if (options.parentConversationId) {
      tags.parentSessionId = options.parentConversationId
    }

    const turn: TelemetryTurnIngestInput = {
      sessionId: options.conversationId,
      turnId,
      harness: options.harness,
      status: turnStatus,
      ...turnTiming,
      requests,
      ...(parentTurnId ? { parentTurnId } : {}),
      ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
      ...(options.projectKey ? { projectKey: options.projectKey } : {}),
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
    }

    turns.push(turn)
    highestReportedStepIndex = Math.max(highestReportedStepIndex ?? -1, segmentWatermarkStep)
  }

  return {
    turns,
    highestStepIndex,
    highestReportedStepIndex,
    ...(pending ? { pending } : {}),
  }
}

function segmentStepsIntoTurns(
  steps: readonly AntigravityTranscriptStep[],
  sqliteEnrichments?: ReadonlyMap<number, AntigravityStepSqliteEnrichment>
): RawTurnSegment[] {
  const segments: RawTurnSegment[] = []
  let current: RawTurnSegment | null = null

  for (const step of steps) {
    const enrichment = sqliteEnrichments?.get(step.step_index)
    const isUserTurnStart = step.type === 'USER_INPUT'

    if (!current || isUserTurnStart) {
      current = {
        anchorStepIndex: step.step_index,
        ...(enrichment?.turnUuid ? { turnUuid: enrichment.turnUuid } : {}),
        steps: [],
        plannerSteps: [],
        errorSteps: [],
      }
      segments.push(current)
    }

    if (!current.turnUuid && enrichment?.turnUuid) {
      current.turnUuid = enrichment.turnUuid
    }

    current.steps.push(step)
    if (step.type === 'PLANNER_RESPONSE' && hasTokenAccounting(step, enrichment)) {
      current.plannerSteps.push(step)
    } else if (step.type === 'ERROR_MESSAGE') {
      current.errorSteps.push(step)
    }
  }

  return segments
}

function hasTokenAccounting(
  step: AntigravityTranscriptStep,
  enrichment?: AntigravityStepSqliteEnrichment
): boolean {
  return (
    typeof step.input_tokens === 'number' ||
    typeof step.output_tokens === 'number' ||
    typeof enrichment?.inputTokens === 'number' ||
    typeof enrichment?.outputTokens === 'number'
  )
}

function buildRequestsForSegment(
  segment: RawTurnSegment,
  options: ExtractTurnsOptions,
  activity: TurnActivity,
  latestEndedAtIso?: string
): TelemetryRequestInput[] {
  // Index steps strictly within the current turn segment so we NEVER cross turn boundaries
  // into the next USER_INPUT step when estimating request duration.
  const segmentStepPosition = new Map<number, number>()
  for (const [pos, step] of segment.steps.entries()) {
    segmentStepPosition.set(step.step_index, pos)
  }

  const requestType = options.parentConversationId ? 'subagent' : 'main'
  const requests: TelemetryRequestInput[] = []

  for (const [sequence, step] of segment.plannerSteps.entries()) {
    const rawEnrichment = options.sqliteEnrichments?.get(step.step_index)
    const enrichment = isEnrichmentConsistentWithStep(step, rawEnrichment)
      ? rawEnrichment
      : undefined
    const rawModel = step.model?.trim() || options.fallbackModel?.trim() || 'unknown'
    const normalizedModel = normalizeModelIdentifier(rawModel)

    const inputTokens = step.input_tokens ?? enrichment?.inputTokens ?? 0
    const outputTokens = step.output_tokens ?? enrichment?.outputTokens ?? 0
    const cacheReadTokens = step.cache_read_tokens ?? enrichment?.cacheReadTokens ?? 0
    const cacheWriteTokens = step.cache_write_tokens ?? enrichment?.cacheWriteTokens
    const reasoningTokens = step.reasoning_tokens ?? enrichment?.reasoningTokens

    const startedAt = enrichment?.startedAtIso ?? toValidIsoTimestamp(step.created_at) ?? undefined

    const pos = segmentStepPosition.get(step.step_index)!
    const next = segment.steps[pos + 1]
    const nextRaw = next && options.sqliteEnrichments?.get(next.step_index)
    const nextMeta = next && isEnrichmentConsistentWithStep(next, nextRaw) ? nextRaw : undefined
    const nextTime = nextMeta?.startedAtIso ?? next?.created_at
    const measured = enrichment?.durationMs ?? elapsedMs(startedAt, enrichment?.completedAtIso)
    const startMs = Date.parse(startedAt ?? '')
    // SQLite planner completion can enclose the dispatched GENERIC steps. Attribute
    // that tail to the separate tool branches, never to inference.
    const question = step.tool_calls?.some((call) => call.name === 'ask_question')
    const dispatch =
      next?.type === 'GENERIC' && step.tool_calls?.length && (question || nextMeta?.startedAtIso)
        ? elapsedMs(startedAt, nextTime)
        : undefined
    let durationMs = 0
    if (!question || dispatch !== undefined) {
      durationMs = measured
        ? Math.min(measured, dispatch ?? measured)
        : estimateGapMs(startedAt, next ? nextTime : latestEndedAtIso)
    }
    const branch = String(step.step_index)
    if (durationMs) activity.work(startMs, startMs + durationMs, branch, !measured)
    else activity.markIncomplete()

    // A first token proves activity even if the planner envelope includes an unresolved
    // question. It never supplies the missing completion time of a request.
    const ttftMs = enrichment?.ttftMs
    if (isTelemetryTiming(ttftMs) && ttftMs <= (dispatch ?? Infinity)) {
      activity.work(startMs, startMs + ttftMs, branch)
    }

    const status = mapStepStatus(step.status)
    const stopReason = mapStopReason(step, status)
    const requestId = `${options.conversationId}:step:${step.step_index}`

    const reqTags: Record<string, string> = {}
    if (enrichment?.upstreamRequestId) {
      reqTags.upstreamRequestId = enrichment.upstreamRequestId
    }
    if (step.tool_calls && step.tool_calls.length > 0) {
      reqTags.toolCallCount = String(step.tool_calls.length)
    }

    const request: TelemetryRequestInput = {
      requestId,
      sequence,
      model: normalizedModel.model,
      type: requestType,
      status,
      stopReason,
      streaming: true,
      durationMs,
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      },
      ...(normalizedModel.provider ? { provider: normalizedModel.provider } : {}),
      ...(normalizedModel.reasoningEffort
        ? { reasoningEffort: normalizedModel.reasoningEffort }
        : {}),
      ...(options.subagentRole ? { subagentRole: options.subagentRole } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(enrichment?.ttftMs !== undefined ? { ttftMs: enrichment.ttftMs } : {}),
      ...(Object.keys(reqTags).length > 0 ? { tags: reqTags } : {}),
    }

    requests.push(request)
  }

  return requests
}

function computeTurnTiming(
  segment: RawTurnSegment,
  activity: TurnActivity,
  sqliteEnrichments?: ReadonlyMap<number, AntigravityStepSqliteEnrichment>,
  latestEndedAtIso?: string
) {
  let startedAt: string | undefined
  let endedAt: string | undefined
  let calls: NonNullable<AntigravityTranscriptStep['tool_calls']> = []
  let toolIndex = 0
  let lastCompleted = false
  let question: string | undefined
  for (const step of segment.steps) {
    const raw = sqliteEnrichments?.get(step.step_index)
    const meta = isEnrichmentConsistentWithStep(step, raw) ? raw : undefined
    const start = meta?.startedAtIso ?? toValidIsoTimestamp(step.created_at)
    startedAt ??= start
    const firstToken =
      start && isTelemetryTiming(meta?.ttftMs)
        ? new Date(Date.parse(start) + meta.ttftMs).toISOString()
        : undefined
    const end = meta?.completedAtIso ?? firstToken ?? start
    if (end && (!endedAt || Date.parse(end) > Date.parse(endedAt))) endedAt = end
    lastCompleted = Boolean(meta?.completedAtIso)
    if (step.type === 'PLANNER_RESPONSE') {
      if (question) activity.resume(start, question)
      question = undefined
      calls = step.tool_calls ?? []
      toolIndex = 0
    } else if (step.type === 'GENERIC') {
      const branch = String(step.step_index)
      const call = calls[toolIndex++]
      if (call?.name === 'ask_question') {
        question = branch
        activity.pause(start, branch)
      } else if (call && meta?.completedAtIso && step.status !== 'RUNNING') {
        activity.work(start, meta.completedAtIso, branch)
      } else {
        activity.markIncomplete()
      }
    }
  }
  if (!lastCompleted && latestEndedAtIso && estimateGapMs(endedAt, latestEndedAtIso)) {
    endedAt = latestEndedAtIso
  }
  return {
    ...(startedAt ? { startedAt } : {}),
    endedAt: endedAt ?? startedAt ?? new Date().toISOString(),
    ...activity.duration(startedAt, endedAt),
  }
}

function isEnrichmentConsistentWithStep(
  step: AntigravityTranscriptStep,
  enrichment?: AntigravityStepSqliteEnrichment
): enrichment is AntigravityStepSqliteEnrichment {
  if (!enrichment) return false
  if (
    typeof step.input_tokens === 'number' &&
    typeof enrichment.inputTokens === 'number' &&
    step.input_tokens !== enrichment.inputTokens
  ) {
    return false
  }
  if (
    typeof step.output_tokens === 'number' &&
    typeof enrichment.outputTokens === 'number' &&
    step.output_tokens !== enrichment.outputTokens
  ) {
    return false
  }
  return true
}

function mapStepStatus(rawStatus: string | undefined): TelemetryRequestStatus {
  const upper = rawStatus?.toUpperCase()
  if (!upper || upper === 'DONE') return 'ok'
  if (upper === 'CANCELED' || upper === 'CANCELLED') return 'cancelled'
  if (upper === 'ERROR') return 'error'
  return 'ok'
}

function mapStopReason(
  step: AntigravityTranscriptStep,
  status: TelemetryRequestStatus
): TelemetryStopReason {
  if (status === 'error') return 'error'
  if (step.tool_calls && step.tool_calls.length > 0) return 'tool_use'
  return 'end_turn'
}

function resolveTurnStatus(
  segment: RawTurnSegment,
  terminationReason?: string
): TelemetryTurnStatus {
  const reason = terminationReason?.toUpperCase()
  if (reason === 'USER_CANCELED') return 'cancelled'
  if (reason === 'ERROR') return 'error'
  if (
    reason === 'MAX_INVOCATIONS' ||
    reason === 'MAX_FORCED_INVOCATIONS' ||
    reason === 'MAX_TOKEN_BUDGET_EXCEEDED'
  ) {
    return 'max_steps'
  }

  const lastStep = segment.steps[segment.steps.length - 1]
  if (lastStep?.status?.toUpperCase() === 'CANCELED') {
    return 'cancelled'
  }
  if (segment.errorSteps.length > 0 && lastStep?.type === 'ERROR_MESSAGE') {
    return 'error'
  }
  return 'completed'
}
