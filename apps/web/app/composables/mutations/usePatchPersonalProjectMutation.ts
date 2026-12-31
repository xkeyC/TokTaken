import type {
  OverviewRealtimeResponse,
  PatchPersonalProjectRequest,
  PersonalAnalyticsDashboardResponse,
  PersonalProjectDirectoryResponse,
  PersonalProjectEntry,
  WireId,
} from '@toktaken/shared'
import type { QueryClient } from '@tanstack/vue-query'
import { useMutation, useQueryClient } from '@tanstack/vue-query'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import {
  patchPersonalAnalyticsProjectName,
  patchProjectDirectoryEntry,
  patchRealtimeResponseProjectName,
} from '~/lib/personal-projects'
import { queryKeys } from '~/lib/query-keys'
import { personalProjectService } from '~/services/personal-project.service'
import { getRealtimeTelemetryWsManager } from '~/services/realtime-ws.service'

export interface PatchPersonalProjectVariables {
  projectId: WireId
  payload: PatchPersonalProjectRequest
}

/**
 * 在不整卡重刷的前提下，将刚保存/清空的项目备注同步写入：
 * 1. 当前账户的项目目录缓存
 * 2. 当前账户的个人分析缓存（breakdowns.projects 与 recentTurns）
 * 3. 当前账户的实时看板缓存与 WebSocket 个人基线（保持版本号不变）
 */
export function syncUpdatedPersonalProjectCaches(
  queryClient: QueryClient,
  userId: number | null,
  entry: PersonalProjectEntry,
  wsManager?: { patchPersonalProjectName: (projectId: WireId, displayName: string) => void } | null
): void {
  const projectsPrefix =
    userId !== null ? queryKeys.projects.personal(userId) : queryKeys.projects.all

  queryClient.setQueriesData<PersonalProjectDirectoryResponse>(
    { queryKey: projectsPrefix },
    (prev) => patchProjectDirectoryEntry(prev, entry)
  )

  const dashboardPrefix =
    userId !== null
      ? ([...queryKeys.analytics.all, 'dashboard', 'personal', userId] as const)
      : ([...queryKeys.analytics.all, 'dashboard', 'personal'] as const)

  queryClient.setQueriesData<PersonalAnalyticsDashboardResponse>(
    { queryKey: dashboardPrefix },
    (prev) => patchPersonalAnalyticsProjectName(prev, entry.projectId, entry.displayName)
  )

  const realtimeKey =
    userId !== null
      ? queryKeys.analytics.personalRealtime(userId)
      : queryKeys.analytics.personalRealtime()

  queryClient.setQueriesData<OverviewRealtimeResponse>({ queryKey: realtimeKey }, (prev) =>
    patchRealtimeResponseProjectName(prev, entry.projectId, entry.displayName)
  )

  wsManager?.patchPersonalProjectName(entry.projectId, entry.displayName)
}

export function usePatchPersonalProjectMutation() {
  const queryClient = useQueryClient()
  const { user } = useAuthSessionQuery()
  const runtimeConfig = useRuntimeConfig()

  return useMutation({
    mutationFn: ({ projectId, payload }: PatchPersonalProjectVariables) =>
      personalProjectService.patchProject(projectId, payload),
    onSuccess: (entry) => {
      const wsManager = import.meta.client
        ? getRealtimeTelemetryWsManager(runtimeConfig.public.apiBaseUrl)
        : null
      syncUpdatedPersonalProjectCaches(queryClient, user.value?.id ?? null, entry, wsManager)
      if (user.value?.id !== undefined) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projects.personal(user.value.id),
        })
      }
    },
  })
}
