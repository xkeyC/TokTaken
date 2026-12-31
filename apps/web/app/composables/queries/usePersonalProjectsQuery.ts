import type { PersonalProjectQueryParams } from '@toktaken/shared'
import type { MaybeRefOrGetter } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { computed, toValue } from 'vue'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import { useWorkspaceScope } from '~/composables/shared/useWorkspaceScope'
import {
  formatPersonalProjectError,
  PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE,
} from '~/lib/personal-projects'
import { keepPreviousWithinAccount } from '~/lib/account-placeholder'
import { queryKeys } from '~/lib/query-keys'
import { personalProjectService } from '~/services/personal-project.service'

export function usePersonalProjectsQuery(options: {
  page?: MaybeRefOrGetter<number>
  pageSize?: MaybeRefOrGetter<number>
  search?: MaybeRefOrGetter<string>
  enabled?: MaybeRefOrGetter<boolean>
} = {}) {
  const { user } = useAuthSessionQuery()
  const { isOrganizationScope } = useWorkspaceScope()

  const userId = computed(() => user.value?.id ?? null)

  const params = computed<PersonalProjectQueryParams>(() => {
    const page = Math.max(1, Math.trunc(toValue(options.page) ?? 1))
    const pageSize = Math.max(
      1,
      Math.min(100, Math.trunc(toValue(options.pageSize) ?? PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE))
    )
    const search = toValue(options.search)?.trim() || undefined
    return {
      page,
      pageSize,
      ...(search ? { search } : {}),
    }
  })

  const isEnabled = computed(
    () =>
      userId.value !== null &&
      !isOrganizationScope.value &&
      (options.enabled === undefined ? true : Boolean(toValue(options.enabled)))
  )

  const query = useQuery({
    queryKey: computed(() => queryKeys.projects.directory(userId.value ?? 0, params.value)),
    queryFn: () => personalProjectService.fetchProjects(params.value),
    enabled: isEnabled,
    placeholderData: keepPreviousWithinAccount(() => userId.value),
    staleTime: 15_000,
    retry: 1,
  })

  const errorMessage = computed(() =>
    formatPersonalProjectError(query.error.value, '无法加载项目目录，请检查网络后重试')
  )

  return {
    ...query,
    directory: computed(() => query.data.value ?? null),
    entries: computed(() => query.data.value?.entries ?? []),
    total: computed(() => query.data.value?.total ?? 0),
    page: computed(() => query.data.value?.page ?? params.value.page ?? 1),
    pageSize: computed(
      () => query.data.value?.pageSize ?? params.value.pageSize ?? PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE
    ),
    isInitialLoading: computed(() => isEnabled.value && query.isPending.value && !query.data.value),
    isLoadFailed: computed(() => isEnabled.value && query.isError.value && !query.data.value),
    errorMessage,
  }
}
