import type { AnalyticsScopeRef, AuthSessionResponse } from '@toktaken/shared'
import { useQueryClient } from '@tanstack/vue-query'
import { computed, watch } from 'vue'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import { clearPersonalProjectCaches } from '~/lib/personal-project-isolation'
import { queryKeys } from '~/lib/query-keys'
import {
  buildScopeOrgManagePath,
  buildScopeOrgRankingsPath,
  buildScopeOrgTrendsPath,
  buildScopeOverviewPath,
  isOrganizationAdminScope,
  parseScopeFromPath,
  readStoredScopeHeader,
  resolveScopeSwitchTarget,
  writeStoredScopeHeader,
} from '~/lib/scope-routes'
import { getRealtimeTelemetryWsManager } from '~/services/realtime-ws.service'

export function toScopeHeader(scope: AnalyticsScopeRef): string {
  if (scope.type === 'organization') {
    return `org:${scope.slug}`
  }
  return 'personal'
}

export function useWorkspaceScope() {
  const route = useRoute()
  const queryClient = useQueryClient()
  const runtimeConfig = useRuntimeConfig()
  const { user, isPending: isSessionPending } = useAuthSessionQuery()
  const selectedScopeHeader = useState<string | null>('toktaken-workspace-scope', () =>
    readStoredScopeHeader()
  )

  const routeScope = computed(() => parseScopeFromPath(route.path))

  const availableScopes = computed<AnalyticsScopeRef[]>(() => {
    if (!user.value) return []
    if (user.value.availableScopes.length > 0) {
      return user.value.availableScopes
    }
    return [user.value.activeScope]
  })

  const personalScope = computed<AnalyticsScopeRef | null>(
    () => availableScopes.value.find((scope) => scope.type === 'personal') ?? null
  )

  const organizationScopes = computed<AnalyticsScopeRef[]>(() =>
    availableScopes.value.filter((scope) => scope.type === 'organization')
  )

  const routeOrganizationSlug = computed<string | null>(() =>
    routeScope.value.mode === 'organization' ? routeScope.value.slug : null
  )

  const routeOrganizationScope = computed<AnalyticsScopeRef | null>(() => {
    if (!routeOrganizationSlug.value) return null
    return (
      organizationScopes.value.find((scope) => scope.slug === routeOrganizationSlug.value) ?? null
    )
  })

  const isRouteOrganizationNotFound = computed(
    () =>
      Boolean(routeOrganizationSlug.value) &&
      Boolean(user.value) &&
      !isSessionPending.value &&
      !routeOrganizationScope.value
  )

  const activeScope = computed<AnalyticsScopeRef | null>(() => {
    if (!user.value) return null

    if (routeScope.value.mode === 'personal') {
      return personalScope.value ?? user.value.activeScope
    }

    if (routeScope.value.mode === 'organization') {
      return routeOrganizationScope.value
    }

    if (!selectedScopeHeader.value) {
      return personalScope.value ?? user.value.activeScope
    }

    const matched = availableScopes.value.find(
      (scope) => toScopeHeader(scope) === selectedScopeHeader.value
    )
    return matched ?? personalScope.value ?? user.value.activeScope
  })

  watch(
    [routeScope, routeOrganizationScope],
    ([parsed, matchedOrg]) => {
      if (parsed.mode === 'personal') {
        selectedScopeHeader.value = 'personal'
        writeStoredScopeHeader('personal')
        return
      }
      if (parsed.mode === 'organization' && matchedOrg) {
        const header = toScopeHeader(matchedOrg)
        selectedScopeHeader.value = header
        writeStoredScopeHeader(header)
      }
    },
    { immediate: true }
  )

  const isOrganizationScope = computed(() => activeScope.value?.type === 'organization')
  const isOrganizationAdmin = computed(() => isOrganizationAdminScope(activeScope.value))

  function clearPersonalScopeData() {
    const wsManager = import.meta.client
      ? getRealtimeTelemetryWsManager(runtimeConfig.public.apiBaseUrl)
      : null
    clearPersonalProjectCaches(queryClient, wsManager)
  }

  watch(
    isOrganizationScope,
    (inOrg, wasInOrg) => {
      if (inOrg && !wasInOrg) {
        clearPersonalScopeData()
      }
    },
    { flush: 'sync' }
  )

  const activeOrganizationId = computed<number | null>(() => {
    if (activeScope.value?.type !== 'organization') return null
    const parsed = Number(activeScope.value.id)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
  })

  const activeScopeLabel = computed(() => {
    if (routeScope.value.mode === 'organization' && !routeOrganizationScope.value) {
      return routeOrganizationSlug.value ?? '组织视图'
    }
    if (!activeScope.value) return '个人视图'
    return activeScope.value.type === 'personal' ? '个人视图' : activeScope.value.name
  })

  const scopeOverviewPath = computed(() => buildScopeOverviewPath(activeScope.value))
  const scopeOrgTrendsPath = computed(() => buildScopeOrgTrendsPath(activeScope.value))
  const scopeOrgRankingsPath = computed(() => buildScopeOrgRankingsPath(activeScope.value))
  const scopeOrgManagePath = computed(() => buildScopeOrgManagePath(activeScope.value))

  function syncScopeCache(scope: AnalyticsScopeRef) {
    const header = toScopeHeader(scope)
    selectedScopeHeader.value = header
    writeStoredScopeHeader(header)

    const current = queryClient.getQueryData<AuthSessionResponse>(queryKeys.auth.session())
    if (current?.user) {
      queryClient.setQueryData<AuthSessionResponse>(queryKeys.auth.session(), {
        ...current,
        user: {
          ...current.user,
          activeScope: scope,
        },
      })
    }
  }

  async function selectScope(scope: AnalyticsScopeRef) {
    if (scope.type === 'organization') {
      clearPersonalScopeData()
    }
    syncScopeCache(scope)
    const target = resolveScopeSwitchTarget(route.path, route.query, scope)
    if (target.path !== route.path) {
      await navigateTo(target)
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session() })
  }

  async function resetToPersonalScope() {
    selectedScopeHeader.value = 'personal'
    writeStoredScopeHeader('personal')
    if (personalScope.value) {
      syncScopeCache(personalScope.value)
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session() })
  }

  return {
    activeScope,
    activeOrganizationId,
    availableScopes,
    personalScope,
    organizationScopes,
    isOrganizationScope,
    isOrganizationAdmin,
    activeScopeLabel,
    scopeOverviewPath,
    scopeOrgTrendsPath,
    scopeOrgRankingsPath,
    scopeOrgManagePath,
    routeOrganizationSlug,
    routeOrganizationScope,
    isRouteOrganizationNotFound,
    selectedScopeHeader,
    selectScope,
    resetToPersonalScope,
  }
}
