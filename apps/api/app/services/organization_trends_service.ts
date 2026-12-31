import { inject } from '@adonisjs/core'
import { LOW_CONFIDENCE_TURN_CAP_MS } from '@toktaken/shared'
import {
  ORGANIZATION_TRENDS_BUCKET_DAYS,
  ORGANIZATION_TRENDS_WEEK_COUNT,
  type OrganizationTrendsQueryParams,
  type OrganizationTrendsResponse,
  type OrganizationTrendsStackedPoint,
  type OrganizationTrendsStackedSegment,
  type OrganizationTrendsStackedSeries,
  type OrganizationTrendsStackedSeriesItem,
  type OrganizationTrendsSummary,
  type OrganizationTrendsWeeklyPoint,
  type TelemetryFilter,
  type TelemetryTimeRange,
  type TelemetryTimeSeriesPoint,
} from '@toktaken/shared'
import { OrganizationNotFoundException } from '#exceptions/organization_exception'
import OrganizationRepository from '#repositories/organization_repository'
import {
  STACKED_SERIES_OTHER_KEY,
  STACKED_SERIES_OTHER_LABEL,
  STACKED_SERIES_TOP_COUNT,
} from '#services/public_leaderboard_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

const DAY_MS = 24 * 60 * 60 * 1000
const TOTAL_WINDOW_DAYS = ORGANIZATION_TRENDS_WEEK_COUNT * ORGANIZATION_TRENDS_BUCKET_DAYS
const BUCKET_SPAN_MS = ORGANIZATION_TRENDS_BUCKET_DAYS * DAY_MS
export const MAX_TRENDS_TURN_DURATION_MS = LOW_CONFIDENCE_TURN_CAP_MS

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  max: 'Max',
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
  none: '无思考',
}

export interface OrganizationTrendsBucketSlot {
  index: number
  bucketStartMs: number
  bucketEndMs: number
  bucketStart: string
  bucketEnd: string
  startDate: string
  endDate: string
}

export interface ResolvedOrganizationTrendsWindow {
  generatedAt: string
  tzOffsetMinutes: number
  startMs: number
  endMs: number
  timeRange: TelemetryTimeRange
  buckets: OrganizationTrendsBucketSlot[]
  resolveWeekIndex: (bucketStartIsoOrMs: string | number) => number
}

export function normalizeTrendsTzOffsetMinutes(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-720, Math.min(840, Math.trunc(value)))
}

export function formatLocalDate(utcMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(utcMs + tzOffsetMinutes * 60_000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function formatReasoningEffortLabel(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed) return rawKey
  return REASONING_EFFORT_LABELS[trimmed.toLowerCase()] ?? trimmed
}

function roundUsd4(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 10_000) / 10_000
}

function clampedRateOrZero(numerator: number, denominator: number): number {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0 ||
    numerator <= 0
  ) {
    return 0
  }
  return Math.min(1, Math.max(0, numerator / denominator))
}

function clampedRateOrNull(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return null
  }
  if (!Number.isFinite(numerator) || numerator <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, numerator / denominator))
}

/**
 * Resolves trailing 52 rolling 7-day buckets (`364` local calendar days total)
 * aligned to the viewer's local midnight (`tzOffsetMinutes`), where bucket `51`
 * ends inclusively on local today so every single bucket spans a full 7-day window.
 */
export function resolveOrganizationTrendsWindow(
  rawTzOffsetMinutes?: number,
  nowMs = Date.now()
): ResolvedOrganizationTrendsWindow {
  const tzOffsetMinutes = normalizeTrendsTzOffsetMinutes(rawTzOffsetMinutes)
  const offsetMs = tzOffsetMinutes * 60_000
  const localTodayStartMs = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS
  const todayStartMs = localTodayStartMs - offsetMs
  const endMs = todayStartMs + DAY_MS
  const startMs = endMs - TOTAL_WINDOW_DAYS * DAY_MS
  const generatedAt = new Date(nowMs).toISOString()

  const buckets: OrganizationTrendsBucketSlot[] = Array.from(
    { length: ORGANIZATION_TRENDS_WEEK_COUNT },
    (_, w) => {
      const bucketStartMs = startMs + w * BUCKET_SPAN_MS
      const bucketEndMs = bucketStartMs + BUCKET_SPAN_MS
      return {
        index: w,
        bucketStartMs,
        bucketEndMs,
        bucketStart: new Date(bucketStartMs).toISOString(),
        bucketEnd: new Date(bucketEndMs).toISOString(),
        startDate: formatLocalDate(bucketStartMs, tzOffsetMinutes),
        endDate: formatLocalDate(bucketEndMs - DAY_MS, tzOffsetMinutes),
      }
    }
  )

  const resolveWeekIndex = (bucketStartIsoOrMs: string | number): number => {
    const tsMs =
      typeof bucketStartIsoOrMs === 'number' ? bucketStartIsoOrMs : Date.parse(bucketStartIsoOrMs)
    if (!Number.isFinite(tsMs)) return -1
    const dayIdx = Math.floor((tsMs - startMs) / DAY_MS)
    if (dayIdx < 0 || dayIdx >= TOTAL_WINDOW_DAYS) return -1
    return Math.floor(dayIdx / ORGANIZATION_TRENDS_BUCKET_DAYS)
  }

  return {
    generatedAt,
    tzOffsetMinutes,
    startMs,
    endMs,
    timeRange: {
      from: new Date(startMs).toISOString(),
      to: new Date(endMs).toISOString(),
    },
    buckets,
    resolveWeekIndex,
  }
}

interface RawStackedSegmentAcc {
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
}

/**
 * Pure aggregator converting daily dimension time-series points into 52 rolling 7-day
 * stacked buckets, keeping the top 8 items by 364-day `totalTokens` and folding any
 * remaining active items into `'__other__'`.
 */
export function buildOrganizationTrendsStackedSeries(options: {
  window: ResolvedOrganizationTrendsWindow
  dimension: 'model' | 'harness' | 'reasoningEffort'
  points: readonly TelemetryTimeSeriesPoint[]
  formatLabel?: (key: string) => string
  topCount?: number
}): OrganizationTrendsStackedSeries {
  const { window, dimension, points: rawPoints, formatLabel } = options
  const topCount = Math.max(1, options.topCount ?? STACKED_SERIES_TOP_COUNT)

  const perWeekMaps: Array<Map<string, RawStackedSegmentAcc>> = window.buckets.map(() => new Map())
  const globalTotals = new Map<string, RawStackedSegmentAcc>()

  for (const row of rawPoints) {
    const dimKey = (row.dimensions[dimension] ?? '').trim()
    if (!dimKey) continue

    const weekIdx = window.resolveWeekIndex(row.bucketStart)
    if (weekIdx < 0) continue

    const totalTokens = Math.max(0, row.totalTokens)
    const estimatedCostUsd = Math.max(0, row.totalCostUsd)
    const turnCount = Math.max(0, row.turnCount ?? 0)
    if (totalTokens <= 0 && estimatedCostUsd <= 0 && turnCount <= 0) {
      continue
    }

    const weekMap = perWeekMaps[weekIdx]!
    const existing = weekMap.get(dimKey)
    if (existing) {
      existing.totalTokens += totalTokens
      existing.estimatedCostUsd += estimatedCostUsd
      existing.turnCount += turnCount
    } else {
      weekMap.set(dimKey, { totalTokens, estimatedCostUsd, turnCount })
    }

    const global = globalTotals.get(dimKey)
    if (global) {
      global.totalTokens += totalTokens
      global.estimatedCostUsd += estimatedCostUsd
      global.turnCount += turnCount
    } else {
      globalTotals.set(dimKey, { totalTokens, estimatedCostUsd, turnCount })
    }
  }

  const totalItemCount = globalTotals.size

  const rankedKeys = Array.from(globalTotals.entries()).sort(([keyA, a], [keyB, b]) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
    if (b.turnCount !== a.turnCount) return b.turnCount - a.turnCount
    return keyA.localeCompare(keyB)
  })

  const topEntries = rankedKeys.slice(0, topCount)
  const tailEntries = rankedKeys.slice(topCount)
  const topKeySet = new Set(topEntries.map(([key]) => key))

  const series: OrganizationTrendsStackedSeriesItem[] = topEntries.map(([key, acc]) => ({
    key,
    label: formatLabel ? formatLabel(key) : key,
    totalTokens: acc.totalTokens,
    estimatedCostUsd: roundUsd4(acc.estimatedCostUsd),
    turnCount: acc.turnCount,
  }))

  let otherTotalTokens = 0
  let otherEstimatedCostUsd = 0
  let otherTurnCount = 0
  let hasOtherActivity = false

  for (const [, acc] of tailEntries) {
    otherTotalTokens += acc.totalTokens
    otherEstimatedCostUsd += acc.estimatedCostUsd
    otherTurnCount += acc.turnCount
    if (acc.totalTokens > 0 || acc.estimatedCostUsd > 0 || acc.turnCount > 0) {
      hasOtherActivity = true
    }
  }

  if (hasOtherActivity) {
    series.push({
      key: STACKED_SERIES_OTHER_KEY,
      label: STACKED_SERIES_OTHER_LABEL,
      isOther: true,
      totalTokens: otherTotalTokens,
      estimatedCostUsd: roundUsd4(otherEstimatedCostUsd),
      turnCount: otherTurnCount,
    })
  }

  const points: OrganizationTrendsStackedPoint[] = window.buckets.map((slot, weekIdx) => {
    const weekMap = perWeekMaps[weekIdx]!
    const otherAcc: RawStackedSegmentAcc = {
      totalTokens: 0,
      estimatedCostUsd: 0,
      turnCount: 0,
    }

    for (const [key, acc] of weekMap.entries()) {
      if (!topKeySet.has(key)) {
        otherAcc.totalTokens += acc.totalTokens
        otherAcc.estimatedCostUsd += acc.estimatedCostUsd
        otherAcc.turnCount += acc.turnCount
      }
    }

    const segments: OrganizationTrendsStackedSegment[] = []
    let bucketTotalTokens = 0
    let bucketEstimatedCostUsd = 0
    let bucketTurnCount = 0

    for (const item of series) {
      const acc = item.isOther ? otherAcc : weekMap.get(item.key)
      if (!acc || (acc.totalTokens <= 0 && acc.estimatedCostUsd <= 0 && acc.turnCount <= 0)) {
        continue
      }
      segments.push({
        key: item.key,
        totalTokens: acc.totalTokens,
        estimatedCostUsd: roundUsd4(acc.estimatedCostUsd),
        turnCount: acc.turnCount,
      })
      bucketTotalTokens += acc.totalTokens
      bucketEstimatedCostUsd += acc.estimatedCostUsd
      bucketTurnCount += acc.turnCount
    }

    return {
      bucketStart: slot.bucketStart,
      bucketEnd: slot.bucketEnd,
      startDate: slot.startDate,
      endDate: slot.endDate,
      totalTokens: bucketTotalTokens,
      estimatedCostUsd: roundUsd4(bucketEstimatedCostUsd),
      turnCount: bucketTurnCount,
      segments,
    }
  })

  return {
    totalItemCount,
    series,
    points,
  }
}

interface WeeklyMemberAccumulator {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedCostUsd: number
  cacheSavingsUsd: number
  turnCount: number
  requestCount: number
  totalTurnDurationMs: number
  activeMembers: Set<string>
  activeTurnDurationMembers: Set<string>
}

/**
 * Pure aggregator building all 52 `OrganizationTrendsWeeklyPoint`s, stacked breakdown series,
 * and `OrganizationTrendsSummary` from storage-agnostic daily time-series rows.
 */
export function buildOrganizationTrendsAnalytics(options: {
  window: ResolvedOrganizationTrendsWindow
  memberCount: number
  allowedMemberIds?: ReadonlySet<string>
  memberDailyRows: readonly TelemetryTimeSeriesPoint[]
  modelDailyRows: readonly TelemetryTimeSeriesPoint[]
  harnessDailyRows: readonly TelemetryTimeSeriesPoint[]
  effortDailyRows: readonly TelemetryTimeSeriesPoint[]
}): {
  summary: OrganizationTrendsSummary
  models: OrganizationTrendsStackedSeries
  harnesses: OrganizationTrendsStackedSeries
  reasoningEfforts: OrganizationTrendsStackedSeries
  weeklyPoints: OrganizationTrendsWeeklyPoint[]
} {
  const {
    window,
    memberCount,
    allowedMemberIds,
    memberDailyRows,
    modelDailyRows,
    harnessDailyRows,
    effortDailyRows,
  } = options

  const models = buildOrganizationTrendsStackedSeries({
    window,
    dimension: 'model',
    points: modelDailyRows,
  })

  const harnesses = buildOrganizationTrendsStackedSeries({
    window,
    dimension: 'harness',
    points: harnessDailyRows,
  })

  const reasoningEfforts = buildOrganizationTrendsStackedSeries({
    window,
    dimension: 'reasoningEffort',
    points: effortDailyRows,
    formatLabel: formatReasoningEffortLabel,
  })

  const weekAccumulators: WeeklyMemberAccumulator[] = window.buckets.map(() => ({
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    turnCount: 0,
    requestCount: 0,
    totalTurnDurationMs: 0,
    activeMembers: new Set<string>(),
    activeTurnDurationMembers: new Set<string>(),
  }))

  const annualActiveMembers = new Set<string>()
  let annualTotalTokens = 0
  let annualInputTokens = 0
  let annualOutputTokens = 0
  let annualReasoningTokens = 0
  let annualCacheReadTokens = 0
  let annualEstimatedCostUsd = 0
  let annualCacheSavingsUsd = 0
  let annualTurnCount = 0
  let annualRequestCount = 0

  for (const point of memberDailyRows) {
    const weekIdx = window.resolveWeekIndex(point.bucketStart)
    if (weekIdx < 0) continue

    const ownerId = (point.dimensions.ownerUserId ?? '').trim()
    if (allowedMemberIds && (!ownerId || !allowedMemberIds.has(ownerId))) {
      continue
    }

    const totalTokens = Math.max(0, point.totalTokens)
    const inputTokens = Math.max(0, point.inputTokens)
    const outputTokens = Math.max(0, point.outputTokens)
    const reasoningTokens = Math.min(outputTokens, Math.max(0, point.reasoningTokens))
    const cacheReadTokens = Math.max(0, point.cacheReadTokens)
    const cacheWriteTokens = Math.max(0, point.cacheWriteTokens)
    const estimatedCostUsd = Math.max(0, point.totalCostUsd)
    const cacheSavingsUsd = Math.max(0, point.cacheSavingsUsd ?? 0)
    const rawRequestCount = Math.max(0, point.requestCount ?? 0)
    const requestCount = Math.max(0, point.requestCount ?? point.eventCount ?? 0)
    const turnCount = Math.max(0, point.turnCount ?? 0)
    const totalTurnDurationMs = Math.max(0, point.totalTurnDurationMs ?? 0)
    const validTurnDurationCount = Math.max(0, point.validTurnDurationCount ?? 0)

    const acc = weekAccumulators[weekIdx]!
    acc.totalTokens += totalTokens
    acc.inputTokens += inputTokens
    acc.outputTokens += outputTokens
    acc.reasoningTokens += reasoningTokens
    acc.cacheReadTokens += cacheReadTokens
    acc.cacheWriteTokens += cacheWriteTokens
    acc.estimatedCostUsd += estimatedCostUsd
    acc.cacheSavingsUsd += cacheSavingsUsd
    acc.turnCount += turnCount
    acc.requestCount += requestCount
    acc.totalTurnDurationMs += totalTurnDurationMs

    annualTotalTokens += totalTokens
    annualInputTokens += inputTokens
    annualOutputTokens += outputTokens
    annualReasoningTokens += reasoningTokens
    annualCacheReadTokens += cacheReadTokens
    annualEstimatedCostUsd += estimatedCostUsd
    annualCacheSavingsUsd += cacheSavingsUsd
    annualTurnCount += turnCount
    annualRequestCount += requestCount

    if (ownerId && (totalTokens > 0 || rawRequestCount > 0 || turnCount > 0)) {
      acc.activeMembers.add(ownerId)
      annualActiveMembers.add(ownerId)
    }

    if (ownerId && (validTurnDurationCount > 0 || totalTurnDurationMs > 0)) {
      acc.activeTurnDurationMembers.add(ownerId)
    }
  }

  let peakWeekActiveMemberCount = 0

  const weeklyPoints: OrganizationTrendsWeeklyPoint[] = window.buckets.map((slot, weekIdx) => {
    const acc = weekAccumulators[weekIdx]!
    const activeMemberCount = acc.activeMembers.size
    if (activeMemberCount > peakWeekActiveMemberCount) {
      peakWeekActiveMemberCount = activeMemberCount
    }

    const activeTurnDurationMemberCount = acc.activeTurnDurationMembers.size
    const boundedReasoningTokens = Math.min(acc.outputTokens, acc.reasoningTokens)
    const normalOutputTokens = Math.max(0, acc.outputTokens - boundedReasoningTokens)
    const estimatedCostUsd = roundUsd4(acc.estimatedCostUsd)
    const cacheSavingsUsd = roundUsd4(acc.cacheSavingsUsd)
    const avgCostPerTurnUsd = acc.turnCount > 0 ? roundUsd4(estimatedCostUsd / acc.turnCount) : null

    return {
      bucketStart: slot.bucketStart,
      bucketEnd: slot.bucketEnd,
      startDate: slot.startDate,
      endDate: slot.endDate,
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      normalOutputTokens,
      reasoningTokens: boundedReasoningTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      estimatedCostUsd,
      cacheSavingsUsd,
      turnCount: acc.turnCount,
      requestCount: acc.requestCount,
      avgCostPerTurnUsd,
      cacheHitRate: clampedRateOrNull(acc.cacheReadTokens, acc.inputTokens + acc.cacheReadTokens),
      reasoningShare: clampedRateOrNull(boundedReasoningTokens, acc.outputTokens),
      activeMemberCount,
      perCapitaTokens: activeMemberCount > 0 ? Math.round(acc.totalTokens / activeMemberCount) : 0,
      totalTurnDurationMs: acc.totalTurnDurationMs,
      activeTurnDurationMemberCount,
      perCapitaAgentDurationMs:
        activeTurnDurationMemberCount > 0
          ? Math.round(acc.totalTurnDurationMs / activeTurnDurationMemberCount)
          : null,
    }
  })

  const roundedAnnualCostUsd = roundUsd4(annualEstimatedCostUsd)
  const boundedAnnualReasoning = Math.min(annualOutputTokens, annualReasoningTokens)
  const latestWeekActiveMemberCount = weeklyPoints[weeklyPoints.length - 1]?.activeMemberCount ?? 0

  const summary: OrganizationTrendsSummary = {
    memberCount,
    annualActiveMemberCount: annualActiveMembers.size,
    latestWeekActiveMemberCount,
    peakWeekActiveMemberCount,
    totalTokens: annualTotalTokens,
    estimatedCostUsd: roundedAnnualCostUsd,
    cacheSavingsUsd: roundUsd4(annualCacheSavingsUsd),
    turnCount: annualTurnCount,
    requestCount: annualRequestCount,
    reasoningTokens: boundedAnnualReasoning,
    avgCostPerTurnUsd:
      annualTurnCount > 0 ? roundUsd4(roundedAnnualCostUsd / annualTurnCount) : null,
    avgCacheHitRate: clampedRateOrZero(
      annualCacheReadTokens,
      annualInputTokens + annualCacheReadTokens
    ),
    avgReasoningShare: clampedRateOrZero(boundedAnnualReasoning, annualOutputTokens),
    activeModelCount: models.totalItemCount,
    activeHarnessCount: harnesses.totalItemCount,
    activeReasoningEffortCount: reasoningEfforts.totalItemCount,
  }

  return {
    summary,
    models,
    harnesses,
    reasoningEfforts,
    weeklyPoints,
  }
}

/**
 * Storage-agnostic service for Organization 52-week Trends (`GET /api/v1/analytics/trends/organizations/:id`).
 *
 * Depends strictly on `OrganizationRepository` and `TelemetryStoreContract` with zero SQL dialect leakage,
 * resolving membership in control-plane memory and querying `ownerUserIds` directly against pre-aggregated
 * daily time-series rollups (100% PostgreSQL & Apache Doris ready).
 */
@inject()
export default class OrganizationTrendsService {
  constructor(
    private readonly organizationRepository: OrganizationRepository,
    private readonly telemetryStore: TelemetryStoreContract
  ) {}

  async getOrganizationTrends(
    viewerUserId: number,
    organizationId: number,
    params: OrganizationTrendsQueryParams = {}
  ): Promise<OrganizationTrendsResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      viewerUserId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const window = resolveOrganizationTrendsWindow(params.tzOffsetMinutes)
    const members = await this.organizationRepository.listMembers(organizationId)

    if (members.length === 0) {
      const empty = buildOrganizationTrendsAnalytics({
        window,
        memberCount: 0,
        memberDailyRows: [],
        modelDailyRows: [],
        harnessDailyRows: [],
        effortDailyRows: [],
      })

      return {
        organization: {
          id: organization.id,
          slug: organization.slug,
          name: organization.name,
          avatarUrl: organization.avatarUrl,
          role: organization.role,
          memberCount: 0,
        },
        generatedAt: window.generatedAt,
        tzOffsetMinutes: window.tzOffsetMinutes,
        timeRange: window.timeRange,
        weekCount: ORGANIZATION_TRENDS_WEEK_COUNT,
        bucketDays: ORGANIZATION_TRENDS_BUCKET_DAYS,
        ...empty,
      }
    }

    const memberUserIds = members.map((member) => member.userId)
    const allowedMemberIds = new Set(memberUserIds.map(String))
    const filters: TelemetryFilter = { ownerUserIds: memberUserIds }

    const [memberDailyRows, modelDailyRows, harnessDailyRows, effortDailyRows] = await Promise.all([
      this.telemetryStore.queryTimeSeries({
        timeRange: window.timeRange,
        bucket: '1d',
        tzOffsetMinutes: window.tzOffsetMinutes,
        filters,
        groupBy: ['ownerUserId'],
        includeTurnDuration: true,
        maxTurnDurationMs: MAX_TRENDS_TURN_DURATION_MS,
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: window.timeRange,
        bucket: '1d',
        tzOffsetMinutes: window.tzOffsetMinutes,
        filters,
        groupBy: ['model'],
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: window.timeRange,
        bucket: '1d',
        tzOffsetMinutes: window.tzOffsetMinutes,
        filters,
        groupBy: ['harness'],
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: window.timeRange,
        bucket: '1d',
        tzOffsetMinutes: window.tzOffsetMinutes,
        filters,
        groupBy: ['reasoningEffort'],
      }),
    ])

    const aggregated = buildOrganizationTrendsAnalytics({
      window,
      memberCount: members.length,
      allowedMemberIds,
      memberDailyRows,
      modelDailyRows,
      harnessDailyRows,
      effortDailyRows,
    })

    return {
      organization: {
        id: organization.id,
        slug: organization.slug,
        name: organization.name,
        avatarUrl: organization.avatarUrl,
        role: organization.role,
        memberCount: members.length,
      },
      generatedAt: window.generatedAt,
      tzOffsetMinutes: window.tzOffsetMinutes,
      timeRange: window.timeRange,
      weekCount: ORGANIZATION_TRENDS_WEEK_COUNT,
      bucketDays: ORGANIZATION_TRENDS_BUCKET_DAYS,
      ...aggregated,
    }
  }
}
