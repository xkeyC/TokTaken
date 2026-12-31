import {
  TurnActivity,
  resolveProjectKey,
  sanitizeTurnPayload,
} from '@toktaken/harness-core/hook'
import {
  isTelemetryTiming,
  type TelemetryRealtimeIngestInput,
  type TelemetryRealtimeRequestItem,
  type TelemetryRequestInput,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import {
  extractWhitelistedMessage,
  extractWhitelistedUsage,
  isHumanWaitToolName,
  isSyntheticDeliveryMirror,
  normalizeOpenClawModel,
  readString,
  sanitizeErrorCode,
  resolveOpenClawSessionId,
  shouldSkipDelegatedHarness,
  whitelistAgentContext,
  whitelistAgentEnd,
  whitelistLlmOutput,
  whitelistModelCallEnded,
  whitelistModelCallStarted,
  whitelistRunStopped,
  whitelistSessionEvent,
  whitelistSubagentContext,
  whitelistSubagentEnded,
  whitelistSubagentProgress,
  whitelistSubagentSpawned,
  whitelistToolCallEvent,
  whitelistToolContext,
  type DelegatedSiblingHarness,
  type ExtractedUsageResult,
  type WhitelistedMessageSummary,
} from './privacy.js'
import {
  OPENCLAW_HARNESS_ID,
  type OpenClawDelegatedHarnessMode,
} from './types.js'

const MAX_ACTIVE_RUNS = 512
const MAX_EMITTED_KEYS = 2048
const MAX_SUBAGENT_LINKS = 1024
const MAX_SEEN_MESSAGE_IDS_PER_SESSION = 2048
const DEFAULT_LLM_OUTPUT_GRACE_MS = 350

interface ObservedModelCall {
  callId: string
  provider?: string
  model?: string
  startedAtMs?: number
  endedAtMs?: number
  durationMs: number
  ttftMs?: number
  outcome?: 'completed' | 'error'
  errorCode?: string
  upstreamRequestIdHash?: string
}

interface BufferedLlmOutput {
  receivedAtMs: number
  provider?: string
  model?: string
  reasoningEffort?: string
  harnessId?: string
  attemptUsage?: ExtractedUsageResult
  lastAssistant?: WhitelistedMessageSummary
}

interface RunState {
  runKey: string
  runId?: string
  sessionId: string
  sessionKey?: string
  agentId?: string
  workspaceDir?: string
  projectKey?: string
  harnessId?: string
  provider?: string
  model?: string
  startedAtMs: number
  lastActivityAtMs: number
  activity: TurnActivity
  inFlightCalls: Map<string, { startedAtMs: number; provider?: string; model?: string }>
  completedCalls: ObservedModelCall[]
  llmOutput?: BufferedLlmOutput
  graceTimer?: ReturnType<typeof setTimeout> | undefined
}

interface SubagentLink {
  parentTurnId?: string
  requesterSessionKey?: string
  subagentRole: string
  agentId?: string
  resolvedProvider?: string
  resolvedModel?: string
  spawnedAtMs: number
}

export interface OpenClawCollectedEmission {
  turn: TelemetryTurnIngestInput
  realtime?: TelemetryRealtimeIngestInput
}

export interface OpenClawCollectorOptions {
  harnessVersion?: string
  delegatedHarnessMode?: OpenClawDelegatedHarnessMode
  llmOutputGraceMs?: number
  isSiblingHarnessInstalled?: (sibling: DelegatedSiblingHarness) => boolean
  onEmission?: (emission: OpenClawCollectedEmission) => void
  now?: () => number
}

/**
 * Stateful, privacy-whitelisted, fail-open telemetry collector for OpenClaw
 * Gateway typed plugin hooks.
 *
 * Key guarantees:
 * - Strictly distinguishes per-request messages (`agent_end`), per-call latency
 *   (`model_call_started`/`model_call_ended`), attempt totals (`llm_output.usage`),
 *   and final call usage (`lastAssistant.usage`). Never double-counts or fabricates
 *   synthetic per-request rows from a turn summary.
 * - Uses TokTaken `TurnActivity` for autonomous active duration (excluding human
 *   wait tools while preserving natural `startedAt`/`endedAt`).
 * - Aligns `turnId` / `requestId` with `ctx.completedTurn.entryId` when available so
 *   live collection and historical `sync` deduplicate identically.
 * - Never reads or retains prompts, replies, tool params/results, raw error strings,
 *   credentials, or raw `sessionKey` PII.
 */
export class OpenClawTelemetryCollector {
  private readonly harnessVersion: string | undefined
  private readonly delegatedHarnessMode: OpenClawDelegatedHarnessMode
  private readonly llmOutputGraceMs: number
  private readonly isSiblingHarnessInstalled:
    | ((sibling: DelegatedSiblingHarness) => boolean)
    | undefined
  private readonly onEmission: ((emission: OpenClawCollectedEmission) => void) | undefined
  private readonly now: () => number

  private readonly activeRuns = new Map<string, RunState>()
  private readonly latestRunKeyBySession = new Map<string, string>()
  private readonly latestRunKeyBySessionKey = new Map<string, string>()
  private readonly activeTurnHintBySessionKey = new Map<string, string>()
  private readonly subagentByChildKey = new Map<string, SubagentLink>()
  private readonly emittedKeys = new Set<string>()
  private readonly seenMessageIdsBySession = new Map<string, Set<string>>()

  constructor(options: OpenClawCollectorOptions = {}) {
    this.harnessVersion = options.harnessVersion
    this.delegatedHarnessMode = options.delegatedHarnessMode ?? 'auto'
    this.llmOutputGraceMs = Math.max(
      0,
      Math.min(10_000, Math.round(options.llmOutputGraceMs ?? DEFAULT_LLM_OUTPUT_GRACE_MS))
    )
    this.isSiblingHarnessInstalled = options.isSiblingHarnessInstalled
    this.onEmission = options.onEmission
    this.now = options.now ?? (() => Date.now())
  }

  onModelCallStarted(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): void {
    const event = whitelistModelCallStarted(rawEvent)
    const ctx = whitelistAgentContext(rawCtx)
    const run = this.getOrCreateRun({
      runId: event.runId ?? ctx.runId,
      sessionId: event.sessionId ?? ctx.sessionId,
      sessionKey: event.sessionKey ?? ctx.sessionKey,
      agentId: ctx.agentId,
      workspaceDir: ctx.workspaceDir,
      harnessId: ctx.agentHarnessId,
      provider: event.provider ?? ctx.modelProviderId,
      model: event.model ?? ctx.modelId,
      nowMs,
    })
    if (!run) return

    const callId = event.callId ?? `call:${run.completedCalls.length + run.inFlightCalls.size}`
    run.inFlightCalls.set(callId, {
      startedAtMs: nowMs,
      ...(event.provider ? { provider: event.provider } : {}),
      ...(event.model ? { model: event.model } : {}),
    })
    run.lastActivityAtMs = Math.max(run.lastActivityAtMs, nowMs)
  }

  onModelCallEnded(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): void {
    const event = whitelistModelCallEnded(rawEvent)
    const ctx = whitelistAgentContext(rawCtx)
    const run = this.getOrCreateRun({
      runId: event.runId ?? ctx.runId,
      sessionId: event.sessionId ?? ctx.sessionId,
      sessionKey: event.sessionKey ?? ctx.sessionKey,
      agentId: ctx.agentId,
      workspaceDir: ctx.workspaceDir,
      harnessId: ctx.agentHarnessId,
      provider: event.provider ?? ctx.modelProviderId,
      model: event.model ?? ctx.modelId,
      nowMs,
    })
    if (!run) return

    const callId = event.callId ?? `call:${run.completedCalls.length}`
    const started = run.inFlightCalls.get(callId)
    run.inFlightCalls.delete(callId)

    const reportedDuration =
      event.durationMs !== undefined && isTelemetryTiming(Math.round(event.durationMs))
        ? Math.round(event.durationMs)
        : 0
    const startedAtMs =
      started?.startedAtMs ??
      (reportedDuration > 0 ? Math.max(0, nowMs - reportedDuration) : undefined)
    const durationMs =
      reportedDuration > 0
        ? reportedDuration
        : startedAtMs !== undefined && isTelemetryTiming(nowMs - startedAtMs)
          ? Math.round(nowMs - startedAtMs)
          : 0
    const ttftMs =
      event.timeToFirstByteMs !== undefined &&
      isTelemetryTiming(Math.round(event.timeToFirstByteMs))
        ? Math.round(event.timeToFirstByteMs)
        : undefined
    const errorCode =
      event.outcome === 'error'
        ? sanitizeErrorCode(event.errorCategory, event.failureKind) ?? 'model_error'
        : undefined

    if (startedAtMs !== undefined && durationMs > 0) {
      run.startedAtMs = Math.min(run.startedAtMs, startedAtMs)
      run.activity.work(startedAtMs, startedAtMs + durationMs, `llm:${callId}`)
    }

    const provider = event.provider ?? started?.provider ?? ctx.modelProviderId
    const model = event.model ?? started?.model ?? ctx.modelId
    run.completedCalls.push({
      callId,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      endedAtMs: nowMs,
      durationMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(event.upstreamRequestIdHash ? { upstreamRequestIdHash: event.upstreamRequestIdHash } : {}),
    })
    run.lastActivityAtMs = Math.max(run.lastActivityAtMs, nowMs)
  }

  onBeforeToolCall(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): void {
    const event = whitelistToolCallEvent(rawEvent)
    const ctx = whitelistToolContext(rawCtx)
    const run = this.getOrCreateRun({
      runId: event.runId ?? ctx.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
      agentId: ctx.agentId,
      nowMs,
    })
    if (!run) return

    const toolName = event.toolName ?? ctx.toolName
    const toolCallId =
      event.toolCallId ?? ctx.toolCallId ?? `tool:${toolName ?? 'unknown'}:${nowMs}`
    run.activity.startTool(toolCallId, nowMs, isHumanWaitToolName(toolName))
    run.lastActivityAtMs = Math.max(run.lastActivityAtMs, nowMs)
  }

  onAfterToolCall(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): void {
    const event = whitelistToolCallEvent(rawEvent)
    const ctx = whitelistToolContext(rawCtx)
    const run = this.getOrCreateRun({
      runId: event.runId ?? ctx.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
      agentId: ctx.agentId,
      nowMs,
    })
    if (!run) return

    const toolName = event.toolName ?? ctx.toolName
    const toolCallId =
      event.toolCallId ?? ctx.toolCallId ?? `tool:${toolName ?? 'unknown'}:${nowMs}`
    const durationMs =
      event.durationMs !== undefined && isTelemetryTiming(Math.round(event.durationMs))
        ? Math.round(event.durationMs)
        : undefined
    run.activity.endTool(toolCallId, nowMs, durationMs, isHumanWaitToolName(toolName))
    run.lastActivityAtMs = Math.max(run.lastActivityAtMs, nowMs)
  }

  onSubagentSpawned(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): void {
    const event = whitelistSubagentSpawned(rawEvent)
    const ctx = whitelistSubagentContext(rawCtx)
    const childKey = readString(event.childSessionKey ?? ctx.childSessionKey)
    if (!childKey) return

    const requesterKey = readString(ctx.requesterSessionKey)
    const parentTurnId = requesterKey
      ? this.activeTurnHintBySessionKey.get(requesterKey)
      : undefined

    this.subagentByChildKey.set(childKey, {
      ...(parentTurnId ? { parentTurnId } : {}),
      ...(requesterKey ? { requesterSessionKey: requesterKey } : {}),
      subagentRole: 'subagent',
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.resolvedProvider ? { resolvedProvider: event.resolvedProvider } : {}),
      ...(event.resolvedModel ? { resolvedModel: event.resolvedModel } : {}),
      spawnedAtMs: nowMs,
    })
    pruneMapOldest(this.subagentByChildKey, MAX_SUBAGENT_LINKS)
  }

  onSubagentProgress(rawEvent: unknown, rawCtx?: unknown): void {
    const event = whitelistSubagentProgress(rawEvent)
    const ctx = whitelistSubagentContext(rawCtx)
    const childKey = readString(event.childSessionKey ?? ctx.childSessionKey)
    if (!childKey) return
    if (!this.subagentByChildKey.has(childKey)) {
      const requesterKey = readString(ctx.requesterSessionKey)
      this.subagentByChildKey.set(childKey, {
        ...(requesterKey ? { requesterSessionKey: requesterKey } : {}),
        subagentRole: 'subagent',
        spawnedAtMs: this.now(),
      })
      pruneMapOldest(this.subagentByChildKey, MAX_SUBAGENT_LINKS)
    }
  }

  onSubagentEnded(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): OpenClawCollectedEmission | null {
    const event = whitelistSubagentEnded(rawEvent)
    const ctx = whitelistSubagentContext(rawCtx)
    const childKey = readString(event.targetSessionKey ?? ctx.childSessionKey)
    if (!childKey) return null

    const pendingRunKey = this.latestRunKeyBySessionKey.get(childKey)
    let emission: OpenClawCollectedEmission | null = null
    if (pendingRunKey) {
      const run = this.activeRuns.get(pendingRunKey)
      if (run?.llmOutput) {
        emission = this.finalizeLlmOutputOnlyRun(run, event.endedAt ?? nowMs, 'completed')
      }
    }
    this.subagentByChildKey.delete(childKey)
    return emission
  }

  /**
   * Captures `llm_output` attempt-level usage and buffers it briefly so a
   * paired `agent_end` hook (firing milliseconds later) can supply per-request
   * message breakdown without double-counting.
   */
  onLlmOutput(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): OpenClawCollectedEmission | null {
    const event = whitelistLlmOutput(rawEvent)
    const ctx = whitelistAgentContext(rawCtx)
    const runId = event.runId ?? ctx.runId
    if (runId && this.emittedKeys.has(`run:${runId}`)) {
      return null
    }

    const run = this.getOrCreateRun({
      runId,
      sessionId: event.sessionId ?? ctx.sessionId,
      sessionKey: ctx.sessionKey,
      agentId: ctx.agentId,
      workspaceDir: ctx.workspaceDir,
      harnessId: event.harnessId ?? ctx.agentHarnessId,
      provider: event.provider ?? ctx.modelProviderId,
      model: event.model ?? ctx.modelId,
      nowMs,
    })
    if (!run) return null

    const attemptUsage = extractWhitelistedUsage(event.usage) ?? undefined
    const lastAssistant = extractWhitelistedMessage(event.lastAssistant) ?? undefined

    run.llmOutput = {
      receivedAtMs: nowMs,
      ...(event.provider ? { provider: event.provider } : {}),
      ...(event.model ? { model: event.model } : {}),
      ...(event.reasoningEffort ? { reasoningEffort: event.reasoningEffort } : {}),
      ...(event.harnessId ? { harnessId: event.harnessId } : {}),
      ...(attemptUsage ? { attemptUsage } : {}),
      ...(lastAssistant ? { lastAssistant } : {}),
    }
    if (event.harnessId) run.harnessId = event.harnessId
    if (event.provider) run.provider = event.provider
    if (event.model) run.model = event.model
    run.lastActivityAtMs = Math.max(run.lastActivityAtMs, nowMs)

    if (this.llmOutputGraceMs === 0) {
      return this.finalizeLlmOutputOnlyRun(run, nowMs, 'completed')
    }

    if (run.graceTimer) {
      clearTimeout(run.graceTimer)
    }
    run.graceTimer = setTimeout(() => {
      run.graceTimer = undefined
      if (this.activeRuns.get(run.runKey) === run) {
        this.finalizeLlmOutputOnlyRun(run, this.now(), 'completed')
      }
    }, this.llmOutputGraceMs)
    run.graceTimer.unref?.()
    return null
  }

  /**
   * Finalizes a turn when `agent_end` arrives, cancelling any buffered
   * `llm_output`-only summary and reconciling per-assistant-message usage
   * with observed `model_call_*` latencies and `TurnActivity` spans.
   */
  onAgentEnd(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): OpenClawCollectedEmission | null {
    const event = whitelistAgentEnd(rawEvent)
    const ctx = whitelistAgentContext(rawCtx)
    const runId = event.runId ?? ctx.runId

    if (runId && this.emittedKeys.has(`run:${runId}`)) {
      return null
    }

    const run = this.getOrCreateRun({
      runId,
      sessionId: ctx.completedTurn?.sessionId ?? ctx.sessionId,
      sessionKey: ctx.sessionKey,
      agentId: ctx.agentId,
      workspaceDir: ctx.workspaceDir,
      harnessId: ctx.agentHarnessId,
      provider: ctx.modelProviderId,
      model: ctx.modelId,
      nowMs,
      fallbackToLatestSessionRun: !runId,
    })
    if (!run) return null

    if (run.graceTimer) {
      clearTimeout(run.graceTimer)
      run.graceTimer = undefined
    }

    const effectiveHarnessId = run.harnessId ?? ctx.agentHarnessId
    if (
      shouldSkipDelegatedHarness(
        effectiveHarnessId,
        this.delegatedHarnessMode,
        this.isSiblingHarnessInstalled
      )
    ) {
      this.cleanupRun(run)
      return null
    }

    const terminalEntryId = readString(ctx.completedTurn?.entryId)
    const turnId = this.resolveTurnId(run, terminalEntryId)
    if (this.emittedKeys.has(`turn:${turnId}`)) {
      this.cleanupRun(run)
      return null
    }

    const subagentLink = run.sessionKey
      ? this.subagentByChildKey.get(run.sessionKey)
      : undefined
    const subagentRole = subagentLink?.subagentRole

    const currentTurnMessages = this.extractCurrentTurnMessages(
      run.sessionId,
      event.messages ?? []
    )
    const assistantMessages = currentTurnMessages.filter(
      (msg) =>
        msg.role === 'assistant' &&
        !isSyntheticDeliveryMirror(msg.provider ?? run.provider, msg.model ?? run.model) &&
        Boolean(msg.usage?.hasTokens)
    )

    const requests: TelemetryRequestInput[] = []
    let sequence = 0

    if (assistantMessages.length > 0) {
      // Match completed non-error model calls chronologically to per-message records.
      const completedModelCalls = run.completedCalls.filter((c) => c.outcome !== 'error')
      const failedModelCalls = run.completedCalls.filter((c) => c.outcome === 'error')
      const countMatchedCalls = completedModelCalls.length === assistantMessages.length

      for (const [idx, msg] of assistantMessages.entries()) {
        const matchedCall = countMatchedCalls
          ? completedModelCalls[idx]
          : completedModelCalls.length === 1 && assistantMessages.length === 1
            ? completedModelCalls[0]
            : undefined

        const modelInfo = normalizeOpenClawModel(
          msg.model ?? matchedCall?.model ?? run.model ?? subagentLink?.resolvedModel,
          msg.provider ?? matchedCall?.provider ?? run.provider ?? subagentLink?.resolvedProvider,
          msg.reasoningEffort ?? run.llmOutput?.reasoningEffort
        )

        const reqDurationMs =
          matchedCall?.durationMs && matchedCall.durationMs > 0
            ? matchedCall.durationMs
            : msg.durationMs !== undefined && isTelemetryTiming(Math.round(msg.durationMs))
              ? Math.round(msg.durationMs)
              : 0
        const reqTtftMs =
          matchedCall?.ttftMs !== undefined
            ? matchedCall.ttftMs
            : msg.ttftMs !== undefined && isTelemetryTiming(Math.round(msg.ttftMs))
              ? Math.round(msg.ttftMs)
              : undefined
        const reqStartedAtMs =
          matchedCall?.startedAtMs ??
          (msg.timestampMs !== undefined && reqDurationMs > 0
            ? Math.max(0, msg.timestampMs - reqDurationMs)
            : msg.timestampMs)

        if (reqStartedAtMs !== undefined && reqDurationMs > 0 && !matchedCall) {
          run.startedAtMs = Math.min(run.startedAtMs, reqStartedAtMs)
          run.activity.work(reqStartedAtMs, reqStartedAtMs + reqDurationMs, `msg:${idx}`)
        }

        const requestId = msg.id
          ? `${run.sessionId}:${msg.id}`
          : `${turnId}:${sequence}`

        requests.push({
          requestId,
          sequence,
          model: modelInfo.model,
          ...(modelInfo.provider ? { provider: modelInfo.provider } : {}),
          ...(modelInfo.reasoningEffort ? { reasoningEffort: modelInfo.reasoningEffort } : {}),
          ...(subagentRole ? { subagentRole } : {}),
          type: subagentRole ? 'subagent' : 'main',
          status: msg.isError ? 'error' : 'ok',
          ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
          durationMs: reqDurationMs,
          ...(reqTtftMs !== undefined ? { ttftMs: reqTtftMs } : {}),
          ...(reqStartedAtMs !== undefined
            ? { startedAt: new Date(reqStartedAtMs).toISOString() }
            : {}),
          usage: msg.usage!.usage,
        })
        sequence += 1
      }

      // Include failed model attempts (e.g. retries / provider errors) with 0 tokens.
      for (const failed of failedModelCalls) {
        const modelInfo = normalizeOpenClawModel(
          failed.model ?? run.model,
          failed.provider ?? run.provider,
          run.llmOutput?.reasoningEffort
        )
        requests.push({
          requestId: `${turnId}:err:${failed.callId}`,
          sequence,
          model: modelInfo.model,
          ...(modelInfo.provider ? { provider: modelInfo.provider } : {}),
          ...(subagentRole ? { subagentRole } : {}),
          type: subagentRole ? 'subagent' : 'main',
          status: 'error',
          ...(failed.errorCode ? { errorCode: failed.errorCode } : {}),
          stopReason: 'error',
          durationMs: failed.durationMs,
          ...(failed.ttftMs !== undefined ? { ttftMs: failed.ttftMs } : {}),
          ...(failed.startedAtMs !== undefined
            ? { startedAt: new Date(failed.startedAtMs).toISOString() }
            : {}),
          usage: { inputTokens: 0, outputTokens: 0 },
        })
        sequence += 1
      }
    } else {
      // Fallback: no per-message usage available (e.g., incognito session or older host).
      // Emit at most ONE turn-summary request from `llm_output.usage` — NEVER fabricate
      // per-request records and NEVER add `lastAssistant.usage` on top of `attemptUsage`.
      const summaryRequest = this.buildTurnSummaryRequest(run, turnId, subagentLink, sequence)
      if (summaryRequest) {
        requests.push(summaryRequest)
        sequence += 1
      } else {
        // Still record failed model calls if a run errored before producing tokens.
        for (const failed of run.completedCalls.filter((c) => c.outcome === 'error')) {
          const modelInfo = normalizeOpenClawModel(failed.model ?? run.model, failed.provider ?? run.provider)
          requests.push({
            requestId: `${turnId}:err:${failed.callId}`,
            sequence,
            model: modelInfo.model,
            ...(modelInfo.provider ? { provider: modelInfo.provider } : {}),
            ...(subagentRole ? { subagentRole } : {}),
            type: subagentRole ? 'subagent' : 'main',
            status: 'error',
            ...(failed.errorCode ? { errorCode: failed.errorCode } : {}),
            stopReason: 'error',
            durationMs: failed.durationMs,
            ...(failed.ttftMs !== undefined ? { ttftMs: failed.ttftMs } : {}),
            ...(failed.startedAtMs !== undefined
              ? { startedAt: new Date(failed.startedAtMs).toISOString() }
              : {}),
            usage: { inputTokens: 0, outputTokens: 0 },
          })
          sequence += 1
        }
      }
    }

    if (requests.length === 0) {
      this.cleanupRun(run)
      return null
    }

    // Mark seen assistant message IDs so subsequent turns never re-count them.
    this.recordSeenMessageIds(run.sessionId, assistantMessages)

    const status =
      event.success === false || event.hasError
        ? 'error'
        : 'completed'
    const endedAtMs = Math.max(run.startedAtMs, nowMs)
    const duration = run.activity.duration(run.startedAtMs, endedAtMs)

    return this.commitEmission(run, {
      turnId,
      requests,
      // A terminal storage ID anchors this event. Summary rows and failed
      // calls have no corresponding message entry and cannot emit pulses.
      ...(terminalEntryId && assistantMessages.at(-1)?.id === terminalEntryId &&
        !run.sessionId.startsWith('oc-sk:') ? {
        messageIds: new Set(assistantMessages.flatMap((msg) => msg.id ? [run.sessionId + ':' + msg.id] : [])),
      } : {}),
      startedAtMs: run.startedAtMs,
      endedAtMs,
      durationMs: duration.durationMs,
      durationSource: duration.durationSource,
      status,
      subagentLink,
      delegatedHarness: effectiveHarnessId,
    })
  }

  onSessionStart(rawEvent: unknown): void {
    const event = whitelistSessionEvent(rawEvent)
    if (!event.sessionId && !event.sessionKey) return
    // No emission needed; ensures session identity is ready cleanly.
  }

  onSessionEnd(rawEvent: unknown, rawCtx?: unknown, nowMs = this.now()): OpenClawCollectedEmission[] {
    const event = whitelistSessionEvent(rawEvent)
    const ctx = whitelistAgentContext(rawCtx)
    const safeSessionId = resolveOpenClawSessionId(
      event.sessionId ?? ctx.sessionId,
      event.sessionKey ?? ctx.sessionKey
    )
    const sessionKey = readString(event.sessionKey ?? ctx.sessionKey)
    const emissions: OpenClawCollectedEmission[] = []
    for (const run of Array.from(this.activeRuns.values())) {
      if (
        run.sessionId === safeSessionId ||
        (sessionKey && run.sessionKey === sessionKey)
      ) {
        const emitted = this.finalizeLlmOutputOnlyRun(run, nowMs, 'completed')
        if (emitted) emissions.push(emitted)
        else this.cleanupRun(run)
      }
    }
    this.seenMessageIdsBySession.delete(safeSessionId)
    return emissions
  }

  onRunStopped(rawEvent: unknown, nowMs = this.now()): OpenClawCollectedEmission[] {
    const event = whitelistRunStopped(rawEvent)
    const runIdSet = new Set(event.runIds ?? [])
    const sessionKeys = new Set(
      (event.sessions ?? [])
        .map((s) => readString(s.sessionKey))
        .filter((h): h is string => Boolean(h))
    )
    const emissions: OpenClawCollectedEmission[] = []
    for (const run of Array.from(this.activeRuns.values())) {
      const matchesRun = Boolean(run.runId && runIdSet.has(run.runId))
      const matchesSession = Boolean(run.sessionKey && sessionKeys.has(run.sessionKey))
      if (matchesRun || matchesSession) {
        const emitted = this.finalizeLlmOutputOnlyRun(run, nowMs, 'cancelled')
        if (emitted) emissions.push(emitted)
        else this.cleanupRun(run)
      }
    }
    return emissions
  }

  onGatewayStop(nowMs = this.now()): OpenClawCollectedEmission[] {
    const emissions: OpenClawCollectedEmission[] = []
    for (const run of Array.from(this.activeRuns.values())) {
      const emitted = this.finalizeLlmOutputOnlyRun(run, nowMs, 'completed')
      if (emitted) emissions.push(emitted)
      else this.cleanupRun(run)
    }
    return emissions
  }

  dispose(): void {
    for (const run of this.activeRuns.values()) {
      if (run.graceTimer) {
        clearTimeout(run.graceTimer)
        run.graceTimer = undefined
      }
    }
    this.activeRuns.clear()
  }

  private finalizeLlmOutputOnlyRun(
    run: RunState,
    nowMs: number,
    status: 'completed' | 'cancelled' | 'error'
  ): OpenClawCollectedEmission | null {
    if (run.graceTimer) {
      clearTimeout(run.graceTimer)
      run.graceTimer = undefined
    }

    if (
      shouldSkipDelegatedHarness(
        run.harnessId,
        this.delegatedHarnessMode,
        this.isSiblingHarnessInstalled
      )
    ) {
      this.cleanupRun(run)
      return null
    }

    const turnId = this.resolveTurnId(run, undefined)
    if (
      (run.runId && this.emittedKeys.has(`run:${run.runId}`)) ||
      this.emittedKeys.has(`turn:${turnId}`)
    ) {
      this.cleanupRun(run)
      return null
    }

    const subagentLink = run.sessionKey
      ? this.subagentByChildKey.get(run.sessionKey)
      : undefined
    const summaryRequest = this.buildTurnSummaryRequest(run, turnId, subagentLink, 0)
    if (!summaryRequest) {
      this.cleanupRun(run)
      return null
    }

    const endedAtMs = Math.max(run.startedAtMs, nowMs)
    const duration = run.activity.duration(run.startedAtMs, endedAtMs)
    return this.commitEmission(run, {
      turnId,
      requests: [summaryRequest],
      startedAtMs: run.startedAtMs,
      endedAtMs,
      durationMs: duration.durationMs,
      durationSource: duration.durationSource,
      status,
      subagentLink,
      delegatedHarness: run.harnessId,
    })
  }

  private buildTurnSummaryRequest(
    run: RunState,
    turnId: string,
    subagentLink: SubagentLink | undefined,
    sequence: number
  ): TelemetryRequestInput | null {
    const out = run.llmOutput
    if (!out) return null

    // Strictly prefer attemptUsage; NEVER add lastAssistant.usage on top of attemptUsage!
    // Only use lastAssistant.usage if attemptUsage is absent.
    let chosenUsage: ExtractedUsageResult | undefined
    let granularityTag: 'turn_summary' | 'last_call_only' = 'turn_summary'

    if (out.attemptUsage?.hasTokens) {
      chosenUsage = out.attemptUsage
    } else if (out.lastAssistant?.usage?.hasTokens) {
      chosenUsage = out.lastAssistant.usage
      granularityTag = run.completedCalls.length > 1 ? 'last_call_only' : 'turn_summary'
    }
    if (!chosenUsage) return null

    const rawProvider = out.provider ?? out.lastAssistant?.provider ?? run.provider ?? subagentLink?.resolvedProvider
    const rawModel = out.model ?? out.lastAssistant?.model ?? run.model ?? subagentLink?.resolvedModel
    if (isSyntheticDeliveryMirror(rawProvider, rawModel)) return null

    const modelInfo = normalizeOpenClawModel(
      rawModel,
      rawProvider,
      out.reasoningEffort ?? out.lastAssistant?.reasoningEffort
    )

    // Only attribute single-call latency/TTFT when exactly 1 completed call occurred;
    // never substitute multi-call turn duration into a single request row.
    const singleCall = run.completedCalls.length === 1 ? run.completedCalls[0] : undefined
    const requestId =
      out.lastAssistant?.id && run.completedCalls.length <= 1
        ? `${run.sessionId}:${out.lastAssistant.id}`
        : `${turnId}:summary`

    return {
      requestId,
      sequence,
      model: modelInfo.model,
      ...(modelInfo.provider ? { provider: modelInfo.provider } : {}),
      ...(modelInfo.reasoningEffort ? { reasoningEffort: modelInfo.reasoningEffort } : {}),
      ...(subagentLink?.subagentRole ? { subagentRole: subagentLink.subagentRole } : {}),
      type: subagentLink?.subagentRole ? 'subagent' : 'main',
      status: singleCall?.outcome === 'error' ? 'error' : 'ok',
      ...(out.lastAssistant?.stopReason ? { stopReason: out.lastAssistant.stopReason } : {}),
      durationMs: singleCall?.durationMs ?? 0,
      ...(singleCall?.ttftMs !== undefined ? { ttftMs: singleCall.ttftMs } : {}),
      ...(singleCall?.startedAtMs !== undefined
        ? { startedAt: new Date(singleCall.startedAtMs).toISOString() }
        : {}),
      usage: chosenUsage.usage,
      tags: {
        usageGranularity: granularityTag,
      },
    }
  }

  private commitEmission(
    run: RunState,
    params: {
      turnId: string
      messageIds?: Set<string>
      requests: TelemetryRequestInput[]
      startedAtMs: number
      endedAtMs: number
      durationMs: number
      durationSource: 'derived' | 'estimated' | 'unknown' | 'native'
      status: 'completed' | 'error' | 'cancelled'
      subagentLink?: SubagentLink | undefined
      delegatedHarness?: string | undefined
    }
  ): OpenClawCollectedEmission | null {
    if (!run.sessionId) {
      this.cleanupRun(run)
      return null
    }
    const tags: Record<string, string> = {}
    if (params.subagentLink?.agentId) tags.agentId = params.subagentLink.agentId
    if (params.delegatedHarness && params.delegatedHarness !== OPENCLAW_HARNESS_ID) {
      tags.delegatedHarness = params.delegatedHarness
    }

    const rawTurn: TelemetryTurnIngestInput = {
      sessionId: run.sessionId,
      turnId: params.turnId,
      ...(params.subagentLink?.parentTurnId
        ? { parentTurnId: params.subagentLink.parentTurnId }
        : {}),
      harness: OPENCLAW_HARNESS_ID,
      ...(this.harnessVersion ? { harnessVersion: this.harnessVersion } : {}),
      ...(run.projectKey ? { projectKey: run.projectKey } : {}),
      status: params.status,
      startedAt: new Date(params.startedAtMs).toISOString(),
      endedAt: new Date(params.endedAtMs).toISOString(),
      durationMs: params.durationMs,
      durationSource: params.durationSource,
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
      requests: params.requests,
    }

    const turn = sanitizeTurnPayload(rawTurn)
    const realtimeRequests: TelemetryRealtimeRequestItem[] = turn.requests
      .filter(
        (req) =>
          params.messageIds?.has(req.requestId!) &&
          req.usage.inputTokens +
            req.usage.outputTokens +
            (req.usage.cacheReadTokens ?? 0) +
            (req.usage.cacheWriteTokens ?? 0) >
            0
      )
      .map((req) => ({
        requestId: req.requestId!,
        model: req.model,
        inputTokens: req.usage.inputTokens,
        outputTokens: req.usage.outputTokens,
        ...(req.usage.cacheReadTokens ? { cacheReadTokens: req.usage.cacheReadTokens } : {}),
        ...(req.usage.cacheWriteTokens ? { cacheWriteTokens: req.usage.cacheWriteTokens } : {}),
        occurredAt: turn.endedAt,
      }))

    const realtime: TelemetryRealtimeIngestInput | undefined =
      realtimeRequests.length > 0
        ? {
            harness: turn.harness,
            ...(turn.projectKey ? { projectKey: turn.projectKey } : {}),
            requests: realtimeRequests,
          }
        : undefined

    if (run.runId) {
      this.rememberEmittedKey(`run:${run.runId}`)
    }
    this.rememberEmittedKey(`turn:${turn.turnId}`)
    if (run.sessionKey) {
      this.activeTurnHintBySessionKey.set(run.sessionKey, turn.turnId)
    }

    this.cleanupRun(run)

    const emission: OpenClawCollectedEmission = {
      turn,
      ...(realtime ? { realtime } : {}),
    }
    this.onEmission?.(emission)
    return emission
  }

  private extractCurrentTurnMessages(
    sessionId: string,
    rawMessages: readonly unknown[]
  ): WhitelistedMessageSummary[] {
    if (rawMessages.length === 0) return []
    const parsed: WhitelistedMessageSummary[] = []
    for (const raw of rawMessages) {
      const summary = extractWhitelistedMessage(raw)
      if (summary) parsed.push(summary)
    }

    // Slice strictly after the last `user` message so earlier turns in history are never re-counted.
    let startIdx = 0
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      if (parsed[i]?.role === 'user') {
        startIdx = i + 1
        break
      }
    }

    const seen = this.seenMessageIdsBySession.get(sessionId)
    const slice = parsed.slice(startIdx)
    if (!seen || seen.size === 0) return slice
    return slice.filter((msg) => !msg.id || !seen.has(msg.id))
  }

  private recordSeenMessageIds(
    sessionId: string,
    messages: readonly WhitelistedMessageSummary[]
  ): void {
    const ids = messages.map((m) => m.id).filter((id): id is string => Boolean(id))
    if (ids.length === 0) return
    let set = this.seenMessageIdsBySession.get(sessionId)
    if (!set) {
      set = new Set<string>()
      this.seenMessageIdsBySession.set(sessionId, set)
    }
    for (const id of ids) {
      set.add(id)
    }
    while (set.size > MAX_SEEN_MESSAGE_IDS_PER_SESSION) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }

  private resolveTurnId(run: RunState, terminalEntryId: string | undefined): string {
    if (terminalEntryId) {
      return `${run.sessionId}:entry:${terminalEntryId}`
    }
    if (run.runId) {
      return `${run.sessionId}:run:${run.runId}`
    }
    return `${run.sessionId}:turn:${run.startedAtMs}`
  }

  private getOrCreateRun(params: {
    runId?: string | undefined
    sessionId?: string | undefined
    sessionKey?: string | undefined
    agentId?: string | undefined
    workspaceDir?: string | undefined
    harnessId?: string | undefined
    provider?: string | undefined
    model?: string | undefined
    nowMs: number
    fallbackToLatestSessionRun?: boolean
  }): RunState | null {
    const runId = readString(params.runId)
    const sessionKey = readString(params.sessionKey)
    const safeSessionId = resolveOpenClawSessionId(params.sessionId, params.sessionKey)

    let runKey = runId ? `run:${runId}` : undefined
    if (!runKey && params.fallbackToLatestSessionRun) {
      runKey =
        (sessionKey ? this.latestRunKeyBySessionKey.get(sessionKey) : undefined) ??
        this.latestRunKeyBySession.get(safeSessionId)
    }
    if (!runKey) {
      runKey =
        (sessionKey ? this.latestRunKeyBySessionKey.get(sessionKey) : undefined) ??
        `session:${safeSessionId}:${params.nowMs}`
    }

    let run = this.activeRuns.get(runKey)
    if (!run && runId && sessionKey) {
      // If an earlier hook lacked runId and created a session-keyed run, adopt it.
      const priorKey = this.latestRunKeyBySessionKey.get(sessionKey)
      const prior = priorKey ? this.activeRuns.get(priorKey) : undefined
      if (prior && !prior.runId) {
        this.activeRuns.delete(prior.runKey)
        prior.runKey = runKey
        prior.runId = runId
        this.activeRuns.set(runKey, prior)
        run = prior
      }
    }

    if (!run) {
      const projectKey = params.workspaceDir
        ? resolveProjectKey([params.workspaceDir])
        : undefined
      run = {
        runKey,
        ...(runId ? { runId } : {}),
        sessionId: safeSessionId,
        ...(sessionKey ? { sessionKey } : {}),
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
        ...(projectKey ? { projectKey } : {}),
        ...(params.harnessId ? { harnessId: params.harnessId } : {}),
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.model ? { model: params.model } : {}),
        startedAtMs: params.nowMs,
        lastActivityAtMs: params.nowMs,
        activity: new TurnActivity(),
        inFlightCalls: new Map(),
        completedCalls: [],
      }
      this.activeRuns.set(runKey, run)
      pruneMapOldest(this.activeRuns, MAX_ACTIVE_RUNS, (evicted) => {
        if (evicted.graceTimer) clearTimeout(evicted.graceTimer)
      })
    } else {
      if (params.sessionId && (!run.sessionId || run.sessionId.startsWith('oc-sk:'))) {
        run.sessionId = safeSessionId
      }
      if (sessionKey && !run.sessionKey) run.sessionKey = sessionKey
      if (params.workspaceDir && !run.projectKey) {
        run.workspaceDir = params.workspaceDir
        const key = resolveProjectKey([params.workspaceDir])
        if (key) run.projectKey = key
      }
      if (params.harnessId && !run.harnessId) run.harnessId = params.harnessId
      if (params.provider && !run.provider) run.provider = params.provider
      if (params.model && !run.model) run.model = params.model
    }

    this.latestRunKeyBySession.set(run.sessionId, run.runKey)
    if (run.sessionKey) {
      this.latestRunKeyBySessionKey.set(run.sessionKey, run.runKey)
      this.activeTurnHintBySessionKey.set(run.sessionKey, this.resolveTurnId(run, undefined))
    }

    return run
  }

  private cleanupRun(run: RunState): void {
    if (run.graceTimer) {
      clearTimeout(run.graceTimer)
      run.graceTimer = undefined
    }
    this.activeRuns.delete(run.runKey)
    if (this.latestRunKeyBySession.get(run.sessionId) === run.runKey) {
      this.latestRunKeyBySession.delete(run.sessionId)
    }
    if (run.sessionKey && this.latestRunKeyBySessionKey.get(run.sessionKey) === run.runKey) {
      this.latestRunKeyBySessionKey.delete(run.sessionKey)
    }
  }

  private rememberEmittedKey(key: string): void {
    this.emittedKeys.add(key)
    while (this.emittedKeys.size > MAX_EMITTED_KEYS) {
      const oldest = this.emittedKeys.values().next().value
      if (oldest === undefined) break
      this.emittedKeys.delete(oldest)
    }
  }
}

function pruneMapOldest<K, V>(
  map: Map<K, V>,
  maxSize: number,
  onEvict?: (value: V) => void
): void {
  while (map.size > maxSize) {
    const oldest = map.entries().next().value as [K, V] | undefined
    if (!oldest) break
    map.delete(oldest[0])
    onEvict?.(oldest[1])
  }
}
