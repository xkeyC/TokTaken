import { errors as vineErrors } from '@vinejs/vine'
import DomainException from '#exceptions/domain_exception'

export class TelemetryDriverNotFoundException extends DomainException {
  constructor(driverName: string) {
    super(`Telemetry store driver "${driverName}" is not registered.`, {
      code: 'E_TELEMETRY_DRIVER_NOT_FOUND',
      status: 500,
    })
  }
}

export class TelemetryDriverNotImplementedException extends DomainException {
  constructor(driverName: string, operation: string) {
    super(
      `Telemetry store driver "${driverName}" has not implemented operation "${operation}" yet.`,
      {
        code: 'E_TELEMETRY_DRIVER_NOT_IMPLEMENTED',
        status: 501,
      }
    )
  }
}

export class TelemetryPayloadValidationException extends DomainException {
  constructor(message: string) {
    super(message, {
      code: 'E_INVALID_TELEMETRY_PAYLOAD',
      status: 422,
    })
  }
}

export class ClientUpgradeRequiredException extends DomainException {
  constructor() {
    super('This telemetry endpoint requires a v2-compatible client.', {
      code: 'E_CLIENT_UPGRADE_REQUIRED',
      status: 426,
    })
  }
}

export class TelemetryRateLimitException extends DomainException {
  readonly retryAfterMs: number

  constructor(retryAfterMs: number) {
    super('Telemetry ingest rate limit exceeded.', {
      code: 'E_TELEMETRY_RATE_LIMITED',
      status: 429,
    })
    this.retryAfterMs = retryAfterMs
  }
}

export class ProjectAliasConflictException extends DomainException {
  constructor() {
    super('Project alias was changed by another request. Reload the current version.', {
      code: 'E_PROJECT_ALIAS_CONFLICT',
      status: 409,
    })
  }
}

export class PersonalProjectNotFoundException extends DomainException {
  constructor() {
    super('Project was not found.', {
      code: 'E_PROJECT_NOT_FOUND',
      status: 404,
    })
  }
}

/** Never echo a record key, enum value, or the parser's raw JSON in an error. */
export function validationMessage(error: unknown) {
  if (error instanceof TelemetryPayloadValidationException) return error.message
  if (error instanceof vineErrors.E_VALIDATION_ERROR) {
    const issue = error.messages[0]
    const field = String(issue?.field ?? '').replace(/(^|\.)tags\..*$/, '$1tags')
    if (field && /^[a-zA-Z0-9_.]+$/.test(field)) return 'Invalid field at ' + field + '.'
  }
  return 'Invalid payload.'
}
