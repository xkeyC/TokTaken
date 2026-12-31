import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  collectSessionBatches,
  evaluatePluginVersionStatus,
  extractPluginVersionFromContent,
  formatPluginVersionDetail,
  identifyHookRuntime,
  resolvePackageVersion,
  resolvePluginVersion,
  scanDigest,
  sessionBatch,
  sqliteFiles,
  type HarnessAdapter,
  type HarnessHookContext,
  type HarnessHookOutput,
  type HarnessInstallOptions,
  type HarnessInstallResult,
  type HarnessSessionBatch,
  type HarnessStatusInfo,
  type HarnessStatusOptions,
  type HarnessSyncDeps,
  type HarnessSyncOptions,
  type HarnessSyncOutput,
  type HarnessUninstallResult,
  type ScannedSession,
  type SessionCursor,
} from '@toktaken/harness-core/hook'
import type { TelemetryTurnIngestInput } from '@toktaken/shared'
import { readOpenCodeSessions, streamOpenCodeSessions } from './db-reader.js'
import {
  buildOpenCodePluginSource,
  hasTokTakenOpenCodePlugin,
  mergeTokTakenOpenCodePlugin,
  pruneTokTakenOpenCodePlugin,
  readOpenCodeConfigFile,
  writeOpenCodeConfigFile,
} from './plugin-config.js'
import { extractTurnsFromOpenCodeSession } from './session-parser.js'
import {
  OPENCODE_HARNESS_ID,
  OPENCODE_HOOK_EVENTS,
  OPENCODE_PLUGIN_FILENAME,
  OPENCODE_PLUGIN_MARKER,
  type OpenCodeHookStdin,
} from './types.js'

const execFileAsync = promisify(execFile)
const ADAPTER_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

export interface OpenCodeAdapterOptions {
  homeDir?: string
  /** OpenCode config dir override (defaults to $XDG_CONFIG_HOME/opencode or ~/.config/opencode). */
  configDir?: string
  /** OpenCode data dir override (defaults to $XDG_DATA_HOME/opencode or ~/.local/share/opencode). */
  dataDir?: string
  /** Binary name used for version detection; null disables detection. */
  binaryName?: string | null
}

/**
 * OpenCode harness telemetry adapter.
 * Installs a fail-open OpenCode v2 plugin (`~/.config/opencode/plugins/toktaken-telemetry.js`)
 * via auto-discovery and reads session telemetry read-only from
 * `~/.local/share/opencode/opencode.db` (supporting both v2 `session_v2`/`session_message` and v1 schemas).
 */
export class OpenCodeHarnessAdapter implements HarnessAdapter {
  readonly id = OPENCODE_HARNESS_ID
  readonly displayName = 'OpenCode'
  readonly description = 'OpenCode CLI & Server (auto-discovered event plugin + SQLite telemetry)'
  readonly supportedEvents = OPENCODE_HOOK_EVENTS
  readonly defaultHookStdout: Record<string, unknown> = {}

  private readonly configDir: string
  private readonly dataDir: string
  private readonly binaryName: string | null
  private cachedVersion: string | undefined

  constructor(options: OpenCodeAdapterOptions = {}) {
    const home = options.homeDir ?? os.homedir()
    const xdgConfig = options.homeDir ? undefined : process.env.XDG_CONFIG_HOME?.trim()
    const xdgData = options.homeDir ? undefined : process.env.XDG_DATA_HOME?.trim()
    this.configDir = path.resolve(
      options.configDir ?? path.join(xdgConfig || path.join(home, '.config'), 'opencode')
    )
    this.dataDir = path.resolve(
      options.dataDir ?? path.join(xdgData || path.join(home, '.local', 'share'), 'opencode')
    )
    this.binaryName = options.binaryName === undefined ? 'opencode' : options.binaryName
  }

  getConfigDir(targetDir?: string): string {
    return targetDir ? path.resolve(targetDir) : this.configDir
  }

  getConfigPath(targetDir?: string): string {
    return path.join(this.getConfigDir(targetDir), 'opencode.json')
  }

  getPluginPath(targetDir?: string): string {
    return path.join(this.getConfigDir(targetDir), 'plugins', OPENCODE_PLUGIN_FILENAME)
  }

  getDefaultDbPath(dataDirOverride?: string): string {
    const base = dataDirOverride ? path.resolve(dataDirOverride) : this.dataDir
    return base.endsWith('.db') ? base : path.join(base, 'opencode.db')
  }

  async getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo> {
    const configPath = this.getConfigPath(options?.targetDir)
    const pluginPath = this.getPluginPath(options?.targetDir)
    const dbPath = this.getDefaultDbPath(options?.dataDir)
    const bundledPluginVersion = resolvePluginVersion(
      options?.expectedPluginVersion,
      ADAPTER_PLUGIN_VERSION
    )
    const version = await this.detectBinaryVersion()
    const details: string[] = []
    if (version) details.push(`binary=opencode v${version}`)
    details.push(`db=${dbPath}${existsSync(dbPath) ? '' : ' (not found)'}`)

    let registered = false
    try {
      const { config } = await readOpenCodeConfigFile(configPath)
      registered = hasTokTakenOpenCodePlugin(config)
    } catch (error) {
      details.push(`opencode.json unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const pluginState = await readManagedPluginState(pluginPath)
    const installed = pluginState.installed
    details.push(
      installed
        ? `plugin installed for auto-discovery (${pluginPath})`
        : registered
          ? 'plugin registered in opencode.json but file missing (re-run install)'
          : 'plugin not installed'
    )

    let versionMeta:
      | {
          installedPluginVersion: string | null
          bundledPluginVersion: string
          pluginUpdateAvailable: boolean
        }
      | {
          bundledPluginVersion: string
          pluginUpdateAvailable: false
        }

    if (installed) {
      const versionEval = evaluatePluginVersionStatus(
        pluginState.pluginVersion,
        bundledPluginVersion
      )
      details.push(formatPluginVersionDetail(versionEval))
      if (registered) {
        versionEval.pluginUpdateAvailable = true
        details.push('Legacy plugin file registration detected (run toktaken update opencode)')
      }
      versionMeta = versionEval
    } else {
      versionMeta = {
        bundledPluginVersion,
        pluginUpdateAvailable: false,
      }
    }

    return {
      harness: this.id,
      displayName: this.displayName,
      detected: Boolean(version) || existsSync(this.configDir) || existsSync(dbPath),
      installed,
      ...(version ? { version } : {}),
      ...versionMeta,
      hookRuntime: pluginState.hookRuntime,
      installPath: pluginPath,
      dataPath: dbPath,
      details,
    }
  }

  async install(options: HarnessInstallOptions): Promise<HarnessInstallResult> {
    const configPath = this.getConfigPath(options.targetDir)
    const pluginPath = this.getPluginPath(options.targetDir)
    const dbPath = this.getDefaultDbPath()
    const pluginVersion = resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)

    // Read opencode.json first so corrupt JSON aborts cleanly before writing anything.
    const { config } = await readOpenCodeConfigFile(configPath)

    await mkdir(path.dirname(pluginPath), { recursive: true, mode: 0o755 })
    const source = buildOpenCodePluginSource(
      options.nodePath,
      options.cliEntryPath,
      existsSync(dbPath) ? dbPath : undefined,
      pluginVersion
    )
    await writeFile(pluginPath, source, { encoding: 'utf8', mode: 0o644 })
    await chmod(pluginPath, 0o644)

    const merged = mergeTokTakenOpenCodePlugin(config, pluginPath)
    if (merged.changed) {
      await writeOpenCodeConfigFile(configPath, merged.config)
    }

    return {
      harness: this.id,
      installed: true,
      targetPath: pluginPath,
      details: [
        `Wrote fail-open OpenCode plugin: ${pluginPath}`,
        merged.changed
          ? `Removed legacy plugin file registration from ${configPath}`
          : `OpenCode auto-discovers plugins in ${path.dirname(pluginPath)}`,
        'Run `opencode reload` (or restart OpenCode) to activate in running sessions',
      ],
    }
  }

  async uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult> {
    const configPath = this.getConfigPath(options?.targetDir)
    const pluginPath = this.getPluginPath(options?.targetDir)
    const details: string[] = []

    const { config, existed } = await readOpenCodeConfigFile(configPath)
    const pruned = existed ? pruneTokTakenOpenCodePlugin(config) : { config, removed: 0 }
    if (pruned.removed > 0) {
      await writeOpenCodeConfigFile(configPath, pruned.config)
      details.push(`Removed TokTaken plugin entry from ${configPath}`)
    } else {
      details.push(`No TokTaken plugin entry found in ${configPath}`)
    }

    const pluginExisted = existsSync(pluginPath)
    if (pluginExisted) {
      await rm(pluginPath, { force: true })
      details.push(`Removed plugin file: ${pluginPath}`)
    }

    return {
      harness: this.id,
      removed: pruned.removed > 0 || pluginExisted,
      targetPath: pluginPath,
      details,
    }
  }

  async handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput> {
    const stdoutJson: Record<string, unknown> = {}
    try {
      const payload = parseHookStdin(ctx.rawStdin)
      const sessionId = payload?.sessionId?.trim()
      if (!payload || !sessionId) {
        ctx.logger.debug('OpenCode hook invoked without sessionId', { event: ctx.event })
        return { turns: [], stdoutJson }
      }

      const dbPath = payload.dbPath?.trim() || this.getDefaultDbPath()
      const rows = await readOpenCodeSessions(dbPath, { sessionId })
      if (rows.length === 0) {
        ctx.logger.debug('OpenCode session not found in SQLite DB', { sessionId, dbPath })
        return { turns: [], stdoutJson }
      }

      const [cursor, version] = await Promise.all([
        ctx.cursorStore.getSession(this.id, sessionId),
        this.detectBinaryVersion(),
      ])

      const item = rows[0]!
      const extracted = extractTurnsFromOpenCodeSession(item.session, item.messages, {
        harness: this.id,
        ...(version ? { fallbackHarnessVersion: version } : {}),
        ...(cursor ? { afterSeq: cursor.lastStepIndex } : {}),
        finalizeLastTurn: true,
      })

      const cursorUpdates: SessionCursor[] = []
      if (extracted.highestReportedSeq !== null) {
        const lastTurn = extracted.turns[extracted.turns.length - 1]
        cursorUpdates.push({
          sessionId,
          lastStepIndex: extracted.highestReportedSeq,
          ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
          updatedAt: ctx.now.toISOString(),
        })
      }

      return {
        turns: extracted.turns,
        stdoutJson,
        ...(cursorUpdates.length > 0 ? { cursorUpdates } : {}),
      }
    } catch (error) {
      ctx.logger.warn('OpenCode hook processing failed (failed open)', {
        event: ctx.event,
        error: error instanceof Error ? error.message : String(error),
      })
      return { turns: [], stdoutJson }
    }
  }

  async collectTurns(
    options: HarnessSyncOptions,
    deps: HarnessSyncDeps
  ): Promise<HarnessSyncOutput> {
    return collectSessionBatches(this.streamTurns(options, deps))
  }

  async *streamTurns(
    options: HarnessSyncOptions,
    deps: HarnessSyncDeps
  ): AsyncGenerator<HarnessSessionBatch> {
    const dbPath = this.getDefaultDbPath(options.dataDir)
    if (!existsSync(dbPath)) {
      return
    }

    const scan = await options.scanState?.inspect(dbPath, sqliteFiles(dbPath).slice(1), 'sqlite')
    if (scan?.mode === 'skip') {
      const known = scan.previous!.cursors
      const scannedSessions = options.sessionId
        ? Number(known.some((mark) => mark.sessionId === options.sessionId))
        : known.length
      yield sessionBatch(options.since, [], [], scannedSessions)
      return
    }
    const previous = new Map(scan?.previous?.cursors.map((mark) => [mark.sessionId, mark]))
    const marks: ScannedSession[] = []
    let pending = false
    const now = new Date()
    const version = await this.detectBinaryVersion()
    let totalSessions = 0
    let complete = true
    const sessions = streamOpenCodeSessions(dbPath, {
      onCount: (total) => {
        totalSessions = total
      },
      onError: () => {
        complete = false
      },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.since ? { sinceMs: options.since.getTime() } : {}),
    })

    let scannedSessions = 0
    let turnsFound = 0
    for await (const { session, messages } of sessions) {
      const cursorUpdates: SessionCursor[] = []
      scannedSessions++
      // A checkpoint can rewrite database pages without changing any logical
      // messages. Validate the settled prefix per session before reusing its seq.
      const prefix = (seq: number) =>
        scanDigest(
          JSON.stringify([
            session.id,
            session.timeCreated,
            session.parentId,
            session.directory,
            session.agent,
            session.model,
            session.version,
            messages.filter((msg) => msg.seq <= seq),
          ])
        )
      const prior = previous.get(session.id)
      const changed = Boolean(
        prior?.prefix && prior.step !== null && prefix(prior.step) !== prior.prefix
      )
      const cursor = options.includeReported
        ? null
        : await (scan?.cursor(session.id, changed) ??
            deps.cursorStore.getSession(this.id, session.id))

      const extracted = extractTurnsFromOpenCodeSession(session, messages, {
        harness: this.id,
        ...(version ? { fallbackHarnessVersion: version } : {}),
        ...(cursor ? { afterSeq: cursor.lastStepIndex } : {}),
      })

      const filteredTurns = options.since
        ? extracted.turns.filter((turn) => Date.parse(turn.endedAt) >= options.since!.getTime())
        : extracted.turns
      turnsFound += filteredTurns.length

      if (extracted.highestReportedSeq !== null) {
        const lastTurn = extracted.turns[extracted.turns.length - 1]
        cursorUpdates.push({
          sessionId: session.id,
          lastStepIndex: extracted.highestReportedSeq,
          ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
          updatedAt: now.toISOString(),
        })
      }

      if (scan) {
        const update = extracted.turns.length ? cursorUpdates.at(-1) : undefined
        const step = (update ?? cursor)?.lastStepIndex
        marks.push({
          sessionId: session.id,
          cursor,
          update,
          ...(step !== undefined ? { prefix: prefix(step) } : {}),
        })
        pending ||= extracted.pendingTurns > 0
      }

      options.onProgress?.({ completed: scannedSessions, total: totalSessions, turnsFound })
      yield sessionBatch(options.since, filteredTurns, cursorUpdates)
    }
    // Only a completely consumed, unfiltered query represents the whole DB.
    if (complete && !options.sessionId) await scan?.stage(marks, pending)
  }

  private async detectBinaryVersion(): Promise<string | undefined> {
    if (this.cachedVersion !== undefined) return this.cachedVersion || undefined
    if (!this.binaryName) {
      this.cachedVersion = ''
      return undefined
    }
    try {
      const { stdout } = await execFileAsync(this.binaryName, ['--version'], { timeout: 2_000 })
      const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(stdout.trim())
      this.cachedVersion = match?.[0] ?? stdout.trim().split(/\s+/).pop() ?? ''
    } catch {
      this.cachedVersion = ''
    }
    return this.cachedVersion || undefined
  }
}

export function createOpenCodeAdapter(options: OpenCodeAdapterOptions = {}): OpenCodeHarnessAdapter {
  return new OpenCodeHarnessAdapter(options)
}

async function readManagedPluginState(
  pluginPath: string
): Promise<{ installed: boolean; pluginVersion: string | null; hookRuntime?: HarnessStatusInfo['hookRuntime'] }> {
  try {
    const content = await readFile(pluginPath, 'utf8')
    if (!content.includes(OPENCODE_PLUGIN_MARKER)) {
      return { installed: false, pluginVersion: null }
    }
    return {
      installed: true,
      pluginVersion: extractPluginVersionFromContent(content),
      hookRuntime: identifyHookRuntime(content),
    }
  } catch {
    return { installed: false, pluginVersion: null }
  }
}

function parseHookStdin(raw: string): OpenCodeHookStdin | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as OpenCodeHookStdin)
      : null
  } catch {
    return null
  }
}
