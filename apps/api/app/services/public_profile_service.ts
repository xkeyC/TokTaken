import { inject } from '@adonisjs/core'
import { LOW_CONFIDENCE_TURN_CAP_MS } from '@toktaken/shared'
import type {
  PublicProfileDimensionItem,
  PublicProfileHeatmapDay,
  PublicProfileHeatmapSummary,
  PublicProfileQueryParams,
  PublicProfileRange,
  PublicProfileReasoningEffortItem,
  PublicProfileResponse,
  PublicProfileSummary,
  PublicProfileTrendPoint,
  TelemetryBreakdownItem,
  TelemetryFilter,
  TelemetryTimeSeriesPoint,
  UpdateProfileVisibilityResponse,
} from '@toktaken/shared'
import { PublicProfileNotFoundException } from '#exceptions/public_profile_exception'
import type User from '#models/user'
import UserRepository from '#repositories/user_repository'
import {
  OVERVIEW_HEATMAP_DAYS,
  resolveActivityHeatmapWindow,
} from '#services/activity_heatmap_aggregator'
import {
  formatLocalTrendBucketLabel,
  resolveOverviewTrendWindow,
} from '#services/overview_trend_windows'
import PublicProfileIdCodec from '#services/public_profile_id_codec'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_PUBLIC_TURN_DURATION_MS = LOW_CONFIDENCE_TURN_CAP_MS
const MODEL_QUERY_LIMIT = 50
const HARNESS_QUERY_LIMIT = 24
const EFFORT_QUERY_LIMIT = 12
const PUBLIC_DIMENSION_DISPLAY_LIMIT = 8

function normalizeTzOffsetMinutes(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-840, Math.min(840, Math.trunc(value)))
}

function clampedRate(numerator: number, denominator: number): number {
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

function formatLocalDate(bucketStartMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(bucketStartMs + tzOffsetMinutes * 60_000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function buildPublicHeatmap(options: {
  startMs: number
  tzOffsetMinutes: number
  dailySeries: readonly TelemetryTimeSeriesPoint[]
  dayCount?: number
}): {
  days: PublicProfileHeatmapDay[]
  summary: PublicProfileHeatmapSummary
} {
  const { startMs, tzOffsetMinutes, dailySeries, dayCount = OVERVIEW_HEATMAP_DAYS } = options
  const byBucketMs = new Map<number, TelemetryTimeSeriesPoint>()
  for (const point of dailySeries) {
    const parsedMs = Date.parse(point.bucketStart)
    if (!Number.isNaN(parsedMs)) {
      byBucketMs.set(parsedMs, point)
    }
  }

  const days: PublicProfileHeatmapDay[] = []
  let activeDays = 0
  let longestStreakDays = 0
  let runningStreak = 0
  let totalTokens = 0
  let maxDailyTokens = 0

  for (let index = 0; index < dayCount; index++) {
    const bucketStartMs = startMs + index * DAY_MS
    const point = byBucketMs.get(bucketStartMs)
    const dayTokens = Math.max(0, point?.totalTokens ?? 0)

    if (dayTokens > 0) {
      activeDays += 1
      runningStreak += 1
      if (runningStreak > longestStreakDays) {
        longestStreakDays = runningStreak
      }
      if (dayTokens > maxDailyTokens) {
        maxDailyTokens = dayTokens
      }
    } else {
      runningStreak = 0
    }

    totalTokens += dayTokens

    days.push({
      date: formatLocalDate(bucketStartMs, tzOffsetMinutes),
      bucketStart: new Date(bucketStartMs).toISOString(),
      totalTokens: dayTokens,
      turnCount: Math.max(0, point?.turnCount ?? 0),
      requestCount: Math.max(0, point?.requestCount ?? 0),
    })
  }

  let currentStreakDays = 0
  for (let index = days.length - 1; index >= 0; index--) {
    if ((days[index]?.totalTokens ?? 0) > 0) {
      currentStreakDays += 1
    } else {
      break
    }
  }

  return {
    days,
    summary: {
      activeDays,
      longestStreakDays,
      currentStreakDays,
      totalTokens,
      maxDailyTokens,
    },
  }
}

function buildPublicTrendPoints(options: {
  startMs: number
  bucketCount: number
  tzOffsetMinutes: number
  series: readonly TelemetryTimeSeriesPoint[]
}): PublicProfileTrendPoint[] {
  const { startMs, bucketCount, tzOffsetMinutes, series } = options
  const byBucketMs = new Map<number, TelemetryTimeSeriesPoint>()
  for (const point of series) {
    const parsedMs = Date.parse(point.bucketStart)
    if (!Number.isNaN(parsedMs)) {
      byBucketMs.set(parsedMs, point)
    }
  }

  const result: PublicProfileTrendPoint[] = []
  for (let index = 0; index < bucketCount; index++) {
    const bucketStartMs = startMs + index * DAY_MS
    const point = byBucketMs.get(bucketStartMs)
    result.push({
      bucketStart: new Date(bucketStartMs).toISOString(),
      label: formatLocalTrendBucketLabel(bucketStartMs, tzOffsetMinutes, '1d'),
      totalTokens: Math.max(0, point?.totalTokens ?? 0),
      turnCount: Math.max(0, point?.turnCount ?? 0),
      requestCount: Math.max(0, point?.requestCount ?? 0),
    })
  }
  return result
}

function buildPublicDimensionItems(
  rows: readonly TelemetryBreakdownItem[],
  totalTokensDenom: number
): PublicProfileDimensionItem[] {
  return rows
    .filter((row) => Boolean(row.key) && (row.totalTokens > 0 || row.requestCount > 0))
    .map((row) => ({
      key: row.key,
      label: row.label?.trim() || row.key,
      totalTokens: Math.max(0, row.totalTokens),
      tokenShare: clampedRate(row.totalTokens, totalTokensDenom),
      turnCount: Math.max(0, row.turnCount),
      requestCount: Math.max(0, row.requestCount),
      cacheHitRate: clampedRate(row.cacheReadTokens, row.inputTokens + row.cacheReadTokens),
    }))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      return a.label.localeCompare(b.label)
    })
}

function buildPublicReasoningEfforts(
  rows: readonly TelemetryBreakdownItem[],
  totalTokensDenom: number
): PublicProfileReasoningEffortItem[] {
  return rows
    .filter((row) => Boolean(row.key) && (row.totalTokens > 0 || row.requestCount > 0))
    .map((row) => {
      const safeOutput = Math.max(0, row.outputTokens)
      const reasoningTokens = Math.min(safeOutput, Math.max(0, row.reasoningTokens))
      return {
        key: row.key,
        totalTokens: Math.max(0, row.totalTokens),
        tokenShare: clampedRate(row.totalTokens, totalTokensDenom),
        reasoningShare: clampedRate(reasoningTokens, safeOutput),
        avgTurnDurationMs: row.avgTurnDurationMs ?? null,
      }
    })
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      return a.key.localeCompare(b.key)
    })
}

/**
 * Storage-agnostic service for Personal Public Profile visibility and
 * privacy-safe public telemetry showcases (`/u/:slug`).
 *
 * Strictly depends only on `UserRepository` and `TelemetryStoreContract`
 * (zero SQL dialect leakage; Apache Doris ready). Deliberately omits all
 * USD cost estimates, email/phone, devices, project names, and raw logs.
 */
@inject()
export default class PublicProfileService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly telemetryStore: TelemetryStoreContract,
    private readonly idCodec: PublicProfileIdCodec
  ) {}

  async updateVisibility(
    userId: number,
    isPublic: boolean
  ): Promise<UpdateProfileVisibilityResponse> {
    const updatedUser = await this.userRepository.updateVisibility(userId, isPublic)
    return {
      isPublic: Boolean(updatedUser.isPublic),
      personalSlug: this.idCodec.encode(updatedUser.id),
    }
  }

  async getPublicProfile(
    slug: string,
    params: PublicProfileQueryParams = {}
  ): Promise<PublicProfileResponse> {
    const normalizedSlug = slug.trim().toLowerCase()
    const userId = this.idCodec.decode(normalizedSlug)
    if (userId === null) {
      throw new PublicProfileNotFoundException(normalizedSlug || slug)
    }

    const user = await this.userRepository.findPublicById(userId)
    if (!user) {
      throw new PublicProfileNotFoundException(normalizedSlug)
    }

    return this.buildProfilePayload(user, params)
  }

  async getOwnSharePreview(
    userId: number,
    params: PublicProfileQueryParams = {}
  ): Promise<PublicProfileResponse> {
    const user = await this.userRepository.findById(userId)
    if (!user) {
      throw new PublicProfileNotFoundException()
    }

    return this.buildProfilePayload(user, params)
  }

  private async buildProfilePayload(
    user: User,
    params: PublicProfileQueryParams = {}
  ): Promise<PublicProfileResponse> {
    const publicId = this.idCodec.encode(user.id)

    const range: PublicProfileRange = params.range ?? 'last_30d'
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const nowMs = Date.now()
    const trendWindow = resolveOverviewTrendWindow(range, tzOffsetMinutes, nowMs)
    const heatmapWindow = resolveActivityHeatmapWindow(tzOffsetMinutes, nowMs)
    const filters: TelemetryFilter = { ownerUserIds: [user.id] }

    const [
      rawSummary,
      trendSeries,
      heatmapDailySeries,
      modelBreakdowns,
      harnessBreakdowns,
      reasoningEffortBreakdowns,
    ] = await Promise.all([
      this.telemetryStore.querySummary({
        timeRange: trendWindow.timeRange,
        filters,
        maxTurnDurationMs: MAX_PUBLIC_TURN_DURATION_MS,
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: trendWindow.timeRange,
        bucket: '1d',
        tzOffsetMinutes,
        filters,
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: heatmapWindow.timeRange,
        bucket: '1d',
        tzOffsetMinutes,
        filters,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange: trendWindow.timeRange,
        dimension: 'model',
        filters,
        limit: MODEL_QUERY_LIMIT,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange: trendWindow.timeRange,
        dimension: 'harness',
        filters,
        limit: HARNESS_QUERY_LIMIT,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange: trendWindow.timeRange,
        dimension: 'reasoningEffort',
        includeTurnDuration: true,
        maxTurnDurationMs: MAX_PUBLIC_TURN_DURATION_MS,
        filters,
        limit: EFFORT_QUERY_LIMIT,
      }),
    ])

    const totalTokensDenom = Math.max(
      rawSummary.totalTokens,
      modelBreakdowns.reduce((acc, row) => acc + Math.max(0, row.totalTokens), 0)
    )

    const allModels = buildPublicDimensionItems(modelBreakdowns, totalTokensDenom)
    const allHarnesses = buildPublicDimensionItems(harnessBreakdowns, totalTokensDenom)
    const reasoningEfforts = buildPublicReasoningEfforts(
      reasoningEffortBreakdowns,
      totalTokensDenom
    )

    const safeOutput = Math.max(0, rawSummary.outputTokens)
    const reasoningTokens = Math.min(safeOutput, Math.max(0, rawSummary.reasoningTokens))
    const normalOutputTokens = Math.max(0, safeOutput - reasoningTokens)

    const summary: PublicProfileSummary = {
      totalTokens: Math.max(0, rawSummary.totalTokens),
      inputTokens: Math.max(0, rawSummary.inputTokens),
      outputTokens: safeOutput,
      normalOutputTokens,
      reasoningTokens,
      cacheReadTokens: Math.max(0, rawSummary.cacheReadTokens),
      cacheWriteTokens: Math.max(0, rawSummary.cacheWriteTokens),
      cacheHitRate: clampedRate(
        rawSummary.cacheReadTokens,
        rawSummary.inputTokens + rawSummary.cacheReadTokens
      ),
      reasoningShare: clampedRate(reasoningTokens, safeOutput),
      turnCount: Math.max(0, rawSummary.turnCount),
      requestCount: Math.max(0, rawSummary.requestCount),
      totalTurnDurationMs: Math.max(0, rawSummary.totalTurnDurationMs ?? 0),
      avgTurnDurationMs: rawSummary.avgTurnDurationMs ?? null,
      activeModelCount: allModels.length,
      activeHarnessCount: allHarnesses.length,
    }

    const heatmap = buildPublicHeatmap({
      startMs: heatmapWindow.startMs,
      tzOffsetMinutes,
      dailySeries: heatmapDailySeries,
    })

    const trend = buildPublicTrendPoints({
      startMs: trendWindow.currentStartMs,
      bucketCount: trendWindow.currentBucketCount,
      tzOffsetMinutes,
      series: trendSeries,
    })

    const models = allModels.slice(0, PUBLIC_DIMENSION_DISPLAY_LIMIT)
    const harnesses = allHarnesses.slice(0, PUBLIC_DIMENSION_DISPLAY_LIMIT)

    return {
      range,
      bucket: '1d',
      generatedAt: trendWindow.generatedAt,
      tzOffsetMinutes,
      timeRange: trendWindow.timeRange,
      profile: {
        displayName: user.displayName,
        initials: user.initials,
        avatarUrl: user.avatarUrl,
        personalSlug: publicId,
        memberSince: user.createdAt.toISO() ?? trendWindow.generatedAt,
      },
      summary,
      topModel: models[0] ?? null,
      topHarness: harnesses[0] ?? null,
      heatmap: {
        generatedAt: heatmapWindow.generatedAt,
        tzOffsetMinutes,
        timeRange: heatmapWindow.timeRange,
        summary: heatmap.summary,
        days: heatmap.days,
      },
      trend,
      models,
      harnesses,
      reasoningEfforts,
    }
  }
}
