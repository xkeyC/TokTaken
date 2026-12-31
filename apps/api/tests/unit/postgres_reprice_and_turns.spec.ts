import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import { PostgresRollupRecomputer } from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import PostgresTelemetryStore from '#telemetry/drivers/postgres/postgres_telemetry_store'

interface FakeReqRow {
  device_id: string
  session_id: string
  turn_id: string
  request_id: string
  owner_user_id: number
  occurred_at: string
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_write_by_ttl: Record<string, number>
  cost_nano_usd: number
  cache_savings_nano_usd: number
}

interface FakeTurnRow {
  device_id: string
  session_id: string
  turn_id: string
  owner_user_id: number
  occurred_at: string
  cost_nano_usd: number
  cache_savings_nano_usd: number
}

function withStubbedDbConnection<T>(
  fakeConnection: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const original = db.connection.bind(db)
  ;(db as unknown as { connection: () => unknown }).connection = () => fakeConnection
  return fn().finally(() => {
    ;(db as unknown as { connection: typeof db.connection }).connection = original
  })
}

test.group('PostgreSQL reprice atomicity & cross-bucket turn consistency', () => {
  test('repriceTelemetry updates requests, turns, and dirty buckets atomically per batch and recovers cleanly after a mid-run failure', async ({
    assert,
  }) => {
    const requests: FakeReqRow[] = Array.from({ length: 502 }, (_, idx) => {
      const turnGroup = Math.floor(idx / 2)
      const deviceId = '00000000-0000-4000-8000-000000000001'
      const sessionId = 'sess-1'
      const turnId = `turn-${String(turnGroup).padStart(4, '0')}`
      const requestId = `req-${String(idx).padStart(4, '0')}`
      return {
        device_id: deviceId,
        session_id: sessionId,
        turn_id: turnId,
        request_id: requestId,
        owner_user_id: 42,
        occurred_at: idx < 500 ? '2026-03-01T10:15:00.000Z' : '2026-03-01T11:15:00.000Z',
        model: 'gpt-5',
        input_tokens: 1000,
        output_tokens: 100,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cache_write_by_ttl: {},
        cost_nano_usd: 100,
        cache_savings_nano_usd: 0,
      }
    })

    const turns = new Map<string, FakeTurnRow>()
    for (const req of requests) {
      const key = `${req.device_id}\0${req.session_id}\0${req.turn_id}`
      if (!turns.has(key)) {
        turns.set(key, {
          device_id: req.device_id,
          session_id: req.session_id,
          turn_id: req.turn_id,
          owner_user_id: req.owner_user_id,
          occurred_at: req.occurred_at,
          cost_nano_usd: 200,
          cache_savings_nano_usd: 0,
        })
      }
    }

    let dirtyBuckets = new Set<string>()
    let failSecondTx = true
    let txCount = 0
    let nonTxWrites = 0

    const fakeConnection = {
      async rawQuery(sql: string, bindings: unknown[] = []) {
        if (sql.includes('UPDATE ') || sql.includes('INSERT ')) {
          nonTxWrites += 1
          throw new Error('Unexpected write outside transaction')
        }
        if (sql.includes('FROM "telemetry_requests"')) {
          const limit = Number(bindings[bindings.length - 1] ?? 500)
          const hasCursor = sql.includes('(device_id, request_id) >')
          const sorted = [...requests].sort((a, b) =>
            `${a.device_id}|${a.request_id}`.localeCompare(`${b.device_id}|${b.request_id}`)
          )
          const filtered = hasCursor
            ? sorted.filter((row) => {
                const cursorKey = `${String(bindings[0])}|${String(bindings[1])}`
                const rowKey = `${row.device_id}|${row.request_id}`
                return rowKey > cursorKey
              })
            : sorted
          return { rows: filtered.slice(0, limit).map((r) => ({ ...r })) }
        }
        return { rows: [] }
      },
      async transaction<R>(cb: (trx: Record<string, unknown>) => Promise<R>): Promise<R> {
        txCount += 1
        // Snapshot state for rollback semantics
        const reqSnap = requests.map((r) => ({ ...r }))
        const turnSnap = new Map(Array.from(turns.entries()).map(([k, v]) => [k, { ...v }]))
        const dirtySnap = new Set(dirtyBuckets)

        const trx = {
          async rawQuery(sql: string, bindings: unknown[] = []) {
            if (sql.includes('UPDATE "telemetry_requests"')) {
              for (let i = 0; i < bindings.length; i += 4) {
                const deviceId = String(bindings[i])
                const requestId = String(bindings[i + 1])
                const cost = Number(bindings[i + 2])
                const savings = Number(bindings[i + 3])
                const match = requests.find(
                  (r) => r.device_id === deviceId && r.request_id === requestId
                )
                if (match) {
                  match.cost_nano_usd = cost
                  match.cache_savings_nano_usd = savings
                }
              }
              return { rows: [] }
            }

            if (sql.includes('UPDATE "telemetry_turns"')) {
              if (failSecondTx && txCount === 2) {
                throw new Error('Simulated crash during second batch turn update')
              }
              const returned: FakeTurnRow[] = []
              for (let i = 0; i < bindings.length; i += 3) {
                const key = `${String(bindings[i])}\0${String(bindings[i + 1])}\0${String(bindings[i + 2])}`
                const turn = turns.get(key)
                if (!turn) continue
                const sum = requests
                  .filter(
                    (r) =>
                      r.device_id === turn.device_id &&
                      r.session_id === turn.session_id &&
                      r.turn_id === turn.turn_id
                  )
                  .reduce((acc, r) => acc + r.cost_nano_usd, 0)
                turn.cost_nano_usd = sum
                returned.push({ ...turn })
              }
              return { rows: returned }
            }

            if (sql.includes('INSERT INTO "telemetry_dirty_buckets"')) {
              for (let i = 0; i < bindings.length; i += 4) {
                dirtyBuckets.add(`${Number(bindings[i])}:${String(bindings[i + 1])}`)
              }
              return { rows: [] }
            }

            return { rows: [] }
          },
        }

        try {
          return await cb(trx)
        } catch (error) {
          requests.splice(0, requests.length, ...reqSnap)
          turns.clear()
          for (const [k, v] of turnSnap) turns.set(k, v)
          dirtyBuckets = dirtySnap
          throw error
        }
      },
    }

    const recomputer = new PostgresRollupRecomputer(
      'postgres',
      'telemetry_turns',
      'telemetry_requests'
    )

    await withStubbedDbConnection(fakeConnection, async () => {
      // First run crashes inside batch 2 transaction
      await assert.rejects(
        () =>
          recomputer.repriceTelemetry({
            flush: false,
            estimateCostNano: () => ({ costNanoUsd: 750, cacheSavingsNanoUsd: 0 }),
          }),
        /Simulated crash during second batch turn update/
      )

      assert.equal(nonTxWrites, 0)
      // Batch 1 (500 requests / 250 turns / hour 10:00) is 100% consistent across all 3 tables
      assert.equal(
        requests.slice(0, 500).every((r) => r.cost_nano_usd === 750),
        true
      )
      assert.equal(
        turns.get('00000000-0000-4000-8000-000000000001\0sess-1\0turn-0000')?.cost_nano_usd,
        1500
      )
      assert.isTrue(dirtyBuckets.has('42:2026-03-01T10:00:00.000Z'))

      // Batch 2 (2 requests / 1 turn / hour 11:00) rolled back cleanly so requests still hold old cost 100!
      assert.equal(
        requests.slice(500).every((r) => r.cost_nano_usd === 100),
        true
      )
      assert.equal(
        turns.get('00000000-0000-4000-8000-000000000001\0sess-1\0turn-0250')?.cost_nano_usd,
        200
      )
      assert.isFalse(dirtyBuckets.has('42:2026-03-01T11:00:00.000Z'))

      // Rerun picks up ONLY batch 2 and converges to 100% consistency with zero drift
      failSecondTx = false
      const recovery = await recomputer.repriceTelemetry({
        flush: false,
        estimateCostNano: () => ({ costNanoUsd: 750, cacheSavingsNanoUsd: 0 }),
      })

      assert.equal(recovery.scannedRequests, 502)
      assert.equal(recovery.updatedRequests, 2)
      assert.equal(recovery.updatedTurns, 1)
      assert.equal(recovery.dirtyBucketsMarked, 1)
      assert.equal(
        requests.every((r) => r.cost_nano_usd === 750),
        true
      )
      assert.equal(
        Array.from(turns.values()).every((t) => t.cost_nano_usd === 1500),
        true
      )
      assert.isTrue(dirtyBuckets.has('42:2026-03-01T11:00:00.000Z'))
    })
  })

  test('raw and rollup queryTimeSeries keep turn-only completion buckets even when includeTurnDuration is false', async ({
    assert,
  }) => {
    const executedSql: string[] = []
    const fakeConnection = {
      async rawQuery(sql: string) {
        executedSql.push(sql)
        if (sql.includes('FROM "telemetry_dirty_buckets"')) {
          return { rows: [] }
        }
        if (
          sql.includes('FROM "telemetry_request_rollup_1h"') ||
          sql.includes('FROM "telemetry_request_rollup_1d"') ||
          sql.includes('FROM "telemetry_requests"')
        ) {
          // Cross-day turn had its request on 2026-03-01T23:50Z -> zero requests on 2026-03-02
          return { rows: [] }
        }
        if (
          sql.includes('FROM "telemetry_turn_rollup_1h"') ||
          sql.includes('FROM "telemetry_turn_rollup_1d"') ||
          sql.includes('FROM "telemetry_turns"')
        ) {
          // Turn completed at 2026-03-02T05:00Z
          return {
            rows: [
              {
                bucket_start: '2026-03-02T05:00:00.000Z',
                turn_count: '1',
              },
            ],
          }
        }
        return { rows: [] }
      },
    }

    const baseConfig = {
      connection: 'postgres',
      turnsTable: 'telemetry_turns',
      requestsTable: 'telemetry_requests',
      enableTimescaleExtensions: false,
    }
    const rawStore = new PostgresTelemetryStore({ ...baseConfig, enableRollupReads: false })
    const rollupStore = new PostgresTelemetryStore({ ...baseConfig, enableRollupReads: true })

    await withStubbedDbConnection(fakeConnection, async () => {
      const query = {
        timeRange: { from: '2026-03-02T00:00:00.000Z', to: '2026-03-03T00:00:00.000Z' },
        bucket: '1h' as const,
        filters: { ownerUserIds: [42] },
        includeTurnDuration: false,
      }

      const [rawPoints, rollupPoints] = await Promise.all([
        rawStore.queryTimeSeries(query),
        rollupStore.queryTimeSeries(query),
      ])

      assert.lengthOf(rawPoints, 1)
      assert.equal(rawPoints[0]?.bucketStart, '2026-03-02T05:00:00.000Z')
      assert.equal(rawPoints[0]?.turnCount, 1)
      assert.equal(rawPoints[0]?.requestCount, 0)
      assert.isUndefined(rawPoints[0]?.totalTurnDurationMs)

      assert.deepEqual(rollupPoints, rawPoints)
      // Raw query must never fall back to request-level COUNT(DISTINCT ... turn_id)
      assert.isFalse(
        executedSql.some((s) => s.includes("concat_ws(':', device_id::text, session_id, turn_id)"))
      )
    })
  })
})
