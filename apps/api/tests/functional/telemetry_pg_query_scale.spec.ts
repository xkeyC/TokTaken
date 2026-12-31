import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import telemetryConfig from '#config/telemetry'
import PostgresTelemetryStore from '#telemetry/drivers/postgres/postgres_telemetry_store'

test.group('PostgreSQL telemetry query scale and rollup recovery (functional)', (group) => {
  const ownerUserId = 2_000_000_000 + Math.floor(Math.random() * 100_000)
  const connection = db.connection(telemetryConfig.drivers.postgres.connection)
  const store = new PostgresTelemetryStore({
    ...telemetryConfig.drivers.postgres,
    enableRollupReads: true,
  })

  group.teardown(async () => {
    await connection.rawQuery('DELETE FROM telemetry_dirty_buckets WHERE owner_user_id = ?', [
      ownerUserId,
    ])
    await connection.rawQuery('DELETE FROM telemetry_user_watermarks WHERE owner_user_id = ?', [
      ownerUserId,
    ])
    await store.dispose()
  })

  test('binds 22,000 owners once through mixed rollup/raw branches and recovers after a 73-hour fallback', async ({
    assert,
  }) => {
    const ownerUserIds = Array.from({ length: 22_000 }, (_, index) => ownerUserId + index)
    const from = '2026-12-20T00:00:00.000Z'
    const to = '2026-12-27T00:00:00.000Z'
    const dirtyHour = '2026-12-24T13:00:00.000Z'

    await connection.rawQuery(
      `
      INSERT INTO telemetry_dirty_buckets (
        owner_user_id, bucket_start, first_dirty_at, last_dirty_at, revision
      ) VALUES (?, ?::timestamptz, NOW(), NOW(), 1)
      `,
      [ownerUserId, dirtyHour]
    )

    const mixedSummary = await store.querySummary({
      timeRange: { from, to },
      filters: { ownerUserIds },
    })
    assert.equal(mixedSummary.requestCount, 0)
    assert.equal(mixedSummary.turnCount, 0)

    const utcPlusEightSeries = await store.queryTimeSeries({
      timeRange: { from, to },
      bucket: '1d',
      tzOffsetMinutes: 480,
      groupBy: ['model'],
      filters: { ownerUserIds },
    })
    assert.lengthOf(utcPlusEightSeries, 0)

    const ttlSummary = await store.querySummary({
      timeRange: { from, to },
      filters: { ownerUserIds },
      includeCacheWriteByTtl: true,
    })
    assert.equal(ttlSummary.requestCount, 0)

    await connection.rawQuery('DELETE FROM telemetry_dirty_buckets WHERE owner_user_id = ?', [
      ownerUserId,
    ])
    const dirtyRows = Array.from({ length: 73 }, (_, index) => {
      const bucketStart = new Date(Date.parse('2026-10-01T00:00:00.000Z') + index * 3_600_000)
      return {
        ownerUserId,
        bucketStart: bucketStart.toISOString(),
      }
    })
    const placeholders = dirtyRows.map(() => '(?, ?::timestamptz, NOW(), NOW(), 1)').join(', ')
    await connection.rawQuery(
      `INSERT INTO telemetry_dirty_buckets (
        owner_user_id, bucket_start, first_dirty_at, last_dirty_at, revision
      ) VALUES ${placeholders}`,
      dirtyRows.flatMap((row) => [row.ownerUserId, row.bucketStart])
    )

    const fallbackSummary = await store.querySummary({
      timeRange: {
        from: '2026-10-01T00:00:00.000Z',
        to: '2026-10-04T01:00:00.000Z',
      },
      filters: { ownerUserIds: [ownerUserId] },
    })
    assert.equal(fallbackSummary.requestCount, 0)

    const beforeDrain = await store.getRollupQueueStatus()
    assert.isTrue(beforeDrain.supported)
    assert.isAtLeast(beforeDrain.dirtyBucketCount ?? 0, 73)
    assert.isNotNull(beforeDrain.oldestEnqueuedAt)
    assert.notEqual(beforeDrain.oldestEnqueuedAt, beforeDrain.oldestDirtyBucketAt)
    const ownerQueueBeforeDrain = await connection.rawQuery(
      'SELECT COUNT(*)::integer AS count, MIN(bucket_start) AS oldest FROM telemetry_dirty_buckets WHERE owner_user_id = ?',
      [ownerUserId]
    )
    assert.equal(Number(ownerQueueBeforeDrain.rows?.[0]?.count), 73)
    assert.equal(
      new Date(ownerQueueBeforeDrain.rows?.[0]?.oldest as string).toISOString(),
      '2026-10-01T00:00:00.000Z'
    )

    const drained = await store.flushDirtyRollups({ maxBuckets: 100, bypassQuietPeriod: true })
    assert.isAtLeast(drained.processedBuckets, 73)

    const afterDrain = await store.getRollupQueueStatus()
    assert.isTrue(afterDrain.supported)
    if (afterDrain.dirtyBucketCount === 0) assert.isNull(afterDrain.oldestEnqueuedAt)
    const ownerQueueAfterDrain = await connection.rawQuery(
      'SELECT COUNT(*)::integer AS count FROM telemetry_dirty_buckets WHERE owner_user_id = ?',
      [ownerUserId]
    )
    assert.equal(Number(ownerQueueAfterDrain.rows?.[0]?.count), 0)

    const recoveredSummary = await store.querySummary({
      timeRange: {
        from: '2026-10-01T00:00:00.000Z',
        to: '2026-10-04T01:00:00.000Z',
      },
      filters: { ownerUserIds: [ownerUserId] },
    })
    assert.equal(recoveredSummary.requestCount, 0)
  })
})
