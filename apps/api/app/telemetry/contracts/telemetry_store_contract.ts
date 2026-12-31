import type {
  HealthDependencyStatus,
  TelemetryBreakdownItem,
  TelemetryBreakdownQuery,
  TelemetryFilterValues,
  TelemetryFilterValuesQuery,
  TelemetryRecentTurnItem,
  TelemetryRecentTurnsQuery,
  TelemetryStoreDriverName,
  TelemetrySummaryMetrics,
  TelemetrySummaryQuery,
  TelemetryTimeSeriesPoint,
  TelemetryTimeSeriesQuery,
  TelemetryTurnBatchIngestResponse,
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'

export interface FlushDirtyRollupsOptions {
  maxBuckets?: number
  bypassQuietPeriod?: boolean
  now?: Date
  ownerUserId?: number
}

export interface FlushDirtyRollupsResult {
  processedBuckets: number
  processedUsers: number
}

export interface RollupQueueStatus {
  supported: boolean
  dirtyBucketCount: number | null
  oldestDirtyBucketAt: string | null
  oldestEnqueuedAt: string | null
}

export interface BackfillRollupsOptions {
  ownerUserId?: number
  from?: string
  to?: string
}

export interface BackfillRollupsResult {
  processedUsers: number
  processedHours: number
}

export interface RepriceUsageSnapshot {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl: Record<string, number>
}

export interface RepriceCostEstimate {
  costNanoUsd: number
  cacheSavingsNanoUsd: number
}

export interface RepriceTelemetryOptions {
  modelPrefix?: string
  from?: string
  to?: string
  flush?: boolean
  estimateCostNano: (model: string, usage: RepriceUsageSnapshot) => RepriceCostEstimate
}

export interface RepriceTelemetryResult {
  scannedRequests: number
  updatedRequests: number
  updatedTurns: number
  dirtyBucketsMarked: number
  flushedBuckets: number
}

export interface EmbeddedRollupWorkerOptions {
  intervalMs: number
  batchSize?: number
  onError?: (error: unknown) => void
}

export interface RealtimeSeedRecord {
  deviceId: string
  ownerUserId: number
  requestId: string
  /** Durable telemetry identity fields used to make equal-time pagination stable. */
  sessionId?: string
  turnId?: string
  occurredAt: string | number | Date
  projectId: string | null
  harness: string | null
  model: string
  totalTokens: number
  costNanoUsd: number
}

export interface RealtimeSeedCursor {
  occurredAt: string
  deviceId: string
  sessionId: string
  turnId: string
  requestId: string
}

export interface RealtimeSeedQueryOptions {
  /** Exclusive keyset cursor in descending `(occurredAt, deviceId, sessionId, turnId, requestId)` order. */
  after?: RealtimeSeedCursor
  /** Requested page size. Drivers may return one additional row to signal another page. */
  limit?: number
}

/**
 * Storage-agnostic port for TokTaken's time-series / OLAP telemetry subsystem.
 *
 * All ingestion pipelines and analytical services MUST depend only on this contract
 * (injected via AdonisJS IoC container) so the underlying time-series engine can start
 * on PostgreSQL/TimescaleDB and later swap to Apache Doris (or dual-write during migration)
 * without modifying controllers, validators, or domain services.
 */
export abstract class TelemetryStoreContract {
  abstract readonly driverName: TelemetryStoreDriverName | (string & {})

  #rollupWorkerTimer: ReturnType<typeof setInterval> | null = null
  #rollupWorkerInFlight: Promise<void> | null = null
  #rollupWorkerStopping = false

  /**
   * Append a normalized logical turn aggregate together with its 1..N underlying
   * LLM request observations in an idempotent, append-only manner.
   */
  abstract ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse>

  /**
   * Append a batch of normalized logical turns together with their underlying
   * LLM request observations in an idempotent, append-only manner.
   */
  abstract ingestTurnBatch(
    records: readonly TelemetryTurnIngestRecord[],
    /** Report only committed observations for realtime reconciliation. */
    onAccepted?: (accepted: TelemetryTurnIngestRecord[]) => void
  ): Promise<TelemetryTurnBatchIngestResponse>

  /**
   * Execute a bucketed time-series analytical query.
   */
  abstract queryTimeSeries(query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]>

  /**
   * Execute a summary KPI aggregation query over a time range.
   */
  abstract querySummary(query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics>

  /**
   * Group requests across the full range before selecting leaders or applying a page.
   * keyPage uses an exclusive cursor over immutable dimension keys. Drivers must support
   * pages of 1,000 groups (10,000 for pairs) and return a short page only at the end.
   * Without keyPage this returns the existing token-ordered display slice.
   */
  abstract queryBreakdown(query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]>

  /**
   * Retrieve the most recent logical turns with their distinct models list.
   */
  abstract queryRecentTurns(query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]>

  /**
   * Retrieve distinct filterable dimension values observed in the requested time range.
   */
  abstract queryFilterValues(query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues>

  /**
   * Permanently remove all telemetry turn and request observations belonging to a single device.
   */
  abstract deleteByDevice(
    deviceId: string
  ): Promise<{ deletedTurns: number; deletedRequests: number }>

  /**
   * Report connectivity and readiness of the backing telemetry store.
   */
  abstract healthCheck(): Promise<HealthDependencyStatus>

  /**
   * Optional bounded cold-start hydration page ordered by the stable compound cursor.
   * Drivers may return one row beyond `limit` to signal another page.
   */
  async queryRecentRealtimeSeeds(
    _sinceIso: string,
    _options: RealtimeSeedQueryOptions = {}
  ): Promise<RealtimeSeedRecord[]> {
    return []
  }

  /**
   * Optional background maintenance hook to drain dirty hour buckets and recompute
   * pre-aggregated 1h/1d rollups. Defaults to a no-op for drivers without software rollups.
   */
  async flushDirtyRollups(_options?: FlushDirtyRollupsOptions): Promise<FlushDirtyRollupsResult> {
    return { processedBuckets: 0, processedUsers: 0 }
  }

  /** Returns aggregate dirty-queue status without scanning telemetry fact tables. */
  async getRollupQueueStatus(): Promise<RollupQueueStatus> {
    return {
      supported: false,
      dirtyBucketCount: null,
      oldestDirtyBucketAt: null,
      oldestEnqueuedAt: null,
    }
  }

  /**
   * Optional operational maintenance hook to rebuild 1h/1d rollups from raw fact tables.
   */
  async backfillRollups(_options?: BackfillRollupsOptions): Promise<BackfillRollupsResult> {
    return { processedUsers: 0, processedHours: 0 }
  }

  /**
   * Optional operational maintenance hook to re-evaluate materialized Nano-USD costs on
   * historical requests/turns and mark affected rollup buckets dirty.
   */
  async repriceTelemetry(_options: RepriceTelemetryOptions): Promise<RepriceTelemetryResult> {
    return {
      scannedRequests: 0,
      updatedRequests: 0,
      updatedTurns: 0,
      dirtyBucketsMarked: 0,
      flushedBuckets: 0,
    }
  }

  /**
   * Starts a periodic non-overlapping background loop calling `flushDirtyRollups`.
   * Errors are forwarded to `onError` and never crash the host process.
   */
  startEmbeddedRollupWorker(options: EmbeddedRollupWorkerOptions): void {
    if (this.#rollupWorkerTimer !== null) {
      return
    }

    const intervalMs = Math.max(250, Math.trunc(options.intervalMs))
    const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 100))
    this.#rollupWorkerStopping = false

    const runTick = () => {
      if (this.#rollupWorkerStopping || this.#rollupWorkerInFlight !== null) {
        return
      }

      const tickPromise = this.flushDirtyRollups({
        maxBuckets: batchSize,
        bypassQuietPeriod: false,
      })
        .then(() => undefined)
        .catch((error) => {
          options.onError?.(error)
        })
        .finally(() => {
          this.#rollupWorkerInFlight = null
        })

      this.#rollupWorkerInFlight = tickPromise
    }

    const timer = setInterval(runTick, intervalMs)
    timer.unref?.()
    this.#rollupWorkerTimer = timer
  }

  /**
   * Stops the embedded rollup worker loop and awaits any in-flight tick.
   */
  async stopEmbeddedRollupWorker(): Promise<void> {
    this.#rollupWorkerStopping = true
    if (this.#rollupWorkerTimer !== null) {
      clearInterval(this.#rollupWorkerTimer)
      this.#rollupWorkerTimer = null
    }

    if (this.#rollupWorkerInFlight !== null) {
      await Promise.allSettled([this.#rollupWorkerInFlight])
      this.#rollupWorkerInFlight = null
    }
  }

  get isEmbeddedRollupWorkerRunning(): boolean {
    return this.#rollupWorkerTimer !== null
  }

  /**
   * Optional graceful shutdown hook for flushing buffers, stopping background timers,
   * or closing connection pools.
   */
  async dispose(): Promise<void> {
    await this.stopEmbeddedRollupWorker()
  }
}
