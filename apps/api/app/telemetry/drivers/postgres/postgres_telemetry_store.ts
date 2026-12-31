import { aggregateTurn } from '#telemetry/aggregate_turn'
import db from '@adonisjs/lucid/services/db'
import {
  ACTIVE_OWNER_COUNT_SQL,
  selectBreakdownGroups,
} from '#telemetry/drivers/postgres/postgres_breakdown_selection'
import type { PostgresTelemetryDriverConfig } from '#config/telemetry'
import {
  TelemetryStoreContract,
  type BackfillRollupsOptions,
  type BackfillRollupsResult,
  type FlushDirtyRollupsOptions,
  type FlushDirtyRollupsResult,
  type RollupQueueStatus,
  type RealtimeSeedRecord,
  type RealtimeSeedQueryOptions,
  type RepriceTelemetryOptions,
  type RepriceTelemetryResult,
} from '#telemetry/contracts/telemetry_store_contract'
import {
  BUCKET_INTERVAL_SECONDS,
  assertSafeTableName,
  turnDurationSql,
  buildTimeSeriesPointKey,
  includeTurnBuckets,
  type TurnBucket,
  buildRequestWhereClause,
  buildTurnWhereClause,
  buildTurnDimensionsJoin,
  getDimensionExpression,
  isValidRequestType,
  parseCacheWriteByTtl,
  toIsoString,
  toNullableIsoString,
  toNullableRoundedNumber,
  toSafeNumber,
  toSafeDurationMs,
  normalizeTurnDurationCap,
} from '#telemetry/drivers/postgres/postgres_query_builder'
import { PostgresRollupQueryRouter } from '#telemetry/drivers/postgres/postgres_rollup_query_router'
import {
  POSTGRES_ROLLUP_TABLES,
  PostgresRollupRecomputer,
  floorToUtcHourIso,
  markDirtyHourBuckets,
  type DirtyHourBucketRef,
} from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import {
  nanoUsdToUsd,
  TURN_DURATION_SOURCES,
  type HealthDependencyStatus,
  type TelemetryBreakdownItem,
  type TelemetryBreakdownQuery,
  type TelemetryDimension,
  type TelemetryFilterValues,
  type TelemetryFilterValuesQuery,
  type TelemetryRecentTurnItem,
  type TelemetryRecentTurnsQuery,
  type TelemetryRequestRecord,
  type TelemetryRequestType,
  type TelemetrySummaryMetrics,
  type TelemetrySummaryQuery,
  type TelemetryTimeSeriesPoint,
  type TelemetryTimeSeriesQuery,
  type TelemetryTurnBatchIngestResponse,
  type TelemetryTurnIngestRecord,
  type TelemetryTurnIngestResponse,
  type TelemetryTurnRecord,
  type WireId,
  wireIdToUuid,
  uuidToWireId,
} from '@toktaken/shared'

const BATCH_INSERT_CHUNK_SIZE = 200
const DEFAULT_RECENT_TURNS_LIMIT = 20

const TURN_DIRECT_DIMENSION_SQL: Readonly<Partial<Record<TelemetryDimension, string>>> = {
  ownerUserId: 't.owner_user_id::text',
  deviceId: 't.device_id::text',
  projectId:
    "CASE WHEN t.project_id IS NULL THEN 'unassigned' ELSE REPLACE(t.project_id::text, '-', '') END",
  harness: 't.harness',
  harnessId: 't.harness',
}

/**
 * PostgreSQL adapter for the pluggable telemetry store (standard PG 16/17 SQL,
 * zero TimescaleDB dependency, zero cross-plane JOINs to control-plane tables).
 *
 * All PostgreSQL-specific SQL (`extract(epoch ...)`, `to_timestamp`, `FILTER (WHERE ...)`,
 * `LATERAL jsonb_each_text`, `ON CONFLICT`, JSONB serialization, bulk inserts) MUST stay
 * strictly encapsulated inside `app/telemetry/drivers/postgres/`.
 */
export default class PostgresTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'postgres' as const
  private readonly safeTurnsTable: string
  private readonly safeRequestsTable: string
  private readonly rollupRecomputer: PostgresRollupRecomputer
  private readonly rollupQueryRouter: PostgresRollupQueryRouter
  private readonly enableRollupReads: boolean

  constructor(private readonly config: PostgresTelemetryDriverConfig) {
    super()
    this.safeTurnsTable = assertSafeTableName(this.config.turnsTable)
    this.safeRequestsTable = assertSafeTableName(this.config.requestsTable)
    this.enableRollupReads = this.config.enableRollupReads !== false
    this.rollupRecomputer = new PostgresRollupRecomputer(
      this.config.connection,
      this.config.turnsTable,
      this.config.requestsTable
    )
    this.rollupQueryRouter = new PostgresRollupQueryRouter(
      this.config.connection,
      this.config.turnsTable,
      this.config.requestsTable,
      {
        querySummaryRaw: (q) => this.querySummaryRaw(q),
        queryTimeSeriesRaw: (q) => this.queryTimeSeriesRaw(q),
        queryBreakdownRaw: (q) => this.queryBreakdownRaw(q),
        queryFilterValuesRaw: (q) => this.queryFilterValuesRaw(q),
      }
    )
  }

  async ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
    const batch = await this.ingestTurnBatch([record])
    return batch.results[0]!
  }

  async ingestTurnBatch(
    records: readonly TelemetryTurnIngestRecord[],
    onAccepted?: (accepted: TelemetryTurnIngestRecord[]) => void
  ): Promise<TelemetryTurnBatchIngestResponse> {
    const accepted = new Map<number, TelemetryTurnIngestRecord>()
    if (records.length)
      await db.connection(this.config.connection).transaction(async (trx) => {
        // Serialize writers for the same device only. A retried turn must never acquire
        // new requests, and a retried request must never inflate another turn's totals.
        for (const deviceId of [...new Set(records.map(({ turn }) => turn.deviceId))].sort()) {
          await trx.rawQuery('SELECT pg_advisory_xact_lock(hashtextextended(?, 1))', [deviceId])
        }
        const identities = records.map(({ turn }) => [turn.deviceId, turn.sessionId, turn.turnId])
        const existing = await trx
          .knexClient(this.config.turnsTable)
          .select('device_id', 'session_id', 'turn_id')
          .whereIn(['device_id', 'session_id', 'turn_id'], identities)
        const seen = new Set<string>()
        for (const row of existing) {
          seen.add(
            buildTurnIdentityKey(
              row.device_id,
              uuidToWireId(row.session_id),
              uuidToWireId(row.turn_id)
            )
          )
        }
        const pending = new Map<number, TelemetryRequestRecord[]>()
        const requests = new Map<string, { index: number; request: TelemetryRequestRecord }>()
        for (const [index, { turn, requests: items }] of records.entries()) {
          const key = buildTurnIdentityKey(turn.deviceId, turn.sessionId, turn.turnId)
          if (seen.has(key)) continue
          seen.add(key)
          pending.set(index, [])
          for (const request of items) {
            const id = request.deviceId + ':' + request.requestId
            if (!requests.has(id)) requests.set(id, { index, request })
          }
        }
        const candidates = [...requests.values()]
        for (let offset = 0; offset < candidates.length; offset += BATCH_INSERT_CHUNK_SIZE) {
          const chunk = candidates.slice(offset, offset + BATCH_INSERT_CHUNK_SIZE)
          const inserted = await trx
            .knexClient(this.config.requestsTable)
            .insert(chunk.map(({ request }) => this.mapRequestRow(request)))
            .onConflict(['device_id', 'request_id'])
            .ignore()
            .returning(['device_id', 'request_id'])
          for (const row of inserted) {
            const { index, request } = requests.get(
              row.device_id + ':' + uuidToWireId(row.request_id)
            )!
            pending.get(index)!.push(request)
          }
        }
        const dirty: DirtyHourBucketRef[] = []
        for (const [index, items] of pending) {
          if (!items.length) continue
          const record = records[index]!
          const turn =
            items.length === record.requests.length
              ? record.turn
              : aggregateTurn(record.turn, items)
          accepted.set(index, { turn, requests: items })
          for (const event of [turn, ...items]) {
            dirty.push({
              ownerUserId: event.ownerUserId,
              hourBucketIso: floorToUtcHourIso(event.occurredAt),
            })
          }
        }
        if (accepted.size) {
          const rows = [...accepted.values()].map(({ turn }) => this.mapTurnRow(turn))
          for (let offset = 0; offset < rows.length; offset += BATCH_INSERT_CHUNK_SIZE) {
            await trx
              .knexClient(this.config.turnsTable)
              .insert(rows.slice(offset, offset + BATCH_INSERT_CHUNK_SIZE))
          }
          await markDirtyHourBuckets(trx, dirty, records[0]!.turn.ingestedAt)
        }
      })
    onAccepted?.([...accepted.values()])
    const results = records.map(({ turn }, index) => ({
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      deviceId: turn.deviceId,
      acceptedRequests: accepted.get(index)?.requests.length ?? 0,
      duplicate: !accepted.has(index),
      driver: this.driverName,
    }))
    return {
      totalTurns: records.length,
      acceptedTurns: accepted.size,
      duplicateTurns: records.length - accepted.size,
      acceptedRequests: results.reduce((sum, row) => sum + row.acceptedRequests, 0),
      driver: this.driverName,
      results,
    }
  }

  async querySummary(query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    if (this.enableRollupReads) {
      return this.rollupQueryRouter.querySummary(query)
    }
    return this.querySummaryRaw(query)
  }

  private async querySummaryRaw(query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    const connection = db.connection(this.config.connection)
    const requestWhere = buildRequestWhereClause(query.timeRange, query.filters)
    const turnWhere = buildTurnWhereClause(query.timeRange, query.filters, this.safeRequestsTable)
    const shouldFetchTtl = Boolean(query.includeCacheWriteByTtl)
    const maxTurnDurationMs = normalizeTurnDurationCap(query.maxTurnDurationMs)
    const turnDurationExpr = turnDurationSql(maxTurnDurationMs !== null, 't.')
    const turnDurationBindings =
      maxTurnDurationMs !== null
        ? [maxTurnDurationMs, maxTurnDurationMs, ...turnWhere.bindings]
        : turnWhere.bindings

    const [summaryResult, ttlResult, turnDurationResult] = await Promise.all([
      connection.rawQuery(
        `
        SELECT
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
          AVG(duration_ms) FILTER (WHERE duration_ms > 0)::double precision AS avg_latency_ms,
          AVG(ttft_ms) FILTER (WHERE ttft_ms > 0)::double precision AS avg_ttft_ms,
          CASE
            WHEN COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0) > 0
            THEN (SUM(output_tokens) FILTER (WHERE duration_ms > 0 AND output_tokens > 0))::double precision * 1000.0
              / SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0)
            ELSE NULL
          END AS output_tokens_per_sec,
          COUNT(DISTINCT device_id)::bigint AS active_device_count,
          COUNT(DISTINCT owner_user_id)::bigint AS active_user_count
        FROM ${this.safeRequestsTable}
        WHERE ${requestWhere.sql}
        `,
        requestWhere.bindings
      ),
      shouldFetchTtl
        ? connection.rawQuery(
            `
            SELECT
              kv.key AS ttl_key,
              COALESCE(SUM(kv.value::bigint), 0)::bigint AS tokens
            FROM ${this.safeRequestsTable}
            CROSS JOIN LATERAL jsonb_each_text(cache_write_by_ttl) AS kv(key, value)
            WHERE ${requestWhere.sql}
            GROUP BY kv.key
            ORDER BY kv.key ASC
            `,
            requestWhere.bindings
          )
        : Promise.resolve({ rows: [] }),
      connection.rawQuery(
        `
        SELECT
          COUNT(*)::bigint AS turn_count,
          AVG(${turnDurationExpr}) FILTER (WHERE t.duration_ms > 0)::double precision AS avg_turn_duration_ms,
          COALESCE(SUM(${turnDurationExpr}) FILTER (WHERE t.duration_ms > 0), 0)::bigint AS total_turn_duration_ms,
          COUNT(DISTINCT t.project_id)::bigint AS active_project_count,
          COUNT(DISTINCT t.owner_user_id) FILTER (WHERE t.duration_ms > 0)::bigint AS active_turn_duration_user_count
        FROM ${this.safeTurnsTable} t
        WHERE ${turnWhere.sql}
        `,
        turnDurationBindings
      ),
    ])

    const row = (summaryResult.rows?.[0] ?? {}) as Record<string, unknown>
    const requestCount = toSafeNumber(row.request_count)
    const cacheWriteByTtl: Record<string, number> = {}

    for (const ttlRow of (ttlResult.rows ?? []) as Array<Record<string, unknown>>) {
      const key = String(ttlRow.ttl_key ?? '')
      const tokens = toSafeNumber(ttlRow.tokens)
      if (key && tokens > 0) {
        cacheWriteByTtl[key] = tokens
      }
    }

    const turnDurationRow = (turnDurationResult.rows?.[0] ?? {}) as Record<string, unknown>

    return {
      eventCount: requestCount,
      requestCount,
      turnCount: toSafeNumber(turnDurationRow.turn_count),
      errorCount: toSafeNumber(row.error_count),
      inputTokens: toSafeNumber(row.input_tokens),
      outputTokens: toSafeNumber(row.output_tokens),
      cacheReadTokens: toSafeNumber(row.cache_read_tokens),
      cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
      cacheWriteByTtl,
      reasoningTokens: toSafeNumber(row.reasoning_tokens),
      totalTokens: toSafeNumber(row.total_tokens),
      totalCostUsd: nanoUsdToUsd(toSafeNumber(row.cost_nano_usd)),
      cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(row.cache_savings_nano_usd)),
      avgLatencyMs: toNullableRoundedNumber(row.avg_latency_ms),
      avgTtftMs: toNullableRoundedNumber(row.avg_ttft_ms),
      outputTokensPerSec: toNullableRoundedNumber(row.output_tokens_per_sec),
      avgTurnDurationMs: toNullableRoundedNumber(turnDurationRow.avg_turn_duration_ms),
      totalTurnDurationMs: toSafeDurationMs(turnDurationRow.total_turn_duration_ms),
      activeTurnDurationUserCount: toSafeNumber(turnDurationRow.active_turn_duration_user_count),
      activeDeviceCount: toSafeNumber(row.active_device_count),
      activeProjectCount: toSafeNumber(turnDurationRow.active_project_count),
      activeUserCount: toSafeNumber(row.active_user_count),
    }
  }

  async queryTimeSeries(query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    if (this.enableRollupReads) {
      return this.rollupQueryRouter.queryTimeSeries(query)
    }
    return this.queryTimeSeriesRaw(query)
  }

  private async queryTimeSeriesRaw(
    query: TelemetryTimeSeriesQuery
  ): Promise<TelemetryTimeSeriesPoint[]> {
    const connection = db.connection(this.config.connection)
    const bucketSeconds = BUCKET_INTERVAL_SECONDS[query.bucket]
    const tzOffsetSeconds = normalizeTzOffsetSeconds(query.tzOffsetMinutes)
    const requestWhere = buildRequestWhereClause(query.timeRange, query.filters)

    const bucketExpr =
      tzOffsetSeconds === 0
        ? 'to_timestamp(floor(extract(epoch from occurred_at) / ?) * ?)'
        : 'to_timestamp(floor((extract(epoch from occurred_at) + ?) / ?) * ? - ?)'
    const bucketBindings =
      tzOffsetSeconds === 0
        ? [bucketSeconds, bucketSeconds]
        : [tzOffsetSeconds, bucketSeconds, bucketSeconds, tzOffsetSeconds]

    const groupBy = query.groupBy ?? []
    const dimSelectItems = groupBy.map((dim, idx) => `${getDimensionExpression(dim)} AS dim_${idx}`)
    const dimSelectClause =
      dimSelectItems.length > 0 ? `,\n        ${dimSelectItems.join(',\n        ')}` : ''
    const groupByIndices = Array.from({ length: 1 + groupBy.length }, (_, idx) => String(idx + 1))
    const groupByClause = groupByIndices.join(', ')
    const orderByClause = groupByIndices.map((idx) => `${idx} ASC`).join(', ')
    const shouldFetchTurnDuration = Boolean(query.includeTurnDuration)

    const requestsPromise = connection.rawQuery(
      `
      SELECT
        ${bucketExpr} AS bucket_start${dimSelectClause},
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
        AVG(duration_ms) FILTER (WHERE duration_ms > 0)::double precision AS avg_latency_ms,
        AVG(ttft_ms) FILTER (WHERE ttft_ms > 0)::double precision AS avg_ttft_ms
      FROM ${this.safeRequestsTable}
      WHERE ${requestWhere.sql}
      GROUP BY ${groupByClause}
      ORDER BY ${orderByClause}
      `,
      [...bucketBindings, ...requestWhere.bindings]
    )

    // Always attribute turn counts to turn completion buckets (`telemetry_turns.occurred_at`)
    // so raw queries stay strictly consistent with rollups and summary queries across bucket boundaries.
    const turnStatsPromise = this.queryTimeSeriesTurnStatsRaw(
      connection,
      query,
      bucketSeconds,
      tzOffsetSeconds,
      groupBy,
      shouldFetchTurnDuration
    )

    const [result, turnStatsByPointKey] = await Promise.all([requestsPromise, turnStatsPromise])

    const rows = (result.rows ?? []) as Array<Record<string, unknown>>
    const ttlByPointKey = new Map<string, Record<string, number>>()

    if (
      Boolean(query.includeCacheWriteByTtl) &&
      rows.some((row) => toSafeNumber(row.cache_write_tokens) > 0)
    ) {
      const ttlResult = await connection.rawQuery(
        `
        SELECT
          ${bucketExpr} AS bucket_start${dimSelectClause},
          kv.key AS ttl_key,
          COALESCE(SUM(kv.value::bigint), 0)::bigint AS tokens
        FROM ${this.safeRequestsTable}
        CROSS JOIN LATERAL jsonb_each_text(cache_write_by_ttl) AS kv(key, value)
        WHERE ${requestWhere.sql}
        GROUP BY ${groupByClause}, kv.key
        ORDER BY ${orderByClause}, kv.key ASC
        `,
        [...bucketBindings, ...requestWhere.bindings]
      )

      for (const ttlRow of (ttlResult.rows ?? []) as Array<Record<string, unknown>>) {
        const ttlKey = String(ttlRow.ttl_key ?? '')
        const tokens = toSafeNumber(ttlRow.tokens)
        if (!ttlKey || tokens <= 0) {
          continue
        }
        const pointKey = buildTimeSeriesPointKey(ttlRow, groupBy.length)
        const bucket = ttlByPointKey.get(pointKey) ?? {}
        bucket[ttlKey] = tokens
        ttlByPointKey.set(pointKey, bucket)
      }
    }

    const points = includeTurnBuckets(rows, turnStatsByPointKey, groupBy.length)
    return points.map((row) => {
      const requestCount = toSafeNumber(row.request_count)
      const dimensions: Partial<Record<TelemetryDimension, string>> = {}
      for (const [idx, dim] of groupBy.entries()) {
        dimensions[dim] = String(row[`dim_${idx}`] ?? '')
      }
      const pointKey = buildTimeSeriesPointKey(row, groupBy.length)
      const cacheWriteByTtl = ttlByPointKey.get(pointKey)
      const turnStats = turnStatsByPointKey.get(pointKey)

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
        ...(cacheWriteByTtl ? { cacheWriteByTtl } : {}),
        reasoningTokens: toSafeNumber(row.reasoning_tokens),
        totalTokens: toSafeNumber(row.total_tokens),
        totalCostUsd: nanoUsdToUsd(toSafeNumber(row.cost_nano_usd)),
        cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(row.cache_savings_nano_usd)),
        avgLatencyMs: toNullableRoundedNumber(row.avg_latency_ms),
        avgTtftMs: toNullableRoundedNumber(row.avg_ttft_ms),
        ...(shouldFetchTurnDuration
          ? {
              totalTurnDurationMs: turnStats?.totalTurnDurationMs ?? 0,
              validTurnDurationCount: turnStats?.validTurnDurationCount ?? 0,
            }
          : {}),
      }
    })
  }

  private async queryTimeSeriesTurnStatsRaw(
    connection: ReturnType<typeof db.connection>,
    query: TelemetryTimeSeriesQuery,
    bucketSeconds: number,
    tzOffsetSeconds: number,
    groupBy: readonly TelemetryDimension[],
    includeTurnDuration: boolean
  ): Promise<Map<string, TurnBucket>> {
    const turnWhere = buildTurnWhereClause(query.timeRange, query.filters, this.safeRequestsTable)
    const maxTurnDurationMs = includeTurnDuration
      ? normalizeTurnDurationCap(query.maxTurnDurationMs)
      : null
    const turnDurExpr = turnDurationSql(maxTurnDurationMs !== null, 't.')
    const durationSelectClause = includeTurnDuration
      ? `,\n            COALESCE(SUM(${turnDurExpr}) FILTER (WHERE t.duration_ms > 0), 0)::bigint AS total_turn_duration_ms,\n            COUNT(*) FILTER (WHERE t.duration_ms > 0)::bigint AS valid_turn_duration_count`
      : ''

    const turnBucketExpr =
      tzOffsetSeconds === 0
        ? 'to_timestamp(floor(extract(epoch from t.occurred_at) / ?) * ?)'
        : 'to_timestamp(floor((extract(epoch from t.occurred_at) + ?) / ?) * ? - ?)'
    const bucketBindings =
      tzOffsetSeconds === 0
        ? [bucketSeconds, bucketSeconds]
        : [tzOffsetSeconds, bucketSeconds, bucketSeconds, tzOffsetSeconds]

    const groupByClause = Array.from({ length: 1 + groupBy.length }, (_, idx) =>
      String(idx + 1)
    ).join(', ')

    const isDirectTurnGroupBy = groupBy.every((dim) => Boolean(TURN_DIRECT_DIMENSION_SQL[dim]))

    const dimensionJoin = buildTurnDimensionsJoin(
      this.safeRequestsTable,
      groupBy.map((dim, idx) => `${getDimensionExpression(dim)} AS dim_${idx}`).join(', '),
      query.filters
    )
    const tdResult = isDirectTurnGroupBy
      ? await connection.rawQuery(
          `
          SELECT
            ${turnBucketExpr} AS bucket_start${
              groupBy.length > 0
                ? `,\n            ${groupBy
                    .map((dim, idx) => `${TURN_DIRECT_DIMENSION_SQL[dim]!} AS dim_${idx}`)
                    .join(',\n            ')}`
                : ''
            },
            COUNT(*)::bigint AS turn_count${durationSelectClause}
          FROM ${this.safeTurnsTable} t
          WHERE ${turnWhere.sql}
          GROUP BY ${groupByClause}
          `,
          [
            ...bucketBindings,
            ...(includeTurnDuration && maxTurnDurationMs !== null ? [maxTurnDurationMs] : []),
            ...turnWhere.bindings,
          ]
        )
      : await connection.rawQuery(
          `
          SELECT
            ${turnBucketExpr} AS bucket_start,
            ${groupBy.map((_, idx) => `td.dim_${idx} AS dim_${idx}`).join(',\n            ')},
            COUNT(*)::bigint AS turn_count${durationSelectClause}
          FROM ${this.safeTurnsTable} t
          ${dimensionJoin.sql}
          WHERE ${turnWhere.sql}
          GROUP BY ${groupByClause}
          `,
          [
            ...bucketBindings,
            ...(includeTurnDuration && maxTurnDurationMs !== null ? [maxTurnDurationMs] : []),
            ...dimensionJoin.bindings,
            ...turnWhere.bindings,
          ]
        )

    const map = new Map<string, TurnBucket>()
    for (const tdRow of (tdResult.rows ?? []) as Array<Record<string, unknown>>) {
      const pointKey = buildTimeSeriesPointKey(tdRow, groupBy.length)
      map.set(pointKey, {
        row: tdRow,
        turnCount: toSafeNumber(tdRow.turn_count),
        totalTurnDurationMs: includeTurnDuration
          ? toSafeDurationMs(tdRow.total_turn_duration_ms)
          : 0,
        validTurnDurationCount: includeTurnDuration
          ? toSafeNumber(tdRow.valid_turn_duration_count)
          : 0,
      })
    }
    return map
  }

  async queryBreakdown(query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    if (this.enableRollupReads) {
      return this.rollupQueryRouter.queryBreakdown(query)
    }
    return this.queryBreakdownRaw(query)
  }

  private async queryBreakdownRaw(
    query: TelemetryBreakdownQuery
  ): Promise<TelemetryBreakdownItem[]> {
    const connection = db.connection(this.config.connection)
    const dimExpr = getDimensionExpression(query.dimension)
    const secExpr = query.secondaryDimension
      ? getDimensionExpression(query.secondaryDimension)
      : null
    const requestWhere = buildRequestWhereClause(query.timeRange, query.filters)

    const secondarySelect = secExpr ? `,\n        ${secExpr} AS secondary_key` : ''
    const groupByClause = secExpr ? '1, 2' : '1'
    const selection = selectBreakdownGroups(
      `
      SELECT
        ${dimExpr} AS dim_key${secondarySelect},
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
        COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS total_duration_ms,
        AVG(duration_ms) FILTER (WHERE duration_ms > 0)::double precision AS avg_latency_ms,
        AVG(ttft_ms) FILTER (WHERE ttft_ms > 0)::double precision AS avg_ttft_ms,
        CASE
          WHEN COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0), 0) > 0
          THEN (SUM(output_tokens) FILTER (WHERE duration_ms > 0 AND output_tokens > 0))::double precision * 1000.0
            / SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0)
          ELSE NULL
        END AS output_tokens_per_sec${query.includeActiveOwnerCount ? ACTIVE_OWNER_COUNT_SQL : ''}
      FROM ${this.safeRequestsTable}
      WHERE ${requestWhere.sql}
      GROUP BY ${groupByClause}
      `,
      query
    )
    const result = await connection.rawQuery(selection.sql, [
      ...requestWhere.bindings,
      ...selection.bindings,
    ])

    const rows = (result.rows ?? []) as Array<Record<string, unknown>>
    if (rows.length === 0) {
      return []
    }

    const uniqueDimKeys = Array.from(new Set(rows.map((row) => String(row.dim_key ?? ''))))
    const keyPlaceholders = uniqueDimKeys.map(() => '?').join(', ')
    const ttlByRowKey = new Map<string, Record<string, number>>()
    const turnStatsByKey = new Map<string, { average: number | null; count: number }>()
    const shouldFetchTtl =
      Boolean(query.includeCacheWriteByTtl) &&
      rows.some((row) => toSafeNumber(row.cache_write_tokens) > 0)
    const shouldFetchTurnDuration = Boolean(query.includeTurnDuration)

    const auxiliaryTasks: Array<Promise<void>> = []

    if (shouldFetchTtl) {
      const ttlGroupBy = secExpr ? '1, 2, kv.key' : '1, kv.key'
      const ttlOrderBy = secExpr ? '1 ASC, 2 ASC, kv.key ASC' : '1 ASC, kv.key ASC'

      auxiliaryTasks.push(
        connection
          .rawQuery(
            `
            SELECT
              ${dimExpr} AS dim_key${secondarySelect},
              kv.key AS ttl_key,
              COALESCE(SUM(kv.value::bigint), 0)::bigint AS tokens
            FROM ${this.safeRequestsTable}
            CROSS JOIN LATERAL jsonb_each_text(cache_write_by_ttl) AS kv(key, value)
            WHERE ${requestWhere.sql}
              AND (${dimExpr}) IN (${keyPlaceholders})
            GROUP BY ${ttlGroupBy}
            ORDER BY ${ttlOrderBy}
            `,
            [...requestWhere.bindings, ...uniqueDimKeys]
          )
          .then((ttlResult) => {
            for (const ttlRow of (ttlResult.rows ?? []) as Array<Record<string, unknown>>) {
              const dimKey = String(ttlRow.dim_key ?? '')
              const secKey = secExpr ? String(ttlRow.secondary_key ?? '') : ''
              const rowKey = secExpr ? `${dimKey}\u0000${secKey}` : dimKey
              const ttlKey = String(ttlRow.ttl_key ?? '')
              const tokens = toSafeNumber(ttlRow.tokens)
              if (!ttlKey || tokens <= 0) {
                continue
              }
              const bucket = ttlByRowKey.get(rowKey) ?? {}
              bucket[ttlKey] = tokens
              ttlByRowKey.set(rowKey, bucket)
            }
          })
      )
    }

    if (query.includeTurnCount !== false || shouldFetchTurnDuration) {
      const turnWhere = buildTurnWhereClause(query.timeRange, query.filters, this.safeRequestsTable)
      const maxTurnDurationMs = shouldFetchTurnDuration
        ? normalizeTurnDurationCap(query.maxTurnDurationMs)
        : null
      const turnDurationExpr = turnDurationSql(maxTurnDurationMs !== null, 't.')
      const avgDurationSelect = shouldFetchTurnDuration
        ? `,\n              AVG(${turnDurationExpr}) FILTER (WHERE t.duration_ms > 0)::double precision AS avg_turn_duration_ms`
        : ''

      const directDimSql = TURN_DIRECT_DIMENSION_SQL[query.dimension]
      const directSecSql = query.secondaryDimension
        ? TURN_DIRECT_DIMENSION_SQL[query.secondaryDimension]
        : undefined
      const isDirectTurnBreakdown = Boolean(
        directDimSql && (!query.secondaryDimension || directSecSql)
      )
      const directSecSelect = directSecSql
        ? `,\n              ${directSecSql} AS secondary_key`
        : ''
      const directGroupBy = directSecSql ? '1, 2' : '1'

      const tdSecondarySelect = secExpr ? ',\n              td.secondary_key AS secondary_key' : ''
      const tdGroupBy = secExpr ? 'td.dim_key, td.secondary_key' : 'td.dim_key'

      const dimensionJoin = buildTurnDimensionsJoin(
        this.safeRequestsTable,
        `${dimExpr} AS dim_key${secondarySelect}`,
        query.filters
      )
      const turnStatsPromise = isDirectTurnBreakdown
        ? connection.rawQuery(
            `
            SELECT
              ${directDimSql!} AS dim_key${directSecSelect},
              COUNT(*)::bigint AS turn_count${avgDurationSelect}
            FROM ${this.safeTurnsTable} t
            WHERE ${turnWhere.sql}
              AND (${directDimSql!}) IN (${keyPlaceholders})
            GROUP BY ${directGroupBy}
            `,
            [
              ...(shouldFetchTurnDuration && maxTurnDurationMs !== null ? [maxTurnDurationMs] : []),
              ...turnWhere.bindings,
              ...uniqueDimKeys,
            ]
          )
        : connection.rawQuery(
            `
            SELECT
              td.dim_key AS dim_key${tdSecondarySelect},
              COUNT(*)::bigint AS turn_count${avgDurationSelect}
            FROM ${this.safeTurnsTable} t
            ${dimensionJoin.sql}
            WHERE ${turnWhere.sql}
              AND td.dim_key IN (${keyPlaceholders})
            GROUP BY ${tdGroupBy}
            `,
            [
              ...(shouldFetchTurnDuration && maxTurnDurationMs !== null ? [maxTurnDurationMs] : []),
              ...dimensionJoin.bindings,
              ...turnWhere.bindings,
              ...uniqueDimKeys,
            ]
          )

      auxiliaryTasks.push(
        turnStatsPromise.then((turnStatsResult) => {
          for (const tdRow of (turnStatsResult.rows ?? []) as Array<Record<string, unknown>>) {
            const dimKey = String(tdRow.dim_key ?? '')
            const secKey = secExpr ? String(tdRow.secondary_key ?? '') : ''
            const rowKey = secExpr ? `${dimKey}\u0000${secKey}` : dimKey
            turnStatsByKey.set(rowKey, {
              average: shouldFetchTurnDuration
                ? toNullableRoundedNumber(tdRow.avg_turn_duration_ms)
                : null,
              count: toSafeNumber(tdRow.turn_count),
            })
          }
        })
      )
    }

    if (auxiliaryTasks.length > 0) {
      await Promise.all(auxiliaryTasks)
    }

    return rows.map((row) => {
      const key = String(row.dim_key ?? '')
      const secondaryKey = secExpr ? String(row.secondary_key ?? '') : undefined
      const rowKey = secExpr ? `${key}\u0000${secondaryKey ?? ''}` : key
      return {
        key,
        ...(secondaryKey !== undefined ? { secondaryKey } : {}),
        ...(query.includeActiveOwnerCount
          ? { activeOwnerCount: toSafeNumber(row.active_owner_count) }
          : {}),
        requestCount: toSafeNumber(row.request_count),
        turnCount: turnStatsByKey.get(rowKey)?.count ?? 0,
        errorCount: toSafeNumber(row.error_count),
        inputTokens: toSafeNumber(row.input_tokens),
        outputTokens: toSafeNumber(row.output_tokens),
        cacheReadTokens: toSafeNumber(row.cache_read_tokens),
        cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
        cacheWriteByTtl: ttlByRowKey.get(rowKey) ?? {},
        reasoningTokens: toSafeNumber(row.reasoning_tokens),
        totalTokens: toSafeNumber(row.total_tokens),
        totalCostUsd: nanoUsdToUsd(toSafeNumber(row.cost_nano_usd)),
        cacheSavingsUsd: nanoUsdToUsd(toSafeNumber(row.cache_savings_nano_usd)),
        totalDurationMs: toSafeDurationMs(row.total_duration_ms),
        avgLatencyMs: toNullableRoundedNumber(row.avg_latency_ms),
        avgTtftMs: toNullableRoundedNumber(row.avg_ttft_ms),
        outputTokensPerSec: toNullableRoundedNumber(row.output_tokens_per_sec),
        ...(shouldFetchTurnDuration
          ? { avgTurnDurationMs: turnStatsByKey.get(rowKey)?.average ?? null }
          : {}),
      }
    })
  }

  async queryRecentTurns(query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]> {
    const connection = db.connection(this.config.connection)
    const limit = Math.max(1, Math.min(100, query.limit ?? DEFAULT_RECENT_TURNS_LIMIT))
    const turnWhere = buildTurnWhereClause(query.timeRange, query.filters, this.safeRequestsTable)

    const result = await connection.rawQuery(
      `
      SELECT
        t.turn_id,
        t.session_id,
        t.device_id::text AS device_id,
        t.harness,
        t.harness_version,
        t.project_id,
        t.status,
        t.started_at,
        t.ended_at,
        t.duration_ms,
        t.duration_source,
        t.request_count,
        t.error_request_count,
        t.input_tokens,
        t.output_tokens,
        t.cache_read_tokens,
        t.cache_write_tokens,
        t.cache_write_by_ttl,
        t.reasoning_tokens,
        t.total_tokens
      FROM ${this.safeTurnsTable} t
      WHERE ${turnWhere.sql}
      ORDER BY t.occurred_at DESC, t.turn_id DESC
      LIMIT ?
      `,
      [...turnWhere.bindings, limit]
    )

    const rows = (result.rows ?? []) as Array<Record<string, unknown>>
    if (rows.length === 0) {
      return []
    }

    const tuplePlaceholders = rows.map(() => '(?, ?, ?)').join(', ')
    const tupleBindings: string[] = []
    for (const row of rows) {
      tupleBindings.push(String(row.device_id), String(row.session_id), String(row.turn_id))
    }

    const modelsResult = await connection.rawQuery(
      `
      SELECT DISTINCT
        r.device_id::text AS device_id,
        r.session_id,
        r.turn_id,
        r.model
      FROM ${this.safeRequestsTable} r
      WHERE (r.device_id, r.session_id, r.turn_id) IN (${tuplePlaceholders})
      ORDER BY r.model ASC
      `,
      tupleBindings
    )

    const modelsByTurn = new Map<string, string[]>()
    for (const modelRow of (modelsResult.rows ?? []) as Array<Record<string, unknown>>) {
      const compositeKey = `${String(modelRow.device_id)}:${String(modelRow.session_id)}:${String(modelRow.turn_id)}`
      const model = String(modelRow.model ?? '').trim()
      if (!model) {
        continue
      }
      const list = modelsByTurn.get(compositeKey) ?? []
      list.push(model)
      modelsByTurn.set(compositeKey, list)
    }

    return rows.map((row) => {
      const deviceId = String(row.device_id)
      const sessionId = String(row.session_id)
      const turnId = String(row.turn_id)
      const compositeKey = `${deviceId}:${sessionId}:${turnId}`

      return {
        turnId: uuidToWireId(turnId),
        sessionId: uuidToWireId(sessionId),
        deviceId,
        harness: String(row.harness ?? ''),
        harnessVersion: row.harness_version ? String(row.harness_version) : null,
        projectId: row.project_id ? uuidToWireId(String(row.project_id)) : null,
        status: String(row.status ?? 'completed'),
        startedAt: toNullableIsoString(row.started_at),
        endedAt: toIsoString(row.ended_at),
        durationMs: toSafeDurationMs(row.duration_ms),
        durationSource:
          TURN_DURATION_SOURCES.find((source) => source === row.duration_source) ?? null,
        requestCount: toSafeNumber(row.request_count),
        errorRequestCount: toSafeNumber(row.error_request_count),
        models: modelsByTurn.get(compositeKey) ?? [],
        inputTokens: toSafeNumber(row.input_tokens),
        outputTokens: toSafeNumber(row.output_tokens),
        cacheReadTokens: toSafeNumber(row.cache_read_tokens),
        cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
        cacheWriteByTtl: parseCacheWriteByTtl(row.cache_write_by_ttl),
        reasoningTokens: toSafeNumber(row.reasoning_tokens),
        totalTokens: toSafeNumber(row.total_tokens),
      }
    })
  }

  async queryFilterValues(query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    if (this.enableRollupReads) {
      return this.rollupQueryRouter.queryFilterValues(query)
    }
    return this.queryFilterValuesRaw(query)
  }

  private async queryFilterValuesRaw(
    query: TelemetryFilterValuesQuery
  ): Promise<TelemetryFilterValues> {
    const connection = db.connection(this.config.connection)
    const requestWhere = buildRequestWhereClause(query.timeRange, query.filters)

    const result = await connection.rawQuery(
      `
      WITH scoped AS (
        SELECT
          device_id::text AS device_id,
          harness,
          model,
          request_type,
          COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none') AS reasoning_effort
        FROM ${this.safeRequestsTable}
        WHERE ${requestWhere.sql}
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
      requestWhere.bindings
    )

    const deviceIds: string[] = []
    const harnesses: string[] = []
    const models: string[] = []
    const requestTypes: TelemetryRequestType[] = []
    const reasoningEfforts: string[] = []

    for (const row of (result.rows ?? []) as Array<Record<string, unknown>>) {
      const kind = String(row.kind ?? '')
      const val = String(row.val ?? '')
      if (!val) {
        continue
      }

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

  override async queryRecentRealtimeSeeds(
    sinceIso: string,
    options: RealtimeSeedQueryOptions = {}
  ): Promise<RealtimeSeedRecord[]> {
    const connection = db.connection(this.config.connection)
    const limit = Math.max(1, Math.trunc(options.limit ?? 1_000))
    const cursorClause = options.after
      ? `AND (occurred_at, device_id::text, session_id, turn_id, request_id) <
          (?::timestamptz, ?, ?, ?, ?)`
      : ''
    const bindings: (string | number)[] = [sinceIso]
    if (options.after) {
      bindings.push(
        options.after.occurredAt,
        options.after.deviceId,
        options.after.sessionId,
        options.after.turnId,
        options.after.requestId
      )
    }
    bindings.push(limit + 1)
    const result = await connection.rawQuery(
      `
      SELECT
        device_id::text AS device_id,
        owner_user_id,
        request_id,
        session_id,
        turn_id,
        occurred_at,
        project_id,
        harness,
        model,
        total_tokens,
        cost_nano_usd
      FROM ${this.safeRequestsTable}
      WHERE occurred_at >= ?
      ${cursorClause}
      ORDER BY occurred_at DESC, device_id::text DESC, session_id DESC, turn_id DESC, request_id DESC
      LIMIT ?
      `,
      bindings
    )

    const rows = (result.rows ?? []) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      deviceId: String(row.device_id ?? ''),
      ownerUserId: toSafeNumber(row.owner_user_id),
      requestId: uuidToWireId(String(row.request_id)),
      sessionId: uuidToWireId(String(row.session_id)),
      turnId: uuidToWireId(String(row.turn_id)),
      occurredAt: toIsoString(row.occurred_at),
      projectId: row.project_id ? uuidToWireId(String(row.project_id)) : null,
      harness: row.harness ? String(row.harness) : null,
      model: String(row.model ?? ''),
      totalTokens: toSafeNumber(row.total_tokens),
      costNanoUsd: toSafeNumber(row.cost_nano_usd),
    }))
  }

  async deleteByDevice(
    deviceId: string
  ): Promise<{ deletedTurns: number; deletedRequests: number }> {
    return db.connection(this.config.connection).transaction(async (trx) => {
      await trx.rawQuery('SELECT pg_advisory_xact_lock(hashtextextended(?, 1))', [deviceId])
      const purged = await this.rollupRecomputer.purgeDeviceAndMarkDirty(trx, deviceId)
      return {
        deletedTurns: purged.deletedTurns,
        deletedRequests: purged.deletedRequests,
      }
    })
  }

  async recomputeUserWindow(
    ownerUserId: number,
    hourBuckets: readonly string[]
  ): Promise<{ recomputedHours: number; recomputedDays: number }> {
    return this.rollupRecomputer.recomputeUserWindow(ownerUserId, hourBuckets)
  }

  override async flushDirtyRollups(
    options?: FlushDirtyRollupsOptions
  ): Promise<FlushDirtyRollupsResult> {
    return this.rollupRecomputer.flushDirtyRollups(options)
  }

  override async getRollupQueueStatus(): Promise<RollupQueueStatus> {
    const result = await db.connection(this.config.connection).rawQuery(
      `
      SELECT
        COUNT(*)::text AS dirty_bucket_count,
        MIN(bucket_start) AS oldest_dirty_bucket_at,
        MIN(first_dirty_at) AS oldest_enqueued_at
      FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
      `
    )
    const row = (result.rows?.[0] ?? {}) as Record<string, unknown>
    const oldest = row.oldest_dirty_bucket_at
    const enqueued = row.oldest_enqueued_at

    return {
      supported: true,
      dirtyBucketCount: toSafeNumber(row.dirty_bucket_count),
      oldestDirtyBucketAt: oldest === null || oldest === undefined ? null : toIsoString(oldest),
      oldestEnqueuedAt: enqueued === null || enqueued === undefined ? null : toIsoString(enqueued),
    }
  }

  override async backfillRollups(options?: BackfillRollupsOptions): Promise<BackfillRollupsResult> {
    return this.rollupRecomputer.backfillRollups(options)
  }

  override async repriceTelemetry(
    options: RepriceTelemetryOptions
  ): Promise<RepriceTelemetryResult> {
    return this.rollupRecomputer.repriceTelemetry(options)
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    const startedAt = performance.now()
    try {
      const connection = db.connection(this.config.connection)
      await connection.rawQuery('SELECT 1')

      let extensionNote = 'PostgreSQL connected (standard SQL)'
      if (this.config.enableTimescaleExtensions) {
        const result = await connection.rawQuery(
          "SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'"
        )
        const version = result.rows?.[0]?.extversion as string | undefined
        if (version) {
          extensionNote = `PostgreSQL + TimescaleDB ${version} connected`
        }
      }

      return {
        status: 'up',
        driver: this.driverName,
        latencyMs: Math.round(performance.now() - startedAt),
        message: extensionNote,
      }
    } catch (error) {
      return {
        status: 'down',
        driver: this.driverName,
        latencyMs: Math.round(performance.now() - startedAt),
        message: error instanceof Error ? error.message : 'PostgreSQL health check failed',
      }
    }
  }

  private mapTurnRow(turn: TelemetryTurnRecord) {
    return {
      occurred_at: turn.occurredAt,
      ingested_at: turn.ingestedAt,
      device_id: turn.deviceId,
      owner_user_id: turn.ownerUserId,
      session_id: wireIdToUuid(turn.sessionId as WireId),
      turn_id: wireIdToUuid(turn.turnId as WireId),
      parent_turn_id: turn.parentTurnId ? wireIdToUuid(turn.parentTurnId as WireId) : null,
      harness: turn.harness,
      harness_version: turn.harnessVersion,
      project_id: turn.projectId ? wireIdToUuid(turn.projectId) : null,
      status: turn.status,
      started_at: turn.startedAt,
      ended_at: turn.endedAt,
      duration_ms: turn.durationMs,
      duration_source: turn.durationSource ?? null,
      request_count: turn.requestCount,
      error_request_count: turn.errorRequestCount,
      input_tokens: turn.usage.inputTokens,
      output_tokens: turn.usage.outputTokens,
      cache_read_tokens: turn.usage.cacheReadTokens,
      cache_write_tokens: turn.usage.cacheWriteTokens,
      cache_write_by_ttl: JSON.stringify(turn.usage.cacheWriteByTtl),
      reasoning_tokens: turn.usage.reasoningTokens,
      total_tokens: turn.usage.totalTokens,
      cost_nano_usd: turn.costNanoUsd,
      cache_savings_nano_usd: turn.cacheSavingsNanoUsd,
      tags: turn.tags ? JSON.stringify(turn.tags) : null,
    }
  }

  private mapRequestRow(request: TelemetryRequestRecord) {
    return {
      occurred_at: request.occurredAt,
      ingested_at: request.ingestedAt,
      device_id: request.deviceId,
      owner_user_id: request.ownerUserId,
      session_id: wireIdToUuid(request.sessionId as WireId),
      turn_id: wireIdToUuid(request.turnId as WireId),
      request_id: wireIdToUuid(request.requestId as WireId),
      sequence: request.sequence,
      harness: request.harness,
      harness_version: request.harnessVersion,
      project_id: request.projectId ? wireIdToUuid(request.projectId) : null,
      provider: request.provider,
      model: request.model,
      request_type: request.type,
      subagent_role: request.subagentRole,
      reasoning_effort: request.reasoningEffort,
      status: request.status,
      error_code: request.errorCode,
      http_status: request.httpStatus,
      stop_reason: request.stopReason,
      streaming: request.streaming,
      started_at: request.startedAt,
      ttft_ms: request.ttftMs,
      duration_ms: request.durationMs,
      input_tokens: request.usage.inputTokens,
      output_tokens: request.usage.outputTokens,
      cache_read_tokens: request.usage.cacheReadTokens,
      cache_write_tokens: request.usage.cacheWriteTokens,
      cache_write_by_ttl: JSON.stringify(request.usage.cacheWriteByTtl),
      reasoning_tokens: request.usage.reasoningTokens,
      total_tokens: request.usage.totalTokens,
      cost_nano_usd: request.costNanoUsd,
      cache_savings_nano_usd: request.cacheSavingsNanoUsd,
      tags: request.tags ? JSON.stringify(request.tags) : null,
    }
  }
}

function buildTurnIdentityKey(deviceId: string, sessionId: string, turnId: string): string {
  return `${deviceId.toLowerCase()}\u0000${sessionId}\u0000${turnId}`
}

const MIN_TZ_OFFSET_SECONDS = -43_200
const MAX_TZ_OFFSET_SECONDS = 50_400

function normalizeTzOffsetSeconds(tzOffsetMinutes: number | undefined): number {
  if (typeof tzOffsetMinutes !== 'number' || !Number.isFinite(tzOffsetMinutes)) {
    return 0
  }
  const seconds = Math.trunc(tzOffsetMinutes * 60)
  return Math.max(MIN_TZ_OFFSET_SECONDS, Math.min(MAX_TZ_OFFSET_SECONDS, seconds))
}
