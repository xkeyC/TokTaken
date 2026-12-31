import env from '#start/env'
import type { TelemetryStoreDriverName } from '@toktaken/shared'

export interface PostgresTelemetryDriverConfig {
  /** Lucid database connection name used by the PostgreSQL telemetry driver */
  connection: string
  /** Table name storing turn-level telemetry aggregates */
  turnsTable: string
  /** Table name storing request-level telemetry observations */
  requestsTable: string
  /** Whether TimescaleDB hypertable optimizations may be used when installed */
  enableTimescaleExtensions: boolean
  /** Whether analytical queries route through 1h/1d pre-aggregated rollup tables (defaults to true) */
  enableRollupReads?: boolean
}

export interface DorisTelemetryDriverConfig {
  /** Apache Doris FE HTTP endpoint used for high-throughput Stream Load ingestion */
  feHttpUrl?: string
  /** Apache Doris FE MySQL protocol host used for OLAP analytical queries */
  mysqlHost?: string
  /** Apache Doris FE MySQL protocol port (default 9030) */
  mysqlPort: number
  user?: string
  password?: string
  database: string
  /** Table name storing turn-level telemetry aggregates */
  turnsTable: string
  /** Table name storing request-level telemetry observations */
  requestsTable: string
}

export interface TelemetryRollupWorkerConfig {
  /** Selects the consumer topology for this process */
  mode: TelemetryRollupWorkerMode
  /** Whether to run the embedded periodic dirty-rollup worker inside the HTTP web process */
  enabled: boolean
  /** Poll interval in milliseconds between dirty-bucket flush passes */
  intervalMs: number
  /** Maximum dirty hour buckets processed per tick */
  batchSize: number
}

export type TelemetryRollupWorkerMode = 'disabled' | 'embedded' | 'external'

export interface TelemetryRealtimeConfig {
  /** Maximum number of durable request observations fetched per cold-start seed page. */
  seedPageSize: number
  /** Maximum queued server-to-client JSON bytes before a slow dashboard socket is closed. */
  dashboardMaxBufferedBytes: number
}

export interface TelemetryConfig {
  default: TelemetryStoreDriverName
  rollupWorker?: TelemetryRollupWorkerConfig
  realtime: TelemetryRealtimeConfig
  drivers: {
    postgres: PostgresTelemetryDriverConfig
    doris: DorisTelemetryDriverConfig
  }
}

const explicitWorkerMode = env.get('TELEMETRY_ROLLUP_WORKER_MODE')
const legacyEmbeddedWorkerEnabled = env.get('TELEMETRY_EMBEDDED_ROLLUP_WORKER')
const embeddedWorkerEnabledByDefault =
  legacyEmbeddedWorkerEnabled ?? env.get('NODE_ENV') === 'development'
const rollupWorkerMode: TelemetryRollupWorkerMode =
  explicitWorkerMode ?? (embeddedWorkerEnabledByDefault ? 'embedded' : 'disabled')

const telemetryConfig: TelemetryConfig = {
  default: env.get('TELEMETRY_STORE_DRIVER') ?? 'postgres',

  rollupWorker: {
    mode: rollupWorkerMode,
    enabled: rollupWorkerMode === 'embedded',
    intervalMs: Math.max(250, env.get('TELEMETRY_ROLLUP_WORKER_INTERVAL_MS') ?? 5_000),
    batchSize: 100,
  },

  realtime: {
    seedPageSize: Math.max(1, Math.trunc(env.get('TELEMETRY_REALTIME_SEED_PAGE_SIZE') ?? 1_000)),
    // A typical JSON snapshot is much smaller. The default leaves room for occasional
    // larger ranking payloads while bounding per-socket queued application data.
    dashboardMaxBufferedBytes: Math.max(
      1,
      Math.trunc(env.get('TELEMETRY_REALTIME_WS_MAX_BUFFERED_BYTES') ?? 1_048_576)
    ),
  },

  drivers: {
    postgres: {
      connection: 'pg',
      turnsTable: 'telemetry_turns',
      requestsTable: 'telemetry_requests',
      enableTimescaleExtensions: true,
      enableRollupReads: env.get('TELEMETRY_ROLLUP_READS_ENABLED') ?? true,
    },

    doris: {
      feHttpUrl: env.get('DORIS_FE_HTTP_URL'),
      mysqlHost: env.get('DORIS_MYSQL_HOST'),
      mysqlPort: env.get('DORIS_MYSQL_PORT') ?? 9030,
      user: env.get('DORIS_USER'),
      password: env.get('DORIS_PASSWORD')?.release(),
      database: env.get('DORIS_DATABASE') ?? 'toktaken_telemetry',
      turnsTable: 'telemetry_turns',
      requestsTable: 'telemetry_requests',
    },
  },
}

export default telemetryConfig
