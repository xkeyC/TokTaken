import {
  identityVersion,
  isWireId,
  TELEMETRY_IDENTITY_TAG_DOMAINS,
  type TelemetryRealtimeIngestInput,
  type TelemetryTurnIngestInput,
  type WireId,
} from '@toktaken/shared'
import { pathsForUpstream, validLocalId, validMode } from './config.js'
import { deriveRequestWireId, deriveWireId, type WireIdResult } from './identity.js'
import { loadOrCreateMaskKey } from './mask-key.js'
import { isSafeWireTag, sanitizeTurnPayload } from './normalizer.js'
import { ProjectLabelStore } from './project-label-store.js'
import { maskProjectLabel, normalizeProjectKey } from './project-mask.js'
import type { ReporterLogger, ResolvedReporterConfig, ResolvedUpstreamConfig } from './types.js'

export type LocalPulse = TelemetryRealtimeIngestInput & { sessionId: string }
export type RoutedPulse = TelemetryRealtimeIngestInput & { upstreamId: string; identityVersion: 2 }
type Failure = Extract<WireIdResult, { ok: false }>
type Tags = Record<string, string>

function maskTags(tags: Tags | undefined, key: Uint8Array): Failure | undefined {
  if (!tags) return
  for (const [name, value] of Object.entries(tags)) {
    if (!Object.hasOwn(TELEMETRY_IDENTITY_TAG_DOMAINS, name)) continue
    const domain =
      TELEMETRY_IDENTITY_TAG_DOMAINS[name as keyof typeof TELEMETRY_IDENTITY_TAG_DOMAINS]
    const result = deriveWireId(key, domain, value.trim())
    if (!result.ok) return result
    tags[name] = result.wireId
  }
}

export async function upstreamMaskKey(upstream: ResolvedUpstreamConfig): Promise<Uint8Array> {
  const paths = pathsForUpstream(upstream)
  if (!paths || !validLocalId(upstream.localId)) throw new Error('Missing local upstream identity')
  return loadOrCreateMaskKey(upstream.localId, { env: { TOKTAKEN_CONFIG_DIR: paths.configDir } })
}

/** The sole raw -> wire boundary. Normalize statistics and finish logical IDs before hashing. */
export function transformTurnToV2(
  input: TelemetryTurnIngestInput,
  key: Uint8Array,
  mode: 'partial' | 'full' = 'partial',
  onDrop?: (reason: Failure['reason']) => void
): { ok: true; payload: TelemetryTurnIngestInput; projectLabel?: string | null } | Failure {
  if (
    input.identityVersion !== undefined ||
    typeof input.sessionId !== 'string' ||
    typeof input.turnId !== 'string' ||
    !input.sessionId.trim() ||
    !input.turnId.trim() ||
    (input.parentTurnId !== undefined &&
      (typeof input.parentTurnId !== 'string' || !input.parentTurnId.trim()))
  )
    return { ok: false, reason: 'invalid_id' }
  const { projectKey, ...payload } = sanitizeTurnPayload(input)
  const rawSession = payload.sessionId
  const session = deriveWireId(key, 'session', rawSession)
  const turn = deriveWireId(key, 'turn', payload.turnId)
  if (!session.ok) return session
  if (!turn.ok) return turn
  if (payload.parentTurnId) {
    const parent = deriveWireId(key, 'turn', payload.parentTurnId)
    if (!parent.ok) return parent
    payload.parentTurnId = parent.wireId
  }
  const tagError = maskTags(payload.tags, key)
  if (tagError) return tagError
  const requests = []
  let failure: Failure | undefined
  for (const [i, request] of payload.requests.entries()) {
    const raw = input.requests[i]?.requestId
    const id =
      raw !== undefined && (typeof raw !== 'string' || !raw.trim())
        ? ({ ok: false, reason: 'invalid_id' } as const)
        : deriveRequestWireId(key, rawSession, request.requestId!)
    const invalid = !id.ok ? id : maskTags(request.tags, key)
    if (invalid) {
      failure = invalid
      onDrop?.(invalid.reason)
      continue
    }
    if (id.ok) requests.push({ ...request, requestId: id.wireId })
  }
  if (!requests.length) return failure ?? { ok: false, reason: 'invalid_id' }
  const project = projectKey ? deriveWireId(key, 'project', projectKey) : undefined
  if (project && !project.ok) return project
  return {
    ok: true,
    payload: {
      ...payload,
      requests,
      identityVersion,
      sessionId: session.wireId,
      turnId: turn.wireId,
      ...(project ? { projectId: project.wireId } : {}),
    },
    ...(project ? { projectLabel: mode === 'partial' ? maskProjectLabel(projectKey) : null } : {}),
  }
}

// Enforce a closed V2 shape even when reloading queue files or using the transport directly.
const turnFields = new Set([
  'identityVersion',
  'sessionId',
  'turnId',
  'parentTurnId',
  'harness',
  'harnessVersion',
  'projectId',
  'status',
  'startedAt',
  'endedAt',
  'durationMs',
  'durationSource',
  'requests',
  'tags',
])
const requestFields = new Set([
  'requestId',
  'sequence',
  'model',
  'provider',
  'type',
  'subagentRole',
  'reasoningEffort',
  'status',
  'errorCode',
  'httpStatus',
  'stopReason',
  'streaming',
  'startedAt',
  'ttftMs',
  'durationMs',
  'usage',
  'tags',
])
const usageFields = new Set([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'cacheWriteTiers',
  'reasoningTokens',
])
const pulseFields = new Set(['identityVersion', 'harness', 'projectId', 'requests'])
const pulseItemFields = new Set([
  'requestId',
  'model',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'occurredAt',
])

function containsOnly(input: object, fields: Set<string>) {
  return input && typeof input === 'object' && Object.keys(input).every((key) => fields.has(key))
}

export function isWireTurn(turn: TelemetryTurnIngestInput): boolean {
  const safeTags = (tags?: Tags) =>
    tags === undefined ||
    (tags !== null &&
      typeof tags === 'object' &&
      !Array.isArray(tags) &&
      Object.entries(tags).every(([k, v]) => isSafeWireTag(k, v)))
  return (
    turn?.identityVersion === identityVersion &&
    containsOnly(turn, turnFields) &&
    isWireId(turn.sessionId) &&
    isWireId(turn.turnId) &&
    (turn.parentTurnId === undefined || isWireId(turn.parentTurnId)) &&
    (turn.projectId === undefined || isWireId(turn.projectId)) &&
    safeTags(turn.tags) &&
    Array.isArray(turn.requests) &&
    turn.requests.length > 0 &&
    turn.requests.every(
      (req) =>
        isWireId(req?.requestId) &&
        safeTags(req.tags) &&
        containsOnly(req, requestFields) &&
        containsOnly(req.usage, usageFields) &&
        (req.usage.cacheWriteTiers === undefined ||
          (Array.isArray(req.usage.cacheWriteTiers) &&
            req.usage.cacheWriteTiers.every(
              (tier) => tier && Object.keys(tier).every((k) => k === 'tokens' || k === 'ttlSeconds')
            )))
    ) &&
    new Set(turn.requests.map((req) => req.requestId)).size === turn.requests.length
  )
}

export function transformPulseToV2(
  input: LocalPulse,
  key: Uint8Array,
  onDrop?: (reason: Failure['reason']) => void
): (TelemetryRealtimeIngestInput & { identityVersion: 2; projectId?: WireId }) | null {
  if (input.identityVersion !== undefined) return null
  if (typeof input.sessionId !== 'string' || !input.sessionId.trim()) {
    onDrop?.('invalid_id')
    return null
  }
  const slug = normalizeProjectKey(input.projectKey)
  const project = slug ? deriveWireId(key, 'project', slug) : undefined
  if (project && !project.ok) {
    onDrop?.(project.reason)
    return null
  }
  const requests = []
  for (const item of input.requests) {
    const result = deriveRequestWireId(
      key,
      input.sessionId.trim(),
      typeof item.requestId === 'string' ? item.requestId.trim() : ''
    )
    if (!result.ok) {
      onDrop?.(result.reason)
      continue
    }
    const { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, occurredAt } = item
    requests.push({
      requestId: result.wireId,
      model,
      inputTokens,
      outputTokens,
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(occurredAt !== undefined ? { occurredAt } : {}),
    })
  }
  return requests.length
    ? {
        identityVersion,
        ...(input.harness ? { harness: input.harness } : {}),
        ...(project ? { projectId: project.wireId } : {}),
        requests,
      }
    : null
}

/** Only routed wire payloads may cross the relay socket. Never split a composite ID to recover S. */
export async function prepareRealtime(
  config: ResolvedReporterConfig,
  pulses: readonly LocalPulse[],
  logger?: ReporterLogger
): Promise<RoutedPulse[]> {
  if (config.disabled || !pulses.length) return []
  const batches: RoutedPulse[] = []
  for (const upstream of config.upstreams) {
    if (
      !upstream.enabled ||
      !validLocalId(upstream.localId) ||
      !validMode(upstream.projectNameMode)
    )
      continue
    try {
      const key = await upstreamMaskKey(upstream)
      const desired = new Map<WireId, string | null>()
      for (const pulse of pulses) {
        const payload = transformPulseToV2(pulse, key, (reason) =>
          logger?.warn('Dropped pulse', { reason })
        )
        if (payload) batches.push({ ...payload, upstreamId: upstream.localId })
        if (payload?.projectId)
          desired.set(
            payload.projectId,
            upstream.projectNameMode === 'partial' ? maskProjectLabel(pulse.projectKey) : null
          )
      }
      const paths = pathsForUpstream(upstream)
      if (paths && desired.size)
        await new ProjectLabelStore(paths.stateDir)
          .stage(upstream, desired)
          .catch(() => logger?.warn('Could not stage project labels'))
    } catch {
      logger?.warn('Local telemetry privacy key unavailable')
    }
  }
  return batches
}

export function isWirePulse(input: TelemetryRealtimeIngestInput): boolean {
  return (
    input?.identityVersion === identityVersion &&
    containsOnly(input, pulseFields) &&
    (input.projectId === undefined || isWireId(input.projectId)) &&
    Array.isArray(input.requests) &&
    input.requests.every((item) => isWireId(item?.requestId) && containsOnly(item, pulseItemFields))
  )
}

export function requireWireTurn(turn: TelemetryTurnIngestInput) {
  if (!isWireTurn(turn)) throw new Error('Invalid V2 telemetry payload')
}
