import type {
  ApiSuccessResponse,
  OrganizationLeaderboardQueryParams,
  OrganizationLeaderboardResponse,
  OrganizationOverviewDashboardResponse,
  OrganizationTrendsQueryParams,
  OrganizationTrendsResponse,
  OverviewHeatmapQueryParams,
  OverviewHeatmapResponse,
  OverviewQueryParams,
  OverviewRankingsQueryParams,
  OverviewRankingsResponse,
  OverviewRealtimeResponse,
  OverviewTrendQueryParams,
  OverviewTrendResponse,
  PersonalAnalyticsDashboardResponse,
  PersonalAnalyticsQueryParams,
  PersonalModelsToolsQueryParams,
  PersonalModelsToolsResponse,
  PersonalOverviewDashboardResponse,
} from '@toktaken/shared'
import { isWireId } from '@toktaken/shared'
import { useApiClient } from '~/lib/api-client'

/**
 * Pure HTTP transport adapter for personal and organization token analytics endpoints.
 * UI components MUST NOT call services directly; consume via query composables.
 */
export const analyticsService = {
  async fetchPersonalOverview(
    params: OverviewQueryParams
  ): Promise<PersonalOverviewDashboardResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<PersonalOverviewDashboardResponse>>(
      '/api/v1/analytics/overview/personal',
      { query }
    )
    return response.data
  },

  async fetchOrganizationOverview(
    organizationId: number,
    params: OverviewQueryParams
  ): Promise<OrganizationOverviewDashboardResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OrganizationOverviewDashboardResponse>>(
      `/api/v1/analytics/overview/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchPersonalTrend(params: OverviewTrendQueryParams): Promise<OverviewTrendResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewTrendResponse>>(
      '/api/v1/analytics/trend/personal',
      { query }
    )
    return response.data
  },

  async fetchOrganizationTrend(
    organizationId: number,
    params: OverviewTrendQueryParams
  ): Promise<OverviewTrendResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewTrendResponse>>(
      `/api/v1/analytics/trend/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchPersonalRealtime(): Promise<OverviewRealtimeResponse> {
    const client = useApiClient()
    const response = await client<ApiSuccessResponse<OverviewRealtimeResponse>>(
      '/api/v1/analytics/realtime/personal'
    )
    return response.data
  },

  async fetchOrganizationRealtime(organizationId: number): Promise<OverviewRealtimeResponse> {
    const client = useApiClient()
    const response = await client<ApiSuccessResponse<OverviewRealtimeResponse>>(
      `/api/v1/analytics/realtime/organizations/${organizationId}`
    )
    return response.data
  },

  async fetchPersonalRankings(
    params: OverviewRankingsQueryParams
  ): Promise<OverviewRankingsResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewRankingsResponse>>(
      '/api/v1/analytics/rankings/personal',
      { query }
    )
    return response.data
  },

  async fetchOrganizationRankings(
    organizationId: number,
    params: OverviewRankingsQueryParams
  ): Promise<OverviewRankingsResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewRankingsResponse>>(
      `/api/v1/analytics/rankings/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchOrganizationLeaderboard(
    organizationId: number,
    params: OrganizationLeaderboardQueryParams
  ): Promise<OrganizationLeaderboardResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.sortBy) query.sortBy = params.sortBy
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }
    if (params.limit !== undefined) {
      query.limit = params.limit
    }

    const response = await client<ApiSuccessResponse<OrganizationLeaderboardResponse>>(
      `/api/v1/analytics/leaderboard/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchOrganizationTrends(
    organizationId: number,
    params: OrganizationTrendsQueryParams
  ): Promise<OrganizationTrendsResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OrganizationTrendsResponse>>(
      `/api/v1/analytics/trends/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchPersonalHeatmap(params: OverviewHeatmapQueryParams): Promise<OverviewHeatmapResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewHeatmapResponse>>(
      '/api/v1/analytics/heatmap/personal',
      { query }
    )
    return response.data
  },

  async fetchOrganizationHeatmap(
    organizationId: number,
    params: OverviewHeatmapQueryParams
  ): Promise<OverviewHeatmapResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }

    const response = await client<ApiSuccessResponse<OverviewHeatmapResponse>>(
      `/api/v1/analytics/heatmap/organizations/${organizationId}`,
      { query }
    )
    return response.data
  },

  async fetchPersonalModelsTools(
    params: PersonalModelsToolsQueryParams
  ): Promise<PersonalModelsToolsResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.range) query.range = params.range
    if (params.tzOffsetMinutes !== undefined) {
      query.tzOffsetMinutes = params.tzOffsetMinutes
    }
    if (params.harness) query.harness = params.harness
    if (params.model) query.model = params.model

    const response = await client<ApiSuccessResponse<PersonalModelsToolsResponse>>(
      '/api/v1/analytics/models-tools/personal',
      { query }
    )
    return response.data
  },

  async fetchPersonalAnalytics(
    params: PersonalAnalyticsQueryParams = {}
  ): Promise<PersonalAnalyticsDashboardResponse> {
    const client = useApiClient()
    const query: Record<string, string> = {}
    if (params.range) query.range = params.range
    if (params.bucket) query.bucket = params.bucket
    if (params.projectId && isWireId(params.projectId)) query.projectId = params.projectId
    if (params.deviceId) query.deviceId = params.deviceId
    if (params.harness) query.harness = params.harness
    if (params.model) query.model = params.model
    if (params.requestType) query.requestType = params.requestType

    const response = await client<ApiSuccessResponse<PersonalAnalyticsDashboardResponse>>(
      '/api/v1/analytics/personal',
      { query }
    )
    return response.data
  },
}
