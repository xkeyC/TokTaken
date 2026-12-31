import { isWireId, resolveProjectDisplayName } from './identity.js'
import type {
  OverviewRealtimeMinutePoint,
  OverviewRealtimeRankingItem,
  OverviewRealtimeResponse,
  OverviewRealtimeTotals,
} from './query.js'

const MINUTE_MS = 60_000

type Bucket = [index: number, tokens: number, usd: number, requests: number, turns?: number]
type RankingRow = [
  position: number,
  key: string,
  label: string,
  activeMinutes: number,
  lastMinute: number,
  latestTokens: number,
  medianTokens: number,
  maxTokens: number,
  latestCostUsd: number,
  medianCostUsd: number,
  maxCostUsd: number,
]

interface RankingChanges {
  upsert?: RankingRow[]
  remove?: string[]
}

export interface RealtimeDelta {
  /** Server time in ms also identifies the last UTC minute of the new window. */
  at: number
  points?: Bucket[]
  totals?: Partial<OverviewRealtimeTotals>
  members?: RankingChanges
  devices?: RankingChanges
  projects?: RankingChanges
  projectNames?: Record<string, string>
}

const metrics = ['totalTokens', 'estimatedCostUsd', 'requestCount', 'turnCount'] as const

export function slideRealtimeWindow(
  points: readonly OverviewRealtimeMinutePoint[],
  at: number
): OverviewRealtimeMinutePoint[] {
  const start = (Math.floor(at / MINUTE_MS) - points.length + 1) * MINUTE_MS
  const offset = (start - Date.parse(points[0]!.bucketStart)) / MINUTE_MS
  return points.map(
    (_, index) =>
      points[index + offset] ?? {
        bucketStart: new Date(start + index * MINUTE_MS).toISOString(),
        totalTokens: 0,
        estimatedCostUsd: 0,
        requestCount: 0,
        turnCount: 0,
      }
  )
}

function diffRows(
  before: OverviewRealtimeRankingItem[],
  after: OverviewRealtimeRankingItem[],
  mapped = false
) {
  const old = new Map(before.map((item, index) => [item.key, { item, index }]))
  const upsert: RankingRow[] = []
  let lastUnchanged = -1
  for (const [position, row] of after.entries()) {
    const previous = old.get(row.key)
    old.delete(row.key)
    // Preserve the backend's exact order even for locale-dependent labels and equal ties.
    if (
      previous &&
      previous.index > lastUnchanged &&
      (Object.keys(row) as (keyof typeof row)[]).every(
        (k) => (mapped && k === 'label') || row[k] === previous.item[k]
      )
    ) {
      lastUnchanged = previous.index
      continue
    }
    upsert.push([
      position,
      row.key,
      mapped ? '' : row.label,
      row.activeMinutes,
      Date.parse(row.lastBucketStart) / MINUTE_MS,
      row.latestTokens,
      row.medianTokens,
      row.maxTokens,
      row.latestCostUsd,
      row.medianCostUsd,
      row.maxCostUsd,
    ])
  }
  if (!upsert.length && !old.size) return
  return {
    ...(upsert.length && { upsert }),
    ...(old.size && { remove: [...old.keys()] }),
  }
}

export function diffRealtime(
  previous: OverviewRealtimeResponse,
  next: OverviewRealtimeResponse
): RealtimeDelta | null {
  const at = Date.parse(next.generatedAt)
  const delta: RealtimeDelta = { at }
  const aligned = slideRealtimeWindow(previous.points, at)
  for (const [index, point] of next.points.entries()) {
    if (metrics.every((k) => point[k] === aligned[index]![k])) continue
    const bucket: Bucket = [index, point.totalTokens, point.estimatedCostUsd, point.requestCount]
    if (point.turnCount) bucket.push(point.turnCount)
    ;(delta.points ??= []).push(bucket)
  }
  for (const key of metrics) {
    if (previous.totals[key] !== next.totals[key]) {
      delta.totals ??= {}
      delta.totals[key] = next.totals[key]
    }
  }
  if (next.rankings.projects && next.projectNames) {
    for (const [key, label] of Object.entries(next.projectNames)) {
      if (previous.projectNames?.[key] !== label) (delta.projectNames ??= {})[key] = label
    }
  }
  const dimensions = next.rankings.members
    ? (['members'] as const)
    : (['devices', 'projects'] as const)
  for (const key of dimensions) {
    const changes = diffRows(
      previous.rankings[key] ?? [],
      next.rankings[key]!,
      key === 'projects' && !!next.projectNames
    )
    if (changes) delta[key] = changes
  }
  return Object.keys(delta).length === 1 &&
    previous.points[0]!.bucketStart === next.points[0]!.bucketStart
    ? null
    : delta
}

function mergeRows(rows: OverviewRealtimeRankingItem[], changes?: RankingChanges) {
  if (!changes) return rows
  const replaced = new Set(changes.remove)
  const result: OverviewRealtimeRankingItem[] = []
  for (const [
    position,
    key,
    label,
    activeMinutes,
    minute,
    latestTokens,
    medianTokens,
    maxTokens,
    latestCostUsd,
    medianCostUsd,
    maxCostUsd,
  ] of changes.upsert ?? []) {
    replaced.add(key)
    result[position] = {
      key,
      label,
      activeMinutes,
      lastBucketStart: new Date(minute * MINUTE_MS).toISOString(),
      latestTokens,
      medianTokens,
      maxTokens,
      latestCostUsd,
      medianCostUsd,
      maxCostUsd,
    }
  }
  let index = 0
  for (const row of rows) {
    if (replaced.has(row.key)) continue
    while (result[index]) index++
    result[index++] = row
  }
  return result
}

/** Absolute replacements only. In particular, never sum rounded USD minute values. */
export function applyRealtimeDelta(
  previous: OverviewRealtimeResponse,
  delta: RealtimeDelta
): OverviewRealtimeResponse {
  const points = slideRealtimeWindow(previous.points, delta.at)
  for (const [index, totalTokens, estimatedCostUsd, requestCount, turnCount = 0] of delta.points ??
    []) {
    points[index] = {
      bucketStart: points[index]!.bucketStart,
      totalTokens,
      estimatedCostUsd,
      requestCount,
      turnCount,
    }
  }
  const { rankings } = previous
  let projects = rankings.projects ? mergeRows(rankings.projects, delta.projects) : []
  const projectNames =
    rankings.projects && (previous.projectNames || delta.projectNames)
      ? { ...previous.projectNames, ...delta.projectNames }
      : undefined
  if (projectNames) {
    for (const key of delta.projects?.remove ?? []) delete projectNames[key]
    projects = projects.map((row) => ({
      ...row,
      label: projectNames[row.key] ?? resolveProjectDisplayName(isWireId(row.key) ? row.key : null),
    }))
  }
  return {
    generatedAt: new Date(delta.at).toISOString(),
    windowMinutes: previous.windowMinutes,
    points,
    totals: { ...previous.totals, ...delta.totals },
    ...(projectNames && { projectNames }),
    rankings: rankings.members
      ? { members: mergeRows(rankings.members, delta.members) }
      : {
          devices: mergeRows(rankings.devices, delta.devices),
          projects,
        },
  }
}
