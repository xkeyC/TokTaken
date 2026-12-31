import { ServerResponse, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import { configProvider } from '@adonisjs/core'
import { HttpContext } from '@adonisjs/core/http'
import { Logger } from '@adonisjs/core/logger'
import appEmitter from '@adonisjs/core/services/emitter'
import type { ApplicationService } from '@adonisjs/core/types'
import { Session } from '@adonisjs/session'
import type { ResolvedSessionConfig } from '@adonisjs/session/types'
import {
  REALTIME_WS_DASHBOARD_PATH,
  REALTIME_WS_INGEST_PATH,
  REALTIME_WS_MAX_PAYLOAD_BYTES,
  TOKTAKEN_CLIENT_VERSION_HEADER,
  type TelemetryIngestWsServerMessage,
  type TelemetryRealtimeWsServerMessage,
} from '@toktaken/shared'
import { errors as vineErrors } from '@vinejs/vine'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { readBrowserUserId } from '#auth/session/browser_session'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import { InvalidDeviceKeyException } from '#exceptions/device_exception'
import DomainException from '#exceptions/domain_exception'
import {
  validationMessage,
  ClientUpgradeRequiredException,
  TelemetryPayloadValidationException,
  TelemetryRateLimitException,
} from '#exceptions/telemetry_exception'
import type OrganizationRepository from '#repositories/organization_repository'
import UserRepository from '#repositories/user_repository'
import { admission, IDENTITY_HEADER } from '#services/telemetry_admission'
import type DeviceAuthService from '#services/device_auth_service'
import type TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import type TelemetryIngestService from '#services/telemetry_ingest_service'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import DashboardSubscriptions, {
  type DashboardSession,
} from '#telemetry/realtime/dashboard_subscriptions'
import type { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'
import type { RealtimeBucketChange } from '#telemetry/realtime/realtime_store_contract'
import { ingestRealtimeValidator, ingestTurnBatchValidator } from '#validators/telemetry'

const DIRTY_PUSH_DEBOUNCE_MS = 200
const DEVICE_REVOKED_WS_CLOSE_CODE = 4001
const SLOW_DASHBOARD_CLOSE_CODE = 1013

type UpgradeableHttpServer = HttpServer | HttpsServer

interface DashboardClientSession extends DashboardSession {
  ws: WebSocket
}

export interface RealtimeWsGatewayOptions {
  pushDebounceMs?: number
  maxDashboardBufferedBytes?: number
}

/**
 * Dual-channel WebSocket gateway sharing the AdonisJS Node HTTP server:
 * - `/api/v1/ws/ingest`: Device-key authenticated persistent ingest multiplex
 *   (`realtime` pulses + `turns` durable batches + `ping`/`pong`).
 * - `/api/v1/ws/realtime`: Browser session-cookie authenticated live dashboard push
 *   (`subscribe`/`unsubscribe` for `personal` and `organization` scopes + 200ms coalesced changes).
 */
export default class RealtimeWsGateway {
  readonly #ingestWss: WebSocketServer
  readonly #dashboardWss: WebSocketServer
  readonly #attachedServers = new WeakMap<UpgradeableHttpServer, () => void>()
  readonly #detachCallbacks = new Set<() => void>()
  readonly #ingestSocketsByDeviceId = new Map<string, Set<WebSocket>>()
  readonly #dashboard: DashboardSubscriptions
  readonly #pendingDirtyUserIds = new Set<number>()
  readonly #pendingBucketChanges = new Map<string, RealtimeBucketChange>()
  readonly #pushDebounceMs: number
  readonly #maxDashboardBufferedBytes: number

  #dirtyFlushTimer: ReturnType<typeof setTimeout> | null = null
  #flushInFlight = false
  #sessionConfigPromise: Promise<ResolvedSessionConfig | null> | null = null
  readonly #unsubscribeDeviceInvalidation: () => void
  readonly #unsubscribeDirtyUsers: () => void
  readonly #unsubscribeProjects: () => void
  readonly #unsubscribeMembership: () => void

  constructor(
    private readonly app: ApplicationService,
    private readonly deviceAuthService: DeviceAuthService,
    private readonly telemetryIngestService: TelemetryIngestService,
    analyticsService: TelemetryAnalyticsService,
    organizationRepository: OrganizationRepository,
    realtimeStore: RealtimeTelemetryStoreContract,
    telemetryStore: TelemetryStoreContract,
    options: RealtimeWsGatewayOptions = {}
  ) {
    this.#dashboard = new DashboardSubscriptions(
      analyticsService,
      organizationRepository,
      realtimeStore,
      telemetryStore
    )
    this.#pushDebounceMs = options.pushDebounceMs ?? DIRTY_PUSH_DEBOUNCE_MS
    this.#maxDashboardBufferedBytes = Math.max(
      1,
      Math.trunc(options.maxDashboardBufferedBytes ?? 1_048_576)
    )
    this.#ingestWss = new WebSocketServer({
      noServer: true,
      maxPayload: REALTIME_WS_MAX_PAYLOAD_BYTES,
    })
    this.#dashboardWss = new WebSocketServer({
      // Compress large initial views, leaving the frequent small deltas uncompressed.
      perMessageDeflate: {
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        threshold: 1024,
        zlibDeflateOptions: { level: 3 },
      },
      noServer: true,
      maxPayload: REALTIME_WS_MAX_PAYLOAD_BYTES,
    })

    this.#unsubscribeDeviceInvalidation = this.deviceAuthService.onDeviceInvalidated(
      (deviceId, { disconnectSockets }) => {
        if (disconnectSockets) {
          this.#disconnectDeviceIngestSockets(deviceId)
        } else {
          this.#dashboard.deviceRenamed(deviceId)
        }
      }
    )

    this.#unsubscribeProjects = appEmitter.on('project:changed', (owner) =>
      this.#dashboard.projectChanged(owner)
    )
    this.#unsubscribeMembership = appEmitter.on(
      'organization:memberRemoved',
      ({ organizationId, userId }) => {
        this.#dashboard.memberRemoved(organizationId, userId)
      }
    )
    this.#unsubscribeDirtyUsers = realtimeStore.onUsersDirty((dirtyUserIds, changes) => {
      this.#scheduleDirtyPush(dirtyUserIds, changes)
    })
  }

  attachToServer(httpServer: UpgradeableHttpServer): () => void {
    const existingDetach = this.#attachedServers.get(httpServer)
    if (existingDetach) {
      return existingDetach
    }

    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => {
        // Guard against unhandled raw socket resets before WebSocket upgrade completes.
      })

      let parsedUrl: URL
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        rejectUpgrade(socket, 400, 'Bad Request')
        return
      }

      if (parsedUrl.pathname === REALTIME_WS_INGEST_PATH) {
        void this.#handleIngestUpgrade(req, socket, head)
        return
      }

      if (parsedUrl.pathname === REALTIME_WS_DASHBOARD_PATH) {
        void this.#handleDashboardUpgrade(req, socket, head, parsedUrl)
        return
      }

      if (httpServer.listenerCount('upgrade') <= 1) {
        rejectUpgrade(socket, 404, 'Not Found')
      }
    }

    httpServer.on('upgrade', onUpgrade)

    let detached = false
    const detach = () => {
      if (detached) {
        return
      }
      detached = true
      httpServer.off('upgrade', onUpgrade)
      this.#attachedServers.delete(httpServer)
      this.#detachCallbacks.delete(detach)
    }

    this.#attachedServers.set(httpServer, detach)
    this.#detachCallbacks.add(detach)
    return detach
  }

  async close(): Promise<void> {
    if (this.#dirtyFlushTimer !== null) {
      clearTimeout(this.#dirtyFlushTimer)
      this.#dirtyFlushTimer = null
    }
    this.#pendingDirtyUserIds.clear()
    this.#pendingBucketChanges.clear()

    this.#unsubscribeDeviceInvalidation()
    this.#unsubscribeDirtyUsers()
    this.#unsubscribeProjects()
    this.#unsubscribeMembership()

    for (const detach of [...this.#detachCallbacks]) {
      detach()
    }

    for (const client of this.#ingestWss.clients) {
      try {
        client.close(1001, 'Server shutting down')
      } catch {
        client.terminate()
      }
    }

    for (const client of this.#dashboardWss.clients) {
      try {
        client.close(1001, 'Server shutting down')
      } catch {
        client.terminate()
      }
    }

    this.#ingestSocketsByDeviceId.clear()
    this.#dashboard.close()

    await Promise.all([
      new Promise<void>((resolve) => this.#ingestWss.close(() => resolve())),
      new Promise<void>((resolve) => this.#dashboardWss.close(() => resolve())),
    ])
  }

  async #handleIngestUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let deviceContext: AuthenticatedDeviceContext
    let clientVersion: string | null
    try {
      const authHeader = firstHeaderValue(req.headers['authorization'])
      const keyHeader = firstHeaderValue(req.headers['x-toktaken-device-key'])
      const rawKey = this.deviceAuthService.extractKeyFromHeaders(authHeader, keyHeader)
      clientVersion = this.deviceAuthService.extractClientVersionFromHeaders(
        firstHeaderValue(req.headers[TOKTAKEN_CLIENT_VERSION_HEADER]),
        firstHeaderValue(req.headers['user-agent'])
      )
      deviceContext = await this.deviceAuthService.authenticate(rawKey, extractClientIp(req), {
        clientVersion,
        deferHeartbeat: true,
      })
    } catch {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    if (socket.destroyed || !socket.writable) {
      return
    }

    this.#ingestWss.handleUpgrade(req, socket, head, (ws) => {
      this.#ingestWss.emit('connection', ws, req)
      try {
        admission.preflight(
          deviceContext.deviceId,
          firstHeaderValue(req.headers[IDENTITY_HEADER]),
          clientVersion
        )
      } catch {
        ws.on('error', () => {})
        ws.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
        return
      }
      this.#onIngestConnection(ws, deviceContext, () =>
        this.deviceAuthService.heartbeat(
          deviceContext.deviceId,
          extractClientIp(req),
          clientVersion
        )
      )
    })
  }

  #onIngestConnection(
    ws: WebSocket,
    deviceContext: AuthenticatedDeviceContext,
    heartbeat: () => void
  ): void {
    let deviceSockets = this.#ingestSocketsByDeviceId.get(deviceContext.deviceId)
    if (!deviceSockets) {
      deviceSockets = new Set<WebSocket>()
      this.#ingestSocketsByDeviceId.set(deviceContext.deviceId, deviceSockets)
    }
    deviceSockets.add(ws)

    ws.on('error', () => {
      // Handled via close cleanup.
    })

    ws.on('close', () => {
      const sockets = this.#ingestSocketsByDeviceId.get(deviceContext.deviceId)
      if (sockets) {
        sockets.delete(ws)
        if (sockets.size === 0) {
          this.#ingestSocketsByDeviceId.delete(deviceContext.deviceId)
        }
      }
    })

    ws.on('message', (rawData, isBinary) => {
      if (ws.readyState === WebSocket.OPEN)
        void this.#handleIngestMessage(ws, deviceContext, rawData, isBinary, heartbeat)
    })
  }

  async #handleIngestMessage(
    ws: WebSocket,
    deviceContext: AuthenticatedDeviceContext,
    rawData: RawData,
    isBinary: boolean,
    heartbeat: () => void
  ): Promise<void> {
    if (isBinary) {
      sendJson(ws, {
        type: 'error',
        retryable: false,
        code: 'E_INVALID_JSON',
        message: 'Binary WebSocket frames are not supported.',
      } satisfies TelemetryIngestWsServerMessage)
      return
    }

    const raw = frameText(rawData)
    try {
      admission.checkLargeFrame(deviceContext.deviceId, raw)
    } catch {
      sendJson(ws, {
        type: 'error',
        code: 'E_CLIENT_UPGRADE_REQUIRED',
        message: 'A v2-compatible client is required.',
        retryable: false,
      })
      ws.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
      return
    }
    const parsed = parseJsonObject(raw)
    if (!parsed) {
      sendJson(ws, {
        type: 'error',
        retryable: false,
        code: 'E_INVALID_JSON',
        message: 'WebSocket message must be a valid JSON object.',
      } satisfies TelemetryIngestWsServerMessage)
      return
    }

    const msgType = parsed.type
    if (msgType === 'ping') {
      if (
        Object.keys(parsed).some((key) => key !== 'type' && key !== 'ts') ||
        (parsed.ts !== undefined && (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)))
      ) {
        sendJson(ws, {
          type: 'error',
          code: 'E_VALIDATION_ERROR',
          message: 'Invalid ping frame.',
          retryable: false,
        })
        return
      }
      const ts = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : undefined
      sendJson(ws, {
        type: 'pong',
        ...(ts !== undefined ? { ts } : {}),
      } satisfies TelemetryIngestWsServerMessage)
      return
    }

    if (msgType === 'realtime') {
      const seq =
        typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : undefined

      try {
        admission.verify(deviceContext.deviceId, parsed.payload)
        admission.consume(deviceContext.deviceId, 'realtime')
        if (
          Object.keys(parsed).some((k) => !['type', 'payload', 'seq'].includes(k)) ||
          (parsed.seq !== undefined && seq === undefined)
        )
          throw new TelemetryPayloadValidationException('Invalid realtime frame.')
        const validated = await ingestRealtimeValidator.validate(parsed.payload)
        const acceptedRequests = this.telemetryIngestService.ingestRealtime(
          validated,
          deviceContext
        )

        heartbeat()
        if (seq !== undefined) {
          sendJson(ws, {
            type: 'realtime_ack',
            seq,
            acceptedRequests,
          } satisfies TelemetryIngestWsServerMessage)
        }
      } catch (error) {
        if (error instanceof ClientUpgradeRequiredException) {
          sendJson(ws, {
            type: 'error',
            seq,
            code: 'E_CLIENT_UPGRADE_REQUIRED',
            message: error.message,
            retryable: false,
          })
          ws.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
          return
        }
        if (
          error instanceof vineErrors.E_VALIDATION_ERROR ||
          error instanceof TelemetryPayloadValidationException
        ) {
          sendJson(ws, {
            type: 'error',
            retryable: false,
            ...(seq !== undefined ? { seq } : {}),
            code: 'E_VALIDATION_ERROR',
            message: validationMessage(error),
          } satisfies TelemetryIngestWsServerMessage)
          return
        }

        if (error instanceof TelemetryRateLimitException) {
          sendJson(ws, {
            type: 'error',
            ...(seq !== undefined ? { seq } : {}),
            code: error.code ?? 'E_TELEMETRY_RATE_LIMITED',
            message: error.message,
            retryable: true,
            retryAfterMs: error.retryAfterMs,
          } satisfies TelemetryIngestWsServerMessage)
          return
        }

        sendJson(ws, {
          type: 'error',
          retryable: true,
          ...(seq !== undefined ? { seq } : {}),
          code: 'E_INTERNAL_ERROR',
          message: 'Failed to ingest realtime telemetry.',
        } satisfies TelemetryIngestWsServerMessage)
      }
      return
    }

    if (msgType === 'turns') {
      try {
        admission.verify(deviceContext.deviceId, parsed, true)
      } catch {
        const error = new ClientUpgradeRequiredException()
        if (typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) {
          sendJson(ws, classifyTurnsIngestError(parsed.seq, error))
        } else {
          sendJson(ws, {
            type: 'error',
            code: 'E_CLIENT_UPGRADE_REQUIRED',
            message: error.message,
            retryable: false,
          })
        }
        ws.close(1008, 'E_CLIENT_UPGRADE_REQUIRED')
        return
      }
      if (typeof parsed.seq !== 'number' || !Number.isFinite(parsed.seq)) {
        sendJson(ws, {
          type: 'error',
          retryable: false,
          code: 'E_VALIDATION_ERROR',
          message: 'Numeric "seq" is required for turns messages.',
        } satisfies TelemetryIngestWsServerMessage)
        return
      }

      const seq = parsed.seq
      try {
        admission.consume(deviceContext.deviceId, 'history')
        if (Object.keys(parsed).some((k) => !['type', 'turns', 'seq'].includes(k)))
          throw new TelemetryPayloadValidationException('Invalid turns frame.')
        const validated = await ingestTurnBatchValidator.validate({ turns: parsed.turns })
        const result = await this.telemetryIngestService.ingestTurnBatch(validated, deviceContext)
        heartbeat()
        sendJson(ws, {
          type: 'turns_ack',
          seq,
          data: result,
        } satisfies TelemetryIngestWsServerMessage)
      } catch (error) {
        sendJson(ws, classifyTurnsIngestError(seq, error))
      }
      return
    }

    sendJson(ws, {
      type: 'error',
      retryable: false,
      code: 'E_UNSUPPORTED_MESSAGE_TYPE',
      message: 'Unsupported WebSocket message type.',
    } satisfies TelemetryIngestWsServerMessage)
  }

  #disconnectDeviceIngestSockets(deviceId: string): void {
    const sockets = this.#ingestSocketsByDeviceId.get(deviceId)
    if (!sockets || sockets.size === 0) {
      return
    }

    for (const ws of [...sockets]) {
      try {
        ws.close(DEVICE_REVOKED_WS_CLOSE_CODE, 'Device key invalidated')
      } catch {
        ws.terminate()
      }
    }
    this.#ingestSocketsByDeviceId.delete(deviceId)
  }

  async #handleDashboardUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    parsedUrl: URL
  ): Promise<void> {
    let userId: number
    try {
      userId = await this.#authenticateWebSessionUserId(req)
    } catch {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    if (socket.destroyed || !socket.writable) {
      return
    }

    this.#dashboardWss.handleUpgrade(req, socket, head, (ws) => {
      this.#dashboardWss.emit('connection', ws, req)
      this.#onDashboardConnection(ws, userId, parsedUrl)
    })
  }

  async #authenticateWebSessionUserId(req: IncomingMessage): Promise<number> {
    const [server, emitter, authManager, sessionConfig, users] = await Promise.all([
      this.app.container.make('server'),
      this.app.container.make('emitter'),
      this.app.container.make('auth.manager'),
      this.#getResolvedSessionConfig(),
      this.app.container.make(UserRepository),
    ])

    const dummyRes = new ServerResponse(req)
    const resolver = this.app.container.createResolver()
    const httpReq = server.createRequest(req, dummyRes)
    const httpRes = server.createResponse(req, dummyRes)
    const ctx = server.createHttpContext(httpReq, httpRes, resolver)

    ctx.containerResolver.bindValue(HttpContext, ctx)
    ctx.containerResolver.bindValue(Logger, ctx.logger)

    if (sessionConfig && sessionConfig.enabled) {
      const storeFactory = sessionConfig.stores[sessionConfig.store]
      if (storeFactory) {
        ctx.session = new Session(sessionConfig, storeFactory, emitter, ctx)
        await ctx.session.initiate(true)
      }
    }

    ctx.auth = authManager.createAuthenticator(ctx)
    return readBrowserUserId(ctx, users)
  }

  async #getResolvedSessionConfig(): Promise<ResolvedSessionConfig | null> {
    if (this.#sessionConfigPromise === null) {
      const sessionConfigProvider = this.app.config.get<unknown>('session', null)
      if (!sessionConfigProvider) {
        this.#sessionConfigPromise = Promise.resolve(null)
      } else {
        this.#sessionConfigPromise = configProvider.resolve<ResolvedSessionConfig>(
          this.app,
          sessionConfigProvider
        )
      }
    }
    return this.#sessionConfigPromise
  }

  #onDashboardConnection(ws: WebSocket, userId: number, parsedUrl: URL): void {
    const session: DashboardClientSession = {
      ws,
      userId,
      subscriptions: new Map(),
      send: (message) => sendJson(ws, message, this.#maxDashboardBufferedBytes),
    }

    ws.on('error', () => {
      // Handled via close cleanup.
    })

    ws.on('close', () => {
      this.#dashboard.unsubscribe(session)
    })

    ws.on('message', (rawData, isBinary) => {
      void this.#handleDashboardMessage(session, rawData, isBinary)
    })

    const initialScope = parsedUrl.searchParams.get('scope')
    if (initialScope === 'personal') {
      this.#dashboard.subscribe(session, { scope: 'personal' })
    } else if (initialScope === 'organization') {
      const rawOrgId = parsedUrl.searchParams.get('organizationId')
      const orgId = rawOrgId !== null && rawOrgId.trim().length > 0 ? Number(rawOrgId) : Number.NaN
      this.#subscribeOrganization(session, orgId)
    } else if (initialScope !== null && initialScope.trim().length > 0) {
      sendJson(ws, {
        type: 'error',
        code: 'E_INVALID_SCOPE',
        message: 'Realtime scope must be "personal" or "organization".',
      } satisfies TelemetryRealtimeWsServerMessage)
    }
  }

  async #handleDashboardMessage(
    session: DashboardClientSession,
    rawData: RawData,
    isBinary: boolean
  ): Promise<void> {
    if (isBinary) {
      sendJson(session.ws, {
        type: 'error',
        code: 'E_INVALID_JSON',
        message: 'Binary WebSocket frames are not supported.',
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    const parsed = parseJsonObject(frameText(rawData))
    if (!parsed) {
      sendJson(session.ws, {
        type: 'error',
        code: 'E_INVALID_JSON',
        message: 'WebSocket message must be a valid JSON object.',
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    const msgType = parsed.type
    if (msgType === 'ping') {
      const ts = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : undefined
      sendJson(session.ws, {
        type: 'pong',
        ...(ts !== undefined ? { ts } : {}),
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    if (msgType === 'subscribe') {
      let epoch: number | undefined
      if (parsed.mode === 'delta') {
        epoch =
          typeof parsed.epoch === 'number' && Number.isSafeInteger(parsed.epoch) && parsed.epoch > 0
            ? parsed.epoch
            : 0
      }
      if (parsed.scope === 'personal') {
        this.#dashboard.subscribe(
          session,
          { scope: 'personal' },
          epoch,
          parsed.bucketMode === 'minuteBuckets' ? 'minuteBuckets' : 'legacy'
        )
        return
      }
      if (parsed.scope === 'organization') {
        const orgId = typeof parsed.organizationId === 'number' ? parsed.organizationId : Number.NaN
        this.#subscribeOrganization(
          session,
          orgId,
          epoch,
          parsed.bucketMode === 'minuteBuckets' ? 'minuteBuckets' : 'legacy'
        )
        return
      }

      sendJson(session.ws, {
        type: 'error',
        code: 'E_INVALID_SCOPE',
        message: 'Realtime scope must be "personal" or "organization".',
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    if (msgType === 'unsubscribe') {
      if (parsed.scope === 'personal') {
        this.#dashboard.unsubscribe(session, 'personal')
        return
      }
      if (parsed.scope === 'organization') {
        if (
          typeof parsed.organizationId === 'number' &&
          Number.isInteger(parsed.organizationId) &&
          parsed.organizationId > 0
        ) {
          this.#dashboard.unsubscribe(session, 'organization', parsed.organizationId)
        } else {
          this.#dashboard.unsubscribe(session, 'organization')
        }
        return
      }

      sendJson(session.ws, {
        type: 'error',
        code: 'E_INVALID_SCOPE',
        message: 'Realtime scope must be "personal" or "organization".',
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    sendJson(session.ws, {
      type: 'error',
      code: 'E_UNSUPPORTED_MESSAGE_TYPE',
      message: 'Unsupported WebSocket message type.',
    } satisfies TelemetryRealtimeWsServerMessage)
  }

  #subscribeOrganization(
    session: DashboardClientSession,
    organizationId: number,
    epoch?: number,
    mode: 'legacy' | 'minuteBuckets' = 'legacy'
  ): void {
    if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
      sendJson(session.ws, {
        type: 'error',
        code: 'E_ORGANIZATION_NOT_FOUND',
        message: 'A valid positive integer organizationId is required.',
        scope: 'organization',
        ...(Number.isFinite(organizationId) ? { organizationId } : {}),
      } satisfies TelemetryRealtimeWsServerMessage)
      return
    }

    this.#dashboard.subscribe(session, { scope: 'organization', organizationId }, epoch, mode)
  }

  #scheduleDirtyPush(
    dirtyUserIds: ReadonlySet<number>,
    changes: readonly RealtimeBucketChange[] = []
  ): void {
    if (!this.#dashboard.active || dirtyUserIds.size === 0) {
      return
    }

    for (const userId of dirtyUserIds) {
      this.#pendingDirtyUserIds.add(userId)
    }
    for (const change of changes) {
      this.#pendingBucketChanges.set(realtimeBucketChangeKey(change), change)
    }

    this.#ensureFlushTimer()
  }

  #ensureFlushTimer(): void {
    if (this.#dirtyFlushTimer !== null || this.#pendingDirtyUserIds.size === 0) {
      return
    }

    const timer = setTimeout(() => {
      this.#dirtyFlushTimer = null
      void this.#flushDirtySnapshots()
    }, this.#pushDebounceMs)
    timer.unref?.()
    this.#dirtyFlushTimer = timer
  }

  async #flushDirtySnapshots(): Promise<void> {
    if (this.#flushInFlight) {
      this.#ensureFlushTimer()
      return
    }

    if (this.#pendingDirtyUserIds.size === 0 || !this.#dashboard.active) {
      this.#pendingDirtyUserIds.clear()
      this.#pendingBucketChanges.clear()
      return
    }

    this.#flushInFlight = true
    const users = new Set(this.#pendingDirtyUserIds)
    const changes = [...this.#pendingBucketChanges.values()]
    this.#pendingDirtyUserIds.clear()
    this.#pendingBucketChanges.clear()
    try {
      await this.#dashboard.dirty(users, changes)
    } catch {
      // Snapshot push failures should not crash the background debounce loop.
    } finally {
      this.#flushInFlight = false
      if (this.#pendingDirtyUserIds.size > 0) {
        this.#ensureFlushTimer()
      }
    }
  }
}

function rejectUpgrade(socket: Duplex, statusCode: 400 | 401 | 404, statusText: string): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${statusText}`
    )
  }
  socket.destroy()
}

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0] ?? null
  }
  return null
}

function realtimeBucketChangeKey(change: RealtimeBucketChange): string {
  return [
    change.ownerUserId,
    change.minuteBucketMs,
    change.deviceId ?? '',
    change.projectKey ?? '',
    change.labelOnly ?? '',
  ].join('\0')
}

function extractClientIp(req: IncomingMessage): string | null {
  const forwarded = firstHeaderValue(req.headers['x-forwarded-for'])
  if (forwarded) {
    const firstIp = forwarded.split(',')[0]?.trim()
    if (firstIp) {
      return firstIp
    }
  }
  return req.socket?.remoteAddress ?? null
}

function frameText(rawData: RawData): string {
  return typeof rawData === 'string'
    ? rawData
    : Buffer.isBuffer(rawData)
      ? rawData.toString('utf8')
      : Array.isArray(rawData)
        ? Buffer.concat(rawData).toString('utf8')
        : Buffer.from(rawData).toString('utf8')
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function sendJson(
  ws: WebSocket,
  payload: TelemetryIngestWsServerMessage | TelemetryRealtimeWsServerMessage,
  maxBufferedBytes?: number
): boolean {
  if (ws.readyState !== WebSocket.OPEN) {
    return false
  }
  try {
    const encoded = JSON.stringify(payload)
    if (
      maxBufferedBytes !== undefined &&
      ws.bufferedAmount + Buffer.byteLength(encoded, 'utf8') > maxBufferedBytes
    ) {
      closeSlowDashboardSocket(ws)
      return false
    }
    ws.send(encoded)
    return true
  } catch {
    // Ignore transient send errors on closing sockets.
    return false
  }
}

function closeSlowDashboardSocket(ws: WebSocket): void {
  try {
    ws.close(SLOW_DASHBOARD_CLOSE_CODE, 'Slow dashboard client. Reconnect to resync.')
    const timeout = setTimeout(() => ws.terminate(), 1_000)
    timeout.unref?.()
  } catch {
    ws.terminate()
  }
}

function classifyTurnsIngestError(
  seq: number,
  error: unknown
): Extract<TelemetryIngestWsServerMessage, { type: 'turns_error' }> {
  if (error instanceof TelemetryRateLimitException) {
    return {
      type: 'turns_error',
      seq,
      code: error.code ?? 'E_TELEMETRY_RATE_LIMITED',
      message: error.message,
      retryable: true,
      retryAfterMs: error.retryAfterMs,
    }
  }

  if (error instanceof vineErrors.E_VALIDATION_ERROR) {
    return {
      type: 'turns_error',
      seq,
      code: 'E_VALIDATION_ERROR',
      message: validationMessage(error),
      retryable: false,
    }
  }

  if (error instanceof InvalidDeviceKeyException) {
    return {
      type: 'turns_error',
      seq,
      code: error.code ?? 'E_INVALID_DEVICE_KEY',
      message: error.message,
      retryable: false,
      authFailure: true,
    }
  }

  if (error instanceof DomainException && error.status >= 400 && error.status < 500) {
    return {
      type: 'turns_error',
      seq,
      code: error.code ?? 'E_INVALID_TELEMETRY_PAYLOAD',
      message: error.message,
      retryable: false,
    }
  }

  return {
    type: 'turns_error',
    seq,
    code:
      error instanceof DomainException
        ? (error.code ?? 'E_TELEMETRY_INGEST_FAILED')
        : 'E_TELEMETRY_INGEST_FAILED',
    message: 'Temporary failure persisting telemetry turns.',
    retryable: true,
  }
}
