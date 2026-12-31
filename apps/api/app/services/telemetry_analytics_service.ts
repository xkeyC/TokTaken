import { inject } from '@adonisjs/core'
import { LOW_CONFIDENCE_TURN_CAP_MS, resolveProjectDisplayName } from '@toktaken/shared'
import type {
  OrganizationAnalyticsDashboardResponse,
  OrganizationAnalyticsMemberItem,
  OrganizationAnalyticsQueryParams,
  OrganizationAnalyticsSummary,
  OrganizationOverviewDashboardResponse,
  OverviewComparisonDeltas,
  OverviewDailyTrendPoint,
  OverviewHeatmapQueryParams,
  OverviewHeatmapResponse,
  OverviewQueryParams,
  OverviewRankingsQueryParams,
  OverviewRankingsResponse,
  OverviewRealtimeResponse,
  OverviewSevenDayTotals,
  OverviewSevenDayTrend,
  OverviewTrendPoint,
  OverviewTrendQueryParams,
  OverviewTrendRange,
  OverviewTrendResponse,
  OverviewYesterdaySameTimeMetrics,
  PersonalAnalyticsDashboardResponse,
  PersonalAnalyticsQueryParams,
  PersonalAnalyticsSummary,
  PersonalModelsToolsQueryParams,
  PersonalModelsToolsResponse,
  PersonalOverviewDashboardResponse,
  TelemetryAnalyticsDeviceOption,
  TelemetryBreakdownItem,
  TelemetryFilter,
  TelemetryRangePreset,
  TelemetryRecentTurnItem,
  TelemetrySummaryMetrics,
  TelemetryTimeRange,
  TelemetryTimeSeriesPoint,
  TimeBucketInterval,
} from '@toktaken/shared'
import { OrganizationNotFoundException } from '#exceptions/organization_exception'
import type Device from '#models/device'
import DeviceRepository from '#repositories/device_repository'
import OrganizationRepository from '#repositories/organization_repository'
import {
  buildActivityHeatmap,
  resolveActivityHeatmapWindow,
} from '#services/activity_heatmap_aggregator'
import {
  readBreakdownGroups,
  readOwnerBreakdowns,
  readTopPairs,
} from '#services/analytics_breakdowns'
import ModelPricingService from '#services/model_pricing_service'
import ProjectService from '#services/project_service'
import {
  buildDimensionRankingItems,
  buildModelRankingItems,
  computeOrganizationViewerRanking,
} from '#services/overview_rankings_aggregator'
import {
  formatLocalTrendBucketLabel,
  resolveOverviewTrendWindow,
} from '#services/overview_trend_windows'
import {
  buildPersonalModelsToolsAnalytics,
  MAX_PAIR_SHARES,
  MAX_EFFORT_TOP_MODELS,
} from '#services/personal_models_tools_aggregator'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import {
  RealtimeTelemetryStoreContract,
  type RealtimeBucketPayload,
} from '#telemetry/realtime/realtime_store_contract'

const BUCKET_SECONDS: Readonly<Record<TimeBucketInterval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '6h': 21600,
  '1d': 86400,
}

const RANGE_MS: Readonly<Record<TelemetryRangePreset, number>> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

const DEFAULT_BUCKET_BY_RANGE: Readonly<Record<TelemetryRangePreset, TimeBucketInterval>> = {
  '24h': '1h',
  '7d': '6h',
  '30d': '1d',
}

const BREAKDOWN_LIMIT = 12
const SCATTER_POINT_LIMIT = 1_000
const RECENT_TURNS_LIMIT = 20
const DAY_MS = 24 * 60 * 60 * 1000
const OVERVIEW_TREND_DAYS = 7
const MAX_OVERVIEW_TURN_DURATION_MS = LOW_CONFIDENCE_TURN_CAP_MS

/**
 * Storage-agnostic analytical service for Personal and Organization Token Analytics.
 *
 * Strictly depends only on `TelemetryStoreContract`, `DeviceRepository`, and
 * `OrganizationRepository` (never SQL or concrete telemetry drivers), resolving
 * control-plane metadata and membership in application memory so the analytical
 * store can migrate cleanly to Apache Doris with zero cross-plane SQL JOINs.
 */
@inject()
export default class TelemetryAnalyticsService {
  constructor(
    private readonly telemetryStore: TelemetryStoreContract,
    private readonly deviceRepository: DeviceRepository,
    private readonly organizationRepository: OrganizationRepository,
    private readonly modelPricingService: ModelPricingService,
    private readonly realtimeStore: RealtimeTelemetryStoreContract,
    private readonly projects: ProjectService
  ) {}

  async getPersonalOverview(
    userId: number,
    params: OverviewQueryParams = {}
  ): Promise<PersonalOverviewDashboardResponse> {
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const {
      generatedAt,
      todayRange,
      yesterdayRange,
      sevenDayStartMs,
      sevenDayRange,
      prevSevenDayRange,
    } = resolveOverviewWindows(tzOffsetMinutes)
    const filters: TelemetryFilter = { ownerUserIds: [userId] }

    const [todaySummary, yesterdaySummary, last7d, userDevices] = await Promise.all([
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange: todayRange,
        filters,
      }),
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange: yesterdayRange,
        filters,
      }),
      this.buildSevenDayTrend(
        filters,
        tzOffsetMinutes,
        sevenDayStartMs,
        sevenDayRange,
        prevSevenDayRange
      ),
      this.deviceRepository.listPersonalByOwner(userId),
    ])

    const { todayBase, yesterdaySameTime, comparison } = this.buildOverviewComparison(
      todaySummary,
      yesterdaySummary
    )

    return {
      generatedAt,
      tzOffsetMinutes,
      todayRange,
      yesterdayRange,
      today: {
        ...todayBase,
        activeProjectCount: todaySummary.activeProjectCount ?? 0,
        activeDeviceCount: todaySummary.activeDeviceCount ?? 0,
      },
      yesterdaySameTime,
      comparison,
      registeredDeviceCount: userDevices.length,
      last7d,
    }
  }

  async getOrganizationOverview(
    userId: number,
    organizationId: number,
    params: OverviewQueryParams = {}
  ): Promise<OrganizationOverviewDashboardResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    const memberUserIds = members.map((member) => member.userId)
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const {
      generatedAt,
      todayRange,
      yesterdayRange,
      sevenDayStartMs,
      sevenDayRange,
      prevSevenDayRange,
    } = resolveOverviewWindows(tzOffsetMinutes)
    const filters: TelemetryFilter = { ownerUserIds: memberUserIds }

    const [todaySummary, todayMemberBreakdowns, yesterdaySummary, last7d] = await Promise.all([
      this.telemetryStore.querySummary({
        timeRange: todayRange,
        filters,
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
      }),
      readOwnerBreakdowns(this.telemetryStore, todayRange, filters),
      this.telemetryStore.querySummary({
        timeRange: yesterdayRange,
        filters,
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
      }),
      this.buildSevenDayTrend(
        filters,
        tzOffsetMinutes,
        sevenDayStartMs,
        sevenDayRange,
        prevSevenDayRange
      ),
    ])

    const { todayBase, yesterdaySameTime, comparison } = this.buildOverviewComparison(
      todaySummary,
      yesterdaySummary
    )

    const activeMemberCount = todaySummary.activeUserCount ?? 0
    const totalTurnDurationMs = todaySummary.totalTurnDurationMs ?? 0
    const activeTurnDurationMemberCount =
      todaySummary.activeTurnDurationUserCount ?? activeMemberCount
    const perCapitaAgentDurationMs =
      activeTurnDurationMemberCount > 0
        ? Math.round(totalTurnDurationMs / activeTurnDurationMemberCount)
        : null

    const yesterdayActiveMemberCount = yesterdaySummary.activeUserCount ?? 0
    const yesterdayTotalTurnDurationMs = yesterdaySummary.totalTurnDurationMs ?? 0
    const yesterdayTurnDurationMemberCount =
      yesterdaySummary.activeTurnDurationUserCount ?? yesterdayActiveMemberCount
    const yesterdayPerCapitaAgentDurationMs =
      yesterdayTurnDurationMemberCount > 0
        ? Math.round(yesterdayTotalTurnDurationMs / yesterdayTurnDurationMemberCount)
        : null

    const perCapitaAgentDurationDeltaRate =
      perCapitaAgentDurationMs !== null && yesterdayPerCapitaAgentDurationMs !== null
        ? computeDeltaRate(perCapitaAgentDurationMs, yesterdayPerCapitaAgentDurationMs)
        : null

    const viewerRanking = computeOrganizationViewerRanking({
      viewerUserId: userId,
      memberBreakdowns: todayMemberBreakdowns,
      modelPricingService: this.modelPricingService,
      activeMemberCount,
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
      generatedAt,
      tzOffsetMinutes,
      todayRange,
      yesterdayRange,
      today: {
        ...todayBase,
        activeMemberCount,
        totalTurnDurationMs,
        activeTurnDurationMemberCount,
        perCapitaAgentDurationMs,
      },
      yesterdaySameTime: {
        ...yesterdaySameTime,
        perCapitaAgentDurationMs: yesterdayPerCapitaAgentDurationMs,
      },
      comparison: {
        ...comparison,
        perCapitaAgentDurationDeltaRate,
      },
      viewerRanking,
      last7d,
    }
  }

  async getPersonalRealtime(userId: number): Promise<OverviewRealtimeResponse> {
    const [, personalDevices] = await Promise.all([
      this.realtimeStore.ensureHydrated(this.telemetryStore),
      this.deviceRepository.listPersonalByOwner(userId),
    ])

    const snapshot = this.realtimeStore.buildPersonalSnapshot(
      userId,
      personalDevices.map((device) => ({ id: device.id, name: device.name }))
    )
    const rows = snapshot.rankings.projects ?? []
    snapshot.projectNames = await this.projects.names(
      userId,
      rows.map((row) => row.key)
    )
    for (const row of rows) row.label = snapshot.projectNames[row.key] ?? row.label
    return snapshot
  }

  async getPersonalRealtimeBuckets(userId: number, nowMs = Date.now()) {
    const [, personalDevices] = await Promise.all([
      this.realtimeStore.ensureHydrated(this.telemetryStore, nowMs),
      this.deviceRepository.listPersonalByOwner(userId),
    ])

    return this.#withProjectLabels(
      userId,
      this.realtimeStore.buildPersonalBucketSnapshot(
        userId,
        personalDevices.map((device) => ({ id: device.id, name: device.name })),
        nowMs
      )
    )
  }

  async getPersonalRealtimeBucketDelta(
    userId: number,
    changes: Parameters<RealtimeTelemetryStoreContract['buildPersonalBucketDelta']>[2],
    nowMs = Date.now()
  ) {
    const personalDevices = await this.deviceRepository.listPersonalByOwner(userId)
    return this.#withProjectLabels(
      userId,
      this.realtimeStore.buildPersonalBucketDelta(
        userId,
        personalDevices.map((device) => ({ id: device.id, name: device.name })),
        changes,
        nowMs
      )
    )
  }

  /**
   * The realtime store only knows project IDs. Visible project labels are replaced with the
   * owner's directory names (alias, masked label, short code) in one batched lookup.
   */
  async #withProjectLabels(userId: number, payload: RealtimeBucketPayload) {
    const visible = payload.labels.filter((label) => label[0] === 'project' && label[2] !== null)
    if (!visible.length) return payload
    const names = await this.projects.names(
      userId,
      visible.map((label) => label[1])
    )
    for (const label of visible) label[2] = names[label[1]] ?? label[2]
    return payload
  }

  async getOrganizationRealtime(
    userId: number,
    organizationId: number
  ): Promise<OverviewRealtimeResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const [, members] = await Promise.all([
      this.realtimeStore.ensureHydrated(this.telemetryStore),
      this.organizationRepository.listMembers(organizationId),
    ])

    return this.realtimeStore.buildOrganizationSnapshot(
      members.map((member) => ({ userId: member.userId, displayName: member.displayName }))
    )
  }

  async getPersonalTrend(
    userId: number,
    params: OverviewTrendQueryParams = {}
  ): Promise<OverviewTrendResponse> {
    return this.buildOverviewTrendResponse({ ownerUserIds: [userId] }, params)
  }

  async getOrganizationTrend(
    userId: number,
    organizationId: number,
    params: OverviewTrendQueryParams = {}
  ): Promise<OverviewTrendResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    const memberUserIds = members.map((member) => member.userId)

    return this.buildOverviewTrendResponse({ ownerUserIds: memberUserIds }, params)
  }

  async getPersonalRankings(
    userId: number,
    params: OverviewRankingsQueryParams = {}
  ): Promise<OverviewRankingsResponse> {
    return this.buildOverviewRankingsResponse(
      { ownerUserIds: [userId] },
      { mode: 'personal', userId },
      params
    )
  }

  async getOrganizationRankings(
    userId: number,
    organizationId: number,
    params: OverviewRankingsQueryParams = {}
  ): Promise<OverviewRankingsResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    const memberUserIds = members.map((member) => member.userId)

    return this.buildOverviewRankingsResponse(
      { ownerUserIds: memberUserIds },
      { mode: 'organization', members },
      params
    )
  }

  async getPersonalHeatmap(
    userId: number,
    params: OverviewHeatmapQueryParams = {}
  ): Promise<OverviewHeatmapResponse> {
    return this.buildOverviewHeatmapResponse({ ownerUserIds: [userId] }, params)
  }

  async getOrganizationHeatmap(
    userId: number,
    organizationId: number,
    params: OverviewHeatmapQueryParams = {}
  ): Promise<OverviewHeatmapResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    const memberUserIds = members.map((member) => member.userId)

    return this.buildOverviewHeatmapResponse({ ownerUserIds: memberUserIds }, params)
  }

  async getPersonalModelsTools(
    userId: number,
    params: PersonalModelsToolsQueryParams = {}
  ): Promise<PersonalModelsToolsResponse> {
    const range: OverviewTrendRange = params.range ?? 'last_7d'
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const win = resolveOverviewTrendWindow(range, tzOffsetMinutes)
    const baseScopeFilter: TelemetryFilter = { ownerUserIds: [userId] }
    const activeFilter: TelemetryFilter = {
      ...baseScopeFilter,
      ...(params.harness ? { harnesses: [params.harness] } : {}),
      ...(params.model ? { models: [params.model] } : {}),
    }

    const scope = { timeRange: win.timeRange, filters: activeFilter }
    const withDuration = {
      ...scope,
      includeTurnDuration: true,
      maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
    }
    const harnessModel = { dimension: 'harness', secondaryDimension: 'model' } as const
    const effortModel = { dimension: 'reasoningEffort', secondaryDimension: 'model' } as const
    const [
      summary,
      modelBreakdowns,
      harnessBreakdowns,
      reasoningEffortBreakdowns,
      scatterPoints,
      harnessEffortBreakdowns,
      filterValues,
    ] = await Promise.all([
      this.telemetryStore.querySummary({
        ...scope,
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
      }),
      readBreakdownGroups(this.telemetryStore, { ...withDuration, dimension: 'model' }),
      readBreakdownGroups(this.telemetryStore, { ...withDuration, dimension: 'harness' }),
      readBreakdownGroups(this.telemetryStore, { ...withDuration, dimension: 'reasoningEffort' }),
      this.telemetryStore.queryBreakdown({
        ...withDuration,
        ...harnessModel,
        limit: SCATTER_POINT_LIMIT,
      }),
      readTopPairs(this.telemetryStore, {
        ...scope,
        dimension: 'harness',
        secondaryDimension: 'reasoningEffort',
        topPairs: { perKey: 1 },
      }),
      this.telemetryStore.queryFilterValues({
        timeRange: win.timeRange,
        filters: baseScopeFilter,
      }),
    ])

    // The scatter plot is display-only. If a driver omits materialized costs, the
    // pricing fallback needs all models used by the group, even its smallest ones.
    const modelPairs = (
      dimensions: typeof harnessModel | typeof effortModel,
      rows: TelemetryBreakdownItem[],
      topPairs: { perKey: number; perSecondaryKey: number }
    ) => {
      const query = { ...scope, ...dimensions }
      return rows.some((row) => typeof row.totalCostUsd !== 'number')
        ? readBreakdownGroups(this.telemetryStore, { ...query, includeTurnCount: false })
        : readTopPairs(this.telemetryStore, { ...query, topPairs })
    }
    const [harnessModelBreakdowns, effortModelBreakdowns] = await Promise.all([
      scatterPoints.length < SCATTER_POINT_LIMIT
        ? scatterPoints
        : modelPairs(harnessModel, harnessBreakdowns, {
            perKey: MAX_PAIR_SHARES,
            perSecondaryKey: MAX_PAIR_SHARES,
          }),
      modelPairs(effortModel, reasoningEffortBreakdowns, {
        perKey: MAX_EFFORT_TOP_MODELS,
        perSecondaryKey: 1,
      }),
    ])

    const aggregated = buildPersonalModelsToolsAnalytics({
      summary,
      modelBreakdowns,
      harnessBreakdowns,
      reasoningEffortBreakdowns,
      harnessModelBreakdowns,
      scatterPoints,
      effortModelBreakdowns,
      harnessEffortBreakdowns,
      modelPricingService: this.modelPricingService,
    })

    return {
      range,
      generatedAt: win.generatedAt,
      tzOffsetMinutes,
      timeRange: win.timeRange,
      filters: {
        harness: params.harness ?? null,
        model: params.model ?? null,
      },
      filterOptions: {
        harnesses: filterValues.harnesses,
        models: filterValues.models,
      },
      ...aggregated,
    }
  }

  async getPersonalDashboard(
    userId: number,
    params: PersonalAnalyticsQueryParams = {}
  ): Promise<PersonalAnalyticsDashboardResponse> {
    const { range, bucket, bucketMs, fromMs, toMs, timeRange } = resolveTimeWindow(
      params.range,
      params.bucket
    )

    const baseScopeFilter: TelemetryFilter = {
      ownerUserIds: [userId],
    }

    const activeFilter: TelemetryFilter = {
      ...baseScopeFilter,
      ...(params.projectId ? { projectIds: [params.projectId] } : {}),
      ...(params.deviceId ? { deviceIds: [params.deviceId] } : {}),
      ...(params.harness ? { harnesses: [params.harness] } : {}),
      ...(params.model ? { models: [params.model] } : {}),
      ...(params.requestType ? { requestTypes: [params.requestType] } : {}),
    }

    const [
      rawSummary,
      rawTimeSeries,
      modelBreakdown,
      requestTypeBreakdown,
      harnessBreakdown,
      deviceBreakdown,
      reasoningEffortBreakdown,
      projectBreakdown,
      rawRecentTurns,
      filterValues,
      userDevices,
    ] = await Promise.all([
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange,
        filters: activeFilter,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryTimeSeries({ timeRange, bucket, filters: activeFilter }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'model',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'requestType',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'harness',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'deviceId',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'reasoningEffort',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'projectId',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
      }),
      this.telemetryStore.queryRecentTurns({
        timeRange,
        filters: activeFilter,
        limit: RECENT_TURNS_LIMIT,
      }),
      this.telemetryStore.queryFilterValues({ timeRange, filters: baseScopeFilter }),
      this.deviceRepository.listPersonalByOwner(userId),
    ])

    const deviceMap = new Map<string, Device>(userDevices.map((device) => [device.id, device]))

    const summary: PersonalAnalyticsSummary = {
      ...rawSummary,
      avgTurnDurationMs: rawSummary.avgTurnDurationMs ?? null,
      cacheHitRate: computeClampedRate(
        rawSummary.cacheReadTokens,
        rawSummary.inputTokens + rawSummary.cacheReadTokens
      ),
      reasoningShare: computeClampedRate(rawSummary.reasoningTokens, rawSummary.outputTokens),
      errorRate: computeClampedRate(rawSummary.errorCount, rawSummary.requestCount),
    }

    const timeSeries = zeroFillTimeSeries(rawTimeSeries, fromMs, toMs, bucketMs)

    const enrichedDevicesBreakdown: TelemetryBreakdownItem[] = deviceBreakdown.map((item) => ({
      ...item,
      label: deviceMap.get(item.key)?.name ?? formatFallbackDeviceName(item.key),
    }))

    const projectNames = await this.projects.names(userId, [
      ...rawRecentTurns.map((t) => t.projectId),
      ...projectBreakdown.map((item) => item.key),
    ])
    const projects = projectBreakdown.map((item) => ({
      ...item,
      label: projectNames[item.key] ?? resolveProjectDisplayName(null),
    }))
    const enrichedRecentTurns: TelemetryRecentTurnItem[] = rawRecentTurns.map((turn) => {
      const device = deviceMap.get(turn.deviceId)
      return {
        ...turn,
        projectDisplayName: turn.projectId
          ? projectNames[turn.projectId]
          : resolveProjectDisplayName(null),
        deviceName: device?.name ?? formatFallbackDeviceName(turn.deviceId),
        deviceKind: device?.kind ?? 'other',
      }
    })

    const deviceOptions: TelemetryAnalyticsDeviceOption[] = filterValues.deviceIds
      .map((deviceId) => {
        const device = deviceMap.get(deviceId)
        return {
          id: deviceId,
          name: device?.name ?? formatFallbackDeviceName(deviceId),
          kind: device?.kind ?? 'other',
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))

    return {
      range,
      bucket,
      timeRange,
      summary,
      timeSeries,
      breakdowns: {
        models: modelBreakdown,
        requestTypes: requestTypeBreakdown,
        harnesses: harnessBreakdown,
        devices: enrichedDevicesBreakdown,
        projects,
        reasoningEfforts: reasoningEffortBreakdown,
      },
      recentTurns: enrichedRecentTurns,
      filterOptions: {
        devices: deviceOptions,
        harnesses: filterValues.harnesses,
        models: filterValues.models,
        requestTypes: filterValues.requestTypes,
        reasoningEfforts: filterValues.reasoningEfforts,
      },
    }
  }

  /**
   * Aggregated WakaTime-style Organization View analytics across all current members
   * of an organization. Intentionally returns ONLY aggregated team metrics and member
   * totals — never private device names/keys or raw turn/session records.
   */
  async getOrganizationDashboard(
    userId: number,
    organizationId: number,
    params: OrganizationAnalyticsQueryParams = {}
  ): Promise<OrganizationAnalyticsDashboardResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    const memberUserIds = members.map((member) => member.userId)

    const { range, bucket, bucketMs, fromMs, toMs, timeRange } = resolveTimeWindow(
      params.range,
      params.bucket
    )

    const baseScopeFilter: TelemetryFilter = {
      ownerUserIds: memberUserIds,
    }

    const activeFilter: TelemetryFilter = {
      ...baseScopeFilter,
      ...(params.harness ? { harnesses: [params.harness] } : {}),
      ...(params.model ? { models: [params.model] } : {}),
      ...(params.requestType ? { requestTypes: [params.requestType] } : {}),
    }

    const [
      rawSummary,
      rawTimeSeries,
      modelBreakdown,
      requestTypeBreakdown,
      harnessBreakdown,
      reasoningEffortBreakdown,
      rawMemberBreakdown,
      filterValues,
    ] = await Promise.all([
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange,
        filters: activeFilter,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryTimeSeries({ timeRange, bucket, filters: activeFilter }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'model',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'requestType',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'harness',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      this.telemetryStore.queryBreakdown({
        timeRange,
        dimension: 'reasoningEffort',
        filters: activeFilter,
        limit: BREAKDOWN_LIMIT,
        includeCacheWriteByTtl: true,
      }),
      readOwnerBreakdowns(this.telemetryStore, timeRange, activeFilter),
      this.telemetryStore.queryFilterValues({ timeRange, filters: baseScopeFilter }),
    ])

    const statsByUserId = new Map<number, TelemetryBreakdownItem>()
    for (const item of rawMemberBreakdown) {
      const parsedUserId = Number(item.key)
      if (Number.isInteger(parsedUserId) && parsedUserId > 0) {
        statsByUserId.set(parsedUserId, item)
      }
    }

    const memberItems: OrganizationAnalyticsMemberItem[] = members
      .map((member) => {
        const stats = statsByUserId.get(member.userId)
        const inputTokens = stats?.inputTokens ?? 0
        const outputTokens = stats?.outputTokens ?? 0
        const cacheReadTokens = stats?.cacheReadTokens ?? 0
        const cacheWriteTokens = stats?.cacheWriteTokens ?? 0
        const reasoningTokens = stats?.reasoningTokens ?? 0
        const totalTokens = stats?.totalTokens ?? 0

        return {
          userId: member.userId,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
          initials: member.initials,
          role: member.role,
          requestCount: stats?.requestCount ?? 0,
          turnCount: stats?.turnCount ?? 0,
          errorCount: stats?.errorCount ?? 0,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          totalTokens,
          cacheHitRate: computeClampedRate(cacheReadTokens, inputTokens + cacheReadTokens),
          avgLatencyMs: stats?.avgLatencyMs ?? null,
        }
      })
      .sort((a, b) => {
        if (b.totalTokens !== a.totalTokens) {
          return b.totalTokens - a.totalTokens
        }
        return a.displayName.localeCompare(b.displayName)
      })

    const activeMemberCount = memberItems.filter((member) => member.totalTokens > 0).length

    const organizationSummary = { ...rawSummary }
    delete organizationSummary.activeProjectCount
    const summary: OrganizationAnalyticsSummary = {
      ...organizationSummary,
      avgTurnDurationMs: rawSummary.avgTurnDurationMs ?? null,
      cacheHitRate: computeClampedRate(
        rawSummary.cacheReadTokens,
        rawSummary.inputTokens + rawSummary.cacheReadTokens
      ),
      reasoningShare: computeClampedRate(rawSummary.reasoningTokens, rawSummary.outputTokens),
      errorRate: computeClampedRate(rawSummary.errorCount, rawSummary.requestCount),
      memberCount: members.length,
      activeMemberCount,
    }

    const timeSeries = zeroFillTimeSeries(rawTimeSeries, fromMs, toMs, bucketMs)

    return {
      organization: {
        id: organization.id,
        slug: organization.slug,
        name: organization.name,
        avatarUrl: organization.avatarUrl,
        role: organization.role,
        memberCount: members.length,
      },
      range,
      bucket,
      timeRange,
      summary,
      timeSeries,
      breakdowns: {
        models: modelBreakdown,
        requestTypes: requestTypeBreakdown,
        harnesses: harnessBreakdown,
        reasoningEfforts: reasoningEffortBreakdown,
      },
      members: memberItems,
      filterOptions: {
        harnesses: filterValues.harnesses,
        models: filterValues.models,
        requestTypes: filterValues.requestTypes,
        reasoningEfforts: filterValues.reasoningEfforts,
      },
    }
  }

  private buildOverviewComparison(
    todaySummary: TelemetrySummaryMetrics,
    yesterdaySummary: TelemetrySummaryMetrics
  ): {
    todayBase: {
      inputTokens: number
      normalOutputTokens: number
      reasoningTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      totalTokens: number
      outputTokens: number
      estimatedCostUsd: number
      cacheSavingsUsd: number
      turnCount: number
      requestCount: number
      errorCount: number
      avgTurnDurationMs: number | null
    }
    yesterdaySameTime: OverviewYesterdaySameTimeMetrics
    comparison: OverviewComparisonDeltas
  } {
    const reasoningTokens = Math.min(todaySummary.outputTokens, todaySummary.reasoningTokens)
    const normalOutputTokens = Math.max(0, todaySummary.outputTokens - reasoningTokens)

    const todayBase = {
      inputTokens: todaySummary.inputTokens,
      normalOutputTokens,
      reasoningTokens,
      cacheReadTokens: todaySummary.cacheReadTokens,
      cacheWriteTokens: todaySummary.cacheWriteTokens,
      totalTokens: todaySummary.totalTokens,
      outputTokens: todaySummary.outputTokens,
      estimatedCostUsd: Math.max(0, todaySummary.totalCostUsd),
      cacheSavingsUsd: Math.max(0, todaySummary.cacheSavingsUsd ?? 0),
      turnCount: todaySummary.turnCount,
      requestCount: todaySummary.requestCount,
      errorCount: todaySummary.errorCount,
      avgTurnDurationMs: todaySummary.avgTurnDurationMs ?? null,
    }

    const yesterdaySameTime: OverviewYesterdaySameTimeMetrics = {
      totalTokens: yesterdaySummary.totalTokens,
      estimatedCostUsd: Math.max(0, yesterdaySummary.totalCostUsd),
      turnCount: yesterdaySummary.turnCount,
      requestCount: yesterdaySummary.requestCount,
      avgTurnDurationMs: yesterdaySummary.avgTurnDurationMs ?? null,
    }

    const comparison: OverviewComparisonDeltas = {
      totalTokensDeltaRate: computeDeltaRate(todayBase.totalTokens, yesterdaySameTime.totalTokens),
      estimatedCostDeltaRate: computeDeltaRate(
        todayBase.estimatedCostUsd,
        yesterdaySameTime.estimatedCostUsd
      ),
      turnCountDeltaRate: computeDeltaRate(todayBase.turnCount, yesterdaySameTime.turnCount),
      requestCountDeltaRate: computeDeltaRate(
        todayBase.requestCount,
        yesterdaySameTime.requestCount
      ),
    }

    return { todayBase, yesterdaySameTime, comparison }
  }

  private async buildSevenDayTrend(
    filters: TelemetryFilter,
    tzOffsetMinutes: number,
    sevenDayStartMs: number,
    sevenDayRange: TelemetryTimeRange,
    prevSevenDayRange: TelemetryTimeRange
  ): Promise<OverviewSevenDayTrend> {
    const [dailySeries, prevSevenDaySummary] = await Promise.all([
      this.telemetryStore.queryTimeSeries({
        timeRange: sevenDayRange,
        bucket: '1d',
        tzOffsetMinutes,
        filters,
      }),
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange: prevSevenDayRange,
        filters,
      }),
    ])

    const dailyByBucketMs = indexSeriesByBucketMs(dailySeries)

    const days: OverviewDailyTrendPoint[] = []
    let totalTokens = 0
    let totalEstimatedCostUsd = 0
    let totalTurnCount = 0
    let totalRequestCount = 0

    for (let dayIndex = 0; dayIndex < OVERVIEW_TREND_DAYS; dayIndex++) {
      const bucketStartMs = sevenDayStartMs + dayIndex * DAY_MS
      const point = dailyByBucketMs.get(bucketStartMs)

      const outputTokens = point?.outputTokens ?? 0
      const reasoningTokens = Math.min(outputTokens, point?.reasoningTokens ?? 0)
      const normalOutputTokens = Math.max(0, outputTokens - reasoningTokens)
      const dayTotalTokens = point?.totalTokens ?? 0
      const dayTurnCount = point?.turnCount ?? 0
      const dayRequestCount = point?.requestCount ?? 0
      const dayCost = Math.max(0, point?.totalCostUsd ?? 0)

      totalTokens += dayTotalTokens
      totalEstimatedCostUsd += dayCost
      totalTurnCount += dayTurnCount
      totalRequestCount += dayRequestCount

      days.push({
        bucketStart: new Date(bucketStartMs).toISOString(),
        date: formatLocalDateLabel(bucketStartMs, tzOffsetMinutes),
        totalTokens: dayTotalTokens,
        inputTokens: point?.inputTokens ?? 0,
        normalOutputTokens,
        reasoningTokens,
        cacheReadTokens: point?.cacheReadTokens ?? 0,
        cacheWriteTokens: point?.cacheWriteTokens ?? 0,
        estimatedCostUsd: dayCost,
        turnCount: dayTurnCount,
        requestCount: dayRequestCount,
      })
    }

    const totals: OverviewSevenDayTotals = {
      totalTokens,
      estimatedCostUsd: roundUsd4(totalEstimatedCostUsd),
      turnCount: totalTurnCount,
      requestCount: totalRequestCount,
    }

    const previousTotals: OverviewSevenDayTotals = {
      totalTokens: prevSevenDaySummary.totalTokens,
      estimatedCostUsd: Math.max(0, prevSevenDaySummary.totalCostUsd),
      turnCount: prevSevenDaySummary.turnCount,
      requestCount: prevSevenDaySummary.requestCount,
    }

    const comparison: OverviewComparisonDeltas = {
      totalTokensDeltaRate: computeDeltaRate(totals.totalTokens, previousTotals.totalTokens),
      estimatedCostDeltaRate: computeDeltaRate(
        totals.estimatedCostUsd,
        previousTotals.estimatedCostUsd
      ),
      turnCountDeltaRate: computeDeltaRate(totals.turnCount, previousTotals.turnCount),
      requestCountDeltaRate: computeDeltaRate(totals.requestCount, previousTotals.requestCount),
    }

    return {
      days,
      totals,
      previousTotals,
      comparison,
    }
  }

  private async buildOverviewTrendResponse(
    filters: TelemetryFilter,
    params: OverviewTrendQueryParams
  ): Promise<OverviewTrendResponse> {
    const range: OverviewTrendRange = params.range ?? 'last_7d'
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const win = resolveOverviewTrendWindow(range, tzOffsetMinutes)

    const [currentSeries, currentSummary, previousSeries, previousSummary] = await Promise.all([
      this.telemetryStore.queryTimeSeries({
        timeRange: win.timeRange,
        bucket: win.bucket,
        tzOffsetMinutes,
        filters,
      }),
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange: win.timeRange,
        filters,
      }),
      this.telemetryStore.queryTimeSeries({
        timeRange: win.previousTimeRange,
        bucket: win.bucket,
        tzOffsetMinutes,
        filters,
      }),
      this.telemetryStore.querySummary({
        maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
        timeRange: win.previousTimeRange,
        filters,
      }),
    ])

    const currentPoints = this.buildTrendPoints(
      currentSeries,
      win.currentStartMs,
      win.currentBucketCount,
      win.bucketMs,
      win.bucket,
      tzOffsetMinutes
    )

    const previousPoints = this.buildTrendPoints(
      previousSeries,
      win.previousStartMs,
      win.previousBucketCount,
      win.bucketMs,
      win.bucket,
      tzOffsetMinutes
    )

    const totals: OverviewSevenDayTotals = {
      totalTokens: currentSummary.totalTokens,
      estimatedCostUsd: Math.max(0, currentSummary.totalCostUsd),
      turnCount: currentSummary.turnCount,
      requestCount: currentSummary.requestCount,
    }

    const previousTotals: OverviewSevenDayTotals = {
      totalTokens: previousSummary.totalTokens,
      estimatedCostUsd: Math.max(0, previousSummary.totalCostUsd),
      turnCount: previousSummary.turnCount,
      requestCount: previousSummary.requestCount,
    }

    const comparison: OverviewComparisonDeltas = {
      totalTokensDeltaRate: computeDeltaRate(totals.totalTokens, previousTotals.totalTokens),
      estimatedCostDeltaRate: computeDeltaRate(
        totals.estimatedCostUsd,
        previousTotals.estimatedCostUsd
      ),
      turnCountDeltaRate: computeDeltaRate(totals.turnCount, previousTotals.turnCount),
      requestCountDeltaRate: computeDeltaRate(totals.requestCount, previousTotals.requestCount),
    }

    return {
      range,
      bucket: win.bucket,
      generatedAt: win.generatedAt,
      tzOffsetMinutes,
      timeRange: win.timeRange,
      previousTimeRange: win.previousTimeRange,
      points: currentPoints,
      previousPoints,
      totals,
      previousTotals,
      comparison,
    }
  }

  private buildTrendPoints(
    series: readonly TelemetryTimeSeriesPoint[],
    startMs: number,
    bucketCount: number,
    bucketMs: number,
    bucket: '1h' | '1d',
    tzOffsetMinutes: number
  ): OverviewTrendPoint[] {
    const byBucketMs = indexSeriesByBucketMs(series)
    const points: OverviewTrendPoint[] = []

    for (let index = 0; index < bucketCount; index++) {
      const bucketStartMs = startMs + index * bucketMs
      const point = byBucketMs.get(bucketStartMs)

      const outputTokens = point?.outputTokens ?? 0
      const reasoningTokens = Math.min(outputTokens, point?.reasoningTokens ?? 0)
      const normalOutputTokens = Math.max(0, outputTokens - reasoningTokens)
      const estimatedCostUsd = Math.max(0, point?.totalCostUsd ?? 0)

      points.push({
        bucketStart: new Date(bucketStartMs).toISOString(),
        label: formatLocalTrendBucketLabel(bucketStartMs, tzOffsetMinutes, bucket),
        totalTokens: point?.totalTokens ?? 0,
        inputTokens: point?.inputTokens ?? 0,
        normalOutputTokens,
        reasoningTokens,
        cacheReadTokens: point?.cacheReadTokens ?? 0,
        cacheWriteTokens: point?.cacheWriteTokens ?? 0,
        estimatedCostUsd,
        turnCount: point?.turnCount ?? 0,
        requestCount: point?.requestCount ?? 0,
      })
    }

    return points
  }

  private async buildOverviewRankingsResponse(
    filters: TelemetryFilter,
    scope:
      | { mode: 'personal'; userId: number }
      | {
          mode: 'organization'
          members: Array<{
            userId: number
            displayName: string
            avatarUrl: string | null
            initials: string
          }>
        },
    params: OverviewRankingsQueryParams
  ): Promise<OverviewRankingsResponse> {
    const range: OverviewTrendRange = params.range ?? 'last_7d'
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const win = resolveOverviewTrendWindow(range, tzOffsetMinutes)
    const scopeQuery = { timeRange: win.timeRange, filters }

    const [summary, modelBreakdowns, harnessBreakdowns, thirdBreakdowns, personalDevices] =
      await Promise.all([
        this.telemetryStore.querySummary({
          maxTurnDurationMs: MAX_OVERVIEW_TURN_DURATION_MS,
          timeRange: win.timeRange,
          filters,
        }),
        readBreakdownGroups(this.telemetryStore, { ...scopeQuery, dimension: 'model' }),
        readBreakdownGroups(this.telemetryStore, { ...scopeQuery, dimension: 'harness' }),
        scope.mode === 'personal'
          ? readBreakdownGroups(this.telemetryStore, { ...scopeQuery, dimension: 'deviceId' })
          : readOwnerBreakdowns(this.telemetryStore, win.timeRange, filters),
        scope.mode === 'personal'
          ? this.deviceRepository.listPersonalByOwner(scope.userId)
          : Promise.resolve<Device[]>([]),
      ])

    const models = buildModelRankingItems(modelBreakdowns, this.modelPricingService)
    const harnesses = buildDimensionRankingItems({
      primaryBreakdowns: harnessBreakdowns,
      modelPricingService: this.modelPricingService,
      resolveLabel: (key) => key,
    })

    const totalCostUsd = Math.max(0, summary.totalCostUsd)

    const baseResponse: OverviewRankingsResponse = {
      range,
      generatedAt: win.generatedAt,
      tzOffsetMinutes,
      timeRange: win.timeRange,
      totals: {
        totalTokens: summary.totalTokens,
        estimatedCostUsd: totalCostUsd,
      },
      models,
      harnesses,
    }

    if (scope.mode === 'personal') {
      const deviceNameById = new Map<string, string>(
        personalDevices.map((device) => [device.id, device.name])
      )
      baseResponse.devices = buildDimensionRankingItems({
        primaryBreakdowns: thirdBreakdowns,
        modelPricingService: this.modelPricingService,
        resolveLabel: (id) => deviceNameById.get(id) ?? formatFallbackDeviceName(id),
      })
    } else {
      const memberById = new Map(
        scope.members.map((member) => [String(member.userId), member] as const)
      )
      baseResponse.members = buildDimensionRankingItems({
        primaryBreakdowns: thirdBreakdowns,
        modelPricingService: this.modelPricingService,
        resolveLabel: (id) => memberById.get(id)?.displayName ?? `成员 #${id}`,
        resolveMeta: (id) => {
          const member = memberById.get(id)
          if (!member) return undefined
          return {
            avatarUrl: member.avatarUrl,
            initials: member.initials,
          }
        },
      })
    }

    return baseResponse
  }

  private async buildOverviewHeatmapResponse(
    filters: TelemetryFilter,
    params: OverviewHeatmapQueryParams
  ): Promise<OverviewHeatmapResponse> {
    const tzOffsetMinutes = normalizeTzOffsetMinutes(params.tzOffsetMinutes)
    const win = resolveActivityHeatmapWindow(tzOffsetMinutes)

    const dailySeries = await this.telemetryStore.queryTimeSeries({
      timeRange: win.timeRange,
      bucket: '1d',
      tzOffsetMinutes,
      filters,
    })

    const { days, summary } = buildActivityHeatmap({
      startMs: win.startMs,
      tzOffsetMinutes,
      dailySeries,
    })

    return {
      generatedAt: win.generatedAt,
      tzOffsetMinutes,
      timeRange: win.timeRange,
      days,
      summary,
    }
  }
}

function normalizeTzOffsetMinutes(rawOffset: number | undefined): number {
  if (typeof rawOffset !== 'number' || !Number.isFinite(rawOffset)) {
    return 0
  }
  return Math.max(-720, Math.min(840, Math.trunc(rawOffset)))
}

function resolveOverviewWindows(tzOffsetMinutes: number, nowMs = Date.now()) {
  const offsetMs = tzOffsetMinutes * 60_000
  const localTodayStartMs = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS
  const todayStartMs = localTodayStartMs - offsetMs
  const elapsedMs = Math.min(DAY_MS, Math.max(1_000, nowMs - todayStartMs))

  const todayRange: TelemetryTimeRange = {
    from: new Date(todayStartMs).toISOString(),
    to: new Date(todayStartMs + elapsedMs).toISOString(),
  }

  const yesterdayStartMs = todayStartMs - DAY_MS
  const yesterdayRange: TelemetryTimeRange = {
    from: new Date(yesterdayStartMs).toISOString(),
    to: new Date(yesterdayStartMs + elapsedMs).toISOString(),
  }

  const sevenDayStartMs = todayStartMs - (OVERVIEW_TREND_DAYS - 1) * DAY_MS
  const sevenDayEndMs = todayStartMs + DAY_MS
  const sevenDayRange: TelemetryTimeRange = {
    from: new Date(sevenDayStartMs).toISOString(),
    to: new Date(sevenDayEndMs).toISOString(),
  }

  const prevSevenDayStartMs = sevenDayStartMs - OVERVIEW_TREND_DAYS * DAY_MS
  const prevSevenDayRange: TelemetryTimeRange = {
    from: new Date(prevSevenDayStartMs).toISOString(),
    to: new Date(sevenDayStartMs).toISOString(),
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    todayRange,
    yesterdayRange,
    sevenDayStartMs,
    sevenDayRange,
    prevSevenDayRange,
  }
}

function formatLocalDateLabel(bucketStartMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(bucketStartMs + tzOffsetMinutes * 60_000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function indexSeriesByBucketMs(
  points: readonly TelemetryTimeSeriesPoint[]
): Map<number, TelemetryTimeSeriesPoint> {
  const map = new Map<number, TelemetryTimeSeriesPoint>()
  for (const point of points) {
    const parsedMs = Date.parse(point.bucketStart)
    if (!Number.isNaN(parsedMs)) {
      map.set(parsedMs, point)
    }
  }
  return map
}

function roundUsd4(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.round(value * 10_000) / 10_000
}

function computeDeltaRate(today: number, yesterday: number): number | null {
  if (!Number.isFinite(yesterday) || yesterday <= 0) {
    return null
  }
  const rate = (today - yesterday) / yesterday
  return Math.round(rate * 10_000) / 10_000
}

function resolveTimeWindow(
  rawRange: TelemetryRangePreset | undefined,
  rawBucket: TimeBucketInterval | undefined
) {
  const range: TelemetryRangePreset = rawRange ?? '7d'
  const bucket: TimeBucketInterval = rawBucket ?? DEFAULT_BUCKET_BY_RANGE[range]
  const bucketMs = BUCKET_SECONDS[bucket] * 1000
  const toMs = Math.ceil(Date.now() / bucketMs) * bucketMs
  const fromMs = toMs - RANGE_MS[range]
  const timeRange: TelemetryTimeRange = {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  }

  return { range, bucket, bucketMs, fromMs, toMs, timeRange }
}

function zeroFillTimeSeries(
  points: TelemetryTimeSeriesPoint[],
  fromMs: number,
  toMs: number,
  bucketMs: number
): TelemetryTimeSeriesPoint[] {
  const byBucketMs = new Map<number, TelemetryTimeSeriesPoint>()
  for (const point of points) {
    const parsedMs = Date.parse(point.bucketStart)
    if (!Number.isNaN(parsedMs)) {
      byBucketMs.set(parsedMs, point)
    }
  }

  const filled: TelemetryTimeSeriesPoint[] = []
  for (let ts = fromMs; ts < toMs; ts += bucketMs) {
    const existing = byBucketMs.get(ts)
    if (existing) {
      filled.push(existing)
    } else {
      filled.push({
        bucketStart: new Date(ts).toISOString(),
        dimensions: {},
        eventCount: 0,
        requestCount: 0,
        turnCount: 0,
        errorCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        avgLatencyMs: null,
        avgTtftMs: null,
      })
    }
  }

  return filled
}

function computeClampedRate(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) {
    return 0
  }
  const ratio = numerator / denominator
  return Math.min(1, Math.max(0, ratio))
}

function formatFallbackDeviceName(deviceId: string): string {
  return deviceId.slice(0, 8)
}
