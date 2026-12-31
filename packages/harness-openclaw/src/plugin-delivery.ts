import { stat } from 'node:fs/promises'
import {
  DiskSpoolStore,
  RelayClient, TelemetryReporter, prepareRealtime, type RoutedPulse,
  createReporterLogger,
  loadReporterConfig,
  resolveReporterPaths,
  type RelaySpawnSpec,
  type ReporterLogger,
  type ReporterPaths,
  type ResolvedReporterConfig,
} from '@toktaken/harness-core/hook'
import {
  REALTIME_MAX_REQUESTS_PER_BATCH,
  type TelemetryRealtimeRequestItem,
} from '@toktaken/shared'
import type { OpenClawCollectedEmission } from './collector.js'
import { OPENCLAW_HARNESS_ID } from './types.js'

const DEFAULT_COALESCE_MS = 1500
const CONFIG_CACHE_TTL_MS = 15_000
const DISPOSE_DRAIN_TIMEOUT_MS = 600

export interface OpenClawPluginDeliveryOptions {
  paths?: ReporterPaths
  env?: NodeJS.ProcessEnv
  homeDir?: string
  coalesceMs?: number
  spawnSpec?: RelaySpawnSpec
  logger?: ReporterLogger
  relayClient?: Pick<RelayClient, 'sendRealtime' | 'requestFlush'>
  spool?: DiskSpoolStore
}

/**
 * Fail-open, non-blocking delivery bridge for the OpenClaw Gateway plugin.
 *
 * - Writes completed turns atomically to TokTaken's existing `DiskSpoolStore`
 *   FIRST for offline durability and crash recovery.
 * - Coalesces 30-minute real-time pulses in memory (`coalesceMs`, default 1.5s)
 *   and sends them over the existing singleton local `RelayClient` (`relay.sock`).
 * - Requests a non-blocking flush from the local relay (`wait: false`) so all
 *   network uploads happen out-of-process with zero Gateway blocking and zero
 *   extra resident daemon.
 */
export class OpenClawPluginDelivery {
  private readonly paths: ReporterPaths
  private readonly env: NodeJS.ProcessEnv
  private readonly coalesceMs: number
  private readonly spawnSpec: RelaySpawnSpec | undefined
  private readonly logger: ReporterLogger
  private readonly spool: DiskSpoolStore
  private readonly relay: Pick<RelayClient, 'sendRealtime' | 'requestFlush'>

  private readonly pendingRealtimeByProject = new Map<string, Map<string, TelemetryRealtimeRequestItem>>()
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightWrites = new Set<Promise<void>>()
  private flushRequested = false
  private flushScheduledTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  private cachedConfig:
    | {
        config: ResolvedReporterConfig
        loadedAtMs: number
        mtimeMs: number | null
      }
    | undefined

  constructor(options: OpenClawPluginDeliveryOptions = {}) {
    this.env = options.env ?? process.env
    this.paths =
      options.paths ??
      resolveReporterPaths({
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        env: this.env,
      })
    this.coalesceMs = Math.max(50, Math.min(10_000, Math.round(options.coalesceMs ?? DEFAULT_COALESCE_MS)))
    this.spawnSpec = options.spawnSpec
    this.logger =
      options.logger ??
      createReporterLogger({
        logFile: this.paths.logFile,
      })
    this.spool =
      options.spool ??
      new DiskSpoolStore({
        spoolDir: this.paths.spoolDir,
        deadLetterDir: this.paths.deadLetterDir,
      })
    this.relay =
      options.relayClient ??
      new RelayClient({
        socketPath: this.paths.relaySocketPath,
        logger: this.logger,
      })
  }

  /**
   * Accepts an emission from `OpenClawTelemetryCollector`. Returns a tracked
   * promise (which never rejects) so callers in hooks remain fail-open while
   * tests and `gateway_stop` can await completion.
   */
  enqueueEmission(emission: OpenClawCollectedEmission): Promise<void> {
    if (this.disposed || isEnvDisabled(this.env)) {
      return Promise.resolve()
    }

    const task = this.persistAndSchedule(emission)
      .catch(() => this.logger.debug('OpenClaw plugin delivery failed (failed open)'))
      .finally(() => {
        this.inFlightWrites.delete(task)
      })
    this.inFlightWrites.add(task)
    return task
  }

  /**
   * Flushes pending disk writes and coalesced real-time pulses immediately
   * (best-effort within `timeoutMs`). Safe to call on `gateway_stop`.
   */
  async flush(timeoutMs = DISPOSE_DRAIN_TIMEOUT_MS): Promise<void> {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    if (this.flushScheduledTimer) {
      clearTimeout(this.flushScheduledTimer)
      this.flushScheduledTimer = null
    }

    const work = (async () => {
      if (this.inFlightWrites.size > 0) {
        await Promise.allSettled(Array.from(this.inFlightWrites))
      }
      await this.flushCoalescedRealtime()
      if (this.flushRequested) {
        this.flushRequested = false
        await this.triggerRelayFlush()
      }
    })()

    if (timeoutMs <= 0) {
      await work
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  async dispose(timeoutMs = DISPOSE_DRAIN_TIMEOUT_MS): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.flush(timeoutMs)
  }

  private async persistAndSchedule(emission: OpenClawCollectedEmission): Promise<void> {
    const config = await this.getConfig()
    if (!config || config.disabled) return

    const reporter = new TelemetryReporter({ config, spool: this.spool, logger: this.logger })
    if (!(await reporter.enqueueTurns([emission.turn]))) return
    if (emission.realtime) {
      const pulses = await prepareRealtime(config, [{ ...emission.realtime, sessionId: emission.turn.sessionId }], this.logger)
      for (const pulse of pulses) this.bufferRealtime(pulse)
    }

    // 3. Request non-blocking relay drain (slightly debounced under burst load).
    this.scheduleRelayFlush()
  }

  private bufferRealtime(batch: RoutedPulse): void {
    const projectKey = batch.upstreamId + ':' + (batch.projectId ?? '')
    let group = this.pendingRealtimeByProject.get(projectKey)
    if (!group) {
      group = new Map()
      this.pendingRealtimeByProject.set(projectKey, group)
    }
    for (const req of batch.requests) {
      group.set(req.requestId, req)
    }

    if (!this.coalesceTimer && !this.disposed) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null
        void this.flushCoalescedRealtime()
      }, this.coalesceMs)
      this.coalesceTimer.unref?.()
    }
  }

  private async flushCoalescedRealtime(): Promise<void> {
    if (this.pendingRealtimeByProject.size === 0 || isEnvDisabled(this.env)) {
      this.pendingRealtimeByProject.clear()
      return
    }

    const batches: RoutedPulse[] = []
    for (const [projectKey, map] of this.pendingRealtimeByProject.entries()) {
      const [upstreamId, projectId] = projectKey.split(':')
      const requests = Array.from(map.values())
      for (let i = 0; i < requests.length; i += REALTIME_MAX_REQUESTS_PER_BATCH) {
        batches.push({
          harness: OPENCLAW_HARNESS_ID,
          identityVersion: 2, upstreamId: upstreamId!,
          ...(projectId ? { projectId } : {}),
          requests: requests.slice(i, i + REALTIME_MAX_REQUESTS_PER_BATCH),
        })
      }
    }
    this.pendingRealtimeByProject.clear()

    if (batches.length === 0) return
    try {
      await this.relay.sendRealtime(batches, this.spawnSpec)
    } catch {
      // Fail open: durable turns are already in the spool.
    }
  }

  private scheduleRelayFlush(): void {
    this.flushRequested = true
    if (this.flushScheduledTimer || this.disposed) return
    this.flushScheduledTimer = setTimeout(() => {
      this.flushScheduledTimer = null
      if (!this.flushRequested) return
      this.flushRequested = false
      void this.triggerRelayFlush()
    }, 50)
    this.flushScheduledTimer.unref?.()
  }

  private async triggerRelayFlush(): Promise<void> {
    if (isEnvDisabled(this.env)) return
    try {
      await this.relay.requestFlush({ wait: false }, this.spawnSpec)
    } catch {
      // Fail open: spool retains the turn for the next hook/sync/flush.
    }
  }

  private async getConfig(): Promise<ResolvedReporterConfig | null> {
    const now = Date.now()
    const currentMtime = await readMtimeMs(this.paths.configFile)
    if (
      this.cachedConfig &&
      now - this.cachedConfig.loadedAtMs < CONFIG_CACHE_TTL_MS &&
      this.cachedConfig.mtimeMs === currentMtime
    ) {
      return this.cachedConfig.config
    }
    try {
      const config = await loadReporterConfig({
        paths: this.paths,
        env: this.env,
      })
      this.cachedConfig = {
        config,
        loadedAtMs: now,
        mtimeMs: currentMtime,
      }
      return config
    } catch {
      return null
    }
  }
}

function isEnvDisabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.TOKTAKEN_DISABLED?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

async function readMtimeMs(filePath: string): Promise<number | null> {
  try {
    return (await stat(filePath)).mtimeMs
  } catch {
    return null
  }
}
