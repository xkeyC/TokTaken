import { readFile } from 'node:fs/promises'
import {
  elapsedMs,
  TurnActivity,
  inferProviderFromModel,
  normalizeModelIdentifier,
  resolveProjectKey,
  toValidIsoTimestamp,
} from '@toktaken/harness-core/hook'
import { isTelemetryTiming } from '@toktaken/shared'
import type {
  CacheWriteTier,
  RequestTokenUsageInput,
  TelemetryRequestInput,
  TelemetryRequestStatus,
  TelemetryStopReason,
  TelemetryTurnIngestInput,
  TelemetryTurnStatus,
} from '@toktaken/shared'
import { PI_HARNESS_ID, type PiSessionEntry, type PiUsage } from './types.js'

const TERMINAL_STOP_REASONS = new Set(['stop', 'length', 'aborted', 'error'])

export interface PiSessionLine {
  /** 0-based physical line index in the JSONL file (stable across appends). */
  index: number
  entry: PiSessionEntry
}

export interface ParsedPiSessionMeta {
  sessionId?: string
  cwd?: string
  startedAt?: string
  parentSession?: string
}

export interface ExtractPiTurnsOptions {
  fallbackSessionId?: string
  harness?: string
  harnessVersion?: string
  fallbackCwd?: string
  /** Requests whose line index is <= this value were already reported. */
  afterLineIndex?: number
  /** Treat the trailing turn as settled (e.g. on agent_end / session_shutdown). */
  finalizeLastTurn?: boolean
}

export interface ExtractPiTurnsResult {
  meta: ParsedPiSessionMeta
  turns: TelemetryTurnIngestInput[]
  /** Highest line index covered by settled turns, or null if nothing new was consumed. */
  highestReportedLineIndex: number | null
  /** Number of trailing turns still in progress (0 or 1). */
  pendingTurns: number
}

interface PiRequestDraft {
  lineIndex: number
  entryId: string | undefined
  responseId: string | undefined
  type: 'main' | 'compact'
  startedAt: string | undefined
  endedAt: string | undefined
  durationMs: number
  model: string
  provider: string | undefined
  api: string | undefined
  thinkingLevel: string | undefined
  stopReason: string | undefined
  errorMessage: string | undefined
  usage: PiUsage
}

interface PiTurnSegment {
  anchorLine: number
  anchorId: string | undefined
  userStartedAt: string | undefined
  activity: TurnActivity
  lastToolAt?: string
  lastLine: number
  requests: PiRequestDraft[]
}

export function parsePiSessionContent(raw: string): PiSessionLine[] {
  const out: PiSessionLine[] = []
  for (const [index, line] of raw.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push({ index, entry: parsed as PiSessionEntry })
      }
    } catch {
      // Malformed or partially-written line: skip.
    }
  }
  return out
}

export async function parsePiSessionFile(filePath: string): Promise<PiSessionLine[]> {
  try {
    return parsePiSessionContent(await readFile(filePath, 'utf8'))
  } catch {
    return []
  }
}

/**
 * Maps Pi assistant/compaction usage into canonical TokTaken semantics.
 * Verified across Pi providers: `usage.input` already excludes `cacheRead` and `cacheWrite`,
 * `usage.output` already includes `reasoning`, and `input + output + cacheRead + cacheWrite === totalTokens`.
 */
export function mapPiUsage(usage: PiUsage | undefined | null): RequestTokenUsageInput {
  const n = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0

  const inputTokens = n(usage?.input)
  const outputTokens = n(usage?.output)
  const cacheReadTokens = n(usage?.cacheRead)
  const cacheWriteTotal = n(usage?.cacheWrite)
  const tier1h = Math.min(n(usage?.cacheWrite1h), cacheWriteTotal)
  const tier5m = Math.max(0, cacheWriteTotal - tier1h)
  const cacheWriteTiers: CacheWriteTier[] = []
  if (tier5m > 0) cacheWriteTiers.push({ ttlSeconds: 300, tokens: tier5m })
  if (tier1h > 0) cacheWriteTiers.push({ ttlSeconds: 3600, tokens: tier1h })
  const reasoningTokens = Math.min(n(usage?.reasoning), outputTokens)

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: cacheWriteTotal,
    ...(cacheWriteTiers.length > 0 ? { cacheWriteTiers } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

/**
 * Strips Pi-specific routing qualifiers (`model::only=...`) and maps custom Pi provider aliases
 * (e.g. `openai-fast`, `kimi-coding`, `remote-claudecode`) to canonical provider names.
 */
export function normalizePiModelAndProvider(
  rawModel: string | undefined,
  rawProvider: string | undefined,
  thinkingLevel: string | undefined
): {
  model: string
  provider?: string
  reasoningEffort?: string
  rawProvider?: string
  modelRoute?: string
} {
  let cleanedModel = (rawModel ?? 'unknown').trim() || 'unknown'
  let modelRoute: string | undefined
  const routeIdx = cleanedModel.indexOf('::')
  if (routeIdx > 0) {
    modelRoute = cleanedModel.slice(routeIdx + 2).trim() || undefined
    cleanedModel = cleanedModel.slice(0, routeIdx).trim() || 'unknown'
  }

  const normalizedEffort = mapThinkingLevel(thinkingLevel)
  const canonicalExplicitProvider = mapPiProviderAlias(rawProvider)
  const normalized = normalizeModelIdentifier(
    cleanedModel,
    canonicalExplicitProvider,
    normalizedEffort
  )
  const provider =
    normalized.provider ?? inferProviderFromModel(normalized.model) ?? canonicalExplicitProvider

  const trimmedRawProvider = rawProvider?.trim()
  return {
    model: normalized.model,
    ...(provider ? { provider } : {}),
    ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
    ...(trimmedRawProvider && trimmedRawProvider.toLowerCase() !== provider
      ? { rawProvider: trimmedRawProvider }
      : {}),
    ...(modelRoute ? { modelRoute } : {}),
  }
}

export function extractTurnsFromPiSession(
  lines: readonly PiSessionLine[],
  options: ExtractPiTurnsOptions = {}
): ExtractPiTurnsResult {
  const meta = extractPiSessionMeta(lines, options)
  const sessionId = meta.sessionId ?? options.fallbackSessionId ?? 'unknown-pi-session'
  const harness = options.harness ?? PI_HARNESS_ID
  const projectKey = resolveProjectKey(undefined, meta.cwd ?? options.fallbackCwd)
  // Forked Pi sessions copy ancestor entries from `parentSession` verbatim with timestamps
  // strictly before the child session header timestamp. Skip billing those copied entries
  // while still applying ancestor model/thinking_level changes for accurate context.
  const forkCutoffMs =
    meta.parentSession && meta.startedAt ? Date.parse(meta.startedAt) : undefined

  const segments: PiTurnSegment[] = []
  let current: PiTurnSegment | undefined
  let activeModel: string | undefined
  let activeProvider: string | undefined
  let activeThinkingLevel: string | undefined

  for (const { index, entry } of lines) {
    const entryTs = toValidIsoTimestamp(entry.timestamp)
    const entryMs = entryTs ? Date.parse(entryTs) : Number.NaN
    const isCopiedAncestorEntry =
      forkCutoffMs !== undefined &&
      Number.isFinite(forkCutoffMs) &&
      Number.isFinite(entryMs) &&
      entryMs < forkCutoffMs

    if (entry.type === 'model_change') {
      if (typeof entry.modelId === 'string' && entry.modelId.trim()) {
        activeModel = entry.modelId.trim()
      }
      if (typeof entry.provider === 'string' && entry.provider.trim()) {
        activeProvider = entry.provider.trim()
      }
      if (current) current.lastLine = index
      continue
    }

    if (entry.type === 'thinking_level_change') {
      if (typeof entry.thinkingLevel === 'string' && entry.thinkingLevel.trim()) {
        activeThinkingLevel = entry.thinkingLevel.trim().toLowerCase()
      }
      if (current) current.lastLine = index
      continue
    }

    if (isCopiedAncestorEntry) {
      continue
    }

    if (entry.type === 'compaction') {
      if (entry.usage && hasPositivePiTokens(entry.usage)) {
        const seg =
          current ??
          createSegment(index, entry.id, entryTs, segments)
        current = seg
        seg.requests.push({
          lineIndex: index,
          entryId: entry.id,
          responseId: undefined,
          type: 'compact',
          startedAt: entryTs,
          endedAt: entryTs,
          durationMs: 0,
          model: entry.model?.trim() || activeModel || 'unknown',
          provider: entry.provider?.trim() || activeProvider,
          api: undefined,
          thinkingLevel: undefined,
          stopReason: 'stop',
          errorMessage: undefined,
          usage: entry.usage,
        })
        seg.lastLine = index
      } else if (current) {
        current.lastLine = index
      }
      continue
    }

    if (entry.type === 'message' && entry.message) {
      const msg = entry.message
      const role = msg.role?.trim()

      if (role === 'user') {
        const startedAt = epochMsToIso(msg.timestamp) ?? entryTs
        current = createSegment(index, entry.id, startedAt, segments)
        continue
      }

      if (role === 'toolResult' && current && msg.toolCallId) {
        const resultAt = epochMsToIso(msg.timestamp) ?? entryTs
        current.activity.endTool(
          msg.toolCallId,
          resultAt,
          msg.durationMs,
          isHumanTool(msg.toolName)
        )
        if (resultAt) current.lastToolAt = resultAt
        current.lastLine = index
        continue
      }

      if (role === 'assistant') {
        const measuredStart =
          entryTs && isTelemetryTiming(msg.durationMs)
            ? epochMsToIso(Date.parse(entryTs) - msg.durationMs)
            : undefined
        const msgStartedAt = epochMsToIso(msg.timestamp) ?? measuredStart ?? entryTs
        const msgEndedAt = entryTs ?? msgStartedAt
        const hasTokens = Boolean(msg.usage && hasPositivePiTokens(msg.usage))
        const isError = msg.stopReason === 'error'

        // Skip zero-token synthetic/error stubs unless they carry real usage or mark turn error.
        if (!hasTokens && !isError) {
          if (current) current.lastLine = index
          continue
        }

        if (!current) {
          current = createSegment(index, entry.id, msgStartedAt, segments)
        }
        current.lastLine = index

        const model = msg.model?.trim() || activeModel || 'unknown'
        const provider = msg.provider?.trim() || activeProvider
        const thinkingLevel = msg.thinkingLevel?.trim().toLowerCase() || activeThinkingLevel

        const reqDurationMs = isTelemetryTiming(msg.durationMs)
          ? msg.durationMs
          : elapsedMs(msgStartedAt, msgEndedAt)
        if (reqDurationMs && msgStartedAt) {
          const start = Date.parse(msgStartedAt)
          const end = Math.min(start + reqDurationMs, entryMs)
          current.activity.work(start, end)
        } else {
          current.activity.markIncomplete()
        }
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block?.type === 'toolCall' && block.id) {
              current.activity.startTool(block.id, msgEndedAt, isHumanTool(block.name))
            }
          }
        }

        current.requests.push({
          lineIndex: index,
          entryId: entry.id,
          responseId: msg.responseId?.trim() || undefined,
          type: 'main',
          startedAt: msgStartedAt,
          endedAt: msgEndedAt,
          durationMs: reqDurationMs,
          model,
          provider,
          api: msg.api?.trim() || undefined,
          thinkingLevel,
          stopReason: msg.stopReason?.trim() || undefined,
          errorMessage: msg.errorMessage?.trim() || undefined,
          usage: msg.usage ?? {},
        })
        continue
      }

      if (current) {
        current.lastLine = index
      }
      continue
    }

    if (current) {
      current.lastLine = index
    }
  }

  const after = options.afterLineIndex ?? -1
  const turns: TelemetryTurnIngestInput[] = []
  let highest: number | null = null
  let pendingTurns = 0

  for (const [segIdx, seg] of segments.entries()) {
    const isLast = segIdx === segments.length - 1
    const settled = isSegmentSettled(seg)
    if (isLast && !settled && (!options.finalizeLastTurn || seg.activity.pending)) {
      pendingTurns += 1
      break
    }

    const fresh = seg.requests.filter((req) => req.lineIndex > after)
    if (fresh.length > 0 || settled) {
      if (seg.lastLine > after) {
        highest = Math.max(highest ?? -1, seg.lastLine)
      }
    }
    if (fresh.length === 0) continue

    const isContinuation = seg.requests.some((req) => req.lineIndex <= after)
    turns.push(
      buildPiTurn(seg, fresh, {
        sessionId,
        harness,
        ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
        ...(projectKey ? { projectKey } : {}),
        isContinuation,
      })
    )
  }

  return {
    meta,
    turns,
    highestReportedLineIndex: highest,
    pendingTurns,
  }
}

export function extractPiSessionMeta(
  lines: readonly PiSessionLine[],
  options: Pick<ExtractPiTurnsOptions, 'fallbackSessionId' | 'fallbackCwd'> = {}
): ParsedPiSessionMeta {
  for (const { entry } of lines.slice(0, 5)) {
    if (entry.type !== 'session') continue
    const sessionId =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : options.fallbackSessionId
    const cwd =
      typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : options.fallbackCwd
    const startedAt = toValidIsoTimestamp(entry.timestamp)
    const parentSession =
      typeof entry.parentSession === 'string' && entry.parentSession.trim()
        ? entry.parentSession.trim()
        : undefined
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(parentSession ? { parentSession } : {}),
    }
  }
  return {
    ...(options.fallbackSessionId ? { sessionId: options.fallbackSessionId } : {}),
    ...(options.fallbackCwd ? { cwd: options.fallbackCwd } : {}),
  }
}

function createSegment(
  anchorLine: number,
  anchorId: string | undefined,
  userStartedAt: string | undefined,
  segments: PiTurnSegment[]
): PiTurnSegment {
  const seg: PiTurnSegment = {
    anchorLine,
    anchorId,
    userStartedAt,
    activity: new TurnActivity(),
    lastLine: anchorLine,
    requests: [],
  }
  segments.push(seg)
  return seg
}

function isSegmentSettled(seg: PiTurnSegment): boolean {
  const last = seg.requests[seg.requests.length - 1]
  if (!last) return false
  return Boolean(last.stopReason && TERMINAL_STOP_REASONS.has(last.stopReason))
}

function buildPiTurn(
  seg: PiTurnSegment,
  fresh: readonly PiRequestDraft[],
  ctx: {
    sessionId: string
    harness: string
    harnessVersion?: string
    projectKey?: string
    isContinuation: boolean
  }
): TelemetryTurnIngestInput {
  const first = fresh[0]!
  const last = fresh[fresh.length - 1]!
  const baseTurnId = `${ctx.sessionId}:${seg.anchorId ?? `line:${seg.anchorLine}`}`
  const turnId = ctx.isContinuation ? `${baseTurnId}:cont:${first.lineIndex}` : baseTurnId

  const startedAt = ctx.isContinuation ? first.startedAt : (seg.userStartedAt ?? first.startedAt)
  const endedAt =
    [last.endedAt, seg.lastToolAt]
      .filter((ts): ts is string => !!ts)
      .sort()
      .at(-1) ??
    startedAt ??
    new Date().toISOString()

  const lastStop = last.stopReason
  const status: TelemetryTurnStatus =
    lastStop === 'aborted' ? 'cancelled' : lastStop === 'error' ? 'error' : 'completed'

  const requests: TelemetryRequestInput[] = fresh.map((draft, sequence) => {
    const normalized = normalizePiModelAndProvider(
      draft.model,
      draft.provider,
      draft.thinkingLevel
    )
    const stopReason = mapPiStopReason(draft.stopReason)
    const reqStatus: TelemetryRequestStatus =
      draft.stopReason === 'aborted'
        ? 'cancelled'
        : draft.stopReason === 'error'
          ? 'error'
          : 'ok'

    const tags: Record<string, string> = {}
    if (draft.api) tags.api = draft.api
    if (normalized.rawProvider) tags.rawProvider = normalized.rawProvider
    if (normalized.modelRoute) tags.modelRoute = normalized.modelRoute

    const requestId = draft.responseId
      ? `${ctx.sessionId}:${draft.responseId}`
      : `${ctx.sessionId}:${draft.entryId ?? `line:${draft.lineIndex}`}`

    return {
      requestId,
      sequence,
      model: normalized.model,
      ...(normalized.provider ? { provider: normalized.provider } : {}),
      type: draft.type,
      ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
      status: reqStatus,
      ...(stopReason ? { stopReason } : {}),
      streaming: true,
      ...(draft.startedAt ? { startedAt: draft.startedAt } : {}),
      durationMs: draft.durationMs,
      usage: mapPiUsage(draft.usage),
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
    }
  })

  return {
    sessionId: ctx.sessionId,
    turnId,
    harness: ctx.harness,
    ...(ctx.harnessVersion ? { harnessVersion: ctx.harnessVersion } : {}),
    ...(ctx.projectKey ? { projectKey: ctx.projectKey } : {}),
    status,
    ...(startedAt ? { startedAt } : {}),
    endedAt,
    ...seg.activity.duration(startedAt, endedAt),
    requests,
  }
}

function mapPiStopReason(raw: string | undefined): TelemetryStopReason | undefined {
  if (!raw) return undefined
  switch (raw) {
    case 'stop':
      return 'end_turn'
    case 'toolUse':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    default:
      return 'other'
  }
}

function mapThinkingLevel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'off' || lower === 'disabled') return 'none'
  return lower
}

function mapPiProviderAlias(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'openai' || lower.startsWith('openai-')) return 'openai'
  if (
    lower === 'anthropic' ||
    lower === 'claude' ||
    lower === 'claude-code' ||
    lower === 'remote-claudecode'
  ) {
    return 'anthropic'
  }
  if (lower === 'google' || lower === 'vertex' || lower === 'gemini' || lower.startsWith('google-')) {
    return 'google'
  }
  if (lower === 'kimi' || lower === 'kimi-coding' || lower.startsWith('moonshot')) return 'moonshot'
  if (lower === 'deepseek' || lower.startsWith('deepseek-')) return 'deepseek'
  if (lower === 'xai' || lower === 'grok') return 'xai'
  if (lower === 'openrouter') return 'openrouter'
  if (lower === 'bedrock' || lower === 'amazon-bedrock') return 'bedrock'
  if (lower === 'azure' || lower === 'azure-openai') return 'azure'
  if (lower === 'mistral') return 'mistral'
  if (lower === 'qwen' || lower === 'alibaba' || lower === 'dashscope') return 'alibaba'
  if (lower === 'zhipu' || lower === 'glm') return 'zhipu'
  if (lower === 'minimax') return 'minimax'
  return undefined
}

function hasPositivePiTokens(usage: PiUsage): boolean {
  return (
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.cacheRead ?? 0) > 0 ||
    (usage.cacheWrite ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  )
}

function epochMsToIso(ms: number | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function isHumanTool(name?: string): boolean {
  return (
    name === 'ask_user' ||
    name === 'ask_question' ||
    name === 'request_user_input' ||
    name === 'request_permission'
  )
}
