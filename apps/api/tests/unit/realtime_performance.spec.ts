import { deflateRawSync } from 'node:zlib'
import { test } from '@japa/runner'
import { diffRealtime } from '@toktaken/shared'
import ModelPricingService from '#services/model_pricing_service'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'
import type {
  RealtimeBucketChange,
  RealtimeMemberLabel,
} from '#telemetry/realtime/realtime_store_contract'

test('realtime synthetic performance and frame-size evidence', ({ assert }) => {
  const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), { sweepIntervalMs: 0 })
  const now = Date.parse('2026-12-29T12:00:00.000Z')
  const members: RealtimeMemberLabel[] = Array.from({ length: 100 }, (_, index) => ({
    userId: index + 1,
    displayName: `U${index + 1}`,
  }))
  global.gc?.()
  const memoryBeforeLoad = process.memoryUsage()
  for (let user = 1; user <= 100; user++) {
    const requests = []
    for (let index = 0; index < 1800; index++) {
      requests.push({
        requestId: `r-${user}-${index}`,
        model: 'gpt-5',
        inputTokens: index % 1000,
        outputTokens: index % 20,
        occurredAt: now - (index % 30) * 60_000,
      })
    }
    store.ingestRealtime(
      { projectId: `p-${user % 10}`, requests },
      {
        deviceId: `d-${user}`,
        ownerUserId: user,
        organizationId: null,
        scopeType: 'personal',
        scopeId: String(user),
        name: `D${user}`,
        kind: 'mac',
      },
      now
    )
  }

  global.gc?.()
  const memoryBeforeView = process.memoryUsage()
  const legacyInitialStarted = performance.now()
  const legacyInitial = store.buildOrganizationSnapshot(members, now)
  const legacyInitialMs = performance.now() - legacyInitialStarted
  const legacyInitialBytes = Buffer.byteLength(
    JSON.stringify({
      type: 'snapshot',
      scope: 'organization',
      organizationId: 1,
      epoch: 1,
      version: 1,
      data: legacyInitial,
    })
  )
  let bucketInitialMs: number | null = null
  let bucketInitialBytes: number | null = null
  let bucketDeflatedBytes = 0
  const bucketStore = store as unknown as {
    buildOrganizationBucketSnapshot?: (
      members: readonly RealtimeMemberLabel[],
      at: number
    ) => { buckets: unknown[]; labels: unknown[] }
    buildOrganizationBucketDelta?: (
      members: readonly RealtimeMemberLabel[],
      changes: readonly RealtimeBucketChange[],
      at: number
    ) => { buckets: unknown[]; labels: unknown[] }
  }
  let bucketInitial: { buckets: unknown[]; labels: unknown[] } | undefined
  if (bucketStore.buildOrganizationBucketSnapshot) {
    const started = performance.now()
    const candidate = bucketStore.buildOrganizationBucketSnapshot(members, now)
    if (candidate.buckets.length > 0) {
      bucketInitial = candidate
      bucketInitialMs = performance.now() - started
      const snapshot = JSON.stringify({
        type: 'minute_snapshot',
        scope: 'organization',
        organizationId: 1,
        epoch: 1,
        version: 1,
        at: now,
        ...bucketInitial,
      })
      bucketInitialBytes = Buffer.byteLength(snapshot)
      bucketDeflatedBytes = deflateRawSync(snapshot, { level: 3 }).length
      assert.isBelow(bucketDeflatedBytes, legacyInitialBytes)
    }
  }

  const device = {
    deviceId: 'd-1',
    ownerUserId: 1,
    organizationId: null,
    scopeType: 'personal' as const,
    scopeId: '1',
    name: 'D1',
    kind: 'mac' as const,
  }
  const update = (projectKey: string, inputTokens: number) =>
    store.ingestRealtime(
      {
        projectId: projectKey,
        requests: [
          {
            requestId: 'r-1-0',
            model: 'gpt-5',
            inputTokens,
            outputTokens: 100,
            occurredAt: now,
          },
        ],
      },
      device,
      now
    )

  const beforeSingleUpdate = legacyInitial
  update('p-single-update', 2100)
  const legacyUpdateStarted = performance.now()
  const afterSingleUpdate = store.buildOrganizationSnapshot(members, now)
  const legacySingleUpdateMs = performance.now() - legacyUpdateStarted
  const legacySingleDelta = diffRealtime(beforeSingleUpdate, afterSingleUpdate)
  const legacySingleBytes = Buffer.byteLength(
    JSON.stringify({
      type: 'delta',
      scope: 'organization',
      organizationId: 1,
      epoch: 1,
      baseVersion: 1,
      version: 2,
      data: legacySingleDelta,
    })
  )
  let bucketSingleUpdateMs: number | null = null
  let bucketSingleBytes: number | null = null
  if (bucketInitial && bucketStore.buildOrganizationBucketDelta) {
    const currentMinute = Math.floor(now / 60_000) * 60_000
    const changes: RealtimeBucketChange[] = [
      {
        ownerUserId: 1,
        minuteBucketMs: currentMinute,
        deviceId: 'd-1',
        projectKey: 'p-1',
      },
      {
        ownerUserId: 1,
        minuteBucketMs: currentMinute,
        deviceId: 'd-1',
        projectKey: 'p-single-update',
      },
    ]
    const started = performance.now()
    const payload = bucketStore.buildOrganizationBucketDelta(members, changes, now)
    bucketSingleUpdateMs = performance.now() - started
    bucketSingleBytes = Buffer.byteLength(
      JSON.stringify({
        type: 'minute_delta',
        scope: 'organization',
        organizationId: 1,
        epoch: 1,
        baseVersion: 1,
        version: 2,
        at: now,
        ...payload,
      })
    )
  }

  for (let index = 0; index < 100; index++) {
    update(index === 99 ? 'p-final-burst' : `p-burst-${index % 5}`, 2200 + index)
  }
  const legacyBurstStarted = performance.now()
  const afterBurst = store.buildOrganizationSnapshot(members, now)
  const legacyContinuousMs = performance.now() - legacyBurstStarted
  const legacyBurstDelta = diffRealtime(afterSingleUpdate, afterBurst)
  const legacyContinuousBytes = Buffer.byteLength(
    JSON.stringify({
      type: 'delta',
      scope: 'organization',
      organizationId: 1,
      epoch: 1,
      baseVersion: 2,
      version: 3,
      data: legacyBurstDelta,
    })
  )
  let bucketContinuousMs: number | null = null
  let bucketContinuousBytes: number | null = null
  if (bucketInitial && bucketStore.buildOrganizationBucketDelta) {
    const currentMinute = Math.floor(now / 60_000) * 60_000
    const changes = [
      'p-single-update',
      'p-burst-0',
      'p-burst-1',
      'p-burst-2',
      'p-burst-3',
      'p-burst-4',
      'p-final-burst',
    ].map((projectKey) => ({
      ownerUserId: 1,
      minuteBucketMs: currentMinute,
      deviceId: 'd-1',
      projectKey,
    })) satisfies RealtimeBucketChange[]
    const started = performance.now()
    const payload = bucketStore.buildOrganizationBucketDelta(members, changes, now)
    bucketContinuousMs = performance.now() - started
    bucketContinuousBytes = Buffer.byteLength(
      JSON.stringify({
        type: 'minute_delta',
        scope: 'organization',
        organizationId: 1,
        epoch: 1,
        baseVersion: 2,
        version: 3,
        at: now,
        ...payload,
      })
    )
  }

  const memoryAfterViews = process.memoryUsage()
  global.gc?.()
  const memoryAfterGc = process.memoryUsage()
  console.info(
    'REALTIME_PERF_EVIDENCE',
    JSON.stringify({
      members: 100,
      requests: 180_000,
      heapBeforeLoad: memoryBeforeLoad.heapUsed,
      heapAfterLoad: memoryBeforeView.heapUsed,
      heapLoadDelta: memoryBeforeView.heapUsed - memoryBeforeLoad.heapUsed,
      legacyInitialMs,
      legacyInitialBytes,
      bucketInitialMs,
      bucketInitialBytes,
      bucketDeflatedBytes,
      legacySingleUpdateMs,
      legacySingleBytes,
      bucketSingleUpdateMs,
      bucketSingleBytes,
      legacyContinuousMs,
      legacyContinuousBytes,
      bucketContinuousMs,
      bucketContinuousBytes,
      heapBeforeView: memoryBeforeView.heapUsed,
      heapAfterViews: memoryAfterViews.heapUsed,
      heapAfterGc: memoryAfterGc.heapUsed,
      rssAfterViews: memoryAfterViews.rss,
      totalTokens: afterBurst.totals.totalTokens,
    })
  )
  assert.equal(afterBurst.totals.requestCount, 180_000)
  store.dispose()
})
