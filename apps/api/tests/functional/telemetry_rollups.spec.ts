import { wire, type TurnFixture, uuid } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import ace from '@adonisjs/core/services/ace'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type { TelemetryTurnIngestInput } from '@toktaken/shared'
import User from '#models/user'
import DeviceService from '#services/device_service'
import ModelPricingService from '#services/model_pricing_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import {
  COLD_QUIET_DEBOUNCE_MS,
  floorToUtcHourIso,
} from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

test.group('PostgreSQL 1h/1d Dual-Cluster Rollups & Dirty-Bucket Engine (functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const createdDeviceIds: string[] = []
  let userA: User
  let userB: User
  let deviceA1Id: string
  let deviceA1Key: string
  let deviceA2Id: string
  let deviceA2Key: string
  let deviceB1Id: string
  let deviceB1Key: string

  group.setup(async () => {
    userA = await User.create({
      displayName: `Rollup User A ${suffix}`,
      email: `rollup-a-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `rollup-a-${suffix}`,
    })

    userB = await User.create({
      displayName: `Rollup User B ${suffix}`,
      email: `rollup-b-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `rollup-b-${suffix}`,
    })

    const deviceService = await app.container.make(DeviceService)

    const dA1 = await deviceService.createDevice(userA.id, {
      name: 'Rollup MacBook A1',
      kind: 'mac',
    })
    deviceA1Id = dA1.device.id
    deviceA1Key = dA1.deviceKey
    createdDeviceIds.push(deviceA1Id)

    const dA2 = await deviceService.createDevice(userA.id, {
      name: 'Rollup Workstation A2',
      kind: 'desktop',
    })
    deviceA2Id = dA2.device.id
    deviceA2Key = dA2.deviceKey
    createdDeviceIds.push(deviceA2Id)

    const dB1 = await deviceService.createDevice(userB.id, {
      name: 'Rollup Server B1',
      kind: 'server',
    })
    deviceB1Id = dB1.device.id
    deviceB1Key = dB1.deviceKey
    createdDeviceIds.push(deviceB1Id)
  })

  group.each.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [userA?.id, userB?.id],
    })
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [userA?.id, userB?.id],
    })
    if (createdDeviceIds.length > 0) {
      await db.from('devices').whereIn('id', createdDeviceIds).delete()
    }
    if (userA) await userA.delete()
    if (userB) await userB.delete()
  })

  test('1. ingestTurn & ingestTurnBatch mark dirty hour buckets (including cross-hour turns), while duplicate retries produce zero dirty-bucket writes', async ({
    client,
    assert,
  }) => {
    const sessionId = `sess-dirty-${suffix}`
    // Cross-hour turn: request 0 finishes in 09:00Z bucket, request 1 and turn end in 10:00Z bucket
    const crossHourTurn: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(sessionId),
      turnId: wire('turn-cross-hour-1'),
      harness: 'claude-code',
      projectId: wire('toktaken'),
      startedAt: '2026-11-10T09:59:50.000Z',
      endedAt: '2026-11-10T10:00:05.000Z',
      durationMs: 15_000,
      requests: [
        {
          requestId: wire('req-09'),
          sequence: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          startedAt: '2026-11-10T09:59:50.000Z',
          durationMs: 5_000,
          usage: { inputTokens: 1_000, outputTokens: 500 },
        },
        {
          requestId: wire('req-10'),
          sequence: 1,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'subagent',
          startedAt: '2026-11-10T10:00:00.000Z',
          durationMs: 5_000,
          usage: { inputTokens: 800, outputTokens: 200 },
        },
      ],
    }

    const res1 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json(crossHourTurn)
    res1.assertStatus(201)

    const dirtyAfterFirst = await db
      .from('telemetry_dirty_buckets')
      .where('owner_user_id', userA.id)
      .orderBy('bucket_start', 'asc')

    assert.lengthOf(dirtyAfterFirst, 2)
    assert.equal(floorToUtcHourIso(dirtyAfterFirst[0].bucket_start), '2026-11-10T09:00:00.000Z')
    assert.equal(Number(dirtyAfterFirst[0].revision), 1)
    assert.equal(floorToUtcHourIso(dirtyAfterFirst[1].bucket_start), '2026-11-10T10:00:00.000Z')
    assert.equal(Number(dirtyAfterFirst[1].revision), 1)

    const watermarkBeforeRetry = await db
      .from('telemetry_user_watermarks')
      .where('owner_user_id', userA.id)
      .first()
    assert.isNotNull(watermarkBeforeRetry)
    assert.equal(Number(watermarkBeforeRetry.rollup_revision), 1)

    // Retry duplicate single turn -> must NOT bump revision or watermark
    const retrySingle = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json(crossHourTurn)
    retrySingle.assertStatus(200)

    // Retry duplicate batch -> must NOT bump revision or watermark
    const retryBatch = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json({ turns: [crossHourTurn] })
    retryBatch.assertStatus(200)

    const dirtyAfterRetries = await db
      .from('telemetry_dirty_buckets')
      .where('owner_user_id', userA.id)
      .orderBy('bucket_start', 'asc')
    assert.lengthOf(dirtyAfterRetries, 2)
    assert.equal(Number(dirtyAfterRetries[0].revision), 1)
    assert.equal(Number(dirtyAfterRetries[1].revision), 1)

    const watermarkAfterRetry = await db
      .from('telemetry_user_watermarks')
      .where('owner_user_id', userA.id)
      .first()
    assert.equal(Number(watermarkAfterRetry.rollup_revision), 1)

    // Clear dirty buckets via flush, then retry duplicate again -> 0 new dirty rows created
    const telemetryStore = await app.container.make(TelemetryStoreContract)
    const flushed = await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: true,
    })
    assert.equal(flushed.processedBuckets, 2)
    assert.equal(flushed.processedUsers, 1)

    const retryAfterFlush = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json(crossHourTurn)
    retryAfterFlush.assertStatus(200)

    const dirtyAfterFlushRetry = await db
      .from('telemetry_dirty_buckets')
      .where('owner_user_id', userA.id)
    assert.lengthOf(dirtyAfterFlushRetry, 0)

    // Cross-hour turn is counted ONCE (not twice!) in 1d turn_model_rollup
    const model1dRow = await db
      .from('telemetry_turn_model_rollup_1d')
      .where('owner_user_id', userA.id)
      .where('dim_kind', 'model')
      .where('dim_key', 'claude-sonnet-4-6')
      .first()
    assert.isNotNull(model1dRow)
    assert.equal(Number(model1dRow.turn_count), 1)
  })

  test('2. cold historical backfill respects 5s quiet debounce when bypassQuietPeriod=false, coalesces user hours, and isolates other users', async ({
    client,
    assert,
  }) => {
    const telemetryStore = await app.container.make(TelemetryStoreContract)
    const thirtyDaysAgoMs = Date.now() - 30 * 24 * 3_600_000
    const coldHourStartIso = floorToUtcHourIso(new Date(thirtyDaysAgoMs))
    const coldHourStartMs = Date.parse(coldHourStartIso)
    const nextColdHourIso = new Date(coldHourStartMs + 3_600_000).toISOString()

    // User B ingests a recent hot turn and flushes it first -> User A's later backfill must NOT touch User B's rollups
    const hotNowIso = new Date().toISOString()
    const userBRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceB1Key}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`sess-b-${suffix}`),
        turnId: wire('turn-b-hot'),
        harness: 'codex',
        startedAt: hotNowIso,
        endedAt: hotNowIso,
        durationMs: 3_000,
        requests: [
          {
            requestId: wire('req-b-1'),
            model: 'gpt-5',
            type: 'main',
            startedAt: hotNowIso,
            durationMs: 3_000,
            usage: { inputTokens: 2_000, outputTokens: 500 },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    userBRes.assertStatus(201)

    // Hot bucket flushes immediately EVEN with bypassQuietPeriod: false!
    const hotFlush = await telemetryStore.flushDirtyRollups({
      ownerUserId: userB.id,
      bypassQuietPeriod: false,
    })
    assert.equal(hotFlush.processedBuckets, 1)
    assert.equal(hotFlush.processedUsers, 1)

    const userBWatermarkBefore = await db
      .from('telemetry_user_watermarks')
      .where('owner_user_id', userB.id)
      .first()

    // User A streams two historical turns 30 days ago (two adjacent cold hours + a second turn in the first cold hour)
    const batchRes = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json({
        turns: [
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-cold-${suffix}`),
            turnId: wire('turn-cold-1'),
            harness: 'claude-code',
            startedAt: new Date(coldHourStartMs + 60_000).toISOString(),
            endedAt: new Date(coldHourStartMs + 65_000).toISOString(),
            durationMs: 5_000,
            requests: [
              {
                requestId: wire('req-c1'),
                model: 'claude-sonnet-4-6',
                type: 'main',
                startedAt: new Date(coldHourStartMs + 60_000).toISOString(),
                durationMs: 5_000,
                usage: { inputTokens: 1_000, outputTokens: 400 },
              },
            ],
          },
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-cold-${suffix}`),
            turnId: wire('turn-cold-2'),
            harness: 'claude-code',
            startedAt: new Date(coldHourStartMs + 120_000).toISOString(),
            endedAt: new Date(coldHourStartMs + 126_000).toISOString(),
            durationMs: 6_000,
            requests: [
              {
                requestId: wire('req-c2'),
                model: 'claude-sonnet-4-6',
                type: 'main',
                startedAt: new Date(coldHourStartMs + 120_000).toISOString(),
                durationMs: 6_000,
                usage: { inputTokens: 2_000, outputTokens: 600 },
              },
            ],
          },
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-cold-${suffix}`),
            turnId: wire('turn-cold-3'),
            harness: 'claude-code',
            startedAt: new Date(Date.parse(nextColdHourIso) + 30_000).toISOString(),
            endedAt: new Date(Date.parse(nextColdHourIso) + 34_000).toISOString(),
            durationMs: 4_000,
            requests: [
              {
                requestId: wire('req-c3'),
                model: 'claude-sonnet-4-6',
                type: 'main',
                startedAt: new Date(Date.parse(nextColdHourIso) + 30_000).toISOString(),
                durationMs: 4_000,
                usage: { inputTokens: 3_000, outputTokens: 1_000 },
              },
            ],
          },
        ] satisfies TelemetryTurnIngestInput[],
      })
    batchRes.assertStatus(201)

    // Immediately calling flushDirtyRollups with bypassQuietPeriod: false at `now` MUST wait out the 5s quiet period!
    const immediateColdFlush = await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: false,
      now: new Date(),
    })
    assert.equal(immediateColdFlush.processedBuckets, 0)
    assert.equal(immediateColdFlush.processedUsers, 0)

    const remainingDirty = await db.from('telemetry_dirty_buckets').where('owner_user_id', userA.id)
    assert.lengthOf(remainingDirty, 2)

    // Advancing simulated clock past COLD_QUIET_DEBOUNCE_MS (without even needing bypassQuietPeriod!) drains both coalesced hours
    const afterQuietFlush = await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: false,
      now: new Date(Date.now() + COLD_QUIET_DEBOUNCE_MS + 1_000),
    })
    assert.equal(afterQuietFlush.processedBuckets, 2)
    assert.equal(afterQuietFlush.processedUsers, 1)

    const dirtyAfterDrain = await db
      .from('telemetry_dirty_buckets')
      .where('owner_user_id', userA.id)
    assert.lengthOf(dirtyAfterDrain, 0)

    // Verify both 1h buckets and the single 1d bucket coalesced all 3 turns accurately
    const turn1hRows = await db
      .from('telemetry_turn_rollup_1h')
      .where('owner_user_id', userA.id)
      .orderBy('bucket_start', 'asc')
    assert.lengthOf(turn1hRows, 2)
    assert.equal(Number(turn1hRows[0].turn_count), 2)
    assert.equal(Number(turn1hRows[0].input_tokens), 3_000)
    assert.equal(Number(turn1hRows[1].turn_count), 1)
    assert.equal(Number(turn1hRows[1].input_tokens), 3_000)

    const turn1dRows = await db.from('telemetry_turn_rollup_1d').where('owner_user_id', userA.id)
    assert.lengthOf(turn1dRows, 1)
    assert.equal(Number(turn1dRows[0].turn_count), 3)
    assert.equal(Number(turn1dRows[0].input_tokens), 6_000)
    assert.equal(Number(turn1dRows[0].output_tokens), 2_000)

    // User B's watermark and 1d rollup were completely untouched
    const userBWatermarkAfter = await db
      .from('telemetry_user_watermarks')
      .where('owner_user_id', userB.id)
      .first()
    assert.equal(
      Number(userBWatermarkAfter.rollup_revision),
      Number(userBWatermarkBefore.rollup_revision)
    )
  })

  test('3. populates exact token sums, Nano-USD costs, cache savings, zero-duration exclusion, 30m capping, and intra-turn model deduplication across all 6 rollup tables', async ({
    client,
    assert,
  }) => {
    const sessionId = `sess-math-${suffix}`
    const turns: TurnFixture[] = [
      // Turn 1: 12s duration, 2 requests calling claude-sonnet-4-6 with DIFFERENT reasoning efforts ('high' & 'low')
      {
        identityVersion: 2 as const,
        sessionId: wire(sessionId),
        turnId: wire('turn-math-1'),
        harness: 'claude-code',
        projectId: wire('toktaken-core'),
        status: 'completed',
        startedAt: '2026-11-15T10:09:48.000Z',
        endedAt: '2026-11-15T10:10:00.000Z',
        durationMs: 12_000,
        requests: [
          {
            requestId: wire('m1-req-1'),
            sequence: 0,
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            type: 'main',
            reasoningEffort: 'high',
            status: 'ok',
            startedAt: '2026-11-15T10:09:50.000Z',
            ttftMs: 300,
            durationMs: 4_000,
            usage: {
              inputTokens: 1_000,
              outputTokens: 500,
              cacheReadTokens: 10_000,
              cacheWriteTiers: [{ ttlSeconds: 300, tokens: 2_000 }],
              reasoningTokens: 200,
            },
          },
          {
            requestId: wire('m1-req-2'),
            sequence: 1,
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            type: 'subagent',
            reasoningEffort: 'low',
            status: 'ok',
            startedAt: '2026-11-15T10:09:55.000Z',
            ttftMs: 150,
            durationMs: 2_000,
            usage: {
              inputTokens: 500,
              outputTokens: 300,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            },
          },
        ],
      },
      // Turn 2: durationMs = 0 (unreliable historical backfill) -> tokens/cost counted, excluded from valid_*_count!
      {
        identityVersion: 2 as const,
        sessionId: wire(sessionId),
        turnId: wire('turn-math-2'),
        harness: 'claude-code',
        projectId: wire('toktaken-core'),
        status: 'completed',
        startedAt: '2026-11-15T10:25:00.000Z',
        endedAt: '2026-11-15T10:25:00.000Z',
        durationMs: 0,
        requests: [
          {
            requestId: wire('m2-req-1'),
            sequence: 0,
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            type: 'main',
            reasoningEffort: 'high',
            status: 'ok',
            startedAt: '2026-11-15T10:25:00.000Z',
            ttftMs: 0,
            durationMs: 0,
            usage: {
              inputTokens: 2_000,
              outputTokens: 1_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 100,
            },
          },
        ],
      },
      // Turn 3: durationMs = 3_600_000 (1 hour outlier) -> raw = 3_600_000, capped_30m = 1_800_000!
      {
        identityVersion: 2 as const,
        sessionId: wire(sessionId),
        turnId: wire('turn-math-3'),
        harness: 'claude-code',
        projectId: wire('toktaken-core'),
        status: 'completed',
        startedAt: '2026-11-15T09:50:00.000Z',
        endedAt: '2026-11-15T10:50:00.000Z',
        durationMs: 3_600_000,
        requests: [
          {
            requestId: wire('m3-req-1'),
            sequence: 0,
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            type: 'main',
            reasoningEffort: 'high',
            status: 'error',
            startedAt: '2026-11-15T10:49:54.000Z',
            ttftMs: null,
            durationMs: 6_000,
            usage: {
              inputTokens: 1_000,
              outputTokens: 0,
              cacheReadTokens: 4_000,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            },
          },
        ],
      },
    ]

    const ingestRes = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json({ turns })
    ingestRes.assertStatus(201)

    // Drain via Ace CLI command `telemetry:rollup-worker --once`
    const workerCmd = await ace.exec('telemetry:rollup-worker', ['--once'])
    assert.equal(workerCmd.exitCode ?? 0, 0)

    for (const table of ['telemetry_turn_rollup_1h', 'telemetry_turn_rollup_1d'] as const) {
      const rows = await db.from(table).where('owner_user_id', userA.id)
      assert.lengthOf(rows, 1)
      const row = rows[0]
      assert.isTrue(row.has_project)
      assert.equal(row.project_id_norm, uuid('toktaken-core'))
      assert.equal(row.harness, 'claude-code')
      assert.equal(row.status, 'completed')
      assert.equal(Number(row.turn_count), 3)
      assert.equal(Number(row.request_count), 4)
      assert.equal(Number(row.error_request_count), 1)
      assert.equal(Number(row.input_tokens), 4_500)
      assert.equal(Number(row.output_tokens), 1_800)
      assert.equal(Number(row.cache_read_tokens), 14_000)
      assert.equal(Number(row.cache_write_tokens), 2_000)
      assert.equal(Number(row.reasoning_tokens), 300)
      assert.equal(Number(row.total_tokens), 22_300)
      assert.equal(Number(row.cost_nano_usd), 55_000_000)
      assert.equal(Number(row.cache_savings_nano_usd), 45_000_000)
      assert.equal(Number(row.valid_turn_duration_count), 2)
      assert.equal(Number(row.raw_turn_duration_sum_ms), 3_612_000)
      assert.equal(Number(row.capped_30m_turn_duration_sum_ms), 1_812_000)
    }

    for (const table of ['telemetry_request_rollup_1h', 'telemetry_request_rollup_1d'] as const) {
      const rows = await db
        .from(table)
        .where('owner_user_id', userA.id)
        .orderBy('model', 'asc')
        .orderBy('request_type', 'asc')
      assert.lengthOf(rows, 3)

      // 1) claude-opus-4-6 / main / high / error (output_tokens=0 -> excluded from speed_*)
      const opusRow = rows[0]
      assert.equal(opusRow.model, 'claude-opus-4-6')
      assert.equal(Number(opusRow.request_count), 1)
      assert.equal(Number(opusRow.error_count), 1)
      assert.equal(Number(opusRow.cost_nano_usd), 7_000_000)
      assert.equal(Number(opusRow.cache_savings_nano_usd), 18_000_000)
      assert.equal(Number(opusRow.valid_duration_count), 1)
      assert.equal(Number(opusRow.valid_duration_sum_ms), 6_000)
      assert.equal(Number(opusRow.valid_ttft_count), 0)
      assert.equal(Number(opusRow.valid_ttft_sum_ms), 0)
      assert.equal(Number(opusRow.speed_output_tokens_sum), 0)
      assert.equal(Number(opusRow.speed_duration_sum_ms), 0)

      // 2) claude-sonnet-4-6 / main / high / ok (Turn 1 Req 1 + Turn 2 Req 1 with durationMs=0)
      const sonnetMainRow = rows[1]
      assert.equal(sonnetMainRow.model, 'claude-sonnet-4-6')
      assert.equal(sonnetMainRow.request_type, 'main')
      assert.equal(sonnetMainRow.reasoning_effort_norm, 'high')
      assert.equal(Number(sonnetMainRow.request_count), 2)
      assert.equal(Number(sonnetMainRow.turn_count), 2)
      assert.equal(Number(sonnetMainRow.total_tokens), 16_500)
      assert.equal(Number(sonnetMainRow.cost_nano_usd), 42_000_000)
      assert.equal(Number(sonnetMainRow.cache_savings_nano_usd), 27_000_000)
      assert.equal(Number(sonnetMainRow.valid_duration_count), 1)
      assert.equal(Number(sonnetMainRow.valid_duration_sum_ms), 4_000)
      assert.equal(Number(sonnetMainRow.valid_ttft_count), 1)
      assert.equal(Number(sonnetMainRow.valid_ttft_sum_ms), 300)
      assert.equal(Number(sonnetMainRow.speed_output_tokens_sum), 500)
      assert.equal(Number(sonnetMainRow.speed_duration_sum_ms), 4_000)

      // 3) claude-sonnet-4-6 / subagent / low / ok (Turn 1 Req 2)
      const sonnetSubRow = rows[2]
      assert.equal(sonnetSubRow.model, 'claude-sonnet-4-6')
      assert.equal(sonnetSubRow.request_type, 'subagent')
      assert.equal(sonnetSubRow.reasoning_effort_norm, 'low')
      assert.equal(Number(sonnetSubRow.request_count), 1)
      assert.equal(Number(sonnetSubRow.cost_nano_usd), 6_000_000)
      assert.equal(Number(sonnetSubRow.speed_output_tokens_sum), 300)
      assert.equal(Number(sonnetSubRow.speed_duration_sum_ms), 2_000)
    }

    for (const table of [
      'telemetry_turn_model_rollup_1h',
      'telemetry_turn_model_rollup_1d',
    ] as const) {
      const modelRows = await db
        .from(table)
        .where('owner_user_id', userA.id)
        .where('dim_kind', 'model')
        .orderBy('dim_key', 'asc')

      assert.lengthOf(modelRows, 2)
      // claude-opus-4-6 -> Turn 3 capped from 3_600_000 to 1_800_000
      assert.equal(modelRows[0].dim_key, 'claude-opus-4-6')
      assert.equal(Number(modelRows[0].turn_count), 1)
      assert.equal(Number(modelRows[0].valid_turn_duration_count), 1)
      assert.equal(Number(modelRows[0].raw_turn_duration_sum_ms), 3_600_000)
      assert.equal(Number(modelRows[0].capped_30m_turn_duration_sum_ms), 1_800_000)

      // claude-sonnet-4-6 -> Turn 1 (2 requests with different efforts counted ONCE) + Turn 2 (durationMs=0)
      assert.equal(modelRows[1].dim_key, 'claude-sonnet-4-6')
      assert.equal(Number(modelRows[1].turn_count), 2)
      assert.equal(Number(modelRows[1].valid_turn_duration_count), 1)
      assert.equal(Number(modelRows[1].raw_turn_duration_sum_ms), 12_000)
      assert.equal(Number(modelRows[1].capped_30m_turn_duration_sum_ms), 12_000)
    }
  })

  test('4. deleteByDevice cleans up deleted device rows, recomputes remaining user devices, and zeroes out rollups when last device is deleted', async ({
    client,
    assert,
  }) => {
    const telemetryStore = await app.container.make(TelemetryStoreContract)
    const endedAtIso = '2026-11-20T14:15:00.000Z'

    // Ingest on Device A1 (claude-sonnet-4-6, 1000 in + 500 out = 1500 tok)
    const resA1 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`sess-del-a1-${suffix}`),
        turnId: wire('turn-del-a1'),
        harness: 'claude-code',
        startedAt: '2026-11-20T14:14:50.000Z',
        endedAt: endedAtIso,
        durationMs: 10_000,
        requests: [
          {
            requestId: wire('req-del-a1'),
            model: 'claude-sonnet-4-6',
            type: 'main',
            startedAt: '2026-11-20T14:14:50.000Z',
            durationMs: 10_000,
            usage: { inputTokens: 1_000, outputTokens: 500 },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    resA1.assertStatus(201)

    // Ingest on Device A2 in the SAME UTC hour (claude-opus-4-6, 2000 in + 1000 out = 3000 tok)
    const resA2 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA2Key}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`sess-del-a2-${suffix}`),
        turnId: wire('turn-del-a2'),
        harness: 'claude-code',
        startedAt: '2026-11-20T14:14:55.000Z',
        endedAt: endedAtIso,
        durationMs: 5_000,
        requests: [
          {
            requestId: wire('req-del-a2'),
            model: 'claude-opus-4-6',
            type: 'main',
            startedAt: '2026-11-20T14:14:55.000Z',
            durationMs: 5_000,
            usage: { inputTokens: 2_000, outputTokens: 1_000 },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    resA2.assertStatus(201)

    await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: true,
    })

    // Delete Device A1 -> Device A2's tokens (3000) and opus turn_model_rollup must remain; sonnet must vanish
    const delA1 = await telemetryStore.deleteByDevice(deviceA1Id)
    assert.equal(delA1.deletedTurns, 1)
    assert.equal(delA1.deletedRequests, 1)

    // Immediately after deleteByDevice, device_id rows for A1 are already gone AND dirty bucket is queued
    const dirtyAfterA1 = await db.from('telemetry_dirty_buckets').where('owner_user_id', userA.id)
    assert.lengthOf(dirtyAfterA1, 1)

    await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: true,
    })

    const turn1dAfterA1 = await db.from('telemetry_turn_rollup_1d').where('owner_user_id', userA.id)
    assert.lengthOf(turn1dAfterA1, 1)
    assert.equal(turn1dAfterA1[0].device_id, deviceA2Id)
    assert.equal(Number(turn1dAfterA1[0].total_tokens), 3_000)

    const model1dAfterA1 = await db
      .from('telemetry_turn_model_rollup_1d')
      .where('owner_user_id', userA.id)
      .where('dim_kind', 'model')
    assert.lengthOf(model1dAfterA1, 1)
    assert.equal(model1dAfterA1[0].dim_key, 'claude-opus-4-6')
    assert.equal(Number(model1dAfterA1[0].turn_count), 1)

    // Now delete User A's ONLY remaining device (Device A2) -> all 6 rollup tables for User A must zero out completely!
    const delA2 = await telemetryStore.deleteByDevice(deviceA2Id)
    assert.equal(delA2.deletedTurns, 1)
    assert.equal(delA2.deletedRequests, 1)

    await telemetryStore.flushDirtyRollups({
      ownerUserId: userA.id,
      bypassQuietPeriod: true,
    })

    for (const table of [
      'telemetry_turn_rollup_1h',
      'telemetry_turn_rollup_1d',
      'telemetry_request_rollup_1h',
      'telemetry_request_rollup_1d',
      'telemetry_turn_model_rollup_1h',
      'telemetry_turn_model_rollup_1d',
      'telemetry_dirty_buckets',
    ] as const) {
      const remaining = await db.from(table).where('owner_user_id', userA.id)
      assert.lengthOf(remaining, 0, `Expected 0 rows in ${table} after deleting last device`)
    }
  })

  test('5. repricing & rollup-backfill commands update raw cost_nano_usd, parent turn sums, and 1h/1d rollups', async ({
    client,
    assert,
  }) => {
    const telemetryStore = await app.container.make(TelemetryStoreContract)
    const pricingService = await app.container.make(ModelPricingService)
    const sessionId = `sess-reprice-${suffix}`

    // Ingest a turn with 2 requests (claude-sonnet-4-6 + claude-haiku-4-5)
    const ingestRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(sessionId),
        turnId: wire('turn-reprice-1'),
        harness: 'claude-code',
        startedAt: '2026-11-22T16:00:00.000Z',
        endedAt: '2026-11-22T16:00:10.000Z',
        durationMs: 10_000,
        requests: [
          {
            requestId: wire('rep-sonnet'),
            sequence: 0,
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            type: 'main',
            startedAt: '2026-11-22T16:00:00.000Z',
            durationMs: 6_000,
            usage: {
              inputTokens: 10_000,
              outputTokens: 2_000,
              cacheReadTokens: 20_000,
              cacheWriteTiers: [{ ttlSeconds: 3600, tokens: 1_000 }],
            },
          },
          {
            requestId: wire('rep-haiku'),
            sequence: 1,
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            type: 'subagent',
            startedAt: '2026-11-22T16:00:06.000Z',
            durationMs: 4_000,
            usage: {
              inputTokens: 5_000,
              outputTokens: 1_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    ingestRes.assertStatus(201)

    const expectedSonnet = pricingService.estimateUsageCostNano('claude-sonnet-4-6', {
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 1_000,
      cacheWriteByTtl: { '3600': 1_000 },
    })
    const expectedHaiku = pricingService.estimateUsageCostNano('claude-haiku-4-5', {
      inputTokens: 5_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteByTtl: {},
    })
    const expectedTotalCost = expectedSonnet.costNanoUsd + expectedHaiku.costNanoUsd
    const expectedTotalSavings =
      expectedSonnet.cacheSavingsNanoUsd + expectedHaiku.cacheSavingsNanoUsd

    // Simulate historical rows ingested before sonnet pricing existed (set sonnet cost & savings to 0)
    await db
      .from('telemetry_requests')
      .where('device_id', deviceA1Id)
      .where('session_id', uuid(sessionId))
      .where('request_id', uuid('rep-sonnet'))
      .update({ cost_nano_usd: 0, cache_savings_nano_usd: 0 })
    await db
      .from('telemetry_turns')
      .where('device_id', deviceA1Id)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid('turn-reprice-1'))
      .update({
        cost_nano_usd: expectedHaiku.costNanoUsd,
        cache_savings_nano_usd: 0,
      })

    // Build rollups via `telemetry:rollup-backfill` first so rollups hold the stale pre-reprice cost
    const backfillCmd = await ace.exec('telemetry:rollup-backfill', [
      `--user-id=${userA.id}`,
      '--from=2026-11-22T00:00:00.000Z',
      '--to=2026-11-23T00:00:00.000Z',
    ])
    assert.equal(backfillCmd.exitCode ?? 0, 0)

    const staleTurn1d = await db
      .from('telemetry_turn_rollup_1d')
      .where('owner_user_id', userA.id)
      .first()
    assert.equal(Number(staleTurn1d.cost_nano_usd), expectedHaiku.costNanoUsd)

    // Run `telemetry:reprice --model=claude-sonnet-4` via Ace CLI -> updates sonnet request, re-sums turn (preserving haiku!), and refreshes 1h/1d rollups!
    const repriceCmd = await ace.exec('telemetry:reprice', [
      '--model=claude-sonnet-4',
      '--from=2026-11-22T00:00:00.000Z',
      '--to=2026-11-23T00:00:00.000Z',
    ])
    assert.equal(repriceCmd.exitCode ?? 0, 0)

    const repricedReq = await db
      .from('telemetry_requests')
      .where('device_id', deviceA1Id)
      .where('session_id', uuid(sessionId))
      .where('request_id', uuid('rep-sonnet'))
      .first()
    assert.equal(Number(repricedReq.cost_nano_usd), expectedSonnet.costNanoUsd)
    assert.equal(Number(repricedReq.cache_savings_nano_usd), expectedSonnet.cacheSavingsNanoUsd)

    const repricedTurn = await db
      .from('telemetry_turns')
      .where('device_id', deviceA1Id)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid('turn-reprice-1'))
      .first()
    assert.equal(Number(repricedTurn.cost_nano_usd), expectedTotalCost)
    assert.equal(Number(repricedTurn.cache_savings_nano_usd), expectedTotalSavings)

    for (const table of ['telemetry_turn_rollup_1h', 'telemetry_turn_rollup_1d'] as const) {
      const row = await db.from(table).where('owner_user_id', userA.id).first()
      assert.equal(Number(row.cost_nano_usd), expectedTotalCost)
      assert.equal(Number(row.cache_savings_nano_usd), expectedTotalSavings)
    }

    for (const table of ['telemetry_request_rollup_1h', 'telemetry_request_rollup_1d'] as const) {
      const sonnetRollup = await db
        .from(table)
        .where('owner_user_id', userA.id)
        .where('model', 'claude-sonnet-4-6')
        .first()
      assert.equal(Number(sonnetRollup.cost_nano_usd), expectedSonnet.costNanoUsd)
      assert.equal(Number(sonnetRollup.cache_savings_nano_usd), expectedSonnet.cacheSavingsNanoUsd)
    }

    // Also verify embedded worker start & dispose lifecycle cleanly stops timer
    assert.isFalse(telemetryStore.isEmbeddedRollupWorkerRunning)
    telemetryStore.startEmbeddedRollupWorker({ intervalMs: 60_000 })
    assert.isTrue(telemetryStore.isEmbeddedRollupWorkerRunning)
    await telemetryStore.dispose()
    assert.isFalse(telemetryStore.isEmbeddedRollupWorkerRunning)
  })
})
