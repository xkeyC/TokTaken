import { isWireId, resolveProjectDisplayName } from '@toktaken/shared'
import type {
  OverviewRealtimeRankingItem,
  TelemetryDimension,
  TelemetryTimeSeriesPoint,
} from '@toktaken/shared'
import type ModelPricingService from '#services/model_pricing_service'
import type { ModelUsageEntry } from '#services/model_pricing_service'

export interface AggregateRealtimeRankingsOptions {
  points: readonly TelemetryTimeSeriesPoint[]
  dimension: Extract<TelemetryDimension, 'deviceId' | 'projectId' | 'ownerUserId'>
  modelPricingService: ModelPricingService
  normalizeKey?: (rawKey: string) => string
  resolveLabel: (normalizedKey: string) => string
}

interface MinuteBucketAccumulator {
  totalTokens: number
  directCostUsd: number
  hasAllMaterializedCost: boolean
  usages: ModelUsageEntry[]
}

function roundUsd4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return sorted[mid]!
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

/**
 * Aggregates per-minute `(dimension, model)` time-series points inside the rolling
 * 30-minute window into per-entity latest, median, and max per-minute stats for both
 * tokens and estimated USD cost.
 */
export function aggregateRealtimeRankings(
  options: AggregateRealtimeRankingsOptions
): OverviewRealtimeRankingItem[] {
  const { points, dimension, modelPricingService, normalizeKey, resolveLabel } = options
  const byEntity = new Map<string, Map<number, MinuteBucketAccumulator>>()

  for (const point of points) {
    const bucketMs = Date.parse(point.bucketStart)
    if (Number.isNaN(bucketMs)) continue

    const rawKey = point.dimensions[dimension] ?? ''
    const key = normalizeKey ? normalizeKey(rawKey) : rawKey
    if (!key) continue

    let buckets = byEntity.get(key)
    if (!buckets) {
      buckets = new Map<number, MinuteBucketAccumulator>()
      byEntity.set(key, buckets)
    }

    let acc = buckets.get(bucketMs)
    if (!acc) {
      acc = { totalTokens: 0, directCostUsd: 0, hasAllMaterializedCost: true, usages: [] }
      buckets.set(bucketMs, acc)
    }

    const hasPointMaterializedCost =
      typeof point.cacheSavingsUsd === 'number' || point.totalCostUsd > 0
    acc.totalTokens += point.totalTokens
    if (hasPointMaterializedCost) {
      acc.directCostUsd += Math.max(0, point.totalCostUsd)
    } else {
      acc.hasAllMaterializedCost = false
    }
    acc.usages.push({
      model: point.dimensions.model ?? '',
      usage: {
        inputTokens: point.inputTokens,
        outputTokens: point.outputTokens,
        cacheReadTokens: point.cacheReadTokens,
        cacheWriteTokens: point.cacheWriteTokens,
        cacheWriteByTtl: point.cacheWriteByTtl,
      },
    })
  }

  const items: OverviewRealtimeRankingItem[] = []

  for (const [key, buckets] of byEntity.entries()) {
    const ordered = [...buckets.entries()]
      .filter(([, acc]) => acc.totalTokens > 0)
      .sort((a, b) => a[0] - b[0])

    if (ordered.length === 0) continue

    const minuteTokens: number[] = []
    const minuteCosts: number[] = []

    for (const [, acc] of ordered) {
      minuteTokens.push(acc.totalTokens)
      minuteCosts.push(
        acc.hasAllMaterializedCost
          ? roundUsd4(acc.directCostUsd)
          : modelPricingService.estimateUsagesCost(acc.usages).estimatedCostUsd
      )
    }

    const lastIndex = ordered.length - 1
    const lastBucketMs = ordered[lastIndex]![0]

    items.push({
      key,
      label: resolveLabel(key),
      activeMinutes: ordered.length,
      lastBucketStart: new Date(lastBucketMs).toISOString(),
      latestTokens: minuteTokens[lastIndex]!,
      medianTokens: Math.round(computeMedian(minuteTokens)),
      maxTokens: Math.max(...minuteTokens),
      latestCostUsd: roundUsd4(minuteCosts[lastIndex]!),
      medianCostUsd: roundUsd4(computeMedian(minuteCosts)),
      maxCostUsd: roundUsd4(Math.max(...minuteCosts)),
    })
  }

  return items.sort((a, b) => {
    if (b.latestTokens !== a.latestTokens) return b.latestTokens - a.latestTokens
    if (b.lastBucketStart !== a.lastBucketStart) {
      return b.lastBucketStart.localeCompare(a.lastBucketStart)
    }
    return a.label.localeCompare(b.label)
  })
}

export function normalizeProjectRankingKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  return trimmed.length === 0 || trimmed === 'unassigned' ? 'unassigned' : trimmed
}

export function formatProjectRankingLabel(normalizedKey: string): string {
  return resolveProjectDisplayName(isWireId(normalizedKey) ? normalizedKey : null)
}
