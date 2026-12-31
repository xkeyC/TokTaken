import type { UpstreamFlushSummary } from '@toktaken/harness-core'
import {
  computeProgressSnapshot,
  formatDeterminateBar,
  formatIndeterminateBar,
  formatProgressCount,
} from './progress.js'
import {
  displayWidth,
  formatFramedHeader,
  padEndDisplay,
  truncateAnsiDisplay,
  type CliUi,
} from './ui.js'

const SYNC_START = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

export type AdapterScanStatus = 'pending' | 'scanning' | 'done' | 'empty' | 'skipped'

export interface AdapterDashboardState {
  id: string
  displayName: string
  status: AdapterScanStatus
  scanCompleted: number
  scanTotal: number
  scannedSessions: number
  turnsFound: number
  requestsFound: number
  skippedReason?: string
}

export type UploadPhase = 'hidden' | 'idle' | 'streaming' | 'flushing' | 'done' | 'incomplete'

export interface UploadDashboardState {
  phase: UploadPhase
  label: string
  discoveredTurns: number
  completedTurns: number
  totalTurns: number
  sent: number
  duplicates: number
  deferred: number
  dropped: number
  remaining: number
  uploadStartedAtMs?: number
  upstreams?: UpstreamFlushSummary[]
  abortedEarly?: boolean
  noNewData?: boolean
  disabled?: boolean
}

export interface SyncDashboardState {
  title: string
  dryRun: boolean
  embedded: boolean
  finished: boolean
  startedAtMs: number
  nowMs: number
  animTick: number
  adapters: AdapterDashboardState[]
  upload: UploadDashboardState
  dryRunNotes: string[]
}

export interface RenderSyncDashboardOptions {
  maxRows?: number
}

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function formatSingleFramedRow(ui: CliUi, content: string): string {
  const innerWidth = Math.max(10, ui.width - 6)
  const safe = displayWidth(content) > innerWidth ? truncateAnsiDisplay(content, innerWidth) : content
  return ui.railLine(safe)
}

function formatUploadRate(upload: UploadDashboardState, nowMs: number): string | undefined {
  if (upload.uploadStartedAtMs === undefined || upload.completedTurns <= 0) return undefined
  const elapsedMs = nowMs - upload.uploadStartedAtMs
  if (elapsedMs < 500) return undefined
  const rate = Math.round((upload.completedTurns * 1000) / elapsedMs)
  if (rate <= 0) return undefined
  return `${formatProgressCount(rate)} turns/s`
}

function formatAdapterRow(
  adapter: AdapterDashboardState,
  idColWidth: number,
  animTick: number,
  ui: CliUi
): string {
  const innerWidth = Math.max(10, ui.width - 6)
  const safeId =
    displayWidth(adapter.id) > idColWidth
      ? truncateAnsiDisplay(adapter.id, idColWidth)
      : padEndDisplay(adapter.id, idColWidth)

  let icon: string
  let styledId: string
  switch (adapter.status) {
    case 'pending':
      icon = ui.dim('·')
      styledId = ui.dim(safeId)
      break
    case 'scanning':
      icon = ui.cyan(SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]!)
      styledId = ui.bold(safeId)
      break
    case 'done':
      icon = ui.green('✓')
      styledId = safeId
      break
    case 'empty':
      icon = ui.dim('○')
      styledId = ui.dim(safeId)
      break
    case 'skipped':
      icon = ui.yellow('!')
      styledId = ui.yellow(safeId)
      break
  }

  const prefix = `    ${icon} ${styledId}  `
  const rightBudget = Math.max(12, innerWidth - 4 - 2 - idColWidth - 2)

  let detail = ''
  if (adapter.status === 'pending') {
    detail = ui.dim('等待扫描')
  } else if (adapter.status === 'empty') {
    detail = ui.dim('无新增会话')
  } else if (adapter.status === 'skipped') {
    const reason = adapter.skippedReason ? `已跳过: ${adapter.skippedReason}` : '已跳过'
    detail = ui.yellow(truncateAnsiDisplay(reason, rightBudget))
  } else if (adapter.status === 'done') {
    const full = `${formatProgressCount(adapter.scannedSessions)} 会话 · ${formatProgressCount(adapter.turnsFound)} turns · ${formatProgressCount(adapter.requestsFound)} reqs`
    const compact = `${formatProgressCount(adapter.scannedSessions)} 会话 · ${formatProgressCount(adapter.turnsFound)} turns`
    detail = displayWidth(full) <= rightBudget ? full : truncateAnsiDisplay(compact, rightBudget)
  } else {
    // status === 'scanning'
    if (adapter.scanTotal > 0) {
      const snap = computeProgressSnapshot(adapter.scanCompleted, adapter.scanTotal)
      const pctText = `${String(snap.percent).padStart(3, ' ')}%`
      const basePlain = `${pctText} · ${formatProgressCount(snap.completed)}/${formatProgressCount(snap.total)}`
      const turnsSuffix =
        adapter.turnsFound > 0 ? ` · ${formatProgressCount(adapter.turnsFound)} turns` : ''
      const fullPlain = `${basePlain}${turnsSuffix}`

      const useFull = rightBudget - displayWidth(fullPlain) - 2 >= 8
      const chosenPlain = useFull ? fullPlain : basePlain
      const barWidth = Math.max(6, Math.min(18, rightBudget - displayWidth(chosenPlain) - 2))
      const bar = formatDeterminateBar(snap.percent, barWidth, ui)
      const statsStyled = useFull && turnsSuffix
        ? `${ui.bold(ui.cyan(pctText))} ${ui.dim('·')} ${formatProgressCount(snap.completed)}${ui.dim('/')}${formatProgressCount(snap.total)} ${ui.dim('·')} ${ui.dim(`${formatProgressCount(adapter.turnsFound)} turns`)}`
        : `${ui.bold(ui.cyan(pctText))} ${ui.dim('·')} ${formatProgressCount(snap.completed)}${ui.dim('/')}${formatProgressCount(snap.total)}`
      detail = `${bar}  ${statsStyled}`
    } else {
      const label = '发现会话中...'
      const barWidth = Math.max(6, Math.min(14, rightBudget - displayWidth(label) - 2))
      const bar = formatIndeterminateBar(barWidth, animTick, ui, { active: true })
      detail = `${bar}  ${ui.dim(label)}`
    }
  }

  return formatSingleFramedRow(ui, `${prefix}${detail}`)
}

function buildUploadRows(state: SyncDashboardState, ui: CliUi): string[] {
  const { upload, animTick, nowMs } = state
  if (upload.phase === 'hidden') return []

  const innerWidth = Math.max(10, ui.width - 6)
  const rowBudget = Math.max(16, innerWidth - 4)
  const rateText = formatUploadRate(upload, nowMs)
  const rows: string[] = [ui.railLine()]

  const uploadActive = upload.phase === 'streaming' && upload.discoveredTurns > upload.completedTurns
  // Upload section header
  let statusBadge: string
  switch (upload.phase) {
    case 'idle':
      statusBadge = upload.disabled ? ui.dim('上报已禁用') : ui.dim('等待数据')
      break
    case 'streaming':
      if (uploadActive) {
        statusBadge = rateText
          ? `${ui.cyan('流式上传中')} ${ui.dim(`· ${rateText}`)}`
          : ui.cyan('流式上传中')
      } else {
        statusBadge = rateText
          ? `${ui.cyan('等待下一批')} ${ui.dim(`· ${rateText}`)}`
          : ui.cyan('等待下一批')
      }
      break
    case 'flushing':
      statusBadge = rateText
        ? `${ui.cyan('收尾上传中')} ${ui.dim(`· ${rateText}`)}`
        : ui.cyan('收尾上传中')
      break
    case 'done':
      statusBadge = upload.noNewData ? ui.dim('无需上报') : ui.green('已完成')
      break
    case 'incomplete':
      statusBadge = ui.yellow('部分未完成')
      break
  }
  rows.push(formatSingleFramedRow(ui, `  ${ui.bold(upload.label)}  ${statusBadge}`))

  // Upload progress bar row
  if (upload.phase === 'idle') {
    if (upload.disabled) {
      rows.push(formatSingleFramedRow(ui, `    ${ui.dim('已配置禁用上报，仅完成本地扫描。')}`))
    } else {
      const hint = '等待扫描发现新增会话...'
      const barWidth = Math.max(8, Math.min(20, rowBudget - displayWidth(hint) - 2))
      const bar = formatIndeterminateBar(barWidth, animTick, ui, { active: false })
      rows.push(formatSingleFramedRow(ui, `    ${bar}  ${ui.dim(hint)}`))
    }
  } else if (upload.phase === 'streaming') {
    // M3 indeterminate streaming bar: total turns across unscanned files is not yet known.
    const pending = Math.max(0, upload.discoveredTurns - upload.completedTurns)
    const basePlain = `已确认 ${formatProgressCount(upload.completedTurns)} · 待发 ${formatProgressCount(pending)}`
    const breakdownPlain =
      upload.sent > 0 || upload.duplicates > 0
        ? ` · 新增 ${formatProgressCount(upload.sent)} · 重复 ${formatProgressCount(upload.duplicates)}`
        : ''
    const fullPlain = `${basePlain}${breakdownPlain}`
    const useFull = Boolean(breakdownPlain) && rowBudget - displayWidth(fullPlain) - 2 >= 10
    const chosenPlain = useFull ? fullPlain : basePlain
    const barWidth = Math.max(8, Math.min(20, rowBudget - displayWidth(chosenPlain) - 2))
    const bar = formatIndeterminateBar(barWidth, animTick, ui, { active: true })

    const baseStyled = `已确认 ${ui.bold(formatProgressCount(upload.completedTurns))} ${ui.dim('·')} 待发 ${formatProgressCount(pending)}`
    const statsStyled = useFull
      ? `${baseStyled} ${ui.dim('·')} ${ui.dim(`新增 ${formatProgressCount(upload.sent)} · 重复 ${formatProgressCount(upload.duplicates)}`)}`
      : baseStyled
    rows.push(formatSingleFramedRow(ui, `    ${bar}  ${statsStyled}`))
  } else if (upload.phase === 'flushing') {
    const snap = computeProgressSnapshot(upload.completedTurns, upload.totalTurns)
    const pctText = `${String(snap.percent).padStart(3, ' ')}%`
    const statsPlain = `${pctText} · ${formatProgressCount(snap.completed)}/${formatProgressCount(snap.total)} · 剩余 ${formatProgressCount(snap.remaining)}`
    const barWidth = Math.max(8, Math.min(20, rowBudget - displayWidth(statsPlain) - 2))
    const bar = formatDeterminateBar(snap.percent, barWidth, ui)
    const statsStyled = `${ui.bold(ui.cyan(pctText))} ${ui.dim('·')} ${formatProgressCount(snap.completed)}${ui.dim('/')}${formatProgressCount(snap.total)} ${ui.dim('·')} 剩余 ${formatProgressCount(snap.remaining)}`
    rows.push(formatSingleFramedRow(ui, `    ${bar}  ${statsStyled}`))
  } else if (upload.phase === 'done' && upload.noNewData) {
    rows.push(formatSingleFramedRow(ui, `    ${ui.dim('扫描完成，没有需要上报的新增会话记录。')}`))
  } else {
    // phase === 'done' || phase === 'incomplete'
    const incomplete = upload.phase === 'incomplete'
    const snap = computeProgressSnapshot(upload.completedTurns, upload.totalTurns)
    const pctText = `${String(snap.percent).padStart(3, ' ')}%`
    const statsPlain = `${pctText} · ${formatProgressCount(snap.completed)}/${formatProgressCount(snap.total)} · 剩余 ${formatProgressCount(snap.remaining)}`
    const barWidth = Math.max(8, Math.min(20, rowBudget - displayWidth(statsPlain) - 2))
    const bar = formatDeterminateBar(snap.percent, barWidth, ui, { incomplete })
    const pctStyled = incomplete ? ui.yellow(pctText) : ui.green(pctText)
    const remStyled =
      snap.remaining === 0
        ? ui.dim('剩余 0')
        : ui.yellow(`剩余 ${formatProgressCount(snap.remaining)}`)
    const statsStyled = `${ui.bold(pctStyled)} ${ui.dim('·')} ${formatProgressCount(snap.completed)}${ui.dim('/')}${formatProgressCount(snap.total)} ${ui.dim('·')} ${remStyled}`
    rows.push(formatSingleFramedRow(ui, `    ${bar}  ${statsStyled}`))

    const summaryLine =
      `新增 ${formatProgressCount(upload.sent)} · 重复 ${formatProgressCount(upload.duplicates)} · 延后 ${formatProgressCount(upload.deferred)} · 丢弃 ${formatProgressCount(upload.dropped)}` +
      (upload.remaining > 0 ? ` · 队列剩余 ${formatProgressCount(upload.remaining)}` : '')
    rows.push(formatSingleFramedRow(ui, `    ${ui.dim(summaryLine)}`))

    for (const upstream of upload.upstreams ?? []) {
      if (upstream.pauseReason) {
        const msg =
          upstream.name +
          (upstream.pauseReason === 'E_CLIENT_UPGRADE_REQUIRED'
            ? ' 已暂停上报，请升级 TokTaken 客户端。'
            : ' 已暂停上报，project-name-mode 必须为 partial 或 full。')
        rows.push(formatSingleFramedRow(ui, `    ${ui.yellow('!')} ${msg}`))
      }
    }

    if (upload.upstreams && upload.upstreams.length > 1) {
      for (const u of upload.upstreams) {
        const origin = safeOrigin(u.apiUrl)
        const line = `${u.name.padEnd(14)} sent=${u.sent}, dup=${u.duplicates}, def=${u.deferred}, drop=${u.dropped}, rem=${u.remaining} ${ui.dim(`(${origin})`)}`
        rows.push(formatSingleFramedRow(ui, `    ${line}`))
      }
    }

    if (upload.abortedEarly) {
      rows.push(
        formatSingleFramedRow(
          ui,
          `    ${ui.yellow('!')} 同步提前中断，请检查上游连接与鉴权，恢复后重新运行 \`toktaken sync\` 续传。`
        )
      )
    }
  }

  return rows
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

export function renderSyncDashboardLines(
  state: SyncDashboardState,
  ui: CliUi,
  options: RenderSyncDashboardOptions = {}
): string[] {
  const lines: string[] = []
  const elapsedText = formatElapsedClock(state.nowMs - state.startedAtMs)

  if (!state.embedded) {
    lines.push(
      formatFramedHeader(
        ui.useColor,
        ui.width,
        '╭',
        '╮',
        ui.bold(ui.cyan(state.title)),
        ui.dim(elapsedText)
      )
    )
    lines.push(ui.railLine())
  }

  // Scan section header
  const totalAdapters = state.adapters.length
  const completedAdapters = state.adapters.filter(
    (a) => a.status !== 'pending' && a.status !== 'scanning'
  ).length
  const activeIdx = state.adapters.findIndex((a) => a.status === 'scanning')
  const allScanDone = totalAdapters > 0 && completedAdapters === totalAdapters
  let scanBadge = ''
  if (totalAdapters > 1) {
    if (allScanDone) {
      scanBadge = `${ui.green(`${totalAdapters}/${totalAdapters} · 已完成`)}`
    } else if (activeIdx >= 0) {
      scanBadge = ui.cyan(`${activeIdx + 1}/${totalAdapters}`)
    } else {
      scanBadge = ui.dim(`${completedAdapters}/${totalAdapters}`)
    }
  } else if (allScanDone) {
    scanBadge = ui.green('已完成')
  } else {
    scanBadge = ui.cyan('扫描中')
  }
  const dryRunTag = state.dryRun ? ` ${ui.dim('· 仅扫描预览')}` : ''
  lines.push(formatSingleFramedRow(ui, `  ${ui.bold('数据源扫描')}  ${scanBadge}${dryRunTag}`))

  const uploadRows = buildUploadRows(state, ui)
  const noteRows = state.finished
    ? state.dryRunNotes.map((note) => formatSingleFramedRow(ui, note))
    : []
  const footerRowsCount = state.embedded ? 0 : 2
  const fixedRowsCount = lines.length + uploadRows.length + noteRows.length + footerRowsCount

  const maxRows = options.maxRows
  const adapterBudget =
    typeof maxRows === 'number' && Number.isFinite(maxRows)
      ? Math.max(2, maxRows - fixedRowsCount)
      : state.adapters.length

  const idColWidth = Math.min(
    18,
    Math.max(8, ...state.adapters.map((a) => displayWidth(a.id)))
  )

  if (state.adapters.length <= adapterBudget) {
    for (const adapter of state.adapters) {
      lines.push(formatAdapterRow(adapter, idColWidth, state.animTick, ui))
    }
  } else {
    // Viewport height protection: prioritize active scanning row + finished non-empty rows,
    // folding excess pending / empty rows into a compact summary row so cursor-up never overflows.
    const visible: AdapterDashboardState[] = []
    let hiddenPending = 0
    let hiddenDone = 0
    const slotLimit = Math.max(1, adapterBudget - 1)

    for (const adapter of state.adapters) {
      if (adapter.status === 'scanning') {
        visible.push(adapter)
      }
    }
    for (const adapter of state.adapters) {
      if (adapter.status === 'scanning') continue
      if (visible.length < slotLimit && adapter.status !== 'pending') {
        visible.push(adapter)
      } else if (adapter.status === 'pending') {
        hiddenPending++
      } else {
        hiddenDone++
      }
    }

    // Preserve original adapter order
    const visibleSet = new Set(visible)
    for (const adapter of state.adapters) {
      if (visibleSet.has(adapter)) {
        lines.push(formatAdapterRow(adapter, idColWidth, state.animTick, ui))
      }
    }

    const parts: string[] = []
    if (hiddenDone > 0) parts.push(`另有 ${hiddenDone} 个已完成`)
    if (hiddenPending > 0) parts.push(`其余 ${hiddenPending} 个等待扫描`)
    if (parts.length > 0) {
      lines.push(formatSingleFramedRow(ui, `    ${ui.dim(`… ${parts.join(' · ')}`)}`))
    }
  }

  for (const row of uploadRows) {
    lines.push(row)
  }
  for (const row of noteRows) {
    lines.push(row)
  }

  if (!state.embedded) {
    lines.push(ui.railLine())
    const totalSessions = state.adapters.reduce((sum, a) => sum + a.scannedSessions, 0)
    const totalTurns = state.adapters.reduce((sum, a) => sum + a.turnsFound, 0)
    const totalRequests = state.adapters.reduce((sum, a) => sum + a.requestsFound, 0)

    let footerText: string
    if (state.finished) {
      if (state.upload.abortedEarly || state.upload.phase === 'incomplete') {
        footerText = `中断 · ${formatProgressCount(totalSessions)} 会话 · ${formatProgressCount(totalTurns)} turns · ${formatProgressCount(totalRequests)} reqs`
      } else if (totalTurns === 0 && state.upload.noNewData) {
        footerText = `完成 · ${formatProgressCount(totalSessions)} 会话 · 无新增记录`
      } else {
        footerText = `完成 · ${formatProgressCount(totalSessions)} 会话 · ${formatProgressCount(totalTurns)} turns · ${formatProgressCount(totalRequests)} reqs`
      }
    } else {
      footerText = `共扫描 ${formatProgressCount(totalSessions)} 会话 · ${formatProgressCount(totalTurns)} turns · ${formatProgressCount(totalRequests)} reqs`
    }

    lines.push(
      formatFramedHeader(ui.useColor, ui.width, '╰', '╯', ui.dim(footerText))
    )
  }

  return lines
}

export interface SyncDashboardRendererOptions {
  writeOut: (chunk: string) => void
  ui: CliUi
  live: boolean
  title: string
  adapters: ReadonlyArray<{ id: string; displayName: string }>
  uploadLabel: string
  dryRun?: boolean
  disabled?: boolean
  embedded?: boolean
  throttleMs?: number
  animationIntervalMs?: number
  getViewportRows?: () => number | undefined
  now?: () => number
}

export class SyncDashboardRenderer {
  private readonly writeOut: (chunk: string) => void
  private readonly ui: CliUi
  readonly live: boolean
  private readonly throttleMs: number
  private readonly animationIntervalMs: number
  private readonly getViewportRows: () => number | undefined
  private readonly now: () => number
  private readonly state: SyncDashboardState
  private renderedLines = 0
  private lastPaintMs = 0
  private cursorHidden = false
  private disposed = false
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly onProcessExit = () => {
    this.restoreCursor()
  }

  constructor(options: SyncDashboardRendererOptions) {
    this.writeOut = options.writeOut
    this.ui = options.ui
    this.live = options.live
    this.throttleMs = options.throttleMs ?? 60
    this.animationIntervalMs = options.animationIntervalMs ?? 100
    this.getViewportRows =
      options.getViewportRows ??
      (() => (process.stdout.isTTY ? process.stdout.rows : undefined))
    this.now = options.now ?? (() => Date.now())
    const startedAtMs = this.now()
    this.state = {
      title: options.title,
      dryRun: Boolean(options.dryRun),
      embedded: Boolean(options.embedded),
      finished: false,
      startedAtMs,
      nowMs: startedAtMs,
      animTick: 0,
      adapters: options.adapters.map((a) => ({
        id: a.id,
        displayName: a.displayName,
        status: 'pending',
        scanCompleted: 0,
        scanTotal: 0,
        scannedSessions: 0,
        turnsFound: 0,
        requestsFound: 0,
      })),
      upload: {
        phase: options.dryRun ? 'hidden' : 'idle',
        label: options.uploadLabel,
        discoveredTurns: 0,
        completedTurns: 0,
        totalTurns: 0,
        sent: 0,
        duplicates: 0,
        deferred: 0,
        dropped: 0,
        remaining: 0,
        ...(options.disabled ? { disabled: true } : {}),
      },
      dryRunNotes: [],
    }
  }

  start(): void {
    if (!this.live || this.disposed) return
    if (!this.state.embedded && this.renderedLines === 0) {
      this.writeOut('\n')
    }
    if (!this.cursorHidden) {
      this.writeOut(HIDE_CURSOR)
      this.cursorHidden = true
      process.on('exit', this.onProcessExit)
    }
    this.repaint(true)
    if (this.animationIntervalMs > 0) {
      this.timer = setInterval(() => {
        if (this.disposed || this.state.finished) return
        this.state.animTick++
        this.repaint(true)
      }, this.animationIntervalMs)
      this.timer.unref?.()
    }
  }

  beginAdapter(adapterId: string): void {
    const row = this.findAdapter(adapterId)
    if (!row) return
    row.status = 'scanning'
    this.repaint(true)
  }

  updateAdapterScan(
    adapterId: string,
    progress: { completed: number; total: number }
  ): void {
    const row = this.findAdapter(adapterId)
    if (!row) return
    row.status = 'scanning'
    row.scanCompleted = progress.completed
    row.scanTotal = progress.total
    const isBoundary = progress.completed <= 0 || progress.completed >= progress.total
    this.repaint(isBoundary)
  }

  updateAdapterStats(
    adapterId: string,
    stats: { scannedSessions: number; turnsFound: number; requestsFound: number }
  ): void {
    const row = this.findAdapter(adapterId)
    if (!row) return
    row.scannedSessions = stats.scannedSessions
    row.turnsFound = stats.turnsFound
    row.requestsFound = stats.requestsFound
    this.repaint(false)
  }

  skipAdapter(adapterId: string, reason: string): void {
    const row = this.findAdapter(adapterId)
    if (!row) return
    row.status = 'skipped'
    row.skippedReason = reason
    this.repaint(true)
  }

  completeAdapter(
    adapterId: string,
    stats: { scannedSessions: number; turnsFound: number; requestsFound: number }
  ): void {
    const row = this.findAdapter(adapterId)
    if (!row) return
    row.scannedSessions = stats.scannedSessions
    row.turnsFound = stats.turnsFound
    row.requestsFound = stats.requestsFound
    row.status = stats.turnsFound > 0 ? 'done' : 'empty'
    if (row.scanTotal > 0) {
      row.scanCompleted = row.scanTotal
    }
    this.repaint(true)
  }

  discoverTurns(count: number): void {
    if (count <= 0 || this.state.upload.phase === 'hidden' || this.state.upload.disabled) return
    this.state.upload.discoveredTurns += count
    if (this.state.upload.phase === 'idle') {
      this.state.upload.phase = 'streaming'
      this.state.upload.uploadStartedAtMs = this.now()
    }
    this.repaint(false)
  }

  updateStreamingUpload(update: {
    completedTurns: number
    discoveredTurns: number
    sent: number
    duplicates: number
    deferred: number
    dropped: number
  }): void {
    if (this.state.upload.phase === 'hidden' || this.state.upload.disabled) return
    if (this.state.upload.phase === 'idle') {
      this.state.upload.phase = 'streaming'
      this.state.upload.uploadStartedAtMs = this.now()
    }
    this.state.upload.completedTurns = update.completedTurns
    this.state.upload.discoveredTurns = Math.max(
      this.state.upload.discoveredTurns,
      update.discoveredTurns
    )
    this.state.upload.sent = update.sent
    this.state.upload.duplicates = update.duplicates
    this.state.upload.deferred = update.deferred
    this.state.upload.dropped = update.dropped
    this.repaint(false)
  }

  updateFinalFlush(update: {
    completedTurns: number
    totalTurns: number
    sent: number
    duplicates: number
    deferred: number
    dropped: number
  }): void {
    if (this.state.upload.phase === 'hidden' || this.state.upload.disabled) return
    if (this.state.upload.uploadStartedAtMs === undefined) {
      this.state.upload.uploadStartedAtMs = this.now()
    }
    this.state.upload.phase = 'flushing'
    this.state.upload.completedTurns = update.completedTurns
    this.state.upload.totalTurns = update.totalTurns
    this.state.upload.sent = update.sent
    this.state.upload.duplicates = update.duplicates
    this.state.upload.deferred = update.deferred
    this.state.upload.dropped = update.dropped
    this.repaint(update.completedTurns >= update.totalTurns)
  }

  addDryRunNotes(notes: readonly string[]): void {
    if (notes.length === 0) return
    this.state.dryRunNotes.push(...notes)
  }

  finish(finalUpload?: {
    phase: Extract<UploadPhase, 'hidden' | 'done' | 'incomplete'>
    completedTurns?: number
    totalTurns?: number
    sent?: number
    duplicates?: number
    deferred?: number
    dropped?: number
    remaining?: number
    upstreams?: UpstreamFlushSummary[]
    abortedEarly?: boolean
    noNewData?: boolean
  }): void {
    this.stopTimer()
    this.state.finished = true
    this.state.nowMs = this.now()

    if (finalUpload) {
      this.state.upload.phase = finalUpload.phase
      if (finalUpload.completedTurns !== undefined) {
        this.state.upload.completedTurns = finalUpload.completedTurns
      }
      if (finalUpload.totalTurns !== undefined) {
        this.state.upload.totalTurns = finalUpload.totalTurns
      }
      if (finalUpload.sent !== undefined) this.state.upload.sent = finalUpload.sent
      if (finalUpload.duplicates !== undefined) this.state.upload.duplicates = finalUpload.duplicates
      if (finalUpload.deferred !== undefined) this.state.upload.deferred = finalUpload.deferred
      if (finalUpload.dropped !== undefined) this.state.upload.dropped = finalUpload.dropped
      if (finalUpload.remaining !== undefined) this.state.upload.remaining = finalUpload.remaining
      if (finalUpload.upstreams !== undefined) this.state.upload.upstreams = finalUpload.upstreams
      if (finalUpload.abortedEarly !== undefined) {
        this.state.upload.abortedEarly = finalUpload.abortedEarly
      }
      if (finalUpload.noNewData !== undefined) this.state.upload.noNewData = finalUpload.noNewData
    }

    if (this.live && !this.disposed) {
      this.paintFrame(undefined)
      this.restoreCursor()
    }
  }

  dispose(): void {
    this.stopTimer()
    this.restoreCursor()
    this.disposed = true
  }

  private findAdapter(id: string): AdapterDashboardState | undefined {
    return this.state.adapters.find((a) => a.id === id)
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private restoreCursor(): void {
    if (this.cursorHidden) {
      process.off('exit', this.onProcessExit)
      this.cursorHidden = false
      this.writeOut(SHOW_CURSOR)
    }
  }

  private repaint(force: boolean): void {
    if (!this.live || this.disposed) return
    const now = this.now()
    if (!force && this.renderedLines > 0 && now - this.lastPaintMs < this.throttleMs) {
      return
    }
    this.state.nowMs = now
    const viewportRows = this.getViewportRows()
    const maxRows =
      typeof viewportRows === 'number' && viewportRows > 6 ? viewportRows - 2 : undefined
    this.paintFrame(maxRows)
    this.lastPaintMs = now
  }

  private paintFrame(maxRows: number | undefined): void {
    const lines = renderSyncDashboardLines(
      this.state,
      this.ui,
      maxRows !== undefined ? { maxRows } : {}
    )
    if (this.renderedLines === 0) {
      this.writeOut(`${SYNC_START}${lines.join('\n')}\n${SYNC_END}`)
    } else {
      let buf = `${SYNC_START}\x1b[${this.renderedLines}A\r`
      for (const line of lines) {
        buf += `\x1b[2K${line}\n`
      }
      if (lines.length < this.renderedLines) {
        buf += '\x1b[J'
      }
      buf += SYNC_END
      this.writeOut(buf)
    }
    this.renderedLines = lines.length
  }
}
