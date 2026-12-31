import {
  createReporterLogger,
  DiskSpoolStore,
  FileCursorStore,
  FileScanState,
  type ScanStats,
  FlushRun,
  LEGACY_TURN_REQUEST_LIMIT,
  loadReporterConfig,
  sanitizedTurnIdentity,
  TelemetryReporter,
  type FlushSummary,
  type HarnessAdapter,
  type HarnessSyncOptions,
  type HarnessSessionBatch,
  type ReporterPaths,
  type SessionCursor,
  type UpstreamFlushSummary,
} from '@toktaken/harness-core'
import type { TelemetryRequestInput, TelemetryTurnIngestInput } from '@toktaken/shared'
import { SyncProgressRenderer } from './progress.js'
import { SyncDashboardRenderer } from './sync-dashboard.js'
import { CLI_VERSION, createCliUi, type CliUi } from './ui.js'

/**
 * Maximum number of turns staged into the local spool before immediately flushing.
 * Keeps disk spool usage bounded even during 10,000+ turn historical backfills
 * and allows progressive cursor commits as each chunk succeeds.
 */
export const DEFAULT_SYNC_CHUNK_SIZE = 200

export interface RunHistoricalSyncOptions {
  adapters: readonly HarnessAdapter[]
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (chunk: string) => void
  ui?: CliUi
  fetchImpl?: typeof fetch
  since?: Date
  sessionId?: string
  dataDir?: string
  targetUpstreams?: readonly string[]
  includeReported?: boolean
  dryRun?: boolean
  /** Override turns-per-chunk staged and flushed at once (default: 200). */
  chunkSize?: number
  /** Number of independent session reads to prefetch (default 4). */
  concurrency?: number
  /** Set true when already rendered inside an outer card (e.g. Hub or Setup Wizard). */
  embedded?: boolean
  /** Enable live in-place TTY progress bar updates (`\r\x1b[2K`). */
  liveProgress?: boolean
}

export interface AdapterSyncStats {
  harness: string
  displayName: string
  scannedSessions: number
  turnsFound: number
  requestsFound: number
  scan?: ScanStats
}

export interface HistoricalSyncResult {
  adapterStats: AdapterSyncStats[]
  totalSessions: number
  totalTurns: number
  totalRequests: number
  flushSummary?: FlushSummary
  exitCode: number
}

type CursorCommit = { key: string; updates: SessionCursor[] }

interface UploadChunk {
  harnessId: string
  turns: TelemetryTurnIngestInput[]
  commits: CursorCommit[]
  scanState?: FileScanState
}

function countTokens({ usage }: TelemetryRequestInput): number {
  const writes =
    usage.cacheWriteTokens ?? usage.cacheWriteTiers?.reduce((sum, t) => sum + t.tokens, 0) ?? 0
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + writes + usage.outputTokens
}

// Only intentional, static adapter capability notices may reach diagnostics verbatim.
export class SyncCapabilityError extends Error {}

export function isSyncCapableAdapter(adapter: HarnessAdapter): boolean {
  return typeof adapter.streamTurns === 'function' || typeof adapter.collectTurns === 'function'
}

export function parseSinceOption(raw: string): Date | undefined {
  const rel = /^(\d+)([mhd])$/i.exec(raw.trim())
  if (rel?.[1] && rel[2]) {
    const amount = Number(rel[1])
    const unit = rel[2].toLowerCase()
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return new Date(Date.now() - amount * mult)
  }
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? undefined : new Date(ms)
}

export function formatFlushSummary(
  prefix: string,
  summary: FlushSummary,
  ui: CliUi = createCliUi({ useColor: false })
): string {
  const tone = summary.deferred || summary.dropped ? 'warn' : 'success'
  const headline = `${prefix}: sent=${summary.sent}, duplicates=${summary.duplicates}, deferred=${summary.deferred}, dropped=${summary.dropped}, remaining=${summary.remaining}`
  const lines = [ui.statusLine(tone, headline)]
  for (const u of summary.upstreams ?? []) {
    if (u.pauseReason) lines.push(ui.statusLine('warn', u.name + (u.pauseReason === 'E_CLIENT_UPGRADE_REQUIRED'
      ? ' 已暂停上报，请升级 TokTaken 客户端。'
      : ' 已暂停上报，project-name-mode 必须为 partial 或 full。')))
  }
  if (summary.upstreams && summary.upstreams.length > 1) {
    for (const u of summary.upstreams) {
      lines.push(
        ui.railLine(
          `    ${u.name.padEnd(14)} sent=${u.sent}, duplicates=${u.duplicates}, deferred=${u.deferred}, dropped=${u.dropped}, remaining=${u.remaining} ${ui.dim(`(${new URL(u.apiUrl).origin})`)}`,
          18
        )
      )
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Scans local transcripts/databases across one or multiple Harnesses and flushes
 * discovered historical turns to configured TokTaken upstreams in bounded chunks,
 * advancing session cursors only after each chunk's turns are cleanly delivered.
 */
export async function runHistoricalSync(
  options: RunHistoricalSyncOptions
): Promise<HistoricalSyncResult> {
  const { paths, env, writeOut } = options
  const ui = options.ui ?? createCliUi({ useColor: false })
  const embedded = Boolean(options.embedded)
  const live = Boolean(options.liveProgress)
  const syncAdapters = options.adapters.filter(isSyncCapableAdapter)
  const progress = new SyncProgressRenderer({
    writeOut,
    ui,
    live: false,
  })

  const title = options.dryRun
    ? `TokTaken CLI v${CLI_VERSION} · Historical Sync (Dry Run)`
    : `TokTaken CLI v${CLI_VERSION} · Historical Sync`

  if (!embedded && !live) {
    writeOut(`\n${ui.banner(title)}\n${ui.railLine()}\n`)
  }

  const config = await loadReporterConfig({ paths, env, readOnly: Boolean(options.dryRun) })
  const logger = createReporterLogger({ logFile: paths.logFile, debug: config.debug })
  // Even an older adapter returning ordinary cursorUpdates cannot write into
  // the full-history namespace during a date-filtered scan.
  const cursorStore = new FileCursorStore(
    paths.cursorDir,
    { configDir: paths.configDir, ...(options.since ? { since: options.since } : {}) }
  )

  const targetUpstreams =
    options.targetUpstreams && options.targetUpstreams.length > 0
      ? options.targetUpstreams
      : undefined
  const uploadLabel =
    targetUpstreams?.length === 1 ? `数据上报 · ${targetUpstreams[0]!}` : '数据上报'
  const dashboard = new SyncDashboardRenderer({
    writeOut,
    ui,
    live,
    title,
    adapters: syncAdapters.map((a) => ({ id: a.id, displayName: a.displayName })),
    uploadLabel,
    dryRun: Boolean(options.dryRun),
    disabled: config.disabled,
    embedded,
  })

  const adapterStats: AdapterSyncStats[] = []
  const scans: FileScanState[] = []
  const chunkSize = Number.isFinite(options.chunkSize)
    ? Math.max(1, Math.floor(options.chunkSize!))
    : DEFAULT_SYNC_CHUNK_SIZE
  try {
    dashboard.start()

    const spool = new DiskSpoolStore({
      spoolDir: paths.spoolDir,
      deadLetterDir: paths.deadLetterDir,
    })
    const reporter = new TelemetryReporter({
      config,
      spool,
      logger,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })

    const names = options.dryRun
      ? []
      : reporter.getTargetUpstreams(targetUpstreams).map((u) => u.name)
    const durable =
      !config.disabled && names.length > 0 && names.length === reporter.getEnabledUpstreams().length
    const commitScans = async (allDelivered: boolean) => {
      if (!durable) return
      for (const scan of scans) {
        await scan.commit(allDelivered).catch((error) => {
          logger.warn('Scan cache write failed. The next sync will rescan.', {
            error: String(error),
          })
        })
      }
    }
    const delivery = createDelivery({
      reporter,
      spool,
      cursorStore,
      targetUpstreams,
      progress,
      dashboard,
      names,
    })
    const canSend = !options.dryRun && !config.disabled && names.length > 0
    let abortedEarly = false
    for (const adapter of syncAdapters) {
      dashboard.beginAdapter(adapter.id)
      const scanState =
        options.since || options.includeReported
          ? undefined
          : await FileScanState.open(
              paths.scanStateDir,
              adapter.id,
              cursorStore,
              Boolean(options.sessionId)
            )
      const params: HarnessSyncOptions = {
        ...(scanState ? { scanState } : {}),
        ...(options.since ? { since: options.since } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.dataDir ? { dataDir: options.dataDir } : {}),
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        includeReported: Boolean(options.includeReported),
        onProgress: ({ completed, total }) => {
          if (total > 0) {
            dashboard.updateAdapterScan(adapter.id, { completed, total })
          }
        },
      }
      const deps = { cursorStore, logger }
      const source = adapter.streamTurns?.(params, deps) ?? [
        await adapter.collectTurns!(params, deps),
      ]
      const stats: AdapterSyncStats = {
        harness: adapter.id,
        displayName: adapter.displayName,
        scannedSessions: 0,
        turnsFound: 0,
        requestsFound: 0,
        ...(scanState ? { scan: scanState.stats } : {}),
      }
      const samples: string[] = []
      let longTurns = 0
      let tailRequests = 0
      let tailTokens = 0
      let skipped = false
      // Different files can represent the same session (e.g. OpenClaw's
      // database and legacy transcripts). Hold only their cursor metadata.
      const shared: CursorCommit[] = []
      const chunk: UploadChunk = {
        harnessId: adapter.id,
        turns: [],
        commits: [],
        ...(scanState ? { scanState } : {}),
      }
      const flush = async () => {
        if (durable) await scanState?.invalidateStaleCursors()
        abortedEarly = await delivery.send(chunk)
        chunk.turns.length = 0
        chunk.commits.length = 0
      }

      for await (const batch of source) {
        if (batch.skippedReason) {
          if (syncAdapters.length === 1) throw new SyncCapabilityError(batch.skippedReason)
          dashboard.skipAdapter(adapter.id, batch.skippedReason)
          if (!live) {
            writeOut(ui.statusLine('warn', `Skipped ${adapter.id}: ${batch.skippedReason}`) + '\n')
          }
          skipped = true
          break
        }
        stats.scannedSessions += batch.scannedSessions
        stats.turnsFound += batch.turns.length
        for (const turn of batch.turns) {
          stats.requestsFound += turn.requests.length
        }
        dashboard.updateAdapterStats(adapter.id, stats)
        delivery.discover(batch.turns.length)
        const commits = durable ? indexCursorCommitPoints(batch, Boolean(options.since)) : undefined
        for (const [idx, turn] of batch.turns.entries()) {
          const { requests } = turn
          if (options.dryRun) {
            if (samples.length < 10) {
              const tokens = requests.reduce((sum, req) => sum + countTokens(req), 0)
              samples.push(
                `    • ${turn.endedAt}  reqs=${requests.length}  tokens=${tokens}`
              )
            }
            if (requests.length > LEGACY_TURN_REQUEST_LIMIT) {
              longTurns++
              tailRequests += requests.length - LEGACY_TURN_REQUEST_LIMIT
              for (let i = LEGACY_TURN_REQUEST_LIMIT; i < requests.length; i++)
                tailTokens += countTokens(requests[i]!)
            }
          } else if (canSend && !abortedEarly) {
            // Attach each watermark to the last turn of its entire session, even
            // when the session straddles uploads or includes multiple subagents.
            const ready = commits?.get(idx)
            if (ready) {
              const commits = batch.sharedCursors ? shared : chunk.commits
              commits.push({ key: sessionKey(turn), updates: ready })
            }
            chunk.turns.push(turn)
            if (chunk.turns.length === chunkSize) await flush()
          }
        }
        if (abortedEarly) break
      }
      if (skipped) continue
      const exhausted = !abortedEarly
      if (chunk.turns.length) await flush()
      if (scanState) {
        if (durable && !abortedEarly) await scanState.invalidateStaleCursors()
        scans.push(scanState)
      }
      // A truncated iterator cannot prove a shared session is complete.
      if (exhausted && shared.length) await delivery.commit(chunk, shared)
      adapterStats.push(stats)
      dashboard.completeAdapter(adapter.id, stats)
      if (!live) {
        writeOut(
          `${ui.statusLine(
            stats.turnsFound ? 'info' : 'muted',
            `[${adapter.id}] Scanned ${stats.scannedSessions} session(s): found ${stats.turnsFound} turn(s), ${stats.requestsFound} request(s).`
          )}\n`
        )
      }
      if (options.dryRun && stats.turnsFound) {
        if (live) {
          const notes: string[] = [
            '',
            `  ${longTurns ? ui.yellow('!') : ui.cyan('•')} [${adapter.id}] 每回合超过 ${LEGACY_TURN_REQUEST_LIMIT} 条的部分（本地估算，未核对服务端）`,
            `      turns=${longTurns}  requests=${tailRequests}  tokens=${tailTokens}`,
            ...samples.map((s) => `  ${s}`),
          ]
          if (stats.turnsFound > 10) {
            notes.push(`      ... and ${stats.turnsFound - 10} more turn(s)`)
          }
          dashboard.addDryRunNotes(notes)
        } else {
          writeOut(
            `${ui.statusLine(
              longTurns ? 'warn' : 'info',
              `[${adapter.id}] 每回合超过 ${LEGACY_TURN_REQUEST_LIMIT} 条的部分（本地估算，未核对服务端）`
            )}\n${ui.railLine(`    turns=${longTurns}  requests=${tailRequests}  tokens=${tailTokens}`, 6)}\n`
          )
          for (const sample of samples) writeOut(ui.railLine(sample, 6) + '\n')
          if (stats.turnsFound > 10)
            writeOut(ui.railLine(`    ... and ${stats.turnsFound - 10} more turn(s)`, 6) + '\n')
        }
      }
      if (abortedEarly) break
    }

    const totalSessions = adapterStats.reduce((sum, item) => sum + item.scannedSessions, 0)
    const totalTurns = adapterStats.reduce((sum, item) => sum + item.turnsFound, 0)
    const totalRequests = adapterStats.reduce((sum, item) => sum + item.requestsFound, 0)

    if (options.dryRun) {
      if (live) {
        dashboard.finish({ phase: 'hidden' })
      } else {
        if (syncAdapters.length > 1) {
          writeOut(`${ui.railLine()}\n`)
          progress.finish({
            label: '扫描进度',
            completed: syncAdapters.length,
            total: syncAdapters.length,
            labelWidth: 10,
          })
          writeOut(
            `${ui.statusLine(
              'info',
              `Dry-run total across ${syncAdapters.length} harnesses: ${totalSessions} session(s), ${totalTurns} turn(s), ${totalRequests} request(s).`
            )}\n`
          )
        }
        if (!embedded) {
          writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
        }
      }
      return {
        adapterStats,
        totalSessions,
        totalTurns,
        totalRequests,
        exitCode: 0,
      }
    }

    if (totalTurns === 0) {
      const pending = config.disabled ? {} : await spool.countPendingByUpstream(names)
      const pendingMax = Math.max(0, ...Object.values(pending))
      if (pendingMax > 0) {
        let drainTotal = pendingMax
        let drainCompleted = 0
        const flushSummary = await reporter.flush({
          upstreams: names,
          historical: true,
          onProgress: (step) => {
            drainTotal = Math.max(drainTotal, step.total)
            drainCompleted = Math.min(drainTotal, step.completed)
            dashboard.updateFinalFlush({
              completedTurns: drainCompleted,
              totalTurns: drainTotal,
              sent: step.sent,
              duplicates: step.duplicates,
              deferred: step.deferred,
              dropped: step.dropped,
            })
          },
        })
        await commitScans(!hasFailures(flushSummary))
        if (live) {
          const incomplete = hasFailures(flushSummary)
          const finalTotal = Math.max(
            drainTotal,
            flushSummary.sent + flushSummary.duplicates + flushSummary.deferred + flushSummary.dropped
          )
          const finalCompleted = incomplete
            ? Math.min(drainCompleted, Math.max(0, finalTotal - flushSummary.remaining))
            : finalTotal
          dashboard.finish({
            phase: incomplete ? 'incomplete' : 'done',
            completedTurns: finalCompleted,
            totalTurns: finalTotal,
            sent: flushSummary.sent,
            duplicates: flushSummary.duplicates,
            deferred: flushSummary.deferred,
            dropped: flushSummary.dropped,
            remaining: flushSummary.remaining,
            ...(flushSummary.upstreams ? { upstreams: flushSummary.upstreams } : {}),
          })
        } else {
          writeOut(formatFlushSummary('Flush result', flushSummary, ui))
          if (!embedded) writeOut(ui.footer() + '\n')
        }
        return {
          adapterStats,
          totalSessions,
          totalTurns,
          totalRequests,
          flushSummary,
          exitCode: hasFailures(flushSummary) ? 1 : 0,
        }
      }
      await reporter.flushProjectLabels(reporter.getTargetUpstreams(targetUpstreams))
      await commitScans(true)
      if (live) {
        dashboard.finish({ phase: 'done', noNewData: true })
      } else if (!embedded) {
        writeOut(
          `${ui.railLine()}\n${ui.statusLine('info', '扫描完成，没有需要上报的新增会话记录。')}\n${ui.railLine()}\n${ui.footer()}\n`
        )
      }
      return {
        adapterStats,
        totalSessions,
        totalTurns: 0,
        totalRequests: 0,
        exitCode: 0,
      }
    }

    if (!live) {
      writeOut(`${ui.railLine()}\n`)
    }
    const summary = canSend
      ? await delivery.finish(abortedEarly)
      : await reporter.flush()
    abortedEarly ||= delivery.paused
    if (live) {
      if (!canSend) {
        dashboard.finish({
          phase: config.disabled ? 'done' : hasFailures(summary) ? 'incomplete' : 'done',
          completedTurns: summary.sent + summary.duplicates,
          totalTurns: Math.max(
            totalTurns,
            summary.sent + summary.duplicates + summary.deferred + summary.dropped
          ),
          sent: summary.sent,
          duplicates: summary.duplicates,
          deferred: summary.deferred,
          dropped: summary.dropped,
          remaining: summary.remaining,
          ...(summary.upstreams ? { upstreams: summary.upstreams } : {}),
          ...(config.disabled ? { noNewData: true } : {}),
        })
      }
    } else {
      writeOut(formatFlushSummary('Flush result', summary, ui))
      if (abortedEarly) {
        writeOut(
          `${ui.statusLine(
            'warn',
            '同步提前中断，请检查上游连接、鉴权、服务端版本和请求体大小限制。恢复后重新运行 `toktaken sync` 即可续传剩余数据。'
          )}\n`
        )
      }
    }

    const exitCode = abortedEarly || (!config.disabled && hasFailures(summary)) ? 1 : 0
    await commitScans(exitCode === 0)

    if (!embedded && !live) {
      writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
    }

    return {
      adapterStats,
      totalSessions,
      totalTurns,
      totalRequests,
      flushSummary: summary,
      exitCode,
    }
  } finally {
    dashboard.dispose()
    progress.clear()
  }
}

function hasFailures(summary: FlushSummary): boolean {
  return (
    summary.deferred > 0 ||
    summary.dropped > 0 ||
    Boolean(summary.upstreams?.some((u) => u.remaining > 0))
  )
}

function deliveryKey(turn: TelemetryTurnIngestInput): string {
  return JSON.stringify(sanitizedTurnIdentity(turn))
}

function sessionKey(turn: TelemetryTurnIngestInput): string {
  const { harness, sessionId } = sanitizedTurnIdentity(turn)
  return JSON.stringify([harness, sessionId])
}

/**
 * Maps each SessionCursor update to the turn index within its harness batch whose
 * successful delivery guarantees all turns belonging to that session have been flushed.
 */
function indexCursorCommitPoints(
  batch: HarnessSessionBatch,
  partial: boolean
): Map<number, SessionCursor[]> {
  const lastTurnIndexBySession = new Map<string, number>()
  for (const [idx, turn] of batch.turns.entries()) {
    lastTurnIndexBySession.set(turn.sessionId, idx)
  }

  const byCommitIndex = new Map<number, SessionCursor[]>()

  for (const cursor of partial
    ? (batch.partialCursorUpdates ?? batch.cursorUpdates)
    : batch.cursorUpdates) {
    // Claude, OpenClaw and older exports keep subagent/source watermarks under
    // synthetic keys while emitting turns with the parent sessionId.
    const parent = cursor.sessionId.split(/:(?:agent|subagent|source):/, 1)[0]!
    const resolvedIndex =
      lastTurnIndexBySession.get(cursor.sessionId) ?? lastTurnIndexBySession.get(parent)
    // A filtered-out session cannot borrow another session's acknowledgement.
    if (resolvedIndex === undefined) continue
    const bucket = byCommitIndex.get(resolvedIndex)
    if (bucket) {
      bucket.push(cursor)
    } else {
      byCommitIndex.set(resolvedIndex, [cursor])
    }
  }

  return byCommitIndex
}

function createDelivery(params: {
  reporter: TelemetryReporter
  spool: DiskSpoolStore
  cursorStore: FileCursorStore
  targetUpstreams: readonly string[] | undefined
  progress: SyncProgressRenderer
  dashboard: SyncDashboardRenderer
  names: string[]
}) {
  const {
    reporter,
    spool,
    cursorStore,
    targetUpstreams,
    progress,
    dashboard,
    names: initialTargetNames,
  } = params
  const resolvedTargets = reporter
    .getEnabledUpstreams()
    .filter((u) => initialTargetNames.includes(u.name))
  const progressLabel = targetUpstreams?.length === 1 ? `上传 ${targetUpstreams[0]!}` : '上传进度'
  const canAdvanceCursors = resolvedTargets.length === reporter.getEnabledUpstreams().length
  const run = new FlushRun()
  // An old spool file may be drained before its transcript is reached. Remember
  // only identities and outcomes, also covering repeated turns in overlapping sources.
  const confirmed = new Map<string, boolean>()
  const failedWireSessions = new Set<string>()
  const wireKey = (name: string, turn: TelemetryTurnIngestInput) => JSON.stringify([name, deliveryKey(turn)])
  const wireSession = (name: string, turn: TelemetryTurnIngestInput) => JSON.stringify([name, sessionKey(turn)])
  const failedSessions = new Set<string>()
  const aggregatedByUpstream = new Map<string, UpstreamFlushSummary>(
    resolvedTargets.map((u) => [
      u.name,
      {
        name: u.name,
        apiUrl: u.apiUrl,
        sent: 0,
        duplicates: 0,
        deferred: 0,
        dropped: 0,
        remaining: 0,
      },
    ])
  )

  const sumAggregated = () => {
    let sent = 0
    let duplicates = 0
    let deferred = 0
    let dropped = 0
    for (const agg of aggregatedByUpstream.values()) {
      sent += agg.sent
      duplicates += agg.duplicates
      deferred += agg.deferred
      dropped += agg.dropped
    }
    return { sent, duplicates, deferred, dropped }
  }

  let missingDeliveries = 0
  let completedBeforeChunk = 0
  let displayTotal = 0
  async function send(batch: UploadChunk) {
    const activeTargetNames = initialTargetNames.filter((name) => !run.state(name).paused)
    const chunkTurns = batch.turns
    const prepared = new Map<string, Map<string, { turn: string; session: string }>>()
    const queued = await reporter.enqueueTurns(chunkTurns, {
      ...(targetUpstreams ? { targetUpstreams } : {}),
      onPrepared(source, payload, name) {
        const sourceKey = deliveryKey(source)
        const targets = prepared.get(sourceKey) ?? new Map()
        const turn = wireKey(name, payload)
        targets.set(name, { turn, session: wireSession(name, payload) })
        prepared.set(sourceKey, targets)
        return !confirmed.has(turn)
      },
    })
    const skippedInChunk = Math.max(0, chunkTurns.length - queued)
    const baseTotals = sumAggregated()

    let chunkMaxDue = queued
    const chunkSummary = await reporter.flush({
      upstreams: activeTargetNames,
      run,
      historical: true,
      deferLabels: true,
      onDelivery: (turn, deliveries) => {
        for (const [name, { status }] of Object.entries(deliveries)) {
          if (!initialTargetNames.includes(name)) continue
          const key = wireKey(name, turn)
          const success = status === 'sent' || status === 'duplicate'
          if (!success) failedWireSessions.add(wireSession(name, turn))
          confirmed.set(key, success && confirmed.get(key) !== false)
        }
      },
      onProgress: (step) => {
        displayTotal += Math.max(0, step.total - chunkMaxDue)
        chunkMaxDue = Math.max(chunkMaxDue, step.total)
        const currentCompleted = Math.min(
          displayTotal,
          completedBeforeChunk + skippedInChunk + step.completed
        )
        dashboard.updateStreamingUpload({
          completedTurns: currentCompleted,
          discoveredTurns: displayTotal,
          sent: baseTotals.sent + step.sent,
          duplicates: baseTotals.duplicates + step.duplicates,
          deferred: baseTotals.deferred + step.deferred,
          dropped: baseTotals.dropped + step.dropped,
        })
      },
    })

    for (const u of chunkSummary.upstreams ?? []) {
      const agg = aggregatedByUpstream.get(u.name)
      if (agg) {
        if (u.pauseReason) agg.pauseReason = u.pauseReason
        agg.sent += u.sent
        agg.duplicates += u.duplicates
        agg.deferred += u.deferred
        agg.dropped += u.dropped
        agg.remaining = u.remaining
      }
    }

    for (const turn of chunkTurns) {
      const targets = prepared.get(deliveryKey(turn))
      const missing = !targets || targets.size !== initialTargetNames.length ||
        [...targets.values()].some((t) => !confirmed.has(t.turn))
      if (missing || [...targets.values()].some((t) => !confirmed.get(t.turn) || failedWireSessions.has(t.session)))
        failedSessions.add(sessionKey(turn))
      if (missing) missingDeliveries++
    }

    const remainingActiveUpstreams = initialTargetNames.filter((name) => !run.state(name).paused)

    if (remainingActiveUpstreams.length > 0) {
      completedBeforeChunk = Math.min(
        displayTotal,
        completedBeforeChunk + skippedInChunk + chunkMaxDue
      )
    } else {
      const maxFinishedInChunk = Math.max(
        0,
        ...(chunkSummary.upstreams ?? []).map((u) => u.sent + u.duplicates + u.dropped)
      )
      completedBeforeChunk = Math.min(
        displayTotal,
        completedBeforeChunk + skippedInChunk + Math.min(chunkMaxDue, maxFinishedInChunk)
      )
    }

    const postChunkTotals = sumAggregated()
    dashboard.updateStreamingUpload({
      completedTurns: completedBeforeChunk,
      discoveredTurns: displayTotal,
      ...postChunkTotals,
    })

    await commit(batch, batch.commits)
    return remainingActiveUpstreams.length === 0
  }

  async function commit(batch: UploadChunk, candidates: CursorCommit[]) {
    if (!canAdvanceCursors || !candidates.length) return
    const ready: SessionCursor[] = []
    for (const { key, updates } of candidates) {
      if (!failedSessions.has(key)) ready.push(...updates)
    }
    if (ready.length) {
      await cursorStore.setSessions(batch.harnessId, ready)
      batch.scanState?.confirm(ready)
    }
  }

  async function finish(abortedEarly = false): Promise<FlushSummary> {
    const preFinishTotals = sumAggregated()
    dashboard.updateFinalFlush({
      completedTurns: completedBeforeChunk,
      totalTurns: displayTotal,
      ...preFinishTotals,
    })

    await reporter.flushProjectLabels(resolvedTargets)
    for (const target of resolvedTargets) {
      if (target.localId && await spool.upgradeRequired(target.localId))
        aggregatedByUpstream.get(target.name)!.pauseReason = 'E_CLIENT_UPGRADE_REQUIRED'
    }
    const finalRemainingTotal = await spool.count()
    const finalPendingByUpstream = await spool.countPendingByUpstream(initialTargetNames)

    let sent = 0
    let duplicates = 0
    let deferred = 0
    let dropped = 0
    const upstreamSummaries: UpstreamFlushSummary[] = []

    for (const name of initialTargetNames) {
      const agg = aggregatedByUpstream.get(name)!
      agg.remaining = finalPendingByUpstream[name] ?? 0
      // Paused upstreams have pending files staged by later chunks too.
      agg.deferred = Math.max(agg.deferred, agg.remaining)
      sent += agg.sent
      duplicates += agg.duplicates
      deferred += agg.deferred
      dropped += agg.dropped
      upstreamSummaries.push(agg)
    }

    const targetMaxRemaining = upstreamSummaries.reduce((max, u) => Math.max(max, u.remaining), 0)
    // Absence of a delivery event (for example a malformed empty turn) is never success.
    deferred += missingDeliveries
    const hasIncompleteDelivery = deferred > 0 || dropped > 0
    const finalCompleted = hasIncompleteDelivery
      ? Math.min(completedBeforeChunk, Math.max(0, displayTotal - targetMaxRemaining))
      : displayTotal
    const finalAborted = abortedEarly || initialTargetNames.some((name) => run.state(name).paused)

    if (dashboard.live) {
      dashboard.finish({
        phase: hasIncompleteDelivery || finalAborted ? 'incomplete' : 'done',
        completedTurns: finalCompleted,
        totalTurns: displayTotal,
        sent,
        duplicates,
        deferred,
        dropped,
        remaining: finalRemainingTotal,
        upstreams: upstreamSummaries,
        abortedEarly: finalAborted,
      })
    } else {
      progress.finish({
        label: progressLabel,
        completed: finalCompleted,
        total: displayTotal,
        labelWidth: 10,
        incomplete: hasIncompleteDelivery,
      })
    }

    return {
      sent,
      duplicates,
      deferred,
      dropped,
      remaining: finalRemainingTotal,
      upstreams: upstreamSummaries,
    }
  }
  return {
    send,
    commit,
    finish,
    discover(count: number) {
      displayTotal += count
      dashboard.discoverTurns(count)
    },
    get paused() {
      return initialTargetNames.some((name) => run.state(name).paused)
    },
  }
}
