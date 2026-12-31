import {
  TurnActivity,
  estimateGapMs,
  resolveProjectKey,
  sanitizeTurnPayload,
} from '@toktaken/harness-core/hook'
import {
  isTelemetryTiming,
  type TelemetryRequestInput,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import {
  extractWhitelistedMessage,
  isHumanWaitToolName,
  isRecord,
  isSyntheticDeliveryMirror,
  normalizeOpenClawModel,
  readString,
  readTimestampMs,
  resolveOpenClawSessionId,
  shouldSkipDelegatedHarness,
  type DelegatedSiblingHarness,
  type WhitelistedMessageSummary,
} from './privacy.js'
import {
  OPENCLAW_HARNESS_ID,
  type OpenClawDelegatedHarnessMode,
  type OpenClawStoredSession,
  type OpenClawTranscriptRow,
} from './types.js'

export interface OpenClawSessionExtractOptions {
  harness?: string
  fallbackHarnessVersion?: string
  afterSeq?: number
  finalizeLastTurn?: boolean
  delegatedHarnessMode?: OpenClawDelegatedHarnessMode
  isSiblingHarnessInstalled?: (sibling: DelegatedSiblingHarness) => boolean
}

export interface OpenClawSessionExtractResult {
  turns: TelemetryTurnIngestInput[]
  highestReportedSeq: number | null
  highestReportedTurnId: string | null
  pendingTurns: number
  /** True when undecodable rows prevented advancing past `stored.incompleteGapSeq`. */
  incomplete?: boolean
  skippedReason?: string
}

interface ParsedTranscriptNode {
  seq: number
  entryId?: string
  parentId?: string
  type: string
  timestampMs?: number
  message?: WhitelistedMessageSummary
}

interface GroupedTurn {
  startSeq: number
  endSeq: number
  userNode?: ParsedTranscriptNode
  nodes: ParsedTranscriptNode[]
}

/**
 * Extracts normalized, privacy-whitelisted TokTaken turns from an OpenClaw SQLite
 * or JSONL session transcript.
 *
 * Identity parity with live Gateway plugin:
 * - `sessionId` uses `resolveOpenClawSessionId(session.sessionId, session.sessionKey)`.
 * - `turnId` uses `${safeSessionId}:entry:${terminalEntryId}` (matching `ctx.completedTurn.entryId`).
 * - `requestId` uses `${safeSessionId}:${entry.id}` (matching live `agent_end` assistant IDs).
 *
 * Safety boundaries:
 * - Summary-only `session_windows` lacking `transcript_events` are skipped rather than
 *   fabricating synthetic per-request rows or guessing unstable turn identities.
 * - Active tree branch selection excludes rewound/abandoned branches.
 */
export function extractTurnsFromOpenClawSession(
  stored: OpenClawStoredSession,
  options: OpenClawSessionExtractOptions = {}
): OpenClawSessionExtractResult {
  const gapSeqs =
    stored.incompleteGapSeqs && stored.incompleteGapSeqs.length > 0
      ? stored.incompleteGapSeqs
      : stored.incompleteGapSeq !== undefined
        ? [stored.incompleteGapSeq]
        : []
  const incompleteGapSeq = gapSeqs.length > 0 ? gapSeqs[0] : undefined
  if (stored.summaryOnly || stored.rows.length === 0) {
    if (incompleteGapSeq !== undefined) {
      return {
        turns: [],
        highestReportedSeq: null,
        highestReportedTurnId: null,
        pendingTurns: 0,
        incomplete: true,
      }
    }
    return {
      turns: [],
      highestReportedSeq: null,
      highestReportedTurnId: null,
      pendingTurns: 0,
      skippedReason: 'summary-only session without transcript events',
    }
  }

  if (
    shouldSkipDelegatedHarness(
      stored.session.agentHarnessId,
      options.delegatedHarnessMode ?? 'auto',
      options.isSiblingHarnessInstalled
    )
  ) {
    return {
      turns: [],
      highestReportedSeq: null,
      highestReportedTurnId: null,
      pendingTurns: 0,
      skippedReason: `delegated harness ${stored.session.agentHarnessId} handled by sibling adapter`,
    }
  }

  const activeRows = selectActiveBranchRows(stored.rows, gapSeqs.length > 0)
  const nodes: ParsedTranscriptNode[] = []
  for (const row of activeRows) {
    const type = readString(row.entry.type) ?? 'unknown'
    const entryId = readString(row.entry.id)
    const parentId = readString(row.entry.parentId)
    const timestampMs = readTimestampMs(row.entry.timestamp) ?? row.createdAt
    const message = type === 'message' ? extractWhitelistedMessage(row.entry) ?? undefined : undefined
    nodes.push({
      seq: row.seq,
      ...(entryId ? { entryId } : {}),
      ...(parentId ? { parentId } : {}),
      type,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      ...(message ? { message } : {}),
    })
  }

  const groups = groupNodesIntoTurns(nodes)
  if (groups.length === 0) {
    return {
      turns: [],
      highestReportedSeq: null,
      highestReportedTurnId: null,
      pendingTurns: 0,
      ...(incompleteGapSeq !== undefined ? { incomplete: true } : {}),
    }
  }

  const harness = options.harness ?? OPENCLAW_HARNESS_ID
  const safeSessionId = resolveOpenClawSessionId(
    stored.session.sessionId,
    stored.session.sessionKey
  )
  if (!safeSessionId) {
    return { turns: [], highestReportedSeq: null, highestReportedTurnId: null, pendingTurns: 0 }
  }
  const projectKey = stored.session.workspaceDir
    ? resolveProjectKey([stored.session.workspaceDir])
    : undefined
  const isSubagent = Boolean(stored.session.parentSessionKey || stored.session.spawnedBy)
  const subagentRole = isSubagent ? 'subagent' : undefined
  const delegatedHarness =
    stored.session.agentHarnessId && stored.session.agentHarnessId !== OPENCLAW_HARNESS_ID
      ? stored.session.agentHarnessId
      : undefined

  const afterSeq = options.afterSeq ?? -1
  const turns: TelemetryTurnIngestInput[] = []
  let highestReportedSeq: number | null = null
  let highestReportedTurnId: string | null = null
  let pendingTurns = 0

  for (let groupIdx = 0; groupIdx < groups.length; groupIdx += 1) {
    const group = groups[groupIdx]!
    const isLastGroup = groupIdx === groups.length - 1
    if (group.endSeq <= afterSeq) continue

    // Check if the trailing turn still has unresolved tool calls or human waits.
    const unresolvedTools = hasUnresolvedTools(group.nodes)
    if (isLastGroup && !options.finalizeLastTurn && unresolvedTools && stored.session.status === 'running') {
      pendingTurns += 1
      continue
    }

    // Skip turns that straddle an undecodable gap or lost their opening user message to a gap,
    // so we never ingest a truncated turn under an immutable turnId before the gap recovers.
    if (gapSeqs.length > 0) {
      const straddlesGap = gapSeqs.some(
        (gapSeq) => gapSeq >= group.startSeq && gapSeq <= group.endSeq
      )
      const missingUserAfterGap = !group.userNode && group.startSeq >= incompleteGapSeq!
      if (straddlesGap || missingUserAfterGap) continue
    }

    const built = buildTurnFromGroup({
      group,
      safeSessionId,
      harness,
      harnessVersion: options.fallbackHarnessVersion,
      projectKey,
      fallbackProvider: stored.session.modelProvider,
      fallbackModel: stored.session.model,
      subagentRole,
      agentId: isSubagent ? stored.session.agentId : undefined,
      delegatedHarness,
      sessionEndedAtMs: stored.session.endedAt,
      sessionStatus: stored.session.status,
    })

    if (!built) continue

    turns.push(built)
    // Never advance the session watermark across an undecodable gap (e.g. Zstd unavailable/corrupt).
    if (incompleteGapSeq === undefined || group.endSeq < incompleteGapSeq) {
      if (highestReportedSeq === null || group.endSeq >= highestReportedSeq) {
        highestReportedSeq = group.endSeq
        highestReportedTurnId = built.turnId
      }
    }
  }

  return {
    turns,
    highestReportedSeq,
    highestReportedTurnId,
    pendingTurns,
    ...(incompleteGapSeq !== undefined ? { incomplete: true } : {}),
  }
}

function buildTurnFromGroup(params: {
  group: GroupedTurn
  safeSessionId: string
  harness: string
  harnessVersion?: string | undefined
  projectKey?: string | undefined
  fallbackProvider?: string | undefined
  fallbackModel?: string | undefined
  subagentRole?: string | undefined
  agentId?: string | undefined
  delegatedHarness?: string | undefined
  sessionEndedAtMs?: number | undefined
  sessionStatus?: string | undefined
}): TelemetryTurnIngestInput | null {
  const { group, safeSessionId } = params
  const activity = new TurnActivity()
  const requests: TelemetryRequestInput[] = []

  const messageNodes = group.nodes.filter(
    (node): node is ParsedTranscriptNode & { message: WhitelistedMessageSummary } =>
      node.type === 'message' && Boolean(node.message)
  )

  const assistantNodes = messageNodes.filter(
    (node) =>
      node.message.role === 'assistant' &&
      !isSyntheticDeliveryMirror(
        node.message.provider ?? params.fallbackProvider,
        node.message.model ?? params.fallbackModel
      ) &&
      Boolean(node.message.usage?.hasTokens)
  )

  if (assistantNodes.length === 0) return null

  const terminalMessageNode = messageNodes[messageNodes.length - 1]
  const terminalEntryId =
    terminalMessageNode?.entryId ?? assistantNodes[assistantNodes.length - 1]?.entryId
  const turnId = terminalEntryId
    ? `${safeSessionId}:entry:${terminalEntryId}`
    : `${safeSessionId}:seq:${group.endSeq}`

  // Track Active Time across assistant messages and tool calls/results.
  let prevObservationMs = group.userNode?.timestampMs
  let firstTimestampMs = group.userNode?.timestampMs
  let lastTimestampMs = group.userNode?.timestampMs

  for (const node of messageNodes) {
    const msg = node.message
    const ts = msg.timestampMs ?? node.timestampMs
    if (ts !== undefined) {
      firstTimestampMs = firstTimestampMs === undefined ? ts : Math.min(firstTimestampMs, ts)
      lastTimestampMs = lastTimestampMs === undefined ? ts : Math.max(lastTimestampMs, ts)
    }

    if (msg.role === 'assistant') {
      const explicitDuration =
        msg.durationMs !== undefined && isTelemetryTiming(Math.round(msg.durationMs))
          ? Math.round(msg.durationMs)
          : 0

      if (explicitDuration > 0 && ts !== undefined) {
        const start = Math.max(0, ts - explicitDuration)
        firstTimestampMs = firstTimestampMs === undefined ? start : Math.min(firstTimestampMs, start)
        activity.work(start, ts, `assistant:${node.seq}`)
      } else if (ts !== undefined && prevObservationMs !== undefined && ts > prevObservationMs) {
        const gap = estimateGapMs(prevObservationMs, ts)
        if (gap > 0) {
          activity.work(prevObservationMs, ts, `assistant:${node.seq}`, true)
        } else {
          activity.markIncomplete()
        }
      }

      if (ts !== undefined) {
        for (const call of msg.toolCalls) {
          activity.startTool(call.id, ts, isHumanWaitToolName(call.name))
        }
      }
      prevObservationMs = ts ?? prevObservationMs
    } else if (msg.role === 'toolResult') {
      if (msg.toolCallId && ts !== undefined) {
        const toolDur =
          msg.durationMs !== undefined && isTelemetryTiming(Math.round(msg.durationMs))
            ? Math.round(msg.durationMs)
            : undefined
        activity.endTool(msg.toolCallId, ts, toolDur, isHumanWaitToolName(msg.toolName))
      }
      prevObservationMs = ts ?? prevObservationMs
    }
  }

  for (const [idx, node] of assistantNodes.entries()) {
    const msg = node.message
    const modelInfo = normalizeOpenClawModel(
      msg.model ?? params.fallbackModel,
      msg.provider ?? params.fallbackProvider,
      msg.reasoningEffort
    )
    const reqDurationMs =
      msg.durationMs !== undefined && isTelemetryTiming(Math.round(msg.durationMs))
        ? Math.round(msg.durationMs)
        : 0
    const reqTtftMs =
      msg.ttftMs !== undefined && isTelemetryTiming(Math.round(msg.ttftMs))
        ? Math.round(msg.ttftMs)
        : undefined
    const ts = msg.timestampMs ?? node.timestampMs
    const reqStartedAtMs =
      ts !== undefined && reqDurationMs > 0 ? Math.max(0, ts - reqDurationMs) : ts

    const requestId = node.entryId
      ? `${safeSessionId}:${node.entryId}`
      : `${turnId}:${idx}`

    requests.push({
      requestId,
      sequence: idx,
      model: modelInfo.model,
      ...(modelInfo.provider ? { provider: modelInfo.provider } : {}),
      ...(modelInfo.reasoningEffort ? { reasoningEffort: modelInfo.reasoningEffort } : {}),
      ...(params.subagentRole ? { subagentRole: params.subagentRole } : {}),
      type: params.subagentRole ? 'subagent' : 'main',
      status: msg.isError ? 'error' : 'ok',
      ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
      durationMs: reqDurationMs,
      ...(reqTtftMs !== undefined ? { ttftMs: reqTtftMs } : {}),
      ...(reqStartedAtMs !== undefined
        ? { startedAt: new Date(reqStartedAtMs).toISOString() }
        : {}),
      usage: msg.usage!.usage,
    })
  }

  const endedAtMs = lastTimestampMs ?? params.sessionEndedAtMs ?? Date.now()
  const startedAtMs = firstTimestampMs ?? endedAtMs
  const duration = activity.duration(startedAtMs, endedAtMs)

  const hasError = assistantNodes.some((n) => n.message.isError)
  const turnStatus: TelemetryTurnIngestInput['status'] = hasError
    ? 'error'
    : params.sessionStatus === 'killed'
      ? 'cancelled'
      : 'completed'

  const tags: Record<string, string> = {}
  if (params.agentId) tags.agentId = params.agentId
  if (params.delegatedHarness) {
    tags.delegatedHarness = params.delegatedHarness
  }

  return sanitizeTurnPayload({
    sessionId: safeSessionId,
    turnId,
    harness: params.harness,
    ...(params.harnessVersion ? { harnessVersion: params.harnessVersion } : {}),
    ...(params.projectKey ? { projectKey: params.projectKey } : {}),
    status: turnStatus,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: duration.durationMs,
    durationSource: duration.durationSource,
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
    requests,
  })
}

/**
 * Resolves the active branch in OpenClaw/Pi tree-structured transcripts so
 * rewound/abandoned branches are excluded from accounting.
 */
function selectActiveBranchRows(
  rows: readonly OpenClawTranscriptRow[],
  hasUndecodableGaps = false
): OpenClawTranscriptRow[] {
  const byId = new Map<string, OpenClawTranscriptRow>()
  const treeRows: OpenClawTranscriptRow[] = []
  let lastTreeRow: OpenClawTranscriptRow | undefined
  let hasParentLinks = false

  for (const row of rows) {
    const type = readString(row.entry.type)
    const id = readString(row.entry.id)
    const parentId = readString(row.entry.parentId)
    if (id && type !== 'session') {
      byId.set(id, row)
      if (parentId) hasParentLinks = true
      if (type === 'message' || type === 'compaction') {
        treeRows.push(row)
        lastTreeRow = row
      }
    }
  }

  if (!hasParentLinks || !lastTreeRow) {
    return [...rows]
  }

  const activeIds = new Set<string>()
  let cursor: OpenClawTranscriptRow | undefined = lastTreeRow
  const guard = rows.length + 1
  for (let steps = 0; cursor && steps < guard; steps += 1) {
    const id = readString(cursor.entry.id)
    if (!id || activeIds.has(id)) break
    activeIds.add(id)
    const parentId = readString(cursor.entry.parentId)
    if (parentId) {
      const parent = byId.get(parentId)
      if (parent) {
        cursor = parent
        continue
      }
      // When undecodable rows break a parentId link, continue from the latest
      // surviving tree row before this broken link so earlier turns are not dropped.
      if (hasUndecodableGaps) {
        let fallback: OpenClawTranscriptRow | undefined
        for (let idx = treeRows.length - 1; idx >= 0; idx -= 1) {
          const candidate = treeRows[idx]!
          if (candidate.seq < cursor.seq) {
            fallback = candidate
            break
          }
        }
        cursor = fallback
        continue
      }
    }
    cursor = undefined
  }

  return rows.filter((row) => {
    const type = readString(row.entry.type)
    if (type === 'session') return true
    const id = readString(row.entry.id)
    return !id || activeIds.has(id)
  })
}

function groupNodesIntoTurns(nodes: readonly ParsedTranscriptNode[]): GroupedTurn[] {
  const groups: GroupedTurn[] = []
  let current: GroupedTurn | null = null

  for (const node of nodes) {
    if (node.type !== 'message' || !node.message) continue

    if (node.message.role === 'user') {
      if (current && current.nodes.length > 0) {
        groups.push(current)
      }
      current = {
        startSeq: node.seq,
        endSeq: node.seq,
        userNode: node,
        nodes: [],
      }
      continue
    }

    if (!current) {
      current = {
        startSeq: node.seq,
        endSeq: node.seq,
        nodes: [],
      }
    }
    current.nodes.push(node)
    current.endSeq = node.seq
  }

  if (current && current.nodes.length > 0) {
    groups.push(current)
  }
  return groups
}

function hasUnresolvedTools(nodes: readonly ParsedTranscriptNode[]): boolean {
  const openTools = new Set<string>()
  for (const node of nodes) {
    const msg = node.message
    if (!msg) continue
    if (msg.role === 'assistant') {
      for (const call of msg.toolCalls) {
        openTools.add(call.id)
      }
    } else if (msg.role === 'toolResult' && msg.toolCallId) {
      openTools.delete(msg.toolCallId)
    }
  }
  return openTools.size > 0
}

export function computeOpenClawSessionPrefixDigest(
  stored: OpenClawStoredSession,
  maxSeq: number
): string {
  const subset = stored.rows
    .filter((row) => row.seq <= maxSeq)
    .map((row) => ({
      seq: row.seq,
      id: readString(row.entry.id),
      parentId: readString(row.entry.parentId),
      type: readString(row.entry.type),
      role: isRecord(row.entry.message) ? readString(row.entry.message.role) : undefined,
    }))
  return JSON.stringify([
    stored.session.sessionId,
    stored.session.agentHarnessId,
    stored.session.workspaceDir,
    subset,
  ])
}
