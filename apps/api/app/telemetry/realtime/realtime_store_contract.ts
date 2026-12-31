import type {
  OverviewRealtimeResponse,
  RealtimeBucketLabel,
  RealtimeBucketRow,
  TelemetryRealtimeIngestInput,
  TelemetryTurnIngestRecord,
} from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import type {
  RealtimeSeedRecord,
  TelemetryStoreContract,
} from '#telemetry/contracts/telemetry_store_contract'

export type { RealtimeSeedRecord }

export interface RealtimePulseEntry {
  deviceId: string
  ownerUserId: number
  requestId: string
  occurredAtMs: number
  minuteBucketMs: number
  projectId: string | null
  harness?: string
  model: string
  totalTokens: number
  costNanoUsd: number
  /** True once finalized via durable turn ingestion or DB hydration; prevents stale mid-turn pulses from overwriting final counts. */
  authoritative?: boolean
}

export interface RealtimeDeviceLabel {
  id: string
  name: string
}

export interface RealtimeMemberLabel {
  userId: number
  displayName: string
}

export interface RealtimeBucketChange {
  ownerUserId: number
  minuteBucketMs: number
  deviceId?: string
  projectKey?: string
  labelOnly?: 'device'
}

export interface RealtimeBucketPayload {
  buckets: RealtimeBucketRow[]
  labels: RealtimeBucketLabel[]
}

export type RealtimeUsersDirtyListener = (
  userIds: ReadonlySet<number>,
  changes?: readonly RealtimeBucketChange[]
) => void

/**
 * Abstract port for TokTaken's 35-minute ephemeral real-time request store
 * powering the 30-minute live dashboard and WebSocket push notifications with
 * zero OLAP SQL queries on the read/ingest hot path.
 */
export abstract class RealtimeTelemetryStoreContract {
  abstract ingestRealtime(
    input: TelemetryRealtimeIngestInput,
    device: AuthenticatedDeviceContext,
    nowMs?: number
  ): number

  abstract syncFromTurnRecords(records: readonly TelemetryTurnIngestRecord[], nowMs?: number): void

  abstract evictByDevice(deviceId: string): void

  abstract evictByUser(userId: number): void

  abstract seedRequests(seeds: readonly RealtimeSeedRecord[], nowMs?: number): void

  abstract ensureHydrated(telemetryStore: TelemetryStoreContract, nowMs?: number): Promise<void>

  abstract buildPersonalSnapshot(
    userId: number,
    devices: ReadonlyArray<RealtimeDeviceLabel>,
    nowMs?: number
  ): OverviewRealtimeResponse

  abstract buildOrganizationSnapshot(
    members: ReadonlyArray<RealtimeMemberLabel>,
    nowMs?: number
  ): OverviewRealtimeResponse

  buildPersonalBucketSnapshot(
    _userId: number,
    _devices: ReadonlyArray<RealtimeDeviceLabel>,
    _nowMs?: number
  ): RealtimeBucketPayload {
    return { buckets: [], labels: [] }
  }

  buildPersonalBucketDelta(
    _userId: number,
    _devices: ReadonlyArray<RealtimeDeviceLabel>,
    _changes: readonly RealtimeBucketChange[],
    _nowMs?: number
  ): RealtimeBucketPayload {
    return { buckets: [], labels: [] }
  }

  buildOrganizationBucketSnapshot(
    _members: ReadonlyArray<RealtimeMemberLabel>,
    _nowMs?: number
  ): RealtimeBucketPayload {
    return { buckets: [], labels: [] }
  }

  buildOrganizationBucketDelta(
    _members: ReadonlyArray<RealtimeMemberLabel>,
    _changes: readonly RealtimeBucketChange[],
    _nowMs?: number
  ): RealtimeBucketPayload {
    return { buckets: [], labels: [] }
  }

  abstract onUsersDirty(listener: RealtimeUsersDirtyListener): () => void

  abstract clear(): void

  dispose(): void {}
}
