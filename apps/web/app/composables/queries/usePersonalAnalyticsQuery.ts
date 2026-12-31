import type {
  PersonalAnalyticsQueryParams,
  TelemetryRangePreset,
} from '@toktaken/shared'
import type { MaybeRefOrGetter } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { computed, toValue } from 'vue'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import { useWorkspaceScope } from '~/composables/shared/useWorkspaceScope'
import { normalizeProjectWireId } from '~/lib/personal-projects'
import { keepPreviousWithinAccount } from '~/lib/account-placeholder'
import { queryKeys } from '~/lib/query-keys'
import { defaultBucketForRange } from '~/lib/telemetry-format'
import { analyticsService } from '~/services/analytics.service'

export function usePersonalAnalyticsQuery(options: {
  range?: MaybeRefOrGetter<TelemetryRangePreset>
  projectId?: MaybeRefOrGetter<string | null | undefined>
  enabled?: MaybeRefOrGetter<boolean>
} = {}) {
  const { user } = useAuthSessionQuery()
  const { isOrganizationScope } = useWorkspaceScope()

  const userId = computed(() => user.value?.id ?? null)

  const params = computed<PersonalAnalyticsQueryParams>(() => {
    const range = toValue(options.range) ?? '7d'
    const projectId = normalizeProjectWireId(toValue(options.projectId))
    return {
      range,
      bucket: defaultBucketForRange(range),
      ...(projectId ? { projectId } : {}),
    }
  })

  const isEnabled = computed(
    () =>
      userId.value !== null &&
      !isOrganizationScope.value &&
      (options.enabled === undefined ? true : Boolean(toValue(options.enabled)))
  )

  const query = useQuery({
    queryKey: computed(() => queryKeys.analytics.personalDashboard(userId.value ?? 0, params.value)),
    queryFn: () => analyticsService.fetchPersonalAnalytics(params.value),
    enabled: isEnabled,
    placeholderData: keepPreviousWithinAccount(() => userId.value),
    staleTime: 30_000,
    retry: 1,
  })

  const errorMessage = computed(() => {
    const err = query.error.value as { data?: { error?: { message?: string } } } | null
    return err?.data?.error?.message ?? '无法加载个人项目用量数据，请检查网络后重试。'
  })

  return {
    ...query,
    analytics: computed(() => query.data.value ?? null),
    isInitialLoading: computed(() => isEnabled.value && query.isPending.value && !query.data.value),
    isLoadFailed: computed(() => isEnabled.value && query.isError.value && !query.data.value),
    errorMessage,
  }
}
