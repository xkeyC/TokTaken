import type { TelemetryBreakdownItem, TelemetryTimeRange } from '@toktaken/shared'
import {
  readBreakdownGroups,
  readOwnerBreakdowns,
  readTopPairs,
} from '#services/analytics_breakdowns'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

/** Both boards must scope every aggregate (including pair counts) to the same authorized users. */
export async function readLeaderboardBreakdowns(
  store: TelemetryStoreContract,
  timeRange: TelemetryTimeRange,
  ownerUserIds: number[],
  scopeType: 'organization' | 'public'
) {
  const filters = { ownerUserIds }
  const scope = { timeRange, filters }
  const [userBreakdowns, modelBreakdowns, harnessBreakdowns] = await Promise.all([
    readOwnerBreakdowns(store, timeRange, filters),
    readBreakdownGroups(store, { ...scope, dimension: 'model', includeActiveOwnerCount: true }),
    readBreakdownGroups(store, { ...scope, dimension: 'harness', includeActiveOwnerCount: true }),
  ])

  // Drivers without materialized costs or distinct counts need complete grouped pairs for
  // the existing pricing/count fallback. PostgreSQL only returns the leaders and ties.
  const needsPricing = (rows: TelemetryBreakdownItem[]) =>
    scopeType === 'organization' && rows.some((row) => typeof row.totalCostUsd !== 'number')
  const ownerPairs = (secondaryDimension: 'model' | 'harness', rows: TelemetryBreakdownItem[]) => {
    const query = { ...scope, dimension: 'ownerUserId' as const, secondaryDimension }
    if (
      rows.some((row) => row.activeOwnerCount === undefined) ||
      (secondaryDimension === 'model' && needsPricing(userBreakdowns))
    ) {
      return readBreakdownGroups(store, { ...query, includeTurnCount: false })
    }
    return readTopPairs(store, { ...query, topPairs: { perKey: 1 } })
  }
  const companions = { ...scope, dimension: 'model', secondaryDimension: 'harness' } as const
  const [userModelBreakdowns, userHarnessBreakdowns, modelHarnessBreakdowns] = await Promise.all([
    ownerPairs('model', modelBreakdowns),
    ownerPairs('harness', harnessBreakdowns),
    needsPricing(harnessBreakdowns)
      ? readBreakdownGroups(store, { ...companions, includeTurnCount: false })
      : readTopPairs(store, { ...companions, topPairs: { perKey: 1, perSecondaryKey: 1 } }),
  ])

  return {
    userBreakdowns,
    modelBreakdowns,
    harnessBreakdowns,
    userModelBreakdowns,
    userHarnessBreakdowns,
    modelHarnessBreakdowns,
  }
}

export function topCompanions(
  rows: readonly TelemetryBreakdownItem[],
  groupBy: 'key' | 'secondaryKey' = 'key'
): Map<string, string> {
  const best = new Map<string, { companion: string; totalTokens: number }>()
  for (const row of rows) {
    const primary = row[groupBy]?.trim()
    const companion = (groupBy === 'key' ? row.secondaryKey : row.key)?.trim()
    if (!primary || !companion || row.totalTokens <= 0) continue

    const existing = best.get(primary)
    if (
      !existing ||
      row.totalTokens > existing.totalTokens ||
      (row.totalTokens === existing.totalTokens && companion.localeCompare(existing.companion) < 0)
    ) {
      best.set(primary, { companion, totalTokens: row.totalTokens })
    }
  }

  const result = new Map<string, string>()
  for (const [key, entry] of best) result.set(key, entry.companion)
  return result
}

export function countDistinctOwnersByDimension(
  dimensions: readonly TelemetryBreakdownItem[],
  userDimensionBreakdowns: readonly TelemetryBreakdownItem[],
  ownerIds: ReadonlySet<string>
): Map<string, number> {
  if (dimensions.every((row) => row.activeOwnerCount !== undefined)) {
    return new Map(dimensions.map((row) => [row.key.trim(), row.activeOwnerCount!]))
  }
  const ownersByDim = new Map<string, Set<string>>()
  for (const row of userDimensionBreakdowns) {
    const userKey = row.key
    const dimKey = row.secondaryKey?.trim() ?? ''
    if (!dimKey || !ownerIds.has(userKey) || row.totalTokens <= 0) continue
    let set = ownersByDim.get(dimKey)
    if (!set) {
      set = new Set<string>()
      ownersByDim.set(dimKey, set)
    }
    set.add(userKey)
  }

  const counts = new Map<string, number>()
  for (const [dimKey, set] of ownersByDim.entries()) {
    counts.set(dimKey, set.size)
  }
  return counts
}
