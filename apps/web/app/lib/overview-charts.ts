import type {
  OverviewRealtimeMinutePoint,
  OverviewRealtimeRankingDimension,
  OverviewRealtimeRankingItem,
  OverviewRealtimeRankings,
  OverviewRealtimeRankingStat,
  OverviewTrendPoint,
  OverviewTrendRange,
  WireId,
} from '@toktaken/shared'
import { isWireId } from '@toktaken/shared'
import { computeNiceYAxis } from '~/lib/chart-geometry'
import { disambiguateProjectLabels, formatProjectDisplayName } from '~/lib/personal-projects'
import {
  formatAxisCount,
  formatCompactTokens,
  formatLocalTimeHHmm,
  formatUsd,
} from '~/lib/telemetry-format'

export type OverviewTrendMetric = 'tokens' | 'cost' | 'turns'
export type RealtimeMetric = 'tokens' | 'cost'

export interface OverviewTrendRangeOption {
  value: OverviewTrendRange
  label: string
  previousLabel: string
}

/**
 * 11 个标准时间范围预设，按「日 → 周 → 月 → 季/年」从短到长分组，
 * 每组内当前周期排在上一周期之前，便于快速扫描与切换。
 */
export const OVERVIEW_TREND_RANGE_GROUPS: ReadonlyArray<ReadonlyArray<OverviewTrendRangeOption>> = [
  [
    { value: 'today', label: '今天', previousLabel: '昨日同期' },
    { value: 'yesterday', label: '昨天', previousLabel: '前日' },
  ],
  [
    { value: 'last_7d', label: '近 7 天', previousLabel: '前 7 日' },
    { value: 'this_week', label: '本周', previousLabel: '上周同期' },
    { value: 'last_week', label: '上周', previousLabel: '前周' },
  ],
  [
    { value: 'last_30d', label: '近 30 天', previousLabel: '前 30 日' },
    { value: 'this_month', label: '这个月', previousLabel: '上个月同期' },
    { value: 'last_month', label: '上个月', previousLabel: '前月' },
  ],
  [
    { value: 'this_quarter', label: '这个季度', previousLabel: '上个季度同期' },
    { value: 'last_quarter', label: '上个季度', previousLabel: '前季度' },
    { value: 'this_year', label: '今年', previousLabel: '去年同期' },
  ],
]

const RANGE_META_MAP = new Map<OverviewTrendRange, OverviewTrendRangeOption>(
  OVERVIEW_TREND_RANGE_GROUPS.flat().map((opt) => [opt.value, opt])
)

export function getTrendRangeMeta(range: OverviewTrendRange): OverviewTrendRangeOption {
  return (
    RANGE_META_MAP.get(range) ?? {
      value: 'last_7d',
      label: '近 7 天',
      previousLabel: '前 7 日',
    }
  )
}

export interface OverviewChartTooltipRow {
  label: string
  value: string
  color?: string
  dashed?: boolean
  opacity?: number
  muted?: boolean
}

export const OVERVIEW_PLOT_HEIGHT = 325
export const OVERVIEW_REALTIME_PLOT_HEIGHT = 156
export const TREND_PLOT_PAD = { top: 14, right: 16, bottom: 28, left: 56 } as const
export const REALTIME_PLOT_PAD = { top: 14, right: 8, bottom: 28, left: 52 } as const
export const REALTIME_AXIS_CLEARANCE = 8
export const REALTIME_BAR_GAP = 2

export interface ChartYTick {
  y: number
  label: string
}

export interface ChartXTick {
  x: number
  label: string
  anchor: 'start' | 'middle' | 'end'
}

export interface TrendPlotPoint {
  index: number
  x: number
  y: number
  value: number
  point: OverviewTrendPoint
}

export interface TrendPolylineGeometry {
  baseline: number
  startX: number
  spanX: number
  yTicks: ChartYTick[]
  xTicks: ChartXTick[]
  points: TrendPlotPoint[]
  previousPoints: TrendPlotPoint[]
}

export interface RealtimeBarItem {
  index: number
  bucketStart: string
  x: number
  cx: number
  y: number
  height: number
  value: number
  point: OverviewRealtimeMinutePoint
}

export interface RealtimeBarsGeometry {
  baseline: number
  barsLeft: number
  barsWidth: number
  barWidth: number
  stepX: number
  yTicks: ChartYTick[]
  xTicks: ChartXTick[]
  bars: RealtimeBarItem[]
}

/** 根据刻度步长格式化 USD 坐标轴标签，避免小金额下出现重复的 `$0` 刻度。 */
export function formatAxisUsd(value: number, step: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0'
  if (value >= 1000) return `$${formatAxisCount(value)}`
  if (step >= 1 && Math.abs(step - Math.round(step)) < 1e-6) {
    return `$${Math.round(value)}`
  }
  const decimals = step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4
  return `$${value.toFixed(decimals)}`
}

function readAxisStep(ticks: readonly number[]): number {
  if (ticks.length < 2) return 1
  return Math.abs((ticks[1] ?? 1) - (ticks[0] ?? 0)) || 1
}

export function formatTrendAxisLabel(label: string, bucket: '1h' | '1d'): string {
  if (bucket === '1h') {
    return label.length >= 16 ? label.slice(11, 16) : label
  }
  return label.length >= 10 ? label.slice(5, 10).replace('-', '/') : label
}

export function formatTrendTooltipHeading(label: string, bucket: '1h' | '1d'): string {
  if (bucket === '1h') {
    return label.length >= 16 ? `${label.slice(5, 10).replace('-', '/')} ${label.slice(11, 16)}` : label
  }
  return label.length >= 10 ? label.slice(5, 10).replace('-', '/') : label
}

function readTrendMetric(point: OverviewTrendPoint, metric: OverviewTrendMetric): number {
  if (metric === 'cost') return Math.max(0, point.estimatedCostUsd)
  if (metric === 'turns') return Math.max(0, point.turnCount)
  return Math.max(0, point.totalTokens)
}

function readRealtimeMetric(point: OverviewRealtimeMinutePoint, metric: RealtimeMetric): number {
  return metric === 'cost'
    ? Math.max(0, point.estimatedCostUsd)
    : Math.max(0, point.totalTokens)
}

function buildEvenTickIndices(length: number, plotWidth: number): number[] {
  if (length <= 0) return []
  if (length === 1) return [0]
  const minSlotWidth = 64
  const maxTicks = Math.max(2, Math.min(length, Math.floor(plotWidth / minSlotWidth) + 1))
  if (length <= maxTicks) {
    return Array.from({ length }, (_, idx) => idx)
  }
  const step = Math.ceil((length - 1) / (maxTicks - 1))
  const indices: number[] = []
  for (let i = 0; i < length; i += step) {
    indices.push(i)
  }
  const last = length - 1
  const prev = indices[indices.length - 1]
  if (prev !== undefined && prev !== last) {
    if (last - prev >= Math.ceil(step * 0.55)) {
      indices.push(last)
    } else {
      indices[indices.length - 1] = last
    }
  }
  return indices
}

export function buildTrendPolylineGeometry(options: {
  points: OverviewTrendPoint[]
  previousPoints: OverviewTrendPoint[]
  bucket: '1h' | '1d'
  metric: OverviewTrendMetric
  width: number
  height: number
}): TrendPolylineGeometry {
  const { points: rawPoints, previousPoints: rawPrev, bucket, metric, width, height } = options
  const baseline = height - TREND_PLOT_PAD.bottom
  const plotHeight = Math.max(1, baseline - TREND_PLOT_PAD.top)
  const plotWidth = Math.max(0, width - TREND_PLOT_PAD.left - TREND_PLOT_PAD.right)

  const alignedPrev = rawPrev.slice(0, rawPoints.length)
  const currentValues = rawPoints.map((pt) => readTrendMetric(pt, metric))
  const previousValues = alignedPrev.map((pt) => readTrendMetric(pt, metric))
  const combinedValues = [...currentValues, ...previousValues]
  const dataPeak = combinedValues.length ? Math.max(...combinedValues) : 0
  const minYAxisMax = metric === 'cost' ? (dataPeak > 0 ? 0 : 0.04) : 4
  const axis = computeNiceYAxis(combinedValues, { kind: 'line', minYAxisMax })
  const step = readAxisStep(axis.ticks)

  const insetX = Math.min(20, plotWidth * 0.04)
  const startX = TREND_PLOT_PAD.left + insetX
  const spanX = Math.max(0, plotWidth - insetX * 2)
  const toX = (index: number) =>
    rawPoints.length <= 1
      ? TREND_PLOT_PAD.left + plotWidth / 2
      : startX + (spanX * index) / (rawPoints.length - 1)
  const toY = (value: number) => baseline - (value / axis.top) * plotHeight

  const points: TrendPlotPoint[] = rawPoints.map((point, index) => {
    const value = currentValues[index] ?? 0
    return { index, x: toX(index), y: toY(value), value, point }
  })

  const previousPoints: TrendPlotPoint[] = alignedPrev.map((point, index) => {
    const value = previousValues[index] ?? 0
    return { index, x: toX(index), y: toY(value), value, point }
  })

  const tickIndices = buildEvenTickIndices(points.length, plotWidth)
  const xTicks: ChartXTick[] = tickIndices.flatMap((index) => {
    const pt = points[index]
    if (!pt) return []
    return [{ x: pt.x, label: formatTrendAxisLabel(pt.point.label, bucket), anchor: 'middle' }]
  })

  const yTicks: ChartYTick[] = axis.ticks.map((value) => ({
    y: toY(value),
    label: metric === 'cost' ? formatAxisUsd(value, step) : formatAxisCount(value),
  }))

  return { baseline, startX, spanX, yTicks, xTicks, points, previousPoints }
}

export function buildRealtimeBarsGeometry(options: {
  points: OverviewRealtimeMinutePoint[]
  metric: RealtimeMetric
  width: number
  height: number
}): RealtimeBarsGeometry {
  const { points, metric, width, height } = options
  const baseline = height - REALTIME_PLOT_PAD.bottom
  const plotHeight = Math.max(1, baseline - REALTIME_PLOT_PAD.top)
  const barsLeft = REALTIME_PLOT_PAD.left + REALTIME_AXIS_CLEARANCE
  const barsWidth = Math.max(0, width - barsLeft - REALTIME_PLOT_PAD.right)

  const count = Math.max(points.length, 1)
  const barWidth = Math.max(2, (barsWidth - REALTIME_BAR_GAP * Math.max(0, count - 1)) / count)
  const stepX = barWidth + REALTIME_BAR_GAP

  const values = points.map((point) => readRealtimeMetric(point, metric))
  const dataPeak = values.length ? Math.max(...values) : 0
  const minYAxisMax = metric === 'cost' ? (dataPeak > 0 ? 0 : 0.04) : 4
  const axis = computeNiceYAxis(values, { kind: 'bar', minYAxisMax })
  const step = readAxisStep(axis.ticks)
  const toY = (value: number) => baseline - (value / axis.top) * plotHeight

  const bars: RealtimeBarItem[] = points.map((point, index) => {
    const value = values[index] ?? 0
    const x = barsLeft + index * stepX
    const barHeight = value > 0 ? Math.max(2, (value / axis.top) * plotHeight) : 0
    return {
      index,
      bucketStart: point.bucketStart,
      x,
      cx: x + barWidth / 2,
      y: baseline - barHeight,
      height: barHeight,
      value,
      point,
    }
  })

  const tickIndices = buildRealtimeTickIndices(points.length, barsWidth)
  const xTicks: ChartXTick[] = tickIndices.flatMap((index, order) => {
    const bar = bars[index]
    if (!bar) return []
    const isFirst = order === 0
    const isLast = order === tickIndices.length - 1
    return [
      {
        x: isFirst ? barsLeft : isLast ? barsLeft + barsWidth : bar.cx,
        label: formatLocalTimeHHmm(bar.bucketStart),
        anchor: isFirst ? 'start' : isLast ? 'end' : 'middle',
      },
    ]
  })

  const yTicks: ChartYTick[] = axis.ticks.map((value) => ({
    y: toY(value),
    label: metric === 'cost' ? formatAxisUsd(value, step) : formatAxisCount(value),
  }))

  return { baseline, barsLeft, barsWidth, barWidth, stepX, yTicks, xTicks, bars }
}

function buildRealtimeTickIndices(length: number, barsWidth: number): number[] {
  if (length <= 0) return []
  if (length === 1) return [0]
  const last = length - 1
  if (barsWidth < 220) {
    return Array.from(new Set([0, Math.floor(last / 2), last]))
  }
  const third = Math.round(last / 3)
  const twoThirds = Math.round((last * 2) / 3)
  return Array.from(new Set([0, third, twoThirds, last]))
}

/** 计算限制在图表容器边界内的浮标位置，保证在窄卡片（1/3 栏或手机端）中也绝不裁剪。 */
export function computeClampedTooltipPosition(options: {
  containerWidth: number
  containerHeight: number
  anchorX: number
  anchorY: number
  tipWidth: number
  tipHeight: number
  gap?: number
}): { left: number; top: number } {
  const { containerWidth, containerHeight, anchorX, anchorY, tipWidth, tipHeight } = options
  const gap = options.gap ?? 12
  const edge = 4
  const measuredW = tipWidth > 0 ? tipWidth : 196
  const measuredH = tipHeight > 0 ? tipHeight : 112

  const rightCandidate = anchorX + gap
  const leftCandidate = anchorX - gap - measuredW

  let left: number
  if (anchorX <= containerWidth / 2 && rightCandidate + measuredW <= containerWidth - edge) {
    left = rightCandidate
  } else if (leftCandidate >= edge) {
    left = leftCandidate
  } else if (rightCandidate + measuredW <= containerWidth - edge) {
    left = rightCandidate
  } else {
    left = Math.max(edge, Math.min(containerWidth - measuredW - edge, anchorX - measuredW / 2))
  }

  const maxTop = Math.max(edge, containerHeight - measuredH - edge)
  const desiredTop = anchorY - measuredH * 0.45
  const top = Math.max(edge, Math.min(maxTop, desiredTop))

  return {
    left: Math.round(left),
    top: Math.round(top),
  }
}

function formatTrendMetricValue(point: OverviewTrendPoint, metric: OverviewTrendMetric): string {
  if (metric === 'cost') return formatUsd(point.estimatedCostUsd)
  if (metric === 'turns') return `${formatCompactTokens(point.turnCount)} 轮`
  return formatCompactTokens(point.totalTokens)
}

export function buildTrendTooltipRows(
  current: OverviewTrendPoint,
  previous: OverviewTrendPoint | undefined,
  bucket: '1h' | '1d',
  metric: OverviewTrendMetric
): OverviewChartTooltipRow[] {
  const metricLabel =
    metric === 'cost' ? '预估价值' : metric === 'turns' ? '总轮次' : '总 Token'
  const rows: OverviewChartTooltipRow[] = [
    {
      label: metricLabel,
      value: formatTrendMetricValue(current, metric),
      color: 'var(--ds-series-1)',
    },
  ]
  if (previous) {
    rows.push({
      label: `上期 · ${formatTrendAxisLabel(previous.label, bucket)}`,
      value: formatTrendMetricValue(previous, metric),
      color: 'var(--ds-series-1)',
      dashed: true,
      opacity: 0.45,
      muted: true,
    })
  }
  return rows
}

export function buildRealtimeTooltipRows(
  point: OverviewRealtimeMinutePoint,
  metric: RealtimeMetric
): OverviewChartTooltipRow[] {
  if (metric === 'cost') {
    return [
      { label: '预估价值', value: formatUsd(point.estimatedCostUsd), color: 'var(--ds-series-1)' },
    ]
  }
  return [
    { label: '实时 Token', value: formatCompactTokens(point.totalTokens), color: 'var(--ds-series-1)' },
  ]
}

export const REALTIME_DIMENSION_OPTIONS_PERSONAL: ReadonlyArray<{
  value: OverviewRealtimeRankingDimension
  label: string
}> = [
  { value: 'device', label: '按设备' },
  { value: 'project', label: '按项目' },
]

export const REALTIME_STAT_OPTIONS: ReadonlyArray<{
  value: OverviewRealtimeRankingStat
  label: string
}> = [
  { value: 'latest', label: '最新值' },
  { value: 'median', label: '中位数' },
  { value: 'max', label: '最大值' },
]

export interface OverviewRealtimeRankingRow {
  key: string
  label: string
  projectId: WireId | null
  value: number
  formattedValue: string
  barPercent: number
  detailTitle: string
}

function readRankingStatValue(
  item: OverviewRealtimeRankingItem,
  stat: OverviewRealtimeRankingStat,
  metric: RealtimeMetric
): number {
  if (metric === 'cost') {
    if (stat === 'median') return Math.max(0, item.medianCostUsd)
    if (stat === 'max') return Math.max(0, item.maxCostUsd)
    return Math.max(0, item.latestCostUsd)
  }
  if (stat === 'median') return Math.max(0, item.medianTokens)
  if (stat === 'max') return Math.max(0, item.maxTokens)
  return Math.max(0, item.latestTokens)
}

function formatRankingMetricValue(value: number, metric: RealtimeMetric): string {
  return metric === 'cost' ? formatUsd(value) : formatCompactTokens(value)
}

export function buildRealtimeRankingRows(
  rankings: OverviewRealtimeRankings | undefined,
  dimension: OverviewRealtimeRankingDimension,
  stat: OverviewRealtimeRankingStat,
  metric: RealtimeMetric,
  projectNames?: Record<string, string>
): OverviewRealtimeRankingRow[] {
  const source =
    dimension === 'project'
      ? (rankings?.projects ?? [])
      : dimension === 'member'
        ? (rankings?.members ?? [])
        : (rankings?.devices ?? [])

  const resolvedLabels =
    dimension === 'project'
      ? disambiguateProjectLabels(
          source.map((item) => ({
            projectId: item.key,
            label: formatProjectDisplayName(item.key, {
              displayName: projectNames?.[item.key] || item.label,
            }),
          }))
        )
      : null

  const labelOf = (item: OverviewRealtimeRankingItem): string => {
    if (dimension !== 'project') return item.label
    return (
      resolvedLabels?.get(item.key) ??
      formatProjectDisplayName(item.key, {
        displayName: projectNames?.[item.key] || item.label,
      })
    )
  }

  const scored = source
    .map((item) => ({
      item,
      resolvedLabel: labelOf(item),
      value: readRankingStatValue(item, stat, metric),
    }))
    .sort((a, b) => {
      if (b.value !== a.value) return b.value - a.value
      if (b.item.lastBucketStart !== a.item.lastBucketStart) {
        return b.item.lastBucketStart.localeCompare(a.item.lastBucketStart)
      }
      // Renaming a project must not reorder equal rows.
      return a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0
    })

  const total = scored.reduce((sum, entry) => sum + Math.max(0, entry.value), 0)

  return scored.map(({ item, resolvedLabel, value }) => {
    const barPercent =
      total > 0 && value > 0 ? Math.max(2, Math.min(100, (value / total) * 100)) : 0
    const latestStr = formatRankingMetricValue(
      metric === 'cost' ? item.latestCostUsd : item.latestTokens,
      metric
    )
    const medianStr = formatRankingMetricValue(
      metric === 'cost' ? item.medianCostUsd : item.medianTokens,
      metric
    )
    const maxStr = formatRankingMetricValue(
      metric === 'cost' ? item.maxCostUsd : item.maxTokens,
      metric
    )

    return {
      key: item.key,
      label: resolvedLabel,
      projectId: dimension === 'project' && isWireId(item.key) ? item.key : null,
      value,
      formattedValue: formatRankingMetricValue(value, metric),
      barPercent,
      detailTitle: `最新 ${latestStr} · 中位 ${medianStr} · 最大 ${maxStr} · 活跃 ${item.activeMinutes} 分钟`,
    }
  })
}
