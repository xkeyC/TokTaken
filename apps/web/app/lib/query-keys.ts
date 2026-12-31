import type {
  OrganizationLeaderboardQueryParams,
  OrganizationTrendsQueryParams,
  OverviewHeatmapQueryParams,
  OverviewQueryParams,
  OverviewRankingsQueryParams,
  OverviewTrendQueryParams,
  PersonalAnalyticsQueryParams,
  PersonalModelsToolsQueryParams,
  PersonalProjectQueryParams,
  PublicLeaderboardQueryParams,
  PublicProfileQueryParams,
  TelemetrySummaryQuery,
  TelemetryTimeSeriesQuery,
} from '@toktaken/shared'

/**
 * Centralized TanStack Query key factory.
 * Every query hook in `app/composables/queries/` MUST derive its key from here
 * to keep cache invalidation predictable across a large dashboard.
 */
export const queryKeys = {
  analytics: {
    all: ['analytics'] as const,
    personalOverview: (params: OverviewQueryParams) =>
      [...queryKeys.analytics.all, 'overview', 'personal', params] as const,
    organizationOverview: (organizationId: number, params: OverviewQueryParams) =>
      [...queryKeys.analytics.all, 'overview', 'organization', organizationId, params] as const,
    personalTrend: (params: OverviewTrendQueryParams) =>
      [...queryKeys.analytics.all, 'trend', 'personal', params] as const,
    organizationTrend: (organizationId: number, params: OverviewTrendQueryParams) =>
      [...queryKeys.analytics.all, 'trend', 'organization', organizationId, params] as const,
    personalRealtime: (userId?: number | null) =>
      userId !== undefined && userId !== null
        ? ([...queryKeys.analytics.all, 'realtime', 'personal', userId] as const)
        : ([...queryKeys.analytics.all, 'realtime', 'personal'] as const),
    organizationRealtime: (organizationId: number) =>
      [...queryKeys.analytics.all, 'realtime', 'organization', organizationId] as const,
    personalDashboard: (userId: number, params: PersonalAnalyticsQueryParams) =>
      [...queryKeys.analytics.all, 'dashboard', 'personal', userId, params] as const,
    personalRankings: (params: OverviewRankingsQueryParams) =>
      [...queryKeys.analytics.all, 'rankings', 'personal', params] as const,
    organizationRankings: (organizationId: number, params: OverviewRankingsQueryParams) =>
      [...queryKeys.analytics.all, 'rankings', 'organization', organizationId, params] as const,
    organizationLeaderboard: (organizationId: number, params: OrganizationLeaderboardQueryParams) =>
      [...queryKeys.analytics.all, 'leaderboard', 'organization', organizationId, params] as const,
    organizationTrends: (organizationId: number, params: OrganizationTrendsQueryParams) =>
      [...queryKeys.analytics.all, 'trends', 'organization', organizationId, params] as const,
    personalHeatmap: (params: OverviewHeatmapQueryParams) =>
      [...queryKeys.analytics.all, 'heatmap', 'personal', params] as const,
    organizationHeatmap: (organizationId: number, params: OverviewHeatmapQueryParams) =>
      [...queryKeys.analytics.all, 'heatmap', 'organization', organizationId, params] as const,
    personalModelsTools: (params: PersonalModelsToolsQueryParams) =>
      [...queryKeys.analytics.all, 'models-tools', 'personal', params] as const,
  },
  projects: {
    all: ['projects'] as const,
    personal: (userId: number) => [...queryKeys.projects.all, 'personal', userId] as const,
    directory: (userId: number, params: PersonalProjectQueryParams) =>
      [...queryKeys.projects.personal(userId), 'directory', params] as const,
  },
  auth: {
    all: ['auth'] as const,
    session: () => [...queryKeys.auth.all, 'session'] as const,
  },
  devices: {
    all: ['devices'] as const,
    list: (scopeKey?: string) => [...queryKeys.devices.all, 'list', scopeKey ?? 'default'] as const,
    cliVersion: () => [...queryKeys.devices.all, 'cli-version'] as const,
  },
  deviceAuth: {
    all: ['device-auth'] as const,
    preview: (token: string) => [...queryKeys.deviceAuth.all, 'preview', token] as const,
  },
  organizations: {
    all: ['organizations'] as const,
    list: () => [...queryKeys.organizations.all, 'list'] as const,
    detail: (id: number) => [...queryKeys.organizations.all, 'detail', id] as const,
    inviteLink: (id: number) => [...queryKeys.organizations.all, 'invite-link', id] as const,
  },
  invitations: {
    all: ['invitations'] as const,
    preview: (token: string) => [...queryKeys.invitations.all, 'preview', token] as const,
  },
  publicProfile: {
    all: ['public-profile'] as const,
    detail: (slug: string, params: PublicProfileQueryParams) =>
      [...queryKeys.publicProfile.all, slug, params] as const,
    ownPreview: (params: PublicProfileQueryParams) =>
      [...queryKeys.publicProfile.all, 'own-preview', params] as const,
  },
  publicLeaderboard: {
    all: ['public-leaderboard'] as const,
    list: (params: PublicLeaderboardQueryParams) =>
      [...queryKeys.publicLeaderboard.all, params] as const,
  },
  telemetry: {
    all: ['telemetry'] as const,
    summary: (query: TelemetrySummaryQuery) =>
      [...queryKeys.telemetry.all, 'summary', query] as const,
    timeSeries: (query: TelemetryTimeSeriesQuery) =>
      [...queryKeys.telemetry.all, 'time-series', query] as const,
  },
} as const
