import { errors as vineErrors } from '@vinejs/vine'
import app from '@adonisjs/core/services/app'
import { type HttpContext, ExceptionHandler } from '@adonisjs/core/http'
import DomainException from '#exceptions/domain_exception'
import { TelemetryRateLimitException, validationMessage } from '#exceptions/telemetry_exception'

function sensitive(ctx: HttpContext) {
  const name = ctx.route?.name ?? ''
  return (
    name.startsWith('ingest.') ||
    name === 'telemetry.labels' ||
    name.startsWith('projects.') ||
    name.startsWith('analytics.') ||
    name.startsWith('public.')
  )
}

export default class HttpExceptionHandler extends ExceptionHandler {
  protected debug = !app.inProduction

  async handle(error: unknown, ctx: HttpContext) {
    if (error instanceof DomainException) {
      const wait = error instanceof TelemetryRateLimitException ? error.retryAfterMs : undefined
      if (wait) ctx.response.header('Retry-After', String(Math.ceil(wait / 1000)))
      return ctx.response.status(error.status).send({
        error: {
          code: error.code ?? 'E_DOMAIN_ERROR',
          message: error.message,
          ...(sensitive(ctx) && { retryable: !!wait || error.status >= 500 }),
          ...(wait && { retryAfterMs: wait }),
        },
      })
    }
    if (sensitive(ctx)) {
      const status =
        error instanceof vineErrors.E_VALIDATION_ERROR
          ? 422
          : Number((error as { status?: number })?.status)
      if (status === 401 || status === 403) return super.handle(error, ctx)
      const clientError = status >= 400 && status < 500
      return ctx.response.status(clientError ? status : 500).send({
        error: {
          code:
            status === 413
              ? 'E_PAYLOAD_TOO_LARGE'
              : clientError
                ? 'E_VALIDATION_ERROR'
                : 'E_INTERNAL_ERROR',
          message: clientError ? validationMessage(error) : 'Request failed.',
          retryable: !clientError,
        },
      })
    }
    return super.handle(error, ctx)
  }

  async report(error: unknown, ctx: HttpContext) {
    if (sensitive(ctx)) {
      if (((error as { status?: number })?.status ?? 500) >= 500)
        ctx.logger.error({ route: ctx.route?.name }, 'Request failed')
      return
    }
    return super.report(error, ctx)
  }
}
