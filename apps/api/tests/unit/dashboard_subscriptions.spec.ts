import { test } from '@japa/runner'
import type { OverviewRealtimeResponse, TelemetryRealtimeWsServerMessage } from '@toktaken/shared'
import type OrganizationRepository from '#repositories/organization_repository'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import type { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'
import DashboardSubscriptions, {
  type DashboardSession,
} from '#telemetry/realtime/dashboard_subscriptions'

function view(totalTokens: number): OverviewRealtimeResponse {
  const generatedAt = '2026-12-01T12:00:00.000Z'
  const totals = { totalTokens, requestCount: 1, turnCount: 0, estimatedCostUsd: 0 }
  return {
    generatedAt,
    windowMinutes: 1,
    points: [{ bucketStart: generatedAt, ...totals }],
    totals,
    rankings: { devices: [], projects: [] },
  }
}

function subscriber() {
  const messages: TelemetryRealtimeWsServerMessage[] = []
  const session: DashboardSession = {
    userId: 1,
    subscriptions: new Map(),
    send: (msg) => {
      messages.push(msg)
    },
  }
  return { session, messages }
}

test('in-flight subscribe serializes writes, shares a diff, and releases the last baseline', async ({
  assert,
}) => {
  const first = Promise.withResolvers<OverviewRealtimeResponse>()
  let calls = 0
  let current = 7
  const hub = new DashboardSubscriptions(
    {
      getPersonalRealtime: async () => (++calls === 1 ? first.promise : view(current)),
      getPersonalRealtimeBuckets: async () => ({ buckets: [], labels: [] }),
      getPersonalRealtimeBucketDelta: async () => ({ buckets: [], labels: [] }),
    },
    {} as OrganizationRepository,
    {} as RealtimeTelemetryStoreContract,
    {} as TelemetryStoreContract
  )
  const a = subscriber()
  const b = subscriber()
  const target = { scope: 'personal' } as const
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  try {
    hub.subscribe(a.session, target, 1)
    hub.subscribe(b.session, target, 2)
    await hub.dirty(new Set([1]))
    assert.equal(calls, 1)
    assert.deepEqual(a.messages, [])
    first.resolve(view(1))
    await settle()
    assert.equal(calls, 2)
    assert.deepEqual(
      a.messages.map((m) => m.type),
      ['snapshot', 'delta']
    )
    assert.include(b.messages[0]!, { type: 'snapshot', epoch: 2, version: 2 })
    current++
    await hub.dirty(new Set([1]))
    await settle()
    assert.equal(calls, 3)
    const left = a.messages.at(-1)!
    const right = b.messages.at(-1)!
    if (left.type !== 'delta' || right.type !== 'delta') throw new Error('Expected shared delta')
    assert.strictEqual(left.data, right.data)
    hub.unsubscribe(a.session)
    hub.unsubscribe(b.session)
    assert.isFalse(hub.active)
    hub.subscribe(a.session, target, 3)
    await settle()
    assert.include(a.messages.at(-1)!, { type: 'snapshot', epoch: 3, version: 1 })
  } finally {
    hub.close()
  }
})

test('unsubscribe during authorization discards stale reads, including across rapid re-subscribe', async ({
  assert,
}) => {
  const first = Promise.withResolvers<OverviewRealtimeResponse>()
  let calls = 0
  const hub = new DashboardSubscriptions(
    {
      getPersonalRealtime: async () => (++calls === 1 ? first.promise : view(12)),
      getPersonalRealtimeBuckets: async () => ({ buckets: [], labels: [] }),
      getPersonalRealtimeBucketDelta: async () => ({ buckets: [], labels: [] }),
    },
    {} as OrganizationRepository,
    {} as RealtimeTelemetryStoreContract,
    {} as TelemetryStoreContract
  )
  const { session, messages } = subscriber()
  try {
    hub.subscribe(session, { scope: 'personal' }, 1)
    hub.unsubscribe(session, 'personal')
    hub.subscribe(session, { scope: 'personal' }, 2)
    first.resolve(view(42))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.lengthOf(messages, 1)
    assert.include(messages[0]!, { type: 'snapshot', epoch: 2, version: 1 })
  } finally {
    hub.close()
  }
})

test('slow minute-bucket readers are released, healthy readers advance, and resubscribe gets a fresh baseline', async ({
  assert,
}) => {
  let tokens = 1000
  const currentMinute = Math.floor(Date.now() / 60_000)
  const hub = new DashboardSubscriptions(
    {
      getPersonalRealtime: async () => view(tokens),
      getPersonalRealtimeBuckets: async () => ({
        buckets: [['total', '', currentMinute, tokens, tokens * 1000, 1]],
        labels: [],
      }),
      getPersonalRealtimeBucketDelta: async () => ({
        buckets: [['total', '', currentMinute, tokens, tokens * 1000, 1]],
        labels: [],
      }),
    },
    {} as OrganizationRepository,
    {} as RealtimeTelemetryStoreContract,
    {} as TelemetryStoreContract
  )
  const create = (slow = false) => {
    const messages: TelemetryRealtimeWsServerMessage[] = []
    const session: DashboardSession = {
      userId: 1,
      subscriptions: new Map(),
      send: (message) => {
        if (slow && message.type === 'minute_delta') return false
        messages.push(message)
        return true
      },
    }
    return { session, messages }
  }
  const slow = create(true)
  const healthy = create()
  const target = { scope: 'personal' } as const
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  try {
    hub.subscribe(slow.session, target, 1, 'minuteBuckets')
    hub.subscribe(healthy.session, target, 2, 'minuteBuckets')
    await settle()
    assert.deepEqual(
      slow.messages.map((message) => message.type),
      ['minute_snapshot']
    )
    assert.deepEqual(
      healthy.messages.map((message) => message.type),
      ['minute_snapshot']
    )

    tokens = 1600
    await hub.dirty(new Set([1]), [
      {
        ownerUserId: 1,
        minuteBucketMs: currentMinute * 60_000,
        deviceId: 'device-a',
        projectKey: 'project-a',
      },
    ])
    await settle()
    assert.equal(slow.session.subscriptions.size, 0)
    assert.equal(healthy.session.subscriptions.size, 1)
    assert.equal(healthy.messages.at(-1)?.type, 'minute_delta')

    const reconnect = create()
    hub.subscribe(reconnect.session, target, 3, 'minuteBuckets')
    await settle()
    const baseline = reconnect.messages.at(-1)
    assert.equal(baseline?.type, 'minute_snapshot')
    if (baseline?.type === 'minute_snapshot') assert.equal(baseline.buckets[0]?.[3], 1600)
  } finally {
    hub.close()
  }
})
