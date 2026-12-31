import { spawn, type ChildProcess } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type { Readable, Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import * as zlib from 'node:zlib'
import {
  elapsedMs,
  estimateGapMs,
  normalizeModelIdentifier,
  resolveProjectKey,
  toValidIsoTimestamp,
  TurnActivity,
} from '@toktaken/harness-core/hook'
import type {
  RequestTokenUsageInput,
  TelemetryRequestInput,
  TelemetryTurnIngestInput,
  TelemetryTurnStatus,
} from '@toktaken/shared'
import {
  CODEX_APP_HARNESS_ID,
  CODEX_CLI_HARNESS_ID,
  type CodexEventMsgPayload,
  type CodexRolloutEntry,
  type CodexSessionMetaPayload,
  type CodexTokenUsage,
  type CodexTokenUsageRecordPayload,
  type CodexTurnContextPayload,
} from './types.js'

const CANONICAL_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'azure',
  'bedrock',
  'openrouter',
  'xai',
  'mistral',
  'moonshot',
  'alibaba',
  'zhipu',
  'minimax',
])

const APP_SOURCE_HINTS = new Set(['vscode', 'app', 'desktop', 'ide', 'gui', 'app-server', 'app_server'])
const APP_ORIGINATOR_PATTERNS = [
  'desktop',
  'vscode',
  'codex_app',
  'codex-app',
  'app-server',
  'app_server',
  't3 code',
  't3-code',
  'cursor',
  'windsurf',
  'ide',
]

/**
 * Entry types whose `payload` is inspected during session/turn/token extraction.
 * Non-telemetry entries (e.g. multi-megabyte `response_item` tool outputs) still preserve
 * their physical 0-based line `index`, `type`, `timestamp`, and `ordinal` during streaming
 * file reads so `activeTurn.lastLine` and `SessionCursor.lastStepIndex` stay identical
 * without retaining large unused payloads in memory across 700+ archived sessions.
 */
const TELEMETRY_ENTRY_TYPES = new Set([
  'session_meta',
  'turn_context',
  'event_msg',
  'token_usage_record',
])

export interface ParseRolloutFileOptions {
  /** Force the `zstd -dc` CLI fallback instead of `node:zlib` (primarily for testing). */
  preferCliDecompress?: boolean
}

export function isCompressedRolloutPath(filePath: string): boolean {
  return /\.zst$/i.test(filePath)
}

export function isRolloutFilePath(filePath: string): boolean {
  return /\.jsonl(?:\.zst)?$/i.test(filePath)
}

export interface CodexRolloutLine {
  /** 0-based physical line index in the JSONL file (stable across appends). */
  index: number
  entry: CodexRolloutEntry
}

export interface ParsedCodexSessionMeta {
  sessionId?: string
  harness: typeof CODEX_CLI_HARNESS_ID | typeof CODEX_APP_HARNESS_ID
  cliVersion?: string
  cwd?: string
  workspaceRoots: string[]
  originator?: string
  sourceLabel?: string
  modelProvider?: string
  model?: string
  isSubagent: boolean
  subagentRole?: string
  parentThreadId?: string
}

export interface ExtractCodexTurnsOptions {
  /** Fallback session ID when rollout omits session_meta.payload.id. */
  fallbackSessionId?: string
  fallbackHarnessVersion?: string
  fallbackCwd?: string
  fallbackModel?: string
  /** Requests whose line index is <= this value were already reported. */
  afterLineIndex?: number
  /** Treat the trailing turn as complete even if no task_complete/turn_aborted event is present. */
  finalizeLastTurn?: boolean
  /** Override subagent role (e.g. from SubagentStop hook stdin). */
  subagentRole?: string
  /** Override parent turn ID (e.g. from SubagentStop linkage). */
  parentTurnId?: string
}

export interface ExtractCodexTurnsResult {
  meta: ParsedCodexSessionMeta
  turns: TelemetryTurnIngestInput[]
  /** Highest line index covered by settled turns, or null if nothing new was consumed. */
  highestReportedLineIndex: number | null
  /** Number of trailing turns still in progress (0 or 1). */
  pendingTurns: number
}

interface CodexRequestDraft {
  lineIndex: number
  responseId: string | undefined
  timestamp: string | undefined
  prevBoundaryTs: string | undefined
  model: string | undefined
  effort: string | undefined
  usage: CodexTokenUsage
}

interface CodexTurnSegment {
  turnId: string
  rootTurnId: string | undefined
  firstLine: number
  lastLine: number
  startedAt: string | undefined
  endedAt: string | undefined
  activity: TurnActivity
  lastActivityTs: string | undefined
  ttftMs: number | undefined
  settled: boolean
  status: TelemetryTurnStatus
  cwd: string | undefined
  workspaceRoots: string[]
  model: string | undefined
  effort: string | undefined
  dispatchTs: string | undefined
  lastBoundaryTs: string | undefined
  requests: CodexRequestDraft[]
  seenResponseIds: Set<string>
}

export function parseRolloutContent(raw: string): CodexRolloutLine[] {
  const out: CodexRolloutLine[] = []
  for (const [index, line] of raw.split('\n').entries()) {
    parseJsonlLineInto(line, index, false, out)
  }
  return out
}

export async function parseRolloutFile(
  filePath: string,
  options?: ParseRolloutFileOptions
): Promise<CodexRolloutLine[]> {
  try {
    if (!isCompressedRolloutPath(filePath)) {
      const fileStream = createReadStream(filePath)
      return await consumeJsonlReadable(fileStream, () => {
        fileStream.destroy()
      })
    }

    const createZstdDecompress = !options?.preferCliDecompress
      ? getNodeZstdDecompressFactory()
      : undefined

    if (createZstdDecompress) {
      const fileStream = createReadStream(filePath)
      const zstdStream = createZstdDecompress()
      fileStream.on('error', (err) => {
        zstdStream.destroy(err)
      })
      fileStream.pipe(zstdStream)
      return await consumeJsonlReadable(zstdStream, () => {
        zstdStream.destroy()
        fileStream.destroy()
      })
    }

    let child: ChildProcess
    try {
      child = spawn('zstd', ['-dc', '--', filePath], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      return []
    }

    const stdout = child.stdout
    if (!stdout) {
      child.on('error', () => {})
      killChildQuietly(child)
      return []
    }

    child.on('error', (err) => {
      stdout.destroy(err)
    })

    return await consumeJsonlReadable(stdout, () => {
      stdout.destroy()
      killChildQuietly(child)
    })
  } catch {
    return []
  }
}

function getNodeZstdDecompressFactory(): (() => Transform) | undefined {
  const candidate = (zlib as unknown as { createZstdDecompress?: unknown }).createZstdDecompress
  if (typeof candidate !== 'function') return undefined
  return () => (zlib as unknown as { createZstdDecompress: () => Transform }).createZstdDecompress()
}

function killChildQuietly(child: ChildProcess): void {
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill()
    } catch {
      // Ignore process teardown errors.
    }
  }
}

function parseJsonlLineInto(
  rawLine: string,
  index: number,
  stripNonTelemetryPayload: boolean,
  out: CodexRolloutLine[]
): void {
  const trimmed = rawLine.trim()
  if (!trimmed) return
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (
        stripNonTelemetryPayload &&
        typeof record.type === 'string' &&
        !TELEMETRY_ENTRY_TYPES.has(record.type)
      ) {
        const lightEntry: CodexRolloutEntry = {
          ...(typeof record.timestamp === 'string' ? { timestamp: record.timestamp } : {}),
          ...(typeof record.ordinal === 'number' ? { ordinal: record.ordinal } : {}),
          type: record.type,
        }
        // Retain timing keys only, never tool arguments, results or conversation text.
        if (record.type === 'response_item') {
          const item = record.payload as Record<string, unknown> | undefined
          if (typeof item?.call_id === 'string') {
            lightEntry.payload = { type: item.type, call_id: item.call_id, name: item.name }
          }
        }
        out.push({ index, entry: lightEntry })
      } else {
        out.push({ index, entry: parsed as CodexRolloutEntry })
      }
    }
  } catch {
    // Malformed or partially-written line: skip.
  }
}

function consumeJsonlReadable(
  readable: Readable,
  cleanup: () => void
): Promise<CodexRolloutLine[]> {
  return new Promise<CodexRolloutLine[]>((resolve) => {
    const out: CodexRolloutLine[] = []
    const decoder = new StringDecoder('utf8')
    let remainder = ''
    let lineIndex = 0
    let settled = false

    const feedText = (text: string): void => {
      if (!text) return
      let start = 0
      let nl = text.indexOf('\n', start)
      if (nl === -1) {
        remainder += text
        return
      }

      const firstLine = remainder ? remainder + text.slice(0, nl) : text.slice(0, nl)
      remainder = ''
      parseJsonlLineInto(firstLine, lineIndex++, true, out)
      start = nl + 1

      while ((nl = text.indexOf('\n', start)) !== -1) {
        parseJsonlLineInto(text.slice(start, nl), lineIndex++, true, out)
        start = nl + 1
      }

      if (start < text.length) {
        remainder = text.slice(start)
      }
    }

    const finish = (): void => {
      if (settled) return
      settled = true
      try {
        const tail = decoder.end()
        if (tail) {
          feedText(tail)
        }
        if (remainder) {
          const trailing = remainder
          remainder = ''
          parseJsonlLineInto(trailing, lineIndex++, true, out)
        }
      } catch {
        // Fail open and return lines parsed so far.
      }
      try {
        cleanup()
      } catch {
        // Ignore stream cleanup errors.
      }
      resolve(out)
    }

    readable.on('data', (chunk: Buffer | string) => {
      if (settled) return
      try {
        const decoded = typeof chunk === 'string' ? chunk : decoder.write(chunk)
        feedText(decoded)
      } catch {
        finish()
      }
    })
    readable.on('end', finish)
    readable.on('error', finish)
    readable.on('close', finish)
  })
}

/**
 * Classifies whether a Codex rollout came from `codex-cli` (terminal CLI / `codex exec`)
 * or `codex-app` (Codex Desktop App, VS Code extension, Codex App Server / T3 Code).
 */
export function classifyCodexHarness(
  source: string | Record<string, unknown> | undefined,
  originator: string | undefined
): typeof CODEX_CLI_HARNESS_ID | typeof CODEX_APP_HARNESS_ID {
  const sourceStr = typeof source === 'string' ? source.trim().toLowerCase() : undefined
  const origStr = typeof originator === 'string' ? originator.trim().toLowerCase() : undefined

  if (sourceStr && APP_SOURCE_HINTS.has(sourceStr)) {
    return CODEX_APP_HARNESS_ID
  }
  if (origStr && APP_ORIGINATOR_PATTERNS.some((pattern) => origStr.includes(pattern))) {
    return CODEX_APP_HARNESS_ID
  }
  if (sourceStr === 'cli' || sourceStr === 'exec') {
    return CODEX_CLI_HARNESS_ID
  }
  if (origStr && (origStr.includes('codex-tui') || origStr.includes('codex_cli') || origStr.includes('codex_exec'))) {
    return CODEX_CLI_HARNESS_ID
  }
  return CODEX_CLI_HARNESS_ID
}

/**
 * Maps Codex/OpenAI token usage into canonical TokTaken semantics:
 * - `inputTokens` is UN-CACHED normal input tokens only (excluding cached reads/writes).
 * - `reasoningTokens` is a subset of `outputTokens` (NOT double-counted in totalTokens).
 */
export function mapCodexUsage(usage: CodexTokenUsage | undefined | null): RequestTokenUsageInput {
  const n = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0

  const rawInput = n(usage?.input_tokens)
  const cacheReadTokens = n(usage?.cached_input_tokens)
  const cacheWriteTokens = n(usage?.cache_write_input_tokens)
  const outputTokens = n(usage?.output_tokens)
  const reasoningTokens = Math.min(n(usage?.reasoning_output_tokens), outputTokens)
  const reportedTotal = n(usage?.total_tokens)

  // In OpenAI Responses / Codex rollouts, `input_tokens` includes `cached_input_tokens`
  // (and `cache_write_input_tokens` when `input_tokens + output_tokens === total_tokens`).
  let inputTokens: number
  if (
    reportedTotal > 0 &&
    rawInput + outputTokens === reportedTotal &&
    rawInput >= cacheReadTokens + cacheWriteTokens
  ) {
    inputTokens = rawInput - cacheReadTokens - cacheWriteTokens
  } else if (
    reportedTotal > 0 &&
    rawInput + cacheReadTokens + cacheWriteTokens + outputTokens === reportedTotal
  ) {
    // Provider already emitted exclusive uncached input_tokens.
    inputTokens = rawInput
  } else if (rawInput >= cacheReadTokens + cacheWriteTokens) {
    inputTokens = rawInput - cacheReadTokens - cacheWriteTokens
  } else if (rawInput >= cacheReadTokens) {
    inputTokens = rawInput - cacheReadTokens
  } else {
    inputTokens = rawInput
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

export function extractTurnsFromRollout(
  lines: readonly CodexRolloutLine[],
  options: ExtractCodexTurnsOptions = {}
): ExtractCodexTurnsResult {
  const meta = extractSessionMeta(lines, options)
  const sessionId = meta.sessionId ?? options.fallbackSessionId ?? 'unknown-codex-session'
  const hasExplicitRecords = lines.some(
    ({ entry }) =>
      entry.type === 'token_usage_record' &&
      Boolean((entry.payload as CodexTokenUsageRecordPayload | undefined)?.usage)
  )

  const segments: CodexTurnSegment[] = []
  const byTurnId = new Map<string, CodexTurnSegment>()
  let activeTurn: CodexTurnSegment | undefined
  let latestModel = meta.model ?? options.fallbackModel
  let latestEffort: string | undefined
  let latestCwd = meta.cwd ?? options.fallbackCwd
  let latestWorkspaceRoots = meta.workspaceRoots
  let lastTokenCountFingerprint: string | undefined

  const getOrCreateTurn = (
    turnId: string,
    lineIndex: number,
    timestamp: string | undefined,
    rootTurnId?: string
  ): CodexTurnSegment => {
    const existing = byTurnId.get(turnId)
    if (existing) {
      existing.lastLine = Math.max(existing.lastLine, lineIndex)
      if (!existing.rootTurnId && rootTurnId) existing.rootTurnId = rootTurnId
      return existing
    }
    const created: CodexTurnSegment = {
      turnId,
      rootTurnId,
      firstLine: lineIndex,
      lastLine: lineIndex,
      startedAt: timestamp,
      endedAt: undefined,
      activity: new TurnActivity(),
      lastActivityTs: undefined,
      ttftMs: undefined,
      settled: false,
      status: 'completed',
      cwd: latestCwd,
      workspaceRoots: latestWorkspaceRoots,
      model: latestModel,
      effort: latestEffort,
      dispatchTs: undefined,
      lastBoundaryTs: timestamp,
      requests: [],
      seenResponseIds: new Set(),
    }
    byTurnId.set(turnId, created)
    segments.push(created)
    return created
  }

  for (const { index, entry } of lines) {
    const ts = toValidIsoTimestamp(entry.timestamp)

    if (entry.type === 'turn_context' && entry.payload) {
      const payload = entry.payload as CodexTurnContextPayload
      const model = readNonEmptyString(payload.model) ?? readNonEmptyString(payload.collaboration_mode?.settings?.model)
      const effort =
        readNonEmptyString(payload.effort) ??
        readNonEmptyString(payload.collaboration_mode?.settings?.reasoning_effort)
      const cwd = readNonEmptyString(payload.cwd)
      const workspaceRoots = readStringArray(payload.workspace_roots)
      if (model) latestModel = model
      if (effort) latestEffort = effort.toLowerCase()
      if (cwd) latestCwd = cwd
      if (workspaceRoots.length > 0) latestWorkspaceRoots = workspaceRoots

      const turnId = readNonEmptyString(payload.turn_id)
      if (turnId) {
        const seg = getOrCreateTurn(turnId, index, ts, readNonEmptyString(payload.root_turn_id))
        if (model) seg.model = model
        if (effort) seg.effort = effort.toLowerCase()
        if (cwd) seg.cwd = cwd
        if (workspaceRoots.length > 0) seg.workspaceRoots = workspaceRoots
        if (!seg.startedAt && ts) seg.startedAt = ts
        if (!seg.lastBoundaryTs && ts) seg.lastBoundaryTs = ts
        activeTurn = seg
      }
      continue
    }

    if (entry.type === 'response_item' && activeTurn && !activeTurn.settled && entry.payload) {
      const { type, call_id: id, name } = entry.payload
      if (typeof id === 'string') {
        if (type === 'function_call' || type === 'custom_tool_call') {
          // Tool dispatch often precedes its token_usage_record. Freeze the model end
          // before any approval or tool runtime, including for parallel calls.
          if (!activeTurn.activity.pending) activeTurn.dispatchTs = ts
          activeTurn.activity.startTool(
            id,
            ts,
            name === 'request_user_input' || name === 'request_permissions'
          )
        } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
          activeTurn.activity.endTool(id, ts)
          activeTurn.dispatchTs = undefined
          activeTurn.lastBoundaryTs = ts
        }
        activeTurn.lastActivityTs = ts
      }
    }

    if (entry.type === 'event_msg' && entry.payload) {
      const payload = entry.payload as CodexEventMsgPayload
      const msgType = readNonEmptyString(payload.type)

      if (msgType === 'task_started') {
        const turnId = readNonEmptyString(payload.turn_id) ?? `line:${index}`
        const startedAt = ts ?? epochSecondsToIso(payload.started_at)
        const seg = getOrCreateTurn(
          turnId,
          index,
          startedAt,
          readNonEmptyString(payload.root_turn_id)
        )
        if (startedAt && !seg.startedAt) seg.startedAt = startedAt
        if (ts) seg.lastBoundaryTs = ts
        activeTurn = seg
        continue
      }

      if (msgType === 'task_complete') {
        const turnId = readNonEmptyString(payload.turn_id) ?? activeTurn?.turnId
        if (turnId) {
          const seg = getOrCreateTurn(turnId, index, ts, readNonEmptyString(payload.root_turn_id))
          seg.settled = true
          seg.status = 'completed'
          const startedAt = epochSecondsToIso(payload.started_at)
          const completedAt = ts ?? epochSecondsToIso(payload.completed_at)
          if (startedAt && !seg.startedAt) seg.startedAt = startedAt
          if (completedAt) seg.endedAt = completedAt
          if (isNonNegativeFinite(payload.time_to_first_token_ms)) {
            seg.ttftMs = Math.round(payload.time_to_first_token_ms)
          }
          seg.lastLine = Math.max(seg.lastLine, index)
        }
        continue
      }

      if (msgType === 'turn_aborted') {
        const turnId = readNonEmptyString(payload.turn_id) ?? activeTurn?.turnId
        if (turnId) {
          const seg = getOrCreateTurn(turnId, index, ts, readNonEmptyString(payload.root_turn_id))
          seg.settled = true
          const reason = readNonEmptyString(payload.reason)?.toLowerCase()
          seg.status =
            reason === 'interrupted' || reason === 'user' || reason === 'cancelled'
              ? 'cancelled'
              : 'error'
          const startedAt = epochSecondsToIso(payload.started_at)
          const completedAt = ts ?? epochSecondsToIso(payload.completed_at)
          if (startedAt && !seg.startedAt) seg.startedAt = startedAt
          if (completedAt) seg.endedAt = completedAt
          seg.lastLine = Math.max(seg.lastLine, index)
        }
        continue
      }

      if (msgType === 'token_count' && !hasExplicitRecords) {
        const info = payload.info
        const lastUsage = info?.last_token_usage
        if (!lastUsage || !hasPositiveTokens(lastUsage)) continue
        const totalUsage = info?.total_token_usage
        const fp = totalUsage ? usageFingerprint(totalUsage) : undefined
        if (fp && fp === lastTokenCountFingerprint) {
          continue
        }
        if (fp) lastTokenCountFingerprint = fp

        const seg = activeTurn ?? getOrCreateTurn(`line:${index}`, index, ts)
        seg.requests.push({
          lineIndex: index,
          responseId: undefined,
          ...requestTiming(seg, ts),
          model: seg.model ?? latestModel,
          effort: seg.effort ?? latestEffort,
          usage: lastUsage,
        })
        seg.lastLine = Math.max(seg.lastLine, index)
        if (ts) seg.lastBoundaryTs = ts
        continue
      }

      const seg = payload.turn_id ? byTurnId.get(payload.turn_id) : activeTurn
      if (seg && !seg.settled) {
        seg.lastLine = Math.max(seg.lastLine, index)
        if (observeEvent(seg.activity, entry.payload, ts)) {
          const item = entry.payload.item as { type?: string } | undefined
          if (!seg.dispatchTs && item?.type !== 'Reasoning' && item?.type !== 'AgentMessage') {
            seg.lastBoundaryTs = ts
          }
          seg.lastActivityTs = ts
        }
      }
      continue
    }

    if (entry.type === 'token_usage_record' && entry.payload) {
      const payload = entry.payload as CodexTokenUsageRecordPayload
      const usage = payload.usage
      if (!usage || !hasPositiveTokens(usage)) continue

      const turnId = readNonEmptyString(payload.turn_id) ?? activeTurn?.turnId ?? `line:${index}`
      const rootTurnId = readNonEmptyString(payload.root_turn_id)
      const seg = getOrCreateTurn(turnId, index, ts, rootTurnId)
      const responseId = readNonEmptyString(payload.response_id)
      if (responseId && seg.seenResponseIds.has(responseId)) {
        seg.lastLine = Math.max(seg.lastLine, index)
        continue
      }
      if (responseId) seg.seenResponseIds.add(responseId)

      seg.requests.push({
        lineIndex: index,
        responseId,
        ...requestTiming(seg, ts),
        model: readNonEmptyString(payload.model) ?? seg.model ?? latestModel,
        effort: readNonEmptyString(payload.effort)?.toLowerCase() ?? seg.effort ?? latestEffort,
        usage,
      })
      seg.lastLine = Math.max(seg.lastLine, index)
      if (ts) seg.lastBoundaryTs = ts
      activeTurn = seg
      continue
    }

    if (activeTurn) {
      activeTurn.lastLine = Math.max(activeTurn.lastLine, index)
    }
  }

  const after = options.afterLineIndex ?? -1
  const turns: TelemetryTurnIngestInput[] = []
  let highest: number | null = null
  let pendingTurns = 0

  for (const [segIdx, seg] of segments.entries()) {
    const isLast = segIdx === segments.length - 1
    if (isLast && !seg.settled && (!options.finalizeLastTurn || seg.activity.pending)) {
      pendingTurns += 1
      break
    }

    const fresh = seg.requests.filter((req) => req.lineIndex > after)
    if (fresh.length > 0 || seg.settled) {
      if (seg.lastLine > after) {
        highest = Math.max(highest ?? -1, seg.lastLine)
      }
    }
    if (fresh.length === 0) continue

    const isContinuation = seg.requests.some((req) => req.lineIndex <= after)
    turns.push(buildTurn(seg, fresh, sessionId, meta, isContinuation, options))
  }

  return {
    meta,
    turns,
    highestReportedLineIndex: highest,
    pendingTurns,
  }
}

function requestTiming(seg: CodexTurnSegment, usageAt: string | undefined) {
  const timestamp = seg.dispatchTs ?? usageAt
  const prevBoundaryTs = seg.dispatchTs || !seg.activity.pending ? seg.lastBoundaryTs : undefined
  seg.dispatchTs = undefined
  return { timestamp, prevBoundaryTs }
}

function buildTurn(
  seg: CodexTurnSegment,
  fresh: readonly CodexRequestDraft[],
  sessionId: string,
  meta: ParsedCodexSessionMeta,
  isContinuation: boolean,
  options: ExtractCodexTurnsOptions
): TelemetryTurnIngestInput {
  const first = fresh[0]!
  const last = fresh[fresh.length - 1]!
  const baseTurnId = `${sessionId}:${seg.turnId}`
  const turnId = isContinuation ? `${baseTurnId}:cont:${first.lineIndex}` : baseTurnId

  const startedAt = isContinuation
    ? (first.prevBoundaryTs ?? first.timestamp)
    : (seg.startedAt ?? first.timestamp)
  const lastObservation = [seg.lastActivityTs, last.timestamp]
    .filter((ts): ts is string => !!ts)
    .sort()
    .at(-1)
  const endedAt = seg.endedAt ?? lastObservation ?? startedAt ?? new Date().toISOString()

  const projectKey = resolveProjectKey(
    seg.workspaceRoots.length > 0 ? seg.workspaceRoots : meta.workspaceRoots,
    seg.cwd ?? meta.cwd ?? options.fallbackCwd
  )
  const harnessVersion = meta.cliVersion ?? options.fallbackHarnessVersion
  const explicitProvider =
    meta.modelProvider && CANONICAL_PROVIDERS.has(meta.modelProvider.toLowerCase())
      ? meta.modelProvider.toLowerCase()
      : undefined
  const subagentRole = options.subagentRole ?? meta.subagentRole
  const parentTurnId =
    options.parentTurnId ??
    (seg.rootTurnId && seg.rootTurnId !== seg.turnId ? `${sessionId}:${seg.rootTurnId}` : undefined)

  const requests: TelemetryRequestInput[] = fresh.map((draft, sequence) => {
    const normalized = normalizeModelIdentifier(
      draft.model ?? 'unknown',
      explicitProvider,
      draft.effort
    )

    // Usage records identify a response. Never copy task duration to a request.
    const ttftMs =
      !isContinuation &&
      sequence === 0 &&
      seg.ttftMs !== undefined &&
      seg.ttftMs <= elapsedMs(draft.prevBoundaryTs, draft.timestamp)
        ? seg.ttftMs
        : undefined

    if (ttftMs && draft.prevBoundaryTs) {
      seg.activity.work(
        draft.prevBoundaryTs,
        Date.parse(draft.prevBoundaryTs) + ttftMs,
        'inference'
      )
    }
    const reqDurationMs = estimateGapMs(draft.prevBoundaryTs, draft.timestamp)
    if (reqDurationMs) seg.activity.work(draft.prevBoundaryTs, draft.timestamp, 'inference', true)

    const requestType = meta.isSubagent || Boolean(subagentRole) ? 'subagent' : 'main'
    const requestId = draft.responseId
      ? `${sessionId}:${draft.responseId}`
      : `${baseTurnId}:line:${draft.lineIndex}`

    return {
      requestId,
      sequence,
      model: normalized.model,
      ...(normalized.provider ? { provider: normalized.provider } : {}),
      type: requestType,
      ...(requestType === 'subagent' && subagentRole ? { subagentRole } : {}),
      ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
      status: 'ok',
      streaming: true,
      ...(reqDurationMs && draft.prevBoundaryTs
        ? { startedAt: draft.prevBoundaryTs }
        : draft.timestamp
          ? { startedAt: draft.timestamp }
          : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      durationMs: reqDurationMs,
      usage: mapCodexUsage(draft.usage),
    }
  })

  const tags: Record<string, string> = {}
  if (meta.originator) tags.originator = meta.originator
  if (meta.sourceLabel) tags.source = meta.sourceLabel
  if (meta.parentThreadId) tags.parentThreadId = meta.parentThreadId

  return {
    sessionId,
    turnId,
    ...(parentTurnId ? { parentTurnId } : {}),
    harness: meta.harness,
    ...(harnessVersion ? { harnessVersion } : {}),
    ...(projectKey ? { projectKey } : {}),
    status: seg.status,
    ...(startedAt ? { startedAt } : {}),
    endedAt,
    ...seg.activity.duration(startedAt, endedAt),
    requests,
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
  }
}

export function extractSessionMeta(
  lines: readonly CodexRolloutLine[],
  options: Pick<ExtractCodexTurnsOptions, 'fallbackSessionId' | 'fallbackCwd' | 'fallbackModel'> = {}
): ParsedCodexSessionMeta {
  for (const { entry } of lines) {
    if (entry.type !== 'session_meta' || !entry.payload) continue
    const payload = entry.payload as CodexSessionMetaPayload
    const sessionId =
      readNonEmptyString(payload.id) ??
      readNonEmptyString(payload.session_id) ??
      options.fallbackSessionId
    const originator = readNonEmptyString(payload.originator)
    const cliVersion = readNonEmptyString(payload.cli_version)
    const cwd = readNonEmptyString(payload.cwd) ?? options.fallbackCwd
    const workspaceRoots = [
      ...readStringArray(payload.runtime_workspace_roots),
      ...readStringArray(payload.workspace_roots),
    ]
    const modelProvider = readNonEmptyString(payload.model_provider)
    const model = readNonEmptyString(payload.model) ?? options.fallbackModel
    const subagent = parseSubagentSource(payload.source)
    const sourceLabel =
      typeof payload.source === 'string'
        ? payload.source.trim()
        : subagent.isSubagent
          ? 'subagent'
          : undefined

    return {
      ...(sessionId ? { sessionId } : {}),
      harness: classifyCodexHarness(payload.source, originator),
      ...(cliVersion ? { cliVersion } : {}),
      ...(cwd ? { cwd } : {}),
      workspaceRoots,
      ...(originator ? { originator } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(model ? { model } : {}),
      isSubagent: subagent.isSubagent,
      ...(subagent.subagentRole ? { subagentRole: subagent.subagentRole } : {}),
      ...(subagent.parentThreadId ? { parentThreadId: subagent.parentThreadId } : {}),
    }
  }

  return {
    ...(options.fallbackSessionId ? { sessionId: options.fallbackSessionId } : {}),
    harness: CODEX_CLI_HARNESS_ID,
    ...(options.fallbackCwd ? { cwd: options.fallbackCwd } : {}),
    workspaceRoots: [],
    ...(options.fallbackModel ? { model: options.fallbackModel } : {}),
    isSubagent: false,
  }
}

function parseSubagentSource(source: string | Record<string, unknown> | undefined): {
  isSubagent: boolean
  subagentRole?: string
  parentThreadId?: string
} {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { isSubagent: false }
  }
  const rawSub = source.subagent
  if (typeof rawSub === 'string' && rawSub.trim()) {
    return { isSubagent: true, subagentRole: rawSub.trim() }
  }
  if (rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub)) {
    const subObj = rawSub as Record<string, unknown>
    const spawn =
      subObj.thread_spawn && typeof subObj.thread_spawn === 'object' && !Array.isArray(subObj.thread_spawn)
        ? (subObj.thread_spawn as Record<string, unknown>)
        : subObj
    const role =
      readNonEmptyString(spawn.agent_role) ??
      readNonEmptyString(spawn.agent_nickname) ??
      readNonEmptyString(spawn.role)
    const parentThreadId =
      readNonEmptyString(spawn.parent_thread_id) ?? readNonEmptyString(spawn.parent_session_id)
    return {
      isSubagent: true,
      ...(role ? { subagentRole: role } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
    }
  }
  return { isSubagent: false }
}

function hasPositiveTokens(usage: CodexTokenUsage): boolean {
  return (
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0 ||
    (usage.cached_input_tokens ?? 0) > 0 ||
    (usage.cache_write_input_tokens ?? 0) > 0 ||
    (usage.total_tokens ?? 0) > 0
  )
}

function usageFingerprint(usage: CodexTokenUsage): string {
  return [
    usage.input_tokens ?? 0,
    usage.cached_input_tokens ?? 0,
    usage.cache_write_input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.reasoning_output_tokens ?? 0,
    usage.total_tokens ?? 0,
  ].join(':')
}

function epochSecondsToIso(seconds: number | undefined): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined
  const ms = seconds > 1e12 ? seconds : seconds * 1000
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

const ACTIVE_ITEMS = new Set([
  'Reasoning',
  'AgentMessage',
  'CommandExecution',
  'McpToolCall',
  'FileChange',
  'ImageView',
  'ContextCompaction',
  'WebSearch',
  'CollabAgentToolCall',
])

function observeEvent(
  activity: TurnActivity,
  payload: Record<string, unknown>,
  at?: string
): boolean {
  const id = readNonEmptyString(payload.call_id)
  switch (payload.type) {
    case 'item_completed': {
      const item = payload.item as Record<string, unknown> | undefined
      if (
        item &&
        typeof item.type === 'string' &&
        ACTIVE_ITEMS.has(item.type) &&
        typeof payload.started_at_ms === 'number' &&
        typeof payload.completed_at_ms === 'number'
      ) {
        const branch = id ?? readNonEmptyString(item.call_id) ?? readNonEmptyString(item.id)
        activity.work(payload.started_at_ms, payload.completed_at_ms, branch)
      }
      return true
    }
    case 'exec_approval_request':
    case 'apply_patch_approval_request':
    case 'request_permissions':
    case 'request_user_input':
      activity.pause(at, id)
      return true
    case 'exec_command_begin':
    case 'patch_apply_begin':
    case 'mcp_tool_call_begin':
      if (id) {
        activity.resumeIfPaused(at, id)
        activity.startTool(id, at)
      }
      return true
    case 'exec_command_end':
    case 'patch_apply_end':
    case 'mcp_tool_call_end':
      if (id) activity.endTool(id, at)
      return true
    default:
      return false
  }
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}
