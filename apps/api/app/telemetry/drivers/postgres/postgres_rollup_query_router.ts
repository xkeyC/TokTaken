import db from '@adonisjs/lucid/services/db'
import {
  ACTIVE_OWNER_COUNT_SQL,
  selectBreakdownGroups,
} from '#telemetry/drivers/postgres/postgres_breakdown_selection'
import logger from '@adonisjs/core/services/logger'
import type { QueryClientContract } from '@adonisjs/lucid/types/database'
import {
  BUCKET_INTERVAL_SECONDS,
  assertSafeTableName,
  turnDurationSql,
  buildTimeSeriesPointKey,
  includeTurnBuckets,
  type TurnBucket,
  getDimensionExpression,
  isValidRequestType,
  toIsoString,
  toNullableRoundedNumber,
  toSafeNumber,
  toSafeDurationMs,
  normalizeTurnDurationCap,
  type ParameterizedClause,
  type SqlBindingValue,
} from '#telemetry/drivers/postgres/postgres_query_builder'
import {
  CAPPED_TURN_DURATION_MS,
  DAY_MS,
  HOUR_MS,
  POSTGRES_ROLLUP_TABLES,
  type ContiguousTimeSpan,
} from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import {
  nanoUsdToUsd,
  type TelemetryBreakdownItem,
  type TelemetryBreakdownQuery,
  type TelemetryDimension,
  type TelemetryFilter,
  type TelemetryFilterValues,
  type TelemetryFilterValuesQuery,
  type TelemetryRequestType,
  type TelemetrySummaryMetrics,
  type TelemetrySummaryQuery,
  type TelemetryTimeRange,
  type TelemetryTimeSeriesPoint,
  type TelemetryTimeSeriesQuery,
} from '@toktaken/shared'

export const MAX_HYBRID_DIRTY_HOURS = 72

const MIN_TZ_OFFSET_SECONDS = -43_200
const MAX_TZ_OFFSET_SECONDS = 50_400
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const TURN_LEVEL_DIMENSIONS: ReadonlySet<TelemetryDimension> = new Set([
  'ownerUserId',
  'deviceId',
  'harness',
  'harnessId',
])

const REQUEST_ROLLUP_DIMENSION_SQL: Readonly<Partial<Record<TelemetryDimension, string>>> = {
  ownerUserId: 'owner_user_id::text',
  deviceId: 'device_id::text',
  harness: 'harness',
  harnessId: 'harness',
  model: 'model',
  requestType: 'request_type',
  reasoningEffort: 'reasoning_effort_norm',
  provider: 'provider_norm',
  status: 'status',
}

const TURN_ROLLUP_DIMENSION_SQL: Readonly<Partial<Record<TelemetryDimension, string>>> = {
  ownerUserId: 'owner_user_id::text',
  deviceId: 'device_id::text',
  projectId:
    "CASE WHEN has_project THEN REPLACE(project_id_norm::text, '-', '') ELSE 'unassigned' END",
  harness: 'harness',
  harnessId: 'harness',
}

type TurnModelDimKind = 'model' | 'effort' | 'effort_model' | 'request_type' | 'provider'

interface TurnModelRollupSpec {
  dimKind: TurnModelDimKind
  rollupPrimaryExpr: string
  rollupSecondaryExpr: string | null
  rawPrimaryExpr: string
  rawSecondaryExpr: string | null
  modelFilterColumn: 'dim_key' | 'secondary_key' | null
}

export interface RollupWindowPlan {
  day1dSpans: ContiguousTimeSpan[]
  hour1hSpans: ContiguousTimeSpan[]
  rawSpans: ContiguousTimeSpan[]
}

export interface RawQueryFallbackHandlers {
  querySummaryRaw: (query: TelemetrySummaryQuery) => Promise<TelemetrySummaryMetrics>
  queryTimeSeriesRaw: (query: TelemetryTimeSeriesQuery) => Promise<TelemetryTimeSeriesPoint[]>
  queryBreakdownRaw: (query: TelemetryBreakdownQuery) => Promise<TelemetryBreakdownItem[]>
  queryFilterValuesRaw: (query: TelemetryFilterValuesQuery) => Promise<TelemetryFilterValues>
}

interface NumericSpan {
  startMs: number
  endMs: number
}

/**
 * Partitions `[fromMs, toMs)` into disjoint multi-resolution query spans:
 * - `day1dSpans`: complete aligned UTC calendar days containing zero dirty hours (when `allowDay1dRollups` is true)
 * - `hour1hSpans`: complete aligned UTC hours that are clean
 * - `rawSpans`: sub-hour leading/trailing edges plus any dirty UTC hours in `dirtyHoursMs`
 */
export function planRollupWindows(options: {
  fromMs: number
  toMs: number
  dirtyHoursMs: ReadonlySet<number>
  allowDay1dRollups: boolean
}): RollupWindowPlan {
  const { fromMs, toMs, dirtyHoursMs, allowDay1dRollups } = options
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return { day1dSpans: [], hour1hSpans: [], rawSpans: [] }
  }

  const firstHourBoundary = Math.ceil(fromMs / HOUR_MS) * HOUR_MS
  const lastHourBoundary = Math.floor(toMs / HOUR_MS) * HOUR_MS

  if (firstHourBoundary > lastHourBoundary) {
    return {
      day1dSpans: [],
      hour1hSpans: [],
      rawSpans: [
        {
          fromIso: new Date(fromMs).toISOString(),
          toIso: new Date(toMs).toISOString(),
        },
      ],
    }
  }

  const day1dNumeric: NumericSpan[] = []
  const hour1hNumeric: NumericSpan[] = []
  const rawNumeric: NumericSpan[] = []

  if (fromMs < firstHourBoundary) {
    appendCoalescedSpan(rawNumeric, fromMs, firstHourBoundary)
  }

  let cursorMs = firstHourBoundary
  while (cursorMs < lastHourBoundary) {
    const isUtcDayStart = cursorMs % DAY_MS === 0
    const dayEndMs = cursorMs + DAY_MS

    if (allowDay1dRollups && isUtcDayStart && dayEndMs <= lastHourBoundary) {
      let dayHasDirtyHour = false
      for (let h = cursorMs; h < dayEndMs; h += HOUR_MS) {
        if (dirtyHoursMs.has(h)) {
          dayHasDirtyHour = true
          break
        }
      }

      if (!dayHasDirtyHour) {
        appendCoalescedSpan(day1dNumeric, cursorMs, dayEndMs)
        cursorMs = dayEndMs
        continue
      }
    }

    const hourEndMs = cursorMs + HOUR_MS
    if (dirtyHoursMs.has(cursorMs)) {
      appendCoalescedSpan(rawNumeric, cursorMs, hourEndMs)
    } else {
      appendCoalescedSpan(hour1hNumeric, cursorMs, hourEndMs)
    }
    cursorMs = hourEndMs
  }

  if (lastHourBoundary < toMs) {
    appendCoalescedSpan(rawNumeric, lastHourBoundary, toMs)
  }

  return {
    day1dSpans: toIsoSpans(day1dNumeric),
    hour1hSpans: toIsoSpans(hour1hNumeric),
    rawSpans: toIsoSpans(rawNumeric),
  }
}

/**
 * Transparent multi-resolution (`1d` + `1h` + dirty/sub-hour `raw`) query router
 * for PostgreSQL telemetry pre-aggregation tables.
 *
 * Strictly encapsulated inside `app/telemetry/drivers/postgres/`.
 */
export class PostgresRollupQueryRouter {
  private readonly safeTurnsTable: string
  private readonly safeRequestsTable: string
  private hybridFallbackCount = 0

  constructor(
    private readonly connectionName: string,
    turnsTable: string,
    requestsTable: string,
    private readonly fallback: RawQueryFallbackHandlers
  ) {
    this.safeTurnsTable = assertSafeTableName(turnsTable)
    this.safeRequestsTable = assertSafeTableName(requestsTable)
  }

  async querySummary(query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    if (
      Boolean(query.includeCacheWriteByTtl) ||
      hasUnsupportedBaseFilters(query.filters) ||
      hasRequestLevelFilters(query.filters) ||
      !isStandardMaxTurnDuration(query.maxTurnDurationMs)
    ) {
      return this.fallback.querySummaryRaw(query)
    }

    if (isEmptyOwnerUserIdsFilter(query.filters)) {
      return createEmptySummaryMetrics()
    }

    const parsedRange = parseTimeRangeMs(query.timeRange)
    if (!parsedRange) {
      return this.fallback.querySummaryRaw(query)
    }
    if (parsedRange.toMs <= parsedRange.fromMs) {
      return createEmptySummaryMetrics()
    }

    const connection = db.connection(this.connectionName)
    const dirtyHoursMs = await this.loadDirtyHoursOrNull(connection, parsedRange, query.filters)
    if (dirtyHoursMs === null) {
      this.recordDirtyHoursFallback()
      return this.fallback.querySummaryRaw(query)
    }

    const plan = planRollupWindows({
      fromMs: parsedRange.fromMs,
      toMs: parsedRange.toMs,
      dirtyHoursMs,
      allowDay1dRollups: true,
    })

    if (isPlanEmpty(plan)) {
      return createEmptySummaryMetrics()
    }

    // Pure raw window (e.g. sub-hour window with zero aligned whole hours): direct raw scan is optimal
    if (plan.day1dSpans.length === 0 && plan.hour1hSpans.length === 0) {
      return this.fallback.querySummaryRaw(query)
    }

    const isCapped30m = normalizeTurnDurationCap(query.maxTurnDurationMs) !== null
    const [reqSummaryRes, turnSummaryRes] = await Promise.all([
      this.executeSummaryRequestCluster(connection, plan, query.filters),
      this.executeSummaryTurnCluster(connection, plan, query.filters, isCapped30m),
    ])

    const reqRow = (reqSummaryRes.rows?.[0] ?? {}) as Record<string, unknown>
    const turnRow = (turnSummaryRes.rows?.[0] ?? {}) as Record<string, unknown>
    const requestCount = toSafeNumber(reqRow.request_count)

    return {
      eventCount: requestCount,
      requestCount,
      turnCount: toSafeNumber(turnRow.turn_count),
      errorCount: toSafeNumber(reqRow.error_count),
      inputTokens: toSafeNumber(reqRow.input_tokens),
      outputTokens: toSafeNumber(reqRow.output_tokens),
      cacheReadTokens: toSafeNumber(reqRow.cache_read_tokens),
      cacheWriteTokens: toSafeNumber(reqRow.cache_write_tokens),
      cacheWriteByTtl: {},
      reasoningTokens: toSafeNumber(reqRow.reasoning_tokens),
      totalTokens: toSafeNumber(reqRow.total_tokens),
      totalCostUsd: nanoUsdToUsd(toSafeNumber(reqRow.cost_nano_usd)),
      cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(reqRow.cache_savings_nano_usd)),
      avgLatencyMs: toNullableRoundedNumber(reqRow.avg_latency_ms),
      avgTtftMs: toNullableRoundedNumber(reqRow.avg_ttft_ms),
      outputTokensPerSec: toNullableRoundedNumber(reqRow.output_tokens_per_sec),
      avgTurnDurationMs: toNullableRoundedNumber(turnRow.avg_turn_duration_ms),
      totalTurnDurationMs: toSafeDurationMs(turnRow.total_turn_duration_ms),
      activeTurnDurationUserCount: toSafeNumber(turnRow.active_turn_duration_user_count),
      activeDeviceCount: toSafeNumber(reqRow.active_device_count),
      activeProjectCount: toSafeNumber(turnRow.active_project_count),
      activeUserCount: toSafeNumber(reqRow.active_user_count),
    }
  }

  async queryTimeSeries(query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    if (
      Boolean(query.includeCacheWriteByTtl) ||
      query.bucket === '1m' ||
      query.bucket === '5m' ||
      query.bucket === '15m' ||
      hasUnsupportedBaseFilters(query.filters)
    ) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const tzOffsetSeconds = normalizeTzOffsetSeconds(query.tzOffsetMinutes)
    if (tzOffsetSeconds % 3600 !== 0) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const groupBy = query.groupBy ?? []
    if (groupBy.length > 2 || groupBy.some((dim) => !REQUEST_ROLLUP_DIMENSION_SQL[dim])) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const includeTurnDuration = Boolean(query.includeTurnDuration)
    if (includeTurnDuration && !isStandardMaxTurnDuration(query.maxTurnDurationMs)) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const turnClusterMode = resolveTimeSeriesTurnMode(groupBy, query.filters)
    if (!turnClusterMode || (includeTurnDuration && turnClusterMode.kind !== 'turn_rollup')) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    if (isEmptyOwnerUserIdsFilter(query.filters)) {
      return []
    }

    const parsedRange = parseTimeRangeMs(query.timeRange)
    if (!parsedRange) {
      return this.fallback.queryTimeSeriesRaw(query)
    }
    if (parsedRange.toMs <= parsedRange.fromMs) {
      return []
    }

    const connection = db.connection(this.connectionName)
    const dirtyHoursMs = await this.loadDirtyHoursOrNull(connection, parsedRange, query.filters)
    if (dirtyHoursMs === null) {
      this.recordDirtyHoursFallback()
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const allowDay1dRollups = query.bucket === '1d' && tzOffsetSeconds === 0
    const plan = planRollupWindows({
      fromMs: parsedRange.fromMs,
      toMs: parsedRange.toMs,
      dirtyHoursMs,
      allowDay1dRollups,
    })

    if (isPlanEmpty(plan)) {
      return []
    }

    if (plan.day1dSpans.length === 0 && plan.hour1hSpans.length === 0) {
      return this.fallback.queryTimeSeriesRaw(query)
    }

    const isCapped30m =
      includeTurnDuration && normalizeTurnDurationCap(query.maxTurnDurationMs) !== null
    const bucketSeconds = BUCKET_INTERVAL_SECONDS[query.bucket]
    const [reqRows, turnStatsMap] = await Promise.all([
      this.executeTimeSeriesRequestCluster(
        connection,
        plan,
        bucketSeconds,
        tzOffsetSeconds,
        groupBy,
        query.filters
      ),
      this.executeTimeSeriesTurnStatsCluster(
        connection,
        plan,
        bucketSeconds,
        tzOffsetSeconds,
        groupBy,
        turnClusterMode,
        query.filters,
        includeTurnDuration,
        isCapped30m
      ),
    ])

    const points = includeTurnBuckets(reqRows, turnStatsMap, groupBy.length)
    return points.map((row) => {
      const requestCount = toSafeNumber(row.request_count)
      const dimensions: Partial<Record<TelemetryDimension, string>> = {}
      for (const [idx, dim] of groupBy.entries()) {
        dimensions[dim] = String(row[`dim_${idx}`] ?? '')
      }
      const pointKey = buildTimeSeriesPointKey(row, groupBy.length)
      const turnStats = turnStatsMap.get(pointKey)

      return {
        bucketStart: toIsoString(row.bucket_start),
        dimensions,
        eventCount: requestCount,
        requestCount,
        turnCount: turnStats?.turnCount ?? 0,
        errorCount: toSafeNumber(row.error_count),
        inputTokens: toSafeNumber(row.input_tokens),
        outputTokens: toSafeNumber(row.output_tokens),
        cacheReadTokens: toSafeNumber(row.cache_read_tokens),
        cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
        reasoningTokens: toSafeNumber(row.reasoning_tokens),
        totalTokens: toSafeNumber(row.total_tokens),
        totalCostUsd: nanoUsdToUsd(toSafeNumber(row.cost_nano_usd)),
        cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(row.cache_savings_nano_usd)),
        avgLatencyMs: toNullableRoundedNumber(row.avg_latency_ms),
        avgTtftMs: toNullableRoundedNumber(row.avg_ttft_ms),
        ...(includeTurnDuration
          ? {
              totalTurnDurationMs: turnStats?.totalTurnDurationMs ?? 0,
              validTurnDurationCount: turnStats?.validTurnDurationCount ?? 0,
            }
          : {}),
      }
    })
  }

  async queryBreakdown(query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    if (
      Boolean(query.includeCacheWriteByTtl) ||
      hasUnsupportedBaseFilters(query.filters) ||
      !REQUEST_ROLLUP_DIMENSION_SQL[query.dimension] ||
      (query.secondaryDimension && !REQUEST_ROLLUP_DIMENSION_SQL[query.secondaryDimension]) ||
      (Boolean(query.includeTurnDuration) && !isStandardMaxTurnDuration(query.maxTurnDurationMs))
    ) {
      return this.fallback.queryBreakdownRaw(query)
    }

    const turnMode = resolveBreakdownTurnMode(
      query.dimension,
      query.secondaryDimension,
      query.filters
    )
    if (!turnMode) {
      return this.fallback.queryBreakdownRaw(query)
    }

    if (isEmptyOwnerUserIdsFilter(query.filters)) {
      return []
    }

    const parsedRange = parseTimeRangeMs(query.timeRange)
    if (!parsedRange) {
      return this.fallback.queryBreakdownRaw(query)
    }
    if (parsedRange.toMs <= parsedRange.fromMs) {
      return []
    }

    const connection = db.connection(this.connectionName)
    const dirtyHoursMs = await this.loadDirtyHoursOrNull(connection, parsedRange, query.filters)
    if (dirtyHoursMs === null) {
      this.recordDirtyHoursFallback()
      return this.fallback.queryBreakdownRaw(query)
    }

    const plan = planRollupWindows({
      fromMs: parsedRange.fromMs,
      toMs: parsedRange.toMs,
      dirtyHoursMs,
      allowDay1dRollups: true,
    })

    if (isPlanEmpty(plan)) {
      return []
    }

    if (plan.day1dSpans.length === 0 && plan.hour1hSpans.length === 0) {
      return this.fallback.queryBreakdownRaw(query)
    }

    const hasSecondary = Boolean(query.secondaryDimension)
    const primaryRows = await this.executeBreakdownRequestCluster(connection, plan, query)

    if (primaryRows.length === 0) {
      return []
    }

    const uniqueDimKeys = Array.from(new Set(primaryRows.map((row) => String(row.dim_key ?? ''))))
    const includeTurnDuration = Boolean(query.includeTurnDuration)
    const isCapped30m =
      includeTurnDuration && normalizeTurnDurationCap(query.maxTurnDurationMs) !== null

    const turnStatsByRowKey =
      query.includeTurnCount === false && !includeTurnDuration
        ? null
        : await this.executeBreakdownTurnStatsCluster(
            connection,
            plan,
            turnMode,
            query.dimension,
            query.secondaryDimension,
            query.filters,
            uniqueDimKeys,
            includeTurnDuration,
            isCapped30m
          )

    return primaryRows.map((row) => {
      const key = String(row.dim_key ?? '')
      const secondaryKey = hasSecondary ? String(row.secondary_key ?? '') : undefined
      const rowKey = hasSecondary ? `${key}\u0000${secondaryKey ?? ''}` : key
      const turnStats = turnStatsByRowKey?.get(rowKey)

      return {
        key,
        ...(secondaryKey !== undefined ? { secondaryKey } : {}),
        ...(query.includeActiveOwnerCount
          ? { activeOwnerCount: toSafeNumber(row.active_owner_count) }
          : {}),
        requestCount: toSafeNumber(row.request_count),
        turnCount: turnStats?.turnCount ?? 0,
        errorCount: toSafeNumber(row.error_count),
        inputTokens: toSafeNumber(row.input_tokens),
        outputTokens: toSafeNumber(row.output_tokens),
        cacheReadTokens: toSafeNumber(row.cache_read_tokens),
        cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
        cacheWriteByTtl: {},
        reasoningTokens: toSafeNumber(row.reasoning_tokens),
        totalTokens: toSafeNumber(row.total_tokens),
        totalCostUsd: nanoUsdToUsd(toSafeNumber(row.cost_nano_usd)),
        cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(row.cache_savings_nano_usd)),
        totalDurationMs: toSafeDurationMs(row.total_duration_ms),
        avgLatencyMs: toNullableRoundedNumber(row.avg_latency_ms),
        avgTtftMs: toNullableRoundedNumber(row.avg_ttft_ms),
        outputTokensPerSec: toNullableRoundedNumber(row.output_tokens_per_sec),
        ...(includeTurnDuration ? { avgTurnDurationMs: turnStats?.avgTurnDurationMs ?? null } : {}),
      }
    })
  }

  async queryFilterValues(query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    if (hasUnsupportedBaseFilters(query.filters)) {
      return this.fallback.queryFilterValuesRaw(query)
    }

    if (isEmptyOwnerUserIdsFilter(query.filters)) {
      return createEmptyFilterValues()
    }

    const parsedRange = parseTimeRangeMs(query.timeRange)
    if (!parsedRange) {
      return this.fallback.queryFilterValuesRaw(query)
    }
    if (parsedRange.toMs <= parsedRange.fromMs) {
      return createEmptyFilterValues()
    }

    const connection = db.connection(this.connectionName)
    const dirtyHoursMs = await this.loadDirtyHoursOrNull(connection, parsedRange, query.filters)
    if (dirtyHoursMs === null) {
      this.recordDirtyHoursFallback()
      return this.fallback.queryFilterValuesRaw(query)
    }

    const plan = planRollupWindows({
      fromMs: parsedRange.fromMs,
      toMs: parsedRange.toMs,
      dirtyHoursMs,
      allowDay1dRollups: true,
    })

    if (isPlanEmpty(plan)) {
      return createEmptyFilterValues()
    }

    if (plan.day1dSpans.length === 0 && plan.hour1hSpans.length === 0) {
      return this.fallback.queryFilterValuesRaw(query)
    }

    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    for (const [spans, table] of [
      [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.requestRollup1d],
      [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.requestRollup1h],
    ] as const) {
      if (spans.length === 0) continue
      const whereClause = buildRequestRollupWhereClause(spans, query.filters)
      branches.push(
        `
        SELECT DISTINCT
          device_id::text AS device_id,
          harness,
          model,
          request_type,
          reasoning_effort_norm AS reasoning_effort
        FROM "${table}"
        WHERE ${whereClause.sql}
        `
      )
      bindings.push(...whereClause.bindings)
    }

    if (plan.rawSpans.length > 0) {
      const rawWhere = buildRawRequestsSpansWhereClause(plan.rawSpans, query.filters)
      branches.push(
        `
        SELECT DISTINCT
          device_id::text AS device_id,
          harness,
          model,
          request_type,
          COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none') AS reasoning_effort
        FROM ${this.safeRequestsTable}
        WHERE ${rawWhere.sql}
        `
      )
      bindings.push(...rawWhere.bindings)
    }

    const result = await connection.rawQuery(
      `
      WITH scoped AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT 'device' AS kind, device_id AS val FROM scoped WHERE device_id IS NOT NULL
      UNION
      SELECT 'harness' AS kind, harness AS val FROM scoped WHERE harness IS NOT NULL
      UNION
      SELECT 'model' AS kind, model AS val FROM scoped WHERE model IS NOT NULL
      UNION
      SELECT 'request_type' AS kind, request_type AS val FROM scoped WHERE request_type IS NOT NULL
      UNION
      SELECT 'reasoning_effort' AS kind, reasoning_effort AS val FROM scoped WHERE reasoning_effort IS NOT NULL
      ORDER BY kind ASC, val ASC
      `,
      bindings
    )

    const deviceIds: string[] = []
    const harnesses: string[] = []
    const models: string[] = []
    const requestTypes: TelemetryRequestType[] = []
    const reasoningEfforts: string[] = []

    for (const row of (result.rows ?? []) as Array<Record<string, unknown>>) {
      const kind = String(row.kind ?? '')
      const val = String(row.val ?? '')
      if (!val) continue

      if (kind === 'device') {
        deviceIds.push(val)
      } else if (kind === 'harness') {
        harnesses.push(val)
      } else if (kind === 'model') {
        models.push(val)
      } else if (kind === 'request_type' && isValidRequestType(val)) {
        requestTypes.push(val)
      } else if (kind === 'reasoning_effort') {
        reasoningEfforts.push(val)
      }
    }

    return {
      deviceIds,
      harnesses,
      models,
      requestTypes,
      reasoningEfforts,
    }
  }

  /**
   * Loads distinct dirty UTC hour starts in `[floorHour(fromMs), ceilHour(toMs))`
   * for target `ownerUserIds`. Returns `null` if dirty count exceeds `MAX_HYBRID_DIRTY_HOURS`,
   * signaling immediate fallback to raw fact tables.
   */
  private async loadDirtyHoursOrNull(
    connection: QueryClientContract,
    range: { fromMs: number; toMs: number },
    filters?: TelemetryFilter
  ): Promise<ReadonlySet<number> | null> {
    const floorFromIso = new Date(Math.floor(range.fromMs / HOUR_MS) * HOUR_MS).toISOString()
    const ceilToIso = new Date(Math.ceil(range.toMs / HOUR_MS) * HOUR_MS).toISOString()

    const clauses: string[] = ['bucket_start >= ?::timestamptz', 'bucket_start < ?::timestamptz']
    const bindings: SqlBindingValue[] = [floorFromIso, ceilToIso]

    if (filters?.ownerUserIds && filters.ownerUserIds.length > 0) {
      clauses.push('owner_user_id = ANY(?::integer[])')
      bindings.push(filters.ownerUserIds)
    }

    const limit = MAX_HYBRID_DIRTY_HOURS + 1
    const result = await connection.rawQuery(
      `
      SELECT DISTINCT bucket_start
      FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
      WHERE ${clauses.join(' AND ')}
      LIMIT ?
      `,
      [...bindings, limit]
    )

    const rows = (result.rows ?? []) as Array<Record<string, unknown>>
    if (rows.length > MAX_HYBRID_DIRTY_HOURS) {
      return null
    }

    const dirtySet = new Set<number>()
    for (const row of rows) {
      const ms = Date.parse(toIsoString(row.bucket_start))
      if (Number.isFinite(ms)) {
        dirtySet.add(Math.floor(ms / HOUR_MS) * HOUR_MS)
      }
    }
    return dirtySet
  }

  private recordDirtyHoursFallback(): void {
    this.hybridFallbackCount += 1
    if (this.hybridFallbackCount === 1 || this.hybridFallbackCount % 100 === 0) {
      logger.warn(
        {
          event: 'telemetry_rollup_hybrid_fallback',
          count: this.hybridFallbackCount,
          dirtyHourLimit: MAX_HYBRID_DIRTY_HOURS,
        },
        'PostgreSQL telemetry query fell back to raw facts after the dirty-hour cap'
      )
    }
  }

  private async executeSummaryRequestCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    filters?: TelemetryFilter
  ) {
    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    for (const [spans, table] of [
      [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.requestRollup1d],
      [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.requestRollup1h],
    ] as const) {
      if (spans.length === 0) continue
      const whereClause = buildRequestRollupWhereClause(spans, filters)
      branches.push(
        `
        SELECT
          owner_user_id,
          device_id,
          request_count,
          error_count,
          input_tokens,
          output_tokens,
          cache_read_tokens,
          cache_write_tokens,
          reasoning_tokens,
          total_tokens,
          cost_nano_usd,
          cache_savings_nano_usd,
          valid_duration_count,
          valid_duration_sum_ms,
          valid_ttft_count,
          valid_ttft_sum_ms,
          speed_output_tokens_sum,
          speed_duration_sum_ms
        FROM "${table}"
        WHERE ${whereClause.sql}
        `
      )
      bindings.push(...whereClause.bindings)
    }

    if (plan.rawSpans.length > 0) {
      const rawWhere = buildRawRequestsSpansWhereClause(plan.rawSpans, filters)
      branches.push(
        `
        SELECT
          owner_user_id,
          device_id,
          COUNT(*)::bigint AS request_count,
          COUNT(*) FILTER (WHERE status <> 'ok')::bigint AS error_count,
          COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
          COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
          COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
          COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
          COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_duration_count,
          COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS valid_duration_sum_ms,
          COUNT(*) FILTER (WHERE ttft_ms > 0)::bigint AS valid_ttft_count,
          COALESCE(SUM(ttft_ms) FILTER (WHERE ttft_ms > 0), 0)::bigint AS valid_ttft_sum_ms,
          COALESCE(SUM(output_tokens) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0)::bigint AS speed_output_tokens_sum,
          COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0)::bigint AS speed_duration_sum_ms
        FROM ${this.safeRequestsTable}
        WHERE ${rawWhere.sql}
        GROUP BY owner_user_id, device_id
        `
      )
      bindings.push(...rawWhere.bindings)
    }

    return connection.rawQuery(
      `
      WITH stitched_req AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_count), 0)::bigint AS error_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        CASE
          WHEN COALESCE(SUM(valid_duration_count), 0) > 0
          THEN COALESCE(SUM(valid_duration_sum_ms), 0)::double precision / SUM(valid_duration_count)::double precision
          ELSE NULL
        END AS avg_latency_ms,
        CASE
          WHEN COALESCE(SUM(valid_ttft_count), 0) > 0
          THEN COALESCE(SUM(valid_ttft_sum_ms), 0)::double precision / SUM(valid_ttft_count)::double precision
          ELSE NULL
        END AS avg_ttft_ms,
        CASE
          WHEN COALESCE(SUM(speed_duration_sum_ms), 0) > 0
          THEN COALESCE(SUM(speed_output_tokens_sum), 0)::double precision * 1000.0
            / SUM(speed_duration_sum_ms)::double precision
          ELSE NULL
        END AS output_tokens_per_sec,
        COUNT(DISTINCT device_id)::bigint AS active_device_count,
        COUNT(DISTINCT owner_user_id)::bigint AS active_user_count
      FROM stitched_req
      `,
      bindings
    )
  }

  private async executeSummaryTurnCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    filters: TelemetryFilter | undefined,
    isCapped30m: boolean
  ) {
    const rollupDurationCol = isCapped30m
      ? 'capped_30m_turn_duration_sum_ms'
      : 'raw_turn_duration_sum_ms'
    const rawDurationExpr = turnDurationSql(isCapped30m)

    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    for (const [spans, table] of [
      [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.turnRollup1d],
      [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.turnRollup1h],
    ] as const) {
      if (spans.length === 0) continue
      const whereClause = buildTurnRollupWhereClause(spans, filters)
      branches.push(
        `
        SELECT
          owner_user_id,
          CASE WHEN has_project THEN project_id_norm END AS project_id_clean,
          turn_count,
          valid_turn_duration_count,
          ${rollupDurationCol} AS turn_duration_sum_ms
        FROM "${table}"
        WHERE ${whereClause.sql}
        `
      )
      bindings.push(...whereClause.bindings)
    }

    if (plan.rawSpans.length > 0) {
      const rawWhere = buildRawTurnsSpansWhereClause(plan.rawSpans, filters)
      branches.push(
        `
        SELECT
          owner_user_id,
          project_id AS project_id_clean,
          COUNT(*)::bigint AS turn_count,
          COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_turn_duration_count,
          COALESCE(SUM(${rawDurationExpr}) FILTER (WHERE duration_ms > 0), 0)::bigint AS turn_duration_sum_ms
        FROM ${this.safeTurnsTable}
        WHERE ${rawWhere.sql}
        GROUP BY 1, 2
        `
      )
      if (isCapped30m) {
        bindings.push(CAPPED_TURN_DURATION_MS)
      }
      bindings.push(...rawWhere.bindings)
    }

    return connection.rawQuery(
      `
      WITH stitched_turns AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count,
        CASE
          WHEN COALESCE(SUM(valid_turn_duration_count), 0) > 0
          THEN COALESCE(SUM(turn_duration_sum_ms), 0)::double precision / SUM(valid_turn_duration_count)::double precision
          ELSE NULL
        END AS avg_turn_duration_ms,
        COALESCE(SUM(turn_duration_sum_ms), 0)::bigint AS total_turn_duration_ms,
        COUNT(DISTINCT owner_user_id) FILTER (WHERE valid_turn_duration_count > 0)::bigint AS active_turn_duration_user_count,
        COUNT(DISTINCT project_id_clean)::bigint AS active_project_count
      FROM stitched_turns
      `,
      bindings
    )
  }

  private async executeTimeSeriesRequestCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    bucketSeconds: number,
    tzOffsetSeconds: number,
    groupBy: readonly TelemetryDimension[],
    filters?: TelemetryFilter
  ): Promise<Array<Record<string, unknown>>> {
    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    const rollupDimSelects = groupBy.map(
      (dim, idx) => `${REQUEST_ROLLUP_DIMENSION_SQL[dim]!} AS dim_${idx}`
    )
    const rollupDimClause =
      rollupDimSelects.length > 0 ? `,\n          ${rollupDimSelects.join(',\n          ')}` : ''

    const rawDimSelects = groupBy.map((dim, idx) => `${getDimensionExpression(dim)} AS dim_${idx}`)
    const rawDimClause =
      rawDimSelects.length > 0 ? `,\n          ${rawDimSelects.join(',\n          ')}` : ''

    const innerGroupIndices = Array.from({ length: 1 + groupBy.length }, (_, idx) =>
      String(idx + 1)
    ).join(', ')

    for (const [spans, table] of [
      [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.requestRollup1d],
      [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.requestRollup1h],
    ] as const) {
      if (spans.length === 0) continue
      const bucketClause = buildBucketTimestampExpr('bucket_start', bucketSeconds, tzOffsetSeconds)
      const whereClause = buildRequestRollupWhereClause(spans, filters)
      branches.push(
        `
        SELECT
          ${bucketClause.sql} AS bucket_start${rollupDimClause},
          request_count,
          error_count,
          input_tokens,
          output_tokens,
          cache_read_tokens,
          cache_write_tokens,
          reasoning_tokens,
          total_tokens,
          cost_nano_usd,
          cache_savings_nano_usd,
          valid_duration_count,
          valid_duration_sum_ms,
          valid_ttft_count,
          valid_ttft_sum_ms
        FROM "${table}"
        WHERE ${whereClause.sql}
        `
      )
      bindings.push(...bucketClause.bindings, ...whereClause.bindings)
    }

    if (plan.rawSpans.length > 0) {
      const bucketClause = buildBucketTimestampExpr('occurred_at', bucketSeconds, tzOffsetSeconds)
      const rawWhere = buildRawRequestsSpansWhereClause(plan.rawSpans, filters)
      branches.push(
        `
        SELECT
          ${bucketClause.sql} AS bucket_start${rawDimClause},
          COUNT(*)::bigint AS request_count,
          COUNT(*) FILTER (WHERE status <> 'ok')::bigint AS error_count,
          COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
          COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
          COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
          COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
          COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_duration_count,
          COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS valid_duration_sum_ms,
          COUNT(*) FILTER (WHERE ttft_ms > 0)::bigint AS valid_ttft_count,
          COALESCE(SUM(ttft_ms) FILTER (WHERE ttft_ms > 0), 0)::bigint AS valid_ttft_sum_ms
        FROM ${this.safeRequestsTable}
        WHERE ${rawWhere.sql}
        GROUP BY ${innerGroupIndices}
        `
      )
      bindings.push(...bucketClause.bindings, ...rawWhere.bindings)
    }

    const outerDimCols = groupBy.map((_, idx) => `dim_${idx}`)
    const outerDimClause =
      outerDimCols.length > 0 ? `,\n        ${outerDimCols.join(',\n        ')}` : ''
    const outerOrderBy = Array.from(
      { length: 1 + groupBy.length },
      (_, idx) => `${idx + 1} ASC`
    ).join(', ')

    const res = await connection.rawQuery(
      `
      WITH stitched_ts AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        bucket_start${outerDimClause},
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_count), 0)::bigint AS error_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        CASE
          WHEN COALESCE(SUM(valid_duration_count), 0) > 0
          THEN COALESCE(SUM(valid_duration_sum_ms), 0)::double precision / SUM(valid_duration_count)::double precision
          ELSE NULL
        END AS avg_latency_ms,
        CASE
          WHEN COALESCE(SUM(valid_ttft_count), 0) > 0
          THEN COALESCE(SUM(valid_ttft_sum_ms), 0)::double precision / SUM(valid_ttft_count)::double precision
          ELSE NULL
        END AS avg_ttft_ms
      FROM stitched_ts
      GROUP BY ${innerGroupIndices}
      ORDER BY ${outerOrderBy}
      `,
      bindings
    )

    return (res.rows ?? []) as Array<Record<string, unknown>>
  }

  private async executeTimeSeriesTurnStatsCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    bucketSeconds: number,
    tzOffsetSeconds: number,
    groupBy: readonly TelemetryDimension[],
    turnMode: TimeSeriesTurnMode,
    filters: TelemetryFilter | undefined,
    includeTurnDuration: boolean,
    isCapped30m: boolean
  ): Promise<Map<string, TurnBucket>> {
    const branches: string[] = []
    const bindings: SqlBindingValue[] = []
    const groupIndices = Array.from({ length: 1 + groupBy.length }, (_, idx) =>
      String(idx + 1)
    ).join(', ')

    const rollupDurationCol = isCapped30m
      ? 'capped_30m_turn_duration_sum_ms'
      : 'raw_turn_duration_sum_ms'
    const rawDurationExpr = turnDurationSql(isCapped30m)

    if (turnMode.kind === 'turn_rollup') {
      const rollupDims = groupBy.map(
        (dim, idx) => `${TURN_ROLLUP_DIMENSION_SQL[dim]!} AS dim_${idx}`
      )
      const rollupDimClause =
        rollupDims.length > 0 ? `,\n          ${rollupDims.join(',\n          ')}` : ''
      const rollupDurationClause = includeTurnDuration
        ? `,\n            ${rollupDurationCol} AS turn_duration_sum_ms,\n            valid_turn_duration_count`
        : ''

      for (const [spans, table] of [
        [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.turnRollup1d],
        [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.turnRollup1h],
      ] as const) {
        if (spans.length === 0) continue
        const bucketClause = buildBucketTimestampExpr(
          'bucket_start',
          bucketSeconds,
          tzOffsetSeconds
        )
        const whereClause = buildTurnRollupWhereClause(spans, filters)
        branches.push(
          `
          SELECT
            ${bucketClause.sql} AS bucket_start${rollupDimClause},
            turn_count${rollupDurationClause}
          FROM "${table}"
          WHERE ${whereClause.sql}
          `
        )
        bindings.push(...bucketClause.bindings, ...whereClause.bindings)
      }

      if (plan.rawSpans.length > 0) {
        const bucketClause = buildBucketTimestampExpr('occurred_at', bucketSeconds, tzOffsetSeconds)
        const rawWhere = buildRawTurnsSpansWhereClause(plan.rawSpans, filters)
        const rawDurationClause = includeTurnDuration
          ? `,\n            COALESCE(SUM(${rawDurationExpr}) FILTER (WHERE duration_ms > 0), 0)::bigint AS turn_duration_sum_ms,\n            COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_turn_duration_count`
          : ''
        branches.push(
          `
          SELECT
            ${bucketClause.sql} AS bucket_start${rollupDimClause},
            COUNT(*)::bigint AS turn_count${rawDurationClause}
          FROM ${this.safeTurnsTable}
          WHERE ${rawWhere.sql}
          GROUP BY ${groupIndices}
          `
        )
        bindings.push(
          ...bucketClause.bindings,
          ...(includeTurnDuration && isCapped30m ? [CAPPED_TURN_DURATION_MS] : []),
          ...rawWhere.bindings
        )
      }
    } else {
      const spec = turnMode.spec
      const rollupDims =
        groupBy.length === 1
          ? [`${spec.rollupPrimaryExpr} AS dim_0`]
          : [`${spec.rollupPrimaryExpr} AS dim_0`, `${spec.rollupSecondaryExpr!} AS dim_1`]
      const rollupDimClause = `,\n          ${rollupDims.join(',\n          ')}`

      for (const [spans, table] of [
        [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.turnModelRollup1d],
        [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.turnModelRollup1h],
      ] as const) {
        if (spans.length === 0) continue
        const bucketClause = buildBucketTimestampExpr(
          'bucket_start',
          bucketSeconds,
          tzOffsetSeconds
        )
        const whereClause = buildTurnModelRollupWhereClause(spans, spec, filters)
        branches.push(
          `
          SELECT
            ${bucketClause.sql} AS bucket_start${rollupDimClause},
            turn_count
          FROM "${table}"
          WHERE ${whereClause.sql}
          `
        )
        bindings.push(...bucketClause.bindings, ...whereClause.bindings)
      }

      if (plan.rawSpans.length > 0) {
        const bucketClause = buildBucketTimestampExpr(
          't.occurred_at',
          bucketSeconds,
          tzOffsetSeconds
        )
        const rawTurnJoinWhere = buildRawTurnModelJoinWhereClause(plan.rawSpans, filters)
        const rawDims =
          groupBy.length === 1
            ? [`${spec.rawPrimaryExpr} AS dim_0`]
            : [`${spec.rawPrimaryExpr} AS dim_0`, `${spec.rawSecondaryExpr!} AS dim_1`]
        const rawOuterDims = groupBy.map((_, idx) => `raw_td.dim_${idx}`).join(', ')

        branches.push(
          `
          SELECT
            raw_td.bucket_start,
            ${rawOuterDims},
            COUNT(*)::bigint AS turn_count
          FROM (
            SELECT DISTINCT
              ${bucketClause.sql} AS bucket_start,
              t.device_id,
              t.session_id,
              t.turn_id,
              ${rawDims.join(',\n              ')}
            FROM ${this.safeTurnsTable} t
            INNER JOIN ${this.safeRequestsTable} r
              ON r.device_id = t.device_id
             AND r.session_id = t.session_id
             AND r.turn_id = t.turn_id
            WHERE ${rawTurnJoinWhere.sql}
          ) AS raw_td
          GROUP BY ${groupIndices}
          `
        )
        bindings.push(...bucketClause.bindings, ...rawTurnJoinWhere.bindings)
      }
    }

    const outerDimCols = groupBy.map((_, idx) => `dim_${idx}`)
    const outerDimClause =
      outerDimCols.length > 0 ? `,\n        ${outerDimCols.join(',\n        ')}` : ''
    const outerDurationClause = includeTurnDuration
      ? `,\n        COALESCE(SUM(turn_duration_sum_ms), 0)::bigint AS total_turn_duration_ms,\n        COALESCE(SUM(valid_turn_duration_count), 0)::bigint AS valid_turn_duration_count`
      : ''

    const res = await connection.rawQuery(
      `
      WITH stitched_turn_ts AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        bucket_start${outerDimClause},
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count${outerDurationClause}
      FROM stitched_turn_ts
      GROUP BY ${groupIndices}
      `,
      bindings
    )

    const map = new Map<string, TurnBucket>()
    for (const row of (res.rows ?? []) as Array<Record<string, unknown>>) {
      map.set(buildTimeSeriesPointKey(row, groupBy.length), {
        row,
        turnCount: toSafeNumber(row.turn_count),
        totalTurnDurationMs: includeTurnDuration ? toSafeDurationMs(row.total_turn_duration_ms) : 0,
        validTurnDurationCount: includeTurnDuration
          ? toSafeNumber(row.valid_turn_duration_count)
          : 0,
      })
    }
    return map
  }

  private async executeBreakdownRequestCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    query: TelemetryBreakdownQuery
  ): Promise<Array<Record<string, unknown>>> {
    const { dimension, secondaryDimension, filters, includeActiveOwnerCount } = query
    const rollupDimExpr = REQUEST_ROLLUP_DIMENSION_SQL[dimension]!
    const rollupSecExpr = secondaryDimension
      ? REQUEST_ROLLUP_DIMENSION_SQL[secondaryDimension]!
      : null
    const rawDimExpr = getDimensionExpression(dimension)
    const rawSecExpr = secondaryDimension ? getDimensionExpression(secondaryDimension) : null

    const rollupSecSelect = rollupSecExpr ? `,\n          ${rollupSecExpr} AS secondary_key` : ''
    const rawSecSelect = rawSecExpr ? `,\n          ${rawSecExpr} AS secondary_key` : ''
    const groupByClause = secondaryDimension ? '1, 2' : '1'
    const outerSecSelect = secondaryDimension ? ',\n        secondary_key' : ''
    // Retain owners through the raw edge aggregation so a contributor spanning
    // several hours or days is counted exactly once in the outer dimension group.
    const ownerColumn = includeActiveOwnerCount ? ', owner_user_id' : ''

    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    for (const [spans, table] of [
      [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.requestRollup1d],
      [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.requestRollup1h],
    ] as const) {
      if (spans.length === 0) continue
      const whereClause = buildRequestRollupWhereClause(spans, filters)
      branches.push(
        `
        SELECT
          ${rollupDimExpr} AS dim_key${rollupSecSelect}${ownerColumn},
          request_count,
          error_count,
          input_tokens,
          output_tokens,
          cache_read_tokens,
          cache_write_tokens,
          reasoning_tokens,
          total_tokens,
          cost_nano_usd,
          cache_savings_nano_usd,
          valid_duration_count,
          valid_duration_sum_ms,
          valid_ttft_count,
          valid_ttft_sum_ms,
          speed_output_tokens_sum,
          speed_duration_sum_ms
        FROM "${table}"
        WHERE ${whereClause.sql}
        `
      )
      bindings.push(...whereClause.bindings)
    }

    if (plan.rawSpans.length > 0) {
      const rawWhere = buildRawRequestsSpansWhereClause(plan.rawSpans, filters)
      branches.push(
        `
        SELECT
          ${rawDimExpr} AS dim_key${rawSecSelect}${ownerColumn},
          COUNT(*)::bigint AS request_count,
          COUNT(*) FILTER (WHERE status <> 'ok')::bigint AS error_count,
          COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
          COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
          COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
          COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
          COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_duration_count,
          COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS valid_duration_sum_ms,
          COUNT(*) FILTER (WHERE ttft_ms > 0)::bigint AS valid_ttft_count,
          COALESCE(SUM(ttft_ms) FILTER (WHERE ttft_ms > 0), 0)::bigint AS valid_ttft_sum_ms,
          COALESCE(SUM(output_tokens) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0)::bigint AS speed_output_tokens_sum,
          COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0)::bigint AS speed_duration_sum_ms
        FROM ${this.safeRequestsTable}
        WHERE ${rawWhere.sql}
        GROUP BY ${groupByClause}${ownerColumn}
        `
      )
      bindings.push(...rawWhere.bindings)
    }

    const selection = selectBreakdownGroups(
      `
      WITH stitched_bd AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        dim_key${outerSecSelect},
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_count), 0)::bigint AS error_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        COALESCE(SUM(valid_duration_sum_ms), 0)::bigint AS total_duration_ms,
        CASE
          WHEN COALESCE(SUM(valid_duration_count), 0) > 0
          THEN COALESCE(SUM(valid_duration_sum_ms), 0)::double precision / SUM(valid_duration_count)::double precision
          ELSE NULL
        END AS avg_latency_ms,
        CASE
          WHEN COALESCE(SUM(valid_ttft_count), 0) > 0
          THEN COALESCE(SUM(valid_ttft_sum_ms), 0)::double precision / SUM(valid_ttft_count)::double precision
          ELSE NULL
        END AS avg_ttft_ms,
        CASE
          WHEN COALESCE(SUM(speed_duration_sum_ms), 0) > 0
          THEN COALESCE(SUM(speed_output_tokens_sum), 0)::double precision * 1000.0
            / SUM(speed_duration_sum_ms)::double precision
          ELSE NULL
        END AS output_tokens_per_sec${includeActiveOwnerCount ? ACTIVE_OWNER_COUNT_SQL : ''}
      FROM stitched_bd
      GROUP BY ${groupByClause}
      `,
      query
    )
    const res = await connection.rawQuery(selection.sql, [...bindings, ...selection.bindings])

    return (res.rows ?? []) as Array<Record<string, unknown>>
  }

  private async executeBreakdownTurnStatsCluster(
    connection: QueryClientContract,
    plan: RollupWindowPlan,
    turnMode: BreakdownTurnMode,
    dimension: TelemetryDimension,
    secondaryDimension: TelemetryDimension | undefined,
    filters: TelemetryFilter | undefined,
    uniqueDimKeys: readonly string[],
    includeTurnDuration: boolean,
    isCapped30m: boolean
  ): Promise<Map<string, { turnCount: number; avgTurnDurationMs: number | null }>> {
    const hasSecondary = Boolean(secondaryDimension)
    const groupByClause = hasSecondary ? '1, 2' : '1'
    const outerSecSelect = hasSecondary ? ',\n        secondary_key' : ''
    const keyPlaceholders = uniqueDimKeys.map(() => '?').join(', ')

    const rollupDurationCol = isCapped30m
      ? 'capped_30m_turn_duration_sum_ms'
      : 'raw_turn_duration_sum_ms'
    const rawDurationExpr = turnDurationSql(isCapped30m)

    const branches: string[] = []
    const bindings: SqlBindingValue[] = []

    if (turnMode.kind === 'turn_rollup') {
      const dimExpr = TURN_ROLLUP_DIMENSION_SQL[dimension]!
      const secExpr = secondaryDimension ? TURN_ROLLUP_DIMENSION_SQL[secondaryDimension]! : null
      const secSelect = secExpr ? `,\n          ${secExpr} AS secondary_key` : ''

      for (const [spans, table] of [
        [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.turnRollup1d],
        [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.turnRollup1h],
      ] as const) {
        if (spans.length === 0) continue
        const whereClause = buildTurnRollupWhereClause(spans, filters)
        branches.push(
          `
          SELECT
            ${dimExpr} AS dim_key${secSelect},
            turn_count,
            valid_turn_duration_count,
            ${rollupDurationCol} AS turn_duration_sum_ms
          FROM "${table}"
          WHERE ${whereClause.sql}
            AND (${dimExpr}) IN (${keyPlaceholders})
          `
        )
        bindings.push(...whereClause.bindings, ...uniqueDimKeys)
      }

      if (plan.rawSpans.length > 0) {
        const rawWhere = buildRawTurnsSpansWhereClause(plan.rawSpans, filters)
        branches.push(
          `
          SELECT
            ${dimExpr} AS dim_key${secSelect},
            COUNT(*)::bigint AS turn_count,
            COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_turn_duration_count,
            COALESCE(SUM(${rawDurationExpr}) FILTER (WHERE duration_ms > 0), 0)::bigint AS turn_duration_sum_ms
          FROM ${this.safeTurnsTable}
          WHERE ${rawWhere.sql}
            AND (${dimExpr}) IN (${keyPlaceholders})
          GROUP BY ${groupByClause}
          `
        )
        if (isCapped30m) {
          bindings.push(CAPPED_TURN_DURATION_MS)
        }
        bindings.push(...rawWhere.bindings, ...uniqueDimKeys)
      }
    } else {
      const spec = turnMode.spec
      const rollupSecSelect = spec.rollupSecondaryExpr
        ? `,\n          ${spec.rollupSecondaryExpr} AS secondary_key`
        : ''

      for (const [spans, table] of [
        [plan.day1dSpans, POSTGRES_ROLLUP_TABLES.turnModelRollup1d],
        [plan.hour1hSpans, POSTGRES_ROLLUP_TABLES.turnModelRollup1h],
      ] as const) {
        if (spans.length === 0) continue
        const whereClause = buildTurnModelRollupWhereClause(spans, spec, filters)
        branches.push(
          `
          SELECT
            ${spec.rollupPrimaryExpr} AS dim_key${rollupSecSelect},
            turn_count,
            valid_turn_duration_count,
            ${rollupDurationCol} AS turn_duration_sum_ms
          FROM "${table}"
          WHERE ${whereClause.sql}
            AND (${spec.rollupPrimaryExpr}) IN (${keyPlaceholders})
          `
        )
        bindings.push(...whereClause.bindings, ...uniqueDimKeys)
      }

      if (plan.rawSpans.length > 0) {
        const rawJoinWhere = buildRawTurnModelJoinWhereClause(plan.rawSpans, filters)
        const rawInnerSecSelect = spec.rawSecondaryExpr
          ? `,\n              ${spec.rawSecondaryExpr} AS secondary_key`
          : ''
        const rawOuterSecSelect = spec.rawSecondaryExpr
          ? ',\n            raw_td.secondary_key AS secondary_key'
          : ''
        const rawTurnDurationExpr = turnDurationSql(isCapped30m, 'raw_td.')

        branches.push(
          `
          SELECT
            raw_td.dim_key AS dim_key${rawOuterSecSelect},
            COUNT(*)::bigint AS turn_count,
            COUNT(*) FILTER (WHERE raw_td.duration_ms > 0)::bigint AS valid_turn_duration_count,
            COALESCE(SUM(${rawTurnDurationExpr}) FILTER (WHERE raw_td.duration_ms > 0), 0)::bigint AS turn_duration_sum_ms
          FROM (
            SELECT DISTINCT
              t.device_id,
              t.session_id,
              t.turn_id,
              t.duration_ms,
              t.duration_source,
              ${spec.rawPrimaryExpr} AS dim_key${rawInnerSecSelect}
            FROM ${this.safeTurnsTable} t
            INNER JOIN ${this.safeRequestsTable} r
              ON r.device_id = t.device_id
             AND r.session_id = t.session_id
             AND r.turn_id = t.turn_id
            WHERE ${rawJoinWhere.sql}
              AND (${spec.rawPrimaryExpr}) IN (${keyPlaceholders})
          ) AS raw_td
          GROUP BY ${groupByClause}
          `
        )
        if (isCapped30m) {
          bindings.push(CAPPED_TURN_DURATION_MS)
        }
        bindings.push(...rawJoinWhere.bindings, ...uniqueDimKeys)
      }
    }

    const durationSelect = includeTurnDuration
      ? `,
        CASE
          WHEN COALESCE(SUM(valid_turn_duration_count), 0) > 0
          THEN COALESCE(SUM(turn_duration_sum_ms), 0)::double precision / SUM(valid_turn_duration_count)::double precision
          ELSE NULL
        END AS avg_turn_duration_ms`
      : ''

    const res = await connection.rawQuery(
      `
      WITH stitched_turn_bd AS (
        ${branches.join('\n        UNION ALL\n')}
      )
      SELECT
        dim_key${outerSecSelect},
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count${durationSelect}
      FROM stitched_turn_bd
      GROUP BY ${groupByClause}
      `,
      bindings
    )

    const statsMap = new Map<string, { turnCount: number; avgTurnDurationMs: number | null }>()
    for (const row of (res.rows ?? []) as Array<Record<string, unknown>>) {
      const dimKey = String(row.dim_key ?? '')
      const secKey = hasSecondary ? String(row.secondary_key ?? '') : ''
      const rowKey = hasSecondary ? `${dimKey}\u0000${secKey}` : dimKey
      statsMap.set(rowKey, {
        turnCount: toSafeNumber(row.turn_count),
        avgTurnDurationMs: includeTurnDuration
          ? toNullableRoundedNumber(row.avg_turn_duration_ms)
          : null,
      })
    }

    return statsMap
  }
}

type TimeSeriesTurnMode =
  { kind: 'turn_rollup' } | { kind: 'turn_model_rollup'; spec: TurnModelRollupSpec }

type BreakdownTurnMode =
  { kind: 'turn_rollup' } | { kind: 'turn_model_rollup'; spec: TurnModelRollupSpec }

function resolveTimeSeriesTurnMode(
  groupBy: readonly TelemetryDimension[],
  filters?: TelemetryFilter
): TimeSeriesTurnMode | null {
  if (groupBy.every((dim) => TURN_LEVEL_DIMENSIONS.has(dim)) && !hasRequestLevelFilters(filters)) {
    return { kind: 'turn_rollup' }
  }

  if (groupBy.length === 0) {
    return null
  }

  const spec = resolveTurnModelRollupSpec(groupBy[0]!, groupBy[1], filters)
  return spec ? { kind: 'turn_model_rollup', spec } : null
}

function resolveBreakdownTurnMode(
  dimension: TelemetryDimension,
  secondaryDimension: TelemetryDimension | undefined,
  filters?: TelemetryFilter
): BreakdownTurnMode | null {
  const isTurnPrimary = TURN_LEVEL_DIMENSIONS.has(dimension)
  const isTurnSecondary = !secondaryDimension || TURN_LEVEL_DIMENSIONS.has(secondaryDimension)

  if (isTurnPrimary && isTurnSecondary && !hasRequestLevelFilters(filters)) {
    return { kind: 'turn_rollup' }
  }

  const spec = resolveTurnModelRollupSpec(dimension, secondaryDimension, filters)
  return spec ? { kind: 'turn_model_rollup', spec } : null
}

/**
 * Maps 1D or 2D request-level breakdown / time-series dimensions to `telemetry_turn_model_rollup_{1h,1d}`,
 * ensuring exact cross-bucket and intra-turn `turnCount` & `avgTurnDurationMs` deduplication.
 * Returns `null` when the dimension/filter combination cannot be served losslessly from `turn_model_rollup`.
 */
function resolveTurnModelRollupSpec(
  primary: TelemetryDimension,
  secondary: TelemetryDimension | undefined,
  filters?: TelemetryFilter
): TurnModelRollupSpec | null {
  // `turn_model_rollup` omits `device_id` and `status`, and only supports model filtering on model-keyed kinds
  if (
    hasNonEmptyList(filters?.deviceIds) ||
    hasNonEmptyList(filters?.providers) ||
    hasNonEmptyList(filters?.requestTypes) ||
    hasNonEmptyList(filters?.reasoningEfforts) ||
    hasNonEmptyList(filters?.statuses)
  ) {
    return null
  }

  const modelFilterCount = filters?.models?.length ?? 0

  const normPrimary = primary === 'harnessId' ? 'harness' : primary
  const normSecondary = secondary === 'harnessId' ? 'harness' : secondary

  // 1D dimensions
  if (!normSecondary) {
    if (normPrimary === 'model') {
      return {
        dimKind: 'model',
        rollupPrimaryExpr: 'dim_key',
        rollupSecondaryExpr: null,
        rawPrimaryExpr: 'r.model',
        rawSecondaryExpr: null,
        modelFilterColumn: modelFilterCount > 0 ? 'dim_key' : null,
      }
    }

    if (normPrimary === 'reasoningEffort') {
      if (modelFilterCount === 0) {
        return {
          dimKind: 'effort',
          rollupPrimaryExpr: 'dim_key',
          rollupSecondaryExpr: null,
          rawPrimaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
          rawSecondaryExpr: null,
          modelFilterColumn: null,
        }
      }
      if (modelFilterCount === 1) {
        return {
          dimKind: 'effort_model',
          rollupPrimaryExpr: 'dim_key',
          rollupSecondaryExpr: null,
          rawPrimaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
          rawSecondaryExpr: null,
          modelFilterColumn: 'secondary_key',
        }
      }
      return null
    }

    if (normPrimary === 'harness' && modelFilterCount === 1) {
      return {
        dimKind: 'model',
        rollupPrimaryExpr: 'harness',
        rollupSecondaryExpr: null,
        rawPrimaryExpr: 't.harness',
        rawSecondaryExpr: null,
        modelFilterColumn: 'dim_key',
      }
    }

    if (normPrimary === 'ownerUserId' && modelFilterCount === 1) {
      return {
        dimKind: 'model',
        rollupPrimaryExpr: 'owner_user_id::text',
        rollupSecondaryExpr: null,
        rawPrimaryExpr: 't.owner_user_id::text',
        rawSecondaryExpr: null,
        modelFilterColumn: 'dim_key',
      }
    }

    if (normPrimary === 'requestType' && modelFilterCount === 0) {
      return {
        dimKind: 'request_type',
        rollupPrimaryExpr: 'dim_key',
        rollupSecondaryExpr: null,
        rawPrimaryExpr: 'r.request_type',
        rawSecondaryExpr: null,
        modelFilterColumn: null,
      }
    }

    if (normPrimary === 'provider' && modelFilterCount === 0) {
      return {
        dimKind: 'provider',
        rollupPrimaryExpr: 'dim_key',
        rollupSecondaryExpr: null,
        rawPrimaryExpr: "COALESCE(NULLIF(BTRIM(r.provider), ''), 'unknown')",
        rawSecondaryExpr: null,
        modelFilterColumn: null,
      }
    }

    return null
  }

  // 2D combinations
  if (normPrimary === 'harness' && normSecondary === 'model') {
    return {
      dimKind: 'model',
      rollupPrimaryExpr: 'harness',
      rollupSecondaryExpr: 'dim_key',
      rawPrimaryExpr: 't.harness',
      rawSecondaryExpr: 'r.model',
      modelFilterColumn: modelFilterCount > 0 ? 'dim_key' : null,
    }
  }

  if (normPrimary === 'model' && normSecondary === 'harness') {
    return {
      dimKind: 'model',
      rollupPrimaryExpr: 'dim_key',
      rollupSecondaryExpr: 'harness',
      rawPrimaryExpr: 'r.model',
      rawSecondaryExpr: 't.harness',
      modelFilterColumn: modelFilterCount > 0 ? 'dim_key' : null,
    }
  }

  if (normPrimary === 'ownerUserId' && normSecondary === 'model') {
    return {
      dimKind: 'model',
      rollupPrimaryExpr: 'owner_user_id::text',
      rollupSecondaryExpr: 'dim_key',
      rawPrimaryExpr: 't.owner_user_id::text',
      rawSecondaryExpr: 'r.model',
      modelFilterColumn: modelFilterCount > 0 ? 'dim_key' : null,
    }
  }

  if (normPrimary === 'model' && normSecondary === 'ownerUserId') {
    return {
      dimKind: 'model',
      rollupPrimaryExpr: 'dim_key',
      rollupSecondaryExpr: 'owner_user_id::text',
      rawPrimaryExpr: 'r.model',
      rawSecondaryExpr: 't.owner_user_id::text',
      modelFilterColumn: modelFilterCount > 0 ? 'dim_key' : null,
    }
  }

  if (normPrimary === 'reasoningEffort' && normSecondary === 'model') {
    return {
      dimKind: 'effort_model',
      rollupPrimaryExpr: 'dim_key',
      rollupSecondaryExpr: 'secondary_key',
      rawPrimaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
      rawSecondaryExpr: 'r.model',
      modelFilterColumn: modelFilterCount > 0 ? 'secondary_key' : null,
    }
  }

  if (normPrimary === 'model' && normSecondary === 'reasoningEffort') {
    return {
      dimKind: 'effort_model',
      rollupPrimaryExpr: 'secondary_key',
      rollupSecondaryExpr: 'dim_key',
      rawPrimaryExpr: 'r.model',
      rawSecondaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
      modelFilterColumn: modelFilterCount > 0 ? 'secondary_key' : null,
    }
  }

  if (normPrimary === 'harness' && normSecondary === 'reasoningEffort') {
    if (modelFilterCount === 0) {
      return {
        dimKind: 'effort',
        rollupPrimaryExpr: 'harness',
        rollupSecondaryExpr: 'dim_key',
        rawPrimaryExpr: 't.harness',
        rawSecondaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
        modelFilterColumn: null,
      }
    }
    if (modelFilterCount === 1) {
      return {
        dimKind: 'effort_model',
        rollupPrimaryExpr: 'harness',
        rollupSecondaryExpr: 'dim_key',
        rawPrimaryExpr: 't.harness',
        rawSecondaryExpr: "COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none')",
        modelFilterColumn: 'secondary_key',
      }
    }
  }

  return null
}

function buildSpansDisjunction(
  columnName: string,
  spans: readonly ContiguousTimeSpan[]
): ParameterizedClause {
  const parts: string[] = []
  const bindings: SqlBindingValue[] = []

  for (const span of spans) {
    parts.push(`(${columnName} >= ?::timestamptz AND ${columnName} < ?::timestamptz)`)
    bindings.push(span.fromIso, span.toIso)
  }

  return {
    sql: parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`,
    bindings,
  }
}

function buildBucketTimestampExpr(
  timestampColumn: string,
  bucketSeconds: number,
  tzOffsetSeconds: number
): ParameterizedClause {
  if (tzOffsetSeconds === 0) {
    return {
      sql: `to_timestamp(floor(extract(epoch from ${timestampColumn}) / ?) * ?)`,
      bindings: [bucketSeconds, bucketSeconds],
    }
  }

  return {
    sql: `to_timestamp(floor((extract(epoch from ${timestampColumn}) + ?) / ?) * ? - ?)`,
    bindings: [tzOffsetSeconds, bucketSeconds, bucketSeconds, tzOffsetSeconds],
  }
}

function buildRequestRollupWhereClause(
  spans: readonly ContiguousTimeSpan[],
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('bucket_start', spans)
  const clauses: string[] = [spanClause.sql]
  const bindings: SqlBindingValue[] = [...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, '', true)
  if (filters) {
    appendInClause(clauses, bindings, 'request_type', filters.requestTypes)
    appendInClause(clauses, bindings, 'provider_norm', filters.providers)
    appendInClause(clauses, bindings, 'model', filters.models)
    appendInClause(clauses, bindings, 'reasoning_effort_norm', filters.reasoningEfforts)
    appendInClause(clauses, bindings, 'status', filters.statuses)
  }

  return { sql: clauses.join(' AND '), bindings }
}

function buildTurnRollupWhereClause(
  spans: readonly ContiguousTimeSpan[],
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('bucket_start', spans)
  const clauses: string[] = [spanClause.sql]
  const bindings: SqlBindingValue[] = [...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, '', true)

  return { sql: clauses.join(' AND '), bindings }
}

function buildTurnModelRollupWhereClause(
  spans: readonly ContiguousTimeSpan[],
  spec: TurnModelRollupSpec,
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('bucket_start', spans)
  const clauses: string[] = ['dim_kind = ?', spanClause.sql]
  const bindings: SqlBindingValue[] = [spec.dimKind, ...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, '', false)
  if (spec.modelFilterColumn && filters?.models && filters.models.length > 0) {
    appendInClause(clauses, bindings, spec.modelFilterColumn, filters.models)
  }

  return { sql: clauses.join(' AND '), bindings }
}

function buildRawRequestsSpansWhereClause(
  spans: readonly ContiguousTimeSpan[],
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('occurred_at', spans)
  const clauses: string[] = [spanClause.sql]
  const bindings: SqlBindingValue[] = [...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, '', true)
  if (filters) {
    appendInClause(clauses, bindings, 'request_type', filters.requestTypes)
    appendInClause(
      clauses,
      bindings,
      "COALESCE(NULLIF(BTRIM(provider), ''), 'unknown')",
      filters.providers
    )
    appendInClause(clauses, bindings, 'model', filters.models)
    appendInClause(
      clauses,
      bindings,
      "COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none')",
      filters.reasoningEfforts
    )
    appendInClause(clauses, bindings, 'status', filters.statuses)
  }

  return { sql: clauses.join(' AND '), bindings }
}

function buildRawTurnsSpansWhereClause(
  spans: readonly ContiguousTimeSpan[],
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('occurred_at', spans)
  const clauses: string[] = [spanClause.sql]
  const bindings: SqlBindingValue[] = [...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, '', true)

  return { sql: clauses.join(' AND '), bindings }
}

function buildRawTurnModelJoinWhereClause(
  spans: readonly ContiguousTimeSpan[],
  filters?: TelemetryFilter
): ParameterizedClause {
  const spanClause = buildSpansDisjunction('t.occurred_at', spans)
  const clauses: string[] = [spanClause.sql]
  const bindings: SqlBindingValue[] = [...spanClause.bindings]

  appendRollupEntityFilters(clauses, bindings, filters, 't.', false)
  if (filters?.models && filters.models.length > 0) {
    appendInClause(clauses, bindings, 'r.model', filters.models)
  }

  return { sql: clauses.join(' AND '), bindings }
}

function appendRollupEntityFilters(
  clauses: string[],
  bindings: SqlBindingValue[],
  filters: TelemetryFilter | undefined,
  prefix: string,
  allowDevices: boolean
): void {
  if (!filters) return

  if (filters.ownerUserIds && filters.ownerUserIds.length > 0) {
    clauses.push(`${prefix}owner_user_id = ANY(?::integer[])`)
    bindings.push(filters.ownerUserIds)
  }

  if (allowDevices && filters.deviceIds && filters.deviceIds.length > 0) {
    const allUuids = filters.deviceIds.every((id) => UUID_PATTERN.test(id))
    if (allUuids) {
      const placeholders = filters.deviceIds.map(() => '?::uuid').join(', ')
      clauses.push(`${prefix}device_id IN (${placeholders})`)
    } else {
      const placeholders = filters.deviceIds.map(() => '?').join(', ')
      clauses.push(`${prefix}device_id::text IN (${placeholders})`)
    }
    bindings.push(...filters.deviceIds)
  }

  const combinedHarnesses = mergeStringLists(filters.harnesses, filters.harnessIds)
  appendInClause(clauses, bindings, `${prefix}harness`, combinedHarnesses)
}

function appendInClause(
  clauses: string[],
  bindings: SqlBindingValue[],
  expression: string,
  values: readonly string[] | undefined
): void {
  if (!values || values.length === 0) return
  const placeholders = values.map(() => '?').join(', ')
  clauses.push(`${expression} IN (${placeholders})`)
  bindings.push(...values)
}

function mergeStringLists(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined
): string[] | undefined {
  const combined = [...(first ?? []), ...(second ?? [])]
  return combined.length > 0 ? combined : undefined
}

function hasUnsupportedBaseFilters(filters?: TelemetryFilter): boolean {
  if (!filters) return false
  return (
    hasNonEmptyList(filters.sessionIds) ||
    hasNonEmptyList(filters.projectIds) ||
    hasNonEmptyList(filters.granularities)
  )
}

function hasRequestLevelFilters(filters?: TelemetryFilter): boolean {
  if (!filters) return false
  return (
    hasNonEmptyList(filters.models) ||
    hasNonEmptyList(filters.providers) ||
    hasNonEmptyList(filters.requestTypes) ||
    hasNonEmptyList(filters.reasoningEfforts) ||
    hasNonEmptyList(filters.statuses)
  )
}

function isEmptyOwnerUserIdsFilter(filters?: TelemetryFilter): boolean {
  return Boolean(filters?.ownerUserIds !== undefined && filters.ownerUserIds.length === 0)
}

function hasNonEmptyList(values: readonly unknown[] | undefined): boolean {
  return Boolean(values && values.length > 0)
}

function isStandardMaxTurnDuration(maxTurnDurationMs: number | undefined | null): boolean {
  const cap = normalizeTurnDurationCap(maxTurnDurationMs)
  return cap === null || cap === CAPPED_TURN_DURATION_MS
}

function parseTimeRangeMs(timeRange: TelemetryTimeRange): { fromMs: number; toMs: number } | null {
  const fromMs = Date.parse(timeRange.from)
  const toMs = Date.parse(timeRange.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return null
  }
  return { fromMs, toMs }
}

function normalizeTzOffsetSeconds(tzOffsetMinutes: number | undefined): number {
  if (typeof tzOffsetMinutes !== 'number' || !Number.isFinite(tzOffsetMinutes)) {
    return 0
  }
  const seconds = Math.trunc(tzOffsetMinutes * 60)
  return Math.max(MIN_TZ_OFFSET_SECONDS, Math.min(MAX_TZ_OFFSET_SECONDS, seconds))
}

function isPlanEmpty(plan: RollupWindowPlan): boolean {
  return plan.day1dSpans.length === 0 && plan.hour1hSpans.length === 0 && plan.rawSpans.length === 0
}

function appendCoalescedSpan(list: NumericSpan[], startMs: number, endMs: number): void {
  if (endMs <= startMs) return
  const last = list[list.length - 1]
  if (last && last.endMs === startMs) {
    last.endMs = endMs
  } else {
    list.push({ startMs, endMs })
  }
}

function toIsoSpans(spans: readonly NumericSpan[]): ContiguousTimeSpan[] {
  return spans.map((span) => ({
    fromIso: new Date(span.startMs).toISOString(),
    toIso: new Date(span.endMs).toISOString(),
  }))
}

function createEmptySummaryMetrics(): TelemetrySummaryMetrics {
  return {
    eventCount: 0,
    requestCount: 0,
    turnCount: 0,
    errorCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWriteByTtl: {},
    reasoningTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    cacheSavingsUsd: 0,
    avgLatencyMs: null,
    avgTtftMs: null,
    outputTokensPerSec: null,
    avgTurnDurationMs: null,
    totalTurnDurationMs: 0,
    activeTurnDurationUserCount: 0,
    activeDeviceCount: 0,
    activeProjectCount: 0,
    activeUserCount: 0,
  }
}

function createEmptyFilterValues(): TelemetryFilterValues {
  return {
    deviceIds: [],
    harnesses: [],
    models: [],
    requestTypes: [],
    reasoningEfforts: [],
  }
}
