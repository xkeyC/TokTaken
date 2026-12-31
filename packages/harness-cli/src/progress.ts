import {
  displayWidth,
  padEndDisplay,
  truncateAnsiDisplay,
  type CliUi,
} from './ui.js'

export interface ProgressBarFormatOptions {
  label: string
  completed: number
  total: number
  ui: CliUi
  /** Optional suffix appended after remaining count (e.g. unit or extra note). */
  unit?: string
  /** Preferred bar width in characters (auto-clamped to keep output on a single line). */
  barWidth?: number
  /** Minimum display column width for the left label so consecutive phases align cleanly. */
  labelWidth?: number
  /** Force warning tone (e.g., when a flush aborted early with remaining items). */
  incomplete?: boolean
}

export interface ProgressSnapshot {
  completed: number
  total: number
  remaining: number
  percent: number
}

export function computeProgressSnapshot(completed: number, total: number): ProgressSnapshot {
  const safeTotal = Math.max(0, Math.round(total))
  const safeCompleted =
    safeTotal === 0 ? 0 : Math.min(safeTotal, Math.max(0, Math.round(completed)))
  const remaining = Math.max(0, safeTotal - safeCompleted)
  const percent =
    safeTotal === 0 ? 100 : Math.min(100, Math.round((safeCompleted / safeTotal) * 100))
  return {
    completed: safeCompleted,
    total: safeTotal,
    remaining,
    percent,
  }
}

export function formatProgressCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}

export function formatDeterminateBar(
  percent: number,
  barWidth: number,
  ui: CliUi,
  options: { incomplete?: boolean } = {}
): string {
  const safeWidth = Math.max(4, Math.round(barWidth))
  const clampedPct = Math.min(100, Math.max(0, Math.round(percent)))
  const filledCount = Math.min(safeWidth, Math.max(0, Math.round((clampedPct / 100) * safeWidth)))
  const emptyCount = Math.max(0, safeWidth - filledCount)

  const filledPart = '█'.repeat(filledCount)
  const emptyPart = '░'.repeat(emptyCount)
  const paintedFilled =
    filledCount === 0
      ? ''
      : options.incomplete
        ? ui.yellow(filledPart)
        : clampedPct >= 100
          ? ui.green(filledPart)
          : ui.cyan(filledPart)
  return `${paintedFilled}${emptyCount > 0 ? ui.dim(emptyPart) : ''}`
}

/**
 * Renders an M3-style indeterminate streaming progress bar whose highlight pulse
 * glides continuously left-to-right across a dim track while total volume is unknown.
 */
export function formatIndeterminateBar(
  barWidth: number,
  tick: number,
  ui: CliUi,
  options: { active?: boolean } = {}
): string {
  const safeWidth = Math.max(4, Math.round(barWidth))
  if (options.active === false) {
    return ui.dim('░'.repeat(safeWidth))
  }
  const pulseWidth = Math.max(2, Math.min(safeWidth - 1, Math.round(safeWidth * 0.3)))
  const cycle = safeWidth + pulseWidth - 1
  const step = ((Math.floor(tick) % cycle) + cycle) % cycle
  const start = step - pulseWidth + 1
  const end = start + pulseWidth

  const leftEmpty = Math.max(0, Math.min(safeWidth, start))
  const clampedStart = Math.max(0, start)
  const clampedEnd = Math.max(clampedStart, Math.min(safeWidth, end))
  const activeLen = clampedEnd - clampedStart
  const rightEmpty = Math.max(0, safeWidth - clampedEnd)

  const leftPart = leftEmpty > 0 ? ui.dim('░'.repeat(leftEmpty)) : ''
  const pulsePart = activeLen > 0 ? ui.cyan('█'.repeat(activeLen)) : ''
  const rightPart = rightEmpty > 0 ? ui.dim('░'.repeat(rightEmpty)) : ''
  return `${leftPart}${pulsePart}${rightPart}`
}

/**
 * Formats a single framed progress bar row guaranteed to stay on ONE line so
 * live TTY overwrites (`\r\x1b[2K`) never leave ghost wrapped rows behind.
 */
export function formatProgressBarRow(options: ProgressBarFormatOptions): string {
  const { ui } = options
  const snap = computeProgressSnapshot(options.completed, options.total)
  const innerWidth = Math.max(24, ui.width - 6)
  const leftPad = '  '

  const unitSuffix = options.unit ? ` ${options.unit}` : ''
  const pctText = `${String(snap.percent).padStart(3, ' ')}%`
  const statsPlain = `${pctText} · ${formatProgressCount(snap.completed)}/${formatProgressCount(snap.total)} · 剩余 ${formatProgressCount(snap.remaining)}${unitSuffix}`
  const statsStyled = `${ui.bold(
    snap.percent >= 100 && !options.incomplete
      ? ui.green(pctText)
      : options.incomplete
        ? ui.yellow(pctText)
        : ui.cyan(pctText)
  )} ${ui.dim('·')} ${formatProgressCount(snap.completed)}${ui.dim('/')}${formatProgressCount(snap.total)} ${ui.dim('·')} ${
    snap.remaining === 0
      ? ui.dim(`剩余 0${unitSuffix}`)
      : `剩余 ${formatProgressCount(snap.remaining)}${unitSuffix}`
  }`

  const preferredLabelWidth = Math.max(options.labelWidth ?? 12, displayWidth(options.label))
  const minBarWidth = 10
  const maxAllowedLabelWidth = Math.max(
    8,
    innerWidth - displayWidth(leftPad) - minBarWidth - 4 - displayWidth(statsPlain)
  )
  const actualLabelWidth = Math.min(preferredLabelWidth, maxAllowedLabelWidth)
  const safeLabel =
    displayWidth(options.label) > actualLabelWidth
      ? truncateAnsiDisplay(options.label, actualLabelWidth)
      : padEndDisplay(options.label, actualLabelWidth)

  const availableForBar =
    innerWidth - displayWidth(leftPad) - actualLabelWidth - 4 - displayWidth(statsPlain)
  const barWidth = Math.max(6, Math.min(options.barWidth ?? 20, availableForBar))
  const bar = formatDeterminateBar(snap.percent, barWidth, ui, {
    ...(options.incomplete ? { incomplete: true } : {}),
  })

  const content = `${leftPad}${ui.bold(safeLabel)}  ${bar}  ${statsStyled}`
  return ui.railLine(content)
}

export interface SyncProgressRendererOptions {
  writeOut: (chunk: string) => void
  ui: CliUi
  /** Enable in-place ANSI single-line updates (`\r\x1b[2K`). Should be true only on interactive TTYs. */
  live: boolean
  /** Minimum interval in ms between intermediate live repaints (default: 50ms). */
  throttleMs?: number
}

export class SyncProgressRenderer {
  private readonly writeOut: (chunk: string) => void
  private readonly ui: CliUi
  private readonly live: boolean
  private readonly throttleMs: number
  private hasActiveLiveLine = false
  private lastPaintMs = 0

  constructor(options: SyncProgressRendererOptions) {
    this.writeOut = options.writeOut
    this.ui = options.ui
    this.live = options.live
    this.throttleMs = options.throttleMs ?? 50
  }

  update(options: Omit<ProgressBarFormatOptions, 'ui'>): void {
    if (!this.live) {
      return
    }
    const now = Date.now()
    const isBoundary = options.completed <= 0 || options.completed >= options.total
    if (!isBoundary && this.hasActiveLiveLine && now - this.lastPaintMs < this.throttleMs) {
      return
    }
    const row = formatProgressBarRow({ ...options, ui: this.ui })
    this.writeOut(`\r\x1b[2K${row}`)
    this.hasActiveLiveLine = true
    this.lastPaintMs = now
  }

  clear(): void {
    if (this.live && this.hasActiveLiveLine) {
      this.writeOut('\r\x1b[2K')
      this.hasActiveLiveLine = false
    }
  }

  finish(options: Omit<ProgressBarFormatOptions, 'ui'>): void {
    this.clear()
    const row = formatProgressBarRow({ ...options, ui: this.ui })
    this.writeOut(`${row}\n`)
  }
}
