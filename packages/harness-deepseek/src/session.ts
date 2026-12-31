import { readFile } from 'node:fs/promises'
import * as zlib from 'node:zlib'
import { elapsedMs, estimateGapMs, type TurnActivity } from '@toktaken/harness-core'
import {
  isTelemetryTiming,
  type TelemetryRequestInput,
  type TelemetryTurnIngestInput,
  type TelemetryTurnStatus,
} from '@toktaken/shared'
import { Execution, type ExecutionData } from './execution.js'

export const id = 'deepseek-harness'
const iso = (time: number) => new Date(time).toISOString()

// Each append can introduce another independent Zstandard frame. Some Node
// releases silently accept a partial last frame, so check block boundaries.
function frameEnd(buf: Buffer, pos: number) {
  if (buf.readUInt32LE(pos) !== 0xfd2fb528) throw Error('Invalid frame')
  const flags = buf.readUInt8(pos + 4)
  const single = Boolean(flags & 32)
  const dictionaryBytes = [0, 1, 2, 4][flags & 3]!
  const sizeBytes = [single ? 1 : 0, 2, 4, 8][flags >>> 6]!
  let next = pos + 5 + (single ? 0 : 1) + dictionaryBytes + sizeBytes
  for (;;) {
    const block = buf.readUIntLE(next, 3)
    const kind = (block >> 1) & 3
    if (kind === 3) throw Error('Reserved block type')
    next += 3 + (kind === 1 ? 1 : block >>> 3)
    if (block & 1) break
  }
  if (flags & 4) next += 4
  if (next > buf.length) throw Error('Incomplete frame')
  return next
}

function* lines(buf: Buffer) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let tail = ''
  for (let offset = 0; offset < buf.length;) {
    const next = frameEnd(buf, offset)
    const frame = zlib.zstdDecompressSync(buf.subarray(offset, next))
    offset = next
    const rows = (tail + decoder.decode(frame, { stream: true })).split('\n')
    tail = rows.pop()!
    for (const row of rows) if (row.trim()) yield row
  }
  tail += decoder.decode()
  if (tail.trim()) yield tail
}

interface Route {
  model?: string
  provider?: string
}
type Usage = TelemetryRequestInput['usage'] & { totalTokens?: number }
interface StreamEntry {
  time?: number
  time0?: number
  dt?: number[]
  chunk?: { type: string; usage?: Usage; reason?: { kind?: string } }
}
interface Event {
  type: string
  seq: number
  time: number
  data: Route &
    ExecutionData & {
      turn?: number | null
      compactionId?: string
      error?: string
      inherited?: boolean
      interrupted?: boolean
      reason?: { kind?: string }
      usage?: Usage
      stream?: StreamEntry[]
      message?: { source?: Route }
    }
}
interface Turn {
  start: number
  seq: number
  turnNumber: number | null | undefined
  execution: Execution
  requests: TelemetryRequestInput[]
  lastRequestSeq: number
}

function openTurn(e: Event): Turn {
  return {
    start: e.time,
    seq: e.seq,
    turnNumber: e.data.turn,
    execution: new Execution(),
    requests: [],
    lastRequestSeq: -1,
  }
}

function validTimestamp(time: unknown): time is number {
  // The API accepts four-digit ISO years. Epoch milliseconds are not durations.
  return (
    typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 && time < 253402300800000
  )
}

function streamSpan(stream?: StreamEntry[]) {
  if (!stream?.length) return
  const start = stream[0]?.time ?? stream[0]?.time0
  if (!validTimestamp(start)) return
  let end = start
  for (const entry of stream) {
    const time = entry?.time ?? entry?.time0
    if (!validTimestamp(time) || time < end) return
    end = time
    if (entry.time === undefined) {
      if (!Array.isArray(entry.dt)) return
      for (const delta of entry.dt) {
        if (!isTelemetryTiming(delta)) return
        end += delta
      }
    }
    if (!validTimestamp(end) || !isTelemetryTiming(end - start)) return
  }
  return { start, end }
}

function requestTiming(e: Event, activity: TurnActivity, compactStart?: number) {
  const compact = e.type === 'compaction/summary'
  const span = compact ? { start: compactStart, end: e.time } : streamSpan(e.data.stream)
  const durationMs = elapsedMs(span?.start, span?.end)
  const start = span?.start ?? e.time
  if (durationMs) {
    activity.work(start, span?.end)
  } else {
    // A lone opening chunk is not a measured latency. Only estimate the local
    // tail up to this same attempt's settlement, never from a turn or prior step.
    const first = e.data.stream?.[0]
    if (
      !compact &&
      span &&
      e.data.stream?.length === 1 &&
      first?.chunk?.type === 'block-start' &&
      estimateGapMs(start, e.time)
    ) {
      activity.work(start, e.time, 'main', true)
    }
    activity.markIncomplete()
  }
  return { startedAt: iso(start), durationMs }
}

const identifier = (s: unknown, max: number) =>
  typeof s === 'string' && s.length <= max && /^[\w.:+/@-]+$/.test(s) ? s : undefined

function requestStatus(e: Event): TelemetryRequestInput['status'] {
  if (e.type === 'assistant/message' && e.data.interrupted) return 'cancelled'
  if (e.type !== 'assistant/attempt') return
  const finish = e.data.stream?.findLast((entry) => entry.chunk?.type === 'finish')
  return finish?.chunk?.reason?.kind === 'aborted' ? 'cancelled' : 'error'
}

function request(
  e: Event,
  route: Route,
  subagent: boolean,
  timing: ReturnType<typeof requestTiming>
): TelemetryRequestInput | undefined {
  const x = e.data
  const sample = x.usage ?? x.stream?.findLast((s) => s.chunk?.type === 'usage')?.chunk?.usage
  if (sample == null) return
  const {
    inputTokens,
    outputTokens,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    totalTokens,
    reasoningTokens,
  } = sample
  const usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
  const total = Object.values(usage).reduce((a, b) => a + b, 0)
  if (
    !Number.isSafeInteger(total) ||
    !Object.values(usage).every((n) => Number.isSafeInteger(n) && n >= 0) ||
    (reasoningTokens !== undefined &&
      (!Number.isSafeInteger(reasoningTokens) ||
        reasoningTokens < 0 ||
        reasoningTokens > outputTokens)) ||
    (totalTokens != null && total !== totalTokens)
  )
    throw Error('Invalid token usage')
  if (!total) return
  const compact = e.type === 'compaction/summary'
  const source = compact ? x : x.message?.source
  const model = identifier(source?.model ?? route.model, 128)
  const provider = identifier(source?.provider ?? route.provider, 64)
  if (!model) throw Error('Missing model')
  const status = requestStatus(e)
  return {
    model,
    ...(provider ? { provider } : {}),
    type: compact ? 'compact' : subagent ? 'subagent' : 'main',
    ...timing,
    usage: reasoningTokens === undefined ? usage : { ...usage, reasoningTokens },
    ...(status ? { status } : {}),
  }
}

export async function parseSession(file: string, filter?: string) {
  const rows = lines(await readFile(file))
  const header = JSON.parse(rows.next().value ?? '{}')
  if (
    header.type !== 'session' ||
    header.version !== 4 ||
    typeof header.id !== 'string' ||
    !header.id
  )
    throw Error('Invalid DSH header')
  const sessionId: string = header.id
  if (filter && filter !== sessionId) return
  const subagent = header.origin === 'subagent' || header.delegationDepth > 0
  const parts: { seq: number; turn: TelemetryTurnIngestInput }[] = []
  let current: Turn | undefined
  let compact: { start: number; id: string | undefined; standalone?: Turn } | undefined
  let route: Route = {}
  let cut = -1
  let previousSeq: number | undefined

  function close(t: Turn, end: number, status: TelemetryTurnStatus) {
    if (!t.requests.length) return
    const start = t.seq > cut ? t.start : Date.parse(t.requests[0]!.startedAt!)
    parts.push({
      // Retain the last billable event as the watermark, only after settlement.
      seq: t.lastRequestSeq,
      turn: {
        sessionId,
        // The old first part owns this key, even when the turn exceeded 500 requests.
        turnId: `${sessionId}-${t.seq}-0`,
        harness: id,
        startedAt: iso(start),
        endedAt: iso(end),
        ...t.execution.duration(start, end),
        status,
        requests: t.requests,
      },
    })
  }

  for (const line of rows) {
    const e: Event = JSON.parse(line)
    if (
      typeof e.type !== 'string' ||
      !e.type ||
      !e.data ||
      typeof e.data !== 'object' ||
      Array.isArray(e.data) ||
      !Number.isSafeInteger(e.seq) ||
      e.seq < 0 ||
      !validTimestamp(e.time) ||
      (previousSeq !== undefined && e.seq !== previousSeq + 1)
    )
      throw Error('Invalid event')
    previousSeq = e.seq
    if (
      current &&
      e.data.turn != null &&
      current.turnNumber != null &&
      e.data.turn !== current.turnNumber &&
      /^(turn|step|assistant|tool|compaction|llm)\//.test(e.type)
    ) {
      throw Error('Mismatched turn')
    }
    switch (e.type) {
      case 'session/end-seed':
        // Untagged boundaries are also written on ordinary session resume.
        if (e.data.inherited === true) {
          cut = e.seq
          parts.length = 0
          if (current)
            current = { ...openTurn(e), seq: current.seq, turnNumber: current.turnNumber }
        }
        compact = undefined
        break
      case 'request/context':
      case 'model/selection':
        route = e.data
        break
      case 'turn/start':
        if (current || compact) throw Error('Overlapping turns')
        current = openTurn(e)
        break
      case 'compaction/start':
        if (compact) throw Error('Overlapping compactions')
        compact = { start: e.time, id: e.data.compactionId }
        break
      case 'compaction/end':
        if (compact) {
          if (compact.id !== e.data.compactionId) throw Error('Mismatched compaction')
          const owner = current ?? compact.standalone
          owner?.execution.activity.work(compact.start, e.time)
          if (compact.standalone)
            close(compact.standalone, e.time, e.data.error ? 'error' : 'completed')
        }
        compact = undefined
        break
      case 'compaction/summary':
      case 'assistant/message':
      case 'assistant/attempt': {
        if (e.type === 'compaction/summary') {
          if (compact && compact.id !== e.data.compactionId) throw Error('Mismatched compaction')
          if (!current) {
            // The summary sequence is the legacy standalone turn identity.
            compact ??= { start: e.time, id: e.data.compactionId }
            compact.standalone ??= { ...openTurn(e), start: compact.start }
          }
        }
        const owner = current ?? (e.type === 'compaction/summary' ? compact?.standalone : undefined)
        if (!owner) throw Error('Missing turn start')
        // Failed attempts can carry stream evidence even without billable usage.
        const timing = requestTiming(e, owner.execution.activity, compact?.start)
        const item = request(e, route, subagent, timing)
        if (item) {
          item.requestId = String(e.seq)
          owner.requests.push(item)
          owner.lastRequestSeq = e.seq
        }
        break
      }
      case 'turn/end': {
        const reason = e.data.reason?.kind ?? ''
        const status =
          reason === 'error'
            ? 'error'
            : ['interrupted', 'aborted', 'forked', 'cancelled'].includes(reason)
              ? 'cancelled'
              : 'completed'
        if (!current) throw Error('Missing turn start')
        close(current, e.time, status)
        current = undefined
        compact = undefined
        break
      }
      default:
        current?.execution.observe(e.type, e.time, e.data, current.start, header.id)
    }
  }
  if (header.isSeeded && cut < 0) throw Error('Missing inherited boundary')
  return { sessionId, parts, pending: Boolean(current || compact) }
}
