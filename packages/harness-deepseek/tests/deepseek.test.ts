import { transformTurnToV2 } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import * as zlib from 'node:zlib'
import { FileCursorStore, sanitizeTurnPayload } from '@toktaken/harness-core'
import { createDeepSeekAdapter } from '../src/index.js'

const skip = typeof zlib.zstdCompressSync !== 'function'
const message = {
  message: {
    content: 'private prompt',
    source: { model: 'deepseek-flash', provider: 'deepseek-official' },
  },
  usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 10, totalTokens: 15 },
}
const base = 1_700_000_000_000
const logicalSession = 'private-id'
type Row = [type: string, data?: unknown, offset?: number]

function streamed(start: number, end: number) {
  return { ...message, stream: [{ time: base + start }, { time: base + end }] }
}

async function fixture(t: TestContext, events: Row[], seeded = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const header = {
    type: 'session',
    id: 'private-id',
    version: 4,
    isSeeded: seeded,
    origin: seeded ? 'subagent' : 'main',
  }
  const rows = [
    header,
    ...events.map(([type, data = {}, offset], i) => ({
      type,
      data,
      seq: i + 1,
      time: base + (offset ?? i),
    })),
  ]
  const file = path.join(root, 'session.v4.jsonl.zstd')
  const frames = rows.map((row) => zlib.zstdCompressSync(JSON.stringify(row) + '\n'))
  await writeFile(file, Buffer.concat(frames))
  const adapter = createDeepSeekAdapter()
  const cursorStore = new FileCursorStore(path.join(root, 'state'))
  const warnings: string[] = []
  const logger = {
    debug() {},
    info() {},
    error() {},
    warn(m: string) {
      warnings.push(m)
    },
  }
  return {
    file,
    frames,
    warnings,
    store: cursorStore,
    scan: (opts = {}) => adapter.collectTurns!({ dataDir: root, ...opts }, { cursorStore, logger }),
  }
}

test(
  'skip inherited requests, retain resumed usage, redact content and honor cursors',
  { skip },
  async (t) => {
    const f = await fixture(
      t,
      [
        ['turn/start'],
        ['assistant/message', message],
        ['turn/end'],
        ['session/end-seed', { inherited: true }],
        ['turn/start'],
        ['assistant/message', message],
        ['assistant/attempt'],
        ['turn/end'],
        ['session/end-seed'],
        ['turn/start'],
        ['assistant/message', message],
      ],
      true
    )
    const result = await f.scan({ sessionId: 'private-id' })
    assert.equal(result.turns.length, 1)
    assert.deepEqual(
      result.cursorUpdates.map((c) => c.lastStepIndex),
      [6]
    )
    const turn = result.turns[0]!
    assert.equal(turn.requests.length, 1)
    assert.equal(turn.requests[0]?.type, 'subagent')
    assert.deepEqual(turn.requests[0]?.usage, {
      inputTokens: 2,
      outputTokens: 3,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
    })
    assert.doesNotMatch(JSON.stringify(result), /private prompt/)
    const wire = result.turns.map((turn) => transformTurnToV2(turn, Buffer.alloc(32)))
    assert.ok(wire.every((r) => r.ok))
    assert.doesNotMatch(JSON.stringify(wire), /private/)
    assert.equal((await f.scan({ since: new Date(0) })).cursorUpdates.length, 0)
    assert.equal((await f.scan({ sessionId: 'different' })).turns.length, 0)
    await f.store.setSessions('deepseek-harness', result.cursorUpdates)
    assert.equal((await f.scan()).turns.length, 0)
    assert.deepEqual((await f.scan({ includeReported: true })).turns, result.turns)
  }
)

test(
  'keep the logical first-part ID and all 501 requests on replay, including compaction',
  { skip },
  async (t) => {
    const events: Row[] = [['turn/start']]
    for (let i = 0; i < 500; i++) events.push(['assistant/message', streamed(i, i + 1)])
    const old = await fixture(t, [...events, ['turn/end']])
    const oldTurn = (await old.scan()).turns[0]!
    assert.equal(oldTurn.turnId, logicalSession + '-1-0')
    assert.equal(oldTurn.requests[0]!.requestId, '2')
    const f = await fixture(t, [
      ...events,
      ['compaction/start'],
      ['compaction/summary', { model: 'deepseek-flash', usage: message.usage }],
      ['compaction/end'],
      ['turn/end'],
    ])
    const { turns, cursorUpdates } = await f.scan()
    assert.equal(turns.length, 1)
    const turn = turns[0]!
    assert.equal(turn.turnId, oldTurn.turnId)
    assert.equal(turn.requests.length, 501)
    assert.deepEqual(turn.requests.slice(0, 500), oldTurn.requests)
    assert.equal(turn.requests[500]?.type, 'compact')
    assert.equal(turn.requests[500]?.requestId, '503')
    assert.equal(new Set(turn.requests.map((r) => r.requestId)).size, 501)
    assert.equal(turn.durationMs, 502)
    assert.equal(turn.durationSource, 'derived')
    const sanitized = sanitizeTurnPayload(turn)
    assert.equal(sanitized.durationSource, turn.durationSource)
    assert.equal(sanitized.requests[500]?.sequence, 500)
    assert.deepEqual(
      sanitized.requests.map((r) => r.requestId),
      turn.requests.map((r) => r.requestId)
    )
    assert.equal(
      sanitized.requests.reduce(
        (total, { usage }) =>
          total + usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0),
        0
      ),
      501 * 15
    )
    assert.deepEqual(
      cursorUpdates.map((c) => c.lastStepIndex),
      [503]
    )
    assert.deepEqual((await f.scan()).turns, turns)
    await f.store.setSessions('deepseek-harness', cursorUpdates)
    assert.deepEqual((await f.scan()).turns, [])
    assert.deepEqual((await f.scan({ includeReported: true })).turns, turns)
  }
)

test('count failed attempts and retries once across cursor commits', { skip }, async (t) => {
  const sample = (outputTokens: number) => ({
    time: 1700000000000,
    chunk: { type: 'usage', usage: { inputTokens: 2, outputTokens } },
  })
  const f = await fixture(t, [
    ['request/context', message.message.source],
    ['turn/start'],
    ['assistant/attempt', { stream: [sample(1), sample(6)] }],
    [
      'assistant/message',
      {
        ...message,
        usage: { inputTokens: 2, outputTokens: 8 },
        stream: [sample(7)],
      },
    ],
    ['turn/end'],
  ])
  const result = await f.scan()
  const requests = result.turns[0]!.requests
  assert.equal(requests.length, 2)
  assert.equal(requests[0]!.status, 'error')
  assert.deepEqual(
    requests.map(({ usage }) => usage.inputTokens + usage.outputTokens),
    [8, 10]
  )
  assert.notEqual(requests[0]!.requestId, requests[1]!.requestId)
  await f.store.setSessions('deepseek-harness', result.cursorUpdates)
  assert.deepEqual((await f.scan()).turns, [])
})

test('distinguish failed attempts from cancellations within a turn', { skip }, async (t) => {
  const attempt = (kind: 'error' | 'aborted') => ({
    stream: [
      { type: 'chunk', time: 1700000000000, chunk: { type: 'usage', usage: message.usage } },
      { type: 'chunk', time: 1700000000001, chunk: { type: 'finish', reason: { kind } } },
    ],
  })
  const f = await fixture(t, [
    ['turn/start'],
    ['request/context', message.message.source],
    ['assistant/attempt', attempt('error')],
    ['llm/retry-started'],
    ['assistant/attempt', attempt('aborted')],
    ['turn/end', { reason: { kind: 'aborted' } }],
    ['turn/start'],
    ['assistant/message', { ...message, interrupted: true }],
    ['turn/end', { reason: { kind: 'aborted' } }],
  ])
  const { turns, cursorUpdates } = await f.scan()
  assert.deepEqual(
    turns.map((turn) => turn.status),
    ['cancelled', 'cancelled']
  )
  const requests = turns.flatMap((turn) => turn.requests)
  assert.deepEqual(
    requests.map((req) => req.status),
    ['error', 'cancelled', 'cancelled']
  )
  assert.deepEqual(
    requests.map((req) => req.usage.cacheReadTokens),
    [10, 10, 10]
  )
  await f.store.setSessions('deepseek-harness', cursorUpdates)
  assert.deepEqual((await f.scan()).turns, [])
})

test(
  'measure both edges of compressed streams and retain reasoning as output',
  { skip },
  async (t) => {
    const time = 1700000000000
    const start = { type: 'text-chunks', time0: time, dt: [3, 7] }
    const end = { type: 'tool-call-chunks', time0: time + 10, dt: [4, 6] }
    const usage = { inputTokens: 2, outputTokens: 6, reasoningTokens: 3, totalTokens: 8 }
    const f = await fixture(t, [
      ['turn/start'],
      ['assistant/message', { ...message, usage, stream: [start, end] }],
      ['assistant/message', { ...message, stream: [start, { time: time + 20 }] }],
      [
        'assistant/message',
        { ...message, stream: [{ time }, { ...end, type: 'reasoning-chunks' }] },
      ],
      ['turn/end'],
    ])
    const requests = (await f.scan()).turns[0]!.requests
    assert.deepEqual(
      requests.map((r) => r.durationMs),
      [20, 20, 20]
    )
    assert.equal(requests[0]!.usage.reasoningTokens, 3)
    assert.equal(requests[0]!.usage.outputTokens, 6)
  }
)

test('invalid reasoning counts cannot advance the cursor', { skip }, async (t) => {
  for (const reasoningTokens of [-1, 1.5, 4]) {
    const f = await fixture(t, [
      ['turn/start'],
      ['assistant/message', { ...message, usage: { ...message.usage, reasoningTokens } }],
      ['turn/end'],
    ])
    assert.deepEqual((await f.scan()).cursorUpdates, [])
    assert.equal(f.warnings.length, 1)
  }
})

test('a partial append never checkpoints an unreadable session', { skip }, async (t) => {
  const f = await fixture(t, [['turn/start'], ['assistant/message', message], ['turn/end']])
  await writeFile(f.file, Buffer.concat(f.frames).subarray(0, -1))
  const result = await f.scan()
  assert.equal(result.turns.length, 0)
  assert.equal(result.cursorUpdates.length, 0)
  assert.equal(f.warnings.length, 1)
})

test(
  'preserve wall boundaries but omit long gaps and never substitute turn latency',
  { skip },
  async (t) => {
    for (const gap of [7_200_000, 35 * 86_400_000]) {
      const end = gap + 300_000
      const f = await fixture(t, [
        ['turn/start', {}, 0],
        ['assistant/message', streamed(0, 180_000), 180_000],
        ['assistant/message', streamed(gap + 180_000, end), end],
        ['assistant/message', message, end],
        ['turn/end', {}, end],
      ])
      const [turn] = (await f.scan()).turns
      assert.equal(turn?.startedAt, new Date(base).toISOString())
      assert.equal(turn?.endedAt, new Date(base + end).toISOString())
      assert.equal(turn?.durationMs, 300_000)
      assert.equal(turn?.durationSource, 'estimated')
      assert.deepEqual(
        turn.requests.map((r) => r.durationMs),
        [180_000, 120_000, 0]
      )
      assert.ok(turn.requests.every((r) => !('ttftMs' in r)))
    }
  }
)

test(
  'exclude approvals and questions per tool while counting overlapping execution once',
  { skip },
  async (t) => {
    const f = await fixture(t, [
      ['turn/start', {}, 0],
      ['assistant/message', streamed(0, 180_000), 180_000],
      ['tool/call', { callId: 'a', name: 'shell' }, 180_000],
      ['approval/asked', { id: 'decision', callId: 'a' }, 180_000],
      ['tool/call', { callId: 'b', name: 'shell' }, 180_000],
      ['tool/call', { callId: 'c', name: 'ask_user_question' }, 180_000],
      [
        'job/settled',
        {
          owner: 'private-id',
          startedAt: base + 180_000,
          finishedAt: base + 190_000,
          toolCall: { rootCallId: 'b' },
        },
        190_000,
      ],
      ['tool/result', { message: { toolCallId: 'b' } }, 190_000],
      ['tool/result', { message: { toolCallId: 'c' } }, 7_380_000],
      ['approval/decided', { id: 'decision', outcome: 'allowed-once' }, 7_380_000],
      ['tool/result', { message: { toolCallId: 'a' } }, 7_500_000],
      ['turn/end', {}, 7_500_000],
    ])
    const [turn] = (await f.scan()).turns
    assert.equal(turn?.durationMs, 310_000)
    assert.equal(turn?.durationSource, 'derived')
    assert.equal(turn?.requests[0]?.durationMs, 180_000)
  }
)

test(
  'count silent commands, failed and cancelled streams, and only matched retry delays',
  { skip },
  async (t) => {
    const attempt = (start: number, end: number, kind: string) => ({
      stream: [
        { time: base + start, chunk: { type: 'usage', usage: message.usage } },
        { time: base + end, chunk: { type: 'finish', reason: { kind } } },
      ],
    })
    const f = await fixture(t, [
      ['request/context', message.message.source, 0],
      ['turn/start', {}, 0],
      ['assistant/attempt', attempt(0, 360_000, 'error'), 360_000],
      ['llm/retry', { retryId: 'r', delayMs: 99_999.9 }, 360_000],
      ['llm/retry-started', { retryId: 'r' }, 460_000],
      ['assistant/message', streamed(460_000, 461_000), 461_000],
      ['tool/call', { callId: 'cmd', name: 'shell' }, 461_000],
      ['tool/result', { message: { toolCallId: 'cmd' } }, 2_861_000],
      ['assistant/attempt', attempt(2_861_000, 2_862_000, 'aborted'), 2_862_000],
      ['turn/end', { reason: { kind: 'aborted' } }, 2_862_000],
      ['turn/start', {}, 2_862_000],
      ['assistant/attempt', attempt(2_862_000, 2_865_000, 'error'), 2_865_000],
      ['llm/retry', { retryId: 'pending', delayMs: 6_000 }, 2_865_000],
      ['turn/end', { reason: { kind: 'error' } }, 2_871_000],
    ])
    const { turns } = await f.scan()
    assert.equal(turns[0]?.durationMs, 2_862_000)
    assert.equal(turns[0]?.durationSource, 'derived')
    assert.equal(turns[0]?.status, 'cancelled')
    assert.deepEqual(
      turns[0]?.requests.map((r) => [r.durationMs, r.status]),
      [
        [360_000, 'error'],
        [1000, undefined],
        [1000, 'cancelled'],
      ]
    )
    assert.equal(turns[1]?.durationMs, 3000)
    assert.equal(turns[1]?.durationSource, 'estimated')
    assert.equal(turns[1]?.status, 'error')
  }
)

test(
  'wait for standalone compaction closure and separate its request from the lock interval',
  { skip },
  async (t) => {
    const id = { compactionId: 'compact' }
    const f = await fixture(t, [
      ['compaction/start', id, 0],
      ['compaction/summary', { ...id, model: 'deepseek-flash', usage: message.usage }, 6000],
      ['compaction/end', id, 6200],
    ])
    await writeFile(f.file, Buffer.concat(f.frames.slice(0, -1)))
    const pending = await f.scan()
    assert.deepEqual(pending.turns, [])
    assert.deepEqual(pending.cursorUpdates, [])
    await writeFile(f.file, Buffer.concat(f.frames))
    const result = await f.scan()
    const [turn] = result.turns
    assert.equal(turn?.turnId, logicalSession + '-2-0')
    assert.equal(turn?.durationMs, 6200)
    assert.equal(turn?.durationSource, 'derived')
    assert.equal(turn?.requests[0]?.durationMs, 6000)
    assert.equal(turn?.requests[0]?.type, 'compact')
    assert.equal(result.cursorUpdates[0]?.lastStepIndex, 2)
  }
)

test(
  'reject invalid stream clocks without discarding valid usage or inventing latency',
  { skip },
  async (t) => {
    const streams = [
      [{ time: base + 5 }, { time: base + 2 }],
      [{ time: base }, { time: base + 367 * 86_400_000 }],
      [{ time: -1 }, { time: base + 2 }],
      [{ time: Number.MAX_SAFE_INTEGER }],
      [{ time0: base, dt: [2, -1, 6] }],
      [{ time0: base, dt: ['bad'] }],
      [{ time: base }, { time: 'invalid' }, { time: base + 6 }],
    ]
    const f = await fixture(t, [
      ['turn/start'],
      ...streams.map((stream) => ['assistant/message', { ...message, stream }] as Row),
      ['turn/end'],
      ['turn/start', {}, 100],
      [
        'assistant/message',
        { ...message, stream: [{ time: base + 100, chunk: { type: 'block-start' } }] },
        200,
      ],
      ['turn/end', {}, 300],
    ])
    const { turns } = await f.scan()
    assert.equal(turns[0]?.durationMs, 0)
    assert.equal(turns[0]?.durationSource, 'unknown')
    assert.equal(turns[0]?.requests.length, streams.length)
    assert.ok(turns[0]?.requests.every((r) => r.durationMs === 0 && r.usage.inputTokens === 2))
    assert.equal(turns[1]?.durationMs, 100)
    assert.equal(turns[1]?.durationSource, 'estimated')
    assert.equal(turns[1]?.requests[0]?.durationMs, 0)
  }
)

test(
  'since never checkpoints earlier history, and open turns stay pending until closed',
  { skip },
  async (t) => {
    const f = await fixture(t, [
      ['turn/start'],
      ['assistant/message', message],
      ['turn/end'],
      ['turn/start'],
      ['assistant/message', message],
      ['turn/end'],
      ['turn/start'],
      ['assistant/message', message],
      ['turn/end'],
    ])
    await writeFile(f.file, Buffer.concat(f.frames.slice(0, -1)))
    const filtered = await f.scan({ since: new Date(base + 5) })
    assert.deepEqual(
      filtered.turns.map((t) => t.turnId),
      [logicalSession + '-4-0']
    )
    assert.deepEqual(filtered.cursorUpdates, [])
    const full = await f.scan()
    assert.equal(full.turns.length, 2)
    assert.equal(full.cursorUpdates[0]?.lastStepIndex, 5)
    await f.store.setSessions('deepseek-harness', full.cursorUpdates)
    await writeFile(f.file, Buffer.concat(f.frames))
    const next = await f.scan()
    assert.deepEqual(
      next.turns.map((t) => t.turnId),
      [logicalSession + '-7-0']
    )
    assert.equal(next.cursorUpdates[0]?.lastStepIndex, 8)
    await f.store.setSessions('deepseek-harness', next.cursorUpdates)
    assert.deepEqual((await f.scan()).turns, [])
    assert.deepEqual((await f.scan({ includeReported: true })).turns, [
      ...full.turns,
      ...next.turns,
    ])
  }
)

test(
  'unreadable trailing rows and frames invalidate even an earlier complete turn',
  { skip },
  async (t) => {
    const f = await fixture(t, [['turn/start'], ['assistant/message', message], ['turn/end']])
    const event = { type: 'turn/start', data: {}, seq: 4, time: base + 3 }
    const frame = (row: unknown) => zlib.zstdCompressSync(JSON.stringify(row) + '\n')
    for (const trailing of [
      frame(event).subarray(0, -1),
      zlib.zstdCompressSync('{"type":'),
      frame({ ...event, seq: 3 }),
      frame({ ...event, seq: 5 }),
      frame({ ...event, time: Number.MAX_SAFE_INTEGER }),
      Buffer.concat([
        frame(event),
        frame({
          type: 'assistant/message',
          seq: 5,
          time: base + 4,
          data: { ...message, usage: { ...message.usage, totalTokens: 9 } },
        }),
      ]),
    ]) {
      await writeFile(f.file, Buffer.concat([...f.frames, trailing]))
      const result = await f.scan()
      assert.deepEqual(result.turns, [])
      assert.deepEqual(result.cursorUpdates, [])
    }
  }
)

test(
  'keep unbilled attempt timing and bound retry waits and jobs to their owner turn',
  { skip },
  async (t) => {
    const f = await fixture(t, [
      ['turn/start', { turn: 1 }, 0],
      ['assistant/attempt', { stream: [{ time: base }, { time: base + 500 }] }, 500],
      ['llm/retry', { retryId: 'r', delayMs: 500 }, 500],
      ['llm/retry-started', { retryId: 'r' }, 3_601_000],
      ['assistant/message', streamed(3_601_000, 3_602_000), 3_602_000],
      [
        'job/settled',
        { owner: 'private-id', startedAt: base + 3_602_000, finishedAt: base + 3_603_000 },
        3_603_000,
      ],
      ['turn/end', { turn: 1 }, 3_603_000],
      ['turn/start', { turn: 2 }, 3_604_000],
      [
        'job/settled',
        { owner: 'private-id', startedAt: base + 3_603_000, finishedAt: base + 3_607_000 },
        3_607_000,
      ],
      [
        'job/settled',
        { owner: 'other', startedAt: base + 3_604_000, finishedAt: base + 3_607_000 },
        3_607_000,
      ],
      ['assistant/message', streamed(3_607_000, 3_607_100), 3_607_100],
      ['turn/end', { turn: 2 }, 3_607_100],
    ])
    const { turns } = await f.scan()
    assert.deepEqual(
      turns.map((turn) => turn.requests.length),
      [1, 1]
    )
    assert.deepEqual(
      turns.map((turn) => turn.durationMs),
      [3000, 100]
    )
    assert.equal(turns[0]?.durationSource, 'estimated')
  }
)
