import type { LocalPulse } from '@toktaken/harness-core/hook'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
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
  scanDigest,
  sessionBatch,
  sqliteFiles,
  toNonNegativeInt,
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
  normalizeClientVersion,
  REALTIME_MAX_REQUESTS_PER_BATCH,
  type TelemetryRealtimeRequestItem,
} from '@toktaken/shared'
import {
  readConversationStepEnrichments,
  readConversationSummariesMetadata,
} from './sqlite-enrichment.js'
import { extractTurnsFromSteps, parseTranscriptFile } from './transcript-parser.js'
import {
  ANTIGRAVITY_CLI_SPEC,
  type AntigravityHookStdin,
  type AntigravityProductSpec,
} from './types.js'

const execFileAsync = promisify(execFile)
const ADAPTER_PLUGIN_VERSION = resolvePackageVersion(import.meta.url)

export interface AntigravityAdapterOptions {
  homeDir?: string
  platform?: NodeJS.Platform
  spec?: AntigravityProductSpec
}

interface AntigravityProfileTarget {
  label: string
  geminiDir: string
  pluginsRoot: string
  configPath: string
  dataDir: string
}

/**
 * Antigravity harness adapter parameterized by product spec (`antigravity-cli` today,
 * ready for `antigravity-app` / `antigravity-ide` later).
 */
export class AntigravityHarnessAdapter implements HarnessAdapter {
  readonly id: string
  readonly aliases = ['antigravity'] as const
  readonly displayName: string
  readonly description: string
  readonly supportedEvents = ['Stop', 'PostInvocation'] as const
  readonly defaultHookStdout: Record<string, unknown> = { decision: 'allow' }

  private readonly windows: boolean
  private readonly spec: AntigravityProductSpec
  private readonly homeDir: string
  private cachedVersion: string | undefined

  constructor(options: AntigravityAdapterOptions = {}) {
    this.windows = (options.platform ?? process.platform) === 'win32'
    this.spec = options.spec ?? ANTIGRAVITY_CLI_SPEC
    this.homeDir = options.homeDir ?? os.homedir()
    this.id = this.spec.id
    this.displayName = this.spec.displayName
    this.description = this.spec.description
  }

  getDefaultDataDir(): string {
    return path.join(this.homeDir, '.gemini', this.spec.appDataDirName)
  }

  getDefaultPluginsRoot(): string {
    return path.join(this.homeDir, '.gemini', 'config', 'plugins')
  }

  getPluginDir(targetDir?: string): string {
    const pluginsRoot = targetDir ? path.resolve(targetDir) : this.getDefaultPluginsRoot()
    return path.join(pluginsRoot, this.spec.pluginName)
  }

  async getStatus(options?: HarnessStatusOptions): Promise<HarnessStatusInfo> {
    const profiles = options?.targetDir
      ? [this.buildExplicitProfile(options.targetDir, options.dataDir)]
      : await this.discoverProfiles(options?.dataDir)

    const bundledPluginVersion = resolvePluginVersion(
      options?.expectedPluginVersion,
      ADAPTER_PLUGIN_VERSION
    )
    const version = await this.detectBinaryVersion()
    const details: string[] = []
    let hookRuntime: HarnessStatusInfo['hookRuntime']
    if (version) {
      details.push(`binary=${this.spec.binaryName} v${version}`)
    }

    let anyDataDirExists = false
    let allInstalled = profiles.length > 0
    const profilePluginVersions: Array<string | null> = []

    for (const profile of profiles) {
      const pluginDir = path.join(profile.pluginsRoot, this.spec.pluginName)
      const pluginManifest = path.join(pluginDir, 'plugin.json')
      const hooksFile = path.join(pluginDir, 'hooks.json')
      const dataDirExists = existsSync(profile.dataDir)
      if (dataDirExists) anyDataDirExists = true
      const installedHere = existsSync(pluginManifest) && existsSync(hooksFile)
      if (!installedHere) allInstalled = false

      const prefix = profiles.length > 1 ? `[${profile.label}] ` : ''
      details.push(`${prefix}dataDir=${profile.dataDir}${dataDirExists ? '' : ' (not found)'}`)
      if (installedHere) {
        const enabledInConfig = await this.readPluginEnabledFlag(profile.configPath)
        const runner = this.windows ? 'toktaken-hook.mjs' : 'on-stop.sh'
        const content = await readFile(path.join(pluginDir, 'hooks', runner), 'utf8').catch(() => '')
        hookRuntime ??= identifyHookRuntime(content)
        const installedVersionHere = await readInstalledAntigravityPluginVersion(
          pluginDir,
          bundledPluginVersion,
          content,
          this.windows
        )
        profilePluginVersions.push(installedVersionHere)
        const versionEval = evaluatePluginVersionStatus(installedVersionHere, bundledPluginVersion)
        details.push(
          enabledInConfig === false
            ? `${prefix}plugin installed (disabled in ${profile.configPath})`
            : `${prefix}plugin installed & enabled (${pluginDir})`
        )
        details.push(`${prefix}${formatPluginVersionDetail(versionEval)}`)
      } else {
        details.push(`${prefix}plugin not installed (${pluginDir})`)
      }
    }

    const primary = profiles[0]!
    const installPath = path.join(primary.pluginsRoot, this.spec.pluginName)
    const detected = Boolean(version) || anyDataDirExists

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

    if (allInstalled && profilePluginVersions.length > 0) {
      const outdatedVersion = profilePluginVersions.find((v) => v !== bundledPluginVersion)
      const effectiveInstalledVersion =
        outdatedVersion !== undefined ? outdatedVersion : profilePluginVersions[0]!
      versionMeta = evaluatePluginVersionStatus(effectiveInstalledVersion, bundledPluginVersion)
    } else {
      versionMeta = {
        bundledPluginVersion,
        pluginUpdateAvailable: false,
      }
    }

    return {
      harness: this.id,
      displayName: this.displayName,
      detected,
      installed: allInstalled,
      ...(version ? { version } : {}),
      ...versionMeta,
      hookRuntime,
      installPath,
      dataPath: primary.dataDir,
      details,
    }
  }

  async install(options: HarnessInstallOptions): Promise<HarnessInstallResult> {
    const profiles = options.targetDir
      ? [this.buildExplicitProfile(options.targetDir)]
      : await this.discoverProfiles()

    const pluginVersion = resolvePluginVersion(options.pluginVersion, ADAPTER_PLUGIN_VERSION)
    const details: string[] = []
    const warnings: string[] = []
    let primaryPluginDir = this.getPluginDir(options.targetDir)

    for (const [idx, profile] of profiles.entries()) {
      const pluginDir = path.join(profile.pluginsRoot, this.spec.pluginName)
      if (idx === 0) primaryPluginDir = pluginDir
      const hooksDir = path.join(pluginDir, 'hooks')
      const runnerPath = path.join(hooksDir, 'on-stop.sh')
      const postInvocationRunnerPath = path.join(hooksDir, 'on-post-invocation.sh')
      const pluginJsonPath = path.join(pluginDir, 'plugin.json')
      const hooksJsonPath = path.join(pluginDir, 'hooks.json')

      await mkdir(hooksDir, { recursive: true, mode: 0o755 })

      const pluginManifest = {
        name: this.spec.pluginName,
        description: 'Reports Antigravity CLI turn-level and real-time LLM token telemetry to TokTaken.',
        version: pluginVersion,
        author: {
          name: 'TokTaken',
        },
      }

      const windowsRunner = path.join(hooksDir, 'toktaken-hook.mjs')
      if (this.windows) {
        await writeFile(windowsRunner, buildWindowsRunner(options.cliEntryPath, pluginVersion, this.id), 'utf8')
      } else {
        const args = [options.nodePath, options.cliEntryPath, this.id, pluginVersion] as const
        await writeFile(runnerPath, buildRunnerScript(...args), { mode: 0o755 })
        await chmod(runnerPath, 0o755)
        await writeFile(postInvocationRunnerPath, buildPostInvocationRunnerScript(...args), { mode: 0o755 })
        await chmod(postInvocationRunnerPath, 0o755)
      }

      // A leading @ keeps cmd /c from stripping the outer quotes around spaced paths.
      const command = (event: 'Stop' | 'PostInvocation', shellScript: string) =>
        this.windows ? `@"${options.nodePath}" "${windowsRunner}" ${event}` : shellScript

      const hooksConfig = {
        'toktaken-telemetry': {
          enabled: true,
          PostInvocation: [
            {
              type: 'command',
              command: command('PostInvocation', './hooks/on-post-invocation.sh'),
              timeout: 5,
            },
          ],
          Stop: [
            {
              type: 'command',
              command: command('Stop', './hooks/on-stop.sh'),
              timeout: 15,
            },
          ],
        },
      }

      await writeFile(pluginJsonPath, `${JSON.stringify(pluginManifest, null, 2)}\n`, 'utf8')
      await writeFile(hooksJsonPath, `${JSON.stringify(hooksConfig, null, 2)}\n`, 'utf8')

      if (!options.targetDir || existsSync(profile.configPath)) {
        await this.setPluginEnabledFlag(profile.configPath, true)
      }

      const tag = profiles.length > 1 ? `[${profile.label}] ` : ''
      details.push(`${tag}Wrote plugin manifest: ${pluginJsonPath}`)
      details.push(`${tag}Wrote lifecycle hooks: ${hooksJsonPath}`)
      if (this.windows) {
        details.push(`${tag}Wrote Windows hook runner: ${windowsRunner}`)
      } else {
        details.push(`${tag}Wrote Stop hook runner: ${runnerPath}`)
        details.push(`${tag}Wrote PostInvocation real-time pulse runner: ${postInvocationRunnerPath}`)
      }

      if (idx === 0) {
        const validation = await this.validateInstalledPlugin(pluginDir)
        if (validation.ran) {
          if (validation.ok) {
            details.push(`Validated with \`${this.spec.binaryName} plugin validate\`: OK`)
          } else {
            warnings.push(`Plugin validation reported warnings/errors: ${validation.output}`)
          }
        }
      }
    }

    return {
      harness: this.id,
      installed: true,
      targetPath: primaryPluginDir,
      details,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async uninstall(options?: { targetDir?: string }): Promise<HarnessUninstallResult> {
    const profiles = options?.targetDir
      ? [this.buildExplicitProfile(options.targetDir)]
      : await this.discoverProfiles()

    let anyRemoved = false
    const details: string[] = []
    let primaryPluginDir = this.getPluginDir(options?.targetDir)

    for (const [idx, profile] of profiles.entries()) {
      const pluginDir = path.join(profile.pluginsRoot, this.spec.pluginName)
      if (idx === 0) primaryPluginDir = pluginDir
      const existed = existsSync(pluginDir)
      if (existed) {
        await rm(pluginDir, { recursive: true, force: true })
        anyRemoved = true
      }
      if (!options?.targetDir || existsSync(profile.configPath)) {
        await this.removePluginEnabledFlag(profile.configPath)
      }
      details.push(
        existed
          ? `Removed plugin directory: ${pluginDir}`
          : `Plugin directory was not present: ${pluginDir}`
      )
    }

    return {
      harness: this.id,
      removed: anyRemoved,
      targetPath: primaryPluginDir,
      details,
    }
  }

  async handleHook(ctx: HarnessHookContext): Promise<HarnessHookOutput> {
    const payload = parseHookStdin(ctx.rawStdin)
    const effectiveEvent = payload?.hookEventName?.trim() || ctx.event

    if (effectiveEvent === 'PostInvocation') {
      return this.handlePostInvocationPulse(ctx, payload)
    }

    // Antigravity Stop hook requires a valid JSON object on stdout; omitting `decision`
    // or using "allow" lets the agent stop normally without interfering.
    const emptyStopResponse: Record<string, unknown> = { decision: 'allow' }

    if (!payload) {
      ctx.logger.debug('Received empty or unparseable Antigravity hook stdin', {
        event: ctx.event,
      })
      return { turns: [], stdoutJson: emptyStopResponse }
    }

    const conversationId = payload.conversationId?.trim()
    const transcriptPath = this.resolveTranscriptPath(payload)
    if (!conversationId || !transcriptPath || !existsSync(transcriptPath)) {
      ctx.logger.debug('Antigravity transcript not found for hook invocation', {
        conversationId,
        transcriptPath,
      })
      return { turns: [], stdoutJson: emptyStopResponse }
    }

    const steps = await parseTranscriptFile(transcriptPath)
    if (steps.length === 0) {
      return { turns: [], stdoutJson: emptyStopResponse }
    }

    const appDataDir = inferAppDataDirFromTranscript(transcriptPath) ?? this.getDefaultDataDir()
    const dbPath = path.join(appDataDir, 'conversations', `${conversationId}.db`)
    const [sqliteEnrichments, summariesMap, cursor, version] = await Promise.all([
      readConversationStepEnrichments(dbPath),
      readConversationSummariesMetadata(path.join(appDataDir, 'conversation_summaries.db')),
      ctx.cursorStore.getSession(this.id, conversationId),
      this.detectBinaryVersion(),
    ])

    const summaryMeta = summariesMap.get(conversationId)
    const workspacePaths =
      payload.workspacePaths && payload.workspacePaths.length > 0
        ? payload.workspacePaths
        : summaryMeta?.workspacePaths
    const projectKey = resolveProjectKey(workspacePaths, payload.cwd)

    const extracted = extractTurnsFromSteps(steps, {
      conversationId,
      harness: this.id,
      ...(version ? { harnessVersion: version } : {}),
      ...(projectKey ? { projectKey } : {}),
      ...(summaryMeta?.parentConversationId
        ? { parentConversationId: summaryMeta.parentConversationId }
        : {}),
      ...(summaryMeta?.agentName ? { subagentRole: summaryMeta.agentName } : {}),
      ...(cursor ? { afterStepIndex: cursor.lastStepIndex } : {}),
      ...(payload.modelName && payload.modelName !== 'auto'
        ? { fallbackModel: payload.modelName }
        : {}),
      ...(payload.terminationReason ? { latestTerminationReason: payload.terminationReason } : {}),
      latestEndedAtIso: ctx.now.toISOString(),
      deferLatest: payload.continuationActive === true || payload.fullyIdle === false,
      sqliteEnrichments,
    })

    const cursorUpdates: SessionCursor[] = []
    if (extracted.highestReportedStepIndex !== null) {
      const lastTurn = extracted.turns[extracted.turns.length - 1]
      cursorUpdates.push({
        sessionId: conversationId,
        lastStepIndex: extracted.highestReportedStepIndex,
        ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
        updatedAt: ctx.now.toISOString(),
      })
    }

    return {
      turns: extracted.turns,
      stdoutJson: emptyStopResponse,
      ...(cursorUpdates.length > 0 ? { cursorUpdates } : {}),
    }
  }

  private async handlePostInvocationPulse(
    ctx: HarnessHookContext,
    payload: AntigravityHookStdin | null
  ): Promise<HarnessHookOutput> {
    const emptyResponse: Record<string, unknown> = {}
    if (!payload) {
      return { turns: [], stdoutJson: emptyResponse }
    }

    const conversationId = payload.conversationId?.trim()
    const transcriptPath = this.resolveTranscriptPath(payload)
    if (!conversationId || !transcriptPath || !existsSync(transcriptPath)) {
      return { turns: [], stdoutJson: emptyResponse }
    }

    // Zero SQLite opens on PostInvocation: incrementally read only newly appended JSONL bytes.
    const existingCursor = ctx.realtimeCursorStore
      ? await ctx.realtimeCursorStore.get(this.id, conversationId)
      : null
    const { lines, nextByteOffset } = await readIncrementalJsonlLines(
      transcriptPath,
      existingCursor
    )

    const fallbackModel =
      payload.modelName && payload.modelName !== 'auto' ? payload.modelName.trim() : undefined
    const itemsById = new Map<string, TelemetryRealtimeRequestItem>()

    for (const line of lines) {
      try {
        const step = JSON.parse(line) as {
          step_index?: unknown
          type?: unknown
          created_at?: unknown
          model?: unknown
          input_tokens?: unknown
          output_tokens?: unknown
          cache_read_tokens?: unknown
          cache_write_tokens?: unknown
        }
        if (step.type !== 'PLANNER_RESPONSE' || typeof step.step_index !== 'number') {
          continue
        }

        const inputTokens = toNonNegativeInt(
          typeof step.input_tokens === 'number' ? step.input_tokens : 0
        )
        const outputTokens = toNonNegativeInt(
          typeof step.output_tokens === 'number' ? step.output_tokens : 0
        )
        const cacheReadTokens = toNonNegativeInt(
          typeof step.cache_read_tokens === 'number' ? step.cache_read_tokens : 0
        )
        const cacheWriteTokens = toNonNegativeInt(
          typeof step.cache_write_tokens === 'number' ? step.cache_write_tokens : 0
        )

        if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) {
          continue
        }

        const rawModel =
          (typeof step.model === 'string' && step.model.trim() ? step.model.trim() : undefined) ||
          fallbackModel ||
          'unknown'
        const normalizedModel = normalizeModelIdentifier(rawModel)
        const occurredAt =
          toValidIsoTimestamp(
            typeof step.created_at === 'string' ? step.created_at : undefined
          ) ?? ctx.now.toISOString()

        const requestId = `${conversationId}:step:${step.step_index}`
        itemsById.set(requestId, {
          requestId,
          model: normalizedModel.model,
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
          occurredAt,
        })
      } catch {
        // Ignore malformed JSONL line.
      }
    }

    const projectKey = resolveProjectKey(payload.workspacePaths, payload.cwd)
    const allItems = Array.from(itemsById.values())
    const realtime: LocalPulse[] = []
    for (let i = 0; i < allItems.length; i += REALTIME_MAX_REQUESTS_PER_BATCH) {
      realtime.push({
        sessionId: conversationId,
        harness: this.id,
        ...(projectKey ? { projectKey } : {}),
        requests: allItems.slice(i, i + REALTIME_MAX_REQUESTS_PER_BATCH),
      })
    }

    const realtimeCursorUpdates: RealtimeFileCursor[] = []
    if (!existingCursor || nextByteOffset !== existingCursor.byteOffset) {
      realtimeCursorUpdates.push({
        key: conversationId,
        byteOffset: nextByteOffset,
        updatedAt: ctx.now.toISOString(),
      })
    }

    return {
      turns: [],
      stdoutJson: emptyResponse,
      ...(realtime.length > 0 ? { realtime } : {}),
      ...(realtimeCursorUpdates.length > 0 ? { realtimeCursorUpdates } : {}),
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
    const dataDirs = options.dataDir
      ? [path.resolve(options.dataDir)]
      : (await this.discoverProfiles()).map((profile) => profile.dataDir)

    const version = await this.detectBinaryVersion()
    const seenConversations = new Set<string>()
    let turnsFound = 0

    interface DiscoveredConversation {
      dataDir: string
      conversationId: string
      transcriptPath: string
      summariesPath: string
    }

    const candidates: DiscoveredConversation[] = []
    const summaries = new Map<string, ReturnType<typeof readConversationSummariesMetadata>>()
    for (const dataDir of dataDirs) {
      const brainDir = path.join(dataDir, 'brain')
      if (!existsSync(brainDir)) continue

      const entries = await readdir(brainDir, { withFileTypes: true })
      const summariesPath = path.join(dataDir, 'conversation_summaries.db')

      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const conversationId = entry.name
        if (options.sessionId && conversationId !== options.sessionId) continue
        if (seenConversations.has(conversationId)) continue

        const transcriptPath = path.join(
          brainDir,
          conversationId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        if (!existsSync(transcriptPath)) continue

        seenConversations.add(conversationId)
        candidates.push({ dataDir, conversationId, transcriptPath, summariesPath })
      }
    }

    const totalCandidates = candidates.length
    if (totalCandidates > 0) {
      options.onProgress?.({ completed: 0, total: totalCandidates, turnsFound: 0 })
    }

    const batches = orderedMap(candidates, options.concurrency, async (candidate) => {
      const { dataDir, conversationId, transcriptPath, summariesPath } = candidate
      const cursorUpdates: SessionCursor[] = []
      if (options.since) {
        const fileStat = await stat(transcriptPath).catch(() => null)
        if (fileStat && fileStat.mtime < options.since) {
          return sessionBatch(options.since, [], [], 0)
        }
      }

      const dbPath = path.join(dataDir, 'conversations', conversationId + '.db')
      const scan = await options.scanState?.inspect(
        transcriptPath,
        [...sqliteFiles(dbPath), ...sqliteFiles(summariesPath)],
        'enriched'
      )
      if (scan?.mode === 'skip') return sessionBatch(options.since)
      const steps = await parseTranscriptFile(transcriptPath)
      if (steps.length === 0) return sessionBatch(options.since)

      // A summary database is shared by every conversation in a profile.
      // Query once per observed revision, and only after a cache miss.
      const summaryKey = summariesPath + ':' + (scan?.dependencyKey(-3) ?? '')
      if (!summaries.has(summaryKey)) {
        summaries.set(summaryKey, readConversationSummariesMetadata(summariesPath))
      }
      const [sqliteEnrichments, summariesMap] = await Promise.all([
        readConversationStepEnrichments(dbPath),
        summaries.get(summaryKey)!,
      ])
      const summaryMeta = summariesMap.get(conversationId)
      const prefix = (step: number) =>
        scanDigest(
          JSON.stringify([summaryMeta, [...sqliteEnrichments].filter(([index]) => index <= step)])
        )
      const prior = scan?.previous?.cursors[0]
      const changed = Boolean(
        prior?.prefix && prior.step !== null && prefix(prior.step) !== prior.prefix
      )
      const cursor = options.includeReported
        ? null
        : await (scan?.cursor(conversationId, changed) ??
            deps.cursorStore.getSession(this.id, conversationId))
      const projectKey = resolveProjectKey(summaryMeta?.workspacePaths)

      const extracted = extractTurnsFromSteps(steps, {
        conversationId,
        harness: this.id,
        ...(version ? { harnessVersion: version } : {}),
        ...(projectKey ? { projectKey } : {}),
        ...(summaryMeta?.parentConversationId
          ? { parentConversationId: summaryMeta.parentConversationId }
          : {}),
        ...(summaryMeta?.agentName ? { subagentRole: summaryMeta.agentName } : {}),
        ...(cursor ? { afterStepIndex: cursor.lastStepIndex } : {}),
        sqliteEnrichments,
      })

      const filteredTurns = options.since
        ? extracted.turns.filter((turn) => Date.parse(turn.endedAt) >= options.since!.getTime())
        : extracted.turns

      if (extracted.highestReportedStepIndex !== null) {
        const lastTurn = extracted.turns[extracted.turns.length - 1]
        cursorUpdates.push({
          sessionId: conversationId,
          lastStepIndex: extracted.highestReportedStepIndex,
          ...(lastTurn ? { lastTurnId: lastTurn.turnId } : {}),
          updatedAt: new Date().toISOString(),
        })
      }
      const update = extracted.turns.length ? cursorUpdates.at(-1) : undefined
      const step = (update ?? cursor)?.lastStepIndex
      await scan?.stage(
        [
          {
            sessionId: conversationId,
            cursor,
            update,
            ...(step !== undefined ? { prefix: prefix(step) } : {}),
          },
        ],
        Boolean(extracted.pending)
      )
      return sessionBatch(options.since, filteredTurns, cursorUpdates)
    })
    let completed = 0
    for await (const batch of batches) {
      turnsFound += batch.turns.length
      options.onProgress?.({ completed: ++completed, total: totalCandidates, turnsFound })
      yield batch
    }
  }

  private resolveTranscriptPath(payload: AntigravityHookStdin): string | null {
    if (payload.transcriptPath?.trim()) {
      return payload.transcriptPath.trim()
    }
    if (payload.artifactDirectoryPath?.trim()) {
      return path.join(
        payload.artifactDirectoryPath.trim(),
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
    }
    if (payload.conversationId?.trim()) {
      return path.join(
        this.getDefaultDataDir(),
        'brain',
        payload.conversationId.trim(),
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
    }
    return null
  }

  private async detectBinaryVersion(): Promise<string | undefined> {
    if (this.cachedVersion !== undefined) {
      return this.cachedVersion || undefined
    }
    if (!this.spec.binaryName) {
      this.cachedVersion = ''
      return undefined
    }
    try {
      const { stdout } = await execFileAsync(this.spec.binaryName, ['--version'], {
        timeout: 2_000,
      })
      const trimmed = stdout.trim().split(/\s+/)[0] ?? ''
      this.cachedVersion = trimmed
      return trimmed || undefined
    } catch {
      this.cachedVersion = ''
      return undefined
    }
  }

  private async validateInstalledPlugin(
    pluginDir: string
  ): Promise<{ ran: boolean; ok: boolean; output: string }> {
    if (!this.spec.binaryName) {
      return { ran: false, ok: true, output: '' }
    }
    try {
      const { stdout, stderr } = await execFileAsync(
        this.spec.binaryName,
        ['plugin', 'validate', pluginDir],
        { timeout: 5_000 }
      )
      return { ran: true, ok: true, output: `${stdout}${stderr}`.trim() }
    } catch (error) {
      const err = error as { code?: string; stdout?: string; stderr?: string; message?: string }
      if (err.code === 'ENOENT') {
        return { ran: false, ok: true, output: '' }
      }
      return {
        ran: true,
        ok: false,
        output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim(),
      }
    }
  }

  private buildExplicitProfile(targetDir: string, dataDir?: string): AntigravityProfileTarget {
    const pluginsRoot = path.resolve(targetDir)
    const configDir = path.dirname(pluginsRoot)
    const geminiDir = path.dirname(configDir)
    return {
      label: 'custom',
      geminiDir,
      pluginsRoot,
      configPath: path.join(configDir, 'config.json'),
      dataDir: dataDir ? path.resolve(dataDir) : this.getDefaultDataDir(),
    }
  }

  /**
   * Discovers both the default `~/.gemini` CLI profile and any isolated T3 Code
   * Antigravity ACP profiles (`~/.t3/userdata/providers/antigravity/<id>`).
   */
  private async discoverProfiles(overrideDataDir?: string): Promise<AntigravityProfileTarget[]> {
    const defaultGeminiDir = path.join(this.homeDir, '.gemini')
    const profiles: AntigravityProfileTarget[] = [
      {
        label: 'default',
        geminiDir: defaultGeminiDir,
        pluginsRoot: path.join(defaultGeminiDir, 'config', 'plugins'),
        configPath: path.join(defaultGeminiDir, 'config', 'config.json'),
        dataDir: overrideDataDir ? path.resolve(overrideDataDir) : this.getDefaultDataDir(),
      },
    ]

    if (overrideDataDir) {
      return profiles
    }

    const t3AntigravityRoot = path.join(
      this.homeDir,
      '.t3',
      'userdata',
      'providers',
      'antigravity'
    )
    if (!existsSync(t3AntigravityRoot)) {
      return profiles
    }

    const entries = await readdir(t3AntigravityRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const geminiDir = path.join(t3AntigravityRoot, entry.name)
      const acpDataDir = path.join(geminiDir, 'antigravity-acp')
      const configDir = path.join(geminiDir, 'config')
      if (!existsSync(acpDataDir) && !existsSync(configDir)) continue
      profiles.push({
        label: `t3-acp:${entry.name.slice(0, 8)}`,
        geminiDir,
        pluginsRoot: path.join(configDir, 'plugins'),
        configPath: path.join(configDir, 'config.json'),
        dataDir: acpDataDir,
      })
    }

    return profiles
  }

  private async readPluginEnabledFlag(configPath: string): Promise<boolean | undefined> {
    try {
      const raw = await readFile(configPath, 'utf8')
      const parsed = JSON.parse(raw) as { plugins?: Record<string, { enabled?: boolean }> }
      return parsed.plugins?.[this.spec.pluginName]?.enabled
    } catch {
      return undefined
    }
  }

  private async setPluginEnabledFlag(configPath: string, enabled: boolean): Promise<void> {
    let existing: Record<string, unknown> = {}
    try {
      const raw = await readFile(configPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      }
    } catch {
      // Create new config.json if absent.
    }

    const pluginsMap =
      existing.plugins && typeof existing.plugins === 'object' && !Array.isArray(existing.plugins)
        ? { ...(existing.plugins as Record<string, unknown>) }
        : {}
    pluginsMap[this.spec.pluginName] = { enabled }
    existing.plugins = pluginsMap

    await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 })
    await writeFileAtomic(configPath, `${JSON.stringify(existing, null, 2)}\n`, 0o600)
  }

  private async removePluginEnabledFlag(configPath: string): Promise<void> {
    try {
      const raw = await readFile(configPath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (
        parsed.plugins &&
        typeof parsed.plugins === 'object' &&
        !Array.isArray(parsed.plugins)
      ) {
        const pluginsMap = { ...(parsed.plugins as Record<string, unknown>) }
        delete pluginsMap[this.spec.pluginName]
        parsed.plugins = pluginsMap
        await writeFileAtomic(configPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600)
      }
    } catch {
      // Ignore if global config.json does not exist.
    }
  }
}

async function writeFileAtomic(targetPath: string, content: string, mode: number): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tempPath, content, { encoding: 'utf8', mode })
  await chmod(tempPath, mode).catch(() => undefined)
  await rename(tempPath, targetPath)
}

export function createAntigravityCliAdapter(
  options: Omit<AntigravityAdapterOptions, 'spec'> = {}
): AntigravityHarnessAdapter {
  return new AntigravityHarnessAdapter({
    ...options,
    spec: ANTIGRAVITY_CLI_SPEC,
  })
}

function parseHookStdin(raw: string): AntigravityHookStdin | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as AntigravityHookStdin
  } catch {
    return null
  }
}

function inferAppDataDirFromTranscript(transcriptPath: string): string | null {
  const normalized = path.resolve(transcriptPath)
  const marker = `${path.sep}brain${path.sep}`
  const index = normalized.lastIndexOf(marker)
  if (index <= 0) return null
  return normalized.slice(0, index)
}

async function readInstalledAntigravityPluginVersion(
  pluginDir: string,
  expectedVersion: string,
  runnerContent: string,
  windows: boolean
): Promise<string | null> {
  let manifestVersion: string | null = null
  try {
    const raw = await readFile(path.join(pluginDir, 'plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string') {
      manifestVersion = normalizeClientVersion(parsed.version)
    }
  } catch {
    manifestVersion = null
  }

  const runnerVersion = extractPluginVersionFromContent(runnerContent)
  if (windows && !runnerVersion) return null
  if (manifestVersion && runnerVersion && manifestVersion !== runnerVersion) {
    return manifestVersion !== expectedVersion ? manifestVersion : runnerVersion
  }
  return runnerVersion ?? manifestVersion
}

function buildRunnerScript(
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
# Managed by TokTaken harness reporter (${harnessId})
# Fail-open wrapper: guarantees valid Stop hook JSON on stdout even if reporter fails.
PAYLOAD="$(cat 2>/dev/null || true)"
if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
  printf '%s' "$PAYLOAD" | ${quotedNode} ${quotedCli} hook ${quotedHarness} Stop >/dev/null 2>&1 || true
fi
printf '{"decision":"allow"}\\n'
exit 0
`
}

function buildPostInvocationRunnerScript(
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
# Managed by TokTaken harness reporter (${harnessId})
# Zero-latency PostInvocation real-time pulse: prints {} immediately and runs detached.
PAYLOAD="$(cat 2>/dev/null || true)"
printf '{}\\n'
if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
  (printf '%s' "$PAYLOAD" | ${quotedNode} ${quotedCli} hook ${quotedHarness} PostInvocation >/dev/null 2>&1 || true) </dev/null >/dev/null 2>&1 &
fi
exit 0
`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}
