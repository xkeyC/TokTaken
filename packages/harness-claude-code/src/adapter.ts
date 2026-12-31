import type { LocalPulse } from '@toktaken/harness-core/hook'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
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
  type TranscriptAnchor,
} from '@toktaken/harness-core/hook'
import {
  REALTIME_MAX_REQUESTS_PER_BATCH,
  type TelemetryRealtimeRequestItem,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import {
  listInstalledTokTakenEvents,
  mergeTokTakenHooks,
  pruneTokTakenHooks,
  readSettingsFile,
  writeSettingsFile,
} from './settings.js'
import {
  extractTurnsFromTranscript,
  mapClaudeUsage,
  parseTranscriptFile,
  readTranscriptWindow,
  type TranscriptLine,
} from './transcript-parser.js'
import {
  CLAUDE_CODE_HARNESS_ID,
  CLAUDE_CODE_HOOK_EVENTS,
  CLAUDE_CODE_RUNNER_FILENAME,
  type ClaudeCodeHookStdin,
  type ClaudeCodeTranscriptEntry,
} from './types.js'

const execFileAsync = promisify(execFile)
const ADAPTER_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)
const HOOK_TIMEOUT_SECONDS = 15

export interface ClaudeCodeAdapterOptions {
  homeDir?: string
  /** Claude Code config dir override (defaults to $CLAUDE_CONFIG_DIR or ~/.claude). */
  claudeConfigDir?: string
  /** Binary used for version detection; null disables detection. */
  binaryName?: string | null
}

interface ProcessOptions {
  previous?: TranscriptAnchor
  sessionId: string
  cursorKey: string
  kind: 'main' | 'subagent'
  agentId?: string
  subagentRole?: string
  parentTurnId?: string
  finalize: boolean
  cursor: SessionCursor | null
  fallbackCwd?: string
  fallbackVersion?: string
  now: Date
}

interface ProcessResult {
  anchorLine?: number
  pending?: boolean
  turns: TelemetryTurnIngestInput[]
  cursorUpdate?: SessionCursor
  agentTurnLinks: Map<string, string>
  latestTurnId: string | undefined
  cwd?: string
  version?: string
}

interface SubagentFile {
  agentId: string
  filePath: string
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly id = CLAUDE_CODE_HARNESS_ID
  readonly displayName = 'Claude Code'
  readonly description = "Anthropic's Claude Code CLI (settings.json Stop/SubagentStop hooks)"
  readonly supportedEvents = CLAUDE_CODE_HOOK_EVENTS
  readonly defaultHookStdout: Record<string, unknown> = {}

  private readonly claudeDir: string
  private readonly binaryName: string | null
  private cachedVersion: string | undefined

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    const envDir = options.homeDir ? undefined : process.env.CLAUDE_CONFIG_DIR?.trim()
    this.claudeDir = path.resolve(
      options.claudeConfigDir ?? (envDir || path.join(options.homeDir ?? os.homedir(), '.claude'))
    )
    this.binaryName = options.binaryName === undefined ? 'claude' : options.binaryName
  }

  getClaudeDir(targetDir?: string): string {
    return targetDir ? path.resolve(targetDir) : this.claudeDir
  }

  getSettingsPath(targetDir?: string): string {
    return path.join(this.getClaudeDir(targetDir), 'settings.json')
  }

  getRunnerPath(targetDir?: string): string {
    return path.join(this.getClaudeDir(targetDir), 'hooks', CLAUDE_CODE_RUNNER_FILENAME)
  }

  getDefaultProjectsDir(): string {
    return path.join(this.claudeDir, 'projects')
  }

  async getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo> {
    const claudeDir = this.getClaudeDir(options?.targetDir)
    const settingsPath = this.getSettingsPath(options?.targetDir)
    const runnerPath = this.getRunnerPath(options?.targetDir)
    const dataPath = options?.dataDir ? path.resolve(options.dataDir) : this.getDefaultProjectsDir()
    const bundledPluginVersion = resolvePluginVersion(
      options?.expectedPluginVersion,
      ADAPTER_PLUGIN_VERSION
    )
    const version = await this.detectBinaryVersion()
    const details: string[] = []
    let hookRuntime: HarnessStatusInfo['hookRuntime']
    if (version) details.push(`binary=claude v${version}`)
    details.push(`dataDir=${dataPath}${existsSync(dataPath) ? '' : ' (not found)'}`)

    let events: string[] = []
    try {
      const { settings } = await readSettingsFile(settingsPath)
      events = listInstalledTokTakenEvents(settings)
      if (settings.disableAllHooks === true) details.push('warning: disableAllHooks=true in settings')
    } catch (error) {
      details.push(`settings unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const runnerExists = existsSync(runnerPath)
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
      const runnerContent = await readFile(runnerPath, 'utf8').catch(() => '')
      hookRuntime = identifyHookRuntime(runnerContent)
      const installedVersion = extractPluginVersionFromContent(runnerContent)
      const versionEval = evaluatePluginVersionStatus(installedVersion, bundledPluginVersion)
      details.push(formatPluginVersionDetail(versionEval))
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
      detected: Boolean(version) || installed || existsSync(dataPath),
      configDirOnly: !version && !installed && !existsSync(dataPath) && existsSync(claudeDir),
      installed,
      ...(version ? { version } : {}),
      ...versionMeta,
      hookRuntime,
      installPath: settingsPath,
      dataPath,
      details,
    }
  }

  async install(options: HarnessInstallOptions): Promise<HarnessInstallResult> {
    const settingsPath = this.getSettingsPath(options.targetDir)
    const runnerPath = this.getRunnerPath(options.targetDir)
    const pluginVersion = resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)

    // Read first so an unparseable settings.json aborts before anything is written.
    const { settings } = await readSettingsFile(settingsPath)

    await mkdir(path.dirname(runnerPath), { recursive: true, mode: 0o755 })
    await writeFile(
      runnerPath,
      buildRunnerScript(options.nodePath, options.cliEntryPath, this.id, pluginVersion),
      {
        encoding: 'utf8',
        mode: 0o755,
      }
    )
    await chmod(runnerPath, 0o755)

    const merged = mergeTokTakenHooks(
      settings,
      CLAUDE_CODE_HOOK_EVENTS.map((event) => ({
        event,
        command: `${shellQuote(runnerPath)} ${event}`,
        timeoutSeconds: HOOK_TIMEOUT_SECONDS,
      }))
    )
    if (merged.changed) await writeSettingsFile(settingsPath, merged.settings)

    const details = [
      `Wrote fail-open hook runner: ${runnerPath}`,
      merged.changed
        ? `Registered ${CLAUDE_CODE_HOOK_EVENTS.join(', ')} hooks in ${settingsPath}`
        : `Hooks already up to date in ${settingsPath}`,
    ]
    const warnings: string[] = []
    if (settings.disableAllHooks === true) {
      warnings.push('settings.json has "disableAllHooks": true — Claude Code will not run hooks.')
    }
    return {
      harness: this.id,
      installed: true,
      targetPath: settingsPath,
      details,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult> {
    const settingsPath = this.getSettingsPath(options?.targetDir)
    const runnerPath = this.getRunnerPath(options?.targetDir)
    const details: string[] = []

    const { settings, existed } = await readSettingsFile(settingsPath)
    const pruned = existed ? pruneTokTakenHooks(settings) : { settings, removed: 0 }
    if (pruned.removed > 0) {
      await writeSettingsFile(settingsPath, pruned.settings)
      details.push(`Removed ${pruned.removed} TokTaken hook entr${pruned.removed === 1 ? 'y' : 'ies'} from ${settingsPath}`)
    } else {
      details.push(`No TokTaken hooks found in ${settingsPath}`)
    }

    const runnerExisted = existsSync(runnerPath)
    if (runnerExisted) {
      await rm(runnerPath, { force: true })
      details.push(`Removed hook runner: ${runnerPath}`)
    }

    return {
      harness: this.id,
      removed: pruned.removed > 0 || runnerExisted,
      targetPath: settingsPath,
      details,
    }
  }

  async handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput> {
    // Claude Code accepts an empty JSON object as "no decision"; never block or alter the agent.
    const stdoutJson: Record<string, unknown> = {}
    try {
      const payload = parseHookStdin(ctx.rawStdin)
      const sessionId = payload?.transcript_path
        ? path.basename(payload.transcript_path.trim(), '.jsonl')
        : payload?.session_id?.trim()
      const transcriptPath = payload?.transcript_path?.trim()
      if (!payload || !sessionId || !transcriptPath || !existsSync(transcriptPath)) {
        ctx.logger.debug('Claude Code hook without readable transcript', { event: ctx.event })
        return { turns: [], stdoutJson }
      }

      const event = payload.hook_event_name?.trim() || ctx.event
      const cwd = payload.cwd?.trim() || undefined

      if (event === 'PostToolUse') {
        return await this.handleRealtimePulse(ctx, sessionId, transcriptPath, cwd)
      }

      const turns: TelemetryTurnIngestInput[] = []
      const cursorUpdates: SessionCursor[] = []
      const collect = (result: ProcessResult): void => {
        turns.push(...result.turns)
        if (result.cursorUpdate) cursorUpdates.push(result.cursorUpdate)
      }

      const mainLines = await parseTranscriptFile(transcriptPath)
      const main = this.processLines(mainLines, {
        sessionId,
        cursorKey: sessionId,
        kind: 'main',
        finalize: event !== 'SubagentStop',
        cursor: await ctx.cursorStore.getSession(this.id, sessionId),
        ...(cwd ? { fallbackCwd: cwd } : {}),
        now: ctx.now,
      })
      collect(main)

      const sessionDir = path.join(path.dirname(transcriptPath), sessionId)
      const agentFiles = await listSubagentTranscripts(sessionDir)
      const target = event === 'SubagentStop' ? resolveTargetSubagent(payload, sessionDir) : undefined
      if (target && !agentFiles.some((file) => file.agentId === target.agentId)) {
        agentFiles.push(target)
      }

      for (const file of agentFiles) {
        const isTarget = target?.agentId === file.agentId
        const cursorKey = subagentCursorKey(sessionId, file.agentId)
        const cursor = await ctx.cursorStore.getSession(this.id, cursorKey)
        if (!isTarget && event !== 'SessionEnd' && (await isUnchangedSince(file.filePath, cursor))) {
          continue
        }
        const lines = await parseTranscriptFile(file.filePath)
        if (lines.length === 0) continue
        const parentTurnId =
          main.agentTurnLinks.get(file.agentId) ?? (isTarget ? main.latestTurnId : undefined)
        const role =
          (isTarget ? payload.agent_type?.trim() : undefined) || (await readAgentType(file.filePath))
        const subFallbackCwd = main.cwd ?? cwd
        collect(
          this.processLines(lines, {
            sessionId,
            cursorKey,
            kind: 'subagent',
            agentId: file.agentId,
            ...(role ? { subagentRole: role } : {}),
            ...(parentTurnId ? { parentTurnId } : {}),
            finalize: isTarget || event === 'SessionEnd',
            cursor,
            ...(subFallbackCwd ? { fallbackCwd: subFallbackCwd } : {}),
            ...(main.version ? { fallbackVersion: main.version } : {}),
            now: ctx.now,
          })
        )
      }

      return {
        turns,
        stdoutJson,
        ...(cursorUpdates.length > 0 ? { cursorUpdates } : {}),
      }
    } catch (error) {
      ctx.logger.warn('Claude Code hook processing failed (failed open)', {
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
    const root = options.dataDir ? path.resolve(options.dataDir) : this.getDefaultProjectsDir()
    if (!existsSync(root)) return

    const now = new Date()
    const collectFile = async (
      filePath: string,
      input: Omit<ProcessOptions, 'cursor' | 'finalize' | 'now'>
    ): Promise<ProcessResult | undefined> => {
      const companions = input.agentId ? [filePath.replace(/\.jsonl$/, '.meta.json')] : []
      const scan = await options.scanState?.inspect(filePath, companions)
      const saved = scan?.previous?.anchor
      if (scan?.mode === 'skip' && saved) {
        // Parent metadata is still needed when only a subagent file changed.
        return {
          turns: [],
          agentTurnLinks: new Map(saved.agentLinks),
          latestTurnId: undefined,
          ...(saved.cwd ? { cwd: saved.cwd } : {}),
          ...(saved.version ? { version: saved.version } : {}),
        }
      }
      const previous = scan?.mode === 'append' ? saved : undefined
      const window = await readTranscriptWindow(filePath, previous).catch(() => undefined)
      if (!window?.lines.length) return undefined
      if (options.scanState) options.scanState.stats.transcriptBytes += window.bytes
      const cursor = options.includeReported
        ? null
        : await (scan?.cursor(input.cursorKey) ??
            deps.cursorStore.getSession(this.id, input.cursorKey))
      const role = input.agentId ? await readAgentType(filePath) : undefined
      const result = this.processLines(window.lines, {
        ...input,
        cursor,
        now,
        finalize: false,
        ...(role ? { subagentRole: role } : {}),
        ...(previous ? { previous } : {}),
      })
      if (scan && result.anchorLine !== undefined) {
        const anchor = window.anchorAt(result.anchorLine)
        if (anchor) {
          await scan.stage(
            [
              {
                sessionId: input.cursorKey,
                cursor,
                update: result.turns.length ? result.cursorUpdate : undefined,
              },
            ],
            Boolean(result.pending),
            {
              ...anchor,
              agentLinks: [...result.agentTurnLinks],
              ...(result.cwd ? { cwd: result.cwd } : {}),
              ...(result.version ? { version: result.version } : {}),
            }
          )
        }
      }
      return result
    }

    const candidates: Array<{ projectPath: string; sessionId: string; filePath: string }> = []
    const sourceCounts = new Map<string, number>()
    const projectDirs = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue
      const projectPath = path.join(root, projectDir.name)
      const files = await readdir(projectPath, { withFileTypes: true }).catch(() => [])
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
        const sessionId = file.name.slice(0, -'.jsonl'.length)
        if (options.sessionId && sessionId !== options.sessionId) continue
        sourceCounts.set(sessionId, (sourceCounts.get(sessionId) ?? 0) + 1)
        candidates.push({
          projectPath,
          sessionId,
          filePath: path.join(projectPath, file.name),
        })
      }
    }

    const totalCandidates = candidates.length
    if (totalCandidates > 0) {
      options.onProgress?.({ completed: 0, total: totalCandidates, turnsFound: 0 })
    }

    const batches = orderedMap(
      candidates,
      options.concurrency,
      async ({ projectPath, sessionId, filePath }) => {
        const main = await collectFile(filePath, { sessionId, cursorKey: sessionId, kind: 'main' })
        const turns = main?.turns ?? []
        const updates = main?.cursorUpdate ? [main.cursorUpdate] : []
        // Agent cursors share the parent's session ACK. Keep the family in one batch.
        for (const agent of await listSubagentTranscripts(path.join(projectPath, sessionId))) {
          const parentTurnId = main?.agentTurnLinks.get(agent.agentId)
          const child = await collectFile(agent.filePath, {
            sessionId,
            cursorKey: subagentCursorKey(sessionId, agent.agentId),
            kind: 'subagent',
            agentId: agent.agentId,
            ...(parentTurnId ? { parentTurnId } : {}),
            ...(main?.cwd ? { fallbackCwd: main.cwd } : {}),
            ...(main?.version ? { fallbackVersion: main.version } : {}),
          })
          if (!child) continue
          for (const turn of child.turns) turns.push(turn)
          if (child.cursorUpdate) updates.push(child.cursorUpdate)
        }
        const filtered = options.since
          ? turns.filter((turn) => Date.parse(turn.endedAt) >= options.since!.getTime())
          : turns
        const batch = sessionBatch(options.since, filtered, updates)
        if (sourceCounts.get(sessionId)! > 1) batch.sharedCursors = true
        return batch
      }
    )
    let completed = 0
    let turnsFound = 0
    for await (const batch of batches) {
      turnsFound += batch.turns.length
      options.onProgress?.({ completed: ++completed, total: totalCandidates, turnsFound })
      yield batch
    }
  }

  private processLines(lines: readonly TranscriptLine[], options: ProcessOptions): ProcessResult {
    const meta = readTranscriptMeta(lines)
    const ownCwd = options.previous?.cwd ?? meta.cwd
    const ownVersion = options.previous?.version ?? meta.version
    const cwd = ownCwd ?? options.fallbackCwd
    const version = ownVersion ?? options.fallbackVersion
    const projectKey = cwd ? resolveProjectKey(undefined, cwd) : undefined
    const extracted = extractTurnsFromTranscript(lines, {
      sessionId: options.sessionId,
      harness: this.id,
      ...(version ? { harnessVersion: version } : {}),
      ...(projectKey ? { projectKey } : {}),
      ...(options.cursor ? { afterLineIndex: options.cursor.lastStepIndex } : {}),
      finalizeLastTurn: options.finalize,
      transcriptKind: options.kind,
      ...(options.agentId
        ? {
            agentId: options.agentId,
            turnIdPrefix: `${options.sessionId}:agent:${options.agentId}`,
          }
        : {}),
      ...(options.subagentRole ? { subagentRole: options.subagentRole } : {}),
      ...(options.parentTurnId ? { parentTurnId: options.parentTurnId } : {}),
      strictSessionId: options.kind === 'main',
    })

    const lastTurn = extracted.turns[extracted.turns.length - 1]
    const cursorUpdate: SessionCursor | undefined =
      extracted.highestReportedLineIndex !== null
        ? {
            sessionId: options.cursorKey,
            lastStepIndex: extracted.highestReportedLineIndex,
            ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
            updatedAt: options.now.toISOString(),
          }
        : undefined

    return {
      turns: extracted.turns,
      ...(cursorUpdate ? { cursorUpdate } : {}),
      agentTurnLinks: new Map([
        ...(options.previous?.agentLinks ?? []),
        ...extracted.agentTurnLinks,
      ]),
      pending: extracted.pendingTurns > 0,
      ...(extracted.anchorLine !== undefined ? { anchorLine: extracted.anchorLine } : {}),
      latestTurnId: extracted.latestTurnId,
      // A subagent can acquire its own metadata after inheriting parent defaults.
      ...(ownCwd ? { cwd: ownCwd } : {}),
      ...(ownVersion ? { version: ownVersion } : {}),
    }
  }

  private async handleRealtimePulse(
    ctx: HarnessHookContext,
    sessionId: string,
    transcriptPath: string,
    fallbackCwd: string | undefined
  ): Promise<HarnessHookOutput> {
    const stdoutJson: Record<string, unknown> = {}
    const itemsById = new Map<string, TelemetryRealtimeRequestItem>()
    const realtimeCursorUpdates: RealtimeFileCursor[] = []

    const mainCursor = ctx.realtimeCursorStore
      ? await ctx.realtimeCursorStore.get(this.id, sessionId)
      : null
    const mainDelta = await readIncrementalJsonlLines(transcriptPath, mainCursor)

    let resolvedCwd =
      fallbackCwd ||
      (typeof mainCursor?.meta?.cwd === 'string' && mainCursor.meta.cwd
        ? mainCursor.meta.cwd
        : undefined)

    const consumeLines = (
      rawLines: readonly string[],
      strictSession: boolean
    ): void => {
      for (const line of rawLines) {
        try {
          const entry = JSON.parse(line) as ClaudeCodeTranscriptEntry
          if (!resolvedCwd && typeof entry.cwd === 'string' && entry.cwd.trim()) {
            resolvedCwd = entry.cwd.trim()
          }
          if (strictSession && entry.sessionId && entry.sessionId !== sessionId) {
            continue
          }
          if (entry.type !== 'assistant' || !entry.message) {
            continue
          }
          if (entry.message.model === '<synthetic>' || entry.isApiErrorMessage) {
            continue
          }
          if (!entry.message.usage) {
            continue
          }

          const usage = mapClaudeUsage(entry.message.usage)
          const totalTokens =
            usage.inputTokens +
            usage.outputTokens +
            (usage.cacheReadTokens ?? 0) +
            (usage.cacheWriteTokens ?? 0)
          if (totalTokens <= 0) {
            continue
          }

          const normalized = normalizeModelIdentifier(entry.message.model ?? 'unknown')
          if (!entry.message.id?.trim()) continue
          const requestId = `${sessionId}:${entry.message.id}`
          const occurredAt =
            toValidIsoTimestamp(entry.timestamp) ?? ctx.now.toISOString()

          itemsById.set(requestId, {
            requestId,
            model: normalized.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            ...(usage.cacheReadTokens && usage.cacheReadTokens > 0
              ? { cacheReadTokens: usage.cacheReadTokens }
              : {}),
            ...(usage.cacheWriteTokens && usage.cacheWriteTokens > 0
              ? { cacheWriteTokens: usage.cacheWriteTokens }
              : {}),
            occurredAt,
          })
        } catch {
          // Skip malformed JSONL line.
        }
      }
    }

    consumeLines(mainDelta.lines, true)
    if (
      !mainCursor ||
      mainDelta.nextByteOffset !== mainCursor.byteOffset ||
      (resolvedCwd && mainCursor.meta?.cwd !== resolvedCwd)
    ) {
      realtimeCursorUpdates.push({
        key: sessionId,
        byteOffset: mainDelta.nextByteOffset,
        updatedAt: ctx.now.toISOString(),
        ...(resolvedCwd ? { meta: { cwd: resolvedCwd } } : {}),
      })
    }

    // Incrementally inspect recently modified subagent transcripts under `<sessionDir>/subagents/*.jsonl`.
    const sessionDir = path.join(path.dirname(transcriptPath), sessionId)
    const subagentFiles = await listSubagentTranscripts(sessionDir)
    const recentCutoffMs = ctx.now.getTime() - 35 * 60_000

    for (const subFile of subagentFiles) {
      const subStat = await stat(subFile.filePath).catch(() => null)
      if (!subStat) continue

      const subKey = subagentCursorKey(sessionId, subFile.agentId)
      const subCursor = ctx.realtimeCursorStore
        ? await ctx.realtimeCursorStore.get(this.id, subKey)
        : null

      if (!subCursor && subStat.mtimeMs < recentCutoffMs) {
        continue
      }
      if (subCursor && subStat.size === subCursor.byteOffset) {
        continue
      }

      const subDelta = await readIncrementalJsonlLines(subFile.filePath, subCursor)
      consumeLines(subDelta.lines, false)

      if (!subCursor || subDelta.nextByteOffset !== subCursor.byteOffset) {
        realtimeCursorUpdates.push({
          key: subKey,
          byteOffset: subDelta.nextByteOffset,
          updatedAt: ctx.now.toISOString(),
        })
      }
    }

    const projectKey = resolvedCwd ? resolveProjectKey(undefined, resolvedCwd) : undefined
    const allItems = Array.from(itemsById.values())
    const realtime: LocalPulse[] = []
    for (let i = 0; i < allItems.length; i += REALTIME_MAX_REQUESTS_PER_BATCH) {
      realtime.push({
        sessionId: sessionId,
        harness: this.id,
        ...(projectKey ? { projectKey } : {}),
        requests: allItems.slice(i, i + REALTIME_MAX_REQUESTS_PER_BATCH),
      })
    }

    return {
      turns: [],
      stdoutJson,
      ...(realtime.length > 0 ? { realtime } : {}),
      ...(realtimeCursorUpdates.length > 0 ? { realtimeCursorUpdates } : {}),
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
      this.cachedVersion = stdout.trim().split(/\s+/)[0] ?? ''
    } catch {
      this.cachedVersion = ''
    }
    return this.cachedVersion || undefined
  }
}

export function createClaudeCodeAdapter(
  options: ClaudeCodeAdapterOptions = {}
): ClaudeCodeHarnessAdapter {
  return new ClaudeCodeHarnessAdapter(options)
}

function subagentCursorKey(sessionId: string, agentId: string): string {
  return `${sessionId}:agent:${agentId}`
}

function parseHookStdin(raw: string): ClaudeCodeHookStdin | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ClaudeCodeHookStdin)
      : null
  } catch {
    return null
  }
}

function readTranscriptMeta(lines: readonly TranscriptLine[]): { version?: string; cwd?: string } {
  let version: string | undefined
  let cwd: string | undefined
  for (const { entry } of lines) {
    if (!version && typeof entry.version === 'string' && entry.version.trim()) version = entry.version.trim()
    if (!cwd && typeof entry.cwd === 'string' && entry.cwd.trim()) cwd = entry.cwd.trim()
    if (version && cwd) break
  }
  return { ...(version ? { version } : {}), ...(cwd ? { cwd } : {}) }
}

async function listSubagentTranscripts(sessionDir: string): Promise<SubagentFile[]> {
  const dir = path.join(sessionDir, 'subagents')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => ({
      agentId: entry.name.replace(/\.jsonl$/, '').replace(/^agent-/, ''),
      filePath: path.join(dir, entry.name),
    }))
}

function resolveTargetSubagent(
  payload: ClaudeCodeHookStdin,
  sessionDir: string
): SubagentFile | undefined {
  const explicit = payload.agent_transcript_path?.trim()
  const agentId = payload.agent_id?.trim()
  if (explicit && existsSync(explicit)) {
    const derived = path.basename(explicit).replace(/\.jsonl$/, '').replace(/^agent-/, '')
    return { agentId: agentId || derived, filePath: explicit }
  }
  if (!agentId) return undefined
  const filePath = path.join(sessionDir, 'subagents', `agent-${agentId}.jsonl`)
  return existsSync(filePath) ? { agentId, filePath } : undefined
}

async function readAgentType(transcriptPath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(transcriptPath.replace(/\.jsonl$/, '.meta.json'), 'utf8')
    const parsed = JSON.parse(raw) as { agentType?: unknown }
    return typeof parsed.agentType === 'string' && parsed.agentType.trim()
      ? parsed.agentType.trim()
      : undefined
  } catch {
    return undefined
  }
}

async function isUnchangedSince(filePath: string, cursor: SessionCursor | null): Promise<boolean> {
  if (!cursor) return false
  const fileStat = await stat(filePath).catch(() => null)
  const cursorMs = Date.parse(cursor.updatedAt)
  // Guard against coarse filesystem mtime granularity or sub-second concurrent writes.
  return Boolean(fileStat) && Number.isFinite(cursorMs) && fileStat!.mtimeMs + 2_000 < cursorMs
}

/**
 * Fail-open runner. Reporter stdout/stderr are discarded so Claude Code always receives
 * exactly `{}` (no decision) regardless of reporter errors, and the hook always exits 0.
 * Stdin is always drained up front so Claude Code never sees EPIPE when the CLI is missing
 * or exits before consuming the hook payload.
 */
export function buildRunnerScript(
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
