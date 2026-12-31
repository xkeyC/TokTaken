import { appendFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'

const iso = (ms) => new Date(ms).toISOString()
const epoch = Date.parse('2026-01-12T12:00:00Z')
const text = 'Run the local integration test, inspect the results and report any failures. '.repeat(
  12
)
const usage = { input: 155, output: 33, cacheRead: 12, cacheWrite: 5, reasoning: 7 }
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'

export async function corpusBytes(root) {
  let bytes = 0
  for (const name of await readdir(root, { recursive: true })) {
    const info = await stat(path.join(root, name))
    if (info.isFile()) bytes += info.size
  }
  return bytes
}

/** Seven adapters, eight source formats. Append exactly one turn to the first 10% of each. */
export async function generateCorpus(root, { sessions, turns, requests }, append = false) {
  const clawRoot = path.join(root, 'openclaw', 'agents', 'main')
  await mkdir(path.join(clawRoot, 'agent'), { recursive: true })
  await mkdir(path.join(root, 'opencode'), { recursive: true })
  const db = new DatabaseSync(path.join(root, 'opencode', 'opencode.db'))
  const claw = new DatabaseSync(path.join(clawRoot, 'agent', 'openclaw-agent.sqlite'))
  try {
    if (!append) {
      db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id, directory, version, time_created, time_updated);
        CREATE TABLE message (id, session_id, time_created, time_updated, data);
        CREATE INDEX by_session ON message(session_id,time_created,id);`)
      claw.exec(`CREATE TABLE session_windows(session_id TEXT PRIMARY KEY, created_at, updated_at);
        CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT, PRIMARY KEY(session_id,seq));`)
    }
    db.exec('BEGIN')
    claw.exec('BEGIN')
    const sqlMessage = db.prepare('INSERT INTO message VALUES(?,?,?,?,?)')
    const event = claw.prepare('INSERT INTO transcript_events VALUES(?,?,?)')
    const count = append ? Math.ceil(sessions / 10) : sessions
    for (let i = 0; i < count; i++) {
      const id = 'session-' + i.toString(36).padStart(5, 'x')
      const base = epoch + i * 1_000_000
      const stamp = iso(base)
      const sqlId = 'db-' + id
      if (!append) {
        db.prepare('INSERT INTO session VALUES(?, NULL, ?, ?, ?, ?)').run(id, '', '1', base, base)
        claw.prepare('INSERT INTO session_windows VALUES(?,?,?)').run(sqlId, base, base)
      }
      const claude = []
      const codex = append
        ? []
        : [{ type: 'session_meta', timestamp: stamp, payload: { id, source: 'cli' } }]
      const agy = []
      const pi = append ? [] : [{ type: 'session', id, version: 3, timestamp: stamp }]
      const dsh = append
        ? []
        : [{ type: 'session', version: 4, id, origin: 'main', isSeeded: false }]
      let seq = append ? turns * (requests + 2) : 0
      let step = append ? turns * (requests + 1) : 0
      let eventSeq = append ? turns * (requests + 1) : 0
      let parentId = append ? 'a' + (turns - 1) + '-' + (requests - 1) : null
      for (let j = append ? turns : 0; j < (append ? turns + 1 : turns); j++) {
        const at = base + j * 30_000
        const timestamp = iso(at)
        const u = 'u' + j
        const message = { role: 'user', timestamp: at, content: text }
        claude.push({ type: 'user', sessionId: id, uuid: u, timestamp, message })
        codex.push({ type: 'turn_context', timestamp, payload: { turn_id: u, model: 'gpt-5' } })
        agy.push({
          step_index: step++,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: timestamp,
          content: text,
        })
        dsh.push({ type: 'turn/start', seq: ++seq, time: at, data: {} })
        pi.push({ type: 'message', id: u, parentId, timestamp, message })
        parentId = u
        sqlMessage.run(u, id, at, at, JSON.stringify(message))
        event.run(sqlId, ++eventSeq, JSON.stringify(pi.at(-1)))
        for (let k = 0; k < requests; k++) {
          const end = at + (k + 1) * 1000
          const ts = iso(end)
          const a = 'a' + j + '-' + k
          const last = k === requests - 1
          claude.push({
            type: 'assistant',
            timestamp: ts,
            sessionId: id,
            message: {
              id: a,
              model: 'claude-opus',
              content: [{ type: 'text', text }],
              stop_reason: last ? 'end_turn' : 'tool_use',
              usage: {
                input_tokens: 155,
                output_tokens: 33,
                cache_read_input_tokens: 12,
                cache_creation_input_tokens: 5,
                output_tokens_details: { thinking_tokens: 7 },
              },
            },
          })
          codex.push({
            type: 'token_usage_record',
            timestamp: ts,
            payload: {
              turn_id: u,
              response_id: a,
              usage: {
                input_tokens: 155,
                output_tokens: 33,
                cached_input_tokens: 12,
                reasoning_output_tokens: 7,
              },
            },
          })
          agy.push({
            type: 'PLANNER_RESPONSE',
            step_index: step++,
            created_at: ts,
            status: 'DONE',
            model: 'gemini',
            input_tokens: 155,
            output_tokens: 33,
            cache_read_tokens: 12,
            cache_write_tokens: 5,
            reasoning_tokens: 7,
            content: text,
          })
          dsh.push({
            type: 'assistant/message',
            seq: ++seq,
            time: end,
            data: {
              message: {
                source: { model: 'deepseek-flash', provider: 'deepseek-official' },
                content: text,
              },
              stream: [{ time: end - 700 }, { time: end }],
              usage: {
                inputTokens: 155,
                outputTokens: 33,
                cacheReadTokens: 12,
                cacheWriteTokens: 5,
                reasoningTokens: 7,
              },
            },
          })
          pi.push({
            type: 'message',
            id: a,
            parentId,
            timestamp: ts,
            message: {
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-5',
              content: text,
              timestamp: end,
              stopReason: last ? 'stop' : 'toolUse',
              usage,
            },
          })
          event.run(sqlId, ++eventSeq, JSON.stringify(pi.at(-1)))
          parentId = a
          sqlMessage.run(
            a,
            id,
            end - 800,
            end,
            JSON.stringify({
              role: 'assistant',
              time: { created: end - 800, streamed: end - 500, completed: end },
              modelID: 'gpt-5',
              providerID: 'openai',
              finish: last ? 'stop' : 'tool-calls',
              tokens: { input: 155, output: 26, reasoning: 7, cache: { read: 12, write: 5 } },
              content: text,
            })
          )
        }
        codex.push({
          type: 'event_msg',
          timestamp: iso(at + requests * 1000),
          payload: { type: 'task_complete', turn_id: u },
        })
        dsh.push({ type: 'turn/end', seq: ++seq, time: at + requests * 1000, data: {} })
      }
      for (const [file, rows] of [
        [path.join(root, 'claude-code', 'project', id + '.jsonl'), claude],
        [path.join(root, 'codex', 'rollout-' + id + '.jsonl'), codex],
        [path.join(root, 'pi', id + '.jsonl'), pi],
        [path.join(clawRoot, 'sessions', id + '.jsonl'), pi],
        [
          path.join(
            root,
            'antigravity-cli',
            'brain',
            id,
            '.system_generated',
            'logs',
            'transcript.jsonl'
          ),
          agy,
        ],
        [path.join(root, 'deepseek-harness', id, 'session.v4.jsonl.zstd'), dsh],
      ]) {
        await mkdir(path.dirname(file), { recursive: true })
        const raw = jsonl(rows)
        await (append ? appendFile : writeFile)(
          file,
          file.endsWith('.zstd') ? zstdCompressSync(raw) : raw
        )
      }
    }
    db.exec('COMMIT')
    claw.exec('COMMIT')
  } finally {
    db.close()
    claw.close()
  }
}
