import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  isAllowedTelemetryTag,
  TELEMETRY_IDENTITY_TAG_DOMAINS,
  isTelemetryTiming,
} from '@toktaken/shared'
import type {
  CacheWriteTier,
  TelemetryRequestInput,
  TelemetryTurnIngestInput,
} from '@toktaken/shared'
import { canonicalProjectKey, normalizeProjectKey } from './project-mask.js'

// Used only for the sync dry-run estimate of requests beyond the previous limit.
export const LEGACY_TURN_REQUEST_LIMIT = 500

const EFFORT_SUFFIXES = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

export interface NormalizedModelInfo {
  model: string
  provider?: string
  reasoningEffort?: string
}

/**
 * Splits trailing reasoning effort suffixes (e.g. "gemini-4-neon-high" -> model "gemini-4-neon", effort "high")
 * and infers canonical provider name when not explicitly provided.
 */
export function normalizeModelIdentifier(
  rawModel: string,
  explicitProvider?: string,
  explicitEffort?: string
): NormalizedModelInfo {
  let cleaned = rawModel.trim()
  if (!cleaned) {
    cleaned = 'unknown'
  }

  let provider = explicitProvider?.trim().toLowerCase() || undefined
  const slashIndex = cleaned.indexOf('/')
  if (slashIndex > 0) {
    const prefix = cleaned.slice(0, slashIndex).trim().toLowerCase()
    const rest = cleaned.slice(slashIndex + 1).trim()
    if (rest) {
      if (!provider && isKnownProviderPrefix(prefix)) {
        provider = normalizeProviderAlias(prefix)
      }
      cleaned = rest
    }
  }

  let reasoningEffort = explicitEffort?.trim().toLowerCase() || undefined

  const parenMatch = /^(.*?)\s*\((none|low|medium|high|xhigh|max)\)$/i.exec(cleaned)
  if (parenMatch?.[1] && parenMatch[2]) {
    cleaned = parenMatch[1].trim()
    if (!reasoningEffort) {
      reasoningEffort = parenMatch[2].toLowerCase()
    }
  } else {
    const dashIndex = cleaned.lastIndexOf('-')
    if (dashIndex > 0) {
      const candidate = cleaned.slice(dashIndex + 1).toLowerCase()
      const base = cleaned.slice(0, dashIndex)
      if (EFFORT_SUFFIXES.has(candidate) && base.length >= 3) {
        cleaned = base
        if (!reasoningEffort) {
          reasoningEffort = candidate
        }
      }
    }
  }

  if (!provider) {
    provider = inferProviderFromModel(cleaned)
  }

  return {
    model: truncateString(cleaned, 128),
    ...(provider ? { provider: truncateString(provider, 64) } : {}),
    ...(reasoningEffort ? { reasoningEffort: truncateString(reasoningEffort, 32) } : {}),
  }
}

export function inferProviderFromModel(model: string): string | undefined {
  const lower = model.trim().toLowerCase()
  if (!lower) return undefined
  if (lower.startsWith('gemini') || lower.startsWith('gemma')) return 'google'
  if (lower.startsWith('claude')) return 'anthropic'
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.startsWith('codex')
  ) {
    return 'openai'
  }
  if (lower.startsWith('deepseek')) return 'deepseek'
  if (lower.startsWith('qwen')) return 'alibaba'
  if (lower.startsWith('kimi') || lower.startsWith('moonshot')) return 'moonshot'
  if (lower.startsWith('glm')) return 'zhipu'
  if (lower.startsWith('minimax')) return 'minimax'
  return undefined
}

function isKnownProviderPrefix(prefix: string): boolean {
  return [
    'google',
    'vertex',
    'anthropic',
    'openai',
    'deepseek',
    'openrouter',
    'bedrock',
    'azure',
    'xai',
    'mistral',
    'moonshot',
    'qwen',
  ].includes(prefix)
}

function normalizeProviderAlias(prefix: string): string {
  if (prefix === 'vertex') return 'google'
  return prefix
}

/**
 * Resolves a human-friendly, stable projectKey from a workspace path or cwd.
 * Prefers the git repository root folder name (or origin repo slug) and falls back to directory basename.
 */
export function resolveProjectKey(
  workspacePaths?: readonly string[],
  cwd?: string
): string | undefined {
  const candidates = [...(workspacePaths ?? []), ...(cwd ? [cwd] : [])]
    .map((entry) => normalizeFsPath(entry))
    .filter((entry): entry is string => Boolean(entry))

  for (const candidate of candidates) {
    const gitRoot = findGitRoot(candidate)
    if (gitRoot) {
      const key = canonicalProjectKey(readGitOrigin(gitRoot), path.basename(gitRoot))
      if (key) return key
    }
  }

  for (const candidate of candidates) {
    const base = path.basename(candidate)
    if (base && base !== '/' && base !== '.' && base !== 'tmp') {
      return canonicalProjectKey(null, null, base) ?? undefined
    }
  }

  const first = candidates[0]
  if (!first) return undefined
  const fallback = path.basename(first)
  return canonicalProjectKey(null, null, fallback) ?? undefined
}

function normalizeFsPath(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname)
    } catch {
      return null
    }
  }
  return path.resolve(trimmed)
}

function findGitRoot(startDir: string): string | null {
  let current = startDir
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(path.join(current, '.git'))) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function readGitOrigin(gitRoot: string): string | null {
  try {
    const gitMarker = path.join(gitRoot, '.git')
    let gitDir = gitMarker
    if (existsSync(gitMarker)) {
      try {
        const content = readFileSync(gitMarker, 'utf8')
        const match = /^gitdir:\s*(.+)$/m.exec(content)
        if (match?.[1]) {
          gitDir = path.resolve(gitRoot, match[1].trim())
        }
      } catch {
        // `.git` is a directory, not a file.
      }
    }
    const common = path.join(gitDir, 'commondir')
    if (existsSync(common)) gitDir = path.resolve(gitDir, readFileSync(common, 'utf8').trim())
    const configPath = path.join(gitDir, 'config')
    if (!existsSync(configPath)) return null
    const raw = readFileSync(configPath, 'utf8')
    const originSection = /\[remote "origin"\]([\s\S]*?)(?:\n\[|$)/.exec(raw)
    const urlMatch = originSection?.[1] ? /^\s*url\s*=\s*(.+)$/m.exec(originSection[1]) : null
    const remoteUrl = urlMatch?.[1]?.trim()
    if (!remoteUrl) return null

    return remoteUrl
  } catch {
    return null
  }
}

function description(value: string | undefined, maxLength: number): string {
  return truncateString(value?.replaceAll('\0', '').trim() ?? '', maxLength)
}

function normalizeIdentifier(value: string | undefined): string {
  if (typeof value !== 'string') return ''
  return value.includes('\0') ? value : value.trim()
}

export function sanitizedTurnIdentity(input: TelemetryTurnIngestInput) {
  const sessionId = normalizeIdentifier(input.sessionId) || 'unknown-session'
  const turnId = normalizeIdentifier(input.turnId) || `${sessionId}:turn`
  const harness = description(input.harness, 64) || 'unknown'
  return { sessionId, turnId, harness }
}

/**
 * Ensures a turn payload strictly obeys TokTaken's `ingestTurnValidator` and
 * `TelemetryIngestService` invariants (non-negative integers, reasoningTokens <= outputTokens,
 * valid ISO-8601 timestamps, field length bounds, deduplicated requestIds).
 */
export function sanitizeTurnPayload(input: TelemetryTurnIngestInput): TelemetryTurnIngestInput {
  const { sessionId, turnId, harness } = sanitizedTurnIdentity(input)
  const harnessVersion = description(input.harnessVersion, 64)
  const projectKey = normalizeProjectKey(input.projectKey)
  const endedAt = toValidIsoTimestamp(input.endedAt) ?? new Date().toISOString()
  const startedAt = input.startedAt ? toValidIsoTimestamp(input.startedAt) : undefined
  const durationMs = normalizedTiming(input.durationMs) ?? 0

  const seenRequestIds = new Set<string>()
  const requests: TelemetryRequestInput[] = []

  for (const [index, rawReq] of input.requests.entries()) {
    const sequence =
      rawReq.sequence !== undefined && rawReq.sequence <= 2_147_483_647
        ? toNonNegativeInt(rawReq.sequence)
        : index
    const rawRequestId = normalizeIdentifier(rawReq.requestId)
    const baseRequestId = rawRequestId ? rawRequestId : `${turnId}:${sequence}`
    let requestId = baseRequestId
    let dedupAttempt = 0
    while (seenRequestIds.has(requestId)) {
      dedupAttempt += 1
      const suffix = dedupAttempt === 1 ? `:${index}` : `:${index}:${dedupAttempt}`
      requestId = `${baseRequestId}${suffix}`
    }
    seenRequestIds.add(requestId)

    const inputTokens = toNonNegativeInt(rawReq.usage.inputTokens)
    const outputTokens = toNonNegativeInt(rawReq.usage.outputTokens)
    const cacheReadTokens =
      rawReq.usage.cacheReadTokens !== undefined
        ? toNonNegativeInt(rawReq.usage.cacheReadTokens)
        : undefined
    const rawReasoning =
      rawReq.usage.reasoningTokens !== undefined
        ? toNonNegativeInt(rawReq.usage.reasoningTokens)
        : undefined
    const reasoningTokens =
      rawReasoning !== undefined ? Math.min(rawReasoning, outputTokens) : undefined

    const cacheWriteTiers = sanitizeCacheWriteTiers(rawReq.usage.cacheWriteTiers)
    const tierSum = (cacheWriteTiers ?? []).reduce((sum, item) => sum + item.tokens, 0)
    const rawCacheWrite =
      rawReq.usage.cacheWriteTokens !== undefined
        ? toNonNegativeInt(rawReq.usage.cacheWriteTokens)
        : undefined
    const cacheWriteTokens =
      rawCacheWrite !== undefined ? Math.max(rawCacheWrite, tierSum) : undefined

    const reqStartedAt = rawReq.startedAt ? toValidIsoTimestamp(rawReq.startedAt) : undefined
    const ttftMs = rawReq.ttftMs === undefined ? undefined : normalizedTiming(rawReq.ttftMs)

    const provider = description(rawReq.provider, 64)
    const subagentRole =
      rawReq.subagentRole && isAllowedTelemetryTag('agent', rawReq.subagentRole)
        ? rawReq.subagentRole
        : undefined
    const reasoningEffort = description(rawReq.reasoningEffort, 32).toLowerCase()
    const errorCode = description(rawReq.errorCode, 64)
    const reqTags = sanitizeTags(rawReq.tags)
    const normalizedReq: TelemetryRequestInput = {
      requestId,
      sequence,
      model: description(rawReq.model, 128) || 'unknown',
      type: rawReq.type,
      durationMs: normalizedTiming(rawReq.durationMs) ?? 0,
      usage: {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(cacheWriteTiers && cacheWriteTiers.length > 0 ? { cacheWriteTiers } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      },
      ...(provider ? { provider } : {}),
      ...(subagentRole ? { subagentRole } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(rawReq.status ? { status: rawReq.status } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(rawReq.httpStatus !== undefined &&
      Number.isInteger(rawReq.httpStatus) &&
      rawReq.httpStatus >= 100 &&
      rawReq.httpStatus <= 599
        ? { httpStatus: rawReq.httpStatus }
        : {}),
      ...(rawReq.stopReason ? { stopReason: rawReq.stopReason } : {}),
      ...(rawReq.streaming !== undefined ? { streaming: rawReq.streaming } : {}),
      ...(reqStartedAt ? { startedAt: reqStartedAt } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(reqTags ? { tags: reqTags } : {}),
    }

    requests.push(normalizedReq)
  }

  const turnTags = sanitizeTags(input.tags)
  const rawParentTurnId = normalizeIdentifier(input.parentTurnId)
  return {
    ...(input.identityVersion === 2
      ? { identityVersion: 2, ...(input.projectId ? { projectId: input.projectId } : {}) }
      : {}),
    sessionId,
    turnId,
    harness,
    endedAt,
    durationMs,
    ...(input.durationSource
      ? { durationSource: durationMs ? input.durationSource : 'unknown' }
      : {}),
    requests,
    ...(rawParentTurnId ? { parentTurnId: rawParentTurnId } : {}),
    ...(harnessVersion ? { harnessVersion } : {}),
    ...(projectKey ? { projectKey } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(turnTags ? { tags: turnTags } : {}),
  }
}

function normalizedTiming(value: number | null): number | null {
  if (value === null || value < 0) return null
  const rounded = Math.round(value)
  return isTelemetryTiming(rounded) ? rounded : null
}

function sanitizeCacheWriteTiers(tiers?: readonly CacheWriteTier[]): CacheWriteTier[] | undefined {
  if (!tiers || tiers.length === 0) return undefined
  const byTtl = new Map<number, number>()
  for (const tier of tiers) {
    const ttlSeconds = Math.round(tier.ttlSeconds)
    const tokens = toNonNegativeInt(tier.tokens)
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || tokens <= 0) continue
    byTtl.set(ttlSeconds, (byTtl.get(ttlSeconds) ?? 0) + tokens)
  }
  const result = Array.from(byTtl.entries())
    .slice(0, 16)
    .map(([ttlSeconds, tokens]) => ({ ttlSeconds, tokens }))
  return result.length > 0 ? result : undefined
}

export function isSafeWireTag(key: string, value: string): boolean {
  return isAllowedTelemetryTag(key, value) && !/^(?:[./~]|.*:\/\/)/.test(value)
}

function sanitizeTags(tags?: Record<string, string>): Record<string, string> | undefined {
  if (!tags) return undefined
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(tags)) {
    if (
      typeof value === 'string' &&
      (Object.hasOwn(TELEMETRY_IDENTITY_TAG_DOMAINS, key) || isSafeWireTag(key, value))
    )
      cleaned[key] = value
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined
}

export function toNonNegativeInt(value: number | undefined | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.round(value)
}

export function toValidIsoTimestamp(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return undefined
  return new Date(parsed).toISOString()
}

export function truncateString(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength)
}
