import {
  diffRealtime,
  REALTIME_WINDOW_MINUTES,
  type RealtimeBucketDeltaMessage,
  type RealtimeBucketLabel,
  type RealtimeBucketRow,
  type RealtimeBucketSnapshotMessage,
  type OverviewRealtimeResponse,
  type TelemetryRealtimeWsServerMessage,
} from '@toktaken/shared'
import type OrganizationRepository from '#repositories/organization_repository'
import type TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import type {
  RealtimeBucketChange,
  RealtimeBucketPayload,
  RealtimeMemberLabel,
  RealtimeTelemetryStoreContract,
} from '#telemetry/realtime/realtime_store_contract'

export interface DashboardSession {
  userId: number
  /** Returns false when a bounded outbound queue closed the socket for resync. */
  send: (message: TelemetryRealtimeWsServerMessage) => boolean | void
  subscriptions: Map<string, Subscription>
}

type Target = { scope: 'personal' } | { scope: 'organization'; organizationId: number }
type FeedMode = 'legacy' | 'minuteBuckets'

interface BucketBaseline {
  buckets: Map<string, RealtimeBucketRow>
  labels: Map<string, RealtimeBucketLabel>
}

interface Subscription {
  session: DashboardSession
  epoch: number | undefined
  initialized: boolean
  feed: Feed
}

interface Feed {
  key: string
  target: Target
  id: number
  mode: FeedMode
  subscribers: Set<Subscription>
  baseline?: OverviewRealtimeResponse
  bucketBaseline?: BucketBaseline
  baselineMinute?: number
  members?: Map<number, string>
  pendingBucketChanges: Map<string, RealtimeBucketChange>
  refreshBucketBaseline: boolean
  version: number
  refreshing: boolean
  pending: boolean
}

const MINUTE_MS = 60_000

/** One ordered stream per personal owner or organization, shared by all open sockets. */
export default class DashboardSubscriptions {
  readonly #feeds = new Map<string, Feed>()
  #minuteTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly analytics: Pick<
      TelemetryAnalyticsService,
      'getPersonalRealtime' | 'getPersonalRealtimeBuckets' | 'getPersonalRealtimeBucketDelta'
    >,
    private readonly organizations: OrganizationRepository,
    private readonly store: RealtimeTelemetryStoreContract,
    private readonly telemetry: TelemetryStoreContract
  ) {}

  get active(): boolean {
    return this.#feeds.size > 0
  }

  subscribe(
    session: DashboardSession,
    target: Target,
    epoch?: number,
    mode: FeedMode = 'legacy'
  ): void {
    const id = target.scope === 'personal' ? session.userId : target.organizationId
    const key = target.scope + ':' + id + ':' + mode
    let feed = this.#feeds.get(key)
    if (!feed) {
      feed = {
        key,
        id,
        target,
        mode,
        subscribers: new Set(),
        pendingBucketChanges: new Map(),
        refreshBucketBaseline: false,
        version: 0,
        refreshing: false,
        pending: false,
      }
      this.#feeds.set(key, feed)
      this.#scheduleMinute()
    }
    const previous = session.subscriptions.get(key)
    if (previous) feed.subscribers.delete(previous)
    // V2 personal feeds always use deltas, including URL-based subscriptions.
    // Otherwise every pulse would retransmit the entire private directory mapping.
    const sub = {
      session,
      epoch: epoch ?? (target.scope === 'personal' ? 1 : undefined),
      feed,
      initialized: false,
    }
    session.subscriptions.set(key, sub)
    feed.subscribers.add(sub)
    void this.#refresh(feed)
  }

  unsubscribe(session: DashboardSession, scope?: Target['scope'], organizationId?: number): void {
    for (const sub of session.subscriptions.values()) {
      const { feed } = sub
      if (scope && feed.target.scope !== scope) continue
      if (organizationId && feed.id !== organizationId) continue
      this.#release(sub)
    }
  }

  #release(sub: Subscription): void {
    const { feed, session } = sub
    session.subscriptions.delete(feed.key)
    feed.subscribers.delete(sub)
    if (!feed.subscribers.size) {
      this.#feeds.delete(feed.key)
      delete feed.baseline
      if (!this.#feeds.size) {
        clearTimeout(this.#minuteTimer)
        this.#minuteTimer = undefined
      }
    }
  }

  close(): void {
    for (const feed of this.#feeds.values()) {
      for (const sub of feed.subscribers) this.#release(sub)
    }
  }

  #scheduleMinute(): void {
    if (this.#minuteTimer) return
    this.#minuteTimer = setTimeout(
      () => {
        this.#minuteTimer = undefined
        for (const feed of this.#feeds.values()) void this.#refresh(feed)
        if (this.#feeds.size) this.#scheduleMinute()
      },
      MINUTE_MS - (Date.now() % MINUTE_MS)
    )
    this.#minuteTimer.unref()
  }

  projectChanged(owner: number) {
    for (const feed of this.#feeds.values()) {
      if (feed.target.scope !== 'personal' || feed.id !== owner) continue
      // Bucket feeds diff a fresh baseline, which emits just the renamed labels.
      if (feed.mode === 'minuteBuckets') feed.refreshBucketBaseline = true
      void this.#refresh(feed)
    }
  }

  deviceRenamed(deviceId: string): void {
    for (const feed of this.#feeds.values()) {
      if (
        feed.target.scope === 'personal' &&
        feed.mode === 'minuteBuckets' &&
        feed.bucketBaseline?.labels.has(`device\0${deviceId}`)
      ) {
        const change: RealtimeBucketChange = {
          ownerUserId: feed.id,
          minuteBucketMs: 0,
          deviceId,
          labelOnly: 'device',
        }
        feed.pendingBucketChanges.set(bucketChangeKey(change), change)
        void this.#refresh(feed)
      } else if (feed.baseline?.rankings.devices?.some((row) => row.key === deviceId)) {
        void this.#refresh(feed)
      }
    }
  }

  memberRemoved(organizationId: number, userId: number): void {
    for (const feed of this.#feeds.values()) {
      if (feed.target.scope !== 'organization' || feed.id !== organizationId) continue
      for (const sub of feed.subscribers) {
        if (sub.session.userId === userId) {
          this.#reject(sub, 'E_ORGANIZATION_NOT_FOUND', 'Organization was not found.')
        }
      }
      if (feed.mode === 'minuteBuckets') feed.refreshBucketBaseline = true
      if (feed.subscribers.size) void this.#refresh(feed)
    }
  }

  async dirty(
    users: ReadonlySet<number>,
    changes: readonly RealtimeBucketChange[] = []
  ): Promise<void> {
    const organizations = new Set<number>()
    for (const feed of this.#feeds.values()) {
      if (feed.target.scope === 'organization') organizations.add(feed.id)
      else if (users.has(feed.id)) this.#queueRefresh(feed, changes)
    }
    if (!organizations.size) return
    const affected = await this.organizations.findOrganizationIdsContainingUsers(
      [...organizations],
      [...users]
    )
    for (const id of affected) {
      for (const feed of this.#feeds.values()) {
        if (feed.target.scope === 'organization' && feed.id === id) {
          this.#queueRefresh(feed, changes)
        }
      }
    }
  }

  #queueRefresh(feed: Feed, changes: readonly RealtimeBucketChange[]): void {
    if (feed.mode === 'minuteBuckets' && changes.length > 0) {
      for (const change of changes) {
        if (feed.target.scope === 'personal' && change.ownerUserId !== feed.id) continue
        feed.pendingBucketChanges.set(bucketChangeKey(change), change)
      }
    }
    void this.#refresh(feed)
  }

  async #refresh(feed: Feed): Promise<void> {
    // Never publish an async read to a subscriber added after its authorization began.
    // One trailing read covers any number of overlapping subscriptions and dirty flushes.
    if (feed.refreshing) {
      feed.pending = true
      return
    }
    feed.refreshing = true
    do {
      feed.pending = false
      const subscribers = [...feed.subscribers]
      try {
        if (feed.mode === 'minuteBuckets') {
          await this.#refreshBucketFeed(feed, subscribers)
          continue
        }
        let data: OverviewRealtimeResponse
        if (feed.target.scope === 'personal') {
          data = await this.analytics.getPersonalRealtime(feed.id)
        } else {
          await this.store.ensureHydrated(this.telemetry)
          const members = await this.organizations.listMembers(feed.id)
          const allowed = new Set(members.map((member) => member.userId))
          for (const sub of subscribers) {
            if (!feed.subscribers.has(sub) || allowed.has(sub.session.userId)) continue
            this.#reject(sub, 'E_ORGANIZATION_NOT_FOUND', 'Organization was not found.')
          }
          if (!feed.subscribers.size) break
          data = this.store.buildOrganizationSnapshot(members)
        }
        if (!feed.subscribers.size) break
        const delta = feed.baseline ? diffRealtime(feed.baseline, data) : null
        const baseVersion = feed.version
        if (!feed.baseline || delta) feed.version++
        feed.baseline = data
        for (const sub of subscribers) {
          if (!feed.subscribers.has(sub)) continue
          const { session, epoch } = sub
          if (!sub.initialized || (epoch === undefined && delta)) {
            const sent = session.send({
              type: 'snapshot',
              ...feed.target,
              data,
              ...(epoch !== undefined && { epoch, version: feed.version }),
            })
            sub.initialized = true
            if (sent === false) this.#release(sub)
          } else if (epoch !== undefined && delta) {
            const sent = session.send({
              type: 'delta',
              ...feed.target,
              epoch,
              baseVersion,
              version: feed.version,
              data: delta,
            })
            if (sent === false) this.#release(sub)
          }
        }
      } catch {
        // A failed incremental read may already have consumed dirty keys.
        if (feed.mode === 'minuteBuckets') feed.refreshBucketBaseline = true
        for (const sub of subscribers) {
          if (feed.subscribers.has(sub) && !sub.initialized) {
            this.#reject(sub, 'E_REALTIME_SNAPSHOT_FAILED', 'Failed to load realtime snapshot.')
          }
        }
      }
    } while (feed.pending && feed.subscribers.size)
    feed.refreshing = false
  }

  async #refreshBucketFeed(feed: Feed, subscribers: Subscription[]): Promise<void> {
    const nowMs = Date.now()
    let members: RealtimeMemberLabel[] | null = null
    if (feed.target.scope === 'organization') {
      await this.store.ensureHydrated(this.telemetry)
      const organizationMembers = await this.organizations.listMembers(feed.id)
      members = organizationMembers.map((member) => ({
        userId: member.userId,
        displayName: member.displayName,
      }))
      const allowed = new Map(members.map((member) => [member.userId, member.displayName]))
      const previous = feed.members
      if (
        previous &&
        (previous.size !== allowed.size ||
          members.some((member) => previous.get(member.userId) !== member.displayName))
      ) {
        feed.refreshBucketBaseline = true
      }
      feed.members = allowed
      for (const sub of subscribers) {
        if (feed.subscribers.has(sub) && !allowed.has(sub.session.userId)) {
          this.#reject(sub, 'E_ORGANIZATION_NOT_FOUND', 'Organization was not found.')
        }
      }
      if (!feed.subscribers.size) return
    }

    const minute = Math.floor(nowMs / MINUTE_MS)
    // Reconcile once per minute, including entries that were slightly in the future.
    if (!feed.bucketBaseline || feed.refreshBucketBaseline || feed.baselineMinute !== minute) {
      feed.refreshBucketBaseline = false
      feed.pendingBucketChanges.clear()
      const payload =
        feed.target.scope === 'personal'
          ? await this.analytics.getPersonalRealtimeBuckets(feed.id, nowMs)
          : this.store.buildOrganizationBucketSnapshot(members ?? [], nowMs)
      if (!feed.subscribers.size) return

      const previous = feed.bucketBaseline
      const baseline = makeBucketBaseline(payload)
      feed.bucketBaseline = baseline
      feed.baselineMinute = minute
      trimBucketBaseline(baseline, nowMs)
      if (previous) trimBucketBaseline(previous, nowMs)

      if (previous) {
        const changes = diffBucketBaselines(previous, baseline)
        if (changes.buckets.length || changes.labels.length) {
          const baseVersion = feed.version
          feed.version++
          this.#sendBucketDelta(feed, subscribers, {
            type: 'minute_delta',
            ...feed.target,
            baseVersion,
            version: feed.version,
            at: nowMs,
            ...changes,
          })
        }
      } else {
        feed.version = Math.max(1, feed.version)
      }
      this.#sendBucketSnapshots(feed, subscribers, nowMs)
      return
    }

    const changes = [...feed.pendingBucketChanges.values()]
    feed.pendingBucketChanges.clear()
    if (changes.length > 0) {
      const payload =
        feed.target.scope === 'personal'
          ? await this.analytics.getPersonalRealtimeBucketDelta(feed.id, changes, nowMs)
          : this.store.buildOrganizationBucketDelta(members ?? [], changes, nowMs)
      // Suppress unchanged labels and intermediate cells already absent from the baseline.
      const baseline = feed.bucketBaseline
      payload.buckets = payload.buckets.filter((row) => {
        const old = baseline.buckets.get(bucketRowKey(row))
        return (
          row[3] !== (old?.[3] ?? 0) || row[4] !== (old?.[4] ?? 0) || row[5] !== (old?.[5] ?? 0)
        )
      })
      const labels = new Map(payload.labels.map((label) => [bucketLabelKey(label), label]))
      payload.labels = [...labels]
        .filter(([key, label]) => (baseline.labels.get(key)?.[2] ?? null) !== label[2])
        .map(([, label]) => label)
      if (payload.buckets.length > 0 || payload.labels.length > 0) {
        const baseVersion = feed.version
        feed.version++
        applyBucketPayload(feed.bucketBaseline, payload)
        this.#sendBucketDelta(feed, subscribers, {
          type: 'minute_delta',
          ...feed.target,
          baseVersion,
          version: feed.version,
          at: nowMs,
          buckets: payload.buckets,
          labels: payload.labels,
        })
      }
    }
    this.#sendBucketSnapshots(feed, subscribers, nowMs)
  }

  #sendBucketSnapshots(feed: Feed, subscribers: Subscription[], at: number): void {
    const baseline = feed.bucketBaseline
    if (!baseline || !subscribers.some((sub) => !sub.initialized && feed.subscribers.has(sub)))
      return
    const payload = payloadFromBucketBaseline(baseline)
    for (const sub of subscribers) {
      if (!feed.subscribers.has(sub) || sub.initialized) continue
      const sent = sub.session.send({
        type: 'minute_snapshot',
        ...feed.target,
        epoch: sub.epoch ?? 0,
        version: feed.version,
        at,
        buckets: payload.buckets,
        labels: payload.labels,
      } satisfies RealtimeBucketSnapshotMessage)
      if (sent === false) this.#release(sub)
      else sub.initialized = true
    }
  }

  #sendBucketDelta(
    feed: Feed,
    subscribers: Subscription[],
    message: Omit<RealtimeBucketDeltaMessage, 'epoch'>
  ): void {
    for (const sub of subscribers) {
      if (!feed.subscribers.has(sub) || !sub.initialized) continue
      const sent = sub.session.send({ ...message, epoch: sub.epoch ?? 0 })
      if (sent === false) this.#release(sub)
    }
  }

  #reject(sub: Subscription, code: string, message: string): void {
    this.#release(sub)
    sub.session.send({
      type: 'error',
      ...sub.feed.target,
      code,
      message,
      ...(sub.epoch !== undefined && { epoch: sub.epoch }),
    })
  }
}

function bucketRowKey(row: RealtimeBucketRow): string {
  return `${row[0]}\0${row[1]}\0${row[2]}`
}

function bucketChangeKey(change: RealtimeBucketChange): string {
  return [
    change.ownerUserId,
    change.minuteBucketMs,
    change.deviceId ?? '',
    change.projectKey ?? '',
    change.labelOnly ?? '',
  ].join('\0')
}

function bucketLabelKey(label: RealtimeBucketLabel): string {
  return `${label[0]}\0${label[1]}`
}

function makeBucketBaseline(payload: RealtimeBucketPayload): BucketBaseline {
  const baseline: BucketBaseline = { buckets: new Map(), labels: new Map() }
  applyBucketPayload(baseline, payload)
  return baseline
}

function applyBucketPayload(baseline: BucketBaseline, payload: RealtimeBucketPayload): void {
  for (const row of payload.buckets) {
    const key = bucketRowKey(row)
    if (row[3] === 0 && row[4] === 0 && row[5] === 0) baseline.buckets.delete(key)
    else baseline.buckets.set(key, row)
  }
  for (const label of payload.labels) {
    const key = bucketLabelKey(label)
    if (label[2] === null) baseline.labels.delete(key)
    else baseline.labels.set(key, label)
  }
}

function diffBucketBaselines(before: BucketBaseline, after: BucketBaseline): RealtimeBucketPayload {
  const buckets: RealtimeBucketRow[] = []
  for (const [key, row] of after.buckets) {
    const previous = before.buckets.get(key)
    if (!previous || row.some((value, index) => value !== previous[index])) buckets.push(row)
  }
  for (const [key, row] of before.buckets) {
    if (!after.buckets.has(key)) buckets.push([row[0], row[1], row[2], 0, 0, 0])
  }
  const labels: RealtimeBucketLabel[] = []
  for (const [key, label] of after.labels) {
    const previous = before.labels.get(key)
    if (!previous || previous[2] !== label[2]) labels.push(label)
  }
  for (const [key, label] of before.labels) {
    if (!after.labels.has(key)) labels.push([label[0], label[1], null])
  }
  return { buckets, labels }
}

function trimBucketBaseline(baseline: BucketBaseline, at: number): void {
  const currentMinute = Math.floor(at / MINUTE_MS)
  const firstVisible = currentMinute - (REALTIME_WINDOW_MINUTES - 1)
  const visibleEntities = new Set<string>()
  for (const [key, row] of baseline.buckets) {
    if (row[2] < firstVisible || row[2] > currentMinute) {
      baseline.buckets.delete(key)
    } else if (row[0] !== 'total') {
      visibleEntities.add(`${row[0]}\0${row[1]}`)
    }
  }
  for (const [key] of baseline.labels) {
    if (!visibleEntities.has(key)) baseline.labels.delete(key)
  }
}

function payloadFromBucketBaseline(baseline: BucketBaseline): RealtimeBucketPayload {
  return {
    buckets: [...baseline.buckets.values()].sort((a, b) =>
      bucketRowKey(a).localeCompare(bucketRowKey(b))
    ),
    labels: [...baseline.labels.values()].sort((a, b) =>
      bucketLabelKey(a).localeCompare(bucketLabelKey(b))
    ),
  }
}
