import { test } from '@japa/runner'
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
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import { DateTime } from 'luxon'
import { PublicProfileNotFoundException } from '#exceptions/public_profile_exception'
import type User from '#models/user'
import type UserRepository from '#repositories/user_repository'
import PublicProfileIdCodec from '#services/public_profile_id_codec'
import PublicProfileService from '#services/public_profile_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

class StubTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'postgres'
  lastSummaryQuery: TelemetrySummaryQuery | null = null

  constructor(
    private readonly handlers: {
      summary?: () => TelemetrySummaryMetrics
      timeSeries?: (query: TelemetryTimeSeriesQuery) => TelemetryTimeSeriesPoint[]
      breakdown?: (query: TelemetryBreakdownQuery) => TelemetryBreakdownItem[]
    } = {}
  ) {
    super()
  }

  async ingestTurn(_record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
    return {
      turnId: 'stub',
      sessionId: 'stub-session',
      deviceId: 'stub-device',
      acceptedRequests: 0,
      duplicate: false,
      driver: 'postgres',
    }
  }

  async ingestTurnBatch(
    _records: readonly TelemetryTurnIngestRecord[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    return {
      totalTurns: 0,
      acceptedTurns: 0,
      duplicateTurns: 0,
      acceptedRequests: 0,
      driver: 'postgres',
      results: [],
    }
  }

  async querySummary(query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    this.lastSummaryQuery = query
    return (
      this.handlers.summary?.() ?? {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        eventCount: 0,
        requestCount: 0,
        turnCount: 0,
        errorCount: 0,
        totalCostUsd: 0,
        avgLatencyMs: null,
        avgTtftMs: null,
        totalTurnDurationMs: 0,
        avgTurnDurationMs: null,
        outputTokensPerSec: null,
      }
    )
  }

  async queryTimeSeries(query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    return this.handlers.timeSeries?.(query) ?? []
  }

  async queryBreakdown(query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    return this.handlers.breakdown?.(query) ?? []
  }

  async queryRecentTurns(_query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]> {
    return []
  }

  async queryFilterValues(_query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    return { models: [], harnesses: [], deviceIds: [], requestTypes: [], reasoningEfforts: [] }
  }

  async deleteByDevice(_deviceId: string) {
    return { deletedRequests: 0, deletedTurns: 0 }
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    return { status: 'up', driver: 'postgres', latencyMs: 1 }
  }
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 42,
    displayName: 'Mo Han',
    email: 'secret@example.com',
    phoneNumber: '+8613800000000',
    avatarUrl: 'https://example.com/avatar.png',
    personalSlug: 'mohan',
    isPublic: true,
    initials: 'MH',
    createdAt: DateTime.fromISO('2026-01-15T00:00:00.000Z'),
    ...overrides,
  } as unknown as User
}

test.group('PublicProfileService (unit)', () => {
  const idCodec = new PublicProfileIdCodec('test-public-profile-secret-key-32!')

  test('throws PublicProfileNotFoundException when slug is invalid, username-like, or user is private', async ({
    assert,
  }) => {
    const repo = {
      findPublicById: async () => null,
      updateVisibility: async () => makeUser({ isPublic: false }),
    } as unknown as UserRepository
    const store = new StubTelemetryStore()
    const service = new PublicProfileService(repo, store, idCodec)

    await assert.rejects(() => service.getPublicProfile('mohan'), PublicProfileNotFoundException)
    await assert.rejects(() => service.getPublicProfile('   '), PublicProfileNotFoundException)
    await assert.rejects(
      () => service.getPublicProfile(idCodec.encode(42)),
      PublicProfileNotFoundException
    )
  })

  test('decodes symmetric short ID, aggregates privacy-safe telemetry, requests the low-confidence duration cap, and strips private fields', async ({
    assert,
  }) => {
    const user = makeUser({ id: 42, personalSlug: 'legacy-username-slug' })
    const expectedShortId = idCodec.encode(42)
    const repo = {
      findPublicById: async (userId: number) => (userId === 42 ? user : null),
      updateVisibility: async (_userId: number, isPublic: boolean) => makeUser({ isPublic }),
    } as unknown as UserRepository

    const store = new StubTelemetryStore({
      summary: () => ({
        totalTokens: 1_500_000,
        inputTokens: 200_000,
        outputTokens: 300_000,
        reasoningTokens: 120_000,
        cacheReadTokens: 900_000,
        cacheWriteTokens: 100_000,
        eventCount: 180,
        requestCount: 180,
        turnCount: 45,
        errorCount: 3,
        totalCostUsd: 12.34,
        avgLatencyMs: 2400,
        avgTtftMs: 520,
        totalTurnDurationMs: 3_600_000,
        avgTurnDurationMs: 80_000,
        outputTokensPerSec: 95.4,
      }),
      timeSeries: (query) => [
        {
          bucketStart: query.timeRange.from,
          dimensions: {},
          totalTokens: 500_000,
          inputTokens: 100_000,
          outputTokens: 100_000,
          reasoningTokens: 40_000,
          cacheReadTokens: 250_000,
          cacheWriteTokens: 50_000,
          eventCount: 60,
          requestCount: 60,
          turnCount: 15,
          errorCount: 0,
          totalCostUsd: 4.12,
          avgLatencyMs: 2100,
        },
      ],
      breakdown: (query) => {
        if (query.dimension === 'model') {
          return [
            {
              key: 'claude-sonnet-4-5',
              label: 'claude-sonnet-4-5',
              totalTokens: 1_200_000,
              inputTokens: 150_000,
              outputTokens: 250_000,
              reasoningTokens: 100_000,
              cacheReadTokens: 750_000,
              cacheWriteTokens: 50_000,
              cacheWriteByTtl: {},
              requestCount: 140,
              turnCount: 35,
              errorCount: 1,
              avgLatencyMs: 2300,
              avgTtftMs: 480,
            },
          ]
        }
        if (query.dimension === 'harness') {
          return [
            {
              key: 'claude-code',
              label: 'claude-code',
              totalTokens: 1_500_000,
              inputTokens: 200_000,
              outputTokens: 300_000,
              reasoningTokens: 120_000,
              cacheReadTokens: 900_000,
              cacheWriteTokens: 100_000,
              cacheWriteByTtl: {},
              requestCount: 180,
              turnCount: 45,
              errorCount: 3,
              avgLatencyMs: 2400,
              avgTtftMs: 520,
            },
          ]
        }
        assert.equal(query.dimension, 'reasoningEffort')
        assert.isTrue(query.includeTurnDuration)
        assert.equal(query.maxTurnDurationMs, 1_800_000)
        return [
          {
            key: 'high',
            label: 'high',
            totalTokens: 1_000_000,
            inputTokens: 120_000,
            outputTokens: 200_000,
            reasoningTokens: 90_000,
            cacheReadTokens: 600_000,
            cacheWriteTokens: 80_000,
            cacheWriteByTtl: {},
            requestCount: 100,
            turnCount: 25,
            errorCount: 0,
            avgLatencyMs: 2500,
            avgTtftMs: 500,
            avgTurnDurationMs: 75_000,
          },
        ]
      },
    })

    const service = new PublicProfileService(repo, store, idCodec)
    const response = await service.getPublicProfile(expectedShortId.toUpperCase(), {
      range: 'last_7d',
      tzOffsetMinutes: 480,
    })

    assert.equal(store.lastSummaryQuery?.maxTurnDurationMs, 30 * 60 * 1000)
    assert.deepEqual(store.lastSummaryQuery?.filters, { ownerUserIds: [42] })
    assert.equal(response.range, 'last_7d')
    assert.equal(response.profile.displayName, 'Mo Han')
    assert.equal(response.profile.personalSlug, expectedShortId)
    assert.notEqual(response.profile.personalSlug, 'legacy-username-slug')
    assert.equal(response.summary.totalTokens, 1_500_000)
    assert.equal(response.summary.normalOutputTokens, 180_000)
    assert.equal(response.summary.reasoningTokens, 120_000)
    assert.closeTo(response.summary.reasoningShare, 0.4, 0.0001)
    assert.equal(response.topModel?.key, 'claude-sonnet-4-5')
    assert.equal(response.topHarness?.key, 'claude-code')
    assert.equal(response.trend.length, 7)
    assert.equal(response.heatmap.days.length, 365)
    assert.equal(response.reasoningEfforts[0]?.key, 'high')
    assert.equal(response.reasoningEfforts[0]?.avgTurnDurationMs, 75_000)

    const serialized = JSON.stringify(response)
    assert.notInclude(serialized, 'secret@example.com')
    assert.notInclude(serialized, '+8613800000000')
    assert.notInclude(serialized, 'legacy-username-slug')
    assert.notInclude(serialized, 'estimatedCostUsd')
    assert.notInclude(serialized, 'errorCount')
  })

  test('updates user visibility flag via repository and returns encoded short ID', async ({
    assert,
  }) => {
    const expectedShortId = idCodec.encode(42)
    const repo = {
      findPublicById: async () => null,
      updateVisibility: async (_userId: number, isPublic: boolean) => makeUser({ isPublic }),
    } as unknown as UserRepository
    const service = new PublicProfileService(repo, new StubTelemetryStore(), idCodec)

    const enabled = await service.updateVisibility(42, true)
    assert.deepEqual(enabled, { isPublic: true, personalSlug: expectedShortId })

    const disabled = await service.updateVisibility(42, false)
    assert.deepEqual(disabled, { isPublic: false, personalSlug: expectedShortId })
  })

  test('getOwnSharePreview returns privacy-safe stats even when user is private while getPublicProfile stays 404', async ({
    assert,
  }) => {
    const privateUser = makeUser({ id: 42, isPublic: false, personalSlug: 'legacy-private-slug' })
    const expectedShortId = idCodec.encode(42)
    const repo = {
      findById: async (userId: number) => (userId === 42 ? privateUser : null),
      findPublicById: async () => null,
      updateVisibility: async (_userId: number, isPublic: boolean) => makeUser({ isPublic }),
    } as unknown as UserRepository

    const store = new StubTelemetryStore({
      summary: () => ({
        totalTokens: 250_000,
        inputTokens: 50_000,
        outputTokens: 60_000,
        reasoningTokens: 20_000,
        cacheReadTokens: 120_000,
        cacheWriteTokens: 20_000,
        eventCount: 24,
        requestCount: 24,
        turnCount: 8,
        errorCount: 1,
        totalCostUsd: 3.21,
        avgLatencyMs: 1800,
        avgTtftMs: 400,
        totalTurnDurationMs: 420_000,
        avgTurnDurationMs: 52_500,
        outputTokensPerSec: 88.2,
      }),
    })

    const service = new PublicProfileService(repo, store, idCodec)

    await assert.rejects(
      () => service.getPublicProfile(expectedShortId),
      PublicProfileNotFoundException
    )
    await assert.rejects(() => service.getOwnSharePreview(999), PublicProfileNotFoundException)

    const preview = await service.getOwnSharePreview(42, {
      range: 'last_30d',
      tzOffsetMinutes: 480,
    })

    assert.equal(store.lastSummaryQuery?.maxTurnDurationMs, 30 * 60 * 1000)
    assert.deepEqual(store.lastSummaryQuery?.filters, { ownerUserIds: [42] })
    assert.equal(preview.range, 'last_30d')
    assert.equal(preview.profile.displayName, 'Mo Han')
    assert.equal(preview.profile.personalSlug, expectedShortId)
    assert.equal(preview.summary.totalTokens, 250_000)
    assert.equal(preview.summary.turnCount, 8)
    assert.equal(preview.heatmap.days.length, 365)

    const serialized = JSON.stringify(preview)
    assert.notInclude(serialized, 'secret@example.com')
    assert.notInclude(serialized, '+8613800000000')
    assert.notInclude(serialized, 'legacy-private-slug')
    assert.notInclude(serialized, 'estimatedCostUsd')
    assert.notInclude(serialized, 'errorCount')
  })
})
