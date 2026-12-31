import { wire } from '#tests/helpers/wire'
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
import { nanoUsdToUsd } from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import ModelPricingService from '#services/model_pricing_service'
import {
  TelemetryStoreContract,
  type RealtimeSeedCursor,
  type RealtimeSeedQueryOptions,
  type RealtimeSeedRecord,
} from '#telemetry/contracts/telemetry_store_contract'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'
import type { RealtimeBucketChange } from '#telemetry/realtime/realtime_store_contract'
import {
  formatProjectRankingLabel,
  normalizeProjectRankingKey,
} from '#services/realtime_ranking_aggregator'

const MINUTE_MS = 60_000

function makeDevice(
  deviceId: string,
  ownerUserId: number,
  name = 'Test Mac'
): AuthenticatedDeviceContext {
  return {
    deviceId,
    ownerUserId,
    organizationId: null,
    scopeType: 'personal',
    scopeId: String(ownerUserId),
    name,
    kind: 'mac',
  }
}

class SeedableTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'memory'
  seedQueryCalls = 0
  lastSinceIso: string | null = null
  seeds: RealtimeSeedRecord[] = []

  override async queryRecentRealtimeSeeds(sinceIso: string): Promise<RealtimeSeedRecord[]> {
    this.seedQueryCalls += 1
    this.lastSinceIso = sinceIso
    return this.seeds
  }

  async ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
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
    return {
      totalTurns: records.length,
      acceptedTurns: records.length,
      duplicateTurns: 0,
      acceptedRequests: 0,
      driver: this.driverName,
      results: [],
    }
  }

  async queryTimeSeries(_query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    return []
  }

  async querySummary(_query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    return {
      eventCount: 0,
      requestCount: 0,
      turnCount: 0,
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

  async deleteByDevice(): Promise<{ deletedTurns: number; deletedRequests: number }> {
    return { deletedTurns: 0, deletedRequests: 0 }
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    return { status: 'up', driver: this.driverName }
  }
}

interface ReferenceRequest {
  deviceId: string
  ownerUserId: number
  requestId: string
  occurredAtMs: number
  projectKey: string
  totalTokens: number
  costNanoUsd: number
  authoritative: boolean
}

function buildReferenceSnapshot(
  entries: Iterable<ReferenceRequest>,
  userIds: readonly number[],
  mode: 'personal' | 'organization',
  nowMs: number,
  deviceNames: ReadonlyMap<string, string>,
  memberNames: ReadonlyMap<number, string>
) {
  const minuteStart = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS
  const from = minuteStart - 29 * MINUTE_MS
  const all = [...entries].filter(
    (entry) =>
      userIds.includes(entry.ownerUserId) &&
      entry.occurredAtMs >= from &&
      entry.occurredAtMs < minuteStart + MINUTE_MS
  )
  const minute = new Map<number, { tokens: number; cost: number; requests: number }>()
  const primary = new Map<string, Map<number, { tokens: number; cost: number }>>()
  const projects = new Map<string, Map<number, { tokens: number; cost: number }>>()
  for (const entry of all) {
    const bucket = Math.floor(entry.occurredAtMs / MINUTE_MS) * MINUTE_MS
    const total = minute.get(bucket) ?? { tokens: 0, cost: 0, requests: 0 }
    total.tokens += entry.totalTokens
    total.cost += entry.costNanoUsd
    total.requests++
    minute.set(bucket, total)
    const key = mode === 'personal' ? entry.deviceId : String(entry.ownerUserId)
    const primaryByMinute = primary.get(key) ?? new Map()
    const primaryAcc = primaryByMinute.get(bucket) ?? { tokens: 0, cost: 0 }
    primaryAcc.tokens += entry.totalTokens
    primaryAcc.cost += entry.costNanoUsd
    primaryByMinute.set(bucket, primaryAcc)
    primary.set(key, primaryByMinute)
    if (mode === 'personal') {
      const projectByMinute = projects.get(entry.projectKey) ?? new Map()
      const projectAcc = projectByMinute.get(bucket) ?? { tokens: 0, cost: 0 }
      projectAcc.tokens += entry.totalTokens
      projectAcc.cost += entry.costNanoUsd
      projectByMinute.set(bucket, projectAcc)
      projects.set(entry.projectKey, projectByMinute)
    }
  }
  const rankings = (
    source: Map<string, Map<number, { tokens: number; cost: number }>>,
    label: (key: string) => string
  ) => {
    const rows = []
    for (const [key, byMinute] of source) {
      const ordered = [...byMinute.entries()]
        .filter(([, acc]) => acc.tokens > 0)
        .sort((a, b) => a[0] - b[0])
      if (!ordered.length) continue
      const tokens = ordered.map(([, acc]) => acc.tokens)
      const costs = ordered.map(([, acc]) => nanoUsdToUsd(acc.cost))
      const median = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b)
        const mid = Math.floor(sorted.length / 2)
        return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
      }
      rows.push({
        key,
        label: label(key),
        activeMinutes: ordered.length,
        lastBucketStart: new Date(ordered.at(-1)![0]).toISOString(),
        latestTokens: tokens.at(-1)!,
        medianTokens: Math.round(median(tokens)),
        maxTokens: Math.max(...tokens),
        latestCostUsd: Math.round(costs.at(-1)! * 10_000) / 10_000,
        medianCostUsd: Math.round(median(costs) * 10_000) / 10_000,
        maxCostUsd: Math.round(Math.max(...costs) * 10_000) / 10_000,
      })
    }
    return rows.sort(
      (a, b) =>
        b.latestTokens - a.latestTokens ||
        b.lastBucketStart.localeCompare(a.lastBucketStart) ||
        a.label.localeCompare(b.label)
    )
  }
  const points = Array.from({ length: 30 }, (_, index) => {
    const bucketStart = from + index * MINUTE_MS
    const acc = minute.get(bucketStart)
    return {
      bucketStart: new Date(bucketStart).toISOString(),
      totalTokens: acc?.tokens ?? 0,
      estimatedCostUsd: nanoUsdToUsd(acc?.cost ?? 0),
      turnCount: 0,
      requestCount: acc?.requests ?? 0,
    }
  })
  const totalTokens = all.reduce((sum, entry) => sum + entry.totalTokens, 0)
  const totalCost = all.reduce((sum, entry) => sum + entry.costNanoUsd, 0)
  const response = {
    generatedAt: new Date(nowMs).toISOString(),
    windowMinutes: 30,
    points,
    totals: {
      totalTokens,
      estimatedCostUsd: nanoUsdToUsd(totalCost),
      turnCount: 0,
      requestCount: all.length,
    },
    rankings:
      mode === 'personal'
        ? {
            devices: rankings(primary, (key) => deviceNames.get(key) ?? key.slice(0, 8)),
            projects: rankings(projects, (key) => formatProjectRankingLabel(key)),
          }
        : { members: rankings(primary, (key) => memberNames.get(Number(key)) ?? `成员 #${key}`) },
  }
  return response
}

function applyBucketPayload(
  baseline: {
    buckets: [string, string, number, number, number, number][]
    labels: [string, string, string | null][]
  },
  patch: {
    buckets: [string, string, number, number, number, number][]
    labels: [string, string, string | null][]
  }
) {
  const buckets = new Map(baseline.buckets.map((row) => [`${row[0]}\0${row[1]}\0${row[2]}`, row]))
  const labels = new Map(baseline.labels.map((row) => [`${row[0]}\0${row[1]}`, row]))
  for (const row of patch.buckets) {
    const key = `${row[0]}\0${row[1]}\0${row[2]}`
    if (row[3] === 0 && row[4] === 0 && row[5] === 0) buckets.delete(key)
    else buckets.set(key, row)
  }
  for (const row of patch.labels) {
    const key = `${row[0]}\0${row[1]}`
    if (row[2] === null) labels.delete(key)
    else labels.set(key, row)
  }
  return {
    buckets: [...buckets.values()].sort((a, b) => {
      const order: Record<string, number> = { total: 0, device: 1, project: 2, member: 3 }
      return order[a[0]]! - order[b[0]]! || a[1].localeCompare(b[1]) || a[2] - b[2]
    }),
    labels: [...labels.values()].sort((a, b) =>
      `${a[0]}\0${a[1]}`.localeCompare(`${b[0]}\0${b[1]}`)
    ),
  }
}

test.group('MemoryRealtimeTelemetryStore', () => {
  test('bucket updates are absolute, retract old groups, and equal a fresh sparse baseline', ({
    assert,
  }) => {
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const nowMs = Date.parse('2026-12-28T16:12:25.000Z')
    const aliceDevice = makeDevice('alice-bucket-device', 71, 'Alice Mac')
    const bobDevice = makeDevice('bob-bucket-device', 72, 'Bob Linux')
    store.ingestRealtime(
      {
        projectId: 'project-old',
        requests: [
          {
            requestId: 'bucket-request',
            model: 'gpt-5',
            inputTokens: 1000,
            outputTokens: 0,
            occurredAt: nowMs - MINUTE_MS,
          },
        ],
      },
      aliceDevice,
      nowMs
    )
    store.ingestRealtime(
      {
        projectId: 'bob-private-project',
        requests: [
          {
            requestId: 'bob-request',
            model: 'gpt-5',
            inputTokens: 400,
            outputTokens: 0,
            occurredAt: nowMs,
          },
        ],
      },
      bobDevice,
      nowMs
    )

    const devices = [
      { id: aliceDevice.deviceId, name: aliceDevice.name },
      { id: bobDevice.deviceId, name: bobDevice.name },
    ]
    const members = [
      { userId: 71, displayName: 'Alice' },
      { userId: 72, displayName: 'Bob' },
    ]
    const personalBaseline = store.buildPersonalBucketSnapshot(71, [devices[0]!], nowMs)
    const organizationBaseline = store.buildOrganizationBucketSnapshot(members, nowMs)
    const dirty: Array<RealtimeBucketChange[]> = []
    const unsubscribe = store.onUsersDirty((_users, changes) => {
      dirty.push([...(changes ?? [])])
    })

    store.ingestRealtime(
      {
        projectId: 'project-new',
        requests: [
          {
            requestId: 'bucket-request',
            model: 'gpt-5',
            inputTokens: 1600,
            outputTokens: 0,
            occurredAt: nowMs,
          },
        ],
      },
      aliceDevice,
      nowMs
    )
    unsubscribe()

    const changes = dirty.flat()
    const personalDelta = store.buildPersonalBucketDelta(71, [devices[0]!], changes, nowMs)
    const organizationDelta = store.buildOrganizationBucketDelta(members, changes, nowMs)
    assert.isTrue(
      personalDelta.buckets.some(
        (row) => row[0] === 'project' && row[1] === 'project-old' && row[3] === 0
      )
    )
    assert.isTrue(
      personalDelta.buckets.some(
        (row) => row[0] === 'project' && row[1] === 'project-new' && row[3] === 1600
      )
    )
    assert.isTrue(personalDelta.labels.some((row) => row[1] === 'project-old' && row[2] === null))
    assert.isTrue(
      organizationDelta.buckets.every((row) => row[0] === 'total' || row[0] === 'member')
    )
    assert.notInclude(JSON.stringify(organizationDelta), 'project-new')
    assert.notInclude(JSON.stringify(organizationDelta), aliceDevice.deviceId)
    assert.deepEqual(
      applyBucketPayload(personalBaseline, personalDelta),
      store.buildPersonalBucketSnapshot(71, [devices[0]!], nowMs)
    )
    assert.deepEqual(
      applyBucketPayload(organizationBaseline, organizationDelta),
      store.buildOrganizationBucketSnapshot(members, nowMs)
    )
    store.dispose()
  })

  test('paged cold hydration keeps equal timestamps, retries failed pages, and preserves absolute seed order', async ({
    assert,
  }) => {
    const nowMs = Date.parse('2026-12-28T14:20:00.000Z')
    const occurredAt = nowMs - MINUTE_MS
    const seeds: RealtimeSeedRecord[] = Array.from({ length: 7 }, (_, index) => ({
      deviceId: `device-${index}`,
      ownerUserId: 31,
      requestId: `request-${index}`,
      sessionId: `session-${index % 2}`,
      turnId: `turn-${index % 3}`,
      occurredAt,
      projectId: index % 2 === 0 ? 'shared-project' : 'other-project',
      harness: 'codex',
      model: 'gpt-5',
      totalTokens: index + 1,
      costNanoUsd: (index + 1) * 100_000,
    }))
    let calls = 0
    let failSecondPageOnce = true
    const cursorFor = (seed: RealtimeSeedRecord): RealtimeSeedCursor => ({
      occurredAt: new Date(seed.occurredAt).toISOString(),
      deviceId: seed.deviceId,
      sessionId: seed.sessionId ?? '',
      turnId: seed.turnId ?? '',
      requestId: seed.requestId,
    })
    const compare = (left: RealtimeSeedCursor, right: RealtimeSeedCursor) => {
      const time = Date.parse(left.occurredAt) - Date.parse(right.occurredAt)
      if (time) return time
      for (const field of ['deviceId', 'sessionId', 'turnId', 'requestId'] as const) {
        const result = left[field].localeCompare(right[field])
        if (result) return result
      }
      return 0
    }
    class PagedSeedStore extends SeedableTelemetryStore {
      override async queryRecentRealtimeSeeds(
        _sinceIso: string,
        options: RealtimeSeedQueryOptions = {}
      ): Promise<RealtimeSeedRecord[]> {
        calls++
        if (failSecondPageOnce && options.after) {
          failSecondPageOnce = false
          throw new Error('temporary page failure')
        }
        const ordered = [...seeds].sort((a, b) => -compare(cursorFor(a), cursorFor(b)))
        const remaining = options.after
          ? ordered.filter((seed) => compare(cursorFor(seed), options.after!) < 0)
          : ordered
        return remaining.slice(0, (options.limit ?? 2) + 1)
      }
    }
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
      seedPageSize: 2,
    })
    const backing = new PagedSeedStore()
    await assert.rejects(() => store.ensureHydrated(backing, nowMs), /temporary page failure/)
    assert.equal(store.buildPersonalSnapshot(31, [], nowMs).totals.totalTokens, 13)
    await store.ensureHydrated(backing, nowMs)
    assert.equal(store.buildPersonalSnapshot(31, [], nowMs).totals.totalTokens, 28)
    assert.equal(store.buildPersonalSnapshot(31, [], nowMs).totals.requestCount, 7)
    assert.equal(calls, 6)
    store.dispose()
  })

  test('incremental aggregates equal a full request-map rebuild after corrections, privacy scopes, deletion, and idle expiry', ({
    assert,
  }) => {
    const pricing = new ModelPricingService()
    const store = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const nowMs = Date.parse('2026-12-28T13:40:35.000Z')
    const aliceA = makeDevice('alice-device-a', 1, 'Alice Desktop')
    const aliceB = makeDevice('alice-device-b', 1, 'Alice Laptop')
    const bobA = makeDevice('bob-device-a', 2, 'Bob Private Device')
    const reference = new Map<string, ReferenceRequest>()
    const deviceNames = new Map([
      [aliceA.deviceId, aliceA.name],
      [aliceB.deviceId, aliceB.name],
      [bobA.deviceId, bobA.name],
    ])
    const memberNames = new Map([
      [1, 'Alice'],
      [2, 'Bob'],
    ])
    const key = (deviceId: string, requestId: string) => `${deviceId}\0${requestId}`
    const ingest = (
      device: AuthenticatedDeviceContext,
      requestId: string,
      occurredAt: number,
      projectKey: string,
      inputTokens: number,
      outputTokens: number
    ) => {
      store.ingestRealtime(
        {
          projectId: projectKey,
          requests: [{ requestId, model: 'gpt-5', occurredAt, inputTokens, outputTokens }],
        },
        device,
        nowMs
      )
      const existing = reference.get(key(device.deviceId, requestId))
      if (existing?.authoritative) return
      const usage = { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 }
      const costNanoUsd = pricing.estimateUsageCostNano('gpt-5', usage).costNanoUsd
      reference.set(key(device.deviceId, requestId), {
        deviceId: device.deviceId,
        ownerUserId: device.ownerUserId,
        requestId,
        occurredAtMs: occurredAt,
        projectKey: normalizeProjectRankingKey(projectKey),
        totalTokens: inputTokens + outputTokens,
        costNanoUsd,
        authoritative: false,
      })
    }
    const verify = (at: number) => {
      for (const [entryKey, entry] of reference) {
        if (entry.occurredAtMs < at - 35 * MINUTE_MS) reference.delete(entryKey)
      }
      const expectedPersonal = buildReferenceSnapshot(
        reference.values(),
        [1],
        'personal',
        at,
        deviceNames,
        memberNames
      )
      const actualPersonal = store.buildPersonalSnapshot(
        1,
        [
          { id: aliceA.deviceId, name: aliceA.name },
          { id: aliceB.deviceId, name: aliceB.name },
        ],
        at
      )
      assert.deepEqual(actualPersonal, expectedPersonal)
      const expectedOrganization = buildReferenceSnapshot(
        reference.values(),
        [1, 2],
        'organization',
        at,
        deviceNames,
        memberNames
      )
      const actualOrganization = store.buildOrganizationSnapshot(
        [
          { userId: 1, displayName: 'Alice' },
          { userId: 2, displayName: 'Bob' },
        ],
        at
      )
      assert.deepEqual(actualOrganization, expectedOrganization)
      assert.isUndefined(actualOrganization.rankings.devices)
      assert.isUndefined(actualOrganization.rankings.projects)
      assert.notInclude(JSON.stringify(actualOrganization), aliceA.deviceId)
      assert.notInclude(JSON.stringify(actualOrganization), 'private-project')
    }

    ingest(aliceA, 'request-1', nowMs - 3 * MINUTE_MS, 'project-alpha', 1000, 200)
    ingest(aliceA, 'request-2', nowMs - 2 * MINUTE_MS, 'private-project', 400, 50)
    ingest(aliceB, 'request-3', nowMs - MINUTE_MS, 'project-alpha', 900, 100)
    ingest(bobA, 'request-4', nowMs, 'bob-secret', 700, 70)
    verify(nowMs)

    // Durable hydration corrects identity, minute, project grouping, tokens, and materialized cost.
    store.seedRequests(
      [
        {
          deviceId: aliceA.deviceId,
          ownerUserId: 1,
          requestId: 'request-1',
          occurredAt: nowMs - 10_000,
          projectId: 'project-beta',
          harness: 'codex',
          model: 'gpt-5',
          totalTokens: 1600,
          costNanoUsd: 18_000_000,
        },
      ],
      nowMs
    )
    reference.set(key(aliceA.deviceId, 'request-1'), {
      deviceId: aliceA.deviceId,
      ownerUserId: 1,
      requestId: 'request-1',
      occurredAtMs: nowMs - 10_000,
      projectKey: 'project-beta',
      totalTokens: 1600,
      costNanoUsd: 18_000_000,
      authoritative: true,
    })
    verify(nowMs)

    // Replaying the persisted seed is idempotent, and stale live updates cannot beat it.
    store.seedRequests(
      [
        {
          deviceId: aliceA.deviceId,
          ownerUserId: 1,
          requestId: 'request-1',
          occurredAt: nowMs - 10_000,
          projectId: 'project-beta',
          harness: 'codex',
          model: 'gpt-5',
          totalTokens: 1600,
          costNanoUsd: 18_000_000,
        },
      ],
      nowMs
    )
    ingest(aliceA, 'request-1', nowMs - 3 * MINUTE_MS, 'project-alpha', 5000, 5000)
    verify(nowMs)

    // A live in-flight request moves across minute and project, retracting both old cells.
    ingest(aliceA, 'request-2', nowMs - 30_000, 'project-gamma', 1400, 200)
    ingest(aliceA, 'request-2', nowMs - 30_000, 'project-gamma', 1400, 200)
    verify(nowMs)

    store.evictByDevice(aliceA.deviceId)
    for (const [entryKey, entry] of reference) {
      if (entry.deviceId === aliceA.deviceId) reference.delete(entryKey)
    }
    verify(nowMs)

    // Idle wall-clock movement slides the view, then sweeps all records past retention.
    verify(nowMs + 31 * MINUTE_MS)
    verify(nowMs + 36 * MINUTE_MS)
    store.dispose()
  })

  test('upserts streaming pulses idempotently by (deviceId, requestId), isolates devices, and notifies dirty users', ({
    assert,
  }) => {
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const dirtyNotifications: number[][] = []
    const unsub = store.onUsersDirty((users) => {
      dirtyNotifications.push([...users])
    })

    const nowMs = Date.parse('2026-12-28T08:15:30.000Z')
    const devA = makeDevice('aaaa1111-0000-0000-0000-000000000001', 101, 'Alpha Mac')
    const devB = makeDevice('bbbb2222-0000-0000-0000-000000000002', 101, 'Beta Linux')

    // Initial streaming chunk for req-1 on devA: 100k input + 5k output = 105k
    const accepted1 = store.ingestRealtime(
      {
        harness: 'claude-code',
        projectId: 'toktaken',
        requests: [
          {
            requestId: 'sess-1:msg-1',
            model: 'claude-sonnet-4-6',
            inputTokens: 100_000,
            outputTokens: 5_000,
            occurredAt: nowMs - 5_000,
          },
        ],
      },
      devA,
      nowMs
    )
    assert.equal(accepted1, 1)

    // Second streaming chunk for SAME (devA, sess-1:msg-1): output grows to 20k + 50k cacheRead = 170k
    // MUST overwrite (requestCount stays 1, totalTokens = 170k, NOT 275k!)
    const accepted2 = store.ingestRealtime(
      {
        harness: 'claude-code',
        projectId: 'toktaken',
        requests: [
          {
            requestId: 'sess-1:msg-1',
            model: 'claude-sonnet-4-6',
            inputTokens: 100_000,
            outputTokens: 20_000,
            cacheReadTokens: 50_000,
            occurredAt: new Date(nowMs - 2_000).toISOString(),
          },
        ],
      },
      devA,
      nowMs
    )
    assert.equal(accepted2, 1)

    // Same requestId on DIFFERENT device devB is a separate entry
    store.ingestRealtime(
      {
        harness: 'opencode',
        projectId: 'toktaken',
        requests: [
          {
            requestId: 'sess-1:msg-1',
            model: 'claude-opus-4-6',
            inputTokens: 20_000,
            outputTokens: 4_000,
          },
        ],
      },
      devB,
      nowMs
    )

    assert.deepEqual(dirtyNotifications, [[101], [101], [101]])
    unsub()

    const snapshot = store.buildPersonalSnapshot(
      101,
      [
        { id: devA.deviceId, name: 'Alpha Mac' },
        { id: devB.deviceId, name: 'Beta Linux' },
      ],
      nowMs
    )

    // 170k + 24k = 194k tokens; 2 distinct device requests; turnCount = 0
    // devA sonnet: 100k*$3/M ($0.30) + 20k*$15/M ($0.30) + 50k*$0.30/M ($0.015) = $0.615
    // devB opus: 20k*$5/M ($0.10) + 4k*$25/M ($0.10) = $0.20
    // total cost = $0.815
    assert.equal(snapshot.windowMinutes, 30)
    assert.lengthOf(snapshot.points, 30)
    assert.equal(snapshot.totals.totalTokens, 194_000)
    assert.equal(snapshot.totals.requestCount, 2)
    assert.equal(snapshot.totals.turnCount, 0)
    assert.closeTo(snapshot.totals.estimatedCostUsd, 0.815, 1e-4)

    assert.lengthOf(snapshot.rankings.devices!, 2)
    assert.equal(snapshot.rankings.devices![0]!.key, devA.deviceId)
    assert.equal(snapshot.rankings.devices![0]!.label, 'Alpha Mac')
    assert.equal(snapshot.rankings.devices![0]!.latestTokens, 170_000)
    assert.equal(snapshot.rankings.devices![1]!.key, devB.deviceId)
    assert.equal(snapshot.rankings.devices![1]!.latestTokens, 24_000)
  })

  test('ignores items older than 35m, clamps timestamps > now + 2m, and sweeps expired entries', ({
    assert,
  }) => {
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const nowMs = Date.parse('2026-12-28T10:30:25.000Z')
    const currentMinuteIso = '2026-12-28T10:30:00.000Z'
    const dev = makeDevice('cccc3333-0000-0000-0000-000000000003', 55)

    let dirtyFired = false
    store.onUsersDirty(() => {
      dirtyFired = true
    })

    // 1. Older than 35m -> ignored completely, returns 0, does not fire dirty listener
    const staleAccepted = store.ingestRealtime(
      {
        requests: [
          {
            requestId: 'stale-36m',
            model: 'claude-sonnet-4-6',
            inputTokens: 50_000,
            outputTokens: 10_000,
            occurredAt: nowMs - 36 * MINUTE_MS,
          },
        ],
      },
      dev,
      nowMs
    )
    assert.equal(staleAccepted, 0)
    assert.isFalse(dirtyFired)

    // 2. 32m ago (within 35m retention buffer, outside 30m visible window) + future +10m (clamped to nowMs)
    const mixedAccepted = store.ingestRealtime(
      {
        requests: [
          {
            requestId: 'buffer-32m',
            model: 'claude-sonnet-4-6',
            inputTokens: 80_000,
            outputTokens: 0,
            occurredAt: nowMs - 32 * MINUTE_MS,
          },
          {
            requestId: 'future-10m',
            model: 'claude-sonnet-4-6',
            inputTokens: 10_000,
            outputTokens: 5_000,
            occurredAt: nowMs + 10 * MINUTE_MS,
          },
        ],
      },
      dev,
      nowMs
    )
    assert.equal(mixedAccepted, 2)
    assert.isTrue(dirtyFired)

    const snap = store.buildPersonalSnapshot(55, [], nowMs)
    // Only the clamped future-10m item falls inside [10:01 .. 10:30]
    assert.equal(snap.totals.totalTokens, 15_000)
    assert.equal(snap.totals.requestCount, 1)
    const lastBucket = snap.points[29]!
    assert.equal(lastBucket.bucketStart, currentMinuteIso)
    assert.equal(lastBucket.totalTokens, 15_000)
    // Fallback 8-char device label when device list doesn't contain it
    assert.equal(snap.rankings.devices![0]!.label, 'cccc3333')

    // Advancing 4 minutes sweeps the 32m-old entry (now 36m old) while keeping future-10m (now 4m old)
    const evicted = store.sweep(nowMs + 4 * MINUTE_MS)
    assert.equal(evicted, 1)
    assert.equal(
      store.buildPersonalSnapshot(55, [], nowMs + 4 * MINUTE_MS).totals.totalTokens,
      15_000
    )
  })

  test('converges syncFromTurnRecords over live pulses, builds org rankings without device leak, and hydrates once on cold start', async ({
    assert,
  }) => {
    const pricing = new ModelPricingService()
    const store = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const nowMs = Date.parse('2026-12-28T12:20:15.000Z')
    const m1Iso = '2026-12-28T12:15:10.000Z'
    const m2Iso = '2026-12-28T12:18:10.000Z'
    const m3Iso = '2026-12-28T12:20:05.000Z'

    const devUser1 = makeDevice('dev-u1', 1, 'Alice Private Mac')
    const devUser2 = makeDevice('dev-u2', 2, 'Bob Private Linux')

    // User 1 sends live pulse for req-u1-a (before turn finishes)
    store.ingestRealtime(
      {
        harness: 'claude-code',
        projectId: '',
        requests: [
          {
            requestId: 'req-u1-a',
            model: 'claude-sonnet-4-6',
            inputTokens: 50_000,
            outputTokens: 5_000,
            occurredAt: m1Iso,
          },
        ],
      },
      devUser1,
      nowMs
    )

    // Finalized turn arrives via syncFromTurnRecords updating req-u1-a to 100k tokens ($0.45) + adding req-u1-b at m3 (200k tokens, $0.90)
    const turnRecord: TelemetryTurnIngestRecord = {
      turn: {
        occurredAt: m3Iso,
        ingestedAt: m3Iso,
        deviceId: devUser1.deviceId,
        ownerUserId: 1,
        sessionId: 'sess-u1',
        turnId: 'turn-u1',
        parentTurnId: null,
        harness: 'claude-code',
        harnessVersion: '2.1.0',
        projectId: null,
        status: 'completed',
        startedAt: m1Iso,
        endedAt: m3Iso,
        durationMs: 5000,
        requestCount: 2,
        errorRequestCount: 0,
        usage: {
          inputTokens: 270_000,
          outputTokens: 30_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteByTtl: {},
          reasoningTokens: 0,
          totalTokens: 300_000,
        },
        costNanoUsd: 1_350_000_000,
        cacheSavingsNanoUsd: 0,
        tags: null,
      },
      requests: [
        {
          occurredAt: m1Iso,
          ingestedAt: m3Iso,
          deviceId: devUser1.deviceId,
          ownerUserId: 1,
          sessionId: 'sess-u1',
          turnId: 'turn-u1',
          requestId: 'req-u1-a',
          sequence: 0,
          harness: 'claude-code',
          harnessVersion: '2.1.0',
          projectId: null,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          subagentRole: null,
          reasoningEffort: null,
          status: 'ok',
          errorCode: null,
          httpStatus: 200,
          stopReason: 'tool_use',
          streaming: true,
          startedAt: m1Iso,
          ttftMs: 200,
          durationMs: 2000,
          usage: {
            inputTokens: 90_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheWriteByTtl: {},
            reasoningTokens: 0,
            totalTokens: 100_000,
          },
          costNanoUsd: 420_000_000,
          cacheSavingsNanoUsd: 0,
          tags: null,
        },
        {
          occurredAt: m3Iso,
          ingestedAt: m3Iso,
          deviceId: devUser1.deviceId,
          ownerUserId: 1,
          sessionId: 'sess-u1',
          turnId: 'turn-u1',
          requestId: 'req-u1-b',
          sequence: 1,
          harness: 'claude-code',
          harnessVersion: '2.1.0',
          projectId: null,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          subagentRole: null,
          reasoningEffort: null,
          status: 'ok',
          errorCode: null,
          httpStatus: 200,
          stopReason: 'end_turn',
          streaming: true,
          startedAt: m3Iso,
          ttftMs: 250,
          durationMs: 3000,
          usage: {
            inputTokens: 180_000,
            outputTokens: 20_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheWriteByTtl: {},
            reasoningTokens: 0,
            totalTokens: 200_000,
          },
          costNanoUsd: 840_000_000,
          cacheSavingsNanoUsd: 0,
          tags: null,
        },
      ],
    }

    store.syncFromTurnRecords([turnRecord], nowMs)

    // Cold-start hydration should NOT overwrite existing fresher pulse for req-u1-b,
    // while seeding Bob's (user 2) request at m2!
    const backingStore = new SeedableTelemetryStore()
    backingStore.seeds = [
      {
        deviceId: devUser1.deviceId,
        ownerUserId: 1,
        requestId: 'req-u1-b',
        occurredAt: m3Iso,
        projectId: null,
        harness: 'claude-code',
        model: 'claude-sonnet-4-6',
        totalTokens: 999_999, // MUST be ignored because req-u1-b is already present!
        costNanoUsd: 9_999_999_999,
      },
      {
        deviceId: devUser2.deviceId,
        ownerUserId: 2,
        requestId: 'req-u2-seed',
        occurredAt: m2Iso,
        projectId: 'agent-gateway',
        harness: 'opencode',
        model: 'gpt-5.2',
        totalTokens: 150_000,
        costNanoUsd: 500_000_000,
      },
    ]

    await Promise.all([
      store.ensureHydrated(backingStore, nowMs),
      store.ensureHydrated(backingStore, nowMs),
    ])
    assert.equal(backingStore.seedQueryCalls, 1)

    // Subsequent ensureHydrated is a no-op
    await store.ensureHydrated(backingStore, nowMs)
    assert.equal(backingStore.seedQueryCalls, 1)

    const orgSnap = store.buildOrganizationSnapshot(
      [
        { userId: 1, displayName: 'Alice' },
        { userId: 2, displayName: 'Bob' },
      ],
      nowMs
    )

    // 100k + 200k (Alice) + 150k (Bob) = 450k; cost = $0.42 + $0.84 + $0.50 = $1.76
    assert.equal(orgSnap.totals.totalTokens, 450_000)
    assert.equal(orgSnap.totals.requestCount, 3)
    assert.equal(orgSnap.totals.turnCount, 0)
    assert.closeTo(orgSnap.totals.estimatedCostUsd, 1.76, 1e-4)
    assert.isUndefined(orgSnap.rankings.devices)
    assert.lengthOf(orgSnap.rankings.members!, 2)

    // Alice active in 2 minutes (100k at m1, 200k at m3) -> latest=200k, median=150k, max=200k
    assert.equal(orgSnap.rankings.members![0]!.key, '1')
    assert.equal(orgSnap.rankings.members![0]!.label, 'Alice')
    assert.equal(orgSnap.rankings.members![0]!.activeMinutes, 2)
    assert.equal(orgSnap.rankings.members![0]!.latestTokens, 200_000)
    assert.equal(orgSnap.rankings.members![0]!.medianTokens, 150_000)
    assert.equal(orgSnap.rankings.members![0]!.maxTokens, 200_000)
    assert.closeTo(orgSnap.rankings.members![0]!.latestCostUsd, 0.84, 1e-4)
    assert.closeTo(orgSnap.rankings.members![0]!.medianCostUsd, 0.63, 1e-4)

    // Blank projectId normalized to 'unassigned' ('未归类项目')
    assert.deepEqual(Object.keys(orgSnap.rankings), ['members'])
    assert.notInclude(JSON.stringify(orgSnap), 'agent-gateway')
    assert.equal(
      orgSnap.points.reduce((sum, point) => sum + point.totalTokens, 0),
      450_000
    )
    const alice = store.buildPersonalSnapshot(1, [], nowMs)
    const bob = store.buildPersonalSnapshot(2, [], nowMs)
    assert.notInclude(JSON.stringify(alice), 'agent-gateway')
    assert.deepEqual(
      bob.rankings.projects?.map((p) => p.key),
      ['agent-gateway']
    )
    const unassignedProj = alice.rankings.projects?.find((p) => p.key === 'unassigned')
    assert.isDefined(unassignedProj)
    assert.equal(unassignedProj!.label, '未归类项目')
    assert.equal(unassignedProj!.latestTokens, 200_000)

    // evictByDevice removes Alice's device entries while leaving Bob's intact
    store.evictByDevice(devUser1.deviceId)
    const afterEvict = store.buildOrganizationSnapshot(
      [
        { userId: 1, displayName: 'Alice' },
        { userId: 2, displayName: 'Bob' },
      ],
      nowMs
    )
    assert.equal(afterEvict.totals.totalTokens, 150_000)
    assert.equal(afterEvict.totals.requestCount, 1)

    // clear() resets entries and hydration flag
    store.clear()
    assert.equal(
      store.buildOrganizationSnapshot([{ userId: 2, displayName: 'Bob' }], nowMs).totals
        .totalTokens,
      0
    )
    await store.ensureHydrated(backingStore, nowMs)
    assert.equal(backingStore.seedQueryCalls, 2)
  })

  test('authoritative finalized turn entries ignore delayed mid-turn realtime pulses', ({
    assert,
  }) => {
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const nowMs = Date.parse('2026-12-28T09:10:00.000Z')
    const device = makeDevice('dev-auth-1', 11, 'Mac')
    const dirtyCalls: number[][] = []
    store.onUsersDirty((users) => dirtyCalls.push([...users]))

    // 1. Mid-turn pulse reports partial tokens (500)
    const initial = store.ingestRealtime(
      {
        harness: 'codex',
        requests: [
          {
            requestId: 'req-final-1',
            model: 'gpt-5',
            inputTokens: 400,
            outputTokens: 100,
            occurredAt: nowMs - 5_000,
          },
        ],
      },
      device,
      nowMs
    )
    assert.equal(initial, 1)
    assert.equal(store.buildPersonalSnapshot(11, [], nowMs).totals.totalTokens, 500)

    // 2. Durable turn finalization promotes entry to authoritative (1,200 tokens)
    store.syncFromTurnRecords(
      [
        {
          turn: {
            occurredAt: new Date(nowMs - 2_000).toISOString(),
            ingestedAt: new Date(nowMs).toISOString(),
            deviceId: device.deviceId,
            ownerUserId: 11,
            sessionId: 'sess-1',
            turnId: 'turn-1',
            parentTurnId: null,
            harness: 'codex',
            harnessVersion: null,
            projectId: wire('proj-a'),
            status: 'completed',
            startedAt: null,
            endedAt: new Date(nowMs - 2_000).toISOString(),
            durationMs: 2000,
            durationSource: 'derived',
            requestCount: 1,
            errorRequestCount: 0,
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              cacheWriteByTtl: {},
              reasoningTokens: 0,
              totalTokens: 1200,
            },
            costNanoUsd: 10_000_000,
            cacheSavingsNanoUsd: 0,
            tags: null,
          },
          requests: [
            {
              occurredAt: new Date(nowMs - 2_000).toISOString(),
              ingestedAt: new Date(nowMs).toISOString(),
              deviceId: device.deviceId,
              ownerUserId: 11,
              sessionId: 'sess-1',
              turnId: 'turn-1',
              requestId: 'req-final-1',
              sequence: 0,
              harness: 'codex',
              harnessVersion: null,
              projectId: wire('proj-a'),
              provider: 'openai',
              model: 'gpt-5',
              type: 'main',
              subagentRole: null,
              reasoningEffort: null,
              status: 'ok',
              errorCode: null,
              httpStatus: 200,
              stopReason: 'end_turn',
              streaming: true,
              startedAt: null,
              ttftMs: null,
              durationMs: 2000,
              usage: {
                inputTokens: 1000,
                outputTokens: 200,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                cacheWriteByTtl: {},
                reasoningTokens: 0,
                totalTokens: 1200,
              },
              costNanoUsd: 10_000_000,
              cacheSavingsNanoUsd: 0,
              tags: null,
            },
          ],
        },
      ],
      nowMs
    )
    assert.equal(store.buildPersonalSnapshot(11, [], nowMs).totals.totalTokens, 1200)
    const dirtyBeforeStale = dirtyCalls.length

    // 3. Delayed mid-turn pulse for the same (deviceId, requestId) MUST NOT overwrite finalized tokens
    const staleAccepted = store.ingestRealtime(
      {
        harness: 'codex',
        requests: [
          {
            requestId: 'req-final-1',
            model: 'gpt-5',
            inputTokens: 400,
            outputTokens: 100,
            occurredAt: nowMs - 5_000,
          },
        ],
      },
      device,
      nowMs
    )
    assert.equal(staleAccepted, 0)
    assert.equal(dirtyCalls.length, dirtyBeforeStale)
    assert.equal(store.buildPersonalSnapshot(11, [], nowMs).totals.totalTokens, 1200)
  })

  test('evictByDevice, evictByUser, and clear during in-flight ensureHydrated never resurrect evicted entries', async ({
    assert,
  }) => {
    const store = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const nowMs = Date.parse('2026-12-28T10:00:00.000Z')
    let resolveSeeds!: (rows: RealtimeSeedRecord[]) => void

    class DeferredSeedStore extends SeedableTelemetryStore {
      override queryRecentRealtimeSeeds(): Promise<RealtimeSeedRecord[]> {
        this.seedQueryCalls += 1
        return new Promise((resolve) => {
          resolveSeeds = resolve
        })
      }
    }

    const backingStore = new DeferredSeedStore()
    const hydrationPromise = store.ensureHydrated(backingStore, nowMs)

    // Evict dev-deleted (User 1) and all of User 2 while DB seed query is still in flight
    store.evictByDevice('dev-deleted')
    store.evictByUser(2)

    resolveSeeds([
      {
        deviceId: 'dev-deleted',
        ownerUserId: 1,
        requestId: 'r-deleted',
        occurredAt: new Date(nowMs - MINUTE_MS).toISOString(),
        projectId: 'p1',
        harness: 'codex',
        model: 'gpt-5',
        totalTokens: 9_999,
        costNanoUsd: 1_000_000,
      },
      {
        deviceId: 'dev-surviving',
        ownerUserId: 1,
        requestId: 'r-keep',
        occurredAt: new Date(nowMs - MINUTE_MS).toISOString(),
        projectId: 'p1',
        harness: 'codex',
        model: 'gpt-5',
        totalTokens: 321,
        costNanoUsd: 500_000,
      },
      {
        deviceId: 'dev-user-2',
        ownerUserId: 2,
        requestId: 'r-u2',
        occurredAt: new Date(nowMs - MINUTE_MS).toISOString(),
        projectId: 'p2',
        harness: 'codex',
        model: 'gpt-5',
        totalTokens: 8_888,
        costNanoUsd: 2_000_000,
      },
    ])

    await hydrationPromise

    const snap1 = store.buildPersonalSnapshot(1, [], nowMs)
    assert.equal(snap1.totals.totalTokens, 321)
    assert.equal(snap1.totals.requestCount, 1)

    const snap2 = store.buildPersonalSnapshot(2, [], nowMs)
    assert.equal(snap2.totals.totalTokens, 0)
    assert.equal(snap2.totals.requestCount, 0)

    // Also verify clear() during in-flight hydration discards stale seeds completely
    store.clear()
    const secondHydration = store.ensureHydrated(backingStore, nowMs)
    store.clear()
    resolveSeeds([
      {
        deviceId: 'dev-ghost',
        ownerUserId: 3,
        requestId: 'r-ghost',
        occurredAt: new Date(nowMs - MINUTE_MS).toISOString(),
        projectId: 'p3',
        harness: 'codex',
        model: 'gpt-5',
        totalTokens: 777,
        costNanoUsd: 100_000,
      },
    ])
    await secondHydration
    assert.equal(store.buildPersonalSnapshot(3, [], nowMs).totals.totalTokens, 0)
  })
})
