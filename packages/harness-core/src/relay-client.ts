import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { isWirePulse, type RoutedPulse } from './wire.js'
import { validLocalId } from './config.js'
import type { TelemetryReporter } from './reporter.js'
import type {
  RelayFlushResponse,
  RelayIpcRequest,
  RelayIpcResponse,
  RelayPingResponse,
  RelayRealtimeResponse,
  RelayStopResponse,
} from './relay-server.js'
import type { FlushSummary, ReporterLogger } from './types.js'

const SPAWN_RETRY_DELAYS_MS = [25, 50, 100, 150, 200] as const

export interface RelaySpawnSpec {
  nodePath: string
  cliEntryPath: string
  env?: NodeJS.ProcessEnv
}

export interface RelayClientOptions {
  socketPath: string
  connectTimeoutMs?: number
  requestTimeoutMs?: number
  logger?: ReporterLogger
  spawnImpl?: typeof spawn
}

export interface RelayFlushRequestOptions {
  maxItems?: number
  upstream?: string
  wait?: boolean
  /**
   * Optional direct-reporter fallback executed automatically if the local relay
   * cannot be reached or spawned.
   */
  fallback?: {
    reporter: TelemetryReporter
    nodePath?: string
    cliEntryPath?: string
  }
}

export interface RelayFlushClientResult {
  ok: boolean
  viaRelay: boolean
  summary?: FlushSummary
  scheduled?: boolean
}

/**
 * Lightweight NDJSON IPC client for communicating with the singleton local `RelayServer`.
 * Supports automatic on-demand detached spawning (`toktaken relay serve --quiet`)
 * when `relay.sock` is absent or stale.
 */
export class RelayClient {
  private readonly socketPath: string
  private readonly connectTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly logger: ReporterLogger | undefined
  private readonly spawnImpl: typeof spawn

  constructor(options: RelayClientOptions) {
    this.socketPath = options.socketPath
    this.connectTimeoutMs = options.connectTimeoutMs ?? 500
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.logger = options.logger
    this.spawnImpl = options.spawnImpl ?? spawn
  }

  async ping(timeoutMs = 300): Promise<RelayPingResponse | null> {
    try {
      const response = await this.sendRawRequest({ type: 'ping' }, timeoutMs)
      if (response.ok && 'pid' in response) {
        return response
      }
      return null
    } catch {
      return null
    }
  }

  /** Wake the retry timer without requesting an upload of the durable backlog. */
  async ensureStarted(spawnSpec: RelaySpawnSpec): Promise<boolean> {
    try {
      const reply = await this.sendWithAutoSpawn({ type: 'ping' }, this.connectTimeoutMs, spawnSpec)
      return reply.ok && 'pid' in reply
    } catch {
      return false
    }
  }

  async stop(timeoutMs = 3_000): Promise<boolean> {
    try {
      const response = (await this.sendRawRequest({ type: 'stop' }, timeoutMs)) as
        RelayStopResponse | { ok: false; error: string }
      return response.ok === true
    } catch {
      return false
    }
  }

  /**
   * Queues real-time request pulses into the local relay's 2-second coalescer.
   * Spawns the relay on demand when `spawnSpec` is provided, and fails open without throwing.
   */
  async sendRealtime(
    batches: readonly RoutedPulse[],
    spawnSpec?: RelaySpawnSpec
  ): Promise<boolean> {
    const nonEmpty = batches.filter((batch) => batch && batch.requests.length > 0)
    if (
      nonEmpty.some(({ upstreamId, ...pulse }) => !validLocalId(upstreamId) || !isWirePulse(pulse))
    )
      return false
    if (nonEmpty.length === 0) {
      return true
    }

    try {
      const response = (await this.sendWithAutoSpawn(
        { type: 'realtime', batches: [...nonEmpty] },
        this.connectTimeoutMs,
        spawnSpec
      )) as RelayRealtimeResponse | { ok: false; error: string }
      return response.ok === true
    } catch (error) {
      this.logger?.debug('Failed to send realtime pulse to local relay (failed open)', {
        socketPath: this.socketPath,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  /**
   * Requests a serialized spool flush through the local relay (multiplexed over open WebSockets).
   * Falls back cleanly to direct `TelemetryReporter` / `spawnDetachedFlush` if the relay
   * cannot be reached.
   */
  async requestFlush(
    options: RelayFlushRequestOptions = {},
    spawnSpec?: RelaySpawnSpec
  ): Promise<RelayFlushClientResult> {
    const ipcReq: RelayIpcRequest = {
      type: 'flush',
      ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
      ...(options.upstream !== undefined ? { upstream: options.upstream } : {}),
      ...(options.wait !== undefined ? { wait: options.wait } : {}),
    }

    const timeoutMs = options.wait ? this.requestTimeoutMs : this.connectTimeoutMs

    try {
      const response = (await this.sendWithAutoSpawn(ipcReq, timeoutMs, spawnSpec)) as
        RelayFlushResponse | { ok: false; error: string }

      if (!response.ok) {
        throw new RegistryOrFlushError(response.error)
      }

      return {
        ok: true,
        viaRelay: true,
        ...(response.summary ? { summary: response.summary } : {}),
        ...(response.scheduled ? { scheduled: response.scheduled } : {}),
      }
    } catch (error) {
      if (error instanceof RegistryOrFlushError) {
        throw new Error(error.message)
      }

      this.logger?.debug('Local relay unavailable for flush; falling back to direct reporter', {
        socketPath: this.socketPath,
        error: error instanceof Error ? error.message : String(error),
      })

      if (options.fallback) {
        const { reporter, nodePath, cliEntryPath } = options.fallback
        if (options.wait) {
          const summary = await reporter.flush({
            ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
            ...(options.upstream !== undefined ? { upstream: options.upstream } : {}),
          })
          return {
            ok: true,
            viaRelay: false,
            summary,
          }
        }
        if (nodePath && cliEntryPath) {
          reporter.spawnDetachedFlush(nodePath, cliEntryPath)
          return {
            ok: true,
            viaRelay: false,
            scheduled: true,
          }
        }
      }

      return {
        ok: false,
        viaRelay: false,
      }
    }
  }

  private async sendWithAutoSpawn(
    request: RelayIpcRequest,
    timeoutMs: number,
    spawnSpec?: RelaySpawnSpec
  ): Promise<RelayIpcResponse> {
    try {
      return await this.sendRawRequest(request, timeoutMs)
    } catch (initialError) {
      if (!spawnSpec || !isConnectMissingError(initialError) || !canSpawnRelay(spawnSpec)) {
        throw initialError
      }
    }

    this.spawnDetachedRelay(spawnSpec)

    let lastError: unknown
    for (const waitMs of SPAWN_RETRY_DELAYS_MS) {
      await delay(waitMs)
      try {
        return await this.sendRawRequest(request, timeoutMs)
      } catch (retryError) {
        lastError = retryError
        if (!isConnectMissingError(retryError)) {
          throw retryError
        }
      }
    }

    throw lastError ?? new Error(`Timed out connecting to spawned relay at ${this.socketPath}`)
  }

  private spawnDetachedRelay(spec: RelaySpawnSpec): void {
    try {
      const child = this.spawnImpl(
        spec.nodePath,
        [spec.cliEntryPath, 'relay', 'serve', '--quiet'],
        {
          detached: true,
          stdio: 'ignore',
          env: spec.env ?? process.env,
        }
      )
      child.on('error', () => undefined)
      child.unref()
    } catch (error) {
      this.logger?.debug('Failed to spawn detached relay server', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private sendRawRequest(request: RelayIpcRequest, timeoutMs: number): Promise<RelayIpcResponse> {
    return new Promise<RelayIpcResponse>((resolve, reject) => {
      let settled = false
      const socket = net.createConnection(this.socketPath)
      socket.setEncoding('utf8')

      const finishError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          socket.destroy()
        } catch {
          // Ignore destroy error.
        }
        reject(err)
      }

      const finishOk = (response: RelayIpcResponse) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          socket.end()
        } catch {
          // Ignore end error.
        }
        resolve(response)
      }

      const timer = setTimeout(() => {
        finishError(new Error(`Relay IPC request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      let buffer = ''
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(request)}\n`)
      })

      socket.on('data', (chunk: string) => {
        buffer += chunk
        const newlineIdx = buffer.indexOf('\n')
        if (newlineIdx < 0) return
        const line = buffer.slice(0, newlineIdx).trim()
        try {
          const parsed = JSON.parse(line) as RelayIpcResponse
          finishOk(parsed)
        } catch {
          finishError(new Error('Invalid JSON response from local relay'))
        }
      })

      socket.on('error', (err) => finishError(err))
      socket.on('close', () => {
        if (!settled) {
          finishError(new Error('Local relay closed IPC socket before responding'))
        }
      })
    })
  }
}

class RegistryOrFlushError extends Error {}

function isConnectMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ECONNRESET'
}

function canSpawnRelay(spec: RelaySpawnSpec): boolean {
  return Boolean(
    spec.nodePath && spec.cliEntryPath && existsSync(spec.nodePath) && existsSync(spec.cliEntryPath)
  )
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
