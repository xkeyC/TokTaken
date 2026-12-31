import { chmod, mkdir, stat, unlink } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {
  REALTIME_MAX_REQUESTS_PER_BATCH, identityVersion, isWireId,
  type TelemetryRealtimeIngestInput,
  type TelemetryRealtimeRequestItem,
} from '@toktaken/shared'
import type { RoutedPulse } from './wire.js'
import type { TokTakenTransportClient } from './client.js'
import { validLocalId, validMode, loadReporterConfig } from './config.js'
import { createReporterLogger } from './logger.js'
import { toNonNegativeInt, truncateString } from './normalizer.js'
import { resolveReporterPaths } from './paths.js'
import { TelemetryReporter, type FlushOptions } from './reporter.js'
import { DiskSpoolStore } from './spool.js'
import type {
  FlushSummary,
  ReporterLogger,
  ReporterPaths,
  ResolvedReporterConfig,
  ResolvedUpstreamConfig,
} from './types.js'
import {
  UpstreamWsIngestClient,
  type UpstreamWsIngestClientOptions,
} from './ws-ingest-client.js'

const DEFAULT_COALESCE_MS = 2_000
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_CONFIG_CHECK_INTERVAL_MS = 5_000
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 4_000
const DEFAULT_SOCKET_CLOSE_GRACE_MS = 250
const IPC_STOP_REPLY_WINDOW_MS = 25
const PROBE_TIMEOUT_MS = 300

export type RelayIpcRequest =
  | { type: 'ping' }
  | { type: 'realtime'; batches: RoutedPulse[] }
  | { type: 'flush'; maxItems?: number; upstream?: string; wait?: boolean }
  | { type: 'stop' }

export interface RelayUpstreamStatus {
  name: string
  apiUrl: string
  enabled: boolean
  connected: boolean
  authFailed?: boolean
}

export interface RelayPingResponse {
  ok: true
  pid: number
  startedAt: string
  socketPath: string
  upstreams: RelayUpstreamStatus[]
  pendingRealtimeCount: number
}

export interface RelayRealtimeResponse {
  ok: true
  queued: number
}

export interface RelayFlushResponse {
  ok: true
  summary?: FlushSummary
  scheduled?: boolean
}

export interface RelayStopResponse {
  ok: true
}

export interface RelayErrorResponse {
  ok: false
  error: string
}

export type RelayIpcResponse =
  | RelayPingResponse
  | RelayRealtimeResponse
  | RelayFlushResponse
  | RelayStopResponse
  | RelayErrorResponse

export type RelayStartResult =
  | { status: 'started'; socketPath: string; pid: number }
  | { status: 'already_running'; socketPath: string; pid?: number }

export interface RelayServerOptions {
  paths?: ReporterPaths
  env?: NodeJS.ProcessEnv
  logger?: ReporterLogger
  /** Micro-batch coalescing window for incoming real-time pulses (default: 2,000ms). */
  coalesceMs?: number
  /** Automatic idle shutdown window in ms (default: TOKTAKEN_RELAY_IDLE_MS or 15 minutes). */
  idleTimeoutMs?: number
  /** Minimum interval between `config.json` mtime checks (default: 5,000ms). */
  configCheckIntervalMs?: number
  /** Upstream WS keep-alive interval override (default: 45,000ms). */
  keepAliveIntervalMs?: number
  /** Upstream WS keep-alive pong deadline override (default: 10,000ms). */
  keepAliveTimeoutMs?: number
  /** Maximum time to drain queued real-time batches and active durable spool flushes (default: 4,000ms). */
  stopDrainTimeoutMs?: number
  /** Grace period before destroying IPC sockets during shutdown (default: 250ms). */
  socketCloseGraceMs?: number
  /** Custom fetch implementation passed to HTTP fallback clients. */
  fetchImpl?: typeof fetch
  /** Optional custom factory for constructing per-upstream WebSocket clients (e.g. in tests). */
  wsClientFactory?: (options: UpstreamWsIngestClientOptions) => UpstreamWsIngestClient
}

interface ManagedUpstreamEntry {
  signature: string
  upstream: ResolvedUpstreamConfig
  client: UpstreamWsIngestClient
}

interface RealtimeCoalesceGroup {
  harness: string | undefined
  upstreamId: string
  projectId: string | undefined
  items: Map<string, TelemetryRealtimeRequestItem>
}

/**
 * Singleton local NDJSON IPC relay (`relay.sock` / Windows named pipe) that:
 * 1. Maintains at most 1 persistent outbound WebSocket per enabled upstream.
 * 2. Coalesces burst real-time hook/plugin pulses for 2,000ms and deduplicates by `requestId`.
 * 3. Serializes durable turn spool flushes over the exact same upstream WebSocket(s).
 * 4. Automatically exits after 15 minutes of inactivity so idle machines run 0 daemons.
 */
export class RelayServer {
  private readonly paths: ReporterPaths
  private readonly env: NodeJS.ProcessEnv
  private readonly coalesceMs: number
  private readonly idleTimeoutMs: number
  private readonly configCheckIntervalMs: number
  private readonly keepAliveIntervalMs: number | undefined
  private readonly keepAliveTimeoutMs: number | undefined
  private readonly stopDrainTimeoutMs: number
  private readonly socketCloseGraceMs: number
  private readonly fetchImpl: typeof fetch | undefined
  private readonly wsClientFactory: (
    options: UpstreamWsIngestClientOptions
  ) => UpstreamWsIngestClient

  private logger: ReporterLogger
  private config!: ResolvedReporterConfig
  private spool!: DiskSpoolStore
  private reporter!: TelemetryReporter
  private readonly upstreamClients = new Map<string, ManagedUpstreamEntry>()

  private server: net.Server | null = null
  private readonly activeSockets = new Set<net.Socket>()
  private startedAtIso = ''
  private lastConfigCheckAt = 0
  private lastConfigMtimeMs = -1

  private readonly realtimeGroups = new Map<string, RealtimeCoalesceGroup>()
  private realtimeTimer: NodeJS.Timeout | null = null
  private activeRealtimeFlushes = new Set<Promise<void>>()

  private flushChain: Promise<FlushSummary> = Promise.resolve({
    sent: 0,
    duplicates: 0,
    deferred: 0,
    dropped: 0,
    remaining: 0,
  })
  private activeFlushCount = 0

  private labelTimer?: NodeJS.Timeout
  private idleTimer: NodeJS.Timeout | null = null
  private stoppingPromise: Promise<void> | null = null
  private socketCloseStartTimer: NodeJS.Timeout | null = null
  private socketCloseTimer: NodeJS.Timeout | null = null
  private readonly stopReplySockets = new Set<net.Socket>()
  private stopped = false
  private resolveStopped!: () => void
  private readonly stoppedPromise: Promise<void>

  constructor(options: RelayServerOptions = {}) {
    this.env = options.env ?? process.env
    this.paths = options.paths ?? resolveReporterPaths({ env: this.env })
    this.coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS
    this.idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs, this.env)
    this.configCheckIntervalMs =
      options.configCheckIntervalMs ?? DEFAULT_CONFIG_CHECK_INTERVAL_MS
    this.keepAliveIntervalMs = options.keepAliveIntervalMs
    this.keepAliveTimeoutMs = options.keepAliveTimeoutMs
    this.stopDrainTimeoutMs = resolveStopTimeoutMs(options.stopDrainTimeoutMs, DEFAULT_STOP_DRAIN_TIMEOUT_MS)
    this.socketCloseGraceMs = resolveStopTimeoutMs(options.socketCloseGraceMs, DEFAULT_SOCKET_CLOSE_GRACE_MS)
    this.fetchImpl = options.fetchImpl
    this.wsClientFactory =
      options.wsClientFactory ?? ((wsOpts) => new UpstreamWsIngestClient(wsOpts))
    this.logger =
      options.logger ?? createReporterLogger({ logFile: this.paths.logFile })
    this.stoppedPromise = new Promise<void>((resolve) => {
      this.resolveStopped = resolve
    })
  }

  getSocketPath(): string {
    return this.paths.relaySocketPath
  }

  waitUntilStopped(): Promise<void> {
    return this.stoppedPromise
  }

  async start(): Promise<RelayStartResult> {
    const socketPath = this.paths.relaySocketPath

    // 1. Probe existing socket first so we never clobber an active singleton relay.
    const existing = await probeExistingRelay(socketPath, PROBE_TIMEOUT_MS)
    if (existing) {
      this.stopped = true
      this.resolveStopped()
      return {
        status: 'already_running',
        socketPath,
        ...(typeof existing.pid === 'number' ? { pid: existing.pid } : {}),
      }
    }

    if (process.platform !== 'win32') {
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 })
      await unlink(socketPath).catch(() => undefined)
    }

    // 2. Load initial config, upstream WS clients, and spool reporter.
    this.spool = new DiskSpoolStore({
      spoolDir: this.paths.spoolDir,
      deadLetterDir: this.paths.deadLetterDir,
    })
    await this.reloadConfigIfChanged(true)

    // 3. Bind local IPC server (handling simultaneous startup races gracefully).
    const netServer = net.createServer((socket) => {
      this.handleConnection(socket)
    })

    try {
      await listenOnSocket(netServer, socketPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') {
        await delay(50)
        const raced = await probeExistingRelay(socketPath, PROBE_TIMEOUT_MS)
        if (raced) {
          await this.closeAllUpstreams()
          this.stopped = true
          this.resolveStopped()
          return {
            status: 'already_running',
            socketPath,
            ...(typeof raced.pid === 'number' ? { pid: raced.pid } : {}),
          }
        }
      }
      await this.closeAllUpstreams()
      throw error
    }

    if (process.platform !== 'win32') {
      await chmod(socketPath, 0o600).catch(() => undefined)
    }

    this.server = netServer
    this.startedAtIso = new Date().toISOString()
    this.resetIdleTimer()
    this.labelTimer = setInterval(() => {
      void this.reloadConfigIfChanged().then(() => this.reporter.flushProjectLabels())
        .catch(() => this.logger.warn('Project label registration deferred'))
    }, 30_000)
    this.labelTimer.unref()

    this.logger.info('Started TokTaken local multiplexed relay', {
      pid: process.pid,
      socketPath,
      idleTimeoutMs: this.idleTimeoutMs,
      upstreams: this.config.upstreams.filter((u) => u.enabled).map((u) => u.name),
    })

    return {
      status: 'started',
      socketPath,
      pid: process.pid,
    }
  }

  async stop(reason: 'ipc' | 'idle' | 'signal' | 'manual' = 'manual'): Promise<void> {
    return this.beginStop(reason)
  }

  private beginStop(
    reason: 'ipc' | 'idle' | 'signal' | 'manual',
    replySocket?: net.Socket
  ): Promise<void> {
    if (replySocket) this.stopReplySockets.add(replySocket)
    if (this.stoppingPromise) {
      return this.stoppingPromise
    }
    if (this.stopped) {
      return Promise.resolve()
    }

    // Mark stopping and close the listener before the first await. This prevents
    // new work from entering while existing buffers are being drained.
    this.stoppingPromise = (async () => {
      clearInterval(this.labelTimer)
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      }
      if (this.realtimeTimer) {
        clearTimeout(this.realtimeTimer)
        this.realtimeTimer = null
      }

      // Stop accepting new IPC connections before draining in-flight buffers.
      const netServer = this.server
      this.server = null
      const serverClosed = netServer
        ? new Promise<void>((resolve) => {
            netServer.close(() => resolve())
          })
        : Promise.resolve()

      this.socketCloseStartTimer = setTimeout(() => {
        this.socketCloseStartTimer = null
        this.closeIpcSockets()
      }, IPC_STOP_REPLY_WINDOW_MS)
      this.socketCloseStartTimer.unref?.()

      // Drain any pending coalesced realtime micro-batches and active spool flushes.
      const drain = (async () => {
        await this.flushRealtimeBuffer()
        await Promise.allSettled(Array.from(this.activeRealtimeFlushes))
        await this.flushChain.catch(() => undefined)
      })()
      await settleWithin(drain, this.stopDrainTimeoutMs)

      await settleWithin(this.closeAllUpstreams(), this.socketCloseGraceMs + 500)
      await settleWithin(serverClosed, this.socketCloseGraceMs + 100)
      if (this.socketCloseStartTimer) {
        clearTimeout(this.socketCloseStartTimer)
        this.socketCloseStartTimer = null
      }
      if (this.socketCloseTimer) {
        clearTimeout(this.socketCloseTimer)
        this.socketCloseTimer = null
      }

      if (process.platform !== 'win32') {
        await unlink(this.paths.relaySocketPath).catch(() => undefined)
      }

      this.logger.info('Stopped TokTaken local multiplexed relay', {
        pid: process.pid,
        reason,
      })

      this.stopped = true
      this.resolveStopped()
    })()

    return this.stoppingPromise
  }

  private handleConnection(socket: net.Socket): void {
    this.activeSockets.add(socket)
    socket.setEncoding('utf8')

    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')
        if (!line) continue
        void this.dispatchLine(socket, line)
      }
    })

    socket.on('error', () => {
      this.activeSockets.delete(socket)
      this.clearSocketCloseTimerIfIdle()
    })

    socket.on('close', () => {
      this.activeSockets.delete(socket)
      this.clearSocketCloseTimerIfIdle()
    })
  }

  private async dispatchLine(socket: net.Socket, rawLine: string): Promise<void> {
    if (!this.stoppingPromise) this.resetIdleTimer()

    let req: RelayIpcRequest
    try {
      req = JSON.parse(rawLine) as RelayIpcRequest
    } catch {
      writeJsonLine(socket, { ok: false, error: 'Invalid JSON IPC request' })
      return
    }

    if (!req || typeof req !== 'object' || typeof req.type !== 'string') {
      writeJsonLine(socket, { ok: false, error: 'Malformed IPC request' })
      return
    }

    if (this.stoppingPromise && req.type !== 'stop' && req.type !== 'ping') {
      writeJsonLine(socket, { ok: false, error: 'Relay is stopping' })
      return
    }

    switch (req.type) {
      case 'ping': {
        const response: RelayPingResponse = {
          ok: true,
          pid: process.pid,
          startedAt: this.startedAtIso,
          socketPath: this.paths.relaySocketPath,
          upstreams: this.listUpstreamStatuses(),
          pendingRealtimeCount: this.countPendingRealtimeItems(),
        }
        writeJsonLine(socket, response)
        return
      }

      case 'realtime': {
        const batches = Array.isArray(req.batches) ? req.batches : []
        const queued = this.enqueueRealtimeBatches(batches)
        writeJsonLine(socket, { ok: true, queued })
        return
      }

      case 'flush': {
        const flushOpts: FlushOptions = {
          ...(typeof req.maxItems === 'number' && Number.isFinite(req.maxItems) && req.maxItems > 0
            ? { maxItems: Math.round(req.maxItems) }
            : {}),
          ...(typeof req.upstream === 'string' && req.upstream.trim()
            ? { upstream: req.upstream.trim() }
            : {}),
        }

        if (req.wait) {
          try {
            const summary = await this.enqueueFlushRun(flushOpts)
            writeJsonLine(socket, { ok: true, summary })
          } catch (error) {
            writeJsonLine(socket, {
              ok: false,
              error: 'Relay flush failed',
            })
          }
        } else {
          void this.enqueueFlushRun(flushOpts).catch((error) => {
            this.logger.warn('Background relay spool flush failed', {
              error: 'Relay flush failed',
            })
          })
          writeJsonLine(socket, { ok: true, scheduled: true })
        }
        return
      }

      case 'stop': {
        void this.beginStop('ipc', socket)
        writeJsonLine(socket, { ok: true }, () => {
          this.stopReplySockets.delete(socket)
          if (!socket.destroyed) socket.end()
        })
        return
      }

      default: {
        writeJsonLine(socket, {
          ok: false,
          error: 'Unsupported IPC command',
        })
      }
    }
  }

  private enqueueRealtimeBatches(batches: readonly RoutedPulse[]): number {
    if (this.stopped || this.stoppingPromise) {
      return 0
    }

    let queued = 0
    for (const batch of batches) {
      if (!batch || !Array.isArray(batch.requests) || batch.requests.length === 0) {
        continue
      }

      const harness =
        typeof batch.harness === 'string' && batch.harness.trim()
          ? truncateString(batch.harness.trim(), 64)
          : undefined
      const { projectId, upstreamId } = batch
      if (batch.identityVersion !== identityVersion || !validLocalId(upstreamId) ||
          (projectId !== undefined && !isWireId(projectId)) || 'projectKey' in batch) continue
      const groupKey = JSON.stringify([upstreamId, harness, projectId])

      let group = this.realtimeGroups.get(groupKey)
      if (!group) {
        group = {
          harness,
          projectId, upstreamId,
          items: new Map(),
        }
        this.realtimeGroups.set(groupKey, group)
      }

      for (const rawItem of batch.requests) {
        const sanitized = sanitizeRealtimeItem(rawItem)
        if (!sanitized) continue
        // Latest observation for the same requestId wins.
        group.items.set(sanitized.requestId, sanitized)
        queued += 1
      }

      if (group.items.size === 0) {
        this.realtimeGroups.delete(groupKey)
      }
    }

    if (queued > 0 && !this.realtimeTimer) {
      this.realtimeTimer = setTimeout(() => {
        this.realtimeTimer = null
        const run = this.flushRealtimeBuffer().catch(() => {
          this.logger.warn('Realtime delivery unavailable')
        }).finally(() => {
          this.activeRealtimeFlushes.delete(run)
          this.resetIdleTimer()
        })
        this.activeRealtimeFlushes.add(run)
      }, this.coalesceMs)
      this.realtimeTimer.unref?.()
    }

    return queued
  }

  private async flushRealtimeBuffer(): Promise<void> {
    if (this.realtimeTimer) {
      clearTimeout(this.realtimeTimer)
      this.realtimeTimer = null
    }

    if (this.realtimeGroups.size === 0) {
      return
    }

    const groups = Array.from(this.realtimeGroups.values())
    this.realtimeGroups.clear()

    await this.reloadConfigIfChanged()
    if (this.config.disabled) {
      return
    }

    const outgoingBatches: RoutedPulse[] = []
    for (const group of groups) {
      const items = Array.from(group.items.values())
      for (let offset = 0; offset < items.length; offset += REALTIME_MAX_REQUESTS_PER_BATCH) {
        const chunk = items.slice(offset, offset + REALTIME_MAX_REQUESTS_PER_BATCH)
        if (chunk.length === 0) continue
        outgoingBatches.push({
          ...(group.harness ? { harness: group.harness } : {}),
          upstreamId: group.upstreamId, identityVersion,
          ...(group.projectId ? { projectId: group.projectId } : {}),
          requests: chunk,
        })
      }
    }

    if (outgoingBatches.length === 0) {
      return
    }

    const enabledEntries = Array.from(this.upstreamClients.values()).filter(
      (entry) => entry.upstream.enabled
    )
    if (enabledEntries.length === 0) {
      return
    }

    await Promise.all(
      enabledEntries.map(async ({ upstream, client }) => {
        if (!validMode(upstream.projectNameMode) || !upstream.localId ||
          await this.spool.upgradeRequired(upstream.localId)) return
        for (const { upstreamId, ...payload } of outgoingBatches) {
          if (upstreamId !== upstream.localId) continue
          await client.sendRealtime(payload)
        }
      })
    )
  }

  private enqueueFlushRun(options: FlushOptions): Promise<FlushSummary> {
    this.activeFlushCount += 1
    this.resetIdleTimer()

    const run = this.flushChain
      .catch(() => undefined)
      .then(async () => {
        await this.reloadConfigIfChanged()
        return await this.reporter.flush(options)
      })
      .finally(() => {
        this.activeFlushCount = Math.max(0, this.activeFlushCount - 1)
        this.resetIdleTimer()
      })

    this.flushChain = run
    return run
  }

  private async reloadConfigIfChanged(force = false): Promise<void> {
    const now = Date.now()
    if (!force && now - this.lastConfigCheckAt < this.configCheckIntervalMs) {
      return
    }
    const fileStat = await stat(this.paths.configFile).catch(() => null)
    const mtimeMs = fileStat ? fileStat.mtimeMs : -1
    if (!force && mtimeMs === this.lastConfigMtimeMs) {
      this.lastConfigCheckAt = now
      return
    }

    // Never cache a failed config reload as successful or send using stale bindings.
    const nextConfig = await loadReporterConfig({ paths: this.paths, env: this.env })
    this.lastConfigMtimeMs = mtimeMs
    this.lastConfigCheckAt = now
    this.config = nextConfig
    this.logger = createReporterLogger({
      logFile: this.paths.logFile,
      debug: nextConfig.debug,
    })

    const resolvedUpstreams = nextConfig.upstreams

    const activeNames = new Set(resolvedUpstreams.map((u) => u.name))
    const toClose: UpstreamWsIngestClient[] = []

    for (const [name, existing] of this.upstreamClients.entries()) {
      if (!activeNames.has(name)) {
        toClose.push(existing.client)
        this.upstreamClients.delete(name)
      }
    }

    for (const upstream of resolvedUpstreams) {
      const signature = JSON.stringify([
        upstream.localId,
        upstream.apiUrl,
        upstream.deviceKey,
        upstream.enabled,
        upstream.timeoutMs,
      ])
      const existing = this.upstreamClients.get(upstream.name)
      if (existing && existing.signature === signature) {
        existing.upstream = upstream
        continue
      }
      if (existing) {
        toClose.push(existing.client)
      }
      const client = this.wsClientFactory({
        name: upstream.name,
        onUpgradeRequired: () => this.spool.requireUpgrade(upstream.localId!),
        apiUrl: upstream.apiUrl,
        deviceKey: upstream.deviceKey,
        timeoutMs: upstream.timeoutMs,
        logger: this.logger,
        ...(this.keepAliveIntervalMs !== undefined
          ? { keepAliveIntervalMs: this.keepAliveIntervalMs }
          : {}),
        ...(this.keepAliveTimeoutMs !== undefined
          ? { keepAliveTimeoutMs: this.keepAliveTimeoutMs }
          : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      })
      this.upstreamClients.set(upstream.name, { signature, upstream, client })
    }

    const clientsMap: Record<string, TokTakenTransportClient> = {}
    for (const [name, entry] of this.upstreamClients.entries()) {
      clientsMap[name] = entry.client
    }

    this.reporter = new TelemetryReporter({
      config: nextConfig,
      spool: this.spool,
      logger: this.logger,
      clients: clientsMap,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    })

    if (toClose.length > 0) {
      await Promise.allSettled(toClose.map((client) => client.close()))
    }
  }

  private async closeAllUpstreams(): Promise<void> {
    const clients = Array.from(this.upstreamClients.values()).map((item) => item.client)
    this.upstreamClients.clear()
    await Promise.allSettled(clients.map((client) => client.close()))
  }

  private closeIpcSockets(): void {
    const sockets = Array.from(this.activeSockets)
    for (const socket of sockets) {
      if (socket.destroyed || this.stopReplySockets.has(socket)) continue
      try {
        socket.end()
      } catch {
        socket.destroy()
      }
    }

    if (sockets.length === 0 || this.socketCloseGraceMs === 0) {
      for (const socket of sockets) {
        if (!this.stopReplySockets.has(socket)) socket.destroy()
      }
      return
    }

    if (this.socketCloseTimer) clearTimeout(this.socketCloseTimer)
    this.socketCloseTimer = setTimeout(() => {
      this.socketCloseTimer = null
      for (const socket of sockets) {
        if (!socket.destroyed) socket.destroy()
      }
    }, this.socketCloseGraceMs)
    this.socketCloseTimer.unref?.()
  }

  private clearSocketCloseTimerIfIdle(): void {
    if (this.activeSockets.size === 0 && this.socketCloseTimer) {
      clearTimeout(this.socketCloseTimer)
      this.socketCloseTimer = null
    }
  }

  private listUpstreamStatuses(): RelayUpstreamStatus[] {
    return Array.from(this.upstreamClients.values()).map(({ upstream, client }) => ({
      name: upstream.name,
      apiUrl: new URL(upstream.apiUrl).origin,
      enabled: upstream.enabled,
      connected: client.isConnected(),
      ...(client.hasAuthFailed() ? { authFailed: true } : {}),
    }))
  }

  private countPendingRealtimeItems(): number {
    let total = 0
    for (const group of this.realtimeGroups.values()) {
      total += group.items.size
    }
    return total
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.stopped || this.stoppingPromise || this.idleTimeoutMs <= 0) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (
        this.activeFlushCount > 0 ||
        this.activeRealtimeFlushes.size > 0 ||
        this.countPendingRealtimeItems() > 0
      ) {
        this.resetIdleTimer()
        return
      }
      void this.stop('idle')
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }
}

function sanitizeRealtimeItem(
  raw: TelemetryRealtimeRequestItem | null | undefined
): TelemetryRealtimeRequestItem | null {
  if (!raw || typeof raw !== 'object') return null
  const requestId = raw.requestId
  const model = typeof raw.model === 'string' ? truncateString(raw.model.trim() || 'unknown', 128) : 'unknown'
  if (!isWireId(requestId)) return null

  const inputTokens = toNonNegativeInt(raw.inputTokens)
  const outputTokens = toNonNegativeInt(raw.outputTokens)
  const cacheReadTokens =
    raw.cacheReadTokens !== undefined ? toNonNegativeInt(raw.cacheReadTokens) : undefined
  const cacheWriteTokens =
    raw.cacheWriteTokens !== undefined ? toNonNegativeInt(raw.cacheWriteTokens) : undefined

  const totalTokens =
    inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (totalTokens <= 0) return null

  const occurredAt =
    typeof raw.occurredAt === 'number' && Number.isFinite(raw.occurredAt)
      ? raw.occurredAt
      : typeof raw.occurredAt === 'string' && raw.occurredAt.trim()
        ? raw.occurredAt.trim()
        : undefined

  return {
    requestId,
    model,
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  }
}

function resolveIdleTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.round(explicit)
  }
  const rawEnv = env.TOKTAKEN_RELAY_IDLE_MS?.trim()
  if (rawEnv) {
    const parsed = Number(rawEnv)
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed)
    }
  }
  return DEFAULT_IDLE_TIMEOUT_MS
}

function resolveStopTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  return Math.round(value)
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function listenOnSocket(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
}

function probeExistingRelay(
  socketPath: string,
  timeoutMs: number
): Promise<RelayPingResponse | null> {
  return new Promise<RelayPingResponse | null>((resolve) => {
    let settled = false
    const socket = net.createConnection(socketPath)
    socket.setEncoding('utf8')

    const finish = (result: RelayPingResponse | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        // Ignore destroy error.
      }
      resolve(result)
    }

    const timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref?.()

    let buffer = ''
    socket.on('connect', () => {
      socket.write('{"type":"ping"}\n')
    })

    socket.on('data', (chunk: string) => {
      buffer += chunk
      const idx = buffer.indexOf('\n')
      if (idx < 0) return
      const line = buffer.slice(0, idx).trim()
      try {
        const parsed = JSON.parse(line) as Partial<RelayPingResponse>
        if (parsed && parsed.ok === true && typeof parsed.pid === 'number') {
          finish(parsed as RelayPingResponse)
          return
        }
      } catch {
        // Invalid probe response.
      }
      finish(null)
    })

    socket.on('error', () => finish(null))
    socket.on('close', () => finish(null))
  })
}

function writeJsonLine(
  socket: net.Socket,
  payload: RelayIpcResponse,
  onFlushed?: () => void
): void {
  try {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(payload)}\n`, () => {
        onFlushed?.()
      })
      return
    }
  } catch {
    // Ignore client disconnect before reply.
  }
  onFlushed?.()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
