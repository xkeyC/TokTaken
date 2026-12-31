/** Protocol discriminator for client-generated telemetry identities. */
export const identityVersion = 2
export const E_CLIENT_UPGRADE_REQUIRED = 'E_CLIENT_UPGRADE_REQUIRED'
export const E_TELEMETRY_RATE_LIMITED = 'E_TELEMETRY_RATE_LIMITED'
/** Lets the server reject legacy clients before reading the body. Never replaces the payload field. */
export const TOKTAKEN_IDENTITY_VERSION_HEADER = 'x-toktaken-identity-version'

declare const wireIdBrand: unique symbol
/** Opaque, lowercase, 128-bit identity. Narrow untrusted strings with isWireId. */
export type WireId = string & { readonly [wireIdBrand]: true }

export function isWireId(value: unknown): value is WireId {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

/** UUID is only a byte container. Never set version or variant bits. */
export function wireIdToUuid(id: WireId): string {
  if (!isWireId(id)) throw new TypeError('Invalid wire ID')
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-')
}

export function uuidToWireId(uuid: string): WireId {
  if (typeof uuid !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(uuid)) {
    throw new TypeError('Invalid UUID container')
  }
  return uuid.replaceAll('-', '').toLowerCase() as WireId
}

export interface ProjectLabelRegistration {
  projectId: WireId
  /** A null label explicitly clears a previously registered hint. */
  maskedLabel: string | null
  labelRevision: number
}

export interface ProjectLabelsRequest {
  identityVersion: typeof identityVersion
  labels: ProjectLabelRegistration[]
}

export interface ProjectLabelsResponse {
  /** Current stored revisions, including for ignored stale or equal writes. */
  labels: Pick<ProjectLabelRegistration, 'projectId' | 'labelRevision'>[]
}

export function isLabelRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Owner-only directory entry. Alias concurrency is independent of label registration. */
export interface PersonalProjectEntry {
  projectId: WireId
  maskedLabel: string | null
  alias: string | null
  displayName: string
  aliasVersion: number
  updatedAt: string
}

export const MASKED_LABEL_MAX_BYTES = 128
export const PROJECT_ALIAS_MAX_BYTES = 512
export const PROJECT_ALIAS_MAX_GRAPHEMES = 64
export const PROJECT_TEXT_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u

// ES-only byte count, without requiring Node Buffer or DOM TextEncoder types.
function fitsUtf8(value: string, limit: number): boolean {
  if (value.length > limit) return false
  let bytes = 0
  for (const char of value) {
    const point = char.codePointAt(0)!
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
  }
  return bytes <= limit
}

/** Server validation intentionally imposes no mask pattern or display mode. */
export function isMaskedLabel(value: unknown): value is string | null {
  return value === null || (
    typeof value === 'string' &&
    fitsUtf8(value, MASKED_LABEL_MAX_BYTES) &&
    !PROJECT_TEXT_FORBIDDEN.test(value)
  )
}

/** Returns null to clear, undefined for invalid input, otherwise the trimmed alias. */
export function normalizeProjectAlias(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string' || PROJECT_TEXT_FORBIDDEN.test(value)) return undefined
  const alias = value.trim()
  if (!alias) return null
  if (!fitsUtf8(alias, PROJECT_ALIAS_MAX_BYTES)) return undefined
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(alias)
  let count = 0
  for (const _ of segments) {
    if (++count > PROJECT_ALIAS_MAX_GRAPHEMES) return undefined
  }
  return alias
}

/** Directory data can be absent while a page or realtime mapping is loading. */
export function resolveProjectDisplayName(
  projectId: WireId | null | undefined,
  entry?: Partial<Pick<PersonalProjectEntry, 'alias' | 'maskedLabel'>> | null
): string {
  if (!projectId) return '未归类项目'
  return entry?.alias || entry?.maskedLabel || `项目 ${projectId.slice(0, 8)}`
}

/**
 * V2 tag allowlist. Any key not listed here is dropped by clients and rejected by the server.
 * Plain tags carry short enum-like values. Identity tags carry a wire ID derived in the
 * mapped domain ('agent' or 'session'), never the raw identifier.
 */
export const TELEMETRY_PLAIN_TAG_KEYS = [
  'rawProvider',
  'delegatedHarness',
  'agent',
  'terminationReason',
  'speed',
  'source',
  'serviceTier',
  'originator',
  'modelRoute',
  'api',
] as const
export const TELEMETRY_IDENTITY_TAG_DOMAINS = {
  agentId: 'agent',
  parentSessionId: 'session',
  parentConversationId: 'session',
  parentThreadId: 'session',
} as const
/** Short enum-like tokens only. Separators of paths, URLs, repository slugs and addresses are excluded. */
export const TELEMETRY_PLAIN_TAG_VALUE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

export function isAllowedTelemetryTag(key: string, value: unknown): boolean {
  if (Object.hasOwn(TELEMETRY_IDENTITY_TAG_DOMAINS, key)) return isWireId(value)
  return (
    (TELEMETRY_PLAIN_TAG_KEYS as readonly string[]).includes(key) &&
    typeof value === 'string' &&
    TELEMETRY_PLAIN_TAG_VALUE.test(value)
  )
}

export interface PersonalProjectQueryParams {
  page?: number
  pageSize?: number
  search?: string
}

export interface PersonalProjectDirectoryResponse {
  entries: PersonalProjectEntry[]
  page: number
  pageSize: number
  total: number
}

export interface PatchPersonalProjectRequest {
  alias: string | null
  aliasVersion: number
}

export interface PatchPersonalProjectResponse {
  entry: PersonalProjectEntry
}
