import {
  elapsedMs,
  TurnActivity,
  inferProviderFromModel,
  normalizeModelIdentifier,
  resolveProjectKey,
} from '@toktaken/harness-core/hook'
import type {
  RequestTokenUsageInput,
  TelemetryRequestInput,
  TelemetryRequestStatus,
  TelemetryStopReason,
  TelemetryTurnIngestInput,
  TelemetryTurnStatus,
} from '@toktaken/shared'
import {
  OPENCODE_HARNESS_ID,
  type OpenCodeMessageRecord,
  type OpenCodeSessionRecord,
  type OpenCodeTokenUsage,
} from './types.js'

const EFFORT_VARIANTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const TERMINAL_FINISHES = new Set(['stop', 'length', 'error', 'content-filter', 'unknown'])

export interface ExtractOpenCodeTurnsOptions {
  harness?: string
  fallbackHarnessVersion?: string
  /** Messages with seq <= this value were already reported. */
  afterSeq?: number
  /** Treat the trailing turn as settled even if no `idle` marker follows. */
  finalizeLastTurn?: boolean
}

export interface ExtractOpenCodeTurnsResult {
  turns: TelemetryTurnIngestInput[]
  highestReportedSeq: number | null
  pendingTurns: number
}

interface OpenCodeTurnSegment {
  anchorSeq: number
  anchorId: string
  userCreatedMs: number | undefined
  lastSeq: number
  idleMs: number | undefined
  idleOutcome: string | undefined
  settled: boolean
  requests: OpenCodeMessageRecord[]
}

/**
 * Maps OpenCode token usage into canonical TokTaken semantics.
 *
 * CRITICAL (verified on OpenCode v2 SQLite):
 * OpenCode records `tokens.reasoning` SEPARATELY from `tokens.output` (e.g. `output: 67, reasoning: 52`).
 * TokTaken's contract requires `reasoningTokens` to be a subset of `outputTokens` (`0 <= reasoningTokens <= outputTokens`),
 * so `outputTokens = output + reasoning` and `reasoningTokens = reasoning`.
 */
export function mapOpenCodeUsage(usage: OpenCodeTokenUsage | undefined | null): RequestTokenUsageInput {
  const n = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0

  const inputTokens = n(usage?.input)
  const textOutputTokens = n(usage?.output)
  const reasoningTokens = n(usage?.reasoning)
  const outputTokens = textOutputTokens + reasoningTokens
  const cacheReadTokens = n(usage?.cache?.read ?? usage?.cacheRead)
  const cacheWriteTokens = n(usage?.cache?.write ?? usage?.cacheWrite)

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

export function extractTurnsFromOpenCodeSession(
  session: OpenCodeSessionRecord,
  messages: readonly OpenCodeMessageRecord[],
  options: ExtractOpenCodeTurnsOptions = {}
): ExtractOpenCodeTurnsResult {
  const harness = options.harness ?? OPENCODE_HARNESS_ID
  const projectKey = resolveProjectKey(undefined, session.directory)
  const harnessVersion = session.version ?? options.fallbackHarnessVersion
  const isSubagent = Boolean(session.parentId)

  const segments: OpenCodeTurnSegment[] = []
  let current: OpenCodeTurnSegment | undefined

  for (const msg of messages) {
    if (msg.type === 'user') {
      current = {
        anchorSeq: msg.seq,
        anchorId: msg.id,
        userCreatedMs: msg.timeCreated,
        lastSeq: msg.seq,
        idleMs: undefined,
        idleOutcome: undefined,
        settled: false,
        requests: [],
      }
      segments.push(current)
      continue
    }

    if (msg.type === 'assistant') {
      const hasTokens = Boolean(msg.tokens && hasPositiveOpenCodeTokens(msg.tokens))
      const isErrored = msg.finish === 'error' || Boolean(msg.error)
      if (!hasTokens && !isErrored) {
        if (current) current.lastSeq = Math.max(current.lastSeq, msg.seq)
        continue
      }
      if (!current) {
        current = {
          anchorSeq: msg.seq,
          anchorId: msg.id,
          userCreatedMs: msg.timeCreated,
          lastSeq: msg.seq,
          idleMs: undefined,
          idleOutcome: undefined,
          settled: false,
          requests: [],
        }
        segments.push(current)
      }
      current.lastSeq = Math.max(current.lastSeq, msg.seq)
      current.requests.push(msg)
      if (msg.finish && TERMINAL_FINISHES.has(msg.finish)) {
        current.settled = true
      }
      continue
    }

    if (msg.type === 'idle' && current) {
      current.lastSeq = Math.max(current.lastSeq, msg.seq)
      current.settled = true
      if (msg.timeCreated !== undefined) current.idleMs = msg.timeCreated
      if (msg.outcome) current.idleOutcome = msg.outcome
      continue
    }

    if (current) {
      current.lastSeq = Math.max(current.lastSeq, msg.seq)
    }
  }

  const after = options.afterSeq ?? -1
  const turns: TelemetryTurnIngestInput[] = []
  let highest: number | null = null
  let pendingTurns = 0

  for (const [idx, seg] of segments.entries()) {
    const isLast = idx === segments.length - 1
    const lastRequest = seg.requests.at(-1)
    if (
      isLast &&
      session.timeIdle &&
      session.timeIdle >= (lastRequest?.timeCompleted ?? lastRequest?.timeCreated ?? Infinity)
    ) {
      seg.idleMs ??= session.timeIdle
      seg.idleOutcome ??= session.idleOutcome
    }
    const settled = seg.settled || seg.idleMs !== undefined
    // Session idle alone can coincide with an unanswered question. Keep the cursor
    // before the prompt until the tool returns or the host terminates the turn.
    const pendingTool =
      lastRequest?.tools?.some((tool) => tool.end === undefined) &&
      !lastRequest.error &&
      !TERMINAL_FINISHES.has(lastRequest.finish ?? '') &&
      seg.idleOutcome !== 'failed' &&
      seg.idleOutcome !== 'interrupted'
    if (isLast && (pendingTool || (!settled && !options.finalizeLastTurn))) {
      pendingTurns += 1
      break
    }

    const fresh = seg.requests.filter((req) => req.seq > after)
    if (fresh.length > 0 || settled) {
      if (seg.lastSeq > after) {
        highest = Math.max(highest ?? -1, seg.lastSeq)
      }
    }
    if (fresh.length === 0) continue

    const isContinuation = seg.requests.some((req) => req.seq <= after)
    turns.push(
      buildOpenCodeTurn(seg, fresh, {
        session,
        harness,
        ...(harnessVersion ? { harnessVersion } : {}),
        ...(projectKey ? { projectKey } : {}),
        isSubagent,
        isContinuation,
      })
    )
  }

  return {
    turns,
    highestReportedSeq: highest,
    pendingTurns,
  }
}

function buildOpenCodeTurn(
  seg: OpenCodeTurnSegment,
  fresh: readonly OpenCodeMessageRecord[],
  ctx: {
    session: OpenCodeSessionRecord
    harness: string
    harnessVersion?: string
    projectKey?: string
    isSubagent: boolean
    isContinuation: boolean
  }
): TelemetryTurnIngestInput {
  const first = fresh[0]!
  const last = fresh[fresh.length - 1]!
  const baseTurnId = `${ctx.session.id}:${seg.anchorId}`
  const turnId = ctx.isContinuation ? `${baseTurnId}:cont:${first.seq}` : baseTurnId

  const startMs = ctx.isContinuation ? first.timeCreated : (seg.userCreatedMs ?? first.timeCreated)
  const activity = new TurnActivity()
  let endMs = seg.idleMs ?? startMs
  const observe = (time: number | undefined) => {
    if (time !== undefined && (endMs === undefined || time > endMs)) endMs = time
  }

  const requests: TelemetryRequestInput[] = fresh.map((msg, sequence) => {
    const modelRef = msg.model ?? ctx.session.model
    const rawProvider = modelRef?.providerID?.trim()
    const explicitProvider = mapOpenCodeProviderAlias(rawProvider)
    const variant = modelRef?.variant?.trim().toLowerCase()
    const explicitEffort = variant && EFFORT_VARIANTS.has(variant) ? variant : undefined
    const normalized = normalizeModelIdentifier(
      modelRef?.id ?? 'unknown',
      explicitProvider,
      explicitEffort
    )
    const provider =
      normalized.provider ?? inferProviderFromModel(normalized.model) ?? explicitProvider

    const reqStartMs = msg.timeCreated
    // In v1 an assistant message can remain open throughout tool execution.
    // End inference at dispatch so the envelope cannot fill a question/approval wait.
    let reqEndMs = msg.timeCompleted
    observe(msg.timeCompleted ?? msg.timeStreamed ?? msg.timeCreated)
    for (const tool of msg.tools ?? []) {
      if (tool.start >= (reqStartMs ?? 0) && (reqEndMs === undefined || tool.start < reqEndMs)) {
        reqEndMs = tool.start
      }
      activity.startTool(tool.id, tool.start, tool.name === 'question')
      if (tool.end !== undefined) activity.endTool(tool.id, tool.end)
      observe(tool.end ?? tool.start)
    }
    const reqDurationMs = elapsedMs(reqStartMs, reqEndMs)
    const ttftMs = elapsedMs(reqStartMs, msg.timeStreamed)
    if (!reqDurationMs) activity.markIncomplete()
    activity.work(reqStartMs, reqEndMs ?? msg.timeStreamed, msg.id)

    const reqStatus: TelemetryRequestStatus =
      msg.error?.type === 'aborted'
        ? 'cancelled'
        : msg.finish === 'error' || Boolean(msg.error)
          ? 'error'
          : 'ok'
    const stopReason = mapOpenCodeFinish(msg.finish)
    const subagentRole = ctx.isSubagent ? (msg.agent ?? ctx.session.agent) : undefined

    const tags: Record<string, string> = {}
    if (msg.agent) tags.agent = msg.agent
    if (rawProvider && rawProvider.toLowerCase() !== provider) tags.rawProvider = rawProvider

    return {
      requestId: `${ctx.session.id}:${msg.id}`,
      sequence,
      model: normalized.model,
      ...(provider ? { provider } : {}),
      type: ctx.isSubagent ? 'subagent' : 'main',
      ...(subagentRole ? { subagentRole } : {}),
      ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
      status: reqStatus,
      ...(msg.error?.type ? { errorCode: msg.error.type } : {}),
      ...(stopReason ? { stopReason } : {}),
      streaming: true,
      ...(reqStartMs !== undefined ? { startedAt: new Date(reqStartMs).toISOString() } : {}),
      durationMs: reqDurationMs,
      ...(ttftMs && (!reqDurationMs || ttftMs <= reqDurationMs) ? { ttftMs } : {}),
      usage: mapOpenCodeUsage(msg.tokens),
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
    }
  })

  const outcome = seg.idleOutcome?.toLowerCase()
  const status: TelemetryTurnStatus =
    outcome === 'interrupted' || last.error?.type === 'aborted'
      ? 'cancelled'
      : outcome === 'failed' || last.finish === 'error' || Boolean(last.error)
        ? 'error'
        : 'completed'

  const startedAt = startMs !== undefined ? new Date(startMs).toISOString() : undefined
  const endedAt =
    endMs !== undefined ? new Date(endMs).toISOString() : (startedAt ?? new Date().toISOString())

  const tags: Record<string, string> = {}
  if (ctx.session.parentId) tags.parentSessionId = ctx.session.parentId
  if (ctx.session.agent) tags.agent = ctx.session.agent

  return {
    sessionId: ctx.session.id,
    turnId,
    harness: ctx.harness,
    ...(ctx.harnessVersion ? { harnessVersion: ctx.harnessVersion } : {}),
    ...(ctx.projectKey ? { projectKey: ctx.projectKey } : {}),
    status,
    ...(startedAt ? { startedAt } : {}),
    endedAt,
    ...activity.duration(startMs, endMs),
    requests,
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
  }
}

function mapOpenCodeFinish(finish: string | undefined): TelemetryStopReason | undefined {
  if (!finish) return undefined
  switch (finish) {
    case 'stop':
      return 'end_turn'
    case 'tool-calls':
    case 'tool_calls':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    default:
      return 'other'
  }
}

function mapOpenCodeProviderAlias(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower || lower === 'opencode') return undefined
  if (lower.startsWith('openai')) return 'openai'
  if (lower.startsWith('anthropic') || lower.includes('claude')) return 'anthropic'
  if (lower.startsWith('google') || lower.startsWith('vertex') || lower.startsWith('gemini')) {
    return 'google'
  }
  if (lower.startsWith('kimi') || lower.startsWith('moonshot')) return 'moonshot'
  if (lower.startsWith('deepseek')) return 'deepseek'
  if (lower.startsWith('openrouter')) return 'openrouter'
  if (lower.startsWith('azure')) return 'azure'
  if (lower.startsWith('bedrock') || lower.startsWith('amazon-bedrock')) return 'bedrock'
  if (lower.startsWith('xai') || lower.startsWith('grok')) return 'xai'
  if (lower.startsWith('mistral')) return 'mistral'
  if (lower.startsWith('qwen') || lower.startsWith('alibaba') || lower.startsWith('dashscope')) {
    return 'alibaba'
  }
  if (lower.startsWith('zhipu') || lower.startsWith('glm')) return 'zhipu'
  if (lower.startsWith('minimax')) return 'minimax'
  return undefined
}

function hasPositiveOpenCodeTokens(usage: OpenCodeTokenUsage): boolean {
  return (
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.reasoning ?? 0) > 0 ||
    (usage.cache?.read ?? usage.cacheRead ?? 0) > 0 ||
    (usage.cache?.write ?? usage.cacheWrite ?? 0) > 0
  )
}
