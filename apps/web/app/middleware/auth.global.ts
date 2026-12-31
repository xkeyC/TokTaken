import { OAUTH_FRONTEND_CALLBACK_PATH_PREFIX } from '@toktaken/shared'
import { AUTH_SESSION_STALE_TIME_MS } from '~/composables/queries/useAuthSessionQuery'
import { queryKeys } from '~/lib/query-keys'
import { readStoredScopeHeader, toScopeHeaderFromPath } from '~/lib/scope-routes'
import { authService } from '~/services/auth.service'

const PROTECTED_PREFIXES = ['/models', '/projects', '/devices', '/organizations', '/org', '/rankings'] as const

function isOAuthCallbackRoute(path: string): boolean {
  return (
    path === OAUTH_FRONTEND_CALLBACK_PATH_PREFIX ||
    path.startsWith(`${OAUTH_FRONTEND_CALLBACK_PATH_PREFIX}/`)
  )
}

function isProtectedConsoleRoute(path: string): boolean {
  return PROTECTED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

function resolveSafeNextPath(value: unknown): string {
  const raw = typeof value === 'string' ? value : Array.isArray(value) ? value[0] : ''
  if (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') && raw !== '/login') {
    return raw
  }
  return '/'
}

export default defineNuxtRouteMiddleware(async (to) => {
  if (isOAuthCallbackRoute(to.path)) {
    return
  }

  const { $queryClient } = useNuxtApp()
  const scopeHeaderState = useState<string | null>('toktaken-workspace-scope', () =>
    readStoredScopeHeader()
  )
  const routeScopeHeader = toScopeHeaderFromPath(to.path)
  if (routeScopeHeader) {
    scopeHeaderState.value = routeScopeHeader
  }

  let isAuthenticated: boolean

  try {
    const session = await $queryClient.ensureQueryData({
      queryKey: queryKeys.auth.session(),
      queryFn: () => authService.fetchSession(scopeHeaderState.value ?? undefined),
      staleTime: AUTH_SESSION_STALE_TIME_MS,
    })
    isAuthenticated = Boolean(session?.authenticated && session?.user)
  } catch {
    // Gracefully fall back to unauthenticated guest state if the API is temporarily offline.
    isAuthenticated = false
  }

  if (to.path === '/login') {
    if (isAuthenticated) {
      return navigateTo(resolveSafeNextPath(to.query.next))
    }
    return
  }

  if (isProtectedConsoleRoute(to.path) && !isAuthenticated) {
    return navigateTo({
      path: '/login',
      query: {
        next: to.fullPath,
      },
    })
  }
})
