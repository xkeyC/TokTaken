import { createHmac } from 'node:crypto'
import { identityVersion, isLabelRevision, type WireId } from '@toktaken/shared'

export const MASK_KEY_BYTES = 32
export const MAX_IDENTITY_BYTES = 4096
export type IdentityDomain = 'session' | 'turn' | 'request' | 'project' | 'agent'

/** Drop the record on failure. Only the reason is safe to log. */
export type WireIdResult =
  | { ok: true; wireId: WireId }
  | { ok: false; reason: 'invalid_key' | 'invalid_id' | 'id_too_long' }

function digest(key: Uint8Array, domain: IdentityDomain, values: string[]): WireIdResult {
  if (!(key instanceof Uint8Array) || key.byteLength !== MASK_KEY_BYTES) {
    return { ok: false, reason: 'invalid_key' }
  }
  for (const value of values) {
    if (typeof value !== 'string' || !value) return { ok: false, reason: 'invalid_id' }
    if (Buffer.byteLength(value) > MAX_IDENTITY_BYTES) return { ok: false, reason: 'id_too_long' }
    // Keep the request tuple unambiguous and avoid lossy UTF-8 replacement.
    if (value.includes('\0') || /\p{Cs}/u.test(value)) return { ok: false, reason: 'invalid_id' }
  }
  const mac = createHmac('sha256', key)
    .update(`toktaken\0v${identityVersion}\0${domain}\0`)
    .update(values.join('\0'))
    .digest()
  return { ok: true, wireId: mac.subarray(0, 16).toString('hex') as WireId }
}

/** Pass the full canonical ID. Both turnId and parentTurnId use 'turn'. */
export function deriveWireId(
  key: Uint8Array,
  domain: Exclude<IdentityDomain, 'request'>,
  value: string
): WireIdResult {
  return digest(key, domain, [value])
}

/** Both arguments are raw canonical IDs, before any shortening or hashing. */
export function deriveRequestWireId(
  key: Uint8Array,
  sessionId: string,
  requestId: string
): WireIdResult {
  return digest(key, 'request', [sessionId, requestId])
}

/** Pass the last persisted revision, including a newer server revision after a stale write. */
export function nextLabelRevision(previous = 0, now = Date.now()): number {
  if (!isLabelRevision(previous) || previous === Number.MAX_SAFE_INTEGER || !isLabelRevision(now)) {
    throw new RangeError('Invalid label revision')
  }
  return Math.max(now, previous + 1)
}
