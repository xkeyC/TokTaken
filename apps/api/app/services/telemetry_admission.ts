import {
  identityVersion,
  compareSemverVersions,
  TOKTAKEN_IDENTITY_VERSION_HEADER,
} from '@toktaken/shared'
import cli from '#config/cli'
import {
  ClientUpgradeRequiredException,
  TelemetryRateLimitException,
} from '#exceptions/telemetry_exception'

export const IDENTITY_HEADER = TOKTAKEN_IDENTITY_VERSION_HEADER
const limits = {
  history: { burst: 12, perSecond: 5 },
  realtime: { burst: 120, perSecond: 60 },
  labels: { burst: 20, perSecond: 10 },
}
type Channel = keyof typeof limits

/** All HTTP connections and WS frames share the same bounded per-device buckets. */
class TelemetryAdmission {
  #buckets = new Map<string, { tokens: number; at: number }>()
  #legacy = new Map<string, { count: number; until: number }>()

  preflight(device: string, header?: string | null, client?: string | null) {
    if (header === String(identityVersion)) return
    const legacy = this.#legacy.get(device)
    if (
      (header !== undefined && header !== null) ||
      compareSemverVersions(client, cli.minSupportedVersion) === -1 ||
      (legacy && legacy.count >= 3 && legacy.until > Date.now())
    ) {
      throw new ClientUpgradeRequiredException()
    }
  }

  /** Fast negative test for large legacy batches. Escaped JSON keys need normal parsing. */
  checkLargeFrame(device: string, raw: string) {
    if (raw.length > 64 * 1024 && !raw.includes('"identityVersion"') && !raw.includes('\\u')) {
      this.rejectLegacy(device)
    }
  }

  private rejectLegacy(device: string): never {
    const now = Date.now()
    const legacy = this.#legacy.get(device)
    if (legacy && legacy.until > now) legacy.count++
    else {
      if (this.#legacy.size >= 5000) this.#legacy.delete(this.#legacy.keys().next().value!)
      this.#legacy.set(device, { count: 1, until: now + 10000 })
    }
    throw new ClientUpgradeRequiredException()
  }

  verify(device: string, input: unknown, batch = false) {
    const rows = batch ? (input as { turns?: unknown } | null)?.turns : [input]
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.some((row) => row?.identityVersion !== identityVersion)
    ) {
      this.rejectLegacy(device)
    }
    this.#legacy.delete(device)
  }

  consume(device: string, channel: Channel, now = Date.now()) {
    const key = channel + ':' + device
    const { burst, perSecond } = limits[channel]
    const prior = this.#buckets.get(key)
    const tokens = prior
      ? Math.min(burst, prior.tokens + (Math.max(0, now - prior.at) * perSecond) / 1000)
      : burst
    if (tokens < 1)
      throw new TelemetryRateLimitException(Math.ceil(((1 - tokens) * 1000) / perSecond))
    this.#buckets.delete(key)
    if (this.#buckets.size >= 15000) this.#buckets.delete(this.#buckets.keys().next().value!)
    this.#buckets.set(key, { tokens: tokens - 1, at: now })
  }
}
export const admission = new TelemetryAdmission()
