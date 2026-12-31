import { LOW_CONFIDENCE_TURN_CAP_MS } from '@toktaken/shared'
import db from '@adonisjs/lucid/services/db'
import type { QueryClientContract, TransactionClientContract } from '@adonisjs/lucid/types/database'
import type {
  BackfillRollupsOptions,
  BackfillRollupsResult,
  FlushDirtyRollupsOptions,
  FlushDirtyRollupsResult,
  RepriceTelemetryOptions,
  RepriceTelemetryResult,
} from '#telemetry/contracts/telemetry_store_contract'
import {
  assertSafeTableName,
  turnDurationSql,
  parseCacheWriteByTtl,
  toIsoString,
  toSafeNumber,
} from '#telemetry/drivers/postgres/postgres_query_builder'

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000
export const CAPPED_TURN_DURATION_MS = LOW_CONFIDENCE_TURN_CAP_MS
export const HOT_WINDOW_MS = 2 * HOUR_MS
export const COLD_QUIET_DEBOUNCE_MS = 5_000

const DEFAULT_FLUSH_BATCH_SIZE = 100
const DIRTY_UPSERT_CHUNK_SIZE = 500
const BACKFILL_USER_HOUR_CHUNK_SIZE = 720
const REPRICE_SCAN_CHUNK_SIZE = 500
/** Advisory xact lock namespace ("TOKTAK") serializing per-user rollup recomputation */
const ROLLUP_ADVISORY_LOCK_NAMESPACE = 704_746

export const POSTGRES_ROLLUP_TABLES = {
  dirtyBuckets: 'telemetry_dirty_buckets',
  userWatermarks: 'telemetry_user_watermarks',
  turnRollup1h: 'telemetry_turn_rollup_1h',
  turnRollup1d: 'telemetry_turn_rollup_1d',
  requestRollup1h: 'telemetry_request_rollup_1h',
  requestRollup1d: 'telemetry_request_rollup_1d',
  turnModelRollup1h: 'telemetry_turn_model_rollup_1h',
  turnModelRollup1d: 'telemetry_turn_model_rollup_1d',
} as const

export interface DirtyHourBucketRef {
  ownerUserId: number
  hourBucketIso: string
}

export interface ContiguousTimeSpan {
  fromIso: string
  toIso: string
}

interface ClaimedDirtyBucket {
  hourBucketIso: string
  revision: string
}

interface RepriceRequestRow {
  device_id: string
  session_id: string
  turn_id: string
  request_id: string
  owner_user_id: number | string
  occurred_at: unknown
  model: string
  input_tokens: number | string
  output_tokens: number | string
  cache_read_tokens: number | string
  cache_write_tokens: number | string
  cache_write_by_ttl: unknown
  cost_nano_usd: number | string
  cache_savings_nano_usd: number | string
}

export function floorToUtcHourIso(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime()
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp for UTC hour bucketing: "${String(isoOrDate)}"`)
  }
  return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString()
}

export function ceilToUtcHourIso(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime()
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp for UTC hour ceiling: "${String(isoOrDate)}"`)
  }
  return new Date(Math.ceil(ms / HOUR_MS) * HOUR_MS).toISOString()
}

export function floorToUtcDayIso(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime()
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp for UTC day bucketing: "${String(isoOrDate)}"`)
  }
  return new Date(Math.floor(ms / DAY_MS) * DAY_MS).toISOString()
}

/**
 * Deduplicates and deterministically sorts `(ownerUserId, hourBucketIso)` before
 * executing multi-row `INSERT ... ON CONFLICT DO UPDATE` so concurrent writers
 * acquire row locks in identical order and never deadlock.
 */
export async function markDirtyHourBuckets(
  trx: TransactionClientContract,
  buckets: ReadonlyArray<DirtyHourBucketRef>,
  nowIso: string
): Promise<number> {
  if (buckets.length === 0) {
    return 0
  }

  const deduped = new Map<
    string,
    { ownerUserId: number; bucketMs: number; hourBucketIso: string }
  >()
  const userIdsSet = new Set<number>()

  for (const item of buckets) {
    const ownerUserId = Math.trunc(item.ownerUserId)
    if (!Number.isInteger(ownerUserId) || ownerUserId <= 0) {
      continue
    }
    const normalizedHourIso = floorToUtcHourIso(item.hourBucketIso)
    const bucketMs = Date.parse(normalizedHourIso)
    const key = `${ownerUserId}:${bucketMs}`
    if (!deduped.has(key)) {
      deduped.set(key, { ownerUserId, bucketMs, hourBucketIso: normalizedHourIso })
    }
    userIdsSet.add(ownerUserId)
  }

  if (deduped.size === 0) {
    return 0
  }

  const sortedEntries = Array.from(deduped.values()).sort((a, b) =>
    a.ownerUserId !== b.ownerUserId ? a.ownerUserId - b.ownerUserId : a.bucketMs - b.bucketMs
  )

  for (let offset = 0; offset < sortedEntries.length; offset += DIRTY_UPSERT_CHUNK_SIZE) {
    const chunk = sortedEntries.slice(offset, offset + DIRTY_UPSERT_CHUNK_SIZE)
    const placeholders: string[] = []
    const bindings: Array<number | string> = []

    for (const entry of chunk) {
      placeholders.push('(?, ?::timestamptz, ?::timestamptz, ?::timestamptz, 1)')
      bindings.push(entry.ownerUserId, entry.hourBucketIso, nowIso, nowIso)
    }

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}" (
        owner_user_id,
        bucket_start,
        first_dirty_at,
        last_dirty_at,
        revision
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (owner_user_id, bucket_start)
      DO UPDATE SET
        last_dirty_at = EXCLUDED.last_dirty_at,
        revision = "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}".revision + 1
      `,
      bindings
    )
  }

  const sortedUserIds = Array.from(userIdsSet).sort((a, b) => a - b)
  await bumpUserWatermarks(trx, sortedUserIds, nowIso)

  return sortedEntries.length
}

export async function bumpUserWatermarks(
  trx: TransactionClientContract,
  sortedUserIds: readonly number[],
  nowIso: string
): Promise<void> {
  if (sortedUserIds.length === 0) {
    return
  }

  for (let offset = 0; offset < sortedUserIds.length; offset += DIRTY_UPSERT_CHUNK_SIZE) {
    const chunk = sortedUserIds.slice(offset, offset + DIRTY_UPSERT_CHUNK_SIZE)
    const placeholders: string[] = []
    const bindings: Array<number | string> = []

    for (const userId of chunk) {
      placeholders.push('(?, 1, ?::timestamptz)')
      bindings.push(userId, nowIso)
    }

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.userWatermarks}" (
        owner_user_id,
        rollup_revision,
        updated_at
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (owner_user_id)
      DO UPDATE SET
        rollup_revision = "${POSTGRES_ROLLUP_TABLES.userWatermarks}".rollup_revision + 1,
        updated_at = EXCLUDED.updated_at
      `,
      bindings
    )
  }
}

export function mergeContiguousSpans(
  rawBucketIsos: readonly string[],
  stepMs: number
): ContiguousTimeSpan[] {
  if (rawBucketIsos.length === 0) {
    return []
  }

  const uniqueStarts = Array.from(
    new Set(
      rawBucketIsos.map((iso) => {
        const ms = Date.parse(iso)
        if (!Number.isFinite(ms)) {
          throw new Error(`Invalid bucket ISO timestamp: "${iso}"`)
        }
        return Math.floor(ms / stepMs) * stepMs
      })
    )
  ).sort((a, b) => a - b)

  const spans: ContiguousTimeSpan[] = []
  let segStart = uniqueStarts[0]!
  let segEnd = segStart + stepMs

  for (let idx = 1; idx < uniqueStarts.length; idx++) {
    const current = uniqueStarts[idx]!
    if (current === segEnd) {
      segEnd = current + stepMs
    } else {
      spans.push({
        fromIso: new Date(segStart).toISOString(),
        toIso: new Date(segEnd).toISOString(),
      })
      segStart = current
      segEnd = current + stepMs
    }
  }

  spans.push({
    fromIso: new Date(segStart).toISOString(),
    toIso: new Date(segEnd).toISOString(),
  })

  return spans
}

/**
 * PostgreSQL-internal user-scoped 1h/1d rollup recomputation, dirty-bucket scheduler,
 * historical backfill, device purge coordination, and Nano-USD repricing engine.
 *
 * Strictly isolated inside `app/telemetry/drivers/postgres/`.
 */
export class PostgresRollupRecomputer {
  private readonly safeTurnsTable: string
  private readonly safeRequestsTable: string

  constructor(
    private readonly connectionName: string,
    turnsTable: string,
    requestsTable: string
  ) {
    this.safeTurnsTable = assertSafeTableName(turnsTable)
    this.safeRequestsTable = assertSafeTableName(requestsTable)
  }

  /**
   * Purges all raw turns, raw requests, and device-keyed 1h/1d rollup rows for `deviceId`
   * within the caller's transaction, and marks all affected `(owner_user_id, hour_bucket)`
   * pairs dirty so `telemetry_turn_model_rollup_{1h,1d}` and remaining user day rollups
   * are cleanly recomputed.
   */
  async purgeDeviceAndMarkDirty(
    trx: TransactionClientContract,
    deviceId: string,
    nowIso: string = new Date().toISOString()
  ): Promise<{ deletedTurns: number; deletedRequests: number; dirtyBucketsMarked: number }> {
    const affectedResult = await trx.rawQuery(
      `
      SELECT DISTINCT
        owner_user_id,
        bucket_start
      FROM (
        SELECT
          owner_user_id,
          (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start
        FROM ${this.safeTurnsTable}
        WHERE device_id = ?::uuid
        UNION ALL
        SELECT
          owner_user_id,
          (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start
        FROM ${this.safeRequestsTable}
        WHERE device_id = ?::uuid
        UNION ALL
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1h}"
        WHERE device_id = ?::uuid
        UNION ALL
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1h}"
        WHERE device_id = ?::uuid
      ) AS affected
      `,
      [deviceId, deviceId, deviceId, deviceId]
    )

    const affectedBuckets: DirtyHourBucketRef[] = (
      (affectedResult.rows ?? []) as Array<Record<string, unknown>>
    ).map((row) => ({
      ownerUserId: toSafeNumber(row.owner_user_id),
      hourBucketIso: floorToUtcHourIso(toIsoString(row.bucket_start)),
    }))

    const deletedRequests = await trx
      .knexClient(this.stripQuotes(this.safeRequestsTable))
      .where('device_id', deviceId)
      .del()

    const deletedTurns = await trx
      .knexClient(this.stripQuotes(this.safeTurnsTable))
      .where('device_id', deviceId)
      .del()

    await trx.knexClient(POSTGRES_ROLLUP_TABLES.turnRollup1h).where('device_id', deviceId).del()
    await trx.knexClient(POSTGRES_ROLLUP_TABLES.turnRollup1d).where('device_id', deviceId).del()
    await trx.knexClient(POSTGRES_ROLLUP_TABLES.requestRollup1h).where('device_id', deviceId).del()
    await trx.knexClient(POSTGRES_ROLLUP_TABLES.requestRollup1d).where('device_id', deviceId).del()

    const dirtyBucketsMarked = await markDirtyHourBuckets(trx, affectedBuckets, nowIso)

    return {
      deletedTurns: Number(deletedTurns) || 0,
      deletedRequests: Number(deletedRequests) || 0,
      dirtyBucketsMarked,
    }
  }

  /**
   * Recomputes 1h and 1d rollups for an explicit list of UTC hour buckets belonging
   * to `ownerUserId`, coalescing contiguous hours into single range scans.
   */
  async recomputeUserWindow(
    ownerUserId: number,
    hourBuckets: readonly string[]
  ): Promise<{ recomputedHours: number; recomputedDays: number }> {
    const normalizedHours = Array.from(
      new Set(hourBuckets.map((iso) => floorToUtcHourIso(iso)))
    ).sort()
    if (normalizedHours.length === 0) {
      return { recomputedHours: 0, recomputedDays: 0 }
    }

    return db.connection(this.connectionName).transaction(async (trx) => {
      await trx.rawQuery('SELECT pg_advisory_xact_lock(?, ?)', [
        ROLLUP_ADVISORY_LOCK_NAMESPACE,
        ownerUserId,
      ])

      const stats = await this.recomputeUserHoursInTrx(trx, ownerUserId, normalizedHours)
      await bumpUserWatermarks(trx, [ownerUserId], new Date().toISOString())
      return stats
    })
  }

  /**
   * Drains eligible dirty hour buckets using two-tier scheduling:
   * - Hot buckets (`bucket_start >= now - 2h`): processed immediately without quiet delay.
   * - Cold historical buckets (`bucket_start < now - 2h`): require 5s quiet period
   *   (`last_dirty_at <= now - 5s`) unless `bypassQuietPeriod: true`, coalescing
   *   high-throughput historical sync streams into minimal range scans.
   */
  async flushDirtyRollups(options?: FlushDirtyRollupsOptions): Promise<FlushDirtyRollupsResult> {
    const now = options?.now ?? new Date()
    const nowMs = now.getTime()
    const nowIso = now.toISOString()
    const hotThresholdIso = new Date(nowMs - HOT_WINDOW_MS).toISOString()
    const quietCutoffIso = new Date(nowMs - COLD_QUIET_DEBOUNCE_MS).toISOString()
    const bypassQuietPeriod = Boolean(options?.bypassQuietPeriod)
    const maxBuckets = Math.max(1, Math.trunc(options?.maxBuckets ?? DEFAULT_FLUSH_BATCH_SIZE))
    const filterUserId =
      typeof options?.ownerUserId === 'number' && Number.isInteger(options.ownerUserId)
        ? options.ownerUserId
        : null

    const connection = db.connection(this.connectionName)
    const candidateWhere = this.buildDirtyEligibilityClause(
      bypassQuietPeriod,
      hotThresholdIso,
      quietCutoffIso,
      filterUserId
    )

    const candidateResult = await connection.rawQuery(
      `
      SELECT
        owner_user_id,
        bucket_start
      FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
      WHERE ${candidateWhere.sql}
      ORDER BY
        CASE WHEN bucket_start >= ?::timestamptz THEN 0 ELSE 1 END ASC,
        owner_user_id ASC,
        bucket_start ASC
      LIMIT ?
      `,
      [...candidateWhere.bindings, hotThresholdIso, maxBuckets]
    )

    const candidateRows = (candidateResult.rows ?? []) as Array<Record<string, unknown>>
    if (candidateRows.length === 0) {
      return { processedBuckets: 0, processedUsers: 0 }
    }

    const candidatesByUser = new Map<number, string[]>()
    for (const row of candidateRows) {
      const userId = toSafeNumber(row.owner_user_id)
      if (userId <= 0) {
        continue
      }
      const hourIso = floorToUtcHourIso(toIsoString(row.bucket_start))
      const list = candidatesByUser.get(userId) ?? []
      list.push(hourIso)
      candidatesByUser.set(userId, list)
    }

    let processedBuckets = 0
    let processedUsers = 0

    for (const [ownerUserId, candidateHours] of candidatesByUser.entries()) {
      const userBucketsProcessed = await db
        .connection(this.connectionName)
        .transaction(async (trx) => {
          const lockRes = await trx.rawQuery('SELECT pg_try_advisory_xact_lock(?, ?) AS locked', [
            ROLLUP_ADVISORY_LOCK_NAMESPACE,
            ownerUserId,
          ])
          const isLocked = Boolean(lockRes.rows?.[0]?.locked)
          if (!isLocked) {
            return 0
          }

          const hourPlaceholders = candidateHours.map(() => '?::timestamptz').join(', ')
          const recheckWhere = this.buildDirtyEligibilityClause(
            bypassQuietPeriod,
            hotThresholdIso,
            quietCutoffIso,
            ownerUserId
          )

          const snapResult = await trx.rawQuery(
            `
            SELECT
              bucket_start,
              revision::text AS revision
            FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
            WHERE ${recheckWhere.sql}
              AND bucket_start IN (${hourPlaceholders})
            ORDER BY bucket_start ASC
            `,
            [...recheckWhere.bindings, ...candidateHours]
          )

          const claimed: ClaimedDirtyBucket[] = (
            (snapResult.rows ?? []) as Array<Record<string, unknown>>
          ).map((row) => ({
            hourBucketIso: floorToUtcHourIso(toIsoString(row.bucket_start)),
            revision: String(row.revision ?? '1'),
          }))

          if (claimed.length === 0) {
            return 0
          }

          await this.recomputeUserHoursInTrx(
            trx,
            ownerUserId,
            claimed.map((item) => item.hourBucketIso)
          )

          await this.deleteCleanDirtyBucketsInTrx(trx, ownerUserId, claimed)
          await bumpUserWatermarks(trx, [ownerUserId], nowIso)

          return claimed.length
        })

      if (userBucketsProcessed > 0) {
        processedUsers += 1
        processedBuckets += userBucketsProcessed
      }
    }

    return {
      processedBuckets,
      processedUsers,
    }
  }

  /**
   * Rebuilds 1h and 1d rollups across all discovered active/rollup/dirty hours matching
   * optional `(ownerUserId, from, to)` filters and clears matching dirty-bucket entries.
   */
  async backfillRollups(options?: BackfillRollupsOptions): Promise<BackfillRollupsResult> {
    const ownerUserId =
      typeof options?.ownerUserId === 'number' && Number.isInteger(options.ownerUserId)
        ? options.ownerUserId
        : null
    const fromHourIso = options?.from ? floorToUtcHourIso(options.from) : null
    const toHourIso = options?.to ? ceilToUtcHourIso(options.to) : null

    if (fromHourIso && toHourIso && Date.parse(fromHourIso) >= Date.parse(toHourIso)) {
      return { processedUsers: 0, processedHours: 0 }
    }

    const connection = db.connection(this.connectionName)
    const factFilter = buildOptionalUserTimeFilter(
      'occurred_at',
      ownerUserId,
      fromHourIso,
      toHourIso
    )
    const rollup1hFilter = buildOptionalUserTimeFilter(
      'bucket_start',
      ownerUserId,
      fromHourIso,
      toHourIso
    )
    const fromDayIso = fromHourIso ? floorToUtcDayIso(fromHourIso) : null
    const toDayIso = toHourIso
      ? new Date(Math.ceil(Date.parse(toHourIso) / DAY_MS) * DAY_MS).toISOString()
      : null
    const rollup1dFilter = buildOptionalUserTimeFilter(
      'bucket_start',
      ownerUserId,
      fromDayIso,
      toDayIso
    )

    const discoveryResult = await connection.rawQuery(
      `
      SELECT DISTINCT
        owner_user_id,
        bucket_start
      FROM (
        SELECT
          owner_user_id,
          (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start
        FROM ${this.safeTurnsTable}
        ${factFilter.whereSql}
        UNION
        SELECT
          owner_user_id,
          (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start
        FROM ${this.safeRequestsTable}
        ${factFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1h}"
        ${rollup1hFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1h}"
        ${rollup1hFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.turnModelRollup1h}"
        ${rollup1hFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
        ${rollup1hFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1d}"
        ${rollup1dFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1d}"
        ${rollup1dFilter.whereSql}
        UNION
        SELECT owner_user_id, bucket_start
        FROM "${POSTGRES_ROLLUP_TABLES.turnModelRollup1d}"
        ${rollup1dFilter.whereSql}
      ) AS discovered
      ORDER BY owner_user_id ASC, bucket_start ASC
      `,
      [
        ...factFilter.bindings,
        ...factFilter.bindings,
        ...rollup1hFilter.bindings,
        ...rollup1hFilter.bindings,
        ...rollup1hFilter.bindings,
        ...rollup1hFilter.bindings,
        ...rollup1dFilter.bindings,
        ...rollup1dFilter.bindings,
        ...rollup1dFilter.bindings,
      ]
    )

    const hoursByUser = new Map<number, string[]>()
    for (const row of (discoveryResult.rows ?? []) as Array<Record<string, unknown>>) {
      const uid = toSafeNumber(row.owner_user_id)
      if (uid <= 0) {
        continue
      }
      const hourIso = floorToUtcHourIso(toIsoString(row.bucket_start))
      const list = hoursByUser.get(uid) ?? []
      list.push(hourIso)
      hoursByUser.set(uid, list)
    }

    let processedUsers = 0
    let processedHours = 0

    for (const [uid, rawHours] of hoursByUser.entries()) {
      const uniqueHours = Array.from(new Set(rawHours)).sort()
      if (uniqueHours.length === 0) {
        continue
      }

      for (let offset = 0; offset < uniqueHours.length; offset += BACKFILL_USER_HOUR_CHUNK_SIZE) {
        const hourChunk = uniqueHours.slice(offset, offset + BACKFILL_USER_HOUR_CHUNK_SIZE)
        await db.connection(this.connectionName).transaction(async (trx) => {
          await trx.rawQuery('SELECT pg_advisory_xact_lock(?, ?)', [
            ROLLUP_ADVISORY_LOCK_NAMESPACE,
            uid,
          ])

          const hourPlaceholders = hourChunk.map(() => '?::timestamptz').join(', ')
          const dirtySnap = await trx.rawQuery(
            `
            SELECT
              bucket_start,
              revision::text AS revision
            FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}"
            WHERE owner_user_id = ?
              AND bucket_start IN (${hourPlaceholders})
            `,
            [uid, ...hourChunk]
          )

          const claimed: ClaimedDirtyBucket[] = (
            (dirtySnap.rows ?? []) as Array<Record<string, unknown>>
          ).map((row) => ({
            hourBucketIso: floorToUtcHourIso(toIsoString(row.bucket_start)),
            revision: String(row.revision ?? '1'),
          }))

          await this.recomputeUserHoursInTrx(trx, uid, hourChunk)
          if (claimed.length > 0) {
            await this.deleteCleanDirtyBucketsInTrx(trx, uid, claimed)
          }
          await bumpUserWatermarks(trx, [uid], new Date().toISOString())
        })
      }

      processedUsers += 1
      processedHours += uniqueHours.length
    }

    return {
      processedUsers,
      processedHours,
    }
  }

  /**
   * Re-evaluates materialized `cost_nano_usd` and `cache_savings_nano_usd` on matching
   * `telemetry_requests`, updates parent `telemetry_turns` sums across all requests of each
   * affected turn, marks affected `(owner_user_id, hour_bucket)` pairs dirty, and optionally
   * flushes dirty rollups immediately.
   */
  async repriceTelemetry(options: RepriceTelemetryOptions): Promise<RepriceTelemetryResult> {
    const connection = db.connection(this.connectionName)
    const shouldFlush = options.flush !== false
    const normalizedPrefix = options.modelPrefix?.trim().toLowerCase() || null
    const fromIso = options.from ? new Date(Date.parse(options.from)).toISOString() : null
    const toIso = options.to ? new Date(Date.parse(options.to)).toISOString() : null

    let cursor: { deviceId: string; requestId: string } | null = null

    let scannedRequests = 0
    let updatedRequests = 0
    const updatedTurnKeys = new Set<string>()
    const dirtyBucketKeys = new Set<string>()
    const affectedUserIds = new Set<number>()

    while (true) {
      const clauses: string[] = []
      const bindings: Array<string | number> = []

      if (cursor) {
        clauses.push('(device_id, request_id) > (?::uuid, ?::uuid)')
        bindings.push(cursor.deviceId, cursor.requestId)
      }

      if (fromIso) {
        clauses.push('occurred_at >= ?::timestamptz')
        bindings.push(fromIso)
      }

      if (toIso) {
        clauses.push('occurred_at < ?::timestamptz')
        bindings.push(toIso)
      }

      if (normalizedPrefix) {
        const escaped = escapeSqlLikePrefix(normalizedPrefix)
        if (normalizedPrefix.includes('/')) {
          clauses.push("LOWER(BTRIM(model)) LIKE ? ESCAPE '\\'")
          bindings.push(`${escaped}%`)
        } else {
          clauses.push(
            "(LOWER(BTRIM(model)) LIKE ? ESCAPE '\\' OR LOWER(BTRIM(model)) LIKE ? ESCAPE '\\')"
          )
          bindings.push(`${escaped}%`, `%/${escaped}%`)
        }
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const batchRes = await connection.rawQuery(
        `
        SELECT
          device_id,
          session_id,
          turn_id,
          request_id,
          owner_user_id,
          occurred_at,
          model,
          input_tokens,
          output_tokens,
          cache_read_tokens,
          cache_write_tokens,
          cache_write_by_ttl,
          cost_nano_usd,
          cache_savings_nano_usd
        FROM ${this.safeRequestsTable}
        ${whereSql}
        ORDER BY device_id ASC, request_id ASC
        LIMIT ?
        `,
        [...bindings, REPRICE_SCAN_CHUNK_SIZE]
      )

      const rows = (batchRes.rows ?? []) as RepriceRequestRow[]
      if (rows.length === 0) {
        break
      }

      scannedRequests += rows.length

      const updates: Array<{
        deviceId: string
        requestId: string
        costNanoUsd: number
        cacheSavingsNanoUsd: number
      }> = []
      const chunkAffectedTurnKeys = new Map<
        string,
        { deviceId: string; sessionId: string; turnId: string }
      >()
      const chunkDirtyRefs: DirtyHourBucketRef[] = []

      for (const row of rows) {
        const rawTtl =
          typeof row.cache_write_by_ttl === 'string'
            ? safeParseJson(row.cache_write_by_ttl)
            : row.cache_write_by_ttl

        const estimate = options.estimateCostNano(String(row.model ?? ''), {
          inputTokens: toSafeNumber(row.input_tokens),
          outputTokens: toSafeNumber(row.output_tokens),
          cacheReadTokens: toSafeNumber(row.cache_read_tokens),
          cacheWriteTokens: toSafeNumber(row.cache_write_tokens),
          cacheWriteByTtl: parseCacheWriteByTtl(rawTtl),
        })

        const nextCost = Math.max(0, Math.round(estimate.costNanoUsd))
        const nextSavings = Math.max(0, Math.round(estimate.cacheSavingsNanoUsd))
        const prevCost = toSafeNumber(row.cost_nano_usd)
        const prevSavings = toSafeNumber(row.cache_savings_nano_usd)

        if (nextCost !== prevCost || nextSavings !== prevSavings) {
          const deviceId = String(row.device_id)
          const sessionId = String(row.session_id)
          const turnId = String(row.turn_id)
          const requestId = String(row.request_id)

          updates.push({
            deviceId,
            requestId,
            costNanoUsd: nextCost,
            cacheSavingsNanoUsd: nextSavings,
          })

          chunkAffectedTurnKeys.set(`${deviceId}\u0000${sessionId}\u0000${turnId}`, {
            deviceId,
            sessionId,
            turnId,
          })

          chunkDirtyRefs.push({
            ownerUserId: toSafeNumber(row.owner_user_id),
            hourBucketIso: floorToUtcHourIso(toIsoString(row.occurred_at)),
          })
        }
      }

      if (updates.length > 0) {
        const valuePlaceholders: string[] = []
        const updateBindings: Array<string | number> = []

        for (const upd of updates) {
          valuePlaceholders.push('(?::uuid, ?::uuid, ?::bigint, ?::bigint)')
          updateBindings.push(upd.deviceId, upd.requestId, upd.costNanoUsd, upd.cacheSavingsNanoUsd)
        }

        const chunkTurnTuples = Array.from(chunkAffectedTurnKeys.values())
        const tuplePlaceholders = chunkTurnTuples
          .map(() => '(?::uuid, ?::uuid, ?::uuid)')
          .join(', ')
        const tupleBindings: string[] = []
        for (const item of chunkTurnTuples) {
          tupleBindings.push(item.deviceId, item.sessionId, item.turnId)
        }

        const chunkUpdatedTurnKeys: string[] = []
        const txDirtyRefs = [...chunkDirtyRefs]

        // Atomically update requests, recompute parent turns, and mark dirty buckets
        // per batch so a crash mid-reprice never leaves request/turn/rollup drift.
        await connection.transaction(async (trx) => {
          await trx.rawQuery(
            `
            UPDATE ${this.safeRequestsTable} AS r
            SET
              cost_nano_usd = v.cost_nano_usd,
              cache_savings_nano_usd = v.cache_savings_nano_usd
            FROM (
              VALUES ${valuePlaceholders.join(', ')}
            ) AS v(device_id, request_id, cost_nano_usd, cache_savings_nano_usd)
            WHERE r.device_id = v.device_id
              AND r.request_id = v.request_id
            `,
            updateBindings
          )

          const updatedTurnRows = await trx.rawQuery(
            `
            WITH target_turns(device_id, session_id, turn_id) AS (
              VALUES ${tuplePlaceholders}
            ),
            turn_sums AS (
              SELECT
                r.device_id,
                r.session_id,
                r.turn_id,
                COALESCE(SUM(r.cost_nano_usd), 0)::bigint AS cost_nano_usd,
                COALESCE(SUM(r.cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd
              FROM ${this.safeRequestsTable} r
              INNER JOIN target_turns tt
                ON r.device_id = tt.device_id
               AND r.session_id = tt.session_id
               AND r.turn_id = tt.turn_id
              GROUP BY r.device_id, r.session_id, r.turn_id
            )
            UPDATE ${this.safeTurnsTable} AS t
            SET
              cost_nano_usd = ts.cost_nano_usd,
              cache_savings_nano_usd = ts.cache_savings_nano_usd
            FROM turn_sums ts
            WHERE t.device_id = ts.device_id
              AND t.session_id = ts.session_id
              AND t.turn_id = ts.turn_id
            RETURNING t.device_id::text AS device_id, t.session_id, t.turn_id, t.owner_user_id, t.occurred_at
            `,
            tupleBindings
          )

          const returnedTurns = (updatedTurnRows.rows ?? []) as Array<Record<string, unknown>>
          for (const tRow of returnedTurns) {
            chunkUpdatedTurnKeys.push(
              `${String(tRow.device_id)}\u0000${String(tRow.session_id)}\u0000${String(tRow.turn_id)}`
            )
            txDirtyRefs.push({
              ownerUserId: toSafeNumber(tRow.owner_user_id),
              hourBucketIso: floorToUtcHourIso(toIsoString(tRow.occurred_at)),
            })
          }

          await markDirtyHourBuckets(trx, txDirtyRefs, new Date().toISOString())
        })

        updatedRequests += updates.length
        for (const turnKey of chunkUpdatedTurnKeys) {
          updatedTurnKeys.add(turnKey)
        }
        for (const ref of txDirtyRefs) {
          if (ref.ownerUserId > 0) {
            dirtyBucketKeys.add(`${ref.ownerUserId}:${ref.hourBucketIso}`)
            affectedUserIds.add(ref.ownerUserId)
          }
        }
      }

      const lastRow = rows[rows.length - 1]!
      cursor = {
        deviceId: String(lastRow.device_id),
        requestId: String(lastRow.request_id),
      }

      if (rows.length < REPRICE_SCAN_CHUNK_SIZE) {
        break
      }
    }

    const updatedTurns = updatedTurnKeys.size
    const dirtyBucketsMarked = dirtyBucketKeys.size

    let flushedBuckets = 0
    if (shouldFlush && affectedUserIds.size > 0) {
      for (const uid of affectedUserIds) {
        while (true) {
          const flushRes = await this.flushDirtyRollups({
            ownerUserId: uid,
            bypassQuietPeriod: true,
            maxBuckets: DIRTY_UPSERT_CHUNK_SIZE,
          })
          flushedBuckets += flushRes.processedBuckets
          if (flushRes.processedBuckets === 0) {
            break
          }
        }
      }
    }

    return {
      scannedRequests,
      updatedRequests,
      updatedTurns,
      dirtyBucketsMarked,
      flushedBuckets,
    }
  }

  private async recomputeUserHoursInTrx(
    trx: QueryClientContract,
    ownerUserId: number,
    hourBuckets: readonly string[]
  ): Promise<{ recomputedHours: number; recomputedDays: number }> {
    const hourSpans = mergeContiguousSpans(hourBuckets, HOUR_MS)
    const touchedDayIsos = Array.from(
      new Set(hourBuckets.map((iso) => floorToUtcDayIso(iso)))
    ).sort()
    const daySpans = mergeContiguousSpans(touchedDayIsos, DAY_MS)

    for (const span of hourSpans) {
      await this.rebuild1hSpanInTrx(trx, ownerUserId, span)
    }

    for (const daySpan of daySpans) {
      await this.rebuild1dSpanFrom1hInTrx(trx, ownerUserId, daySpan)
    }

    return {
      recomputedHours: hourBuckets.length,
      recomputedDays: touchedDayIsos.length,
    }
  }

  private async rebuild1hSpanInTrx(
    trx: QueryClientContract,
    ownerUserId: number,
    span: ContiguousTimeSpan
  ): Promise<void> {
    const deleteBindings = [ownerUserId, span.fromIso, span.toIso]

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      deleteBindings
    )

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      deleteBindings
    )

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.turnModelRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      deleteBindings
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.turnRollup1h}" (
        bucket_start,
        owner_user_id,
        device_id,
        has_project,
        project_id_norm,
        harness,
        status,
        turn_count,
        request_count,
        error_request_count,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        total_tokens,
        cost_nano_usd,
        cache_savings_nano_usd,
        valid_turn_duration_count,
        raw_turn_duration_sum_ms,
        capped_30m_turn_duration_sum_ms
      )
      SELECT
        (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
        owner_user_id,
        device_id,
        (project_id IS NOT NULL) AS has_project,
        COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid) AS project_id_norm,
        harness,
        status,
        COUNT(*)::bigint AS turn_count,
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_request_count), 0)::bigint AS error_request_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_turn_duration_count,
        COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS raw_turn_duration_sum_ms,
        COALESCE(SUM(${turnDurationSql(true)}) FILTER (WHERE duration_ms > 0), 0)::bigint AS capped_30m_turn_duration_sum_ms
      FROM ${this.safeTurnsTable}
      WHERE owner_user_id = ?
        AND occurred_at >= ?::timestamptz
        AND occurred_at < ?::timestamptz
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      `,
      [CAPPED_TURN_DURATION_MS, ownerUserId, span.fromIso, span.toIso]
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.requestRollup1h}" (
        bucket_start,
        owner_user_id,
        device_id,
        harness,
        provider_norm,
        model,
        request_type,
        reasoning_effort_norm,
        status,
        request_count,
        error_count,
        turn_count,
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
      )
      SELECT
        (date_trunc('hour', occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
        owner_user_id,
        device_id,
        harness,
        COALESCE(NULLIF(BTRIM(provider), ''), 'unknown') AS provider_norm,
        model,
        request_type,
        COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none') AS reasoning_effort_norm,
        status,
        COUNT(*)::bigint AS request_count,
        COUNT(*) FILTER (WHERE status <> 'ok')::bigint AS error_count,
        COUNT(DISTINCT concat_ws(':', device_id::text, session_id, turn_id))::bigint AS turn_count,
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
      WHERE owner_user_id = ?
        AND occurred_at >= ?::timestamptz
        AND occurred_at < ?::timestamptz
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
      `,
      [ownerUserId, span.fromIso, span.toIso]
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.turnModelRollup1h}" (
        bucket_start,
        owner_user_id,
        dim_kind,
        harness,
        dim_key,
        secondary_key,
        turn_count,
        valid_turn_duration_count,
        raw_turn_duration_sum_ms,
        capped_30m_turn_duration_sum_ms
      )
      WITH scoped_turns AS (
        SELECT
          (date_trunc('hour', t.occurred_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
          t.owner_user_id,
          t.device_id,
          t.session_id,
          t.turn_id,
          t.harness,
          t.duration_ms,
          t.duration_source
        FROM ${this.safeTurnsTable} t
        WHERE t.owner_user_id = ?
          AND t.occurred_at >= ?::timestamptz
          AND t.occurred_at < ?::timestamptz
      ),
      turn_req_tuples AS (
        SELECT DISTINCT
          st.bucket_start,
          st.owner_user_id,
          st.device_id,
          st.session_id,
          st.turn_id,
          st.harness,
          st.duration_ms,
          st.duration_source,
          r.model,
          COALESCE(NULLIF(BTRIM(r.reasoning_effort), ''), 'none') AS reasoning_effort_norm,
          r.request_type,
          COALESCE(NULLIF(BTRIM(r.provider), ''), 'unknown') AS provider_norm
        FROM scoped_turns st
        INNER JOIN ${this.safeRequestsTable} r
          ON r.device_id = st.device_id
         AND r.session_id = st.session_id
         AND r.turn_id = st.turn_id
      ),
      distinct_turn_dims AS (
        SELECT DISTINCT
          bucket_start,
          owner_user_id,
          device_id,
          session_id,
          turn_id,
          harness,
          duration_ms,
          duration_source,
          'model'::varchar(24) AS dim_kind,
          model AS dim_key,
          ''::varchar(128) AS secondary_key
        FROM turn_req_tuples
        UNION ALL
        SELECT DISTINCT
          bucket_start,
          owner_user_id,
          device_id,
          session_id,
          turn_id,
          harness,
          duration_ms,
          duration_source,
          'effort'::varchar(24) AS dim_kind,
          reasoning_effort_norm AS dim_key,
          ''::varchar(128) AS secondary_key
        FROM turn_req_tuples
        UNION ALL
        SELECT DISTINCT
          bucket_start,
          owner_user_id,
          device_id,
          session_id,
          turn_id,
          harness,
          duration_ms,
          duration_source,
          'effort_model'::varchar(24) AS dim_kind,
          reasoning_effort_norm AS dim_key,
          model AS secondary_key
        FROM turn_req_tuples
        UNION ALL
        SELECT DISTINCT
          bucket_start,
          owner_user_id,
          device_id,
          session_id,
          turn_id,
          harness,
          duration_ms,
          duration_source,
          'request_type'::varchar(24) AS dim_kind,
          request_type AS dim_key,
          ''::varchar(128) AS secondary_key
        FROM turn_req_tuples
        UNION ALL
        SELECT DISTINCT
          bucket_start,
          owner_user_id,
          device_id,
          session_id,
          turn_id,
          harness,
          duration_ms,
          duration_source,
          'provider'::varchar(24) AS dim_kind,
          provider_norm AS dim_key,
          ''::varchar(128) AS secondary_key
        FROM turn_req_tuples
      )
      SELECT
        bucket_start,
        owner_user_id,
        dim_kind,
        harness,
        dim_key,
        secondary_key,
        COUNT(*)::bigint AS turn_count,
        COUNT(*) FILTER (WHERE duration_ms > 0)::bigint AS valid_turn_duration_count,
        COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)::bigint AS raw_turn_duration_sum_ms,
        COALESCE(SUM(${turnDurationSql(true)}) FILTER (WHERE duration_ms > 0), 0)::bigint AS capped_30m_turn_duration_sum_ms
      FROM distinct_turn_dims
      GROUP BY 1, 2, 3, 4, 5, 6
      `,
      [ownerUserId, span.fromIso, span.toIso, CAPPED_TURN_DURATION_MS]
    )
  }

  private async rebuild1dSpanFrom1hInTrx(
    trx: QueryClientContract,
    ownerUserId: number,
    daySpan: ContiguousTimeSpan
  ): Promise<void> {
    const bindings = [ownerUserId, daySpan.fromIso, daySpan.toIso]

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1d}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      bindings
    )

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1d}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      bindings
    )

    await trx.rawQuery(
      `
      DELETE FROM "${POSTGRES_ROLLUP_TABLES.turnModelRollup1d}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      `,
      bindings
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.turnRollup1d}" (
        bucket_start,
        owner_user_id,
        device_id,
        has_project,
        project_id_norm,
        harness,
        status,
        turn_count,
        request_count,
        error_request_count,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        total_tokens,
        cost_nano_usd,
        cache_savings_nano_usd,
        valid_turn_duration_count,
        raw_turn_duration_sum_ms,
        capped_30m_turn_duration_sum_ms
      )
      SELECT
        (date_trunc('day', bucket_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
        owner_user_id,
        device_id,
        has_project,
        project_id_norm,
        harness,
        status,
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count,
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_request_count), 0)::bigint AS error_request_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        COALESCE(SUM(valid_turn_duration_count), 0)::bigint AS valid_turn_duration_count,
        COALESCE(SUM(raw_turn_duration_sum_ms), 0)::bigint AS raw_turn_duration_sum_ms,
        COALESCE(SUM(capped_30m_turn_duration_sum_ms), 0)::bigint AS capped_30m_turn_duration_sum_ms
      FROM "${POSTGRES_ROLLUP_TABLES.turnRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      `,
      bindings
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.requestRollup1d}" (
        bucket_start,
        owner_user_id,
        device_id,
        harness,
        provider_norm,
        model,
        request_type,
        reasoning_effort_norm,
        status,
        request_count,
        error_count,
        turn_count,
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
      )
      SELECT
        (date_trunc('day', bucket_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
        owner_user_id,
        device_id,
        harness,
        provider_norm,
        model,
        request_type,
        reasoning_effort_norm,
        status,
        COALESCE(SUM(request_count), 0)::bigint AS request_count,
        COALESCE(SUM(error_count), 0)::bigint AS error_count,
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0)::bigint AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost_nano_usd), 0)::bigint AS cost_nano_usd,
        COALESCE(SUM(cache_savings_nano_usd), 0)::bigint AS cache_savings_nano_usd,
        COALESCE(SUM(valid_duration_count), 0)::bigint AS valid_duration_count,
        COALESCE(SUM(valid_duration_sum_ms), 0)::bigint AS valid_duration_sum_ms,
        COALESCE(SUM(valid_ttft_count), 0)::bigint AS valid_ttft_count,
        COALESCE(SUM(valid_ttft_sum_ms), 0)::bigint AS valid_ttft_sum_ms,
        COALESCE(SUM(speed_output_tokens_sum), 0)::bigint AS speed_output_tokens_sum,
        COALESCE(SUM(speed_duration_sum_ms), 0)::bigint AS speed_duration_sum_ms
      FROM "${POSTGRES_ROLLUP_TABLES.requestRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
      `,
      bindings
    )

    await trx.rawQuery(
      `
      INSERT INTO "${POSTGRES_ROLLUP_TABLES.turnModelRollup1d}" (
        bucket_start,
        owner_user_id,
        dim_kind,
        harness,
        dim_key,
        secondary_key,
        turn_count,
        valid_turn_duration_count,
        raw_turn_duration_sum_ms,
        capped_30m_turn_duration_sum_ms
      )
      SELECT
        (date_trunc('day', bucket_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS bucket_start,
        owner_user_id,
        dim_kind,
        harness,
        dim_key,
        secondary_key,
        COALESCE(SUM(turn_count), 0)::bigint AS turn_count,
        COALESCE(SUM(valid_turn_duration_count), 0)::bigint AS valid_turn_duration_count,
        COALESCE(SUM(raw_turn_duration_sum_ms), 0)::bigint AS raw_turn_duration_sum_ms,
        COALESCE(SUM(capped_30m_turn_duration_sum_ms), 0)::bigint AS capped_30m_turn_duration_sum_ms
      FROM "${POSTGRES_ROLLUP_TABLES.turnModelRollup1h}"
      WHERE owner_user_id = ?
        AND bucket_start >= ?::timestamptz
        AND bucket_start < ?::timestamptz
      GROUP BY 1, 2, 3, 4, 5, 6
      `,
      bindings
    )
  }

  private async deleteCleanDirtyBucketsInTrx(
    trx: TransactionClientContract,
    ownerUserId: number,
    claimed: readonly ClaimedDirtyBucket[]
  ): Promise<void> {
    if (claimed.length === 0) {
      return
    }

    for (let offset = 0; offset < claimed.length; offset += DIRTY_UPSERT_CHUNK_SIZE) {
      const chunk = claimed.slice(offset, offset + DIRTY_UPSERT_CHUNK_SIZE)
      const placeholders: string[] = []
      const bindings: Array<number | string> = []

      for (const item of chunk) {
        placeholders.push('(?::timestamptz, ?::bigint)')
        bindings.push(item.hourBucketIso, item.revision)
      }

      bindings.push(ownerUserId)

      await trx.rawQuery(
        `
        DELETE FROM "${POSTGRES_ROLLUP_TABLES.dirtyBuckets}" AS d
        USING (
          VALUES ${placeholders.join(', ')}
        ) AS v(bucket_start, target_revision)
        WHERE d.owner_user_id = ?
          AND d.bucket_start = v.bucket_start
          AND d.revision <= v.target_revision
        `,
        bindings
      )
    }
  }

  private buildDirtyEligibilityClause(
    bypassQuietPeriod: boolean,
    hotThresholdIso: string,
    quietCutoffIso: string,
    ownerUserId: number | null
  ): { sql: string; bindings: Array<number | string> } {
    const clauses: string[] = []
    const bindings: Array<number | string> = []

    if (ownerUserId !== null) {
      clauses.push('owner_user_id = ?')
      bindings.push(ownerUserId)
    }

    if (!bypassQuietPeriod) {
      clauses.push('(bucket_start >= ?::timestamptz OR last_dirty_at <= ?::timestamptz)')
      bindings.push(hotThresholdIso, quietCutoffIso)
    }

    return {
      sql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
      bindings,
    }
  }

  private stripQuotes(safeTableName: string): string {
    return safeTableName.replace(/^"|"$/g, '')
  }
}

function buildOptionalUserTimeFilter(
  timestampColumn: string,
  ownerUserId: number | null,
  fromIso: string | null,
  toIso: string | null
): { whereSql: string; bindings: Array<number | string> } {
  const clauses: string[] = []
  const bindings: Array<number | string> = []

  if (ownerUserId !== null) {
    clauses.push('owner_user_id = ?')
    bindings.push(ownerUserId)
  }
  if (fromIso !== null) {
    clauses.push(`${timestampColumn} >= ?::timestamptz`)
    bindings.push(fromIso)
  }
  if (toIso !== null) {
    clauses.push(`${timestampColumn} < ?::timestamptz`)
    bindings.push(toIso)
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    bindings,
  }
}

function escapeSqlLikePrefix(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&')
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}
