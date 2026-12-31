import {
  nanoUsdToUsd,
  REALTIME_RETENTION_MINUTES,
  REALTIME_WINDOW_MINUTES,
  type RealtimeBucketKind,
  type RealtimeBucketLabel,
  type RealtimeBucketRow,
  type OverviewRealtimeMinutePoint,
  type OverviewRealtimeRankingItem,
  type OverviewRealtimeResponse,
  type TelemetryRealtimeIngestInput,
  type TelemetryTurnIngestRecord,
} from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import type ModelPricingService from '#services/model_pricing_service'
import {
  formatProjectRankingLabel,
  normalizeProjectRankingKey,
} from '#services/realtime_ranking_aggregator'
import type {
  RealtimeSeedCursor,
  RealtimeSeedRecord,
  TelemetryStoreContract,
} from '#telemetry/contracts/telemetry_store_contract'
import {
  RealtimeTelemetryStoreContract,
  type RealtimeDeviceLabel,
  type RealtimeMemberLabel,
  type RealtimeBucketChange,
  type RealtimeBucketPayload,
  type RealtimePulseEntry,
  type RealtimeUsersDirtyListener,
} from '#telemetry/realtime/realtime_store_contract'

const MINUTE_MS = 60_000
const RETENTION_MS = REALTIME_RETENTION_MINUTES * MINUTE_MS
const FUTURE_CLAMP_TOLERANCE_MS = 2 * MINUTE_MS
const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_SEED_PAGE_SIZE = 1_000

interface MinuteAccumulator {
  totalTokens: number
  costNanoUsd: number
  requestCount: number
}

type EntityMinuteAccumulator = MinuteAccumulator

interface UserRealtimeState {
  entries: Map<string, RealtimePulseEntry>
  minutes: Map<number, MinuteAccumulator>
  devices: Map<string, Map<number, EntityMinuteAccumulator>>
  projects: Map<string, Map<number, EntityMinuteAccumulator>>
  expiryKeysByMinute: Map<number, Set<string>>
}

interface DeviceEntryIndex {
  ownerUserId: number
  keys: Set<string>
}

export interface MemoryRealtimeStoreOptions {
  /** Sweep timer interval in ms. Pass 0 to disable background timer in pure unit tests. */
  sweepIntervalMs?: number
  /** Maximum seed rows read at once while cold-start hydrating. */
  seedPageSize?: number
}

/**
 * In-memory request identity map with retractable per-minute aggregates.
 * Snapshot work is bounded by the visible minute/entity groups rather than raw requests.
 */
export default class MemoryRealtimeTelemetryStore extends RealtimeTelemetryStoreContract {
  readonly #statesByUser = new Map<number, UserRealtimeState>()
  readonly #entriesByDevice = new Map<string, DeviceEntryIndex>()
  readonly #dirtyListeners = new Set<RealtimeUsersDirtyListener>()
  readonly #seedPageSize: number
  #sweepTimer: ReturnType<typeof setInterval> | null = null
  #hydrated = false
  #hydrationPromise: Promise<void> | null = null
  #hydrationGeneration = 0
  readonly #evictedDevicesDuringHydration = new Set<string>()
  readonly #evictedUsersDuringHydration = new Set<number>()

  constructor(
    private readonly modelPricingService: ModelPricingService,
    options: MemoryRealtimeStoreOptions = {}
  ) {
    super()
    this.#seedPageSize = Math.max(1, Math.trunc(options.seedPageSize ?? DEFAULT_SEED_PAGE_SIZE))
    const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
    if (sweepIntervalMs > 0) {
      const timer = setInterval(() => this.sweep(), sweepIntervalMs)
      timer.unref?.()
      this.#sweepTimer = timer
    }
  }

  ingestRealtime(
    input: TelemetryRealtimeIngestInput,
    device: AuthenticatedDeviceContext,
    nowMs = Date.now()
  ): number {
    this.sweep(nowMs)
    const projectId = input.projectId ?? null
    const harness = normalizeOptionalString(input.harness)
    let acceptedCount = 0
    const bucketChanges: RealtimeBucketChange[] = []

    for (const item of input.requests) {
      const requestId = item.requestId.trim()
      const model = item.model.trim()
      if (!requestId || !model) continue

      const occurredAtMs = resolveOccurredAtMs(item.occurredAt, nowMs)
      if (occurredAtMs === null) continue

      const inputTokens = toNonNegativeInt(item.inputTokens)
      const outputTokens = toNonNegativeInt(item.outputTokens)
      const cacheReadTokens = toNonNegativeInt(item.cacheReadTokens ?? 0)
      const cacheWriteTokens = toNonNegativeInt(item.cacheWriteTokens ?? 0)
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
      const { costNanoUsd } = this.modelPricingService.estimateUsageCostNano(model, {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      })
      const key = buildEntryKey(device.deviceId, requestId)
      const existing = this.#statesByUser.get(device.ownerUserId)?.entries.get(key)
      if (existing?.authoritative) continue

      acceptedCount += 1
      const nextEntry: RealtimePulseEntry = {
        deviceId: device.deviceId,
        ownerUserId: device.ownerUserId,
        requestId,
        occurredAtMs,
        minuteBucketMs: floorToMinuteMs(occurredAtMs),
        projectId,
        ...(harness ? { harness } : {}),
        model,
        totalTokens,
        costNanoUsd: toNonNegativeInt(costNanoUsd),
        authoritative: false,
      }
      const wasChanged = this.#upsertEntry(nextEntry)
      if (wasChanged) {
        if (existing) bucketChanges.push(toBucketChange(existing))
        bucketChanges.push(toBucketChange(nextEntry))
      }
    }

    // A repeated accepted pulse may coincide with a member rename.
    if (acceptedCount > 0) this.#notifyUsersDirty(new Set([device.ownerUserId]), bucketChanges)
    return acceptedCount
  }

  syncFromTurnRecords(records: readonly TelemetryTurnIngestRecord[], nowMs = Date.now()): void {
    this.sweep(nowMs)
    const dirtyUsers = new Set<number>()
    const bucketChanges: RealtimeBucketChange[] = []
    const { fromMs, toMs } = visibleMinuteRange(nowMs)

    for (const record of records) {
      for (const req of record.requests) {
        const requestId = req.requestId.trim()
        const model = req.model.trim()
        if (!requestId || !model) continue

        const occurredAtMs = resolveOccurredAtMs(req.occurredAt, nowMs)
        if (occurredAtMs === null) continue

        const harness = normalizeOptionalString(req.harness)
        const nextEntry: RealtimePulseEntry = {
          deviceId: req.deviceId,
          ownerUserId: req.ownerUserId,
          requestId,
          occurredAtMs,
          minuteBucketMs: floorToMinuteMs(occurredAtMs),
          projectId: req.projectId,
          ...(harness ? { harness } : {}),
          model,
          totalTokens: toNonNegativeInt(req.usage.totalTokens),
          costNanoUsd: toNonNegativeInt(req.costNanoUsd),
          authoritative: true,
        }
        const previous = this.#statesByUser
          .get(req.ownerUserId)
          ?.entries.get(buildEntryKey(req.deviceId, requestId))
        const changed = this.#upsertEntry(nextEntry)
        if (!changed) continue
        // Backfilled history inside the retention margin is kept for corrections,
        // but only changes to the visible window wake dashboard feeds.
        for (const entry of previous ? [previous, nextEntry] : [nextEntry]) {
          if (!inVisibleRange(entry.minuteBucketMs, fromMs, toMs)) continue
          dirtyUsers.add(req.ownerUserId)
          bucketChanges.push(toBucketChange(entry))
        }
      }
    }

    if (dirtyUsers.size > 0) this.#notifyUsersDirty(dirtyUsers, bucketChanges)
  }

  evictByDevice(deviceId: string): void {
    if (!deviceId) return
    if (this.#hydrationPromise !== null) this.#evictedDevicesDuringHydration.add(deviceId)

    const index = this.#entriesByDevice.get(deviceId)
    if (!index) return
    const state = this.#statesByUser.get(index.ownerUserId)
    if (!state) {
      this.#entriesByDevice.delete(deviceId)
      return
    }

    const bucketChanges = [...index.keys]
      .map((key) => state.entries.get(key))
      .filter((entry): entry is RealtimePulseEntry => entry !== undefined)
      .map(toBucketChange)
    for (const key of [...index.keys]) this.#removeEntry(index.ownerUserId, state, key)
    this.#notifyUsersDirty(new Set([index.ownerUserId]), bucketChanges)
  }

  evictByUser(userId: number): void {
    if (this.#hydrationPromise !== null) this.#evictedUsersDuringHydration.add(userId)
    const state = this.#statesByUser.get(userId)
    if (!state) return

    const bucketChanges = [...state.entries.values()].map(toBucketChange)
    for (const entry of state.entries.values()) {
      const deviceIndex = this.#entriesByDevice.get(entry.deviceId)
      deviceIndex?.keys.delete(buildEntryKey(entry.deviceId, entry.requestId))
      if (deviceIndex?.keys.size === 0) this.#entriesByDevice.delete(entry.deviceId)
    }
    this.#statesByUser.delete(userId)
    this.#notifyUsersDirty(new Set([userId]), bucketChanges)
  }

  seedRequests(seeds: readonly RealtimeSeedRecord[], nowMs = Date.now()): void {
    let changed = false
    const bucketChanges: RealtimeBucketChange[] = []
    for (const seed of seeds) {
      const requestId = seed.requestId.trim()
      const model = seed.model.trim()
      if (!seed.deviceId || !requestId || !model || seed.ownerUserId <= 0) continue

      const occurredAtMs = resolveOccurredAtMs(seed.occurredAt, nowMs)
      if (occurredAtMs === null) continue

      const harness = normalizeOptionalString(seed.harness ?? undefined)
      const nextEntry: RealtimePulseEntry = {
        deviceId: seed.deviceId,
        ownerUserId: seed.ownerUserId,
        requestId,
        occurredAtMs,
        minuteBucketMs: floorToMinuteMs(occurredAtMs),
        projectId: seed.projectId,
        ...(harness ? { harness } : {}),
        model,
        totalTokens: toNonNegativeInt(seed.totalTokens),
        costNanoUsd: toNonNegativeInt(seed.costNanoUsd),
        authoritative: true,
      }
      const previous = this.#statesByUser
        .get(seed.ownerUserId)
        ?.entries.get(buildEntryKey(seed.deviceId, requestId))
      // A durable record synced by this process wins over a potentially older cold-start page.
      if (previous?.authoritative) continue
      const wasChanged = this.#upsertEntry(nextEntry)
      if (wasChanged) {
        if (previous) bucketChanges.push(toBucketChange(previous))
        bucketChanges.push(toBucketChange(nextEntry))
      }
      changed = wasChanged || changed
    }

    // Seeding during hydration is silent because the first dashboard request reads after hydration.
    if (changed && this.#hydrated) {
      this.#notifyUsersDirty(new Set(seeds.map((seed) => seed.ownerUserId)), bucketChanges)
    }
  }

  async ensureHydrated(telemetryStore: TelemetryStoreContract, nowMs = Date.now()): Promise<void> {
    if (this.#hydrated) return
    if (this.#hydrationPromise !== null) return this.#hydrationPromise

    const generation = ++this.#hydrationGeneration
    this.#evictedDevicesDuringHydration.clear()
    this.#evictedUsersDuringHydration.clear()
    const sinceIso = new Date(nowMs - RETENTION_MS).toISOString()

    const promise = (async () => {
      let cursor: RealtimeSeedCursor | undefined
      while (this.#hydrationGeneration === generation) {
        const page = await telemetryStore.queryRecentRealtimeSeeds(sinceIso, {
          ...(cursor ? { after: cursor } : {}),
          limit: this.#seedPageSize,
        })
        if (this.#hydrationGeneration !== generation) return

        const hasMore = page.length > this.#seedPageSize
        const records = hasMore ? page.slice(0, this.#seedPageSize) : page
        const filteredRecords = records.filter(
          (seed) =>
            !this.#evictedDevicesDuringHydration.has(seed.deviceId) &&
            !this.#evictedUsersDuringHydration.has(seed.ownerUserId)
        )
        this.seedRequests(filteredRecords, nowMs)
        if (!hasMore || records.length === 0) break

        const nextCursor = realtimeSeedCursor(records[records.length - 1]!)
        if (cursor && seedCursorsEqual(nextCursor, cursor)) {
          throw new Error('Realtime seed page cursor did not advance.')
        }
        cursor = nextCursor
      }

      if (this.#hydrationGeneration === generation) this.#hydrated = true
    })().finally(() => {
      if (this.#hydrationGeneration === generation) {
        this.#evictedDevicesDuringHydration.clear()
        this.#evictedUsersDuringHydration.clear()
      }
      if (this.#hydrationPromise === promise) this.#hydrationPromise = null
    })

    this.#hydrationPromise = promise
    return promise
  }

  buildPersonalSnapshot(
    userId: number,
    devices: ReadonlyArray<RealtimeDeviceLabel>,
    nowMs = Date.now()
  ): OverviewRealtimeResponse {
    this.sweep(nowMs)
    const state = this.#statesByUser.get(userId)
    const deviceNameById = new Map(devices.map((device) => [device.id, device.name]))

    return this.#buildSnapshotFromAggregates(
      state?.minutes ?? emptyMap(),
      state?.devices ?? emptyMap(),
      state?.projects ?? emptyMap(),
      nowMs,
      {
        mode: 'personal',
        resolveDeviceLabel: (deviceId) =>
          deviceNameById.get(deviceId) ?? formatFallbackDeviceName(deviceId),
      }
    )
  }

  buildOrganizationSnapshot(
    members: ReadonlyArray<RealtimeMemberLabel>,
    nowMs = Date.now()
  ): OverviewRealtimeResponse {
    this.sweep(nowMs)
    const memberNameById = new Map(
      members.map((member) => [String(member.userId), member.displayName])
    )
    const minutes = new Map<number, MinuteAccumulator>()
    const memberMinutes = new Map<string, Map<number, EntityMinuteAccumulator>>()

    for (const member of members) {
      const state = this.#statesByUser.get(member.userId)
      if (!state) continue
      memberMinutes.set(String(member.userId), state.minutes)
      for (const [minute, acc] of state.minutes) {
        const aggregate = minutes.get(minute)
        if (aggregate) addAccumulator(aggregate, acc)
        else minutes.set(minute, { ...acc })
      }
    }

    return this.#buildSnapshotFromAggregates(minutes, memberMinutes, emptyMap(), nowMs, {
      mode: 'organization',
      resolveMemberLabel: (userId) => memberNameById.get(userId) ?? `成员 #${userId}`,
    })
  }

  buildPersonalBucketSnapshot(
    userId: number,
    devices: ReadonlyArray<RealtimeDeviceLabel>,
    nowMs = Date.now()
  ): RealtimeBucketPayload {
    this.sweep(nowMs)
    const state = this.#statesByUser.get(userId)
    if (!state) return { buckets: [], labels: [] }
    const deviceLabels = new Map(devices.map((device) => [device.id, device.name]))
    const { fromMs, toMs } = visibleMinuteRange(nowMs)
    const buckets: RealtimeBucketRow[] = []
    const labels: RealtimeBucketLabel[] = []

    for (const [minute, acc] of state.minutes) {
      if (inVisibleRange(minute, fromMs, toMs)) buckets.push(toBucketRow('total', '', minute, acc))
    }
    for (const [deviceId, byMinute] of state.devices) {
      const visible = entriesInRange(byMinute, fromMs, toMs)
      if (!visible.length) continue
      labels.push([
        'device',
        deviceId,
        deviceLabels.get(deviceId) ?? formatFallbackDeviceName(deviceId),
      ])
      for (const [minute, acc] of visible)
        buckets.push(toBucketRow('device', deviceId, minute, acc))
    }
    for (const [projectKey, byMinute] of state.projects) {
      const visible = entriesInRange(byMinute, fromMs, toMs)
      if (!visible.length) continue
      labels.push(['project', projectKey, formatProjectRankingLabel(projectKey)])
      for (const [minute, acc] of visible)
        buckets.push(toBucketRow('project', projectKey, minute, acc))
    }
    return sortBucketPayload(buckets, labels)
  }

  buildPersonalBucketDelta(
    userId: number,
    devices: ReadonlyArray<RealtimeDeviceLabel>,
    changes: readonly RealtimeBucketChange[],
    nowMs = Date.now()
  ): RealtimeBucketPayload {
    this.sweep(nowMs)
    const state = this.#statesByUser.get(userId)
    const deviceLabels = new Map(devices.map((device) => [device.id, device.name]))
    const { fromMs, toMs } = visibleMinuteRange(nowMs)
    const bucketCells = new Map<string, RealtimeBucketRow>()
    const labelCells = new Map<string, RealtimeBucketLabel>()

    for (const change of changes) {
      if (change.ownerUserId !== userId) continue
      if (change.labelOnly === 'device' && change.deviceId) {
        const visible = hasVisibleBuckets(state?.devices.get(change.deviceId), fromMs, toMs)
        labelCells.set(
          `device\0${change.deviceId}`,
          visible
            ? [
                'device',
                change.deviceId,
                deviceLabels.get(change.deviceId) ?? formatFallbackDeviceName(change.deviceId),
              ]
            : ['device', change.deviceId, null]
        )
        continue
      }
      if (!inVisibleRange(change.minuteBucketMs, fromMs, toMs)) continue
      const minute = change.minuteBucketMs
      setBucketCell(bucketCells, 'total', '', minute, state?.minutes.get(minute))
      if (change.deviceId) {
        setBucketCell(
          bucketCells,
          'device',
          change.deviceId,
          minute,
          state?.devices.get(change.deviceId)?.get(minute)
        )
        const deviceVisible = hasVisibleBuckets(state?.devices.get(change.deviceId), fromMs, toMs)
        labelCells.set(
          `device\0${change.deviceId}`,
          deviceVisible
            ? [
                'device',
                change.deviceId,
                deviceLabels.get(change.deviceId) ?? formatFallbackDeviceName(change.deviceId),
              ]
            : ['device', change.deviceId, null]
        )
      }
      if (change.projectKey) {
        setBucketCell(
          bucketCells,
          'project',
          change.projectKey,
          minute,
          state?.projects.get(change.projectKey)?.get(minute)
        )
        const projectVisible = hasVisibleBuckets(
          state?.projects.get(change.projectKey),
          fromMs,
          toMs
        )
        labelCells.set(
          `project\0${change.projectKey}`,
          projectVisible
            ? ['project', change.projectKey, formatProjectRankingLabel(change.projectKey)]
            : ['project', change.projectKey, null]
        )
      }
    }

    return sortBucketPayload([...bucketCells.values()], [...labelCells.values()])
  }

  buildOrganizationBucketSnapshot(
    members: ReadonlyArray<RealtimeMemberLabel>,
    nowMs = Date.now()
  ): RealtimeBucketPayload {
    this.sweep(nowMs)
    const { fromMs, toMs } = visibleMinuteRange(nowMs)
    const totalByMinute = new Map<number, MinuteAccumulator>()
    const buckets: RealtimeBucketRow[] = []
    const labels: RealtimeBucketLabel[] = []

    for (const member of members) {
      const state = this.#statesByUser.get(member.userId)
      if (!state) continue
      let hasVisibleData = false
      for (const [minute, acc] of state.minutes) {
        if (!inVisibleRange(minute, fromMs, toMs)) continue
        hasVisibleData = true
        const total = totalByMinute.get(minute)
        if (total) addAccumulator(total, acc)
        else totalByMinute.set(minute, { ...acc })
        buckets.push(toBucketRow('member', String(member.userId), minute, acc))
      }
      if (hasVisibleData) labels.push(['member', String(member.userId), member.displayName])
    }
    for (const [minute, acc] of totalByMinute) buckets.push(toBucketRow('total', '', minute, acc))
    return sortBucketPayload(buckets, labels)
  }

  buildOrganizationBucketDelta(
    members: ReadonlyArray<RealtimeMemberLabel>,
    changes: readonly RealtimeBucketChange[],
    nowMs = Date.now()
  ): RealtimeBucketPayload {
    this.sweep(nowMs)
    const allowed = new Map(members.map((member) => [member.userId, member]))
    const { fromMs, toMs } = visibleMinuteRange(nowMs)
    const changedUsersByMinute = new Map<number, Set<number>>()
    for (const change of changes) {
      if (
        !allowed.has(change.ownerUserId) ||
        !inVisibleRange(change.minuteBucketMs, fromMs, toMs)
      ) {
        continue
      }
      let ids = changedUsersByMinute.get(change.minuteBucketMs)
      if (!ids) {
        ids = new Set()
        changedUsersByMinute.set(change.minuteBucketMs, ids)
      }
      ids.add(change.ownerUserId)
    }

    const bucketCells = new Map<string, RealtimeBucketRow>()
    const labels: RealtimeBucketLabel[] = []
    for (const [minute, userIds] of changedUsersByMinute) {
      const overall = emptyAccumulator()
      for (const member of members) {
        const acc = this.#statesByUser.get(member.userId)?.minutes.get(minute)
        if (acc) addAccumulator(overall, acc)
      }
      setBucketCell(bucketCells, 'total', '', minute, overall)
      for (const userId of userIds) {
        const member = allowed.get(userId)!
        const state = this.#statesByUser.get(userId)
        const acc = state?.minutes.get(minute)
        setBucketCell(bucketCells, 'member', String(userId), minute, acc)
        labels.push([
          'member',
          String(userId),
          hasVisibleBuckets(state?.minutes, fromMs, toMs) ? member.displayName : null,
        ])
      }
    }
    return sortBucketPayload([...bucketCells.values()], labels)
  }

  onUsersDirty(listener: RealtimeUsersDirtyListener): () => void {
    this.#dirtyListeners.add(listener)
    return () => this.#dirtyListeners.delete(listener)
  }

  sweep(nowMs = Date.now()): number {
    const cutoffMs = nowMs - RETENTION_MS
    const cutoffMinuteMs = floorToMinuteMs(cutoffMs)
    let evicted = 0

    for (const [ownerUserId, state] of this.#statesByUser) {
      const expiryBuckets = [...state.expiryKeysByMinute.entries()]
      for (const [minuteBucketMs, keys] of expiryBuckets) {
        if (minuteBucketMs > cutoffMinuteMs) continue
        for (const key of [...keys]) {
          const entry = state.entries.get(key)
          if (entry && entry.occurredAtMs < cutoffMs) {
            this.#removeEntry(ownerUserId, state, key)
            evicted += 1
          }
        }
      }
    }

    return evicted
  }

  clear(): void {
    this.#hydrationGeneration += 1
    this.#statesByUser.clear()
    this.#entriesByDevice.clear()
    this.#evictedDevicesDuringHydration.clear()
    this.#evictedUsersDuringHydration.clear()
    this.#hydrated = false
    this.#hydrationPromise = null
  }

  override dispose(): void {
    if (this.#sweepTimer !== null) {
      clearInterval(this.#sweepTimer)
      this.#sweepTimer = null
    }
  }

  #upsertEntry(entry: RealtimePulseEntry): boolean {
    const state = this.#getOrCreateState(entry.ownerUserId)
    const key = buildEntryKey(entry.deviceId, entry.requestId)
    const existing = state.entries.get(key)
    if (existing && areEntriesEqual(existing, entry)) return false
    if (existing) this.#removeContribution(state, key, existing)

    state.entries.set(key, entry)
    this.#addContribution(state, key, entry)
    let deviceIndex = this.#entriesByDevice.get(entry.deviceId)
    if (!deviceIndex) {
      deviceIndex = { ownerUserId: entry.ownerUserId, keys: new Set() }
      this.#entriesByDevice.set(entry.deviceId, deviceIndex)
    }
    deviceIndex.keys.add(key)
    return true
  }

  #getOrCreateState(userId: number): UserRealtimeState {
    let state = this.#statesByUser.get(userId)
    if (!state) {
      state = {
        entries: new Map(),
        minutes: new Map(),
        devices: new Map(),
        projects: new Map(),
        expiryKeysByMinute: new Map(),
      }
      this.#statesByUser.set(userId, state)
    }
    return state
  }

  #addContribution(state: UserRealtimeState, key: string, entry: RealtimePulseEntry): void {
    let minute = state.minutes.get(entry.minuteBucketMs)
    if (!minute) {
      minute = emptyAccumulator()
      state.minutes.set(entry.minuteBucketMs, minute)
    }
    minute.totalTokens += entry.totalTokens
    minute.costNanoUsd += entry.costNanoUsd
    minute.requestCount += 1

    addEntityContribution(state.devices, entry.deviceId, entry)
    addEntityContribution(state.projects, projectKeyOf(entry), entry)
    addExpiryKey(state.expiryKeysByMinute, entry.minuteBucketMs, key)
  }

  #removeContribution(state: UserRealtimeState, key: string, entry: RealtimePulseEntry): void {
    const minute = state.minutes.get(entry.minuteBucketMs)
    if (minute) {
      minute.totalTokens -= entry.totalTokens
      minute.costNanoUsd -= entry.costNanoUsd
      minute.requestCount -= 1
      if (minute.requestCount <= 0) state.minutes.delete(entry.minuteBucketMs)
    }

    removeEntityContribution(state.devices, entry.deviceId, entry)
    removeEntityContribution(state.projects, projectKeyOf(entry), entry)
    removeExpiryKey(state.expiryKeysByMinute, entry.minuteBucketMs, key)
  }

  #removeEntry(ownerUserId: number, state: UserRealtimeState, key: string): void {
    const entry = state.entries.get(key)
    if (!entry) return
    this.#removeContribution(state, key, entry)
    state.entries.delete(key)

    const deviceIndex = this.#entriesByDevice.get(entry.deviceId)
    deviceIndex?.keys.delete(key)
    if (deviceIndex?.keys.size === 0) this.#entriesByDevice.delete(entry.deviceId)
    if (state.entries.size === 0) this.#statesByUser.delete(ownerUserId)
  }

  #buildSnapshotFromAggregates(
    minutes: ReadonlyMap<number, MinuteAccumulator>,
    primaryEntities: ReadonlyMap<string, Map<number, EntityMinuteAccumulator>>,
    projects: ReadonlyMap<string, Map<number, EntityMinuteAccumulator>>,
    nowMs: number,
    scope:
      | { mode: 'personal'; resolveDeviceLabel: (deviceId: string) => string }
      | { mode: 'organization'; resolveMemberLabel: (userIdKey: string) => string }
  ): OverviewRealtimeResponse {
    const currentMinuteStartMs = floorToMinuteMs(nowMs)
    const fromMs = currentMinuteStartMs - (REALTIME_WINDOW_MINUTES - 1) * MINUTE_MS
    const points: OverviewRealtimeMinutePoint[] = []
    let sumTotalTokens = 0
    let sumCostNanoUsd = 0
    let sumRequestCount = 0

    for (let index = 0; index < REALTIME_WINDOW_MINUTES; index++) {
      const bucketStartMs = fromMs + index * MINUTE_MS
      const acc = minutes.get(bucketStartMs)
      sumTotalTokens += acc?.totalTokens ?? 0
      sumCostNanoUsd += acc?.costNanoUsd ?? 0
      sumRequestCount += acc?.requestCount ?? 0
      points.push({
        bucketStart: new Date(bucketStartMs).toISOString(),
        totalTokens: acc?.totalTokens ?? 0,
        estimatedCostUsd: acc ? nanoUsdToUsd(acc.costNanoUsd) : 0,
        turnCount: 0,
        requestCount: acc?.requestCount ?? 0,
      })
    }

    const rankings =
      scope.mode === 'personal'
        ? {
            devices: buildEntityRankings(
              primaryEntities,
              scope.resolveDeviceLabel,
              fromMs,
              currentMinuteStartMs
            ),
            projects: buildEntityRankings(
              projects,
              formatProjectRankingLabel,
              fromMs,
              currentMinuteStartMs
            ),
          }
        : {
            members: buildEntityRankings(
              primaryEntities,
              scope.resolveMemberLabel,
              fromMs,
              currentMinuteStartMs
            ),
          }

    return {
      generatedAt: new Date(nowMs).toISOString(),
      windowMinutes: REALTIME_WINDOW_MINUTES,
      points,
      totals: {
        totalTokens: sumTotalTokens,
        estimatedCostUsd: nanoUsdToUsd(sumCostNanoUsd),
        turnCount: 0,
        requestCount: sumRequestCount,
      },
      rankings,
    }
  }

  #notifyUsersDirty(
    userIds: ReadonlySet<number>,
    changes: readonly RealtimeBucketChange[] = []
  ): void {
    for (const listener of this.#dirtyListeners) {
      try {
        listener(userIds, changes)
      } catch {
        // Listener failures must never disrupt realtime telemetry ingestion.
      }
    }
  }
}

function emptyMap<K, V>(): Map<K, V> {
  return new Map<K, V>()
}

function emptyAccumulator(): MinuteAccumulator {
  return { totalTokens: 0, costNanoUsd: 0, requestCount: 0 }
}

/** Aggregation key of a project group: its wire ID, or the shared unassigned group. */
function projectKeyOf(entry: RealtimePulseEntry): string {
  return normalizeProjectRankingKey(entry.projectId ?? '')
}

function toBucketChange(entry: RealtimePulseEntry): RealtimeBucketChange {
  return {
    ownerUserId: entry.ownerUserId,
    minuteBucketMs: entry.minuteBucketMs,
    deviceId: entry.deviceId,
    projectKey: projectKeyOf(entry),
  }
}

function visibleMinuteRange(nowMs: number): { fromMs: number; toMs: number } {
  const toMs = floorToMinuteMs(nowMs)
  return {
    fromMs: toMs - (REALTIME_WINDOW_MINUTES - 1) * MINUTE_MS,
    toMs,
  }
}

function inVisibleRange(minute: number, fromMs: number, toMs: number): boolean {
  return minute >= fromMs && minute <= toMs
}

function entriesInRange(
  values: ReadonlyMap<number, EntityMinuteAccumulator>,
  fromMs: number,
  toMs: number
): Array<[number, EntityMinuteAccumulator]> {
  return [...values.entries()].filter(([minute]) => inVisibleRange(minute, fromMs, toMs))
}

function hasVisibleBuckets(
  values: ReadonlyMap<number, EntityMinuteAccumulator> | undefined,
  fromMs: number,
  toMs: number
): boolean {
  if (!values) return false
  for (const minute of values.keys()) {
    if (inVisibleRange(minute, fromMs, toMs)) return true
  }
  return false
}

function toBucketRow(
  kind: RealtimeBucketKind,
  key: string,
  minuteBucketMs: number,
  acc: MinuteAccumulator
): RealtimeBucketRow {
  return [kind, key, minuteBucketMs / MINUTE_MS, acc.totalTokens, acc.costNanoUsd, acc.requestCount]
}

function setBucketCell(
  cells: Map<string, RealtimeBucketRow>,
  kind: RealtimeBucketKind,
  key: string,
  minuteBucketMs: number,
  acc: MinuteAccumulator | undefined
): void {
  const row = toBucketRow(kind, key, minuteBucketMs, acc ?? emptyAccumulator())
  cells.set(`${kind}\0${key}\0${row[2]}`, row)
}

function sortBucketPayload(
  buckets: RealtimeBucketRow[],
  labels: RealtimeBucketLabel[]
): RealtimeBucketPayload {
  const uniqueLabels = new Map<string, RealtimeBucketLabel>()
  for (const label of labels) uniqueLabels.set(`${label[0]}\0${label[1]}`, label)
  const kindOrder: Record<RealtimeBucketKind, number> = {
    total: 0,
    device: 1,
    project: 2,
    member: 3,
  }
  return {
    buckets: buckets.sort(
      (a, b) => kindOrder[a[0]] - kindOrder[b[0]] || a[1].localeCompare(b[1]) || a[2] - b[2]
    ),
    labels: [...uniqueLabels.values()].sort(
      (a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])
    ),
  }
}

function addAccumulator(target: MinuteAccumulator, value: MinuteAccumulator): void {
  target.totalTokens += value.totalTokens
  target.costNanoUsd += value.costNanoUsd
  target.requestCount += value.requestCount
}

function addEntityContribution(
  byEntity: Map<string, Map<number, EntityMinuteAccumulator>>,
  entityKey: string,
  entry: RealtimePulseEntry
): void {
  let buckets = byEntity.get(entityKey)
  if (!buckets) {
    buckets = new Map()
    byEntity.set(entityKey, buckets)
  }
  let acc = buckets.get(entry.minuteBucketMs)
  if (!acc) {
    acc = emptyAccumulator()
    buckets.set(entry.minuteBucketMs, acc)
  }
  acc.totalTokens += entry.totalTokens
  acc.costNanoUsd += entry.costNanoUsd
  acc.requestCount += 1
}

function removeEntityContribution(
  byEntity: Map<string, Map<number, EntityMinuteAccumulator>>,
  entityKey: string,
  entry: RealtimePulseEntry
): void {
  const buckets = byEntity.get(entityKey)
  const acc = buckets?.get(entry.minuteBucketMs)
  if (!buckets || !acc) return
  acc.totalTokens -= entry.totalTokens
  acc.costNanoUsd -= entry.costNanoUsd
  acc.requestCount -= 1
  if (acc.requestCount <= 0) buckets.delete(entry.minuteBucketMs)
  if (buckets.size === 0) byEntity.delete(entityKey)
}

function addExpiryKey(byMinute: Map<number, Set<string>>, minute: number, key: string): void {
  let keys = byMinute.get(minute)
  if (!keys) {
    keys = new Set()
    byMinute.set(minute, keys)
  }
  keys.add(key)
}

function removeExpiryKey(byMinute: Map<number, Set<string>>, minute: number, key: string): void {
  const keys = byMinute.get(minute)
  if (!keys) return
  keys.delete(key)
  if (keys.size === 0) byMinute.delete(minute)
}

function buildEntityRankings(
  byEntity: ReadonlyMap<string, Map<number, EntityMinuteAccumulator>>,
  resolveLabel: (key: string) => string,
  fromMs: number,
  currentMinuteStartMs: number
): OverviewRealtimeRankingItem[] {
  const items: OverviewRealtimeRankingItem[] = []

  for (const [key, buckets] of byEntity) {
    const ordered = [...buckets.entries()]
      .filter(
        ([minute, acc]) => minute >= fromMs && minute <= currentMinuteStartMs && acc.totalTokens > 0
      )
      .sort((a, b) => a[0] - b[0])
    if (ordered.length === 0) continue

    const minuteTokens = ordered.map(([, acc]) => acc.totalTokens)
    const minuteCosts = ordered.map(([, acc]) => nanoUsdToUsd(acc.costNanoUsd))
    const lastIndex = ordered.length - 1
    const lastBucketMs = ordered[lastIndex]![0]

    items.push({
      key,
      label: resolveLabel(key),
      activeMinutes: ordered.length,
      lastBucketStart: new Date(lastBucketMs).toISOString(),
      latestTokens: minuteTokens[lastIndex]!,
      medianTokens: Math.round(computeMedian(minuteTokens)),
      maxTokens: Math.max(...minuteTokens),
      latestCostUsd: roundUsd4(minuteCosts[lastIndex]!),
      medianCostUsd: roundUsd4(computeMedian(minuteCosts)),
      maxCostUsd: roundUsd4(Math.max(...minuteCosts)),
    })
  }

  return items.sort((a, b) => {
    if (b.latestTokens !== a.latestTokens) return b.latestTokens - a.latestTokens
    if (b.lastBucketStart !== a.lastBucketStart) {
      return b.lastBucketStart.localeCompare(a.lastBucketStart)
    }
    // Renaming a project must not reorder equal rows.
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function roundUsd4(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 10_000) / 10_000
}

function areEntriesEqual(a: RealtimePulseEntry, b: RealtimePulseEntry): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.ownerUserId === b.ownerUserId &&
    a.requestId === b.requestId &&
    a.occurredAtMs === b.occurredAtMs &&
    a.minuteBucketMs === b.minuteBucketMs &&
    a.projectId === b.projectId &&
    a.harness === b.harness &&
    a.model === b.model &&
    a.totalTokens === b.totalTokens &&
    a.costNanoUsd === b.costNanoUsd &&
    a.authoritative === b.authoritative
  )
}

function realtimeSeedCursor(seed: RealtimeSeedRecord): RealtimeSeedCursor {
  return {
    occurredAt: new Date(resolveSeedTimestamp(seed.occurredAt)).toISOString(),
    deviceId: seed.deviceId,
    sessionId: seed.sessionId ?? '',
    turnId: seed.turnId ?? '',
    requestId: seed.requestId,
  }
}

function resolveSeedTimestamp(value: RealtimeSeedRecord['occurredAt']): number {
  if (value instanceof Date) return value.getTime()
  return typeof value === 'number' ? value : Date.parse(value)
}

/** Compare cursors in descending SQL order. A later result page must be smaller. */
function seedCursorsEqual(a: RealtimeSeedCursor, b: RealtimeSeedCursor): boolean {
  if (Date.parse(a.occurredAt) !== Date.parse(b.occurredAt)) return false
  for (const field of ['deviceId', 'sessionId', 'turnId', 'requestId'] as const) {
    if (a[field] !== b[field]) return false
  }
  return true
}

function buildEntryKey(deviceId: string, requestId: string): string {
  return `${deviceId}\u0000${requestId}`
}

function floorToMinuteMs(epochMs: number): number {
  return Math.floor(epochMs / MINUTE_MS) * MINUTE_MS
}

function resolveOccurredAtMs(
  raw: number | string | Date | undefined,
  nowMs: number
): number | null {
  let parsedMs: number
  if (raw === undefined) parsedMs = nowMs
  else if (raw instanceof Date) parsedMs = raw.getTime()
  else if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    parsedMs = Math.trunc(raw)
  } else {
    const trimmed = raw.trim()
    parsedMs = trimmed.length === 0 ? nowMs : Date.parse(trimmed)
  }

  if (!Number.isFinite(parsedMs) || parsedMs < nowMs - RETENTION_MS) return null
  return parsedMs > nowMs + FUTURE_CLAMP_TOLERANCE_MS ? nowMs : parsedMs
}

function toNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function formatFallbackDeviceName(deviceId: string): string {
  return deviceId.slice(0, 8)
}
