import { isWirePulse, requireWireTurn } from './wire.js'
import {
  E_CLIENT_UPGRADE_REQUIRED,
  E_TELEMETRY_RATE_LIMITED,
  identityVersion,
  TOKTAKEN_IDENTITY_VERSION_HEADER,
  REALTIME_WS_INGEST_PATH,
  REALTIME_WS_MAX_PAYLOAD_BYTES,
  TOKTAKEN_CLIENT_VERSION_HEADER,
  normalizeClientVersion,
  type TelemetryIngestWsClientMessage,
  type TelemetryIngestWsServerMessage,
  type TelemetryRealtimeIngestInput,
  type ProjectLabelsRequest,
  type ProjectLabelsResponse,
  type TelemetryTurnBatchIngestResponse,
  type TelemetryTurnIngestInput,
  type TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import { WebSocket, type ClientOptions, type RawData } from 'ws'
import {
  IngestHttpError,
  retryAfterMs,
  TokTakenIngestClient,
  validateBatchAck,
  type TokTakenTransportClient,
} from './client.js'
import type { ReporterLogger } from './types.js'
import { REPORTER_VERSION } from './version.js'

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 45_000
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 10_000
const DEFAULT_WS_UNSUPPORTED_COOLDOWN_MS = 60_000

class WsUpgradeFallbackError extends Error {
  readonly httpStatus: number | undefined

  constructor(message: string, httpStatus?: number) {
    super(message)
    this.name = 'WsUpgradeFallbackError'
    this.httpStatus = httpStatus
  }
}

interface PendingTurnsRequest {
  resolve: (data: TelemetryTurnBatchIngestResponse) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface UpstreamWsIngestClientOptions {
  name?: string
  apiUrl: string
  deviceKey: string | null
  timeoutMs?: number
  keepAliveIntervalMs?: number
  keepAliveTimeoutMs?: number
  wsUnsupportedCooldownMs?: number
  clientVersion?: string
  fetchImpl?: typeof fetch
  httpClient?: TokTakenIngestClient
  logger?: ReporterLogger
  onUpgradeRequired?: () => Promise<void>
  webSocketFactory?: (url: string, options: ClientOptions) => WebSocket
}

/**
 * Converts a TokTaken HTTP(S) base URL into its `/api/v1/ws/ingest` WebSocket endpoint.
 */
export function buildWsIngestUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, '')
  const parsed = new URL(trimmed)
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:'
  } else if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:'
  }
  const basePath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = `${basePath}${REALTIME_WS_INGEST_PATH}`
  return parsed.toString()
}

/**
 * Maintains a single persistent upstream WebSocket connection (`/api/v1/ws/ingest`)
 * multiplexing both 2-second coalesced real-time pulses and durable turn spool batches,
 * with automatic 45-second keep-alive pings and seamless HTTP fallback when WS Upgrade is blocked.
 */
export class UpstreamWsIngestClient implements TokTakenTransportClient {
  private readonly upstreamName: string
  private readonly apiUrl: string
  private readonly wsUrl: string
  private readonly deviceKey: string | null
  private readonly timeoutMs: number
  private readonly keepAliveIntervalMs: number
  private readonly keepAliveTimeoutMs: number
  private readonly wsUnsupportedCooldownMs: number
  private readonly clientVersion: string
  private readonly httpClient: TokTakenIngestClient
  private readonly logger: ReporterLogger | undefined
  private readonly webSocketFactory: (url: string, options: ClientOptions) => WebSocket

  private ws: WebSocket | null = null
  private connectingSocket: WebSocket | null = null
  private connectPromise: Promise<WebSocket> | null = null
  private readonly closeAbortController = new AbortController()
  private keepAliveTimer: NodeJS.Timeout | null = null
  private keepAliveDeadlineTimer: NodeJS.Timeout | null = null
  private nextSeq = 1
  private readonly pendingTurns = new Map<number, PendingTurnsRequest>()
  private authFailedError: IngestHttpError | null = null
  private wsUnsupportedUntil = 0
  private closed = false
  private upgradeError: IngestHttpError | undefined
  private realtimeUntil = 0
  private readonly onUpgradeRequired: (() => Promise<void>) | undefined
  private blockUpgrade() {
    if (!this.upgradeError) {
      this.upgradeError = new IngestHttpError({
        code: E_CLIENT_UPGRADE_REQUIRED,
        message: 'Upgrade TokTaken before resuming telemetry.',
        status: 426,
        retryable: false,
      })
      this.logger?.error('Upgrade TokTaken before resuming telemetry', {
        upstream: this.upstreamName,
      })
      void this.onUpgradeRequired?.().catch(() => undefined)
      this.clearKeepAliveTimers()
      this.rejectAllPendingTurns(this.upgradeError)
    }
    return this.upgradeError
  }

  constructor(options: UpstreamWsIngestClientOptions) {
    this.onUpgradeRequired = options.onUpgradeRequired
    this.upstreamName = options.name ?? 'default'
    this.apiUrl = options.apiUrl.replace(/\/+$/, '')
    this.wsUrl = buildWsIngestUrl(this.apiUrl)
    this.deviceKey = options.deviceKey
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS
    this.keepAliveTimeoutMs =
      options.keepAliveTimeoutMs ?? Math.min(this.timeoutMs, DEFAULT_KEEP_ALIVE_TIMEOUT_MS)
    this.wsUnsupportedCooldownMs =
      options.wsUnsupportedCooldownMs ?? DEFAULT_WS_UNSUPPORTED_COOLDOWN_MS
    this.clientVersion = normalizeClientVersion(options.clientVersion) ?? REPORTER_VERSION
    this.logger = options.logger
    this.httpClient =
      options.httpClient ??
      new TokTakenIngestClient({
        apiUrl: this.apiUrl,
        deviceKey: this.deviceKey,
        timeoutMs: this.timeoutMs,
        clientVersion: this.clientVersion,
        fetchImpl: createCloseAwareFetch(
          options.fetchImpl ?? globalThis.fetch,
          this.closeAbortController.signal
        ),
      })
    this.webSocketFactory =
      options.webSocketFactory ?? ((url, wsOptions) => new WebSocket(url, wsOptions))
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN)
  }

  hasAuthFailed(): boolean {
    return Boolean(this.authFailedError)
  }

  /**
   * Sends a real-time request-level micro-batch over the persistent WebSocket,
   * falling back seamlessly to `POST /api/v1/ingest/realtime` if WS Upgrade fails.
   * Fire-and-forget safe: never throws to callers; trips auth circuit breaker on 401/403.
   */
  async sendRealtime(payload: TelemetryRealtimeIngestInput): Promise<void> {
    if (!isWirePulse(payload) || payload.requests.length === 0 || this.closed) {
      return
    }
    if (
      this.upgradeError ||
      Date.now() < this.realtimeUntil ||
      !this.deviceKey ||
      this.authFailedError
    ) {
      return
    }

    try {
      const socket = await this.ensureConnected()
      const frame: TelemetryIngestWsClientMessage = {
        type: 'realtime',
        seq: this.nextSeq++,
        payload,
      }
      await sendFrame(socket, JSON.stringify(frame))
      return
    } catch (error) {
      if (error instanceof IngestHttpError && error.status === 426) {
        this.blockUpgrade()
        return
      }
      if (error instanceof IngestHttpError && error.status === 429) {
        this.realtimeUntil = Date.now() + (error.retryAfterMs ?? 1000)
        return
      }
      if (error instanceof IngestHttpError && error.authFailure) {
        this.authFailedError = error
        return
      }
    }

    try {
      await this.httpClient.ingestRealtime(payload)
    } catch (httpError) {
      if (httpError instanceof IngestHttpError && httpError.status === 426) this.blockUpgrade()
      if (httpError instanceof IngestHttpError && httpError.status === 429)
        this.realtimeUntil = Date.now() + (httpError.retryAfterMs ?? 1000)
      if (httpError instanceof IngestHttpError && httpError.authFailure) {
        this.authFailedError = httpError
      }
      this.logger?.debug('Realtime HTTP fallback failed (dropped non-fatal pulse)', {
        upstream: this.upstreamName,
        error: httpError instanceof Error ? httpError.message : String(httpError),
      })
    }
  }

  async ingestRealtime(payload: TelemetryRealtimeIngestInput): Promise<void> {
    return this.sendRealtime(payload)
  }

  async registerProjectLabels(payload: ProjectLabelsRequest): Promise<ProjectLabelsResponse> {
    if (this.upgradeError) throw this.upgradeError
    try {
      return await this.httpClient.registerProjectLabels(payload)
    } catch (error) {
      if (error instanceof IngestHttpError && error.status === 426) throw this.blockUpgrade()
      throw error
    }
  }

  /**
   * Sends a batch of durable turns over the exact same persistent WebSocket and awaits
   * `turns_ack` (or converts `turns_error` into `IngestHttpError`).
   * Falls back seamlessly to `httpClient.ingestTurnsBatch(turns)` if WS Upgrade fails.
   */
  async ingestTurnsBatch(
    turns: readonly TelemetryTurnIngestInput[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    turns.forEach(requireWireTurn)
    if (turns.length === 0) {
      return {
        totalTurns: 0,
        acceptedTurns: 0,
        duplicateTurns: 0,
        acceptedRequests: 0,
        driver: 'none',
        results: [],
      }
    }

    if (this.upgradeError) throw this.upgradeError
    this.assertAuthenticated()

    let socket: WebSocket
    try {
      socket = await this.ensureConnected()
    } catch (connectError) {
      if (connectError instanceof IngestHttpError && connectError.authFailure) {
        this.authFailedError = connectError
        throw connectError
      }
      if (connectError instanceof IngestHttpError && [426, 429].includes(connectError.status))
        throw connectError
      return this.fallbackHttpTurnsBatch(turns)
    }

    return this.sendTurnsOverSocket(socket, turns)
  }

  async ingestTurn(payload: TelemetryTurnIngestInput): Promise<TelemetryTurnIngestResponse> {
    requireWireTurn(payload)
    if (this.upgradeError) throw this.upgradeError
    this.assertAuthenticated()

    let socket: WebSocket
    try {
      socket = await this.ensureConnected()
    } catch (connectError) {
      if (connectError instanceof IngestHttpError && connectError.authFailure) {
        this.authFailedError = connectError
        throw connectError
      }
      if (connectError instanceof IngestHttpError && [426, 429].includes(connectError.status))
        throw connectError
      return this.fallbackHttpSingleTurn(payload)
    }

    const batch = await this.sendTurnsOverSocket(socket, [payload])
    return batch.results[0]!
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.closeAbortController.abort()
    this.clearKeepAliveTimers()

    const currentConnect = this.connectPromise
    this.connectPromise = null

    this.rejectAllPendingTurns(
      new IngestHttpError({
        message: 'WebSocket ingest client closed.',
        status: 0,
        code: 'E_WS_CLOSED',
        retryable: true,
      })
    )

    const socket = this.ws
    this.ws = null
    const connectingSocket = this.connectingSocket
    this.connectingSocket = null
    if (connectingSocket && connectingSocket.readyState !== WebSocket.CLOSED) {
      try {
        connectingSocket.terminate()
      } catch {
        // Ignore termination errors during shutdown.
      }
    }

    if (socket) {
      await closeSocketGracefully(socket)
    } else if (currentConnect) {
      try {
        const opened = await currentConnect
        await closeSocketGracefully(opened)
      } catch {
        // Ignore handshake error while closing.
      }
    }
  }

  private assertAuthenticated(): void {
    if (!this.deviceKey) {
      throw new IngestHttpError({
        message: 'TOKTAKEN_DEVICE_KEY is not configured.',
        status: 401,
        code: 'E_MISSING_DEVICE_KEY',
        retryable: true,
        authFailure: true,
      })
    }
    if (this.authFailedError) {
      throw this.authFailedError
    }
  }

  private async fallbackHttpTurnsBatch(
    turns: readonly TelemetryTurnIngestInput[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    try {
      return await this.httpClient.ingestTurnsBatch(turns)
    } catch (error) {
      if (error instanceof IngestHttpError && error.status === 426) throw this.blockUpgrade()
      if (error instanceof IngestHttpError && error.authFailure) {
        this.authFailedError = error
      }
      throw error
    }
  }

  private async fallbackHttpSingleTurn(
    turn: TelemetryTurnIngestInput
  ): Promise<TelemetryTurnIngestResponse> {
    try {
      return await this.httpClient.ingestTurn(turn)
    } catch (error) {
      if (error instanceof IngestHttpError && error.status === 426) throw this.blockUpgrade()
      if (error instanceof IngestHttpError && error.authFailure) {
        this.authFailedError = error
      }
      throw error
    }
  }

  private async sendTurnsOverSocket(
    socket: WebSocket,
    turns: readonly TelemetryTurnIngestInput[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    if (socket.readyState !== WebSocket.OPEN) {
      // A close frame may already be in flight. Learn why before replaying over HTTP.
      await closeSettled(socket)
      if (this.upgradeError) throw this.upgradeError
      return this.fallbackHttpTurnsBatch(turns)
    }

    const seq = this.nextSeq++
    const frame: TelemetryIngestWsClientMessage = {
      type: 'turns',
      seq,
      turns: [...turns],
    }

    const json = JSON.stringify(frame)
    if (Buffer.byteLength(json) > REALTIME_WS_MAX_PAYLOAD_BYTES) {
      // Keep the socket usable for pulses and smaller turns.
      return this.fallbackHttpTurnsBatch(turns)
    }

    const ack = await new Promise<TelemetryTurnBatchIngestResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTurns.delete(seq)
        reject(
          new IngestHttpError({
            message: `Timed out waiting for WebSocket turns_ack after ${this.timeoutMs}ms`,
            status: 408,
            code: 'E_WS_ACK_TIMEOUT',
            retryable: true,
          })
        )
      }, this.timeoutMs)
      timer.unref?.()

      this.pendingTurns.set(seq, { resolve, reject, timer })

      socket.send(json, (err) => {
        if (err) {
          const pending = this.pendingTurns.get(seq)
          if (pending) {
            clearTimeout(pending.timer)
            this.pendingTurns.delete(seq)
            pending.reject(
              new IngestHttpError({
                message: 'WebSocket send error',
                status: 0,
                code: 'E_WS_SEND_ERROR',
                retryable: true,
              })
            )
          }
        }
      })
    })
    return validateBatchAck(turns, ack)
  }

  private ensureConnected(): Promise<WebSocket> {
    if (this.upgradeError) return Promise.reject(this.upgradeError)
    if (this.closed) {
      return Promise.reject(new WsUpgradeFallbackError('Client is closed'))
    }
    if (this.authFailedError) {
      return Promise.reject(this.authFailedError)
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws)
    }
    if (this.connectPromise) {
      return this.connectPromise
    }
    if (Date.now() < this.wsUnsupportedUntil) {
      return Promise.reject(
        new WsUpgradeFallbackError('WebSocket upgrade is temporarily in HTTP fallback cooldown')
      )
    }

    const promise = new Promise<WebSocket>((resolve, reject) => {
      let settled = false
      const socket = this.webSocketFactory(this.wsUrl, {
        headers: {
          Authorization: `Bearer ${this.deviceKey}`,
          'User-Agent': `toktaken-harness-relay/${this.clientVersion}`,
          [TOKTAKEN_CLIENT_VERSION_HEADER]: this.clientVersion,
          [TOKTAKEN_IDENTITY_VERSION_HEADER]: String(identityVersion),
        },
        handshakeTimeout: this.timeoutMs,
      })
      this.connectingSocket = socket

      // Permanent error listener prevents Node EventEmitter uncaught error throws when `ws`
      // aborts a CONNECTING socket asynchronously after `unexpected-response` or timeout.
      socket.on('error', (error: Error) => {
        if (!settled) {
          onError(error)
          return
        }
        this.logger?.debug('Upstream WebSocket error', {
          upstream: this.upstreamName,
          error: error.message,
        })
      })

      const handshakeTimer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanupHandshakeListeners()
        try {
          socket.terminate()
        } catch {
          // Ignore terminate error.
        }
        reject(
          new WsUpgradeFallbackError(`WebSocket handshake timed out after ${this.timeoutMs}ms`)
        )
      }, this.timeoutMs)
      handshakeTimer.unref?.()

      const onOpen = () => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        cleanupHandshakeListeners()

        if (this.closed) {
          try {
            socket.close(1000, 'relay_shutdown')
          } catch {
            // Ignore close error.
          }
          reject(new WsUpgradeFallbackError('Client closed during handshake'))
          return
        }

        this.ws = socket
        this.attachConnectedListeners(socket)
        this.startKeepAlive(socket)
        resolve(socket)
      }

      const onUnexpectedResponse = (
        req: { destroy?: () => void },
        res: { statusCode?: number; headers?: { 'retry-after'?: string }; resume?: () => void }
      ) => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        cleanupHandshakeListeners()
        res.resume?.()
        req?.destroy?.()

        const status = res.statusCode ?? 0

        if (status === 426) {
          reject(this.blockUpgrade())
          return
        }
        if (status === 429) {
          reject(
            new IngestHttpError({
              message: 'WebSocket ingest upgrade rate limited',
              status,
              retryable: true,
              retryAfterMs: retryAfterMs(res.headers?.['retry-after'] ?? null),
            })
          )
          return
        }

        if (status === 401 || status === 403) {
          const authErr = new IngestHttpError({
            message: `WebSocket ingest rejected with HTTP ${status}`,
            status,
            code: `HTTP_${status}`,
            retryable: true,
            authFailure: true,
          })
          this.authFailedError = authErr
          reject(authErr)
          return
        }

        if (status === 404 || status === 405 || status === 501 || (status >= 200 && status < 400)) {
          this.wsUnsupportedUntil = Date.now() + this.wsUnsupportedCooldownMs
        }

        reject(new WsUpgradeFallbackError(`WebSocket upgrade rejected with HTTP ${status}`, status))
      }

      const onError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        cleanupHandshakeListeners()
        reject(new WsUpgradeFallbackError(err.message))
      }

      const onClose = (code: number, reason?: Buffer) => {
        if (settled) return
        settled = true
        clearTimeout(handshakeTimer)
        cleanupHandshakeListeners()
        if (isUpgradeClose(code, reason)) return reject(this.blockUpgrade())
        reject(new WsUpgradeFallbackError(`WebSocket closed before open (code=${code})`))
      }

      const cleanupHandshakeListeners = () => {
        if (this.connectingSocket === socket) this.connectingSocket = null
        socket.removeListener('open', onOpen)
        socket.removeListener('unexpected-response', onUnexpectedResponse)
        socket.removeListener('close', onClose)
      }

      socket.once('open', onOpen)
      socket.once('unexpected-response', onUnexpectedResponse)
      socket.once('close', onClose)
    }).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null
      }
    })

    this.connectPromise = promise
    return promise
  }

  private attachConnectedListeners(socket: WebSocket): void {
    socket.on('pong', () => {
      this.clearKeepAliveDeadline()
    })

    socket.on('message', (data: RawData) => {
      this.clearKeepAliveDeadline()
      this.handleServerMessage(rawDataToString(data))
    })

    socket.on('close', (code: number, reason?: Buffer) => {
      if (this.ws === socket) {
        this.ws = null
        this.clearKeepAliveTimers()
      }
      // The server may refuse an outdated protocol with a bare policy close frame.
      if (isUpgradeClose(code, reason)) {
        this.blockUpgrade()
        return
      }
      this.rejectAllPendingTurns(
        new IngestHttpError({
          message: `WebSocket closed before turns_ack (code=${code})`,
          status: 0,
          code: 'E_WS_CLOSED',
          retryable: true,
        })
      )
    })
  }

  private startKeepAlive(socket: WebSocket): void {
    this.clearKeepAliveTimers()
    if (this.keepAliveIntervalMs <= 0) return

    this.keepAliveTimer = setInterval(() => {
      if (this.closed || this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
        this.clearKeepAliveTimers()
        return
      }

      // Arm pong/message deadline before sending protocol + application ping.
      if (!this.keepAliveDeadlineTimer) {
        this.keepAliveDeadlineTimer = setTimeout(() => {
          this.keepAliveDeadlineTimer = null
          if (this.ws !== socket) return
          this.logger?.debug(
            'Upstream WebSocket keep-alive timed out; terminating & reconnecting',
            {
              upstream: this.upstreamName,
            }
          )
          this.ws = null
          this.clearKeepAliveTimers()
          try {
            socket.terminate()
          } catch {
            // Ignore terminate error.
          }
          if (!this.closed && !this.authFailedError) {
            void this.ensureConnected().catch(() => undefined)
          }
        }, this.keepAliveTimeoutMs)
        this.keepAliveDeadlineTimer.unref?.()
      }

      try {
        socket.ping()
      } catch {
        // Ignore ping error; deadline or close handler will recover.
      }
      const pingMsg: TelemetryIngestWsClientMessage = {
        type: 'ping',
        ts: Date.now(),
      }
      socket.send(JSON.stringify(pingMsg), () => undefined)
    }, this.keepAliveIntervalMs)

    this.keepAliveTimer.unref?.()
  }

  private clearKeepAliveDeadline(): void {
    if (this.keepAliveDeadlineTimer) {
      clearTimeout(this.keepAliveDeadlineTimer)
      this.keepAliveDeadlineTimer = null
    }
  }

  private clearKeepAliveTimers(): void {
    this.clearKeepAliveDeadline()
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
  }

  private handleServerMessage(rawText: string): void {
    let parsed: TelemetryIngestWsServerMessage | null = null
    try {
      parsed = JSON.parse(rawText) as TelemetryIngestWsServerMessage
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return

    if (parsed.type === 'turns_ack') {
      const pending = this.pendingTurns.get(parsed.seq)
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingTurns.delete(parsed.seq)
        pending.resolve(parsed.data)
      }
      return
    }

    if (parsed.type !== 'turns_error' && parsed.type !== 'error') return
    if (parsed.code === E_CLIENT_UPGRADE_REQUIRED) {
      this.blockUpgrade()
      return
    }
    const hint = (parsed as { retryAfterMs?: number }).retryAfterMs
    const delay =
      typeof hint === 'number' && Number.isFinite(hint)
        ? Math.min(3600000, Math.max(0, hint))
        : 1000
    if (
      parsed.code === 'E_RATE_LIMIT_EXCEEDED' ||
      parsed.code === E_TELEMETRY_RATE_LIMITED ||
      (hint !== undefined && (parsed as { retryable?: boolean }).retryable)
    ) {
      const err = new IngestHttpError({
        status: 429,
        code: parsed.code,
        message: 'Rate limited',
        retryable: true,
        retryAfterMs: delay,
      })
      const pending = parsed.seq !== undefined ? this.pendingTurns.get(parsed.seq) : undefined
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingTurns.delete(parsed.seq!)
        pending.reject(err)
      } else this.realtimeUntil = Date.now() + delay
      return
    }

    if (parsed.type === 'turns_error') {
      const authFailure = Boolean(parsed.authFailure)
      const validation =
        parsed.code === 'E_VALIDATION_ERROR' ||
        parsed.code === 'E_INVALID_TELEMETRY_PAYLOAD' ||
        parsed.code === 'E_VALIDATION_FAILURE'
      // Unknown gateway errors are transient. Only explicit payload failures
      // qualify for per-turn isolation and dead-lettering.
      let status = 503
      if (authFailure) status = 401
      else if (parsed.code === 'E_TELEMETRY_INGEST_FAILED') status = 500
      else if (validation && parsed.retryable === false) status = 422
      const err = new IngestHttpError({
        message: 'Ingest rejected by upstream.',
        status,
        code: parsed.code,
        retryable: status !== 422,
        authFailure,
      })
      if (authFailure) {
        this.authFailedError = err
      }
      const pending = this.pendingTurns.get(parsed.seq)
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingTurns.delete(parsed.seq)
        pending.reject(err)
      }
      return
    }

    if (parsed.type === 'error') {
      const isAuthCode =
        parsed.code === 'E_UNAUTHORIZED' ||
        parsed.code === 'E_FORBIDDEN' ||
        parsed.code === 'E_INVALID_DEVICE_KEY'
      const isValidationCode =
        parsed.code === 'E_VALIDATION_FAILURE' || parsed.code === 'E_INVALID_TELEMETRY_PAYLOAD'
      const err = new IngestHttpError({
        message: 'Ingest rejected by upstream.',
        status: isAuthCode ? 401 : isValidationCode ? 422 : 503,
        code: parsed.code,
        retryable: !isValidationCode,
        authFailure: isAuthCode,
      })
      if (isAuthCode) {
        this.authFailedError = err
      }
      if (parsed.seq !== undefined) {
        const pending = this.pendingTurns.get(parsed.seq)
        if (pending) {
          clearTimeout(pending.timer)
          this.pendingTurns.delete(parsed.seq)
          pending.reject(err)
        }
      }
    }
  }

  private rejectAllPendingTurns(error: IngestHttpError): void {
    for (const [seq, pending] of this.pendingTurns.entries()) {
      clearTimeout(pending.timer)
      this.pendingTurns.delete(seq)
      pending.reject(error)
    }
  }
}

function sendFrame(socket: WebSocket, serialized: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new WsUpgradeFallbackError('WebSocket is not open'))
      return
    }
    socket.send(serialized, (err) => {
      if (err) {
        reject(err)
      } else {
        resolve()
      }
    })
  })
}

function createCloseAwareFetch(fetchImpl: typeof fetch, closeSignal: AbortSignal): typeof fetch {
  return (input, init = {}) => {
    const controller = new AbortController()
    const signals = [init.signal, closeSignal].filter((signal): signal is AbortSignal =>
      Boolean(signal)
    )
    const listeners = new Map<AbortSignal, () => void>()
    const abortFrom = (signal: AbortSignal) => {
      if (!controller.signal.aborted) controller.abort(signal.reason)
    }

    for (const signal of signals) {
      if (signal.aborted) {
        abortFrom(signal)
      } else {
        const listener = () => abortFrom(signal)
        listeners.set(signal, listener)
        signal.addEventListener('abort', listener, { once: true })
      }
    }

    return Promise.resolve()
      .then(() => fetchImpl(input, { ...init, signal: controller.signal }))
      .finally(() => {
        for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener)
      })
  }
}

function closeSocketGracefully(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve()
      return
    }
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        socket.terminate()
      } catch {
        // Ignore terminate error.
      }
      done()
    }, 250)
    timer.unref?.()

    socket.once('close', done)
    try {
      socket.close(1000, 'relay_shutdown')
    } catch {
      try {
        socket.terminate()
      } catch {
        // Ignore terminate error.
      }
      done()
    }
  })
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function isUpgradeClose(code: number, reason?: Buffer): boolean {
  return code === 1008 && reason?.toString('utf8') === E_CLIENT_UPGRADE_REQUIRED
}

function closeSettled(socket: WebSocket, timeoutMs = 1_000): Promise<void> {
  if (socket.readyState !== WebSocket.CLOSING) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs)
    timer.unref?.()
    function done() {
      clearTimeout(timer)
      socket.removeListener('close', done)
      resolve()
    }
    socket.once('close', done)
  })
}
