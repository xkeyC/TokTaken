import { isProjectHint } from './project-mask.js'
import { isWirePulse, requireWireTurn } from './wire.js'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import {
  CLI_VERSION_ENDPOINT_PATH,
  E_CLIENT_UPGRADE_REQUIRED,
  E_TELEMETRY_RATE_LIMITED,
  TOKTAKEN_IDENTITY_VERSION_HEADER,
  identityVersion,
  isLabelRevision,
  isWireId,
  REALTIME_HTTP_INGEST_PATH,
  TOKTAKEN_CLIENT_VERSION_HEADER,
  normalizeClientVersion,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type CliVersionInfoResponse,
  type TelemetryRealtimeIngestInput,
  type ProjectLabelsRequest,
  type ProjectLabelsResponse,
  type TelemetryTurnBatchIngestResponse,
  type TelemetryTurnIngestInput,
  type TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import { REPORTER_VERSION } from './version.js'

const gzipJson = promisify(gzip)
export const TURN_BATCH_BODY_BYTES = 512 * 1024

export interface HealthCheckResult {
  ok: boolean
  status?: number
  service?: string
  telemetryDriver?: string
  error?: string
}

/**
 * Pluggable transport client contract accepted by `TelemetryReporter`
 * (implemented by both HTTP `TokTakenIngestClient` and multiplexed `UpstreamWsIngestClient`).
 */
export interface TokTakenTransportClient {
  ingestTurn(payload: TelemetryTurnIngestInput): Promise<TelemetryTurnIngestResponse>
  ingestTurnsBatch?(
    turns: readonly TelemetryTurnIngestInput[]
  ): Promise<TelemetryTurnBatchIngestResponse>
  ingestRealtime?(payload: TelemetryRealtimeIngestInput): Promise<void>
  registerProjectLabels?(payload: ProjectLabelsRequest): Promise<ProjectLabelsResponse>
}

export class IngestHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  readonly authFailure: boolean
  readonly retryAfterMs: number | undefined

  constructor(options: {
    message: string
    status: number
    code?: string
    retryable: boolean
    authFailure?: boolean
    retryAfterMs?: number
  }) {
    super(options.message)
    this.name = 'IngestHttpError'
    this.status = options.code === E_CLIENT_UPGRADE_REQUIRED ? 426 : options.status
    this.code =
      this.status === 426
        ? E_CLIENT_UPGRADE_REQUIRED
        : options.code &&
            [
              'E_INVALID_ACK',
              'E_INVALID_RESPONSE',
              'E_MISSING_DEVICE_KEY',
              'E_NETWORK_ERROR',
              'E_VALIDATION_ERROR',
              'E_INVALID_TELEMETRY_PAYLOAD',
              'E_VALIDATION_FAILURE',
              'E_TELEMETRY_INGEST_FAILED',
              'E_RATE_LIMIT_EXCEEDED',
              E_TELEMETRY_RATE_LIMITED,
              'E_WS_ACK_TIMEOUT',
              'E_WS_CLOSED',
              'E_WS_SEND_ERROR',
              'E_UNAUTHORIZED',
              'E_FORBIDDEN',
              'E_INVALID_DEVICE_KEY',
            ].includes(options.code)
          ? options.code
          : `HTTP_${options.status}`
    this.retryable = this.status !== 426 && options.retryable
    this.authFailure = Boolean(options.authFailure)
    this.retryAfterMs = options.retryAfterMs
  }
}

function invalidAck(): IngestHttpError {
  return new IngestHttpError({
    message: 'Ingest acknowledgement does not match the submitted turns.',
    status: 0,
    code: 'E_INVALID_ACK',
    retryable: true,
  })
}

export function validateTurnAck(
  turn: TelemetryTurnIngestInput,
  ack: TelemetryTurnIngestResponse
): TelemetryTurnIngestResponse {
  if (
    ack?.sessionId !== turn.sessionId ||
    ack.turnId !== turn.turnId ||
    typeof ack.duplicate !== 'boolean'
  ) {
    throw invalidAck()
  }
  return ack
}

export function validateBatchAck(
  turns: readonly TelemetryTurnIngestInput[],
  ack: TelemetryTurnBatchIngestResponse
): TelemetryTurnBatchIngestResponse {
  if (
    !Array.isArray(ack?.results) ||
    ack.results.length !== turns.length ||
    ack.totalTurns !== turns.length
  ) {
    throw invalidAck()
  }
  let duplicates = 0
  for (const [i, turn] of turns.entries()) {
    if (validateTurnAck(turn, ack.results[i]!).duplicate) duplicates++
  }
  if (ack.duplicateTurns !== duplicates || ack.acceptedTurns !== turns.length - duplicates) {
    throw invalidAck()
  }
  return ack
}

/** Delay-seconds or an HTTP date. Cap untrusted server hints at one hour. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  const value = header?.trim() ?? ''
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isNaN(ms) ? 1000 : Math.max(0, Math.min(ms, 3_600_000))
}

export interface TokTakenIngestClientOptions {
  apiUrl: string
  deviceKey: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Reporter/CLI version reported in `X-TokTaken-Client-Version` and `User-Agent` headers */
  clientVersion?: string
}

export class TokTakenIngestClient implements TokTakenTransportClient {
  private readonly apiUrl: string
  private readonly deviceKey: string | null
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly clientVersion: string

  constructor(options: TokTakenIngestClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, '')
    this.deviceKey = options.deviceKey
    this.timeoutMs = options.timeoutMs ?? 5_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.clientVersion = normalizeClientVersion(options.clientVersion) ?? REPORTER_VERSION
  }

  async ingestTurn(payload: TelemetryTurnIngestInput): Promise<TelemetryTurnIngestResponse> {
    requireWireTurn(payload)
    return validateTurnAck(payload, await this.postIngestJson('/api/v1/ingest/turns', payload))
  }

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

    return validateBatchAck(
      turns,
      await this.postIngestJson('/api/v1/ingest/turns/batch', { turns })
    )
  }

  /**
   * Posts lightweight real-time request observations over HTTP (`POST /api/v1/ingest/realtime`).
   * Accepts `204 No Content` as well as any `2xx` empty or JSON response.
   */
  async ingestRealtime(payload: TelemetryRealtimeIngestInput): Promise<void> {
    if (!isWirePulse(payload) || payload.requests.length === 0) {
      return
    }

    if (!this.deviceKey) {
      throw new IngestHttpError({
        message: 'TOKTAKEN_DEVICE_KEY is not configured.',
        status: 401,
        code: 'E_MISSING_DEVICE_KEY',
        retryable: true,
        authFailure: true,
      })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await this.fetchImpl(`${this.apiUrl}${REALTIME_HTTP_INGEST_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.deviceKey}`,
          'user-agent': `toktaken-harness-reporter/${this.clientVersion}`,
          [TOKTAKEN_CLIENT_VERSION_HEADER]: this.clientVersion,
          [TOKTAKEN_IDENTITY_VERSION_HEADER]: String(identityVersion),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      const text = await response.text()

      if (!response.ok) {
        const parsed = safeJsonParse(text)
        const apiErr = (parsed as ApiErrorResponse | null)?.error
        const status = response.status
        const authFailure = status === 401 || status === 403
        const retryable = status >= 500 || status === 408 || status === 429 || authFailure
        throw new IngestHttpError({
          message: `HTTP ${status} from TokTaken realtime ingest endpoint`,
          status,
          code: apiErr?.code ?? `HTTP_${status}`,
          retryable,
          authFailure,
          ...(status === 429
            ? { retryAfterMs: retryAfterMs(response.headers.get('retry-after')) }
            : {}),
        })
      }
    } catch (error) {
      if (error instanceof IngestHttpError) {
        throw error
      }
      throw new IngestHttpError({
        message: `Network error posting realtime telemetry`,
        status: 0,
        code: 'E_NETWORK_ERROR',
        retryable: true,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  async registerProjectLabels(payload: ProjectLabelsRequest): Promise<ProjectLabelsResponse> {
    if (payload.identityVersion !== identityVersion) throw new Error('Invalid labels version')
    const labels = payload.labels.map(({ projectId, maskedLabel, labelRevision }) => {
      if (!isWireId(projectId) || !isProjectHint(maskedLabel) || !isLabelRevision(labelRevision))
        throw new Error('Invalid project label registration')
      return { projectId, maskedLabel, labelRevision }
    })
    return this.postIngestJson('/api/v1/telemetry/project-labels', { identityVersion, labels })
  }

  async checkHealth(): Promise<HealthCheckResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${this.apiUrl}/api/v1/health`, {
        method: 'GET',
        headers: {
          'user-agent': `toktaken-harness-reporter/${this.clientVersion}`,
          [TOKTAKEN_CLIENT_VERSION_HEADER]: this.clientVersion,
        },
        signal: controller.signal,
      })
      const parsed = safeJsonParse(await response.text()) as {
        data?: { service?: string; telemetryDriver?: string }
      } | null
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: `Health endpoint returned HTTP ${response.status}`,
        }
      }
      return {
        ok: true,
        status: response.status,
        ...(parsed?.data?.service === 'toktaken-api' ? { service: parsed.data.service } : {}),
        ...(parsed?.data?.telemetryDriver === 'postgres' ||
        parsed?.data?.telemetryDriver === 'doris'
          ? { telemetryDriver: parsed.data.telemetryDriver }
          : {}),
      }
    } catch (error) {
      return {
        ok: false,
        error: 'Health check unavailable',
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Queries the server's public CLI version endpoint (`GET /api/v1/cli/version`)
   * to discover the latest available version and whether an update is available/required.
   */
  async fetchCliVersion(currentVersion?: string): Promise<CliVersionInfoResponse> {
    const reportedVersion = normalizeClientVersion(currentVersion) ?? this.clientVersion
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const query = `?current=${encodeURIComponent(reportedVersion)}`
      const response = await this.fetchImpl(`${this.apiUrl}${CLI_VERSION_ENDPOINT_PATH}${query}`, {
        method: 'GET',
        headers: {
          'user-agent': `toktaken-harness-reporter/${reportedVersion}`,
          [TOKTAKEN_CLIENT_VERSION_HEADER]: reportedVersion,
        },
        signal: controller.signal,
      })

      const text = await response.text()
      const parsed = safeJsonParse(text)

      if (!response.ok) {
        const apiErr = (parsed as ApiErrorResponse | null)?.error
        const status = response.status
        throw new IngestHttpError({
          message: `HTTP ${status} from TokTaken CLI version endpoint`,
          status,
          code: apiErr?.code ?? `HTTP_${status}`,
          retryable: status >= 500 || status === 408 || status === 429,
        })
      }

      const success = parsed as ApiSuccessResponse<CliVersionInfoResponse> | null
      if (!success?.data) {
        throw new IngestHttpError({
          message: 'Unexpected empty response body from TokTaken CLI version endpoint.',
          status: response.status,
          code: 'E_INVALID_RESPONSE',
          retryable: true,
        })
      }

      return success.data
    } catch (error) {
      if (error instanceof IngestHttpError) {
        throw error
      }
      throw new IngestHttpError({
        message: `Network error fetching CLI version info`,
        status: 0,
        code: 'E_NETWORK_ERROR',
        retryable: true,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  private async postIngestJson<TData>(endpointPath: string, payload: unknown): Promise<TData> {
    if (!this.deviceKey) {
      throw new IngestHttpError({
        message: 'TOKTAKEN_DEVICE_KEY is not configured.',
        status: 401,
        code: 'E_MISSING_DEVICE_KEY',
        retryable: true,
        authFailure: true,
      })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const json = JSON.stringify(payload)
      const compress = Buffer.byteLength(json) > TURN_BATCH_BODY_BYTES
      const response = await this.fetchImpl(`${this.apiUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          ...(compress ? { 'content-encoding': 'gzip' } : {}),
          'content-type': 'application/json',
          authorization: `Bearer ${this.deviceKey}`,
          'user-agent': `toktaken-harness-reporter/${this.clientVersion}`,
          [TOKTAKEN_CLIENT_VERSION_HEADER]: this.clientVersion,
          [TOKTAKEN_IDENTITY_VERSION_HEADER]: String(identityVersion),
        },
        body: compress ? await gzipJson(json) : json,
        signal: controller.signal,
      })

      const text = await response.text()
      const parsed = safeJsonParse(text)

      if (!response.ok) {
        const apiErr = (parsed as ApiErrorResponse | null)?.error
        const status = response.status
        const authFailure = status === 401 || status === 403
        // 408/429/5xx are transient; 401/403 stay deferred until user fixes device key;
        // 400/404/422 indicate an invalid payload or unsupported route that cannot succeed on retry.
        const retryable = status >= 500 || status === 408 || status === 429 || authFailure
        throw new IngestHttpError({
          message: `HTTP ${status} from TokTaken ingest endpoint`,
          status,
          code: apiErr?.code ?? `HTTP_${status}`,
          retryable,
          authFailure,
          ...(status === 429
            ? { retryAfterMs: retryAfterMs(response.headers.get('retry-after')) }
            : {}),
        })
      }

      const success = parsed as ApiSuccessResponse<TData> | null
      if (!success?.data) {
        throw new IngestHttpError({
          message: 'Unexpected empty response body from TokTaken ingest endpoint.',
          status: response.status,
          code: 'E_INVALID_ACK',
          retryable: true,
        })
      }

      return success.data
    } catch (error) {
      if (error instanceof IngestHttpError) {
        throw error
      }
      throw new IngestHttpError({
        message: `Network error posting telemetry`,
        status: 0,
        code: 'E_NETWORK_ERROR',
        retryable: true,
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}
