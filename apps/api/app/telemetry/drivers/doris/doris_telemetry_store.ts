import type { DorisTelemetryDriverConfig } from '#config/telemetry'
import { TelemetryDriverNotImplementedException } from '#exceptions/telemetry_exception'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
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

/**
 * Apache Doris adapter skeleton for the pluggable telemetry store.
 *
 * Planned architecture when migrating OLAP / time-series storage to Apache Doris:
 * - Write path (`ingestTurn`): Dual HTTP Stream Load (JSON / NDJSON batching) against `feHttpUrl`
 *   targeting partitioned `turnsTable` (`telemetry_turns`) and `requestsTable` (`telemetry_requests`)
 *   UNIQUE/DUPLICATE KEY tables, mapping `cache_write_by_ttl` to Doris `MAP<INT, BIGINT>` columns.
 * - Read path (`queryTimeSeries`, `querySummary`, `queryBreakdown`, `queryRecentTurns`,
 *   `queryFilterValues`): MySQL-protocol pool against `mysqlHost:mysqlPort` using Doris
 *   analytical functions and rollups / materialized views. Must preserve zero-duration exclusion
 *   (`duration_ms > 0`), weighted output speed (`outputTokensPerSec`), and optional per-turn
 *   capping (`maxTurnDurationMs`) + breakdown turn durations (`includeTurnDuration`).
 * - Stream Load must preserve BIGINT duration_ms/ttft_ms and nullable turn duration_source.
 *   Use the same expression in raw summary, time series, breakdown and rollup builds:
 *   SUM(CASE WHEN duration_ms > 0 THEN CASE WHEN duration_source IN ('native', 'derived')
 *     THEN duration_ms ELSE LEAST(duration_ms, ?) END END). Omit LEAST for uncapped reads.
 *   Legacy NULL falls through to ELSE. Divide by the positive-duration count only.
 */
export default class DorisTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'doris' as const

  constructor(private readonly config: DorisTelemetryDriverConfig) {
    super()
  }

  async ingestTurn(_record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'ingestTurn')
  }

  async ingestTurnBatch(
    _records: readonly TelemetryTurnIngestRecord[],
    _onAccepted?: (accepted: TelemetryTurnIngestRecord[]) => void
  ): Promise<TelemetryTurnBatchIngestResponse> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'ingestTurnBatch')
  }

  async queryTimeSeries(_query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'queryTimeSeries')
  }

  async querySummary(_query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'querySummary')
  }

  async queryBreakdown(_query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'queryBreakdown')
  }

  async queryRecentTurns(_query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'queryRecentTurns')
  }

  async queryFilterValues(_query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'queryFilterValues')
  }

  async deleteByDevice(
    _deviceId: string
  ): Promise<{ deletedTurns: number; deletedRequests: number }> {
    throw new TelemetryDriverNotImplementedException(this.driverName, 'deleteByDevice')
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    const isConfigured = Boolean(this.config.feHttpUrl && this.config.mysqlHost)
    return {
      status: 'degraded',
      driver: this.driverName,
      message: isConfigured
        ? 'Apache Doris driver is registered as a plug-in skeleton and awaiting implementation.'
        : 'Apache Doris driver is not configured (set DORIS_FE_HTTP_URL and DORIS_MYSQL_HOST).',
    }
  }
}
