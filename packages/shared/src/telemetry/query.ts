import type { OrganizationRole } from '../scope/scope.js'
import type { TelemetryRequestType, TurnDurationSource } from './turn.js'

export type TelemetryStoreDriverName = 'postgres' | 'doris'

export type TimeBucketInterval = '1m' | '5m' | '15m' | '1h' | '6h' | '1d'

export type TelemetryRangePreset = '24h' | '7d' | '30d'

export type TelemetryDimension =
  | 'ownerUserId'
  | 'deviceId'
  | 'projectId'
  | 'harness'
  | 'harnessId'
  | 'requestType'
  | 'provider'
  | 'model'
  | 'reasoningEffort'
  | 'status'
  | 'granularity'

export interface TelemetryTimeRange {
  /** Inclusive ISO-8601 UTC start timestamp */
  from: string
  /** Exclusive ISO-8601 UTC end timestamp */
  to: string
}

export interface TelemetryFilter {
  ownerUserIds?: number[]
  deviceIds?: string[]
  sessionIds?: string[]
  projectIds?: string[]
  harnesses?: string[]
  harnessIds?: string[]
  requestTypes?: TelemetryRequestType[]
  providers?: string[]
  models?: string[]
  reasoningEfforts?: string[]
  granularities?: Array<'request' | 'turn'>
  statuses?: Array<'ok' | 'error' | 'cancelled' | 'timeout'>
}

export interface TelemetryTimeSeriesQuery {
  timeRange: TelemetryTimeRange
  bucket: TimeBucketInterval
  /** Optional signed minutes east of UTC for calendar-aligned bucketing (e.g. '1d' in local time). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
  filters?: TelemetryFilter
  groupBy?: TelemetryDimension[]
  /** When true, populates per-bucket `cacheWriteByTtl` breakdown from raw JSONB/MAP tiers (defaults to false). */
  includeCacheWriteByTtl?: boolean
  /** When true, also aggregates reliable turn duration metrics (`totalTurnDurationMs`, `validTurnDurationCount`). Defaults to false. */
  includeTurnDuration?: boolean
  /** Optional legacy/estimated/unknown turn cap (ms) applied when `includeTurnDuration` is enabled. */
  maxTurnDurationMs?: number
}

export interface TelemetryTimeSeriesPoint {
  bucketStart: string
  dimensions: Partial<Record<TelemetryDimension, string>>
  eventCount: number
  requestCount?: number
  turnCount?: number
  errorCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl?: Record<string, number>
  reasoningTokens: number
  totalTokens: number
  totalCostUsd: number
  cacheSavingsUsd?: number
  avgLatencyMs: number | null
  avgTtftMs?: number | null
  /** Sum of reliable (and optionally capped) turn durations (`duration_ms > 0`) in ms when `includeTurnDuration` is enabled */
  totalTurnDurationMs?: number
  /** Count of turns with reliable duration (`duration_ms > 0`) when `includeTurnDuration` is enabled */
  validTurnDurationCount?: number
}

export interface TelemetrySummaryQuery {
  timeRange: TelemetryTimeRange
  filters?: TelemetryFilter
  /**
   * Optional legacy/estimated/unknown turn cap (ms) applied when aggregating turn durations
   * (`avgTurnDurationMs`, `totalTurnDurationMs`) to protect against idle/sleep outliers.
   * Each storage driver translates this into its native SQL dialect.
   */
  maxTurnDurationMs?: number
  /** When true, populates `cacheWriteByTtl` breakdown from raw JSONB/MAP tiers (defaults to false). */
  includeCacheWriteByTtl?: boolean
}

export interface TelemetrySummaryMetrics {
  eventCount: number
  requestCount: number
  turnCount: number
  errorCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl?: Record<string, number>
  reasoningTokens: number
  totalTokens: number
  totalCostUsd: number
  cacheSavingsUsd?: number
  avgLatencyMs: number | null
  avgTtftMs?: number | null
  /** Weighted output generation speed (outputTokens / s) across valid-duration requests (`duration_ms > 0 AND output_tokens > 0`) */
  outputTokensPerSec?: number | null
  avgTurnDurationMs?: number | null
  totalTurnDurationMs?: number
  /** Distinct active users with at least one turn having reliable duration (`duration_ms > 0`) */
  activeTurnDurationUserCount?: number
  activeDeviceCount?: number
  activeProjectCount?: number
  activeUserCount?: number
}

export interface TelemetryBreakdownQuery {
  timeRange: TelemetryTimeRange
  dimension: TelemetryDimension
  /** Optional secondary grouping dimension (e.g. 'model' for cost attribution per harness/device/member) */
  secondaryDimension?: TelemetryDimension
  filters?: TelemetryFilter
  limit?: number
  /** Read a bounded page in ascending (key, secondaryKey) order instead of token order. */
  keyPage?: { after?: { key: string; secondaryKey?: string } }
  /** Count distinct owners contributing positive tokens across the entire window. */
  includeActiveOwnerCount?: boolean
  /** Keep the union of the top token pairs in each direction, including ties, before paging. */
  topPairs?: { perKey: number; perSecondaryKey?: number }
  /** Skip turn aggregation for request-only comparisons. When false turnCount is zero. */
  includeTurnCount?: boolean
  /** When true, also aggregates reliable per-group `avgTurnDurationMs` from `telemetry_turns` */
  includeTurnDuration?: boolean
  /** Optional legacy/estimated/unknown turn cap (ms) applied when `includeTurnDuration` is enabled */
  maxTurnDurationMs?: number
  /** When true, populates per-item `cacheWriteByTtl` breakdown from raw JSONB/MAP tiers (defaults to false). */
  includeCacheWriteByTtl?: boolean
}

export interface TelemetryBreakdownItem {
  key: string
  activeOwnerCount?: number
  secondaryKey?: string
  label?: string
  requestCount: number
  turnCount: number
  errorCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl: Record<string, number>
  reasoningTokens: number
  totalTokens: number
  totalCostUsd?: number
  cacheSavingsUsd?: number
  avgLatencyMs: number | null
  avgTtftMs: number | null
  /** Sum of reliable request durations (`duration_ms > 0`) in milliseconds */
  totalDurationMs?: number
  /** Weighted output generation speed (outputTokens / s) across valid-duration requests (`duration_ms > 0 AND output_tokens > 0`) */
  outputTokensPerSec?: number | null
  /** Average reliable turn duration (ms) when `includeTurnDuration` is requested */
  avgTurnDurationMs?: number | null
}

export interface TelemetryRecentTurnsQuery {
  timeRange: TelemetryTimeRange
  filters?: TelemetryFilter
  limit?: number
}

export interface TelemetryRecentTurnItem {
  turnId: string
  sessionId: string
  deviceId: string
  deviceName?: string
  deviceKind?: string
  harness: string
  harnessVersion: string | null
  projectId: string | null
  projectDisplayName?: string
  status: string
  startedAt: string | null
  endedAt: string
  durationMs: number
  durationSource?: TurnDurationSource | null
  requestCount: number
  errorRequestCount: number
  models: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl: Record<string, number>
  reasoningTokens: number
  totalTokens: number
}

export interface TelemetryFilterValuesQuery {
  timeRange: TelemetryTimeRange
  filters?: TelemetryFilter
}

export interface TelemetryFilterValues {
  deviceIds: string[]
  harnesses: string[]
  models: string[]
  requestTypes: TelemetryRequestType[]
  reasoningEfforts: string[]
}

export interface TelemetryAnalyticsDeviceOption {
  id: string
  name: string
  kind: string
}

export interface TelemetryAnalyticsFilterOptions {
  devices: TelemetryAnalyticsDeviceOption[]
  harnesses: string[]
  models: string[]
  requestTypes: TelemetryRequestType[]
  reasoningEfforts: string[]
}

export interface PersonalAnalyticsSummary extends TelemetrySummaryMetrics {
  avgTurnDurationMs: number | null
  /** cacheReadTokens / (inputTokens + cacheReadTokens), clamped 0..1 */
  cacheHitRate: number
  /** reasoningTokens / outputTokens, clamped 0..1 */
  reasoningShare: number
  /** errorCount / requestCount, clamped 0..1 */
  errorRate: number
}

export interface PersonalAnalyticsQueryParams {
  range?: TelemetryRangePreset
  bucket?: TimeBucketInterval
  projectId?: string
  deviceId?: string
  harness?: string
  model?: string
  requestType?: TelemetryRequestType
}

export interface PersonalAnalyticsDashboardResponse {
  range: TelemetryRangePreset
  bucket: TimeBucketInterval
  timeRange: TelemetryTimeRange
  summary: PersonalAnalyticsSummary
  timeSeries: TelemetryTimeSeriesPoint[]
  breakdowns: {
    models: TelemetryBreakdownItem[]
    requestTypes: TelemetryBreakdownItem[]
    harnesses: TelemetryBreakdownItem[]
    projects: TelemetryBreakdownItem[]
    devices: TelemetryBreakdownItem[]
    reasoningEfforts: TelemetryBreakdownItem[]
  }
  recentTurns: TelemetryRecentTurnItem[]
  filterOptions: TelemetryAnalyticsFilterOptions
}

export interface OrganizationAnalyticsQueryParams {
  range?: TelemetryRangePreset
  bucket?: TimeBucketInterval
  harness?: string
  model?: string
  requestType?: TelemetryRequestType
}

export interface OrganizationAnalyticsSummary extends Omit<PersonalAnalyticsSummary, 'activeProjectCount'> {
  memberCount: number
  activeMemberCount: number
}

export interface OrganizationAnalyticsMemberItem {
  userId: number
  displayName: string
  avatarUrl: string | null
  initials: string
  role: OrganizationRole
  requestCount: number
  turnCount: number
  errorCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  avgLatencyMs: number | null
}

export interface OrganizationAnalyticsFilterOptions {
  harnesses: string[]
  models: string[]
  requestTypes: TelemetryRequestType[]
  reasoningEfforts: string[]
}

export interface OrganizationAnalyticsDashboardResponse {
  organization: {
    id: number
    slug: string
    name: string
    avatarUrl: string | null
    role: OrganizationRole
    memberCount: number
  }
  range: TelemetryRangePreset
  bucket: TimeBucketInterval
  timeRange: TelemetryTimeRange
  summary: OrganizationAnalyticsSummary
  timeSeries: TelemetryTimeSeriesPoint[]
  breakdowns: {
    models: TelemetryBreakdownItem[]
    requestTypes: TelemetryBreakdownItem[]
    harnesses: TelemetryBreakdownItem[]
    reasoningEfforts: TelemetryBreakdownItem[]
  }
  members: OrganizationAnalyticsMemberItem[]
  filterOptions: OrganizationAnalyticsFilterOptions
}

export interface OverviewQueryParams {
  /** Signed minutes east of UTC (e.g. +480 for UTC+8, -300 for UTC-5). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
}

export interface OverviewTokenBreakdown {
  /** Uncached prompt input tokens */
  inputTokens: number
  /** Output tokens excluding reasoningTokens (mutually exclusive with reasoningTokens) */
  normalOutputTokens: number
  /** Reasoning / thinking tokens */
  reasoningTokens: number
  /** Cache read tokens */
  cacheReadTokens: number
  /** Cache write tokens */
  cacheWriteTokens: number
}

export interface OverviewTodayMetrics extends OverviewTokenBreakdown {
  totalTokens: number
  outputTokens: number
  estimatedCostUsd: number
  cacheSavingsUsd: number
  turnCount: number
  requestCount: number
  errorCount: number
  avgTurnDurationMs: number | null
}

export interface PersonalOverviewTodayMetrics extends OverviewTodayMetrics {
  activeProjectCount: number
  activeDeviceCount: number
}

export interface OrganizationOverviewTodayMetrics extends OverviewTodayMetrics {
  activeMemberCount: number
  /** Sum of reliable (and capped) turn durations across the organization today */
  totalTurnDurationMs: number
  /** Distinct active members who contributed at least one turn with reliable duration today */
  activeTurnDurationMemberCount: number
  /** Total organization turn duration divided by activeTurnDurationMemberCount (may exceed 86,400,000 ms) */
  perCapitaAgentDurationMs: number | null
}

export interface OrganizationOverviewViewerRankingMetric {
  /** 1-based competition rank among today's active members, or null if viewer has no activity today */
  rank: number | null
  /** Number of active members in the organization today (ranking denominator) */
  activeMemberCount: number
  /** Viewer's own value for this metric today (tokens or estimated USD) */
  value: number
}

export interface OrganizationOverviewViewerRanking {
  byTokens: OrganizationOverviewViewerRankingMetric
  byCost: OrganizationOverviewViewerRankingMetric
}

export interface OverviewYesterdaySameTimeMetrics {
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
  avgTurnDurationMs: number | null
  perCapitaAgentDurationMs?: number | null
}

export interface OverviewComparisonDeltas {
  /** (today - yesterday) / yesterday, or null when yesterday === 0 */
  totalTokensDeltaRate: number | null
  estimatedCostDeltaRate: number | null
  turnCountDeltaRate: number | null
  requestCountDeltaRate: number | null
  perCapitaAgentDurationDeltaRate?: number | null
}

export interface OverviewDailyTrendPoint {
  /** Start of the local calendar day as ISO-8601 UTC string */
  bucketStart: string
  /** Local calendar date label YYYY-MM-DD */
  date: string
  totalTokens: number
  inputTokens: number
  normalOutputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export interface OverviewSevenDayTotals {
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export interface OverviewSevenDayTrend {
  days: OverviewDailyTrendPoint[]
  totals: OverviewSevenDayTotals
  previousTotals: OverviewSevenDayTotals
  comparison: OverviewComparisonDeltas
}

export const OVERVIEW_TREND_RANGES = [
  'today',
  'yesterday',
  'last_7d',
  'this_week',
  'last_week',
  'last_30d',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'this_year',
] as const

export type OverviewTrendRange = (typeof OVERVIEW_TREND_RANGES)[number]

export interface OverviewTrendQueryParams {
  range?: OverviewTrendRange
  /** Signed minutes east of UTC (e.g. +480 for UTC+8, -300 for UTC-5). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
}

export interface OverviewTrendPoint {
  /** Start of the bucket as ISO-8601 UTC string */
  bucketStart: string
  /** Local bucket key: `YYYY-MM-DD HH:00` for '1h' buckets, `YYYY-MM-DD` for '1d' buckets */
  label: string
  totalTokens: number
  inputTokens: number
  normalOutputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export interface OverviewTrendResponse {
  range: OverviewTrendRange
  bucket: '1h' | '1d'
  generatedAt: string
  tzOffsetMinutes: number
  timeRange: TelemetryTimeRange
  previousTimeRange: TelemetryTimeRange
  points: OverviewTrendPoint[]
  previousPoints: OverviewTrendPoint[]
  totals: OverviewSevenDayTotals
  previousTotals: OverviewSevenDayTotals
  comparison: OverviewComparisonDeltas
}

export interface OverviewRealtimeMinutePoint {
  /** Start of the 1-minute UTC bucket as ISO-8601 UTC string */
  bucketStart: string
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export interface OverviewRealtimeTotals {
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export type OverviewRealtimeRankingDimension = 'device' | 'project' | 'member'
export type OverviewRealtimeRankingStat = 'latest' | 'median' | 'max'

export interface OverviewRealtimeRankingItem {
  key: string
  label: string
  activeMinutes: number
  lastBucketStart: string
  latestTokens: number
  medianTokens: number
  maxTokens: number
  latestCostUsd: number
  medianCostUsd: number
  maxCostUsd: number
}

/** Project and device identity is private to the personal dashboard. */
export type OverviewRealtimeRankings =
  | { devices: OverviewRealtimeRankingItem[]; projects: OverviewRealtimeRankingItem[]; members?: never }
  | { members: OverviewRealtimeRankingItem[]; devices?: never; projects?: never }

export interface OverviewRealtimeResponse {
  generatedAt: string
  windowMinutes: number
  points: OverviewRealtimeMinutePoint[]
  totals: OverviewRealtimeTotals
  /** Personal only, keyed by wire ID. */
  projectNames?: Record<string, string>
  rankings: OverviewRealtimeRankings
}

export type OverviewRankingSortBy = 'tokens' | 'cost'

export interface OverviewRankingsQueryParams {
  range?: OverviewTrendRange
  /** Signed minutes east of UTC (e.g. +480 for UTC+8, -300 for UTC-5). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
}

export interface OverviewRankingItem {
  key: string
  label: string
  totalTokens: number
  estimatedCostUsd: number
  requestCount: number
  turnCount: number
  avatarUrl?: string | null
  initials?: string
}

export interface OverviewRankingsTotals {
  totalTokens: number
  estimatedCostUsd: number
}

export interface OverviewRankingsResponse {
  range: OverviewTrendRange
  generatedAt: string
  tzOffsetMinutes: number
  timeRange: TelemetryTimeRange
  totals: OverviewRankingsTotals
  models: OverviewRankingItem[]
  harnesses: OverviewRankingItem[]
  /** Personal view only (omitted in Organization view to protect member device privacy) */
  devices?: OverviewRankingItem[]
  /** Organization view only */
  members?: OverviewRankingItem[]
}

export interface OverviewHeatmapQueryParams {
  /** Signed minutes east of UTC (e.g. +480 for UTC+8, -300 for UTC-5). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
}

export interface OverviewHeatmapDay {
  /** Local calendar date label YYYY-MM-DD */
  date: string
  /** Start of the local calendar day as ISO-8601 UTC string */
  bucketStart: string
  totalTokens: number
  estimatedCostUsd: number
  turnCount: number
  requestCount: number
}

export interface OverviewHeatmapSummary {
  activeDays: number
  longestStreakDays: number
  currentStreakDays: number
  totalTokens: number
  estimatedCostUsd: number
  maxDailyTokens: number
}

export interface OverviewHeatmapResponse {
  generatedAt: string
  tzOffsetMinutes: number
  timeRange: TelemetryTimeRange
  days: OverviewHeatmapDay[]
  summary: OverviewHeatmapSummary
}

export interface PersonalOverviewDashboardResponse {
  generatedAt: string
  tzOffsetMinutes: number
  todayRange: TelemetryTimeRange
  yesterdayRange: TelemetryTimeRange
  today: PersonalOverviewTodayMetrics
  yesterdaySameTime: OverviewYesterdaySameTimeMetrics
  comparison: OverviewComparisonDeltas
  registeredDeviceCount: number
  last7d: OverviewSevenDayTrend
}

export interface OrganizationOverviewDashboardResponse {
  organization: {
    id: number
    slug: string
    name: string
    avatarUrl: string | null
    role: OrganizationRole
    memberCount: number
  }
  generatedAt: string
  tzOffsetMinutes: number
  todayRange: TelemetryTimeRange
  yesterdayRange: TelemetryTimeRange
  today: OrganizationOverviewTodayMetrics
  yesterdaySameTime: OverviewYesterdaySameTimeMetrics
  comparison: OverviewComparisonDeltas
  viewerRanking: OrganizationOverviewViewerRanking
  last7d: OverviewSevenDayTrend
}

export interface PersonalModelsToolsQueryParams {
  range?: OverviewTrendRange
  /** Signed minutes east of UTC (e.g. +480 for UTC+8, -300 for UTC-5). Defaults to 0 (UTC). */
  tzOffsetMinutes?: number
  harness?: string
  model?: string
}

export interface PersonalModelsToolsSummary extends OverviewTokenBreakdown {
  totalTokens: number
  outputTokens: number
  estimatedCostUsd: number
  cacheSavingsUsd: number
  /** cacheReadTokens / (inputTokens + cacheReadTokens), clamped 0..1 */
  cacheHitRate: number
  /** reasoningTokens / outputTokens, clamped 0..1 */
  reasoningShare: number
  requestCount: number
  turnCount: number
  errorCount: number
  /** errorCount / requestCount, clamped 0..1 */
  errorRate: number
  /** Weighted output generation speed (outputTokens / s) across valid-duration requests */
  outputTokensPerSec: number | null
  avgTurnDurationMs: number | null
  avgLatencyMs: number | null
  avgTtftMs: number | null
  activeModelCount: number
  activeHarnessCount: number
  activeReasoningEffortCount: number
}

export interface PersonalModelsToolsPairShare {
  key: string
  label: string
  totalTokens: number
  share: number
}

export interface PersonalModelEfficiencyItem extends OverviewTokenBreakdown {
  key: string
  label: string
  totalTokens: number
  outputTokens: number
  tokenShare: number
  estimatedCostUsd: number
  costShare: number
  cacheSavingsUsd: number
  cacheHitRate: number
  reasoningShare: number
  requestCount: number
  turnCount: number
  errorCount: number
  outputTokensPerSec: number | null
  avgTurnDurationMs: number | null
  avgLatencyMs: number | null
  avgTtftMs: number | null
  /** Dominant reasoning effort used with this model (by tokens), or null when unavailable */
  primaryReasoningEffort: string | null
  /** Top harnesses invoking this model */
  harnesses: PersonalModelsToolsPairShare[]
}

export interface PersonalHarnessEfficiencyItem extends OverviewTokenBreakdown {
  key: string
  label: string
  totalTokens: number
  outputTokens: number
  tokenShare: number
  estimatedCostUsd: number
  costShare: number
  cacheSavingsUsd: number
  cacheHitRate: number
  reasoningShare: number
  requestCount: number
  turnCount: number
  errorCount: number
  outputTokensPerSec: number | null
  avgTurnDurationMs: number | null
  avgLatencyMs: number | null
  avgTtftMs: number | null
  /** Top models used inside this harness */
  topModels: PersonalModelsToolsPairShare[]
  /** Dominant reasoning effort used inside this harness, or null when unavailable */
  primaryReasoningEffort: string | null
}

export interface PersonalReasoningEffortItem {
  key: string
  totalTokens: number
  tokenShare: number
  outputTokens: number
  reasoningTokens: number
  reasoningShare: number
  estimatedCostUsd: number
  costShare: number
  cacheHitRate: number
  requestCount: number
  turnCount: number
  outputTokensPerSec: number | null
  avgTurnDurationMs: number | null
  avgLatencyMs: number | null
  topModels: PersonalModelsToolsPairShare[]
}

export interface PersonalHarnessModelPoint extends OverviewTokenBreakdown {
  key: string
  harness: string
  model: string
  totalTokens: number
  outputTokens: number
  tokenShare: number
  estimatedCostUsd: number
  costShare: number
  cacheSavingsUsd: number
  cacheHitRate: number
  reasoningShare: number
  requestCount: number
  turnCount: number
  errorCount: number
  /** Sum of reliable request durations (`duration_ms > 0`) for this (harness, model) combination */
  totalDurationMs: number
  outputTokensPerSec: number | null
  avgTurnDurationMs: number | null
  avgLatencyMs: number | null
  avgTtftMs: number | null
}

export interface PersonalModelsToolsResponse {
  range: OverviewTrendRange
  generatedAt: string
  tzOffsetMinutes: number
  timeRange: TelemetryTimeRange
  filters: {
    harness: string | null
    model: string | null
  }
  filterOptions: {
    harnesses: string[]
    models: string[]
  }
  summary: PersonalModelsToolsSummary
  topModel: PersonalModelEfficiencyItem | null
  topHarness: PersonalHarnessEfficiencyItem | null
  models: PersonalModelEfficiencyItem[]
  harnesses: PersonalHarnessEfficiencyItem[]
  harnessModels: PersonalHarnessModelPoint[]
  reasoningEfforts: PersonalReasoningEffortItem[]
}
