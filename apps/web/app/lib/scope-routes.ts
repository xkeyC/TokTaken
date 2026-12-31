import type { AnalyticsScopeRef } from '@toktaken/shared'
import type { LocationQuery, LocationQueryRaw } from 'vue-router'

export type ParsedRouteScope =
  | { mode: 'personal' }
  | { mode: 'organization'; slug: string }
  | { mode: 'neutral' }

const ORG_PATH_PATTERN = /^\/org\/([^/]+)(?:\/(.*))?$/
const SCOPE_STORAGE_KEY = 'toktaken-active-scope'

export function readStoredScopeHeader(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(SCOPE_STORAGE_KEY)
  } catch {
    return null
  }
}

export function writeStoredScopeHeader(value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SCOPE_STORAGE_KEY, value)
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function clearStoredScopeHeader(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(SCOPE_STORAGE_KEY)
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export function parseScopeFromPath(path: string): ParsedRouteScope {
  if (
    path === '/' ||
    path === '/models' ||
    path.startsWith('/models/') ||
    path === '/projects' ||
    path.startsWith('/projects/')
  ) {
    return { mode: 'personal' }
  }

  const orgMatch = ORG_PATH_PATTERN.exec(path)
  if (orgMatch?.[1]) {
    return { mode: 'organization', slug: safeDecodeSegment(orgMatch[1]) }
  }

  return { mode: 'neutral' }
}

export function toScopeHeaderFromPath(path: string): string | null {
  const parsed = parseScopeFromPath(path)
  if (parsed.mode === 'personal') return 'personal'
  if (parsed.mode === 'organization') return `org:${parsed.slug}`
  return null
}

export function isOrganizationAdminScope(scope: AnalyticsScopeRef | null | undefined): boolean {
  return scope?.type === 'organization' && (scope.role === 'owner' || scope.role === 'admin')
}

export function buildScopeOverviewPath(scope: AnalyticsScopeRef | null): string {
  if (scope?.type === 'organization') {
    return `/org/${encodeURIComponent(scope.slug)}`
  }
  return '/'
}

export function buildScopeOrgTrendsPath(scope: AnalyticsScopeRef | null): string | null {
  if (scope?.type === 'organization') {
    return `/org/${encodeURIComponent(scope.slug)}/trends`
  }
  return null
}

export function buildScopeOrgRankingsPath(scope: AnalyticsScopeRef | null): string | null {
  if (scope?.type === 'organization') {
    return `/org/${encodeURIComponent(scope.slug)}/rankings`
  }
  return null
}

export function buildScopeOrgManagePath(scope: AnalyticsScopeRef | null): string | null {
  if (scope?.type === 'organization') {
    return `/org/${encodeURIComponent(scope.slug)}/manage`
  }
  return null
}

export function isScopeOverviewRoute(path: string): boolean {
  if (path === '/') return true
  const orgMatch = ORG_PATH_PATTERN.exec(path)
  return Boolean(orgMatch?.[1] && !orgMatch[2])
}

export function isScopeOrgTrendsRoute(path: string): boolean {
  const orgMatch = ORG_PATH_PATTERN.exec(path)
  return Boolean(orgMatch?.[1] && (orgMatch[2] === 'trends' || orgMatch[2]?.startsWith('trends/')))
}

export function isScopeOrgRankingsRoute(path: string): boolean {
  const orgMatch = ORG_PATH_PATTERN.exec(path)
  return Boolean(orgMatch?.[1] && (orgMatch[2] === 'rankings' || orgMatch[2]?.startsWith('rankings/')))
}

export function isScopeOrgManageRoute(path: string): boolean {
  const orgMatch = ORG_PATH_PATTERN.exec(path)
  return Boolean(orgMatch?.[1] && (orgMatch[2] === 'manage' || orgMatch[2]?.startsWith('manage/')))
}

export function resolveScopeSwitchTarget(
  currentPath: string,
  currentQuery: LocationQuery,
  targetScope: AnalyticsScopeRef
): { path: string; query?: LocationQueryRaw } {
  if (isScopeOrgTrendsRoute(currentPath) && targetScope.type === 'organization') {
    const orgTrendsPath = buildScopeOrgTrendsPath(targetScope)
    if (orgTrendsPath) {
      return {
        path: orgTrendsPath,
        query: { ...currentQuery },
      }
    }
  }

  if (isScopeOrgRankingsRoute(currentPath) && targetScope.type === 'organization') {
    const orgRankingsPath = buildScopeOrgRankingsPath(targetScope)
    if (orgRankingsPath) {
      return {
        path: orgRankingsPath,
        query: { ...currentQuery },
      }
    }
  }

  if (isScopeOrgManageRoute(currentPath) && isOrganizationAdminScope(targetScope)) {
    const orgManagePath = buildScopeOrgManagePath(targetScope)
    if (orgManagePath) {
      return {
        path: orgManagePath,
      }
    }
  }

  return {
    path: buildScopeOverviewPath(targetScope),
  }
}
