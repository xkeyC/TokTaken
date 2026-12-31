import { isTelemetryTiming, type TurnDurationSource } from '@toktaken/shared'

type Time = number | string | undefined
type Span = { start: number; end: number }
type Interval = Span & { branch: string; estimated: boolean }
type PendingTool = { start: number; human: boolean }
export interface TurnDuration {
  durationMs: number
  durationSource: TurnDurationSource
}

const UNKNOWN: TurnDuration = { durationMs: 0, durationSource: 'unknown' }
const MAX_UNOBSERVED_GAP_MS = 30_000

function ms(value: Time): number {
  return typeof value === 'string' ? Date.parse(value) : (value ?? NaN)
}

export function elapsedMs(from: Time, to: Time): number {
  const delta = ms(to) - ms(from)
  return isTelemetryTiming(delta) ? delta : 0
}

/** Only for adjacent observations without a measured start or end, never for timed work. */
export function estimateGapMs(from: Time, to: Time): number {
  const delta = elapsedMs(from, to)
  return delta <= MAX_UNOBSERVED_GAP_MS ? delta : 0
}

/**
 * One instance per host turn. All times come from the transcript, never the scanner clock.
 * Tool IDs identify independent branches. A suspension without an ID stops every branch.
 */
export class TurnActivity {
  private readonly workSpans: Interval[] = []
  private readonly waits: Array<Span & { branch: string | undefined }> = []
  private readonly tools = new Map<string, PendingTool>()
  private readonly completedTools = new Set<string>()
  private readonly paused = new Map<string | undefined, number>()
  private incomplete = false

  get pending(): boolean {
    return this.tools.size > 0 || this.paused.size > 0
  }

  markIncomplete(): void {
    this.incomplete = true
  }

  work(from: Time, to: Time, branch = 'main', estimated = false): void {
    const start = ms(from)
    const end = ms(to)
    if (!isTelemetryTiming(end - start) || (estimated && end - start > MAX_UNOBSERVED_GAP_MS)) {
      this.incomplete = true
      return
    }
    if (end > start) this.workSpans.push({ start, end, branch, estimated })
  }

  pause(from: Time, branch?: string): void {
    if (!this.paused.has(branch)) this.paused.set(branch, ms(from))
  }

  resumeIfPaused(to: Time, branch?: string): void {
    if (this.paused.has(branch)) this.resume(to, branch)
  }

  resume(to: Time, branch?: string): void {
    const start = this.paused.get(branch)
    if (start === undefined || !Number.isFinite(start)) this.incomplete = true
    if (!Number.isSafeInteger(ms(to)) || (start !== undefined && ms(to) < start)) {
      this.incomplete = true
      return // Missing time or clock reversal: leave the pause open.
    }
    this.waits.push({ start: start ?? -Infinity, end: ms(to), branch })
    this.paused.delete(branch)
  }

  startTool(id: string, at: Time, human = false): void {
    if (!this.tools.has(id)) this.tools.set(id, { start: ms(at), human })
  }

  endTool(id: string, at: Time, durationMs?: number, human = false): void {
    const tool = this.tools.get(id)
    // A host may persist both the execution end and the corresponding result.
    if (!tool && this.completedTools.has(id)) return
    this.completedTools.add(id)
    this.tools.delete(id)
    const end = ms(at)
    if (human || tool?.human) {
      this.pause(tool?.start, id)
      this.resume(at, id)
    } else if (isTelemetryTiming(durationMs)) {
      this.work(Math.max(tool?.start ?? -Infinity, end - durationMs), end, id)
    } else if (tool) {
      this.work(tool.start, end, id)
    } else {
      this.incomplete = true
    }
    if (this.paused.has(id)) this.resume(at, id)
  }

  /** Evaluate a turn (or a cursor-bounded suffix) without mutating its evidence. */
  duration(from: Time, to: Time): TurnDuration {
    const start = ms(from)
    const end = ms(to)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return UNKNOWN

    const waits = [...this.waits]
    for (const [branch, at] of this.paused) waits.push({ branch, start: at, end })
    for (const [branch, tool] of this.tools) {
      if (tool.human) waits.push({ branch, start: tool.start, end })
    }

    // Sweep the endpoints. Track each branch's pause depth before adding its work to
    // the union. An inferred gap can never fill any explicit wait, even on another branch.
    type Edge = {
      at: number
      branch: string | undefined
      kind: 'work' | 'wait' | 'estimate'
      delta: number
    }
    const edges: Edge[] = []
    const add = (span: Span, branch: string | undefined, kind: Edge['kind']) => {
      const left = Math.max(start, Number.isNaN(span.start) ? start : span.start)
      const right = Math.min(end, Number.isNaN(span.end) ? end : span.end)
      if (left >= right) return
      edges.push({ at: left, branch, kind, delta: 1 }, { at: right, branch, kind, delta: -1 })
    }
    for (const span of this.workSpans) add(span, span.branch, span.estimated ? 'estimate' : 'work')
    for (const wait of waits) add(wait, wait.branch, 'wait')
    edges.sort((a, b) => a.at - b.at)

    const branches = new Map<string | undefined, { work: number; wait: number; estimate: number }>()
    let previous = start
    let active = 0
    let suspended = 0
    let waiting = 0
    let estimates = 0
    let durationMs = 0
    let partial = this.incomplete || this.pending
    for (const { at, branch, kind, delta } of edges) {
      const gap = at - previous
      if (gap > 0 && !suspended) {
        if (active > 0) durationMs += gap
        else if (!waiting && estimates > 0) {
          durationMs += gap
          partial = true
        } else if (!waiting && gap > MAX_UNOBSERVED_GAP_MS) partial = true
      }
      const state = branches.get(branch) ?? { work: 0, wait: 0, estimate: 0 }
      if (state.work > 0 && !state.wait) active--
      state[kind] += delta
      if (state.work > 0 && !state.wait) active++
      branches.set(branch, state)
      if (kind === 'wait') {
        waiting += delta
        if (branch === undefined) suspended += delta
      }
      if (kind === 'estimate') estimates += delta
      previous = at
    }
    if (!durationMs || !isTelemetryTiming(durationMs)) return UNKNOWN
    if (end - previous > MAX_UNOBSERVED_GAP_MS) partial = true
    return { durationMs, durationSource: partial ? 'estimated' : 'derived' }
  }
}
