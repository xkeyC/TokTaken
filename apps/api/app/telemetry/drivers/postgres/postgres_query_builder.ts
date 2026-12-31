import type {
  TelemetryDimension,
  TelemetryFilter,
  TelemetryRequestType,
  TelemetryTimeRange,
  TimeBucketInterval,
} from '@toktaken/shared'
import { wireIdToUuid, type WireId } from '@toktaken/shared'

export function normalizeTurnDurationCap(value: number | undefined | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return null
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
}

// One bound cap parameter. NULL (pre-source rows) must follow the ELSE branch.
export function turnDurationSql(capped: boolean, prefix: '' | 't.' | 'raw_td.' = ''): string {
  const duration = `${prefix}duration_ms`
  return capped
    ? `CASE WHEN ${prefix}duration_source IN ('native', 'derived') THEN ${duration} ELSE LEAST(${duration}, ?) END`
    : duration
}

export const BUCKET_INTERVAL_SECONDS: Readonly<Record<TimeBucketInterval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '6h': 21600,
  '1d': 86400,
}

export const REQUEST_DIMENSION_SQL: Readonly<Record<TelemetryDimension, string>> = {
  ownerUserId: 'owner_user_id::text',
  model: 'model',
  requestType: 'request_type',
  harness: 'harness',
  harnessId: 'harness',
  deviceId: 'device_id::text',
  reasoningEffort: "COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none')",
  provider: "COALESCE(NULLIF(BTRIM(provider), ''), 'unknown')",
  projectId:
    "CASE WHEN project_id IS NULL THEN 'unassigned' ELSE REPLACE(project_id::text, '-', '') END",
  status: 'status',
  granularity: "'request'",
}

const VALID_REQUEST_TYPES: ReadonlySet<TelemetryRequestType> = new Set([
  'main',
  'subagent',
  'compact',
  'other',
])

const SAFE_SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/

export type SqlBindingValue = string | number | boolean | number[]

export interface ParameterizedClause {
  sql: string
  bindings: SqlBindingValue[]
}

export function assertSafeTableName(tableName: string): string {
  if (!SAFE_SQL_IDENTIFIER_PATTERN.test(tableName)) {
    throw new Error(`Unsafe PostgreSQL telemetry table identifier: "${tableName}"`)
  }
  return `"${tableName}"`
}

export function getDimensionExpression(dimension: TelemetryDimension): string {
  const expr = REQUEST_DIMENSION_SQL[dimension]
  if (!expr) {
    throw new Error(`Unsupported telemetry breakdown dimension: "${String(dimension)}"`)
  }
  return expr
}

/**
 * Builds a parameterized PostgreSQL WHERE clause targeting `telemetry_requests`.
 */
export function buildRequestWhereClause(
  timeRange: TelemetryTimeRange,
  filters?: TelemetryFilter,
  tableAlias?: string
): ParameterizedClause {
  const prefix = tableAlias ? `${tableAlias}.` : ''
  const clauses: string[] = [`${prefix}occurred_at >= ?`, `${prefix}occurred_at < ?`]
  const bindings: SqlBindingValue[] = [timeRange.from, timeRange.to]

  appendEntityFilters(clauses, bindings, filters, prefix)
  appendRequestOnlyFilters(clauses, bindings, filters, prefix)

  return {
    sql: clauses.join(' AND '),
    bindings,
  }
}

/**
 * Builds a parameterized PostgreSQL WHERE clause targeting `telemetry_turns` (aliased as `t`).
 * When request-level filters (`requestTypes`, `providers`, `models`, `reasoningEfforts`,
 * `statuses`) are present, restricts turns via an `EXISTS` subquery against `telemetry_requests`.
 */
export function buildTurnWhereClause(
  timeRange: TelemetryTimeRange,
  filters: TelemetryFilter | undefined,
  safeRequestsTable: string
): ParameterizedClause {
  const clauses: string[] = ['t.occurred_at >= ?', 't.occurred_at < ?']
  const bindings: SqlBindingValue[] = [timeRange.from, timeRange.to]

  appendEntityFilters(clauses, bindings, filters, 't.')

  const requestSubClauses: string[] = []
  const requestSubBindings: SqlBindingValue[] = []
  appendRequestOnlyFilters(requestSubClauses, requestSubBindings, filters, 'r.')

  if (requestSubClauses.length > 0) {
    clauses.push(
      `EXISTS (SELECT 1 FROM ${safeRequestsTable} r WHERE r.device_id = t.device_id AND r.session_id = t.session_id AND r.turn_id = t.turn_id AND ${requestSubClauses.join(' AND ')})`
    )
    bindings.push(...requestSubBindings)
  }

  return {
    sql: clauses.join(' AND '),
    bindings,
  }
}

export function toSafeNumber(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** A BIGINT sum can outgrow the numeric wire format even with valid individual samples. */
export function toSafeDurationMs(value: unknown): number {
  return Math.max(0, Math.min(toSafeNumber(value), Number.MAX_SAFE_INTEGER))
}

export function toNullableRoundedNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    return null
  }
  return Math.round(parsed * 100) / 100
}

export function parseCacheWriteByTtl(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object') {
    return {}
  }

  const result: Record<string, number> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const numeric = toSafeNumber(val)
    if (numeric > 0) {
      result[key] = numeric
    }
  }
  return result
}

export function toIsoString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return new Date(0).toISOString()
}

export function toNullableIsoString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null
  }
  return toIsoString(value)
}

export function isValidRequestType(value: string): value is TelemetryRequestType {
  return VALID_REQUEST_TYPES.has(value as TelemetryRequestType)
}

function appendEntityFilters(
  clauses: string[],
  bindings: SqlBindingValue[],
  filters: TelemetryFilter | undefined,
  prefix: string
): void {
  if (!filters) {
    return
  }

  if (filters.ownerUserIds !== undefined) {
    if (filters.ownerUserIds.length === 0) {
      clauses.push('1 = 0')
    } else {
      clauses.push(`${prefix}owner_user_id = ANY(?::integer[])`)
      bindings.push(filters.ownerUserIds)
    }
  }

  appendInClause(clauses, bindings, `${prefix}device_id`, filters.deviceIds)
  appendInClause(clauses, bindings, `${prefix}session_id`, filters.sessionIds?.map(uuidFilterValue))
  appendInClause(clauses, bindings, `${prefix}project_id`, filters.projectIds?.map(uuidFilterValue))

  const combinedHarnesses = mergeStringLists(filters.harnesses, filters.harnessIds)
  appendInClause(clauses, bindings, `${prefix}harness`, combinedHarnesses)
}

function uuidFilterValue(value: string): string {
  return wireIdToUuid(value as WireId)
}

function appendRequestOnlyFilters(
  clauses: string[],
  bindings: SqlBindingValue[],
  filters: TelemetryFilter | undefined,
  prefix: string
): void {
  if (!filters) {
    return
  }

  appendInClause(clauses, bindings, `${prefix}request_type`, filters.requestTypes)
  appendInClause(
    clauses,
    bindings,
    `COALESCE(NULLIF(BTRIM(${prefix}provider), ''), 'unknown')`,
    filters.providers
  )
  appendInClause(clauses, bindings, `${prefix}model`, filters.models)
  appendInClause(
    clauses,
    bindings,
    `COALESCE(NULLIF(BTRIM(${prefix}reasoning_effort), ''), 'none')`,
    filters.reasoningEfforts
  )
  appendInClause(clauses, bindings, `${prefix}status`, filters.statuses)
}

function appendInClause(
  clauses: string[],
  bindings: SqlBindingValue[],
  expression: string,
  values: readonly string[] | undefined
): void {
  if (!values || values.length === 0) {
    return
  }

  const placeholders = values.map(() => '?').join(', ')
  clauses.push(`${expression} IN (${placeholders})`)
  bindings.push(...values)
}

function mergeStringLists(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined
): string[] | undefined {
  const combined = [...(first ?? []), ...(second ?? [])]
  return combined.length > 0 ? combined : undefined
}

export function buildTimeSeriesPointKey(row: Record<string, unknown>, dimCount: number): string {
  const bucketIso = toIsoString(row.bucket_start)
  if (dimCount === 0) {
    return bucketIso
  }
  const parts: string[] = [bucketIso]
  for (let idx = 0; idx < dimCount; idx++) {
    parts.push(String(row[`dim_${idx}`] ?? ''))
  }
  return parts.join('\u0000')
}

export interface TurnBucket {
  row: Record<string, unknown>
  turnCount: number
  totalTurnDurationMs: number
  validTurnDurationCount: number
}

/** A long tool or human wait can put the turn end in a bucket with no requests. */
export function includeTurnBuckets(
  requests: Record<string, unknown>[],
  turns: Map<string, TurnBucket>,
  dimCount: number
): Record<string, unknown>[] {
  const keys = new Set(requests.map((row) => buildTimeSeriesPointKey(row, dimCount)))
  const missing: Record<string, unknown>[] = []
  for (const [key, turn] of turns) {
    if (
      !keys.has(key) &&
      (turn.turnCount > 0 || turn.totalTurnDurationMs > 0 || turn.validTurnDurationCount > 0)
    ) {
      missing.push(turn.row)
    }
  }
  if (!missing.length) return requests
  return [...requests, ...missing].sort((a, b) =>
    buildTimeSeriesPointKey(a, dimCount).localeCompare(buildTimeSeriesPointKey(b, dimCount))
  )
}

/** Bind request dimensions to the selected turn, even for requests in earlier hours. */
export function buildTurnDimensionsJoin(
  requestsTable: string,
  dimensions: string,
  filters?: TelemetryFilter
): ParameterizedClause {
  const clauses = [
    'r.device_id = t.device_id',
    'r.session_id = t.session_id',
    'r.turn_id = t.turn_id',
  ]
  const bindings: SqlBindingValue[] = []
  appendRequestOnlyFilters(clauses, bindings, filters, 'r.')
  return {
    sql: `CROSS JOIN LATERAL (SELECT DISTINCT ${dimensions}
          FROM ${requestsTable} r WHERE ${clauses.join(' AND ')}) td`,
    bindings,
  }
}
