import BodyParser from '@adonisjs/core/bodyparser_middleware'
import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import { extractClientVersionFromHeaders, TOKTAKEN_CLIENT_VERSION_HEADER } from '@toktaken/shared'
import config from '#config/bodyparser'
import { InvalidDeviceKeyException } from '#exceptions/device_exception'
import { TelemetryPayloadValidationException } from '#exceptions/telemetry_exception'
import { admission, IDENTITY_HEADER } from '#services/telemetry_admission'

const defaultParser = new BodyParser(config)
// Retain Adonis's compressed and decoded size limits but check legacy bodies before JSON.parse.
function ingestBodyParser(limit: string) {
  return new BodyParser({
    ...config,
    json: { ...config.json, types: [] },
    form: { ...config.form, types: [] },
    multipart: { ...config.multipart, types: [] },
    raw: { ...config.raw, types: config.json.types, limit },
  })
}
const ingestParser = ingestBodyParser('1mb')
const turnParser = ingestBodyParser('8mb')

export default class BodyParserMiddleware {
  handle(ctx: HttpContext, next: NextFn) {
    const name = ctx.route?.name
    if (
      name?.startsWith('projects.') ||
      name?.startsWith('analytics.') ||
      name === 'telemetry.labels'
    ) {
      ctx.response.header('Cache-Control', 'private, no-store')
    }
    return name?.startsWith('ingest.') || name === 'telemetry.labels'
      ? next()
      : defaultParser.handle(ctx, next)
  }
}

export function parseTurnBody(ctx: HttpContext, next: NextFn) {
  const device = ctx.authenticatedDevice?.deviceId
  if (!device) throw new InvalidDeviceKeyException()
  const { request } = ctx
  const name = ctx.route?.name
  const channel =
    name === 'ingest.realtime.store'
      ? 'realtime'
      : name === 'telemetry.labels'
        ? 'labels'
        : 'history'
  admission.preflight(
    device,
    request.header(IDENTITY_HEADER),
    extractClientVersionFromHeaders(
      request.header(TOKTAKEN_CLIENT_VERSION_HEADER),
      request.header('user-agent')
    )
  )
  const parser = channel === 'history' ? turnParser : ingestParser
  return parser.handle(ctx, async () => {
    const raw = request.raw() ?? ''
    admission.checkLargeFrame(device, raw)
    let body: Record<string, unknown>
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      throw new TelemetryPayloadValidationException('Invalid JSON body.')
    }
    admission.verify(device, body, name === 'ingest.turns.storeBatch')
    admission.consume(device, channel)
    request.updateBody(body)
    request.bodyType = 'json'
    if (Object.keys(request.qs()).length)
      throw new TelemetryPayloadValidationException('Unexpected query parameters.')
    return next()
  })
}
