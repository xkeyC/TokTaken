import { inject } from '@adonisjs/core'
import logger from '@adonisjs/core/services/logger'
import { identityVersion, isTelemetryTiming, isWireId } from '@toktaken/shared'
import type {
  WireId,
  NormalizedTokenUsage,
  RequestTokenUsageInput,
  TelemetryRealtimeIngestInput,
  TelemetryRequestRecord,
  TelemetryTurnBatchIngestInput,
  TelemetryTurnBatchIngestResponse,
  TelemetryTurnIngestInput,
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import {
  ClientUpgradeRequiredException,
  TelemetryPayloadValidationException,
} from '#exceptions/telemetry_exception'
import ProjectRepository from '#repositories/project_repository'
import { aggregateTurn } from '#telemetry/aggregate_turn'
import ModelPricingService from '#services/model_pricing_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Application service responsible for validating, normalizing, pricing, aggregating, and
 * persisting turn-level LLM token telemetry batches reported by registered devices.
 *
 * The telemetry driver reports committed requests for realtime reconciliation.
 * Project ownership is recorded separately in the control plane.
 */
@inject()
export default class TelemetryIngestService {
  constructor(
    private readonly telemetryStore: TelemetryStoreContract,
    private readonly modelPricingService: ModelPricingService,
    private readonly realtimeStore: RealtimeTelemetryStoreContract,
    private readonly projects: ProjectRepository
  ) {}

  ingestRealtime(
    input: TelemetryRealtimeIngestInput,
    deviceContext: AuthenticatedDeviceContext
  ): number {
    if (input.identityVersion !== identityVersion) throw new ClientUpgradeRequiredException()
    return this.realtimeStore.ingestRealtime(input, deviceContext)
  }

  async ingestTurn(
    input: TelemetryTurnIngestInput,
    deviceContext: AuthenticatedDeviceContext
  ): Promise<TelemetryTurnIngestResponse> {
    const batch = await this.ingestTurnBatch({ turns: [input] }, deviceContext)
    return batch.results[0]!
  }

  async ingestTurnBatch(
    input: TelemetryTurnBatchIngestInput,
    deviceContext: AuthenticatedDeviceContext
  ): Promise<TelemetryTurnBatchIngestResponse> {
    const ingestedAt = new Date().toISOString()
    const records = input.turns.map((turn) =>
      this.buildTurnIngestRecord(turn, deviceContext, ingestedAt)
    )
    let committed: TelemetryTurnIngestRecord[] | undefined
    const response = await this.telemetryStore.ingestTurnBatch(records, (accepted) => {
      committed = accepted
    })
    const acceptedRecords =
      committed ?? records.filter((_, index) => !response.results[index]?.duplicate)
    if (acceptedRecords.length > 0) {
      this.realtimeStore.syncFromTurnRecords(acceptedRecords)
      const projectIds = acceptedRecords.map(({ turn }) => turn.projectId).filter(isWireId)
      // Facts are committed. A temporary directory outage must not reject usage or its pulse.
      if (projectIds.length) {
        try {
          await this.projects.observe(deviceContext, projectIds)
        } catch {
          logger.warn(
            { deviceId: deviceContext.deviceId },
            'Project directory unavailable after ingest'
          )
        }
      }
    }
    return response
  }

  buildTurnIngestRecord(
    input: TelemetryTurnIngestInput,
    deviceContext: AuthenticatedDeviceContext,
    ingestedAt: string
  ): TelemetryTurnIngestRecord {
    if (input.identityVersion !== identityVersion) throw new ClientUpgradeRequiredException()
    const endedAt = parseIsoTimestamp(input.endedAt, 'endedAt')
    const turnStartedAt = input.startedAt ? parseIsoTimestamp(input.startedAt, 'startedAt') : null

    const harness = input.harness.trim()
    const harnessVersion = normalizeOptionalString(input.harnessVersion)
    const projectId = (input.projectId ?? null) as WireId | null
    const parentTurnId = normalizeOptionalString(input.parentTurnId)

    const invalidTurnDuration = !isTelemetryTiming(input.durationMs)
    let invalidRequestDurations = 0
    let invalidTtfts = 0
    const seenRequestIds = new Set<string>()
    const normalizedRequests: TelemetryRequestRecord[] = []

    for (const [index, req] of input.requests.entries()) {
      const sequence = req.sequence ?? index
      const requestId = req.requestId
      if (!isWireId(requestId)) {
        throw new TelemetryPayloadValidationException(
          `requests[${index}].requestId must be a wire ID.`
        )
      }

      if (seenRequestIds.has(requestId)) {
        throw new TelemetryPayloadValidationException(
          `requests[${index}].requestId duplicates an earlier request in this turn.`
        )
      }
      seenRequestIds.add(requestId)

      const requestStartedAt = req.startedAt
        ? parseIsoTimestamp(req.startedAt, `requests[${index}].startedAt`)
        : null
      const durationMs = isTelemetryTiming(req.durationMs) ? req.durationMs : 0
      const ttftMs = isTelemetryTiming(req.ttftMs) ? req.ttftMs : null
      if (durationMs !== req.durationMs) invalidRequestDurations++
      if (req.ttftMs !== null && req.ttftMs !== undefined && ttftMs === null) invalidTtfts++
      const requestOccurredAt = requestStartedAt
        ? new Date(Date.parse(requestStartedAt) + durationMs).toISOString()
        : endedAt

      const model = req.model.trim()
      const normalizedUsage = normalizeRequestUsage(req.usage, index)
      const { costNanoUsd, cacheSavingsNanoUsd } = this.modelPricingService.estimateUsageCostNano(
        model,
        normalizedUsage
      )
      const requestStatus = req.status ?? 'ok'
      normalizedRequests.push({
        occurredAt: requestOccurredAt,
        ingestedAt,
        deviceId: deviceContext.deviceId,
        ownerUserId: deviceContext.ownerUserId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        requestId,
        sequence,
        harness,
        harnessVersion,
        projectId,
        provider: normalizeOptionalString(req.provider),
        model,
        type: req.type,
        subagentRole: normalizeOptionalString(req.subagentRole),
        reasoningEffort: normalizeReasoningEffort(req.reasoningEffort),
        status: requestStatus,
        errorCode: normalizeOptionalString(req.errorCode),
        httpStatus: req.httpStatus ?? null,
        stopReason: req.stopReason ?? null,
        streaming: req.streaming ?? null,
        startedAt: requestStartedAt,
        ttftMs,
        durationMs,
        usage: normalizedUsage,
        costNanoUsd,
        cacheSavingsNanoUsd,
        tags: req.tags ? { ...req.tags } : null,
      })
    }

    if (invalidTurnDuration || invalidRequestDurations || invalidTtfts) {
      logger.warn(
        {
          event: 'telemetry.timing_degraded',
          deviceId: deviceContext.deviceId,
          invalidTurnDuration,
          invalidRequestDurations,
          invalidTtfts,
        },
        'Discarded invalid telemetry timings'
      )
    }

    const turnRecord = aggregateTurn(
      {
        occurredAt: endedAt,
        ingestedAt,
        deviceId: deviceContext.deviceId,
        ownerUserId: deviceContext.ownerUserId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        parentTurnId,
        harness,
        harnessVersion,
        projectId,
        status: input.status ?? 'completed',
        startedAt: turnStartedAt,
        endedAt,
        durationMs: invalidTurnDuration ? 0 : input.durationMs,
        durationSource:
          invalidTurnDuration || (input.durationMs === 0 && input.durationSource)
            ? 'unknown'
            : (input.durationSource ?? null),
        tags: input.tags ? { ...input.tags } : null,
      },
      normalizedRequests
    )

    return {
      turn: turnRecord,
      requests: normalizedRequests,
    }
  }
}

function normalizeRequestUsage(usage: RequestTokenUsageInput, index: number): NormalizedTokenUsage {
  const inputTokens = usage.inputTokens
  const outputTokens = usage.outputTokens
  const cacheReadTokens = usage.cacheReadTokens ?? 0
  const reasoningTokens = usage.reasoningTokens ?? 0

  if (reasoningTokens > outputTokens) {
    throw new TelemetryPayloadValidationException(
      `requests[${index}].usage reasoningTokens cannot exceed outputTokens.`
    )
  }

  const seenTtls = new Set<number>()
  const cacheWriteByTtl: Record<string, number> = {}
  let tierSum = 0

  for (const tier of usage.cacheWriteTiers ?? []) {
    if (seenTtls.has(tier.ttlSeconds)) {
      throw new TelemetryPayloadValidationException(
        `requests[${index}].usage contains duplicate cacheWriteTiers ttlSeconds.`
      )
    }
    seenTtls.add(tier.ttlSeconds)
    tierSum += tier.tokens
    if (tier.tokens > 0) {
      cacheWriteByTtl[String(tier.ttlSeconds)] = tier.tokens
    }
  }

  let cacheWriteTokens: number
  if (usage.cacheWriteTokens === undefined) {
    cacheWriteTokens = tierSum
  } else {
    if (tierSum > usage.cacheWriteTokens) {
      throw new TelemetryPayloadValidationException(
        `requests[${index}].usage cacheWriteTiers sum exceeds cacheWriteTokens.`
      )
    }
    cacheWriteTokens = usage.cacheWriteTokens
  }

  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWriteByTtl,
    reasoningTokens,
    totalTokens,
  }
}

function parseIsoTimestamp(rawValue: string, fieldName: string): string {
  const trimmed = rawValue.trim()
  if (!ISO_TIMESTAMP_PATTERN.test(trimmed)) {
    throw new TelemetryPayloadValidationException(
      `Field "${fieldName}" must be a valid ISO-8601 timestamp with timezone offset.`
    )
  }

  const parsedMs = Date.parse(trimmed)
  if (Number.isNaN(parsedMs)) {
    throw new TelemetryPayloadValidationException(
      `Field "${fieldName}" could not be parsed as a valid timestamp.`
    )
  }

  return new Date(parsedMs).toISOString()
}

function normalizeOptionalString(value: string | undefined): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeReasoningEffort(value: string | undefined): string | null {
  const normalized = normalizeOptionalString(value)
  return normalized ? normalized.toLowerCase() : null
}
