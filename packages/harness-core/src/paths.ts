import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { ReporterPaths } from './types.js'

export interface PathOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

/**
 * Resolves the local IPC endpoint (`relay.sock` or Windows named pipe) for the singleton relay.
 *
 * Unix domain sockets have a hard OS `sun_path` limit (104 bytes on macOS/BSD, 108 on Linux).
 * When `<stateDir>/relay.sock` exceeds 90 UTF-8 bytes (e.g. deep temp directories), falls back
 * deterministically to `<os.tmpdir()>/tt-relay-<sha256(stateDir)[0..16]>.sock`.
 */
export function resolveRelaySocketPath(
  stateDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const normalizedStateDir = paths.resolve(stateDir)
  const hash = crypto
    .createHash('sha256')
    .update(normalizedStateDir)
    .digest('hex')
    .slice(0, 16)

  if (platform === 'win32') {
    return `\\\\.\\pipe\\toktaken-relay-${hash}`
  }

  const candidatePath = paths.join(normalizedStateDir, 'relay.sock')
  if (Buffer.byteLength(candidatePath, 'utf8') > 90) {
    const tmpDir = process.platform === 'win32' ? '/tmp' : os.tmpdir()
    const tmpCandidate = paths.join(tmpDir, `tt-relay-${hash}.sock`)
    if (Buffer.byteLength(tmpCandidate, 'utf8') > 100) {
      return `/tmp/tt-relay-${hash}.sock`
    }
    return tmpCandidate
  }

  return candidatePath
}

/**
 * Resolves XDG-compliant local configuration and state directories for TokTaken reporter.
 */
export function resolveReporterPaths(options: PathOptions = {}): ReporterPaths {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? process.platform

  const configRoot = env.TOKTAKEN_CONFIG_DIR?.trim()
    ? path.resolve(env.TOKTAKEN_CONFIG_DIR.trim())
    : path.join(env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config'), 'toktaken')

  const stateRoot = env.TOKTAKEN_STATE_DIR?.trim()
    ? path.resolve(env.TOKTAKEN_STATE_DIR.trim())
    : path.join(
        env.XDG_STATE_HOME?.trim() || path.join(homeDir, '.local', 'state'),
        'toktaken'
      )

  // V2 deliberately starts with empty mutable state. Keeping the previous root untouched
  // prevents old cursors, queues, retry files and dead letters from being replayed.
  const stateDir = path.join(stateRoot, 'v2')
  return {
    configDir: configRoot,
    configFile: path.join(configRoot, 'config.json'),
    stateDir,
    spoolDir: path.join(stateDir, 'spool'),
    deadLetterDir: path.join(stateDir, 'dead-letter'),
    cursorDir: path.join(stateDir, 'cursors'),
    scanStateDir: path.join(stateDir, 'scan-state'),
    realtimeCursorDir: path.join(stateDir, 'realtime-cursors'),
    relaySocketPath: resolveRelaySocketPath(stateDir, platform),
    logDir: path.join(stateDir, 'logs'),
    logFile: path.join(stateDir, 'logs', 'reporter.log'),
  }
}

/** Supply a stable local upstream/account ID, independent of credentials and URLs. */
export function resolveMaskKeyPath(upstreamId: string, options: PathOptions = {}): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(upstreamId) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(upstreamId)) {
    throw new Error('Invalid local upstream ID')
  }
  return path.join(resolveReporterPaths(options).configDir, 'privacy', upstreamId, 'mask.key')
}

/** Prefer the copied npx runtime, whose imports survive eviction of the npm cache. */
export function resolvePluginCoreUrl(cliEntryPath: string): string {
  const sibling = path.resolve(path.dirname(cliEntryPath), '../../harness-core/dist/hook.js')
  return existsSync(sibling) ? pathToFileURL(sibling).href : new URL('./hook.js', import.meta.url).href
}
