import { test } from '@japa/runner'
import type { TelemetryTimeSeriesPoint } from '@toktaken/shared'
import ModelPricingService from '#services/model_pricing_service'
import {
  aggregateRealtimeRankings,
  formatProjectRankingLabel,
  normalizeProjectRankingKey,
} from '#services/realtime_ranking_aggregator'

function makePoint(
  bucketStart: string,
  dims: TelemetryTimeSeriesPoint['dimensions'],
  inputTokens: number,
  outputTokens = 0
): TelemetryTimeSeriesPoint {
  return {
    bucketStart,
    dimensions: dims,
    eventCount: 1,
    requestCount: 1,
    turnCount: 1,
    errorCount: 0,
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: inputTokens + outputTokens,
    totalCostUsd: 0,
    avgLatencyMs: null,
  }
}

test.group('aggregateRealtimeRankings', () => {
  test('computes latest, median, and max per active minute across multi-model rows', ({
    assert,
  }) => {
    const pricing = new ModelPricingService()
    const m1 = '2026-12-25T10:01:00.000Z'
    const m2 = '2026-12-25T10:02:00.000Z'
    const m3 = '2026-12-25T10:05:00.000Z'

    // dev-a:
    //   m1: 100k sonnet ($0.30) + 20k opus ($0.10) => 120k tokens, $0.40
    //   m2: 300k sonnet ($0.90) => 300k tokens, $0.90
    //   m3: 200k sonnet ($0.60) => 200k tokens, $0.60
    //   => latest=200k ($0.60), median=200k ($0.60), max=300k ($0.90), activeMinutes=3
    // dev-b:
    //   m1: 50k sonnet ($0.15)
    //   m2: 150k sonnet ($0.45)
    //   => latest=150k ($0.45), median=100k ($0.30), max=150k ($0.45), activeMinutes=2
    const points: TelemetryTimeSeriesPoint[] = [
      makePoint(m1, { deviceId: 'dev-a', model: 'claude-sonnet-4-6' }, 100_000),
      makePoint(m1, { deviceId: 'dev-a', model: 'claude-opus-4-6' }, 20_000),
      makePoint(m2, { deviceId: 'dev-a', model: 'claude-sonnet-4-6' }, 300_000),
      makePoint(m3, { deviceId: 'dev-a', model: 'claude-sonnet-4-6' }, 200_000),
      makePoint(m1, { deviceId: 'dev-b', model: 'claude-sonnet-4-6' }, 50_000),
      makePoint(m2, { deviceId: 'dev-b', model: 'claude-sonnet-4-6' }, 150_000),
    ]

    const result = aggregateRealtimeRankings({
      points,
      dimension: 'deviceId',
      modelPricingService: pricing,
      resolveLabel: (id) => (id === 'dev-a' ? 'MacBook Pro' : 'Linux Box'),
    })

    assert.lengthOf(result, 2)
    assert.equal(result[0]!.key, 'dev-a')
    assert.equal(result[0]!.label, 'MacBook Pro')
    assert.equal(result[0]!.activeMinutes, 3)
    assert.equal(result[0]!.lastBucketStart, m3)
    assert.equal(result[0]!.latestTokens, 200_000)
    assert.equal(result[0]!.medianTokens, 200_000)
    assert.equal(result[0]!.maxTokens, 300_000)
    assert.closeTo(result[0]!.latestCostUsd, 0.6, 1e-4)
    assert.closeTo(result[0]!.medianCostUsd, 0.6, 1e-4)
    assert.closeTo(result[0]!.maxCostUsd, 0.9, 1e-4)

    assert.equal(result[1]!.key, 'dev-b')
    assert.equal(result[1]!.label, 'Linux Box')
    assert.equal(result[1]!.activeMinutes, 2)
    assert.equal(result[1]!.latestTokens, 150_000)
    assert.equal(result[1]!.medianTokens, 100_000)
    assert.equal(result[1]!.maxTokens, 150_000)
    assert.closeTo(result[1]!.medianCostUsd, 0.3, 1e-4)
  })

  test('normalizes blank and unassigned project keys into one fallback group', ({ assert }) => {
    const pricing = new ModelPricingService()
    const m1 = '2026-12-25T10:01:00.000Z'

    const result = aggregateRealtimeRankings({
      points: [
        makePoint(m1, { projectId: '', model: 'claude-sonnet-4-6' }, 10_000),
        makePoint(m1, { projectId: 'unassigned', model: 'claude-sonnet-4-6' }, 20_000),
      ],
      dimension: 'projectId',
      modelPricingService: pricing,
      normalizeKey: normalizeProjectRankingKey,
      resolveLabel: formatProjectRankingLabel,
    })

    assert.lengthOf(result, 1)
    assert.equal(result[0]!.key, 'unassigned')
    assert.equal(result[0]!.label, '未归类项目')
    assert.equal(result[0]!.latestTokens, 30_000)
  })
})
