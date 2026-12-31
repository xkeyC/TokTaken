import type {
  TelemetryTurnIngestInput,
} from '@toktaken/shared'

export type HarnessId = string

export interface ReporterPaths {
  configDir: string
  configFile: string
  stateDir: string
  spoolDir: string
  deadLetterDir: string
  cursorDir: string
  scanStateDir: string
  realtimeCursorDir: string
  relaySocketPath: string
  logDir: string
  logFile: string
}

export interface StoredUpstreamConfig {
  /** Stable unique identifier (e.g. "default", "prod", "staging", "local") */
  name: string
  /** Random local binding for privacy keys, stable across URL and credential changes. */
  localId?: string
  privacy?: { projectNameMode?: string }
  /** TokTaken API base URL */
  apiUrl: string
  /** Device ingestion key for this upstream */
  deviceKey?: string
  /** Whether reporting to this upstream is enabled (default: true) */
  enabled?: boolean
  /** Optional per-upstream HTTP timeout override in milliseconds */
  timeoutMs?: number
}

export interface StoredReporterConfig {
  apiUrl?: string
  deviceKey?: string
  upstreams?: StoredUpstreamConfig[]
  disabled?: boolean
  debug?: boolean
  timeoutMs?: number
  harnessOptions?: Record<string, Record<string, unknown>>
  localProfiles?: Record<string, { localId: string; privacy: { projectNameMode: string } }>
}

export interface ResolvedUpstreamConfig {
  name: string
  localId?: string
  projectNameMode?: string
  apiUrl: string
  deviceKey: string | null
  enabled: boolean
  timeoutMs: number
  source: 'env' | 'file' | 'default'
  primary?: boolean
}

export interface ResolvedReporterConfig {
  apiUrl: string
  deviceKey: string | null
  upstreams: ResolvedUpstreamConfig[]
  disabled: boolean
  debug: boolean
  timeoutMs: number
  harnessOptions: Record<string, Record<string, unknown>>
  sources: {
    apiUrl: 'env' | 'file' | 'default'
    deviceKey: 'env' | 'file' | 'none'
    upstreams: 'env' | 'file' | 'default'
  }
}

export interface SessionCursor {
  sessionId: string
  lastStepIndex: number
  lastTurnId?: string
  lastTurnAnchorStep?: number
  updatedAt: string
}

export interface HarnessCursorState {
  version: 1
  sessions: Record<string, SessionCursor>
}

export type SpoolDeliveryStatus = 'pending' | 'sent' | 'duplicate' | 'dropped'

export interface SpoolTargetDelivery {
  status: SpoolDeliveryStatus
  attempts: number
  lastAttemptAt?: string
  lastError?: string
}

export interface SpoolEntry {
  upstreamId?: string
  id: string
  harness: HarnessId
  createdAt: string
  attempts: number
  lastAttemptAt?: string
  lastError?: string
  /** Exactly one upstream owns each V2 payload. */
  deliveries?: Record<string, SpoolTargetDelivery>
  payload: TelemetryTurnIngestInput
}

export interface UpstreamFlushSummary {
  pauseReason?: 'E_CLIENT_UPGRADE_REQUIRED' | 'E_INVALID_PROJECT_NAME_MODE'
  name: string
  apiUrl: string
  sent: number
  duplicates: number
  deferred: number
  dropped: number
  remaining: number
}

export interface FlushProgress {
  /** Number of due spool entries processed so far in this flush */
  completed: number
  /** Due entries discovered through the current page. Final total at completion. */
  total: number
  /** Discovered entries still to be processed. */
  remaining: number
  sent: number
  duplicates: number
  deferred: number
  dropped: number
}

export interface FlushSummary {
  sent: number
  duplicates: number
  deferred: number
  dropped: number
  remaining: number
  upstreams?: UpstreamFlushSummary[]
}

export interface ReportTurnResult {
  status: 'sent' | 'duplicate' | 'spooled' | 'skipped'
  turnId: string
  error?: string
}

export interface RealtimeFileCursor {
  key: string
  byteOffset: number
  updatedAt: string
  /** Optional adapter-specific streaming state (e.g. last model or token_count fingerprint). */
  meta?: Record<string, string | number | boolean>
}

export interface RealtimeCursorStoreLike {
  get(harness: HarnessId, key: string): Promise<RealtimeFileCursor | null>
  setMany(harness: HarnessId, cursors: readonly RealtimeFileCursor[]): Promise<void>
}

export interface HarnessHookContext {
  event: string
  rawStdin: string
  cliCommand: {
    nodePath: string
    cliEntryPath: string
  }
  config: ResolvedReporterConfig
  cursorStore: CursorStoreLike
  realtimeCursorStore?: RealtimeCursorStoreLike
  logger: ReporterLogger
  now: Date
}

export interface HarnessHookOutput {
  /** Normalized turns extracted during this hook invocation */
  turns: TelemetryTurnIngestInput[]
  /** Strict JSON object to print on stdout for the host harness */
  stdoutJson: Record<string, unknown>
  /** Cursor updates to persist once turns are accepted into spool/API */
  cursorUpdates?: SessionCursor[]
  /** Optional real-time request-level telemetry pulses extracted mid-turn */
  realtime?: import('./wire.js').LocalPulse[]
  /** Optional incremental byte-offset cursors for real-time transcript readers */
  realtimeCursorUpdates?: RealtimeFileCursor[]
}

export interface HarnessSyncProgress {
  /** Number of discovered session candidates processed so far */
  completed: number
  /** Total number of discovered session candidates to scan */
  total: number
  /** Turns extracted so far for this harness */
  turnsFound: number
}

export interface HarnessSyncOptions {
  /** Maximum independent file reads in flight, default 4, clamped to 1–16. */
  concurrency?: number
  /** Provided only for full-history scans. Adapters stage, the sync runner commits. */
  scanState?: import('./scan-state.js').FileScanState
  since?: Date
  sessionId?: string
  dataDir?: string
  includeReported?: boolean
  /** Optional progress callback invoked as sessions are scanned */
  onProgress?: (progress: HarnessSyncProgress) => void
}

/** One complete session (including its subagents), or a progress-only increment.
 * Publish a session cursor only with its final turns, never with an unfinished prefix.
 */
export interface HarnessSessionBatch {
  skippedReason?: string
  turns: TelemetryTurnIngestInput[]
  scannedSessions: number
  cursorUpdates: SessionCursor[]
  /** Other sources in this stream may share these watermarks. Commit after exhaustion. */
  sharedCursors?: boolean
  /** Watermarks valid only for this date-filtered scan. */
  partialCursorUpdates?: SessionCursor[]
}

export type HarnessSyncOutput = HarnessSessionBatch

export interface HarnessSyncDeps {
  cursorStore: CursorStoreLike
  logger: ReporterLogger
}

export interface HarnessInstallOptions {
  nodePath: string
  cliEntryPath: string
  targetDir?: string
  force?: boolean
  /** Optional plugin version to stamp into installed hook/plugin files (defaults to adapter package version). */
  pluginVersion?: string
}

export interface HarnessInstallResult {
  harness: HarnessId
  installed: boolean
  targetPath: string
  details: string[]
  warnings?: string[]
}

export interface HarnessUninstallResult {
  harness: HarnessId
  removed: boolean
  targetPath: string
  details: string[]
}

export interface HarnessStatusOptions {
  targetDir?: string
  dataDir?: string
  /** Optional bundled plugin version to compare against the version installed on disk. */
  expectedPluginVersion?: string
}

export interface HarnessStatusInfo {
  harness: HarnessId
  displayName: string
  detected: boolean
  /** Directory alone is weak evidence: shared skills may create it. */
  configDirOnly?: boolean
  hookRuntime?: 'managed' | 'npx-cache' | undefined
  installed: boolean
  version?: string
  /** Version stamped into the installed Harness hook/plugin files (`null` if installed without a version marker). */
  installedPluginVersion?: string | null
  /** Plugin version bundled with the current adapter / CLI package. */
  bundledPluginVersion?: string
  /** True when installed on disk and the installed plugin version differs from `bundledPluginVersion` (or is missing). */
  pluginUpdateAvailable?: boolean
  installPath?: string
  dataPath?: string
  details: string[]
}

export interface HarnessAdapter {
  /** Historical import only. Exclude from hook/plugin installation flows. */
  readonly syncOnly?: boolean
  /** Stable identifier reported in TelemetryTurnIngestInput.harness (e.g. "antigravity-cli") */
  readonly id: HarnessId
  /** Optional CLI aliases that resolve to this adapter (e.g. "codex-cli", "codex-app" -> "codex") */
  readonly aliases?: readonly HarnessId[]
  /** Human-readable name (e.g. "Antigravity CLI") */
  readonly displayName: string
  /** Brief description shown in CLI help and status */
  readonly description: string
  /** Supported hook event names for `toktaken hook <id> <event>` */
  readonly supportedEvents: readonly string[]
  /** Fail-open JSON object printed on stdout if hook execution aborts before adapter returns */
  readonly defaultHookStdout?: Record<string, unknown>
  /** Inspect local machine detection and plugin installation state */
  getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo>
  /** Install the harness-specific hook/plugin integration on this machine */
  install(options: HarnessInstallOptions): Promise<HarnessInstallResult>
  /** Remove the harness-specific hook/plugin integration from this machine */
  uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult>
  /** Handle a live lifecycle hook invocation triggered by the harness */
  handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput>
  /** Pull one session at a time. Consumers can stop early with iterator.return(). */
  streamTurns?(options: HarnessSyncOptions, deps: HarnessSyncDeps): AsyncIterable<HarnessSessionBatch>
  /** Optional offline/backfill scan of local harness transcripts/logs */
  collectTurns?(
    options: HarnessSyncOptions,
    deps: HarnessSyncDeps
  ): Promise<HarnessSyncOutput>
}

export interface CursorStoreLike {
  getSession(harness: HarnessId, sessionId: string): Promise<SessionCursor | null>
  setSessions(harness: HarnessId, cursors: readonly SessionCursor[]): Promise<void>
}

export interface ReporterLogger {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}
