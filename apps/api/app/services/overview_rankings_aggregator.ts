import type {
  OrganizationOverviewViewerRanking,
  OverviewRankingItem,
  TelemetryBreakdownItem,
} from '@toktaken/shared'
import type ModelPricingService from '#services/model_pricing_service'
import type { ModelUsageEntry } from '#services/model_pricing_service'

function sortRankingItems(items: OverviewRankingItem[]): OverviewRankingItem[] {
  return items.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
    return a.label.localeCompare(b.label) || a.key.localeCompare(b.key)
  })
}

/**
 * Builds model ranking items from model breakdown rows, preferring store-materialized
 * Nano-USD `totalCostUsd` and falling back to `ModelPricingService` when omitted.
 */
export function buildModelRankingItems(
  modelBreakdowns: readonly TelemetryBreakdownItem[],
  modelPricingService?: ModelPricingService
): OverviewRankingItem[] {
  const items: OverviewRankingItem[] = []

  for (const row of modelBreakdowns) {
    if (!row.key || row.totalTokens <= 0) continue
    const estimatedCostUsd =
      typeof row.totalCostUsd === 'number'
        ? Math.max(0, row.totalCostUsd)
        : modelPricingService
          ? modelPricingService.estimateUsageCost(row.key, {
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
              cacheReadTokens: row.cacheReadTokens,
              cacheWriteTokens: row.cacheWriteTokens,
              cacheWriteByTtl: row.cacheWriteByTtl,
            }).estimatedCostUsd
          : 0

    items.push({
      key: row.key,
      label: row.label?.trim() || row.key,
      totalTokens: row.totalTokens,
      estimatedCostUsd,
      requestCount: row.requestCount,
      turnCount: row.turnCount,
    })
  }

  return sortRankingItems(items)
}

/**
 * Builds dimension ranking items (harness, device, member) from primary breakdown rows,
 * preferring store-materialized `row.totalCostUsd` and falling back to `(dimension, model)`
 * pairs via `ModelPricingService` when omitted.
 */
export function buildDimensionRankingItems(options: {
  primaryBreakdowns: readonly TelemetryBreakdownItem[]
  dimensionModelBreakdowns?: readonly TelemetryBreakdownItem[]
  modelPricingService?: ModelPricingService
  resolveLabel: (key: string) => string
  resolveMeta?: (key: string) => { avatarUrl?: string | null; initials?: string } | undefined
}): OverviewRankingItem[] {
  const {
    primaryBreakdowns,
    dimensionModelBreakdowns,
    modelPricingService,
    resolveLabel,
    resolveMeta,
  } = options
  const usagesByKey = new Map<string, ModelUsageEntry[]>()

  if (dimensionModelBreakdowns && dimensionModelBreakdowns.length > 0) {
    for (const pair of dimensionModelBreakdowns) {
      if (!pair.key || pair.totalTokens <= 0) continue
      const list = usagesByKey.get(pair.key) ?? []
      list.push({
        model: pair.secondaryKey ?? '',
        usage: {
          inputTokens: pair.inputTokens,
          outputTokens: pair.outputTokens,
          cacheReadTokens: pair.cacheReadTokens,
          cacheWriteTokens: pair.cacheWriteTokens,
          cacheWriteByTtl: pair.cacheWriteByTtl,
        },
      })
      usagesByKey.set(pair.key, list)
    }
  }

  const items: OverviewRankingItem[] = []

  for (const row of primaryBreakdowns) {
    if (!row.key || row.totalTokens <= 0) continue
    let cost = 0
    if (typeof row.totalCostUsd === 'number') {
      cost = Math.max(0, row.totalCostUsd)
    } else if (modelPricingService) {
      const usages = usagesByKey.get(row.key) ?? []
      cost = usages.length > 0 ? modelPricingService.estimateUsagesCost(usages).estimatedCostUsd : 0
    }
    const meta = resolveMeta?.(row.key)

    items.push({
      key: row.key,
      label: resolveLabel(row.key),
      totalTokens: row.totalTokens,
      estimatedCostUsd: cost,
      requestCount: row.requestCount,
      turnCount: row.turnCount,
      ...(meta?.avatarUrl !== undefined ? { avatarUrl: meta.avatarUrl } : {}),
      ...(meta?.initials !== undefined ? { initials: meta.initials } : {}),
    })
  }

  return sortRankingItems(items)
}

const USD_RANKING_PRECISION = 10_000

/**
 * Computes the viewer's 1-based competition rank among today's active organization members,
 * separately by total tokens and by estimated USD value.
 */
export function computeOrganizationViewerRanking(options: {
  viewerUserId: number
  memberBreakdowns: readonly TelemetryBreakdownItem[]
  memberModelBreakdowns?: readonly TelemetryBreakdownItem[]
  modelPricingService?: ModelPricingService
  activeMemberCount: number
}): OrganizationOverviewViewerRanking {
  const {
    viewerUserId,
    memberBreakdowns,
    memberModelBreakdowns,
    modelPricingService,
    activeMemberCount,
  } = options

  const usagesByKey = new Map<string, ModelUsageEntry[]>()
  if (memberModelBreakdowns && memberModelBreakdowns.length > 0) {
    for (const pair of memberModelBreakdowns) {
      if (!pair.key || (pair.requestCount <= 0 && pair.totalTokens <= 0)) continue
      const list = usagesByKey.get(pair.key) ?? []
      list.push({
        model: pair.secondaryKey ?? '',
        usage: {
          inputTokens: pair.inputTokens,
          outputTokens: pair.outputTokens,
          cacheReadTokens: pair.cacheReadTokens,
          cacheWriteTokens: pair.cacheWriteTokens,
          cacheWriteByTtl: pair.cacheWriteByTtl,
        },
      })
      usagesByKey.set(pair.key, list)
    }
  }

  const activeEntries: Array<{ key: string; totalTokens: number; estimatedCostUsd: number }> = []
  for (const row of memberBreakdowns) {
    if (!row.key || (row.requestCount <= 0 && row.totalTokens <= 0)) continue
    let estimatedCostUsd = 0
    if (typeof row.totalCostUsd === 'number') {
      estimatedCostUsd = Math.max(0, row.totalCostUsd)
    } else if (modelPricingService) {
      const usages = usagesByKey.get(row.key) ?? []
      estimatedCostUsd =
        usages.length > 0 ? modelPricingService.estimateUsagesCost(usages).estimatedCostUsd : 0
    }
    activeEntries.push({
      key: row.key,
      totalTokens: Math.max(0, row.totalTokens),
      estimatedCostUsd,
    })
  }

  const denominator = Math.max(activeMemberCount, activeEntries.length)
  const viewerKey = String(viewerUserId)
  const viewerEntry = activeEntries.find((entry) => entry.key === viewerKey)

  if (!viewerEntry) {
    return {
      byTokens: {
        rank: null,
        activeMemberCount: denominator,
        value: 0,
      },
      byCost: {
        rank: null,
        activeMemberCount: denominator,
        value: 0,
      },
    }
  }

  const viewerCostUnits = Math.round(viewerEntry.estimatedCostUsd * USD_RANKING_PRECISION)
  let higherTokenCount = 0
  let higherCostCount = 0

  for (const entry of activeEntries) {
    if (entry.totalTokens > viewerEntry.totalTokens) {
      higherTokenCount += 1
    }
    if (Math.round(entry.estimatedCostUsd * USD_RANKING_PRECISION) > viewerCostUnits) {
      higherCostCount += 1
    }
  }

  return {
    byTokens: {
      rank: 1 + higherTokenCount,
      activeMemberCount: denominator,
      value: viewerEntry.totalTokens,
    },
    byCost: {
      rank: 1 + higherCostCount,
      activeMemberCount: denominator,
      value: viewerEntry.estimatedCostUsd,
    },
  }
}
