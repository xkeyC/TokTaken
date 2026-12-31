import { open, readFile } from 'node:fs/promises'
import {
  elapsedMs,
  scanDigest,
  type TranscriptAnchor,
  estimateGapMs,
  normalizeModelIdentifier,
  toValidIsoTimestamp,
  TurnActivity,
} from '@toktaken/harness-core/hook'
import type {
  CacheWriteTier,
  RequestTokenUsageInput,
  TelemetryRequestInput,
  TelemetryStopReason,
  TelemetryTurnIngestInput,
  TelemetryTurnStatus,
} from '@toktaken/shared'
import type { ClaudeCodeTranscriptEntry, ClaudeCodeUsage } from './types.js'

const SYNTHETIC_MODEL = '<synthetic>'
const INTERRUPT_PREFIX = '[Request interrupted by user'
const TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal'])
const KNOWN_STOP_REASONS = new Set<TelemetryStopReason>([
  'end_turn',
  'tool_use',
  'max_tokens',
  'stop_sequence',
])

export interface TranscriptLine {
  /** 0-based physical line index in the JSONL file (stable across appends). */
  index: number
  entry: ClaudeCodeTranscriptEntry
}

/** Parses JSONL content, skipping blank/malformed/partial lines while preserving physical line indices. */
export function parseTranscriptContent(raw: string, firstLine = 0): TranscriptLine[] {
  const out: TranscriptLine[] = []
  for (const [index, line] of raw.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push({ index: firstLine + index, entry: parsed as ClaudeCodeTranscriptEntry })
      }
    } catch {
      // Malformed or partially-written line: skip.
    }
  }
  return out
}

export async function parseTranscriptFile(filePath: string): Promise<TranscriptLine[]> {
  try {
    return parseTranscriptContent(await readFile(filePath, 'utf8'))
  } catch {
    return []
  }
}

/** Seek on bytes, never JS string length. Keep absolute line indices for fallback IDs. */
export async function readTranscriptWindow(filePath: string, anchor?: TranscriptAnchor) {
  const offset = anchor?.offset ?? 0
  const firstLine = anchor?.line ?? 0
  const file = await open(filePath, 'r')
  try {
    const chunks: Buffer[] = []
    for await (const chunk of file.createReadStream({ start: offset, autoClose: false })) {
      chunks.push(chunk as Buffer)
    }
    const raw = Buffer.concat(chunks)
    return {
      bytes: raw.length,
      lines: parseTranscriptContent(raw.toString('utf8'), firstLine),
      anchorAt(line: number) {
        let start = 0
        for (let i = firstLine; i < line; i++) {
          const end = raw.indexOf(10, start)
          if (end === -1) return undefined
          start = end + 1
        }
        const slice = raw.subarray(start, start + 4096)
        if (!slice.length) return undefined
        return { offset: offset + start, line, length: slice.length, digest: scanDigest(slice) }
      },
    }
  } finally {
    await file.close()
  }
}

export interface ExtractClaudeTurnsOptions {
  sessionId: string
  harness: string
  harnessVersion?: string
  projectKey?: string
  /** Requests whose first line index is <= this value were already reported. */
  afterLineIndex?: number
  /** Treat the trailing turn as complete even if no completion marker is present (e.g. on Stop). */
  finalizeLastTurn?: boolean
  transcriptKind?: 'main' | 'subagent'
  agentId?: string
  subagentRole?: string
  parentTurnId?: string
  /** Prefix for turn IDs. Defaults to sessionId. */
  turnIdPrefix?: string
  /** Skip entries whose `sessionId` differs (history copied in by resume/fork). */
  strictSessionId?: boolean
}

export interface ExtractClaudeTurnsResult {
  turns: TelemetryTurnIngestInput[]
  /** Highest line index covered by settled turns, or null if nothing new was consumed. */
  highestReportedLineIndex: number | null
  /** Number of trailing turns still in progress (0 or 1). */
  pendingTurns: number
  /** Physical prompt line of the final segment, including an unfinished one. */
  anchorLine?: number
  /** Spawned subagent agentId -> turnId of the main turn that launched it. */
  agentTurnLinks: Map<string, string>
  /** Turn ID of the most recent (possibly still running) turn segment. */
  latestTurnId: string | undefined
}

interface RequestDraft {
  messageId: string | undefined
  firstLine: number
  lastLine: number
  startTs: string | undefined
  lastTs: string | undefined
  model: string | undefined
  usage: ClaudeCodeUsage | undefined
  stopReason: string | undefined
  effort: string | undefined
  sidechain: boolean
  /** Timestamp of the entry that preceded this request (prompt / tool result / previous response). */
  prevTs: string | undefined
  apiStart: string | undefined
}

interface TurnSegment {
  resumeLine: number
  anchorLine: number
  anchorUuid: string | undefined
  startedAt: string | undefined
  lastLine: number
  lastNonAssistantTs: string | undefined
  endTs: string | undefined
  requests: RequestDraft[]
  byKey: Map<string, RequestDraft>
  activity: TurnActivity
  apiRequests: Map<string, string>
  hasTurnDuration: boolean
  cancelled: boolean
  errored: boolean
  agentIds: string[]
}

export function extractTurnsFromTranscript(
  lines: readonly TranscriptLine[],
  options: ExtractClaudeTurnsOptions
): ExtractClaudeTurnsResult {
  const segments = segmentTranscript(lines, options)
  const after = options.afterLineIndex ?? -1
  const prefix = options.turnIdPrefix ?? options.sessionId
  const agentTurnLinks = new Map<string, string>()
  const turns: TelemetryTurnIngestInput[] = []
  let highest: number | null = null
  let pendingTurns = 0

  const turnIdOf = (seg: TurnSegment): string =>
    `${prefix}:${seg.anchorUuid ?? `line:${seg.anchorLine}`}`

  for (const seg of segments) {
    for (const agentId of seg.agentIds) agentTurnLinks.set(agentId, turnIdOf(seg))
  }

  for (const [i, seg] of segments.entries()) {
    const isLast = i === segments.length - 1
    if (isLast && (!options.finalizeLastTurn || seg.activity.pending) && !isSegmentSettled(seg)) {
      pendingTurns += 1
      break
    }
    const fresh = seg.requests.filter((req) => req.firstLine > after)
    if (fresh.length > 0 || isSegmentSettled(seg)) {
      if (seg.lastLine > after) highest = Math.max(highest ?? -1, seg.lastLine)
    }
    if (fresh.length === 0) continue
    const isContinuation = seg.requests.some((req) => req.firstLine <= after)
    turns.push(buildTurn(seg, fresh, turnIdOf(seg), isContinuation, options))
  }

  const latest = segments[segments.length - 1]
  return {
    turns,
    highestReportedLineIndex: highest,
    pendingTurns,
    ...(latest ? { anchorLine: latest.resumeLine } : {}),
    agentTurnLinks,
    latestTurnId: latest ? turnIdOf(latest) : undefined,
  }
}

type UserEntryKind = 'prompt' | 'interrupt' | 'other'

function classifyUserEntry(entry: ClaudeCodeTranscriptEntry): UserEntryKind {
  if (entry.isMeta || entry.isCompactSummary || entry.toolUseResult !== undefined) return 'other'
  const content = entry.message?.content
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const blocks = content.filter(
      (block): block is { type?: unknown; text?: unknown } =>
        Boolean(block) && typeof block === 'object'
    )
    if (blocks.some((block) => block.type === 'tool_result')) return 'other'
    text = blocks
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n')
    if (!text.trim() && !blocks.some((block) => block.type === 'image')) return 'other'
  } else {
    return 'other'
  }
  const head = text.trimStart()
  if (head.startsWith(INTERRUPT_PREFIX)) return 'interrupt'
  if (head.startsWith('<local-command-stdout>') || head.startsWith('<local-command-caveat>')) {
    return 'other'
  }
  return 'prompt'
}

function newSegment(
  anchorLine: number,
  anchorUuid: string | undefined,
  startedAt: string | undefined
): TurnSegment {
  return {
    resumeLine: anchorLine,
    anchorLine,
    anchorUuid,
    startedAt,
    lastLine: anchorLine,
    lastNonAssistantTs: startedAt,
    endTs: undefined,
    requests: [],
    byKey: new Map(),
    activity: new TurnActivity(),
    apiRequests: new Map(),
    hasTurnDuration: false,
    cancelled: false,
    errored: false,
    agentIds: [],
  }
}

function readEffort(entry: ClaudeCodeTranscriptEntry): string | undefined {
  for (const candidate of [entry.effort, entry.perTurnEffort]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().toLowerCase()
  }
  return undefined
}

function readSpawnedAgentId(toolUseResult: unknown): string | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object' || Array.isArray(toolUseResult)) {
    return undefined
  }
  const agentId = (toolUseResult as { agentId?: unknown }).agentId
  return typeof agentId === 'string' && agentId.trim() ? agentId.trim() : undefined
}

function segmentTranscript(
  lines: readonly TranscriptLine[],
  options: ExtractClaudeTurnsOptions
): TurnSegment[] {
  const segments: TurnSegment[] = []
  const isSubagentFile = options.transcriptKind === 'subagent'
  let current: TurnSegment | undefined
  let lastTs: string | undefined

  for (const { index, entry } of lines) {
    if (options.strictSessionId && entry.sessionId && entry.sessionId !== options.sessionId) {
      continue
    }
    const ts = toValidIsoTimestamp(entry.timestamp)

    if (entry.type === 'api-request' && current && entry.id && ts) {
      current.apiRequests.set(entry.id, ts)
      continue
    }
    if (entry.type === 'user') {
      const kind = classifyUserEntry(entry)
      const sidechainInMain = !isSubagentFile && entry.isSidechain === true
      if (kind === 'prompt' && !sidechainInMain) {
        current = newSegment(index, entry.uuid, ts)
        segments.push(current)
        lastTs = ts
        continue
      }
      if (current) {
        if (kind === 'interrupt') current.cancelled = true
        const human = entry.permissionDecision?.source === 'user'
        const ids = new Set<string>()
        if (entry.sourceToolUseID) ids.add(entry.sourceToolUseID)
        if (Array.isArray(entry.message?.content)) {
          for (const block of entry.message.content) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
              ids.add(block.tool_use_id)
          }
        }
        for (const id of ids) current.activity.endTool(id, ts, undefined, human)
        if (human) current.activity.markIncomplete()
        const agentId = readSpawnedAgentId(entry.toolUseResult)
        if (agentId && !current.agentIds.includes(agentId)) current.agentIds.push(agentId)
        current.lastLine = index
        if (ts) current.lastNonAssistantTs = ts
      }
      if (ts) lastTs = ts
      continue
    }

    if (entry.type === 'assistant') {
      const message = entry.message
      if (!message) continue
      if (!current) {
        current = newSegment(index, entry.uuid, ts)
        // An implicit first turn can inherit a timestamp from a preceding meta
        // entry. Keep that context without changing the assistant's fallback ID.
        current.resumeLine = lines[0]!.index
        segments.push(current)
      }
      current.lastLine = index
      if (message.model === SYNTHETIC_MODEL || entry.isApiErrorMessage) {
        current.errored = true
        if (ts) lastTs = ts
        continue
      }
      // Only tools already pending before this response can obscure its start.
      const prevTs = current.activity.pending ? undefined : lastTs
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            const human = block.name === 'AskUserQuestion' || block.name === 'ExitPlanMode'
            current.activity.startTool(block.id, ts, human)
          }
        }
      }
      // A subsequent real billed request means any earlier synthetic API error recovered.
      current.errored = false
      const key = message.id ?? `line:${index}`
      let draft = current.byKey.get(key)
      if (!draft) {
        draft = {
          messageId: message.id,
          firstLine: index,
          lastLine: index,
          startTs: ts,
          lastTs: ts,
          model: message.model,
          usage: message.usage ?? undefined,
          stopReason: message.stop_reason ?? undefined,
          effort: readEffort(entry),
          sidechain: entry.isSidechain === true,
          prevTs,
          apiStart: entry.requestRef ? current.apiRequests.get(entry.requestRef) : undefined,
        }
        current.byKey.set(key, draft)
        current.requests.push(draft)
      } else {
        // Streamed content blocks repeat the same message.id; keep the latest snapshot only.
        draft.lastLine = index
        if (ts) draft.lastTs = ts
        if (message.model) draft.model = message.model
        if (message.usage) draft.usage = message.usage
        if (message.stop_reason) draft.stopReason = message.stop_reason
        draft.effort ??= readEffort(entry)
      }
      if (ts) lastTs = ts
      continue
    }

    if (entry.type === 'system' && current) {
      current.lastLine = index
      if (entry.subtype === 'turn_duration') {
        current.hasTurnDuration = true
        if (ts) current.endTs = ts
      } else if (entry.subtype === 'api_error' && ts && entry.retryInMs !== undefined) {
        current.activity.work(ts, Date.parse(ts) + entry.retryInMs, 'retry')
        lastTs = undefined // scheduled backoff is not request latency
      }
      continue
    }

    if (current) current.lastLine = index
  }

  return segments
}

function isSegmentSettled(seg: TurnSegment): boolean {
  if (seg.hasTurnDuration || seg.cancelled || seg.errored) return true
  const last = seg.requests[seg.requests.length - 1]
  return Boolean(last?.stopReason && TERMINAL_STOP_REASONS.has(last.stopReason))
}

function mapStopReason(raw: string | undefined): TelemetryStopReason | undefined {
  if (!raw) return undefined
  return KNOWN_STOP_REASONS.has(raw as TelemetryStopReason) ? (raw as TelemetryStopReason) : 'other'
}

/**
 * Maps an Anthropic usage block to canonical TokTaken semantics.
 * Anthropic `input_tokens` already excludes cache reads/writes, so it maps 1:1 to `inputTokens`.
 */
export function mapClaudeUsage(usage: ClaudeCodeUsage | undefined | null): RequestTokenUsageInput {
  const n = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  const outputTokens = n(usage?.output_tokens)
  const cacheWriteTotal = n(usage?.cache_creation_input_tokens)
  let tier5m = n(usage?.cache_creation?.ephemeral_5m_input_tokens)
  const tier1h = n(usage?.cache_creation?.ephemeral_1h_input_tokens)
  // Untiered remainder defaults to the 5-minute TTL (Anthropic's default cache_control TTL).
  if (cacheWriteTotal > tier5m + tier1h) tier5m += cacheWriteTotal - tier5m - tier1h
  const cacheWriteTiers: CacheWriteTier[] = []
  if (tier5m > 0) cacheWriteTiers.push({ ttlSeconds: 300, tokens: tier5m })
  if (tier1h > 0) cacheWriteTiers.push({ ttlSeconds: 3600, tokens: tier1h })
  const reasoningTokens = Math.min(n(usage?.output_tokens_details?.thinking_tokens), outputTokens)

  return {
    inputTokens: n(usage?.input_tokens),
    outputTokens,
    cacheReadTokens: n(usage?.cache_read_input_tokens),
    cacheWriteTokens: tier5m + tier1h,
    ...(cacheWriteTiers.length > 0 ? { cacheWriteTiers } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

function buildRequest(
  draft: RequestDraft,
  sequence: number,
  options: ExtractClaudeTurnsOptions
): TelemetryRequestInput {
  const normalized = normalizeModelIdentifier(draft.model ?? 'unknown', undefined, draft.effort)
  const startedAt =
    draft.apiStart ?? (estimateGapMs(draft.prevTs, draft.startTs) ? draft.prevTs : draft.startTs)
  const durationMs = elapsedMs(startedAt, draft.lastTs)
  const isCompactAgent =
    options.transcriptKind === 'subagent' && Boolean(options.agentId?.startsWith('acompact'))
  const isSubagent = options.transcriptKind === 'subagent' || draft.sidechain
  const requestType = isCompactAgent ? 'compact' : isSubagent ? 'subagent' : 'main'
  const stopReason = mapStopReason(draft.stopReason)
  const tags: Record<string, string> = {}
  const serviceTier = draft.usage?.service_tier
  if (typeof serviceTier === 'string' && serviceTier) tags.serviceTier = serviceTier
  const speed = draft.usage?.speed
  if (typeof speed === 'string' && speed) tags.speed = speed

  const requestId = draft.messageId
    ? `${options.sessionId}:${draft.messageId}`
    : `${options.turnIdPrefix ?? options.sessionId}:line:${draft.firstLine}`

  return {
    requestId,
    sequence,
    model: normalized.model,
    ...(normalized.provider ? { provider: normalized.provider } : {}),
    type: requestType,
    ...(requestType === 'subagent' && options.subagentRole
      ? { subagentRole: options.subagentRole }
      : {}),
    ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
    status: 'ok',
    ...(stopReason ? { stopReason } : {}),
    streaming: true,
    ...(startedAt ? { startedAt } : {}),
    durationMs,
    usage: mapClaudeUsage(draft.usage),
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
  }
}

function buildTurn(
  seg: TurnSegment,
  fresh: readonly RequestDraft[],
  baseTurnId: string,
  isContinuation: boolean,
  options: ExtractClaudeTurnsOptions
): TelemetryTurnIngestInput {
  const first = fresh[0]
  const lastReq = fresh[fresh.length - 1]
  const turnId = isContinuation && first ? `${baseTurnId}:cont:${first.firstLine}` : baseTurnId
  const startedAt = isContinuation
    ? (first?.apiStart ?? first?.prevTs ?? first?.startTs)
    : seg.startedAt
  const candidates = [seg.endTs, lastReq?.lastTs, seg.lastNonAssistantTs].filter(
    (value): value is string => Boolean(value)
  )
  const endedAt =
    candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? new Date().toISOString()
  const requests = fresh.map((draft, sequence) => {
    const request = buildRequest(draft, sequence, options)
    const branch = draft.messageId ?? String(draft.firstLine)
    if (draft.apiStart) {
      seg.activity.work(draft.apiStart, draft.lastTs, branch)
    } else {
      seg.activity.work(draft.startTs, draft.lastTs, branch)
      if (request.startedAt !== draft.startTs) {
        seg.activity.work(request.startedAt, draft.startTs, branch, true)
      } else if (!request.durationMs) seg.activity.markIncomplete()
    }
    return request
  })
  const status: TelemetryTurnStatus = seg.cancelled
    ? 'cancelled'
    : seg.errored
      ? 'error'
      : 'completed'

  const tags: Record<string, string> = { transcript: options.transcriptKind ?? 'main' }
  if (options.agentId) tags.agentId = options.agentId

  return {
    sessionId: options.sessionId,
    turnId,
    ...(options.parentTurnId ? { parentTurnId: options.parentTurnId } : {}),
    harness: options.harness,
    ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
    ...(options.projectKey ? { projectKey: options.projectKey } : {}),
    status,
    ...(startedAt ? { startedAt } : {}),
    endedAt,
    ...seg.activity.duration(startedAt, endedAt),
    requests,
    tags,
  }
}
