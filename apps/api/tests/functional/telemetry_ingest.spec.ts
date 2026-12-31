import { wire, type TurnFixture, uuid } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type { TelemetryTurnBatchIngestResponse } from '@toktaken/shared'
import User from '#models/user'
import DeviceService from '#services/device_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

test.group('POST /api/v1/ingest/turns (PostgreSQL functional)', (group) => {
  let testUser: User
  let activeDeviceId: string
  let activeDeviceKey: string
  let revokedDeviceId: string
  let revokedDeviceKey: string

  group.setup(async () => {
    const uniqueSuffix = randomUUID().slice(0, 8)
    testUser = await User.create({
      displayName: `Telemetry Test User ${uniqueSuffix}`,
      email: `telemetry-${uniqueSuffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `telemetry-${uniqueSuffix}`,
    })

    const deviceService = await app.container.make(DeviceService)

    const activeCreated = await deviceService.createDevice(testUser.id, {
      name: 'Functional Test Mac',
      kind: 'mac',
    })
    activeDeviceId = activeCreated.device.id
    activeDeviceKey = activeCreated.deviceKey

    const revokedCreated = await deviceService.createDevice(testUser.id, {
      name: 'Revoked Test Server',
      kind: 'server',
    })
    revokedDeviceId = revokedCreated.device.id
    revokedDeviceKey = revokedCreated.deviceKey
    await deviceService.revokeDevice(testUser.id, revokedDeviceId)
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: [activeDeviceId, revokedDeviceId],
      userIds: [testUser?.id],
    })
    if (testUser) {
      await testUser.delete()
    }
  })

  test('ingests a multi-request turn with Anthropic TTL cache tiers and reasoningEffort, and is idempotent on retry', async ({
    client,
    assert,
  }) => {
    const sessionId = `sess-fn-${randomUUID().slice(0, 8)}`
    const turnId = `turn-fn-${randomUUID().slice(0, 8)}`

    const turnPayload: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(sessionId),
      turnId: wire(turnId),
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      projectId: wire('toktaken-api'),
      status: 'completed',
      startedAt: '2026-12-24T10:00:00.000Z',
      endedAt: '2026-12-24T10:00:12.500Z',
      durationMs: 12500,
      tags: { source: 'functional-test' },
      requests: [
        {
          requestId: wire('req-main-1'),
          sequence: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          reasoningEffort: 'High',
          status: 'ok',
          stopReason: 'tool_use',
          streaming: true,
          startedAt: '2026-12-24T10:00:00.000Z',
          ttftMs: 380,
          durationMs: 5200,
          usage: {
            inputTokens: 1500,
            outputTokens: 900,
            cacheReadTokens: 12000,
            cacheWriteTiers: [
              { ttlSeconds: 300, tokens: 2000 },
              { ttlSeconds: 3600, tokens: 1000 },
            ],
            reasoningTokens: 400,
          },
          tags: { agent: 'plan' },
        },
        {
          requestId: wire('req-sub-2'),
          sequence: 1,
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          type: 'subagent',
          subagentRole: 'explorer',
          reasoningEffort: 'low',
          status: 'ok',
          stopReason: 'end_turn',
          streaming: true,
          startedAt: '2026-12-24T10:00:05.500Z',
          ttftMs: 210,
          durationMs: 3100,
          usage: {
            inputTokens: 600,
            outputTokens: 350,
            cacheReadTokens: 4000,
            cacheWriteTiers: [{ ttlSeconds: 300, tokens: 500 }],
            reasoningTokens: 50,
          },
        },
        {
          requestId: wire('req-compact-3'),
          sequence: 2,
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          type: 'compact',
          reasoningEffort: 'NONE',
          status: 'ok',
          stopReason: 'end_turn',
          streaming: false,
          startedAt: '2026-12-24T10:00:09.000Z',
          ttftMs: null,
          durationMs: 1400,
          usage: {
            inputTokens: 400,
            outputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
        },
      ],
    }

    const firstResponse = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json(turnPayload)

    firstResponse.assertStatus(201)
    firstResponse.assertBodyContains({
      data: {
        turnId: wire(turnId),
        sessionId: wire(sessionId),
        deviceId: activeDeviceId,
        acceptedRequests: 3,
        duplicate: false,
        driver: 'postgres',
      },
    })

    // Verify exact persisted rows directly in PostgreSQL
    const turnRows = await db
      .from('telemetry_turns')
      .where('device_id', activeDeviceId)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid(turnId))

    assert.lengthOf(turnRows, 1)
    const turnRow = turnRows[0]
    assert.equal(Number(turnRow.owner_user_id), testUser.id)
    assert.notProperty(turnRow, 'scope_type')
    assert.notProperty(turnRow, 'scope_id')
    assert.equal(Number(turnRow.request_count), 3)
    assert.equal(Number(turnRow.error_request_count), 0)
    assert.equal(Number(turnRow.input_tokens), 2500)
    assert.equal(Number(turnRow.output_tokens), 1450)
    assert.equal(Number(turnRow.cache_read_tokens), 16000)
    assert.equal(Number(turnRow.cache_write_tokens), 3500)
    assert.equal(Number(turnRow.reasoning_tokens), 450)
    // 2500 + 16000 + 3500 + 1450 = 23450
    assert.equal(Number(turnRow.total_tokens), 23450)
    assert.equal(Number(turnRow.cost_nano_usd), 39_875_000)
    assert.equal(Number(turnRow.cache_savings_nano_usd), 36_000_000)
    assert.deepEqual(turnRow.cache_write_by_ttl, { '300': 2500, '3600': 1000 })
    assert.deepEqual(turnRow.tags, { source: 'functional-test' })

    const requestRows = await db
      .from('telemetry_requests')
      .where('device_id', activeDeviceId)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid(turnId))
      .orderBy('sequence', 'asc')

    assert.lengthOf(requestRows, 3)
    assert.equal(requestRows[0].request_id, uuid('req-main-1'))
    assert.equal(requestRows[0].request_type, 'main')
    assert.equal(requestRows[0].reasoning_effort, 'high')
    assert.equal(Number(requestRows[0].ttft_ms), 380)
    assert.equal(Number(requestRows[0].duration_ms), 5200)
    assert.equal(Number(requestRows[0].cost_nano_usd), 35_100_000)
    assert.equal(Number(requestRows[0].cache_savings_nano_usd), 32_400_000)
    assert.deepEqual(requestRows[0].cache_write_by_ttl, { '300': 2000, '3600': 1000 })

    assert.equal(requestRows[1].request_id, uuid('req-sub-2'))
    assert.equal(requestRows[1].request_type, 'subagent')
    assert.equal(requestRows[1].subagent_role, 'explorer')
    assert.equal(requestRows[1].reasoning_effort, 'low')
    assert.equal(Number(requestRows[1].cost_nano_usd), 3_375_000)
    assert.equal(Number(requestRows[1].cache_savings_nano_usd), 3_600_000)
    assert.deepEqual(requestRows[1].cache_write_by_ttl, { '300': 500 })

    assert.equal(requestRows[2].request_id, uuid('req-compact-3'))
    assert.equal(requestRows[2].request_type, 'compact')
    assert.equal(requestRows[2].reasoning_effort, 'none')
    assert.isNull(requestRows[2].ttft_ms)
    assert.equal(Number(requestRows[2].cost_nano_usd), 1_400_000)
    assert.equal(Number(requestRows[2].cache_savings_nano_usd), 0)
    assert.deepEqual(requestRows[2].cache_write_by_ttl, {})

    // Retry the exact same turn -> idempotent 200 duplicate: true
    const retryResponse = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json(turnPayload)

    retryResponse.assertStatus(200)
    retryResponse.assertBodyContains({
      data: {
        turnId: wire(turnId),
        sessionId: wire(sessionId),
        deviceId: activeDeviceId,
        acceptedRequests: 0,
        duplicate: true,
        driver: 'postgres',
      },
    })

    const turnCountAfterRetry = await db
      .from('telemetry_turns')
      .where('device_id', activeDeviceId)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid(turnId))
      .count('* as total')
    const reqCountAfterRetry = await db
      .from('telemetry_requests')
      .where('device_id', activeDeviceId)
      .where('session_id', uuid(sessionId))
      .where('turn_id', uuid(turnId))
      .count('* as total')

    assert.equal(Number(turnCountAfterRetry[0].total), 1)
    assert.equal(Number(reqCountAfterRetry[0].total), 3)
  })

  test('rejects missing, invalid, and revoked device keys with 401 E_INVALID_DEVICE_KEY', async ({
    client,
  }) => {
    const minimalPayload: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire('sess-unauth'),
      turnId: wire('turn-unauth'),
      harness: 'claude-code',
      endedAt: '2026-12-24T10:00:00.000Z',
      durationMs: 1000,
      requests: [
        {
          requestId: wire('fixture-9281'),
          model: 'claude-sonnet-4-6',
          type: 'main',
          durationMs: 1000,
          usage: { inputTokens: 10, outputTokens: 10 },
        },
      ],
    }

    const missingKey = await client.post('/api/v1/ingest/turns').json(minimalPayload)
    missingKey.assertStatus(401)
    missingKey.assertBodyContains({ error: { code: 'E_INVALID_DEVICE_KEY' } })

    const invalidKey = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', 'Bearer tt_dev_invalid_secret_key_0000000000000000000000')
      .json(minimalPayload)
    invalidKey.assertStatus(401)
    invalidKey.assertBodyContains({ error: { code: 'E_INVALID_DEVICE_KEY' } })

    const revokedKey = await client
      .post('/api/v1/ingest/turns')
      .header('X-TokTaken-Device-Key', revokedDeviceKey)
      .json(minimalPayload)
    revokedKey.assertStatus(401)
    revokedKey.assertBodyContains({ error: { code: 'E_INVALID_DEVICE_KEY' } })
  })

  test('rejects invalid token accounting payloads with 422 E_INVALID_TELEMETRY_PAYLOAD', async ({
    client,
  }) => {
    const overReasoning = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire('sess-invalid-1'),
        turnId: wire('turn-invalid-1'),
        harness: 'claude-code',
        endedAt: '2026-12-24T10:00:00.000Z',
        durationMs: 500,
        requests: [
          {
            requestId: wire('fixture-10705'),
            model: 'claude-sonnet-4-6',
            type: 'main',
            durationMs: 500,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 75,
            },
          },
        ],
      })

    overReasoning.assertStatus(422)
    overReasoning.assertBodyContains({ error: { code: 'E_INVALID_TELEMETRY_PAYLOAD' } })

    const overTierSum = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire('sess-invalid-2'),
        turnId: wire('turn-invalid-2'),
        harness: 'claude-code',
        endedAt: '2026-12-24T10:00:00.000Z',
        durationMs: 500,
        requests: [
          {
            requestId: wire('fixture-11447'),
            model: 'claude-sonnet-4-6',
            type: 'main',
            durationMs: 500,
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              cacheWriteTokens: 200,
              cacheWriteTiers: [
                { ttlSeconds: 300, tokens: 150 },
                { ttlSeconds: 3600, tokens: 100 },
              ],
            },
          },
        ],
      })

    overTierSum.assertStatus(422)
    overTierSum.assertBodyContains({ error: { code: 'E_INVALID_TELEMETRY_PAYLOAD' } })
  })

  test('POST /api/v1/ingest/turns/batch ingests multiple turns atomically, handles mixed new + duplicate turns, and materializes cost in analytical queries', async ({
    client,
    assert,
  }) => {
    const sessionId = `sess-batch-${randomUUID().slice(0, 8)}`
    const turnA: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(sessionId),
      turnId: wire('turn-batch-a'),
      harness: 'claude-code',
      projectId: wire('toktaken-batch'),
      startedAt: '2026-12-25T08:00:00.000Z',
      endedAt: '2026-12-25T08:00:05.000Z',
      durationMs: 5000,
      requests: [
        {
          requestId: wire('req-a-1'),
          model: 'claude-sonnet-4-6',
          type: 'main',
          startedAt: '2026-12-25T08:00:00.000Z',
          durationMs: 5000,
          // input 100k ($0.30) + output 20k ($0.30) + cacheRead 100k ($0.03, savings $0.27) = $0.63
          usage: {
            inputTokens: 100_000,
            outputTokens: 20_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 0,
          },
        },
      ],
    }

    const turnB: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(sessionId),
      turnId: wire('turn-batch-b'),
      harness: 'codex',
      projectId: wire('toktaken-batch'),
      startedAt: '2026-12-25T09:00:00.000Z',
      endedAt: '2026-12-25T09:00:04.000Z',
      durationMs: 4000,
      requests: [
        {
          requestId: wire('req-b-1'),
          model: 'claude-opus-4-6',
          type: 'main',
          startedAt: '2026-12-25T09:00:00.000Z',
          durationMs: 2500,
          // input 100k ($0.50) + output 10k ($0.25) + cacheRead 100k ($0.05, savings $0.45) = $0.80
          usage: {
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 0,
          },
        },
        {
          requestId: wire('req-b-2'),
          model: 'claude-haiku-4-5',
          type: 'subagent',
          startedAt: '2026-12-25T09:00:02.500Z',
          durationMs: 1500,
          // input 50k ($0.05) + output 10k ($0.05) = $0.10, savings $0.00
          usage: {
            inputTokens: 50_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      ],
    }

    // Pre-ingest turnA via single-turn endpoint so the batch contains:
    // [0] turnA (already in DB -> duplicate)
    // [1] turnB (new -> accepted, 2 requests)
    // [2] turnB again (in-batch duplicate -> duplicate, 0 requests)
    const preIngest = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json(turnA)
    preIngest.assertStatus(201)

    const batchRes = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json({ turns: [turnA, turnB, turnB] })

    batchRes.assertStatus(201)
    const batchData = unwrapData<TelemetryTurnBatchIngestResponse>(batchRes.body())

    assert.equal(batchData.totalTurns, 3)
    assert.equal(batchData.acceptedTurns, 1)
    assert.equal(batchData.duplicateTurns, 2)
    assert.equal(batchData.acceptedRequests, 2)
    assert.equal(batchData.driver, 'postgres')
    assert.deepEqual(
      batchData.results.map((r) => ({
        turnId: r.turnId,
        acceptedRequests: r.acceptedRequests,
        duplicate: r.duplicate,
      })),
      [
        { turnId: wire('turn-batch-a'), acceptedRequests: 0, duplicate: true },
        { turnId: wire('turn-batch-b'), acceptedRequests: 2, duplicate: false },
        { turnId: wire('turn-batch-b'), acceptedRequests: 0, duplicate: true },
      ]
    )

    // Re-posting the batch when all turns already exist returns HTTP 200
    const allDupRes = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json({ turns: [turnA, turnB] })

    allDupRes.assertStatus(200)
    allDupRes.assertBodyContains({
      data: {
        totalTurns: 2,
        acceptedTurns: 0,
        duplicateTurns: 2,
        acceptedRequests: 0,
      },
    })

    // Verify querySummary, queryBreakdown, and queryTimeSeries return materialized totalCostUsd & cacheSavingsUsd
    const telemetryStore = await app.container.make(TelemetryStoreContract)
    const timeRange = {
      from: '2026-12-25T07:00:00.000Z',
      to: '2026-12-25T11:00:00.000Z',
    }
    const filters = {
      ownerUserIds: [testUser.id],
      sessionIds: [wire(sessionId)],
    }

    const [summary, modelBreakdown, hourlySeries] = await Promise.all([
      telemetryStore.querySummary({ timeRange, filters }),
      telemetryStore.queryBreakdown({ timeRange, dimension: 'model', filters }),
      telemetryStore.queryTimeSeries({ timeRange, bucket: '1h', filters }),
    ])

    // Total cost = $0.63 + $0.80 + $0.10 = $1.53; Total cache savings = $0.27 + $0.45 = $0.72
    assert.equal(summary.turnCount, 2)
    assert.equal(summary.requestCount, 3)
    assert.equal(summary.totalCostUsd, 1.53)
    assert.equal(summary.cacheSavingsUsd, 0.72)

    const byModel = new Map(modelBreakdown.map((item) => [item.key, item]))
    assert.equal(byModel.get('claude-sonnet-4-6')?.totalCostUsd, 0.63)
    assert.equal(byModel.get('claude-sonnet-4-6')?.cacheSavingsUsd, 0.27)
    assert.equal(byModel.get('claude-opus-4-6')?.totalCostUsd, 0.8)
    assert.equal(byModel.get('claude-opus-4-6')?.cacheSavingsUsd, 0.45)
    assert.equal(byModel.get('claude-haiku-4-5')?.totalCostUsd, 0.1)
    assert.equal(byModel.get('claude-haiku-4-5')?.cacheSavingsUsd, 0)

    assert.lengthOf(hourlySeries, 2)
    assert.equal(hourlySeries[0]?.bucketStart, '2026-12-25T08:00:00.000Z')
    assert.equal(hourlySeries[0]?.totalCostUsd, 0.63)
    assert.equal(hourlySeries[0]?.cacheSavingsUsd, 0.27)
    assert.equal(hourlySeries[1]?.bucketStart, '2026-12-25T09:00:00.000Z')
    assert.equal(hourlySeries[1]?.totalCostUsd, 0.9)
    assert.equal(hourlySeries[1]?.cacheSavingsUsd, 0.45)
  })

  test('persists a long Codex turn in one transaction without duplicating usage on replay', async ({
    client,
    assert,
  }) => {
    const sessionId = randomUUID()
    const count = 6000
    const turn = {
      identityVersion: 2 as const,
      sessionId: wire(sessionId),
      turnId: wire('long'),
      harness: 'codex-cli',
      endedAt: '2026-12-24T04:00:10.000Z',
      durationMs: 12345,
      requests: Array.from({ length: count }, (_, sequence) => ({
        requestId: wire(`request-${sequence}`),
        sequence,
        model: 'gpt-5',
        type: 'main' as const,
        durationMs: 10,
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 8,
          reasoningTokens: 1,
          cacheWriteTokens: 0,
        },
      })),
    }
    assert.isAbove(Buffer.byteLength(JSON.stringify(turn)), 1024 * 1024)
    const batch = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json({ turns: [turn] })
    batch.assertStatus(201)
    batch.assertBodyContains({ data: { acceptedTurns: 1, acceptedRequests: count } })
    const retry = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${activeDeviceKey}`)
      .json(turn)
    retry.assertStatus(200)
    retry.assertBodyContains({ data: { duplicate: true, acceptedRequests: 0 } })
    const scope = { device_id: activeDeviceId, session_id: uuid(sessionId) }
    const rows = await db.from('telemetry_turns').where(scope)
    assert.lengthOf(rows, 1)
    assert.equal(Number(rows[0].request_count), count)
    assert.equal(Number(rows[0].total_tokens), count * 20)
    assert.equal(Number(rows[0].duration_ms), turn.durationMs)
    const totals = await db
      .from('telemetry_requests')
      .where(scope)
      .count('* as requests')
      .sum('total_tokens as tokens')
      .first()
    assert.equal(Number(totals.requests), count)
    assert.equal(Number(totals.tokens), count * 20)
  }).timeout(30000)
})
