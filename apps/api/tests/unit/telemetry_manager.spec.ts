import ProjectRepository from '#repositories/project_repository'
import { wire } from '#tests/helpers/wire'
import { gzipSync } from 'node:zlib'
import { HttpContextFactory } from '@adonisjs/core/factories/http'
import router from '@adonisjs/core/services/router'
import BodyParserMiddleware, { parseTurnBody } from '#middleware/body_parser_middleware'
import { ingestTurnBatchValidator, ingestTurnValidator } from '#validators/telemetry'
import { test } from '@japa/runner'
import type { TelemetryConfig } from '#config/telemetry'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import {
  TelemetryDriverNotFoundException,
  TelemetryPayloadValidationException,
} from '#exceptions/telemetry_exception'
import ModelPricingService from '#services/model_pricing_service'
import TelemetryIngestService from '#services/telemetry_ingest_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'
import TelemetryManager from '#telemetry/telemetry_manager'
import DorisTelemetryStore from '#telemetry/drivers/doris/doris_telemetry_store'
import TelemetryProvider from '#providers/telemetry_provider'
import type {
  HealthDependencyStatus,
  TelemetryBreakdownItem,
  TelemetryBreakdownQuery,
  TelemetryFilterValues,
  TelemetryFilterValuesQuery,
  TelemetryRecentTurnItem,
  TelemetryRecentTurnsQuery,
  TelemetrySummaryMetrics,
  TelemetrySummaryQuery,
  TelemetryTimeSeriesPoint,
  TelemetryTimeSeriesQuery,
  TelemetryTurnBatchIngestResponse,
  TelemetryTurnIngestInput,
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'

class InMemoryTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'memory'
  readonly ingestedTurns: TelemetryTurnIngestRecord[] = []
  readonly #seenKeys = new Set<string>()

  async ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
    const key = `${record.turn.deviceId}:${record.turn.sessionId}:${record.turn.turnId}`
    if (this.#seenKeys.has(key)) {
      return {
        turnId: record.turn.turnId,
        sessionId: record.turn.sessionId,
        deviceId: record.turn.deviceId,
        acceptedRequests: 0,
        duplicate: true,
        driver: this.driverName,
      }
    }

    this.#seenKeys.add(key)
    this.ingestedTurns.push(record)

    return {
      turnId: record.turn.turnId,
      sessionId: record.turn.sessionId,
      deviceId: record.turn.deviceId,
      acceptedRequests: record.requests.length,
      duplicate: false,
      driver: this.driverName,
    }
  }

  async ingestTurnBatch(
    records: readonly TelemetryTurnIngestRecord[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    const results: TelemetryTurnIngestResponse[] = []
    let acceptedTurns = 0
    let duplicateTurns = 0
    let acceptedRequests = 0

    for (const record of records) {
      const res = await this.ingestTurn(record)
      results.push(res)
      if (res.duplicate) {
        duplicateTurns += 1
      } else {
        acceptedTurns += 1
        acceptedRequests += res.acceptedRequests
      }
    }

    return {
      totalTurns: records.length,
      acceptedTurns,
      duplicateTurns,
      acceptedRequests,
      driver: this.driverName,
      results,
    }
  }

  async queryTimeSeries(_query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    return []
  }

  async querySummary(_query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    return {
      eventCount: this.ingestedTurns.length,
      requestCount: this.ingestedTurns.reduce((sum, item) => sum + item.requests.length, 0),
      turnCount: this.ingestedTurns.length,
      errorCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      avgLatencyMs: null,
    }
  }

  async queryBreakdown(_query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    return []
  }

  async queryRecentTurns(_query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]> {
    return []
  }

  async queryFilterValues(_query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    return {
      deviceIds: [],
      harnesses: [],
      models: [],
      requestTypes: [],
      reasoningEfforts: [],
    }
  }

  async deleteByDevice(
    deviceId: string
  ): Promise<{ deletedTurns: number; deletedRequests: number }> {
    let deletedTurns = 0
    let deletedRequests = 0
    for (let i = this.ingestedTurns.length - 1; i >= 0; i--) {
      if (this.ingestedTurns[i]?.turn.deviceId === deviceId) {
        deletedTurns += 1
        deletedRequests += this.ingestedTurns[i]!.requests.length
        this.ingestedTurns.splice(i, 1)
      }
    }
    return { deletedTurns, deletedRequests }
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    return {
      status: 'up',
      driver: this.driverName,
    }
  }
}

const sampleConfig: TelemetryConfig = {
  default: 'postgres',
  realtime: { seedPageSize: 1_000, dashboardMaxBufferedBytes: 1_048_576 },
  drivers: {
    postgres: {
      connection: 'pg',
      turnsTable: 'telemetry_turns',
      requestsTable: 'telemetry_requests',
      enableTimescaleExtensions: true,
    },
    doris: {
      mysqlPort: 9030,
      database: 'toktaken_telemetry',
      turnsTable: 'telemetry_turns',
      requestsTable: 'telemetry_requests',
    },
  },
}

const sampleDeviceContext: AuthenticatedDeviceContext = {
  deviceId: '11111111-2222-4333-8444-555555555555',
  ownerUserId: 12,
  organizationId: null,
  scopeType: 'personal',
  scopeId: '12',
  name: 'Dev MacBook',
  kind: 'mac',
}

test.group('Pluggable TelemetryManager & TelemetryIngestService', () => {
  test('registers built-in postgres and doris drivers and supports runtime extension', async ({
    assert,
  }) => {
    const manager = new TelemetryManager(sampleConfig)

    assert.includeMembers(manager.listRegisteredDrivers(), ['postgres', 'doris'])
    assert.equal(manager.use().driverName, 'postgres')
    assert.equal(manager.use('doris').driverName, 'doris')

    manager.extend('memory', () => new InMemoryTelemetryStore())
    assert.equal(manager.use('memory').driverName, 'memory')
  })

  test('throws TelemetryDriverNotFoundException for unknown drivers', async ({ assert }) => {
    const manager = new TelemetryManager(sampleConfig)

    assert.throws(() => manager.use('clickhouse'), TelemetryDriverNotFoundException)
  })

  test('validates a compressed long turn and counts every request once across batch retries', async ({
    assert,
  }) => {
    const store = new InMemoryTelemetryStore()
    const pricing = new ModelPricingService()
    const realtime = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const service = new TelemetryIngestService(store, pricing, realtime, new ProjectRepository())
    const count = 6000
    const payload = {
      identityVersion: 2,
      sessionId: wire('session'),
      turnId: wire('turn'),
      harness: 'codex-cli',
      endedAt: '2026-12-24T04:00:10.000Z',
      durationMs: 12345,
      requests: Array.from({ length: count }, (_, sequence) => ({
        requestId: wire(`req-${sequence}`),
        sequence,
        model: 'gpt-5',
        type: 'main',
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
    const json = JSON.stringify(payload)
    assert.isAbove(Buffer.byteLength(json), 1024 * 1024)
    const body = gzipSync(json)
    const ctx = new HttpContextFactory().merge({ method: 'POST' }).create()
    router.commit()
    ctx.route = router.findOrFail('ingest.turns.store')
    const req = ctx.request.request
    req.headers = {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(body.length),
    }
    req.push(body)
    req.push(null)
    await new BodyParserMiddleware().handle(ctx, async () => {
      assert.isUndefined(ctx.request.bodyType)
      ctx.authenticatedDevice = sampleDeviceContext
      await parseTurnBody(ctx, async () => {})
    })
    const validated = await ingestTurnValidator.validate(ctx.request.body())
    const response = await service.ingestTurn(validated, sampleDeviceContext)
    assert.equal(response.acceptedRequests, count)
    const retry = await ingestTurnBatchValidator.validate({ turns: [payload] })
    const duplicate = await service.ingestTurnBatch(retry, sampleDeviceContext)
    assert.equal(duplicate.duplicateTurns, 1)
    assert.equal(duplicate.acceptedRequests, 0)
    assert.lengthOf(store.ingestedTurns, 1)
    const { turn, requests } = store.ingestedTurns[0]!
    assert.equal(turn.requestCount, count)
    assert.equal(turn.durationMs, payload.durationMs)
    assert.equal(turn.usage.totalTokens, count * 20)
    assert.equal(turn.usage.reasoningTokens, count)
    assert.equal(requests.at(-1)?.requestId, wire('req-5999'))
    assert.equal(turn.costNanoUsd, requests[0]!.costNanoUsd * count)
  })

  test('normalizes multi-request turn, merges Anthropic TTL tiers, derives cacheWriteTokens, and does not double-count reasoningTokens', async ({
    assert,
  }) => {
    const store = new InMemoryTelemetryStore()
    const pricing = new ModelPricingService()
    const realtimeStore = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const service = new TelemetryIngestService(
      store,
      pricing,
      realtimeStore,
      new ProjectRepository()
    )

    const payload: TelemetryTurnIngestInput = {
      identityVersion: 2,
      sessionId: wire('sess-001'),
      turnId: wire('turn-001'),
      harness: 'claude-code',
      harnessVersion: '2.1.0',
      startedAt: '2026-12-24T12:00:00+08:00',
      endedAt: '2026-12-24T12:00:10+08:00',
      durationMs: 10000,
      requests: [
        {
          requestId: wire('req-main'),
          sequence: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          reasoningEffort: ' HIGH ',
          status: 'ok',
          stopReason: 'tool_use',
          streaming: true,
          startedAt: '2026-12-24T12:00:00+08:00',
          ttftMs: 420,
          durationMs: 4500,
          usage: {
            inputTokens: 1200,
            outputTokens: 600,
            cacheReadTokens: 8000,
            cacheWriteTiers: [
              { ttlSeconds: 300, tokens: 1500 },
              { ttlSeconds: 3600, tokens: 500 },
            ],
            reasoningTokens: 250,
          },
        },
        {
          requestId: wire('req-2'),
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          type: 'subagent',
          subagentRole: 'research',
          reasoningEffort: 'Medium',
          status: 'error',
          errorCode: 'rate_limit',
          httpStatus: 429,
          durationMs: 1200,
          usage: {
            inputTokens: 300,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 400,
            cacheWriteTiers: [{ ttlSeconds: 300, tokens: 300 }],
            reasoningTokens: 0,
          },
        },
      ],
    }

    const response = await service.ingestTurn(payload, sampleDeviceContext)

    assert.equal(response.turnId, wire('turn-001'))
    assert.equal(response.sessionId, wire('sess-001'))
    assert.equal(response.deviceId, sampleDeviceContext.deviceId)
    assert.equal(response.acceptedRequests, 2)
    assert.isFalse(response.duplicate)
    assert.equal(response.driver, 'memory')
    assert.lengthOf(store.ingestedTurns, 1)

    const persisted = store.ingestedTurns[0]!
    assert.equal(persisted.turn.occurredAt, '2026-12-24T04:00:10.000Z')
    assert.equal(persisted.turn.startedAt, '2026-12-24T04:00:00.000Z')
    assert.equal(persisted.turn.requestCount, 2)
    assert.equal(persisted.turn.errorRequestCount, 1)
    assert.equal(persisted.turn.usage.inputTokens, 1500)
    assert.equal(persisted.turn.usage.outputTokens, 700)
    assert.equal(persisted.turn.usage.cacheReadTokens, 8000)
    assert.equal(persisted.turn.usage.cacheWriteTokens, 2400)
    assert.deepEqual(persisted.turn.usage.cacheWriteByTtl, { '300': 1800, '3600': 500 })
    assert.equal(persisted.turn.usage.reasoningTokens, 250)
    // totalTokens = 1500 + 8000 + 2400 + 700 = 12600 (reasoningTokens 250 NOT double-counted)
    assert.equal(persisted.turn.usage.totalTokens, 12600)

    assert.equal(persisted.requests[0]?.reasoningEffort, 'high')
    assert.equal(persisted.requests[0]?.usage.cacheWriteTokens, 2000)
    assert.equal(persisted.requests[0]?.usage.totalTokens, 11800)
    // claude-sonnet-4-6: 1200*3000 + 600*15000 + 8000*300 + 1500*3750 + 500*6000 = 23_625_000 nano-USD
    // savings: 8000 * (3000 - 300) = 21_600_000 nano-USD
    assert.equal(persisted.requests[0]?.costNanoUsd, 23_625_000)
    assert.equal(persisted.requests[0]?.cacheSavingsNanoUsd, 21_600_000)
    assert.equal(persisted.requests[1]?.requestId, wire('req-2'))
    assert.equal(persisted.requests[1]?.sequence, 1)
    assert.equal(persisted.requests[1]?.reasoningEffort, 'medium')
    assert.equal(persisted.requests[1]?.usage.totalTokens, 800)
    // claude-haiku-4-5: 300*1000 + 100*5000 + 400*1250 = 1_300_000 nano-USD
    assert.equal(persisted.requests[1]?.costNanoUsd, 1_300_000)
    assert.equal(persisted.requests[1]?.cacheSavingsNanoUsd, 0)
    assert.equal(persisted.turn.costNanoUsd, 24_925_000)
    assert.equal(persisted.turn.cacheSavingsNanoUsd, 21_600_000)
  })

  test('rejects invalid token accounting, duplicate ttlSeconds, duplicate requestId, and malformed timestamps with 422', async ({
    assert,
  }) => {
    const store = new InMemoryTelemetryStore()
    const pricing = new ModelPricingService()
    const realtimeStore = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const service = new TelemetryIngestService(
      store,
      pricing,
      realtimeStore,
      new ProjectRepository()
    )

    const baseInput = (): TelemetryTurnIngestInput => ({
      identityVersion: 2,
      sessionId: wire('sess-err'),
      turnId: wire('turn-err'),
      harness: 'codex',
      endedAt: '2026-12-24T12:00:00.000Z',
      durationMs: 1000,
      requests: [
        {
          requestId: wire('req-1'),
          model: 'gpt-5',
          type: 'main',
          durationMs: 1000,
          usage: {
            inputTokens: 100,
            outputTokens: 50,
          },
        },
      ],
    })

    // 1. reasoningTokens > outputTokens
    const overReasoning = baseInput()
    overReasoning.requests[0]!.usage.reasoningTokens = 51
    await assert.rejects(
      () => service.ingestTurn(overReasoning, sampleDeviceContext),
      TelemetryPayloadValidationException
    )

    // 2. sum(cacheWriteTiers) > cacheWriteTokens
    const overTierSum = baseInput()
    overTierSum.requests[0]!.usage.cacheWriteTokens = 100
    overTierSum.requests[0]!.usage.cacheWriteTiers = [
      { ttlSeconds: 300, tokens: 80 },
      { ttlSeconds: 3600, tokens: 50 },
    ]
    await assert.rejects(
      () => service.ingestTurn(overTierSum, sampleDeviceContext),
      TelemetryPayloadValidationException
    )

    // 3. duplicate ttlSeconds within a request
    const dupTtl = baseInput()
    dupTtl.requests[0]!.usage.cacheWriteTiers = [
      { ttlSeconds: 300, tokens: 40 },
      { ttlSeconds: 300, tokens: 60 },
    ]
    await assert.rejects(
      () => service.ingestTurn(dupTtl, sampleDeviceContext),
      TelemetryPayloadValidationException
    )

    // 4. duplicate requestId within same turn
    const dupReqId = baseInput()
    dupReqId.requests.push({
      requestId: wire('req-1'),
      model: 'gpt-5',
      type: 'compact',
      durationMs: 200,
      usage: { inputTokens: 10, outputTokens: 5 },
    })
    await assert.rejects(
      () => service.ingestTurn(dupReqId, sampleDeviceContext),
      TelemetryPayloadValidationException
    )

    // 5. malformed timestamp
    const badTimestamp = baseInput()
    badTimestamp.endedAt = 'not-a-timestamp'
    await assert.rejects(
      () => service.ingestTurn(badTimestamp, sampleDeviceContext),
      TelemetryPayloadValidationException
    )
  })

  test('skips realtime sync on duplicate turn replays and rejects missing request IDs', async ({
    assert,
  }) => {
    const store = new InMemoryTelemetryStore()
    const pricing = new ModelPricingService()
    const realtimeStore = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const service = new TelemetryIngestService(
      store,
      pricing,
      realtimeStore,
      new ProjectRepository()
    )

    const nowIso = new Date().toISOString()
    const maxTurnId = wire('turn')
    const firstInput: TelemetryTurnIngestInput = {
      identityVersion: 2,
      sessionId: wire('sess-fallback-id'),
      turnId: maxTurnId,
      harness: 'codex',
      endedAt: nowIso,
      durationMs: 1200,
      requests: [
        {
          model: 'gpt-5',
          type: 'main',
          durationMs: 600,
          usage: { inputTokens: 200, outputTokens: 50 },
        },
        {
          model: 'gpt-5',
          type: 'subagent',
          durationMs: 600,
          usage: { inputTokens: 100, outputTokens: 25 },
        },
      ],
    }

    await assert.rejects(
      () => service.ingestTurn(firstInput, sampleDeviceContext),
      TelemetryPayloadValidationException
    )
    firstInput.requests[0]!.requestId = wire('first')
    firstInput.requests[1]!.requestId = wire('second')
    const firstRes = await service.ingestTurn(firstInput, sampleDeviceContext)
    assert.isFalse(firstRes.duplicate)
    assert.lengthOf(store.ingestedTurns, 1)
    const [req0, req1] = store.ingestedTurns[0]!.requests
    assert.equal(req0!.requestId.length, 32)
    assert.equal(req1!.requestId.length, 32)
    assert.notEqual(req0!.requestId, req1!.requestId)
    assert.equal(req0!.requestId, wire('first'))

    // Deterministic across re-builds
    const rebuilt = service.buildTurnIngestRecord(firstInput, sampleDeviceContext, nowIso)
    assert.equal(rebuilt.requests[0]!.requestId, req0!.requestId)
    assert.equal(rebuilt.requests[1]!.requestId, req1!.requestId)

    // Realtime has initial 375 tokens
    const beforeDup = realtimeStore.buildPersonalSnapshot(sampleDeviceContext.ownerUserId, [])
    assert.equal(beforeDup.totals.totalTokens, 375)

    // Replay same turnId with altered tokens -> store marks duplicate -> realtime MUST NOT mutate
    const tamperedReplay: TelemetryTurnIngestInput = {
      ...firstInput,
      requests: [
        {
          requestId: req0!.requestId,
          model: 'gpt-5',
          type: 'main',
          durationMs: 600,
          usage: { inputTokens: 999_999, outputTokens: 1 },
        },
      ],
    }
    const dupSingle = await service.ingestTurn(tamperedReplay, sampleDeviceContext)
    assert.isTrue(dupSingle.duplicate)
    assert.equal(
      realtimeStore.buildPersonalSnapshot(sampleDeviceContext.ownerUserId, []).totals.totalTokens,
      375
    )

    // Batch with 1 duplicate + 1 fresh turn -> ONLY the fresh turn syncs to realtime
    const freshTurn: TelemetryTurnIngestInput = {
      identityVersion: 2,
      sessionId: wire('sess-fallback-id'),
      turnId: wire('fresh-turn-2'),
      harness: 'codex',
      endedAt: nowIso,
      durationMs: 400,
      requests: [
        {
          requestId: wire('req-fresh-2'),
          model: 'gpt-5',
          type: 'main',
          durationMs: 400,
          usage: { inputTokens: 100, outputTokens: 25 },
        },
      ],
    }
    const batchRes = await service.ingestTurnBatch(
      { turns: [tamperedReplay, freshTurn] },
      sampleDeviceContext
    )
    assert.equal(batchRes.duplicateTurns, 1)
    assert.equal(batchRes.acceptedTurns, 1)
    assert.equal(
      realtimeStore.buildPersonalSnapshot(sampleDeviceContext.ownerUserId, []).totals.totalTokens,
      500
    )

    // Validator enforces safe upper bound on token counts
    await assert.rejects(() =>
      ingestTurnValidator.validate({
        ...freshTurn,
        requests: [
          {
            ...freshTurn.requests[0]!,
            usage: { inputTokens: 10_000_000_001, outputTokens: 1 },
          },
        ],
      })
    )
  })

  test('TelemetryProvider.boot fails fast when unimplemented DorisTelemetryStore skeleton is selected outside tests', async ({
    assert,
  }) => {
    const dorisStore = new DorisTelemetryStore(sampleConfig.drivers.doris)
    const fakeApp = (inTest: boolean) =>
      ({
        inTest,
        getEnvironment: () => 'web',
        container: {
          make: async () => dorisStore,
        },
      }) as never

    const prodProvider = new TelemetryProvider(fakeApp(false))
    await assert.rejects(
      () => prodProvider.boot(),
      /TELEMETRY_STORE_DRIVER="doris" resolves to the unimplemented DorisTelemetryStore skeleton/
    )

    const testProvider = new TelemetryProvider(fakeApp(true))
    await assert.doesNotReject(() => testProvider.boot())
  })
})
