import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { withFileLock } from './file-lock.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveReporterPaths } from './paths.js'
import type {
  ReporterPaths,
  ResolvedReporterConfig,
  ResolvedUpstreamConfig,
  StoredReporterConfig,
  StoredUpstreamConfig,
} from './types.js'

export const DEFAULT_API_URL = 'http://localhost:3333'
export const DEFAULT_TIMEOUT_MS = 5_000
export const DEFAULT_UPSTREAM_NAME = 'default'

const UPSTREAM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/

export interface LoadConfigOptions {
  paths?: ReporterPaths
  env?: NodeJS.ProcessEnv
  readOnly?: boolean
}

export interface UpsertUpstreamInput {
  name: string
  apiUrl: string
  deviceKey?: string | null
  enabled?: boolean
  timeoutMs?: number
  projectNameMode?: string
}

export interface UpdateUpstreamPatch {
  apiUrl?: string
  deviceKey?: string | null
  enabled?: boolean
  timeoutMs?: number | null
  projectNameMode?: string
}

export async function readStoredConfig(
  paths: ReporterPaths = resolveReporterPaths()
): Promise<StoredReporterConfig> {
  try {
    const raw = await readFile(paths.configFile, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid configuration')
    }
    return parsed as StoredReporterConfig
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    // A failed read must not let automatic privacy profile creation overwrite credentials.
    throw new Error('Cannot read TokTaken configuration. Check config.json and its permissions.')
  }
}

export async function writeStoredConfig(
  config: StoredReporterConfig,
  paths: ReporterPaths = resolveReporterPaths()
): Promise<void> {
  await mkdir(paths.configDir, { recursive: true, mode: 0o700 })
  const tempPath = `${paths.configFile}.${process.pid}.${Date.now()}.tmp`
  const content = `${JSON.stringify(config, null, 2)}\n`
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 })
  await chmod(tempPath, 0o600).catch(() => undefined)
  await rename(tempPath, paths.configFile)
}

export async function updateStoredConfig(
  patch: Partial<StoredReporterConfig>,
  paths: ReporterPaths = resolveReporterPaths()
): Promise<StoredReporterConfig> {
  return withFileLock(paths.configFile + '.lock', async () => {
    const existing = await readStoredConfig(paths)
    const next: StoredReporterConfig = { ...existing }

    if (patch.upstreams !== undefined) {
      const cleaned = sanitizeStoredUpstreams(patch.upstreams)
      if (cleaned.length > 0) {
        next.upstreams = cleaned
        syncLegacyFieldsFromUpstreams(next)
      } else {
        delete next.upstreams
      }
    }

    let primaryChanged = false
    if (patch.apiUrl !== undefined) {
      const normalized = normalizeApiUrl(patch.apiUrl)
      if (normalized) {
        next.apiUrl = normalized
      } else {
        delete next.apiUrl
      }
      primaryChanged = true
    }
    if (patch.deviceKey !== undefined) {
      const trimmed = patch.deviceKey.trim()
      if (trimmed) {
        next.deviceKey = trimmed
      } else {
        delete next.deviceKey
      }
      primaryChanged = true
    }

    // Keep the primary upstream entry in sync when legacy `config set` or setup updates apiUrl/deviceKey.
    if (primaryChanged && next.upstreams && next.upstreams.length > 0) {
      const primaryIdx = findPrimaryStoredIndex(next.upstreams)
      const primary = next.upstreams[primaryIdx]
      if (primary) {
        const updatedPrimary: StoredUpstreamConfig = {
          ...primary,
          ...(next.apiUrl ? { apiUrl: next.apiUrl } : {}),
        }
        if (patch.deviceKey !== undefined) {
          if (next.deviceKey) {
            updatedPrimary.deviceKey = next.deviceKey
          } else {
            delete updatedPrimary.deviceKey
          }
        }
        next.upstreams = next.upstreams.map((item, idx) =>
          idx === primaryIdx ? updatedPrimary : item
        )
      }
    }

    if (patch.disabled !== undefined) {
      next.disabled = patch.disabled
    }
    if (patch.debug !== undefined) {
      next.debug = patch.debug
    }
    if (patch.timeoutMs !== undefined && Number.isFinite(patch.timeoutMs) && patch.timeoutMs > 0) {
      next.timeoutMs = Math.round(patch.timeoutMs)
    }
    if (patch.harnessOptions !== undefined) {
      next.harnessOptions = {
        ...(existing.harnessOptions ?? {}),
        ...patch.harnessOptions,
      }
    }

    if (primaryChanged && !next.upstreams?.length) {
      const [primary] = materializeStoredUpstreams(next)
      if (primary) {
        const profile = next.localProfiles?.['primary-default']
        next.upstreams = [
          {
            ...primary,
            localId: profile?.localId ?? randomUUID().replaceAll('-', ''),
            privacy: { projectNameMode: readMode(profile?.privacy) },
          },
        ]
        if (profile) delete next.localProfiles!['primary-default']
      }
    }
    await writeStoredConfig(next, paths)
    return next
  })
}

/**
 * Adds or updates a named upstream target in config.json.
 * Automatically preserves any legacy top-level apiUrl/deviceKey as "default"
 * when transitioning from single-upstream to multi-upstream configuration.
 */
export async function upsertUpstreamConfig(
  input: UpsertUpstreamInput,
  paths: ReporterPaths = resolveReporterPaths()
): Promise<{ upstream: StoredUpstreamConfig; created: boolean; config: StoredReporterConfig }> {
  const name = normalizeUpstreamName(input.name)
  if (!name) {
    throw new Error(
      `Invalid upstream name "${input.name}". Use 1-48 lowercase letters, digits, ".", "_", or "-".`
    )
  }
  const apiUrl = normalizeApiUrl(input.apiUrl)
  if (!apiUrl) {
    throw new Error(`Invalid upstream API URL "${input.apiUrl}". Use an http:// or https:// URL.`)
  }

  return withFileLock(paths.configFile + '.lock', async () => {
    const existing = await readStoredConfig(paths)
    const list = materializeStoredUpstreams(existing)
    const existingIdx = list.findIndex((item) => item.name === name)
    const prev = existingIdx >= 0 ? list[existingIdx] : undefined

    const entry: StoredUpstreamConfig = {
      name,
      localId: prev?.localId ?? randomUUID().replaceAll('-', ''),
      apiUrl,
      enabled: input.enabled ?? prev?.enabled ?? true,
      privacy: {
        projectNameMode: input.projectNameMode ?? prev?.privacy?.projectNameMode ?? 'partial',
      },
    }

    if (input.deviceKey !== undefined) {
      const trimmed = input.deviceKey?.trim() ?? ''
      if (trimmed) {
        entry.deviceKey = trimmed
      }
    } else if (prev?.deviceKey) {
      entry.deviceKey = prev.deviceKey
    }

    if (
      input.timeoutMs !== undefined &&
      Number.isFinite(input.timeoutMs) &&
      input.timeoutMs >= 250
    ) {
      entry.timeoutMs = Math.round(input.timeoutMs)
    } else if (prev?.timeoutMs !== undefined) {
      entry.timeoutMs = prev.timeoutMs
    }

    const nextList =
      existingIdx >= 0
        ? list.map((item, idx) => (idx === existingIdx ? entry : item))
        : [...list, entry]

    const nextConfig: StoredReporterConfig = {
      ...existing,
      upstreams: nextList,
    }
    syncLegacyFieldsFromUpstreams(nextConfig)
    await writeStoredConfig(nextConfig, paths)

    return {
      upstream: entry,
      created: existingIdx < 0,
      config: nextConfig,
    }
  })
}

export async function updateUpstreamConfig(
  rawName: string,
  patch: UpdateUpstreamPatch,
  paths: ReporterPaths = resolveReporterPaths()
): Promise<{ upstream: StoredUpstreamConfig; config: StoredReporterConfig }> {
  const name = normalizeUpstreamName(rawName)
  if (!name) {
    throw new Error(`Invalid upstream name "${rawName}".`)
  }

  return withFileLock(paths.configFile + '.lock', async () => {
    const existing = await readStoredConfig(paths)
    const list = materializeStoredUpstreams(existing)
    const idx = list.findIndex((item) => item.name === name)
    if (idx < 0 || !list[idx]) {
      throw new Error(`Upstream "${name}" not found.`)
    }

    const current = list[idx]
    const updated: StoredUpstreamConfig = { ...current }

    if (patch.apiUrl !== undefined) {
      const normalized = normalizeApiUrl(patch.apiUrl)
      if (!normalized) {
        throw new Error(`Invalid upstream API URL "${patch.apiUrl}".`)
      }
      updated.apiUrl = normalized
    }
    if (patch.deviceKey !== undefined) {
      const trimmed = patch.deviceKey?.trim() ?? ''
      if (trimmed) {
        updated.deviceKey = trimmed
      } else {
        delete updated.deviceKey
      }
    }
    if (patch.enabled !== undefined) {
      updated.enabled = patch.enabled
    }
    if (patch.timeoutMs !== undefined) {
      if (patch.timeoutMs === null) {
        delete updated.timeoutMs
      } else if (Number.isFinite(patch.timeoutMs) && patch.timeoutMs >= 250) {
        updated.timeoutMs = Math.round(patch.timeoutMs)
      } else {
        throw new Error('Upstream timeoutMs must be a number >= 250.')
      }
    }
    if (patch.projectNameMode !== undefined) {
      updated.privacy = { ...updated.privacy, projectNameMode: patch.projectNameMode }
    }

    const nextList = list.map((item, i) => (i === idx ? updated : item))
    const nextConfig: StoredReporterConfig = {
      ...existing,
      upstreams: nextList,
    }
    syncLegacyFieldsFromUpstreams(nextConfig)
    await writeStoredConfig(nextConfig, paths)

    return { upstream: updated, config: nextConfig }
  })
}

export async function removeUpstreamConfig(
  rawName: string,
  paths: ReporterPaths = resolveReporterPaths()
): Promise<{ removed: boolean; config: StoredReporterConfig }> {
  const name = normalizeUpstreamName(rawName)
  if (!name) {
    throw new Error(`Invalid upstream name "${rawName}".`)
  }

  return withFileLock(paths.configFile + '.lock', async () => {
    const existing = await readStoredConfig(paths)
    const list = materializeStoredUpstreams(existing)
    const nextList = list.filter((item) => item.name !== name)
    if (nextList.length === list.length) {
      return { removed: false, config: existing }
    }

    const nextConfig: StoredReporterConfig = { ...existing }
    if (nextList.length > 0) {
      nextConfig.upstreams = nextList
      syncLegacyFieldsFromUpstreams(nextConfig)
    } else {
      delete nextConfig.upstreams
      delete nextConfig.apiUrl
      delete nextConfig.deviceKey
    }

    await writeStoredConfig(nextConfig, paths)
    return { removed: true, config: nextConfig }
  })
}

export async function loadReporterConfig(
  options: LoadConfigOptions = {}
): Promise<ResolvedReporterConfig> {
  const env = options.env ?? process.env
  const paths = options.paths ?? resolveReporterPaths({ env })
  const stored = await readStoredConfig(paths)

  const disabled = parseEnvBoolean(env.TOKTAKEN_DISABLED) ?? Boolean(stored.disabled)
  const debug = parseEnvBoolean(env.TOKTAKEN_DEBUG) ?? Boolean(stored.debug)
  const timeoutMs =
    parseTimeoutMs(env.TOKTAKEN_TIMEOUT_MS) ?? stored.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const envApiUrl = normalizeApiUrl(env.TOKTAKEN_API_URL)
  const envDeviceKey = normalizeSecret(env.TOKTAKEN_DEVICE_KEY)
  const envUpstreams = parseEnvUpstreams(env.TOKTAKEN_UPSTREAMS, timeoutMs)

  let upstreams: ResolvedUpstreamConfig[]
  let upstreamsSource: 'env' | 'file' | 'default'
  let primaryApiUrlSource: 'env' | 'file' | 'default'
  let primaryDeviceKeySource: 'env' | 'file' | 'none'

  if (envUpstreams && envUpstreams.length > 0) {
    upstreams = envUpstreams.map((item, idx) => ({
      ...item,
      ...(idx === 0 ? { primary: true } : {}),
    }))
    upstreamsSource = 'env'
    primaryApiUrlSource = 'env'
    primaryDeviceKeySource = upstreams[0]?.deviceKey ? 'env' : 'none'
  } else {
    const fileUpstreams = buildFileUpstreams(stored, timeoutMs)
    if (fileUpstreams.length > 0) {
      upstreams = fileUpstreams
      upstreamsSource = 'file'
    } else {
      upstreams = [
        {
          name: DEFAULT_UPSTREAM_NAME,
          projectNameMode: 'partial',
          apiUrl: DEFAULT_API_URL,
          deviceKey: null,
          enabled: true,
          timeoutMs,
          source: 'default',
          primary: true,
        },
      ]
      upstreamsSource = 'default'
    }

    const primaryIdx = findPrimaryResolvedIndex(upstreams)
    const primary = upstreams[primaryIdx]!

    primaryApiUrlSource = envApiUrl ? 'env' : primary.source === 'file' ? 'file' : 'default'
    primaryDeviceKeySource = envDeviceKey ? 'env' : primary.deviceKey ? 'file' : 'none'

    if (envApiUrl || envDeviceKey) {
      upstreams[primaryIdx] = {
        ...primary,
        apiUrl: envApiUrl ?? primary.apiUrl,
        deviceKey: envDeviceKey ?? primary.deviceKey,
        source: 'env',
        primary: true,
      }
      if (upstreamsSource === 'default') {
        upstreamsSource = 'env'
      }
    } else {
      upstreams[primaryIdx] = { ...primary, primary: true }
    }
  }

  // Only persist the binding and privacy policy for environment-only profiles.
  // Never copy environment credentials into config.json.
  for (const u of upstreams) {
    if (u.localId || (!envUpstreams && upstreamsSource === 'file')) continue
    const slot = (envUpstreams ? 'env-' : 'primary-') + u.name
    const binding = stored.localProfiles?.[slot]
    if (binding && validLocalId(binding.localId)) {
      u.localId = binding.localId
      if (validMode(u.projectNameMode)) u.projectNameMode = readMode(binding.privacy)
    }
  }
  const ids = new Set(upstreams.map((u) => u.localId))
  if (!options.readOnly && (ids.has(undefined) || ids.size !== upstreams.length)) {
    await bindLocalProfiles(paths, upstreams, Boolean(envUpstreams))
  }
  for (const upstream of upstreams) configPaths.set(upstream, paths)
  const primaryUpstream =
    upstreams.find((item) => item.primary) ??
    upstreams.find((item) => item.enabled) ??
    upstreams[0]!

  return {
    apiUrl: primaryUpstream.apiUrl,
    deviceKey: primaryUpstream.deviceKey,
    upstreams,
    disabled,
    debug,
    timeoutMs,
    harnessOptions: stored.harnessOptions ?? {},
    sources: {
      apiUrl: primaryApiUrlSource,
      deviceKey: primaryDeviceKeySource,
      upstreams: upstreamsSource,
    },
  }
}

export function normalizeUpstreamName(raw: string | undefined): string | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized || !UPSTREAM_NAME_RE.test(normalized)) {
    return null
  }
  return normalized
}

export function maskDeviceKey(key: string | null | undefined): string {
  if (!key) return '(not set)'
  if (key.length <= 14) return '***'
  return `${key.slice(0, 10)}…${key.slice(-4)}`
}

export function normalizeApiUrl(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    return trimmed
  } catch {
    return null
  }
}

function materializeStoredUpstreams(stored: StoredReporterConfig): StoredUpstreamConfig[] {
  const cleaned = sanitizeStoredUpstreams(stored.upstreams ?? [])
  const legacyUrl = normalizeApiUrl(stored.apiUrl)
  const legacyKey = normalizeSecret(stored.deviceKey)

  if (cleaned.length === 0) {
    if (legacyUrl || legacyKey) {
      return [
        {
          name: DEFAULT_UPSTREAM_NAME,
          apiUrl: legacyUrl ?? DEFAULT_API_URL,
          ...(legacyKey ? { deviceKey: legacyKey } : {}),
          enabled: true,
        },
      ]
    }
    return []
  }

  // If a user manually added `upstreams` alongside legacy top-level `apiUrl`, preserve legacy as "default"
  // when neither the name "default" nor that exact apiUrl is already in `upstreams`.
  if (
    legacyUrl &&
    !cleaned.some((item) => item.name === DEFAULT_UPSTREAM_NAME || item.apiUrl === legacyUrl)
  ) {
    return [
      {
        name: DEFAULT_UPSTREAM_NAME,
        apiUrl: legacyUrl,
        ...(legacyKey ? { deviceKey: legacyKey } : {}),
        enabled: true,
      },
      ...cleaned,
    ]
  }

  return cleaned
}

function buildFileUpstreams(
  stored: StoredReporterConfig,
  defaultTimeoutMs: number
): ResolvedUpstreamConfig[] {
  const list = materializeStoredUpstreams(stored)
  if (list.length === 0) return []

  const primaryIdx = findPrimaryStoredIndex(list)
  return list.map((item, idx) => ({
    name: item.name,
    ...(item.localId ? { localId: item.localId } : {}),
    projectNameMode: item.privacy?.projectNameMode ?? 'partial',
    apiUrl: item.apiUrl,
    deviceKey: normalizeSecret(item.deviceKey),
    enabled: item.enabled !== false,
    timeoutMs:
      typeof item.timeoutMs === 'number' && Number.isFinite(item.timeoutMs) && item.timeoutMs >= 250
        ? Math.round(item.timeoutMs)
        : defaultTimeoutMs,
    source: 'file',
    ...(idx === primaryIdx ? { primary: true } : {}),
  }))
}

function sanitizeStoredUpstreams(items: readonly StoredUpstreamConfig[]): StoredUpstreamConfig[] {
  const seen = new Set<string>()
  const out: StoredUpstreamConfig[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const name = normalizeUpstreamName(item.name)
    const apiUrl = normalizeApiUrl(item.apiUrl)
    if (!name || !apiUrl || seen.has(name)) continue
    seen.add(name)
    const deviceKey = normalizeSecret(item.deviceKey)
    out.push({
      name,
      ...(validLocalId(item.localId) ? { localId: item.localId } : {}),
      apiUrl,
      privacy: { projectNameMode: readMode(item.privacy) },
      ...(deviceKey ? { deviceKey } : {}),
      enabled: item.enabled !== false,
      ...(typeof item.timeoutMs === 'number' &&
      Number.isFinite(item.timeoutMs) &&
      item.timeoutMs >= 250
        ? { timeoutMs: Math.round(item.timeoutMs) }
        : {}),
    })
  }
  return out
}

function parseEnvUpstreams(
  raw: string | undefined,
  defaultTimeoutMs: number
): ResolvedUpstreamConfig[] | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const seen = new Set<string>()
    const out: ResolvedUpstreamConfig[] = []
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i] as Record<string, unknown> | null
      if (!item || typeof item !== 'object') continue
      const apiUrl = normalizeApiUrl(typeof item.apiUrl === 'string' ? item.apiUrl : undefined)
      if (!apiUrl) continue
      const rawName = typeof item.name === 'string' ? item.name : `upstream-${i + 1}`
      const name = normalizeUpstreamName(rawName)
      if (!name || seen.has(name)) continue
      seen.add(name)
      const deviceKey = normalizeSecret(
        typeof item.deviceKey === 'string' ? item.deviceKey : undefined
      )
      const timeoutMs =
        typeof item.timeoutMs === 'number' &&
        Number.isFinite(item.timeoutMs) &&
        item.timeoutMs >= 250
          ? Math.round(item.timeoutMs)
          : defaultTimeoutMs
      out.push({
        name,
        projectNameMode: readMode(item.privacy),
        apiUrl,
        deviceKey,
        enabled: item.enabled !== false,
        timeoutMs,
        source: 'env',
      })
    }
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

function findPrimaryStoredIndex(list: readonly StoredUpstreamConfig[]): number {
  const defaultIdx = list.findIndex((item) => item.name === DEFAULT_UPSTREAM_NAME)
  if (defaultIdx >= 0) return defaultIdx
  const enabledIdx = list.findIndex((item) => item.enabled !== false)
  return enabledIdx >= 0 ? enabledIdx : 0
}

function findPrimaryResolvedIndex(list: readonly ResolvedUpstreamConfig[]): number {
  const defaultIdx = list.findIndex((item) => item.name === DEFAULT_UPSTREAM_NAME)
  if (defaultIdx >= 0) return defaultIdx
  const enabledIdx = list.findIndex((item) => item.enabled)
  return enabledIdx >= 0 ? enabledIdx : 0
}

function syncLegacyFieldsFromUpstreams(config: StoredReporterConfig): void {
  const list = config.upstreams ?? []
  if (list.length === 0) {
    delete config.apiUrl
    delete config.deviceKey
    return
  }
  const primary = list[findPrimaryStoredIndex(list)]!
  config.apiUrl = primary.apiUrl
  if (primary.deviceKey) {
    config.deviceKey = primary.deviceKey
  } else {
    delete config.deviceKey
  }
}

function normalizeSecret(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  return undefined
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const parsed = Number(raw)
  if (Number.isFinite(parsed) && parsed >= 250 && parsed <= 60_000) {
    return Math.round(parsed)
  }
  return undefined
}

export function resolveConfigFileDir(paths: ReporterPaths): string {
  return path.dirname(paths.configFile)
}

// Keep filesystem paths out of serialized configuration and diagnostics.
const configPaths = new WeakMap<ResolvedUpstreamConfig, ReporterPaths>()
export function pathsForUpstream(upstream: ResolvedUpstreamConfig) {
  return configPaths.get(upstream)
}

export function validLocalId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
}

export function readMode(privacy: unknown): string {
  if (privacy === undefined) return 'partial'
  if (!privacy || typeof privacy !== 'object') return 'invalid'
  const mode = (privacy as { projectNameMode?: unknown }).projectNameMode
  return mode === undefined ? 'partial' : validMode(mode) ? mode : 'invalid'
}

export function validMode(mode: unknown): mode is 'partial' | 'full' {
  return mode === 'partial' || mode === 'full'
}

async function bindLocalProfiles(
  paths: ReporterPaths,
  upstreams: ResolvedUpstreamConfig[],
  envList: boolean
) {
  await withFileLock(paths.configFile + '.lock', async () => {
    const stored = await readStoredConfig(paths)
    const list = materializeStoredUpstreams(stored)
    const profiles = stored.localProfiles ?? {}
    const used = new Set<string>()
    let changed = false
    for (const upstream of upstreams) {
      const entry = !envList && list.find((item) => item.name === upstream.name)
      const slot = (envList ? 'env-' : 'primary-') + upstream.name
      const binding = entry || profiles[slot]
      let id = binding?.localId
      if (!validLocalId(id) || used.has(id)) {
        id = randomUUID().replaceAll('-', '')
        if (entry) {
          entry.localId = id
          entry.privacy ??= { projectNameMode: 'partial' }
        } else
          profiles[slot] = {
            localId: id,
            privacy: { projectNameMode: upstream.projectNameMode ?? 'partial' },
          }
        changed = true
      }
      if (binding && validMode(upstream.projectNameMode))
        upstream.projectNameMode = readMode(binding.privacy)
      upstream.localId = id
      used.add(id)
    }
    if (changed) {
      if (list.length) stored.upstreams = list
      if (Object.keys(profiles).length) stored.localProfiles = profiles
      await writeStoredConfig(stored, paths)
    }
  })
}

export async function setProjectNameMode(
  paths: ReporterPaths,
  upstream: ResolvedUpstreamConfig,
  mode: string
) {
  if ((!validMode(mode) && mode !== 'invalid') || !validLocalId(upstream.localId))
    throw new Error('Invalid project-name mode or upstream.')
  await withFileLock(paths.configFile + '.lock', async () => {
    const stored = await readStoredConfig(paths)
    const binding = [
      ...(stored.upstreams ?? []),
      ...Object.values(stored.localProfiles ?? {}),
    ].find((entry) => entry.localId === upstream.localId)
    if (!binding) throw new Error('Upstream configuration changed. Run setup again.')
    binding.privacy = { projectNameMode: mode }
    await writeStoredConfig(stored, paths)
    upstream.projectNameMode = mode
  })
}
