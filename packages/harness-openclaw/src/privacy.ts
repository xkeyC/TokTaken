import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  inferProviderFromModel,
  normalizeModelIdentifier,
  toNonNegativeInt,
} from '@toktaken/harness-core/hook'
import type {
  CacheWriteTier,
  RequestTokenUsageInput,
  TelemetryStopReason,
} from '@toktaken/shared'
import type {
  OpenClawAgentEndEvent,
  OpenClawDelegatedHarnessMode,
  OpenClawLlmOutputEvent,
  OpenClawModelCallEndedEvent,
  OpenClawModelCallStartedEvent,
  OpenClawRunStoppedEvent,
  OpenClawSessionEvent,
  OpenClawSubagentContext,
  OpenClawSubagentEndedEvent,
  OpenClawSubagentProgressEvent,
  OpenClawSubagentSpawnedEvent,
  OpenClawToolCallEvent,
  OpenClawToolContext,
  OpenClawWhitelistedAgentContext,
} from './types.js'

const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

const HUMAN_WAIT_TOOLS = new Set([
  'ask_user',
  'ask_question',
  'ask_user_question',
  'askuserquestion',
  'request_user_input',
  'request_permission',
  'request_permissions',
  'request_approval',
  'exit_plan_mode',
  'exitplanmode',
  'question',
  'approval',
  'confirm_action',
])

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  'openai-codex': 'openai',
  'openai-responses': 'openai',
  'openai-completions': 'openai',
  'anthropic-messages': 'anthropic',
  'google-gemini': 'google',
  'google-vertex': 'google',
  'vertex-ai': 'google',
  'bedrock-converse': 'bedrock',
  'aws-bedrock': 'bedrock',
  'azure-openai': 'azure',
  'kimi-coding': 'moonshot',
  'z-ai': 'zhipu',
  'zai': 'zhipu',
  'qwen-portal': 'alibaba',
  'dashscope': 'alibaba',
}

export type DelegatedSiblingHarness = 'codex' | 'claude-code' | 'pi'

const DELEGATED_HARNESS_MAP: Readonly<Record<string, DelegatedSiblingHarness>> = {
  codex: 'codex',
  'codex-cli': 'codex',
  'codex-app': 'codex',
  'claude-cli': 'claude-code',
  'claude-code': 'claude-code',
  pi: 'pi',
  'pi-agent': 'pi',
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function readString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function readTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Handle seconds vs milliseconds timestamps safely.
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return undefined
}

// These values are logical IDs only. The delivery boundary HMACs them before persistence.
export function resolveOpenClawSessionId(rawSessionId?: string, rawSessionKey?: string): string {
  const key = readString(rawSessionKey)
  return readString(rawSessionId) ?? (key ? 'oc-sk:' + key : '')
}

export function sanitizeErrorCode(
  errorCategory?: string,
  failureKind?: string
): string | undefined {
  const candidate = readString(failureKind) ?? readString(errorCategory)
  if (!candidate) return undefined
  const normalized = candidate.toLowerCase().replace(/[^a-z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '')
  if (!normalized || !SAFE_ERROR_CODE_RE.test(normalized)) {
    return 'model_error'
  }
  return normalized.slice(0, 64)
}

export function isHumanWaitToolName(toolName: string | undefined): boolean {
  const cleaned = readString(toolName)?.toLowerCase()
  if (!cleaned) return false
  if (HUMAN_WAIT_TOOLS.has(cleaned)) return true
  return (
    cleaned.endsWith(':ask_user') ||
    cleaned.endsWith('.ask_user') ||
    cleaned.endsWith(':ask_question') ||
    cleaned.endsWith(':request_user_input') ||
    cleaned.endsWith(':request_permission') ||
    cleaned.endsWith(':request_approval')
  )
}

export function isSyntheticDeliveryMirror(provider?: string, model?: string): boolean {
  const p = readString(provider)?.toLowerCase()
  const m = readString(model)?.toLowerCase()
  return p === 'openclaw' && (m === 'delivery-mirror' || m === 'mirror' || m === 'system')
}

export function normalizeOpenClawModel(
  rawModel?: string,
  rawProvider?: string,
  rawEffort?: string
): {
  model: string
  provider?: string
  reasoningEffort?: string
} {
  let cleanedModel = readString(rawModel) ?? 'unknown'
  const routeIdx = cleanedModel.indexOf('::')
  if (routeIdx > 0) {
    cleanedModel = cleanedModel.slice(0, routeIdx).trim() || 'unknown'
  }

  let explicitProvider = readString(rawProvider)?.toLowerCase()
  if (explicitProvider === 'openclaw') {
    explicitProvider = undefined
  } else if (explicitProvider && PROVIDER_ALIASES[explicitProvider]) {
    explicitProvider = PROVIDER_ALIASES[explicitProvider]
  }

  const normalized = normalizeModelIdentifier(cleanedModel, explicitProvider, rawEffort)
  const provider =
    normalized.provider ?? inferProviderFromModel(normalized.model) ?? explicitProvider

  return {
    model: normalized.model,
    ...(provider ? { provider } : {}),
    ...(normalized.reasoningEffort ? { reasoningEffort: normalized.reasoningEffort } : {}),
  }
}

export function normalizeStopReason(raw: unknown): TelemetryStopReason | undefined {
  const value = readString(raw)?.toLowerCase()
  if (!value) return undefined
  switch (value) {
    case 'stop':
    case 'end_turn':
    case 'completed':
    case 'complete':
      return 'end_turn'
    case 'stop_sequence':
      return 'stop_sequence'
    case 'tooluse':
    case 'tool_use':
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'length':
    case 'max_tokens':
      return 'max_tokens'
    case 'error':
    case 'failed':
      return 'error'
    default:
      return 'other'
  }
}

export interface ExtractedUsageResult {
  usage: RequestTokenUsageInput
  hasTokens: boolean
}

/**
 * Strictly whitelists numeric token usage fields from OpenClaw `NormalizedUsage`,
 * `UsageLike`, or assistant message `usage` objects.
 * Returns `null` when usage is explicitly marked unavailable or completely absent.
 */
export function extractWhitelistedUsage(raw: unknown): ExtractedUsageResult | null {
  if (!isRecord(raw)) return null

  const usageReport = isRecord(raw.usageReport) ? raw.usageReport : undefined
  if (readString(usageReport?.state)?.toLowerCase() === 'unavailable') {
    return null
  }

  const inputRaw =
    readFiniteNumber(raw.input) ??
    readFiniteNumber(raw.inputTokens) ??
    readFiniteNumber(raw.input_tokens) ??
    readFiniteNumber(raw.promptTokens) ??
    readFiniteNumber(raw.prompt_tokens)

  const outputRaw =
    readFiniteNumber(raw.output) ??
    readFiniteNumber(raw.outputTokens) ??
    readFiniteNumber(raw.output_tokens) ??
    readFiniteNumber(raw.completionTokens) ??
    readFiniteNumber(raw.completion_tokens)

  const cacheReadRaw =
    readFiniteNumber(raw.cacheRead) ??
    readFiniteNumber(raw.cacheReadTokens) ??
    readFiniteNumber(raw.cache_read) ??
    readFiniteNumber(raw.cache_read_input_tokens)

  const cacheWriteRaw =
    readFiniteNumber(raw.cacheWrite) ??
    readFiniteNumber(raw.cacheWriteTokens) ??
    readFiniteNumber(raw.cache_write) ??
    readFiniteNumber(raw.cache_creation_input_tokens)

  const cacheWrite5mRaw =
    readFiniteNumber(raw.cacheWrite5m) ?? readFiniteNumber(raw.cache_write_5m)
  const cacheWrite1hRaw =
    readFiniteNumber(raw.cacheWrite1h) ?? readFiniteNumber(raw.cache_write_1h)

  const reasoningRaw =
    readFiniteNumber(raw.reasoningTokens) ??
    readFiniteNumber(raw.reasoning) ??
    readFiniteNumber(raw.reasoning_tokens)

  const inputTokens = toNonNegativeInt(inputRaw)
  const rawOutput = toNonNegativeInt(outputRaw)
  const rawReasoning = toNonNegativeInt(reasoningRaw)
  // TokTaken convention: outputTokens includes reasoningTokens.
  const outputTokens = rawOutput >= rawReasoning ? rawOutput : rawOutput + rawReasoning
  const reasoningTokens = Math.min(rawReasoning, outputTokens)
  const cacheReadTokens = toNonNegativeInt(cacheReadRaw)

  const tier5m = toNonNegativeInt(cacheWrite5mRaw)
  const tier1h = toNonNegativeInt(cacheWrite1hRaw)
  const tierSum = tier5m + tier1h
  const cacheWriteTokens = Math.max(toNonNegativeInt(cacheWriteRaw), tierSum)

  const cacheWriteTiers: CacheWriteTier[] = []
  if (tier1h > 0 || tier5m > 0) {
    const effective1h = Math.min(tier1h, cacheWriteTokens)
    const effective5m = Math.max(tier5m, cacheWriteTokens - effective1h)
    if (effective5m > 0) cacheWriteTiers.push({ ttlSeconds: 300, tokens: effective5m })
    if (effective1h > 0) cacheWriteTiers.push({ ttlSeconds: 3600, tokens: effective1h })
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (
    totalTokens === 0 &&
    inputRaw === undefined &&
    outputRaw === undefined &&
    cacheReadRaw === undefined &&
    cacheWriteRaw === undefined
  ) {
    return null
  }

  return {
    hasTokens: totalTokens > 0,
    usage: {
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(cacheWriteTiers.length > 0 ? { cacheWriteTiers } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    },
  }
}

export interface WhitelistedToolUseRef {
  id: string
  name: string
}

export interface WhitelistedMessageSummary {
  role: 'user' | 'assistant' | 'toolResult' | 'other'
  id?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  stopReason?: TelemetryStopReason
  timestampMs?: number
  durationMs?: number
  ttftMs?: number
  usage?: ExtractedUsageResult
  toolCallId?: string
  toolName?: string
  toolCalls: WhitelistedToolUseRef[]
  isError?: boolean
}

/**
 * Extracts strictly whitelisted telemetry metadata from a raw OpenClaw/Pi message.
 * NEVER reads `content[*].text`, `content[*].thinking`, `content[*].arguments`,
 * `content[*].input`, `prompt`, `errorMessage`, or user text.
 */
export function extractWhitelistedMessage(raw: unknown): WhitelistedMessageSummary | null {
  if (!isRecord(raw)) return null
  const inner = isRecord(raw.message) ? raw.message : raw
  const rawRole = readString(inner.role)?.toLowerCase()
  let role: WhitelistedMessageSummary['role'] = 'other'
  if (rawRole === 'user') role = 'user'
  else if (rawRole === 'assistant') role = 'assistant'
  else if (rawRole === 'toolresult' || rawRole === 'tool_result' || rawRole === 'tool') {
    role = 'toolResult'
  }

  // A nested provider message ID is not the persisted OpenClaw entry ID.
  const id = readString(raw.id)
  const provider = readString(inner.provider) ?? readString(raw.provider)
  const model = readString(inner.model) ?? readString(raw.model)
  const reasoningEffort =
    readString(inner.reasoningEffort) ?? readString(inner.thinkingLevel)
  const stopReason = normalizeStopReason(inner.stopReason ?? inner.stop_reason)
  const timestampMs =
    readTimestampMs(inner.timestamp) ?? readTimestampMs(raw.timestamp)
  const durationMs =
    readFiniteNumber(inner.durationMs) ?? readFiniteNumber(raw.durationMs)
  const ttftMs =
    readFiniteNumber(inner.ttftMs) ?? readFiniteNumber(inner.timeToFirstByteMs)
  const usage = role === 'assistant' ? extractWhitelistedUsage(inner.usage) ?? undefined : undefined
  const toolCallId =
    readString(inner.toolCallId) ??
    readString(inner.tool_call_id) ??
    readString(inner.callId)
  const toolName = readString(inner.toolName) ?? readString(inner.name)
  const isError =
    inner.isError === true || stopReason === 'error' || Boolean(readString(inner.errorCategory))

  const toolCalls: WhitelistedToolUseRef[] = []
  if (role === 'assistant' && Array.isArray(inner.content)) {
    for (const block of inner.content) {
      if (!isRecord(block)) continue
      const blockType = readString(block.type)?.toLowerCase()
      if (blockType === 'toolcall' || blockType === 'tool_use' || blockType === 'tool-call') {
        const callId = readString(block.id) ?? readString(block.toolCallId)
        const name = readString(block.name) ?? readString(block.toolName) ?? 'tool'
        if (callId) {
          toolCalls.push({ id: callId, name })
        }
      }
    }
  }

  return {
    role,
    ...(id ? { id } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(usage ? { usage } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    toolCalls,
    ...(isError ? { isError: true } : {}),
  }
}

export function resolveDelegatedExternalHarness(
  harnessId: string | undefined
): DelegatedSiblingHarness | null {
  const cleaned = readString(harnessId)?.toLowerCase()
  if (!cleaned || cleaned === 'openclaw') return null
  return DELEGATED_HARNESS_MAP[cleaned] ?? null
}

/**
 * Checks whether a sibling TokTaken adapter (`codex`, `claude-code`, `pi`) is
 * installed on this machine so OpenClaw delegated runs are not double-counted.
 */
export function isSiblingTokTakenHarnessInstalled(
  sibling: DelegatedSiblingHarness,
  homeDir = os.homedir()
): boolean {
  try {
    if (sibling === 'pi') {
      const extPath = path.join(homeDir, '.pi', 'agent', 'extensions', 'toktaken-telemetry.js')
      return existsSync(extPath)
    }
    if (sibling === 'codex') {
      const hooksPath = path.join(homeDir, '.codex', 'hooks.json')
      if (!existsSync(hooksPath)) return false
      const content = readFileSync(hooksPath, 'utf8')
      return content.includes('toktaken')
    }
    if (sibling === 'claude-code') {
      const settingsPath = path.join(homeDir, '.claude', 'settings.json')
      if (!existsSync(settingsPath)) return false
      const content = readFileSync(settingsPath, 'utf8')
      return content.includes('toktaken')
    }
    return false
  } catch {
    return false
  }
}

export function shouldSkipDelegatedHarness(
  harnessId: string | undefined,
  mode: OpenClawDelegatedHarnessMode = 'auto',
  isInstalledFn: (sibling: DelegatedSiblingHarness) => boolean = (s) =>
    isSiblingTokTakenHarnessInstalled(s)
): boolean {
  const delegated = resolveDelegatedExternalHarness(harnessId)
  if (!delegated) return false
  if (mode === 'include') return false
  if (mode === 'skip') return true
  return isInstalledFn(delegated)
}

/** Whitelist sanitizers for raw OpenClaw hook inputs. */
export function whitelistAgentContext(raw: unknown): OpenClawWhitelistedAgentContext {
  if (!isRecord(raw)) return {}
  const completedRaw = isRecord(raw.completedTurn) ? raw.completedTurn : undefined
  const completedSessionId = readString(completedRaw?.sessionId)
  const completedEntryId = readString(completedRaw?.entryId)
  const runId = readString(raw.runId)
  const agentId = readString(raw.agentId)
  const sessionKey = readString(raw.sessionKey)
  const sessionId = readString(raw.sessionId)
  const workspaceDir = readString(raw.workspaceDir)
  const modelProviderId = readString(raw.modelProviderId)
  const modelId = readString(raw.modelId)
  const agentHarnessId = readString(raw.agentHarnessId)
  return {
    ...(runId ? { runId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(modelProviderId ? { modelProviderId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(agentHarnessId ? { agentHarnessId } : {}),
    ...(completedSessionId || completedEntryId
      ? {
          completedTurn: {
            ...(completedSessionId ? { sessionId: completedSessionId } : {}),
            ...(completedEntryId ? { entryId: completedEntryId } : {}),
          },
        }
      : {}),
  }
}

export function whitelistModelCallStarted(raw: unknown): OpenClawModelCallStartedEvent {
  if (!isRecord(raw)) return {}
  const runId = readString(raw.runId)
  const callId = readString(raw.callId)
  const sessionKey = readString(raw.sessionKey)
  const sessionId = readString(raw.sessionId)
  const provider = readString(raw.provider)
  const model = readString(raw.model)
  return {
    ...(runId ? { runId } : {}),
    ...(callId ? { callId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  }
}

export function whitelistModelCallEnded(raw: unknown): OpenClawModelCallEndedEvent {
  if (!isRecord(raw)) return {}
  const base = whitelistModelCallStarted(raw)
  const durationMs = readFiniteNumber(raw.durationMs)
  const outcome = raw.outcome === 'completed' || raw.outcome === 'error' ? raw.outcome : undefined
  const errorCategory = readString(raw.errorCategory)
  const failureKind = readString(raw.failureKind)
  const timeToFirstByteMs = readFiniteNumber(raw.timeToFirstByteMs)
  const upstreamRequestIdHash = readString(raw.upstreamRequestIdHash)
  return {
    ...base,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outcome ? { outcome } : {}),
    ...(errorCategory ? { errorCategory } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(timeToFirstByteMs !== undefined ? { timeToFirstByteMs } : {}),
    ...(upstreamRequestIdHash ? { upstreamRequestIdHash } : {}),
  }
}

export function whitelistToolCallEvent(raw: unknown): OpenClawToolCallEvent {
  if (!isRecord(raw)) return {}
  const toolName = readString(raw.toolName)
  const runId = readString(raw.runId)
  const toolCallId = readString(raw.toolCallId)
  const durationMs = readFiniteNumber(raw.durationMs)
  const hasError = raw.error !== undefined && raw.error !== null && raw.error !== ''
  return {
    ...(toolName ? { toolName } : {}),
    ...(runId ? { runId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(hasError ? { hasError: true } : {}),
  }
}

export function whitelistToolContext(raw: unknown): OpenClawToolContext {
  if (!isRecord(raw)) return {}
  const agentId = readString(raw.agentId)
  const sessionKey = readString(raw.sessionKey)
  const sessionId = readString(raw.sessionId)
  const runId = readString(raw.runId)
  const toolName = readString(raw.toolName)
  const toolCallId = readString(raw.toolCallId)
  return {
    ...(agentId ? { agentId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(runId ? { runId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  }
}

export function whitelistSubagentSpawned(raw: unknown): OpenClawSubagentSpawnedEvent {
  if (!isRecord(raw)) return {}
  const runId = readString(raw.runId)
  const childSessionKey = readString(raw.childSessionKey)
  const agentId = readString(raw.agentId)
  const mode = readString(raw.mode)
  const resolvedModel = readString(raw.resolvedModel)
  const resolvedProvider = readString(raw.resolvedProvider)
  return {
    ...(runId ? { runId } : {}),
    ...(childSessionKey ? { childSessionKey } : {}),
    ...(agentId ? { agentId } : {}),
    ...(mode ? { mode } : {}),
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(resolvedProvider ? { resolvedProvider } : {}),
  }
}

export function whitelistSubagentProgress(raw: unknown): OpenClawSubagentProgressEvent {
  if (!isRecord(raw)) return {}
  const phase = raw.phase === 'started' || raw.phase === 'ended' ? raw.phase : undefined
  const runId = readString(raw.runId)
  const childSessionKey = readString(raw.childSessionKey)
  const outcome = readString(raw.outcome)
  return {
    ...(phase ? { phase } : {}),
    ...(runId ? { runId } : {}),
    ...(childSessionKey ? { childSessionKey } : {}),
    ...(outcome ? { outcome } : {}),
  }
}

export function whitelistSubagentEnded(raw: unknown): OpenClawSubagentEndedEvent {
  if (!isRecord(raw)) return {}
  const targetSessionKey = readString(raw.targetSessionKey)
  const targetKind = readString(raw.targetKind)
  const runId = readString(raw.runId)
  const endedAt = readTimestampMs(raw.endedAt)
  const outcome = readString(raw.outcome)
  return {
    ...(targetSessionKey ? { targetSessionKey } : {}),
    ...(targetKind ? { targetKind } : {}),
    ...(runId ? { runId } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(outcome ? { outcome } : {}),
  }
}

export function whitelistSubagentContext(raw: unknown): OpenClawSubagentContext {
  if (!isRecord(raw)) return {}
  const runId = readString(raw.runId)
  const childSessionKey = readString(raw.childSessionKey)
  const requesterSessionKey = readString(raw.requesterSessionKey)
  return {
    ...(runId ? { runId } : {}),
    ...(childSessionKey ? { childSessionKey } : {}),
    ...(requesterSessionKey ? { requesterSessionKey } : {}),
  }
}

export function whitelistLlmOutput(raw: unknown): OpenClawLlmOutputEvent {
  if (!isRecord(raw)) return {}
  const runId = readString(raw.runId)
  const sessionId = readString(raw.sessionId)
  const provider = readString(raw.provider)
  const model = readString(raw.model)
  const resolvedRef = readString(raw.resolvedRef)
  const harnessId = readString(raw.harnessId)
  const reasoningEffort = readString(raw.reasoningEffort)
  return {
    ...(runId ? { runId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(resolvedRef ? { resolvedRef } : {}),
    ...(harnessId ? { harnessId } : {}),
    ...(raw.lastAssistant !== undefined ? { lastAssistant: raw.lastAssistant } : {}),
    ...(raw.usage !== undefined ? { usage: raw.usage } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}

export function whitelistAgentEnd(raw: unknown): OpenClawAgentEndEvent {
  if (!isRecord(raw)) return {}
  const runId = readString(raw.runId)
  const messages = Array.isArray(raw.messages) ? raw.messages : undefined
  const success = typeof raw.success === 'boolean' ? raw.success : undefined
  const durationMs = readFiniteNumber(raw.durationMs)
  const modelIterations = readFiniteNumber(raw.modelIterations)
  const hasError = raw.error !== undefined && raw.error !== null && raw.error !== ''
  return {
    ...(runId ? { runId } : {}),
    ...(messages ? { messages } : {}),
    ...(success !== undefined ? { success } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(modelIterations !== undefined ? { modelIterations } : {}),
    ...(hasError ? { hasError: true } : {}),
  }
}

export function whitelistSessionEvent(raw: unknown): OpenClawSessionEvent {
  if (!isRecord(raw)) return {}
  const sessionId = readString(raw.sessionId)
  const sessionKey = readString(raw.sessionKey)
  const reason = readString(raw.reason)
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(reason ? { reason } : {}),
  }
}

export function whitelistRunStopped(raw: unknown): OpenClawRunStoppedEvent {
  if (!isRecord(raw)) return {}
  const source = readString(raw.source)
  const runIds = Array.isArray(raw.runIds)
    ? raw.runIds.map((entry) => readString(entry)).filter((v): v is string => Boolean(v))
    : undefined
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions
        .filter(isRecord)
        .map((entry) => {
          const agentId = readString(entry.agentId)
          const sessionKey = readString(entry.sessionKey)
          return {
            ...(agentId ? { agentId } : {}),
            ...(sessionKey ? { sessionKey } : {}),
          }
        })
    : undefined
  return {
    ...(source ? { source } : {}),
    ...(sessions ? { sessions } : {}),
    ...(runIds ? { runIds } : {}),
  }
}
