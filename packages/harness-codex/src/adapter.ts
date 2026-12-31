import type { LocalPulse } from '@toktaken/harness-core/hook'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  buildWindowsRunner,
  collectSessionBatches,
  evaluatePluginVersionStatus,
  extractPluginVersionFromContent,
  formatPluginVersionDetail,
  formatShellPluginVersionHeader,
  identifyHookRuntime,
  normalizeModelIdentifier,
  orderedMap,
  readIncrementalJsonlLines,
  resolvePackageVersion,
  resolvePluginVersion,
  resolveProjectKey,
  sessionBatch,
  toValidIsoTimestamp,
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
  type RealtimeFileCursor,
  type SessionCursor,
} from '@toktaken/harness-core/hook'
import {
  REALTIME_MAX_REQUESTS_PER_BATCH,
  type TelemetryRealtimeRequestItem,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import {
  listInstalledTokTakenCodexEvents,
  mergeTokTakenCodexHooks,
  pruneTokTakenCodexHooks,
  readHooksConfigFile,
  writeHooksConfigFile,
} from './hooks-config.js'
import {
  classifyCodexHarness,
  extractTurnsFromRollout,
  isCompressedRolloutPath,
  isRolloutFilePath,
  mapCodexUsage,
  parseRolloutFile,
} from './rollout-parser.js'
import { codexRequest } from './codex-app-server.js'
import { pluginPaths, pluginRoot } from './plugin.js'
import { findWindowsCodex } from './windows-codex.js'
import { windowsHookCommand } from './windows-runner.js'
import {
  CODEX_CLI_HARNESS_ID,
  CODEX_HARNESS_ALIASES,
  CODEX_HARNESS_ID,
  CODEX_HOOK_EVENTS,
  CODEX_RUNNER_FILENAME,
  CODEX_WINDOWS_RUNNER_FILENAME,
  type CodexHookStdin,
  type CodexRolloutEntry,
  type CodexSessionMetaPayload,
  type CodexTokenUsage,
  type CodexTokenUsageRecordPayload,
  type CodexTurnContextPayload,
} from './types.js'

const execFileAsync = promisify(execFile)
const ADAPTER_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)
const HOOK_TIMEOUT_SECONDS = 15

export interface CodexAdapterOptions {
  homeDir?: string
  platform?: NodeJS.Platform
  /** Codex home override (defaults to $CODEX_HOME or ~/.codex). */
  codexHome?: string
  /** Override the CLI for version detection and hook review. Null disables both. */
  binaryName?: string | null
}

/**
 * Unified OpenAI Codex harness adapter covering Codex CLI (`codex-cli`) and
 * Codex Desktop App / VS Code / App Server (`codex-app`) via a shared local Codex plugin.
 *
 * Each ingested turn is dynamically tagged as `codex-cli` or `codex-app` based on
 * `session_meta.payload.source` and `session_meta.payload.originator`, preventing
 * duplicate reporting across CLI and App surfaces.
 */
export class CodexHarnessAdapter implements HarnessAdapter {
  readonly id = CODEX_HARNESS_ID
  readonly aliases = CODEX_HARNESS_ALIASES
  readonly displayName = 'Codex (CLI & App)'
  readonly description = 'OpenAI Codex CLI, Desktop App & IDE (TokTaken plugin)'
  readonly supportedEvents = CODEX_HOOK_EVENTS
  readonly defaultHookStdout: Record<string, unknown> = {}

  private readonly windows: boolean
  private readonly codexHome: string
  private readonly binaryName: string | null
  private windowsBinary?: Promise<string | null>
  private cachedVersion: string | undefined

  constructor(options: CodexAdapterOptions = {}) {
    this.windows = (options.platform ?? process.platform) === 'win32'
    const envDir = options.homeDir ? undefined : process.env.CODEX_HOME?.trim()
    this.codexHome = path.resolve(
      options.codexHome ?? (envDir || path.join(options.homeDir ?? os.homedir(), '.codex'))
    )
    const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
    const useBundled = (options.platform ?? process.platform) === 'darwin' && existsSync(bundled)
    this.binaryName =
      options.binaryName === undefined ? (useBundled ? bundled : 'codex') : options.binaryName
  }

  getCodexHome(targetDir?: string): string {
    return targetDir ? path.resolve(targetDir) : this.codexHome
  }

  /** Share one executable across status and hook review, including the post-write check. */
  async resolveBinary(): Promise<string | null> {
    if (!this.windows || this.binaryName !== 'codex') return this.binaryName
    return (this.windowsBinary ??= findWindowsCodex())
  }

  getHooksConfigPath(targetDir?: string): string {
    return path.join(this.getCodexHome(targetDir), 'hooks.json')
  }

  getRunnerPath(targetDir?: string): string {
    const filename = this.windows ? CODEX_WINDOWS_RUNNER_FILENAME : CODEX_RUNNER_FILENAME
    return path.join(this.getCodexHome(targetDir), 'hooks', filename)
  }

  getDefaultSessionsDir(): string {
    return path.join(this.codexHome, 'sessions')
  }

  getHookEntries(nodePath: string, targetDir?: string, runnerPath = this.getRunnerPath(targetDir)) {
    return CODEX_HOOK_EVENTS.map((event) => ({
      event,
      command: this.windows
        ? windowsHookCommand(nodePath, runnerPath, event)
        : `${shellQuote(runnerPath)} ${event}`,
      timeoutSeconds: event === 'SessionEnd' ? 3 : HOOK_TIMEOUT_SECONDS,
    }))
  }

  buildRunner(options: HarnessInstallOptions): string {
    const version = resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)
    return this.windows
      ? buildWindowsRunner(options.cliEntryPath, version, this.id)
      : buildCodexRunnerScript(options.nodePath, options.cliEntryPath, this.id, version)
  }

  async getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo> {
    const codexHome = this.getCodexHome(options?.targetDir)
    const hooksPath = this.getHooksConfigPath(options?.targetDir)
    const runnerPath = this.getRunnerPath(options?.targetDir)
    const dataPath = options?.dataDir ? path.resolve(options.dataDir) : this.getDefaultSessionsDir()
    const bundledPluginVersion = resolvePluginVersion(
      options?.expectedPluginVersion,
      ADAPTER_PLUGIN_VERSION
    )
    const binary = await this.resolveBinary()
    const version = await this.detectBinaryVersion(binary)
    const details: string[] = []
    let hookRuntime: HarnessStatusInfo['hookRuntime']
    if (version) details.push(`binary=codex v${version}`)
    details.push(`dataDir=${dataPath}${existsSync(dataPath) ? '' : ' (not found)'}`)

    let events: string[] = []
    let legacy = false
    try {
      const { config } = await readHooksConfigFile(hooksPath)
      events = listInstalledTokTakenCodexEvents(config)
      legacy =
        this.windows && listInstalledTokTakenCodexEvents(config, CODEX_RUNNER_FILENAME).length > 0
    } catch (error) {
      details.push(
        `hooks.json unreadable: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    let installedPath = legacy ? path.join(codexHome, 'hooks', CODEX_RUNNER_FILENAME) : runnerPath
    let installPath = hooksPath
    if (existsSync(pluginRoot(codexHome))) {
      try {
        const plugin = await pluginPaths(this, codexHome)
        const { summary } = await plugin.read()
        if (summary.installed) {
          const current = await plugin.current()
          installPath = current.hooksPath
          installedPath = current.runner
          events = [...CODEX_HOOK_EVENTS]
          details.push(summary.enabled ? 'Codex plugin installed' : 'Codex plugin disabled')
        }
      } catch (error) {
        details.push(`Unable to read Codex plugin: ${String(error)}`)
      }
    }
    const runnerExists = existsSync(installedPath)
    const installed = events.length > 0 && runnerExists
    details.push(
      installed
        ? `hooks installed (${events.join(', ')})`
        : events.length > 0
          ? 'hooks registered but runner script missing (re-run install)'
          : 'hooks not installed'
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
      const runnerContent = await readFile(installedPath, 'utf8').catch(() => '')
      hookRuntime = identifyHookRuntime(runnerContent)
      const installedVersion = extractPluginVersionFromContent(runnerContent)
      const versionEval = evaluatePluginVersionStatus(installedVersion, bundledPluginVersion)
      if (legacy) {
        versionEval.pluginUpdateAvailable = true
        details.push('Unix shell hooks require migration on Windows (run toktaken update codex)')
      } else {
        details.push(formatPluginVersionDetail(versionEval))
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
      detected: Boolean(version) || existsSync(codexHome),
      installed,
      ...(version ? { version } : {}),
      ...versionMeta,
      hookRuntime,
      installPath,
      dataPath,
      details,
    }
  }

  async install(options: HarnessInstallOptions): Promise<HarnessInstallResult> {
    const hooksPath = this.getHooksConfigPath(options.targetDir)
    const runnerPath = this.getRunnerPath(options.targetDir)
    // Read existing hooks.json first so invalid JSON aborts before writing anything.
    const { config } = await readHooksConfigFile(hooksPath)

    const home = this.getCodexHome(options.targetDir)
    if (await this.detectBinaryVersion(await this.resolveBinary())) {
      await mkdir(home, { recursive: true, mode: 0o700 })
      const pruned = pruneTokTakenCodexHooks(config)
      if (pruned.removed) {
        const entries = this.getHookEntries(options.nodePath, home)
        const result = await codexRequest<{
          data: {
            hooks: {
              source: string
              sourcePath: string
              command: string
              eventName: string
              enabled: boolean
              timeoutSec: number
              matcher: string | null
              async: boolean
            }[]
          }[]
        }>(this, 'hooks/list', { cwds: [home] }, home)
        const sourcePath = await realpath(hooksPath)
        const owned = result.data[0]?.hooks.filter(
          (hook) =>
            hook.source === 'user' &&
            hook.sourcePath === sourcePath &&
            hook.enabled &&
            hook.matcher === null &&
            !hook.async &&
            entries.some(
              (e) =>
                e.command === hook.command &&
                e.timeoutSeconds === hook.timeoutSec &&
                e.event.toLowerCase() === hook.eventName.toLowerCase()
            )
        )
        const old = await readFile(runnerPath, 'utf8').catch(() => '')
        if (
          owned?.length !== pruned.removed ||
          !old.includes('Managed by TokTaken harness reporter (codex).')
        ) {
          throw new Error('旧版 Codex 钩子已禁用或无法核实，请手动检查后再迁移。')
        }
      }
      const plugin = await pluginPaths(this, home)
      const targetPath = await plugin.install(
        options.nodePath,
        this.buildRunner(options),
        resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)
      )
      if (pruned.removed) {
        const latest = await readHooksConfigFile(hooksPath)
        if (JSON.stringify(latest.config) !== JSON.stringify(config))
          throw new Error('Codex hooks changed during migration')
        await writeHooksConfigFile(hooksPath, pruned.config)
        await rm(runnerPath, { force: true })
      }
      return {
        harness: this.id,
        installed: true,
        targetPath,
        details: [`Installed TokTaken plugin for Codex CLI & App: ${targetPath}`],
      }
    }
    if (existsSync(pluginRoot(home)))
      throw new Error('Codex unavailable, cannot update existing plugin')

    await mkdir(path.dirname(runnerPath), { recursive: true, mode: 0o755 })
    await writeFile(runnerPath, this.buildRunner(options), { encoding: 'utf8', mode: 0o755 })
    if (!this.windows) await chmod(runnerPath, 0o755)

    const merged = mergeTokTakenCodexHooks(
      config,
      this.getHookEntries(options.nodePath, options.targetDir)
    )
    if (merged.changed) {
      await writeHooksConfigFile(hooksPath, merged.config)
    }

    if (this.windows) {
      await this.removeLegacyRunner(runnerPath)
    }

    const details = [
      `Wrote fail-open hook runner: ${runnerPath}`,
      merged.changed
        ? `Registered ${CODEX_HOOK_EVENTS.join(', ')} hooks in ${hooksPath}`
        : `Hooks already up to date in ${hooksPath}`,
      'Automatically tags turns as codex-cli or codex-app from session metadata',
    ]

    return {
      harness: this.id,
      installed: true,
      targetPath: hooksPath,
      warnings: ['Codex 不可用，仅注册旧版钩子。请安装 Codex 后重新运行 setup。'],
      details,
    }
  }

  private async removeLegacyRunner(runnerPath: string): Promise<boolean> {
    const legacyPath = path.join(path.dirname(runnerPath), CODEX_RUNNER_FILENAME)
    const content = await readFile(legacyPath, 'utf8').catch(() => '')
    if (!content.includes('# Managed by TokTaken harness reporter (codex).')) return false
    await rm(legacyPath, { force: true })
    return true
  }

  async uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult> {
    const hooksPath = this.getHooksConfigPath(options?.targetDir)
    const runnerPath = this.getRunnerPath(options?.targetDir)
    const details: string[] = []

    const home = this.getCodexHome(options?.targetDir)
    if (existsSync(pluginRoot(home))) {
      const plugin = await pluginPaths(this, home)
      await plugin.uninstall()
      return {
        harness: this.id,
        removed: true,
        targetPath: plugin.root,
        details: ['Removed TokTaken Codex plugin and local marketplace'],
      }
    }
    const { config, existed } = await readHooksConfigFile(hooksPath)
    const pruned = existed ? pruneTokTakenCodexHooks(config) : { config, removed: 0 }
    if (pruned.removed > 0) {
      await writeHooksConfigFile(hooksPath, pruned.config)
      details.push(
        `Removed ${pruned.removed} TokTaken hook entr${pruned.removed === 1 ? 'y' : 'ies'} from ${hooksPath}`
      )
    } else {
      details.push(`No TokTaken hooks found in ${hooksPath}`)
    }

    const legacyRemoved = this.windows && (await this.removeLegacyRunner(runnerPath))
    const runnerExisted = existsSync(runnerPath)
    if (runnerExisted) {
      await rm(runnerPath, { force: true })
      details.push(`Removed hook runner: ${runnerPath}`)
    }

    return {
      harness: this.id,
      removed: pruned.removed > 0 || runnerExisted || legacyRemoved,
      targetPath: hooksPath,
      details,
    }
  }

  async handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput> {
    // Codex Stop/SubagentStop/SessionEnd hooks treat `{}` as no-op allow.
    const stdoutJson: Record<string, unknown> = {}
    try {
      const payload = parseHookStdin(ctx.rawStdin)
      if (!payload) {
        ctx.logger.debug('Codex hook invoked with empty or invalid stdin', { event: ctx.event })
        return { turns: [], stdoutJson }
      }

      const event = payload.hook_event_name?.trim() || ctx.event
      const isSubagentHook = event === 'SubagentStop'
      const rawTranscriptPath =
        (isSubagentHook ? payload.agent_transcript_path?.trim() : undefined) ||
        payload.transcript_path?.trim()
      const sessionId = payload.session_id?.trim()
      const compressedCandidate =
        rawTranscriptPath && !isCompressedRolloutPath(rawTranscriptPath)
          ? `${rawTranscriptPath}.zst`
          : undefined
      const transcriptPath =
        rawTranscriptPath && existsSync(rawTranscriptPath)
          ? rawTranscriptPath
          : compressedCandidate && existsSync(compressedCandidate)
            ? compressedCandidate
            : sessionId
              ? await this.findRolloutBySessionId(sessionId)
              : undefined

      if (!transcriptPath || !existsSync(transcriptPath)) {
        ctx.logger.debug('Codex rollout transcript not found for hook invocation', {
          event,
          sessionId,
          rawTranscriptPath,
        })
        return { turns: [], stdoutJson }
      }

      if (event === 'PostToolUse') {
        return await this.handleRealtimePulse(ctx, payload, transcriptPath, sessionId)
      }

      const lines = await parseRolloutFile(transcriptPath)
      if (lines.length === 0) {
        return { turns: [], stdoutJson }
      }

      const fallbackSessionId = extractSessionIdQuick(lines) ?? inferSessionIdFromFilename(transcriptPath)
      const cursorKey = fallbackSessionId
      const [cursor, version] = await Promise.all([
        ctx.cursorStore.getSession(this.id, cursorKey),
        this.detectBinaryVersion(),
      ])

      const extracted = extractTurnsFromRollout(lines, {
        fallbackSessionId,
        ...(version ? { fallbackHarnessVersion: version } : {}),
        ...(payload.cwd?.trim() ? { fallbackCwd: payload.cwd.trim() } : {}),
        ...(payload.model?.trim() ? { fallbackModel: payload.model.trim() } : {}),
        ...(cursor ? { afterLineIndex: cursor.lastStepIndex } : {}),
        ...(isSubagentHook && payload.agent_type?.trim()
          ? { subagentRole: payload.agent_type.trim() }
          : {}),
        ...(isSubagentHook && sessionId && payload.turn_id?.trim()
          ? { parentTurnId: `${sessionId}:${payload.turn_id.trim()}` }
          : {}),
        finalizeLastTurn: true,
      })

      const cursorUpdates: SessionCursor[] = []
      if (extracted.highestReportedLineIndex !== null) {
        const lastTurn = extracted.turns[extracted.turns.length - 1]
        cursorUpdates.push({
          sessionId: extracted.meta.sessionId ?? cursorKey,
          lastStepIndex: extracted.highestReportedLineIndex,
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
      ctx.logger.warn('Codex hook processing failed (failed open)', {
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
    const roots = options.dataDir
      ? [path.resolve(options.dataDir)]
      : [this.getDefaultSessionsDir(), path.join(this.codexHome, 'archived_sessions')].filter(
          (dir) => existsSync(dir)
        )

    if (roots.length === 0) {
      return
    }

    const now = new Date()
    const version = await this.detectBinaryVersion()
    const seenSessions = new Set<string>()
    let turnsFound = 0

    const files = await discoverRolloutFiles(roots)
    const totalFiles = files.length
    if (totalFiles > 0) {
      options.onProgress?.({ completed: 0, total: totalFiles, turnsFound: 0 })
    }

    const reads = orderedMap(files, options.concurrency, async (filePath) => {
      const inferredId = inferSessionIdFromFilename(filePath)
      if (options.sessionId && inferredId !== options.sessionId) return undefined

      const fileStat = await stat(filePath).catch(() => null)
      if (!fileStat) return undefined
      // On Windows an open rollout may retain an old mtime until its last handle closes.
      if (!this.windows && options.since && fileStat.mtime < options.since) return undefined

      const scan = await options.scanState?.inspect(filePath)
      if (scan?.mode === 'skip') {
        const known = scan.previous?.cursors[0]?.sessionId
        return known ? { sessionId: known, scan, lines: null, filePath } : undefined
      }
      const lines = await parseRolloutFile(filePath)
      if (lines.length === 0) return undefined

      let lastActivity = fileStat.mtimeMs
      for (let i = lines.length - 1; i >= 0; i--) {
        const timestamp = Date.parse(lines[i]!.entry.timestamp ?? '')
        if (!Number.isFinite(timestamp)) continue
        lastActivity = Math.max(lastActivity, timestamp)
        break
      }
      if (options.since && lastActivity < options.since.getTime()) return undefined

      const prelimSessionId = extractSessionIdQuick(lines) ?? inferredId
      if (options.sessionId && prelimSessionId !== options.sessionId) return undefined
      return { sessionId: prelimSessionId, scan, lines, filePath }
    })
    let completed = 0
    for await (const item of reads) {
      try {
        // Deduplicate in discovery order even if a later read finishes first.
        if (!item || seenSessions.has(item.sessionId)) continue
        seenSessions.add(item.sessionId)
        const { sessionId: prelimSessionId, scan, lines, filePath } = item
        if (!lines) {
          yield sessionBatch(options.since)
          continue
        }
        const cursorUpdates: SessionCursor[] = []
        const cursor = options.includeReported
          ? null
          : await (scan?.cursor(prelimSessionId) ??
              deps.cursorStore.getSession(this.id, prelimSessionId))

        const extracted = extractTurnsFromRollout(lines, {
          fallbackSessionId: prelimSessionId,
          ...(version ? { fallbackHarnessVersion: version } : {}),
          ...(cursor ? { afterLineIndex: cursor.lastStepIndex } : {}),
          finalizeLastTurn: isCompressedRolloutPath(filePath),
        })

        const filteredTurns = options.since
          ? extracted.turns.filter((turn) => Date.parse(turn.endedAt) >= options.since!.getTime())
          : extracted.turns
        if (extracted.highestReportedLineIndex !== null) {
          const lastTurn = extracted.turns[extracted.turns.length - 1]
          cursorUpdates.push({
            sessionId: extracted.meta.sessionId ?? prelimSessionId,
            lastStepIndex: extracted.highestReportedLineIndex,
            ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
            updatedAt: now.toISOString(),
          })
        }
        await scan?.stage(
          [
            {
              sessionId: prelimSessionId,
              cursor,
              update: extracted.turns.length ? cursorUpdates.at(-1) : undefined,
            },
          ],
          extracted.pendingTurns > 0
        )
        turnsFound += filteredTurns.length
        yield sessionBatch(options.since, filteredTurns, cursorUpdates)
      } finally {
        options.onProgress?.({ completed: ++completed, total: totalFiles, turnsFound })
      }
    }
  }

  private async handleRealtimePulse(
    ctx: HarnessHookContext,
    payload: CodexHookStdin,
    transcriptPath: string,
    explicitSessionId: string | undefined
  ): Promise<HarnessHookOutput> {
    const stdoutJson: Record<string, unknown> = {}
    if (isCompressedRolloutPath(transcriptPath)) {
      return { turns: [], stdoutJson }
    }
    const cursorKey = explicitSessionId || inferSessionIdFromFilename(transcriptPath)
    const existingCursor = ctx.realtimeCursorStore
      ? await ctx.realtimeCursorStore.get(this.id, cursorKey)
      : null

    const { lines, nextByteOffset } = await readIncrementalJsonlLines(
      transcriptPath,
      existingCursor
    )

    let resolvedSessionId =
      (typeof existingCursor?.meta?.sessionId === 'string' && existingCursor.meta.sessionId
        ? existingCursor.meta.sessionId
        : undefined) ||
      inferSessionIdFromFilename(transcriptPath)
    let resolvedHarness =
      typeof existingCursor?.meta?.harness === 'string' && existingCursor.meta.harness
        ? existingCursor.meta.harness
        : ''
    let resolvedCwd =
      payload.cwd?.trim() ||
      (typeof existingCursor?.meta?.cwd === 'string' && existingCursor.meta.cwd
        ? existingCursor.meta.cwd
        : undefined)
    let latestModel =
      payload.model?.trim() ||
      (typeof existingCursor?.meta?.lastModel === 'string' && existingCursor.meta.lastModel
        ? existingCursor.meta.lastModel
        : undefined)
    // If starting from a non-zero offset without cached session metadata, peek at line 0 (`session_meta`).
    if (!resolvedHarness && (existingCursor?.byteOffset ?? 0) > 0) {
      const headerLine = await readFirstJsonlLine(transcriptPath)
      if (headerLine) {
        try {
          const parsedHeader = JSON.parse(headerLine) as CodexRolloutEntry
          if (parsedHeader.type === 'session_meta' && parsedHeader.payload) {
            const metaPayload = parsedHeader.payload as CodexSessionMetaPayload
            resolvedHarness = classifyCodexHarness(metaPayload.source, metaPayload.originator)
            const metaSid =
              (typeof metaPayload.id === 'string' && metaPayload.id.trim()) ||
              (typeof metaPayload.session_id === 'string' && metaPayload.session_id.trim())
            if (metaSid) resolvedSessionId = metaSid
            if (!resolvedCwd && typeof metaPayload.cwd === 'string' && metaPayload.cwd.trim()) {
              resolvedCwd = metaPayload.cwd.trim()
            }
            if (!latestModel && typeof metaPayload.model === 'string' && metaPayload.model.trim()) {
              latestModel = metaPayload.model.trim()
            }
          }
        } catch {
          // Ignore malformed header line.
        }
      }
    }

    const parsedEntries: CodexRolloutEntry[] = []
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as CodexRolloutEntry
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          parsedEntries.push(entry)
        }
      } catch {
        // Ignore malformed JSONL line.
      }
    }

    const itemsById = new Map<string, TelemetryRealtimeRequestItem>()

    for (const entry of parsedEntries) {
      if (entry.type === 'session_meta' && entry.payload) {
        const metaPayload = entry.payload as CodexSessionMetaPayload
        resolvedHarness = classifyCodexHarness(metaPayload.source, metaPayload.originator)
        const metaSid =
          (typeof metaPayload.id === 'string' && metaPayload.id.trim()) ||
          (typeof metaPayload.session_id === 'string' && metaPayload.session_id.trim())
        if (metaSid) resolvedSessionId = metaSid
        if (typeof metaPayload.cwd === 'string' && metaPayload.cwd.trim()) {
          resolvedCwd = metaPayload.cwd.trim()
        }
        if (typeof metaPayload.model === 'string' && metaPayload.model.trim()) {
          latestModel = metaPayload.model.trim()
        }
        continue
      }

      if (entry.type === 'turn_context' && entry.payload) {
        const tc = entry.payload as CodexTurnContextPayload
        const model =
          (typeof tc.model === 'string' && tc.model.trim() ? tc.model.trim() : undefined) ||
          (typeof tc.collaboration_mode?.settings?.model === 'string' &&
          tc.collaboration_mode.settings.model.trim()
            ? tc.collaboration_mode.settings.model.trim()
            : undefined)
        if (model) latestModel = model
        if (typeof tc.cwd === 'string' && tc.cwd.trim()) {
          resolvedCwd = tc.cwd.trim()
        }
        continue
      }

      if (entry.type === 'token_usage_record' && entry.payload) {
        const rec = entry.payload as CodexTokenUsageRecordPayload
        if (!rec.usage || !hasPositiveCodexTokens(rec.usage)) continue
        const mapped = mapCodexUsage(rec.usage)
        const total =
          mapped.inputTokens +
          mapped.outputTokens +
          (mapped.cacheReadTokens ?? 0) +
          (mapped.cacheWriteTokens ?? 0)
        if (total <= 0) continue

        const rawModel =
          (typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : undefined) ||
          latestModel ||
          'unknown'
        if (rawModel !== 'unknown') latestModel = rawModel
        const normalizedModel = normalizeModelIdentifier(rawModel)
        const responseId =
          typeof rec.response_id === 'string' && rec.response_id.trim()
            ? rec.response_id.trim()
            : undefined
        if (!responseId) continue
        const requestId = `${resolvedSessionId}:${responseId}`
        const occurredAt = toValidIsoTimestamp(entry.timestamp) ?? ctx.now.toISOString()

        itemsById.set(requestId, {
          requestId,
          model: normalizedModel.model,
          inputTokens: mapped.inputTokens,
          outputTokens: mapped.outputTokens,
          ...(mapped.cacheReadTokens && mapped.cacheReadTokens > 0
            ? { cacheReadTokens: mapped.cacheReadTokens }
            : {}),
          ...(mapped.cacheWriteTokens && mapped.cacheWriteTokens > 0
            ? { cacheWriteTokens: mapped.cacheWriteTokens }
            : {}),
          occurredAt,
        })
        continue
      }

      // token_count may later be superseded by explicit records. Only history can decide.
    }

    const effectiveHarness = resolvedHarness || CODEX_CLI_HARNESS_ID
    const projectKey = resolvedCwd ? resolveProjectKey(undefined, resolvedCwd) : undefined
    const allItems = Array.from(itemsById.values())
    const realtime: LocalPulse[] = []
    for (let i = 0; i < allItems.length; i += REALTIME_MAX_REQUESTS_PER_BATCH) {
      realtime.push({
        sessionId: resolvedSessionId,
        harness: effectiveHarness,
        ...(projectKey ? { projectKey } : {}),
        requests: allItems.slice(i, i + REALTIME_MAX_REQUESTS_PER_BATCH),
      })
    }

    const nextMeta: Record<string, string | number | boolean> = {
      sessionId: resolvedSessionId,
      harness: effectiveHarness,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(latestModel ? { lastModel: latestModel } : {}),
    }

    const realtimeCursorUpdates: RealtimeFileCursor[] = []
    if (
      !existingCursor ||
      nextByteOffset !== existingCursor.byteOffset ||
      JSON.stringify(existingCursor.meta ?? {}) !== JSON.stringify(nextMeta)
    ) {
      realtimeCursorUpdates.push({
        key: cursorKey,
        byteOffset: nextByteOffset,
        updatedAt: ctx.now.toISOString(),
        meta: nextMeta,
      })
    }

    return {
      turns: [],
      stdoutJson,
      ...(realtime.length > 0 ? { realtime } : {}),
      ...(realtimeCursorUpdates.length > 0 ? { realtimeCursorUpdates } : {}),
    }
  }

  private async findRolloutBySessionId(sessionId: string): Promise<string | undefined> {
    const roots = [
      this.getDefaultSessionsDir(),
      path.join(this.codexHome, 'archived_sessions'),
    ].filter((dir) => existsSync(dir))
    if (roots.length === 0) return undefined
    const files = await discoverRolloutFiles(roots)
    return (
      files.find((filePath) => inferSessionIdFromFilename(filePath) === sessionId) ??
      files.find((filePath) => path.basename(filePath).includes(sessionId))
    )
  }

  // Reporting hooks have short deadlines. Never start PowerShell just to get a fallback version.
  private async detectBinaryVersion(binaryName = this.binaryName): Promise<string | undefined> {
    if (this.cachedVersion) return this.cachedVersion
    if (!binaryName) return undefined
    try {
      const { stdout } = await execFileAsync(binaryName, ['--version'], {
        timeout: 2_000,
        windowsHide: true,
        env: { ...process.env, CODEX_HOME: this.codexHome },
      })
      const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(stdout.trim())
      this.cachedVersion = match?.[0] ?? stdout.trim().split(/\s+/).pop() ?? ''
    } catch {
      return undefined
    }
    return this.cachedVersion || undefined
  }
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): CodexHarnessAdapter {
  return new CodexHarnessAdapter(options)
}

function parseHookStdin(raw: string): CodexHookStdin | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as CodexHookStdin)
      : null
  } catch {
    return null
  }
}

function compareRolloutPaths(a: string, b: string): number {
  const aCompressed = isCompressedRolloutPath(a) ? 1 : 0
  const bCompressed = isCompressedRolloutPath(b) ? 1 : 0
  if (aCompressed !== bCompressed) {
    return aCompressed - bCompressed
  }
  return a < b ? -1 : a > b ? 1 : 0
}

async function walkRolloutFiles(rootDir: string): Promise<string[]> {
  const out: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile() && isRolloutFilePath(entry.name)) {
        out.push(fullPath)
      }
    }
  }
  out.sort(compareRolloutPaths)
  return out
}

async function discoverRolloutFiles(roots: readonly string[]): Promise<string[]> {
  const perRoot = await Promise.all(
    roots.map(async (root, rootIndex) => {
      const files = await walkRolloutFiles(root)
      return files.map((filePath) => ({
        filePath,
        rootIndex,
        compressed: isCompressedRolloutPath(filePath) ? 1 : 0,
      }))
    })
  )
  return perRoot
    .flat()
    .sort((a, b) => {
      if (a.compressed !== b.compressed) return a.compressed - b.compressed
      if (a.rootIndex !== b.rootIndex) return a.rootIndex - b.rootIndex
      return a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0
    })
    .map((item) => item.filePath)
}

export function inferSessionIdFromFilename(filePath: string): string {
  const base = path
    .basename(filePath)
    .replace(/\.jsonl(?:\.zst)?$/i, '')
    .replace(/\.zst$/i, '')
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)
  return uuidMatch?.[1] ?? base
}

function extractSessionIdQuick(
  lines: readonly { entry: { type?: string; payload?: Record<string, unknown> } }[]
): string | undefined {
  for (const { entry } of lines.slice(0, 5)) {
    if (entry.type === 'session_meta' && entry.payload) {
      const id = entry.payload.id ?? entry.payload.session_id
      if (typeof id === 'string' && id.trim()) return id.trim()
    }
  }
  return undefined
}

async function readFirstJsonlLine(filePath: string): Promise<string | null> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(8192)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    if (bytesRead <= 0) return null
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const nl = text.indexOf('\n')
    const line = (nl >= 0 ? text.slice(0, nl) : text).trim()
    return line || null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function hasPositiveCodexTokens(usage: CodexTokenUsage): boolean {
  return (
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0 ||
    (usage.cached_input_tokens ?? 0) > 0 ||
    (usage.cache_write_input_tokens ?? 0) > 0 ||
    (usage.total_tokens ?? 0) > 0
  )
}

/**
 * Fail-open hook runner for Codex (`Stop`, `SubagentStop`, `SessionEnd`, `PostToolUse`).
 * Always drains stdin, discards reporter output, prints `{}` and exits 0.
 * `PostToolUse` applies a 3-second cooldown and dispatches asynchronously in the background.
 */
export function buildCodexRunnerScript(
  nodePath: string,
  cliEntryPath: string,
  harnessId: string,
  pluginVersion = ADAPTER_PLUGIN_VERSION
): string {
  const quotedNode = shellQuote(nodePath)
  const quotedCli = shellQuote(cliEntryPath)
  const quotedHarness = shellQuote(harnessId)
  const versionHeader = formatShellPluginVersionHeader(pluginVersion)
  return `#!/usr/bin/env sh
${versionHeader}
# Managed by TokTaken harness reporter (${harnessId}). Do not edit; re-run \`toktaken install ${harnessId}\`.
EVENT="\${1:-Stop}"
PAYLOAD="$(cat 2>/dev/null || true)"
if [ "$EVENT" = "PostToolUse" ]; then
  printf '{}\\n'
  if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
    STAMP_FILE="\${TOKTAKEN_PULSE_STAMP_FILE:-\${TMPDIR:-/tmp}/toktaken-${harnessId}-pulse-$(id -u 2>/dev/null || echo 0).ts}"
    NOW="$(date +%s 2>/dev/null || echo 0)"
    LAST="0"
    if [ -f "$STAMP_FILE" ]; then
      read -r LAST < "$STAMP_FILE" 2>/dev/null || LAST="0"
    fi
    case "$LAST" in ''|*[!0-9]*) LAST="0" ;; esac
    if [ "$NOW" -le 0 ] || [ "$NOW" -lt "$LAST" ] || [ $((NOW - LAST)) -ge 3 ]; then
      printf '%s\\n' "$NOW" > "$STAMP_FILE" 2>/dev/null || true
      (printf '%s' "$PAYLOAD" | ${quotedNode} ${quotedCli} hook ${quotedHarness} "$EVENT" >/dev/null 2>&1 || true) </dev/null >/dev/null 2>&1 &
    fi
  fi
  exit 0
fi
if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
  printf '%s' "$PAYLOAD" | ${quotedNode} ${quotedCli} hook ${quotedHarness} "$EVENT" >/dev/null 2>&1 || true
fi
printf '{}\\n'
exit 0
`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}
