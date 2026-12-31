import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  collectSessionBatches,
  evaluatePluginVersionStatus,
  extractPluginVersionFromContent,
  formatPluginVersionDetail,
  identifyHookRuntime,
  orderedMap,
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
import {
  discoverOpenClawDataSources,
  readOpenClawJsonlSession,
  readOpenClawSqliteSessions,
  streamOpenClawSqliteSessions,
} from './db-reader.js'
import {
  buildInstalledOpenClawPluginFiles,
  inspectTokTakenOpenClawConfig,
  mergeTokTakenOpenClawConfig,
  pruneTokTakenOpenClawConfig,
  readOpenClawConfigFile,
  writeOpenClawConfigFile,
} from './plugin-config.js'
import { isSiblingTokTakenHarnessInstalled, readString, resolveOpenClawSessionId } from './privacy.js'
import {
  computeOpenClawSessionPrefixDigest,
  extractTurnsFromOpenClawSession,
} from './session-parser.js'
import {
  OPENCLAW_HARNESS_ID,
  OPENCLAW_HOOK_EVENTS,
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_PLUGIN_MARKER,
  OPENCLAW_VERIFIED_HOST_VERSION,
  type OpenClawDelegatedHarnessMode,
  type OpenClawStoredSession,
} from './types.js'

const execFileAsync = promisify(execFile)
const ADAPTER_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

export interface OpenClawAdapterOptions {
  homeDir?: string
  /** OpenClaw state directory override (defaults to $OPENCLAW_STATE_DIR or ~/.openclaw). */
  stateDir?: string
  /** OpenClaw config file override (defaults to $OPENCLAW_CONFIG_PATH or <stateDir>/openclaw.json). */
  configPath?: string
  /** Policy when OpenClaw delegates execution to Codex / Claude CLI / Pi. Default: 'auto'. */
  delegatedHarnessMode?: OpenClawDelegatedHarnessMode
  /** Binary name used for version detection; null disables binary probing. */
  binaryName?: string | null
  /** Optional Zstd decompression override for deterministic testing. */
  decompressZstd?: (data: Uint8Array) => string | null
}

/**
 * OpenClaw Gateway telemetry adapter for TokTaken.
 *
 * - Installs an official manifest + built ESM Gateway plugin into
 *   `<stateDir>/extensions/toktaken-telemetry/` and registers it safely in
 *   `<stateDir>/openclaw.json` with `hooks.allowConversationAccess: true`.
 * - Supports reliable historical `sync` from OpenClaw's persistent SQLite store
 *   (`agents/<agentId>/agent/openclaw-agent.sqlite`) and legacy JSONL transcripts
 *   while strictly ignoring incognito databases and summary-only windows.
 */
export class OpenClawHarnessAdapter implements HarnessAdapter {
  readonly id = OPENCLAW_HARNESS_ID
  readonly displayName = 'OpenClaw'
  readonly description = 'OpenClaw Gateway (native typed-hook plugin + SQLite/JSONL telemetry)'
  readonly supportedEvents = OPENCLAW_HOOK_EVENTS
  readonly defaultHookStdout: Record<string, unknown> = {}

  private readonly homeDir: string
  private readonly stateDir: string
  private readonly configPathOverride: string | undefined
  private readonly delegatedHarnessMode: OpenClawDelegatedHarnessMode
  private readonly binaryName: string | null
  private readonly decompressZstd: ((data: Uint8Array) => string | null) | undefined
  private cachedVersion: string | undefined

  constructor(options: OpenClawAdapterOptions = {}) {
    const isolatedHome = options.homeDir !== undefined
    this.homeDir = path.resolve(options.homeDir ?? os.homedir())
    this.stateDir = resolveDefaultOpenClawStateDir(this.homeDir, options.stateDir, isolatedHome)
    this.configPathOverride =
      options.configPath !== undefined
        ? path.resolve(options.configPath)
        : !isolatedHome && process.env.OPENCLAW_CONFIG_PATH?.trim()
          ? path.resolve(process.env.OPENCLAW_CONFIG_PATH.trim())
          : undefined
    this.delegatedHarnessMode = options.delegatedHarnessMode ?? 'auto'
    this.binaryName = options.binaryName === undefined ? 'openclaw' : options.binaryName
    this.decompressZstd = options.decompressZstd
  }

  getStateDir(targetDir?: string): string {
    return targetDir ? path.resolve(targetDir) : this.stateDir
  }

  getConfigPath(targetDir?: string): string {
    if (!targetDir && this.configPathOverride) {
      return this.configPathOverride
    }
    return path.join(this.getStateDir(targetDir), 'openclaw.json')
  }

  getExtensionDir(targetDir?: string): string {
    return path.join(this.getStateDir(targetDir), 'extensions', OPENCLAW_PLUGIN_ID)
  }

  getPluginEntryPath(targetDir?: string): string {
    return path.join(this.getExtensionDir(targetDir), 'dist', 'index.js')
  }

  getAgentsDir(dataDirOverride?: string): string {
    if (dataDirOverride) return path.resolve(dataDirOverride)
    return path.join(this.stateDir, 'agents')
  }

  async getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo> {
    const stateDir = this.getStateDir(options?.targetDir)
    const configPath = this.getConfigPath(options?.targetDir)
    const extensionDir = this.getExtensionDir(options?.targetDir)
    const entryPath = this.getPluginEntryPath(options?.targetDir)
    const dataRoot = options?.dataDir ? path.resolve(options.dataDir) : stateDir
    const bundledPluginVersion = resolvePluginVersion(
      options?.expectedPluginVersion,
      ADAPTER_PLUGIN_VERSION
    )

    const [version, pluginState, dataSources] = await Promise.all([
      this.detectBinaryVersion(),
      readManagedOpenClawPluginState(extensionDir, entryPath),
      discoverOpenClawDataSources(dataRoot),
    ])

    const details: string[] = []
    if (version) {
      details.push(`binary=openclaw v${version}`)
    }
    details.push(`verifiedHost=v${OPENCLAW_VERIFIED_HOST_VERSION}`)
    details.push(`stateDir=${stateDir}${existsSync(stateDir) ? '' : ' (not found)'}`)
    details.push(`transcriptSources=${dataSources.length}`)

    let configStatus = {
      configured: false,
      enabled: false,
      conversationAccessAllowed: false,
      denied: false,
      linkedPathMatch: false,
    }
    try {
      const { config } = await readOpenClawConfigFile(configPath)
      configStatus = inspectTokTakenOpenClawConfig(config, extensionDir)
    } catch (error) {
      details.push(
        `openclaw.json unreadable: ${error instanceof Error ? error.message : String(error)}`
      )
    }

    const installed = pluginState.installed && configStatus.enabled && !configStatus.denied
    if (pluginState.installed) {
      details.push(`plugin files installed (${extensionDir})`)
      if (configStatus.denied) {
        details.push(
          `WARNING: "${OPENCLAW_PLUGIN_ID}" is listed in plugins.deny inside ${configPath}`
        )
      } else if (!configStatus.enabled) {
        details.push(`plugin not enabled in ${configPath} (re-run toktaken install openclaw)`)
      } else if (!configStatus.conversationAccessAllowed) {
        details.push(
          `hooks.allowConversationAccess is not enabled in ${configPath} (re-run toktaken install openclaw)`
        )
      }
    } else if (configStatus.configured) {
      details.push(`plugin configured in ${configPath} but extension files missing (re-run install)`)
    } else {
      details.push('plugin not installed')
    }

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

    if (pluginState.installed) {
      const versionEval = evaluatePluginVersionStatus(
        pluginState.pluginVersion,
        bundledPluginVersion
      )
      details.push(formatPluginVersionDetail(versionEval))
      if (!configStatus.conversationAccessAllowed || !configStatus.enabled) {
        versionEval.pluginUpdateAvailable = true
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
      detected:
        Boolean(version) ||
        existsSync(stateDir) ||
        existsSync(configPath) ||
        dataSources.length > 0,
      installed,
      ...(version ? { version } : {}),
      ...versionMeta,
      ...(pluginState.hookRuntime ? { hookRuntime: pluginState.hookRuntime } : {}),
      installPath: extensionDir,
      dataPath: this.getAgentsDir(options?.dataDir),
      details,
    }
  }

  async install(options: HarnessInstallOptions): Promise<HarnessInstallResult> {
    const configPath = this.getConfigPath(options.targetDir)
    const extensionDir = this.getExtensionDir(options.targetDir)
    const entryPath = this.getPluginEntryPath(options.targetDir)
    const pluginVersion = resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)

    // Validate openclaw.json BEFORE writing any extension files so corrupt JSON aborts cleanly.
    const { config } = await readOpenClawConfigFile(configPath)
    const merged = mergeTokTakenOpenClawConfig(config)

    const fallbackRuntimePath =
      identifyHookRuntime(options.cliEntryPath) === 'managed'
        ? undefined
        : resolveOwnPluginRuntimePath()
    const files = buildInstalledOpenClawPluginFiles({
      nodePath: options.nodePath,
      cliEntryPath: options.cliEntryPath,
      pluginVersion,
      ...(fallbackRuntimePath ? { fallbackRuntimePath } : {}),
    })

    await mkdir(path.dirname(entryPath), { recursive: true, mode: 0o755 })
    await writeFileAtomic(path.join(extensionDir, 'package.json'), files.packageJson, 0o644)
    await writeFileAtomic(path.join(extensionDir, 'openclaw.plugin.json'), files.manifestJson, 0o644)
    await writeFileAtomic(entryPath, files.entryJs, 0o644)

    if (merged.changed || !existsSync(configPath)) {
      await writeOpenClawConfigFile(configPath, merged.config)
    }

    const details = [
      `Installed OpenClaw Gateway plugin package: ${extensionDir}`,
      `Enabled "${OPENCLAW_PLUGIN_ID}" with conversationAccess in ${configPath}`,
      'Restart OpenClaw Gateway (or run `openclaw plugins reload toktaken-telemetry`) to activate live collection',
    ]
    if (merged.denied) {
      details.push(
        `WARNING: "${OPENCLAW_PLUGIN_ID}" is currently listed in plugins.deny in ${configPath}; remove it to enable telemetry`
      )
    }

    return {
      harness: this.id,
      installed: true,
      targetPath: extensionDir,
      details,
    }
  }

  async uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult> {
    const configPath = this.getConfigPath(options?.targetDir)
    const extensionDir = this.getExtensionDir(options?.targetDir)
    const details: string[] = []

    const { config, existed } = await readOpenClawConfigFile(configPath)
    const pruned = existed ? pruneTokTakenOpenClawConfig(config, extensionDir) : { config, changed: false }
    if (pruned.changed) {
      await writeOpenClawConfigFile(configPath, pruned.config)
      details.push(`Removed "${OPENCLAW_PLUGIN_ID}" config from ${configPath}`)
    } else {
      details.push(`No "${OPENCLAW_PLUGIN_ID}" config entry found in ${configPath}`)
    }

    const dirExisted = existsSync(extensionDir)
    if (dirExisted) {
      await rm(extensionDir, { recursive: true, force: true })
      details.push(`Removed OpenClaw plugin directory: ${extensionDir}`)
    }

    return {
      harness: this.id,
      removed: pruned.changed || dirExisted,
      targetPath: extensionDir,
      details,
    }
  }

  /**
   * Fail-open CLI hook fallback (`toktaken hook openclaw <event>`) for environments
   * invoking the CLI directly with `{ sessionId, dataDir? }` on stdin.
   */
  async handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput> {
    const stdoutJson: Record<string, unknown> = {}
    try {
      const payload = parseHookStdin(ctx.rawStdin)
      const sessionId = payload?.sessionId?.trim()
      if (!sessionId) {
        ctx.logger.debug('OpenClaw hook invoked without sessionId', { event: ctx.event })
        return { turns: [], stdoutJson }
      }

      const dataRoot = path.resolve(payload?.dataDir?.trim() || this.stateDir)
      const sources = await discoverOpenClawDataSources(dataRoot)
      const version = await this.detectBinaryVersion()

      for (const source of sources) {
        const storedList =
          source.source === 'sqlite'
            ? readOpenClawSqliteSessions(source.filePath, source.agentId, {
                sessionId,
                logger: ctx.logger,
                ...(this.decompressZstd ? { decompressZstd: this.decompressZstd } : {}),
              })
            : await readSingleJsonlMatch(source.filePath, source.agentId, sessionId)

        if (storedList.length === 0) continue
        const stored = storedList[0]!
        const safeSessionId = resolveOpenClawSessionId(
          stored.session.sessionId,
          stored.session.sessionKey
        )
        const cursorKey = openClawCursorKey(safeSessionId, stored, dataRoot)
        const cursor = await ctx.cursorStore.getSession(this.id, cursorKey)
        const extracted = extractTurnsFromOpenClawSession(stored, {
          harness: this.id,
          ...(version ? { fallbackHarnessVersion: version } : {}),
          ...(cursor ? { afterSeq: cursor.lastStepIndex } : {}),
          finalizeLastTurn: true,
          delegatedHarnessMode: this.delegatedHarnessMode,
          isSiblingHarnessInstalled: (sibling) =>
            isSiblingTokTakenHarnessInstalled(sibling, this.homeDir),
        })

        const cursorUpdates: SessionCursor[] = []
        if (extracted.highestReportedSeq !== null) {
          cursorUpdates.push({
            sessionId: cursorKey,
            lastStepIndex: extracted.highestReportedSeq,
            ...(extracted.highestReportedTurnId
              ? { lastTurnId: extracted.highestReportedTurnId }
              : {}),
            updatedAt: ctx.now.toISOString(),
          })
        }

        return {
          turns: extracted.turns,
          stdoutJson,
          ...(cursorUpdates.length > 0 ? { cursorUpdates } : {}),
        }
      }

      return { turns: [], stdoutJson }
    } catch (error) {
      ctx.logger.warn('OpenClaw hook processing failed (failed open)', {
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
    const dataRoot = options.dataDir ? path.resolve(options.dataDir) : this.stateDir
    const sources = await discoverOpenClawDataSources(dataRoot)
    if (!sources.length) return
    const now = new Date()
    const version = await this.detectBinaryVersion()
    let turnsFound = 0
    let completed = 0
    const reads = orderedMap(sources, options.concurrency, async (source) => {
      const sqlite = source.source === 'sqlite'
      const scan = await options.scanState?.inspect(
        source.filePath,
        sqlite ? sqliteFiles(source.filePath).slice(1) : [],
        sqlite ? 'sqlite' : 'transcript'
      )
      const stored =
        !sqlite && scan?.mode !== 'skip'
          ? await readOpenClawJsonlSession(source.filePath, source.agentId)
          : null
      return { source, scan, stored }
    })
    for await (const { source, scan, stored } of reads) {
      try {
        if (scan?.mode === 'skip') {
          const known = scan.previous!.cursors
          const safeFilter = options.sessionId
            ? resolveOpenClawSessionId(options.sessionId)
            : undefined
          yield sessionBatch(
            options.since,
            [],
            [],
            options.sessionId
              ? Number(
                  known.some((mark) => {
                    const base = mark.sessionId.split(':source:', 1)[0]
                    return (
                      mark.sessionId === options.sessionId ||
                      base === options.sessionId ||
                      base === safeFilter
                    )
                  })
                )
              : known.length
          )
          continue
        }

        const previous = new Map(scan?.previous?.cursors.map((mark) => [mark.sessionId, mark]))
        const marks: ScannedSession[] = []
        let pending = false
        let complete = true
        const sessions =
          source.source === 'sqlite'
            ? streamOpenClawSqliteSessions(source.filePath, source.agentId, {
                ...(options.sessionId ? { sessionId: options.sessionId } : {}),
                ...(options.since ? { sinceMs: options.since.getTime() } : {}),
                logger: deps.logger,
                ...(this.decompressZstd ? { decompressZstd: this.decompressZstd } : {}),
                onError: () => {
                  complete = false
                },
              })
            : stored
              ? [stored]
              : []

        for (const session of sessions) {
          if (source.source === 'jsonl' && options.sessionId) {
            const safeId = resolveOpenClawSessionId(
              session.session.sessionId,
              session.session.sessionKey
            )
            if (session.session.sessionId !== options.sessionId && safeId !== options.sessionId)
              continue
          }
          const result = await this.processStoredSession(session, {
            dataRoot,
            options,
            deps,
            now,
            version,
            scan,
            previous,
          })
          if (result.mark) marks.push(result.mark)
          pending ||= result.pending
          turnsFound += result.turns.length
          yield sessionBatch(
            options.since,
            result.turns,
            result.cursorUpdate ? [result.cursorUpdate] : []
          )
        }
        if (complete && !options.sessionId) await scan?.stage(marks, pending)
      } finally {
        options.onProgress?.({ completed: ++completed, total: sources.length, turnsFound })
      }
    }
  }

  private async processStoredSession(
    stored: OpenClawStoredSession,
    ctx: {
      dataRoot: string
      options: HarnessSyncOptions
      deps: HarnessSyncDeps
      now: Date
      version: string | undefined
      scan: Awaited<ReturnType<NonNullable<HarnessSyncOptions['scanState']>['inspect']>> | undefined
      previous: Map<string, { sessionId: string; step: number | null; prefix?: string }>
    }
  ): Promise<{
    turns: TelemetryTurnIngestInput[]
    cursorUpdate?: SessionCursor
    mark?: ScannedSession
    pending: boolean
  }> {
    const safeSessionId = resolveOpenClawSessionId(
      stored.session.sessionId,
      stored.session.sessionKey
    )
    // Keep SQLite seq and legacy JSONL line numbers in independent per-source watermarks
    // so a high SQLite seq can never filter out or hide lower-numbered JSONL lines.
    const cursorKey = openClawCursorKey(safeSessionId, stored, ctx.dataRoot)
    const prefix = (seq: number) => scanDigest(computeOpenClawSessionPrefixDigest(stored, seq))
    const prior = ctx.previous.get(cursorKey)
    const changed = Boolean(
      prior?.prefix && prior.step !== null && prefix(prior.step) !== prior.prefix
    )
    const cursor = ctx.options.includeReported
      ? null
      : await (ctx.scan?.cursor(cursorKey, changed) ??
          ctx.deps.cursorStore.getSession(this.id, cursorKey))

    const extracted = extractTurnsFromOpenClawSession(stored, {
      harness: this.id,
      ...(ctx.version ? { fallbackHarnessVersion: ctx.version } : {}),
      ...(cursor ? { afterSeq: cursor.lastStepIndex } : {}),
      delegatedHarnessMode: this.delegatedHarnessMode,
      isSiblingHarnessInstalled: (sibling) =>
        isSiblingTokTakenHarnessInstalled(sibling, this.homeDir),
    })

    const filteredTurns = ctx.options.since
      ? extracted.turns.filter(
          (turn) => Date.parse(turn.endedAt) >= ctx.options.since!.getTime()
        )
      : extracted.turns

    let cursorUpdate: SessionCursor | undefined
    if (extracted.highestReportedSeq !== null) {
      cursorUpdate = {
        sessionId: cursorKey,
        lastStepIndex: extracted.highestReportedSeq,
        ...(extracted.highestReportedTurnId ? { lastTurnId: extracted.highestReportedTurnId } : {}),
        updatedAt: ctx.now.toISOString(),
      }
    }

    let mark: ScannedSession | undefined
    if (ctx.scan) {
      const update = extracted.turns.length > 0 ? cursorUpdate : undefined
      const step = (update ?? cursor)?.lastStepIndex
      mark = {
        sessionId: cursorKey,
        cursor,
        update,
        ...(step !== undefined ? { prefix: prefix(step) } : {}),
      }
    }

    return {
      turns: filteredTurns,
      ...(cursorUpdate ? { cursorUpdate } : {}),
      ...(mark ? { mark } : {}),
      pending: extracted.pendingTurns > 0 || Boolean(extracted.incomplete),
    }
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

export function createOpenClawAdapter(options: OpenClawAdapterOptions = {}): OpenClawHarnessAdapter {
  return new OpenClawHarnessAdapter(options)
}

function openClawCursorKey(
  safeSessionId: string,
  stored: Pick<OpenClawStoredSession, 'source' | 'sourcePath'>,
  dataRoot: string
): string {
  const rel = path.relative(dataRoot, stored.sourcePath).replace(/\\/g, '/')
  const tag = scanDigest(`${stored.source}:${rel}`).slice(0, 12)
  return `${safeSessionId}:source:${stored.source}:${tag}`
}

function resolveDefaultOpenClawStateDir(
  homeDir: string,
  explicitStateDir: string | undefined,
  isolatedHome: boolean
): string {
  if (explicitStateDir) {
    return path.resolve(explicitStateDir)
  }
  if (!isolatedHome) {
    const envState = process.env.OPENCLAW_STATE_DIR?.trim()
    if (envState) return path.resolve(envState)
    const envHome = process.env.OPENCLAW_HOME?.trim()
    const baseHome = envHome ? path.resolve(envHome) : homeDir
    const profile = process.env.OPENCLAW_PROFILE?.trim()
    if (profile && profile !== 'default') {
      return path.join(baseHome, `.openclaw-${profile}`)
    }
    return path.join(baseHome, '.openclaw')
  }
  return path.join(homeDir, '.openclaw')
}

function resolveOwnPluginRuntimePath(): string | undefined {
  try {
    const currentFile = fileURLToPath(import.meta.url)
    const candidate = path.join(path.dirname(currentFile), 'plugin-runtime.js')
    return existsSync(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

async function readManagedOpenClawPluginState(
  extensionDir: string,
  entryPath: string
): Promise<{
  installed: boolean
  pluginVersion: string | null
  hookRuntime?: HarnessStatusInfo['hookRuntime']
}> {
  const manifestPath = path.join(extensionDir, 'openclaw.plugin.json')
  const pkgPath = path.join(extensionDir, 'package.json')
  if (!existsSync(manifestPath) || !existsSync(pkgPath)) {
    return { installed: false, pluginVersion: null }
  }
  try {
    const content = await readFile(entryPath, 'utf8')
    if (!content.includes(OPENCLAW_PLUGIN_MARKER)) {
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

async function writeFileAtomic(filePath: string, content: string, mode: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 })
  const tmpPath = `${filePath}.toktaken-${process.pid}-${Date.now()}.tmp`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode })
  await chmod(tmpPath, mode)
  await rename(tmpPath, filePath)
}

async function readSingleJsonlMatch(
  filePath: string,
  agentId: string,
  sessionId: string
): Promise<OpenClawStoredSession[]> {
  const stored = await readOpenClawJsonlSession(filePath, agentId)
  if (!stored) return []
  const safeId = resolveOpenClawSessionId(stored.session.sessionId, stored.session.sessionKey)
  if (stored.session.sessionId === sessionId || safeId === sessionId) {
    return [stored]
  }
  return []
}

function parseHookStdin(raw: string): { sessionId?: string; dataDir?: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const sessionId = readString(record.sessionId) ?? readString(record.session_id)
    const dataDir = readString(record.dataDir) ?? readString(record.stateDir)
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(dataDir ? { dataDir } : {}),
    }
  } catch {
    return null
  }
}
