import { existsSync } from 'node:fs'
import type {
  OpenCodeMessageRecord,
  OpenCodeModelRef,
  OpenCodeSessionRecord,
  OpenCodeTokenUsage,
  OpenCodeToolTiming,
} from './types.js'

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike
  close(): void
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number }
  ) => SqliteDatabaseLike
}

let cachedSqliteModule: Promise<NodeSqliteModuleLike | null> | null = null

async function loadNodeSqlite(): Promise<NodeSqliteModuleLike | null> {
  if (!cachedSqliteModule) {
    cachedSqliteModule = import('node:sqlite')
      .then((mod) => mod as unknown as NodeSqliteModuleLike)
      .catch(() => null)
  }
  return cachedSqliteModule
}

export interface OpenCodeSessionWithMessages {
  session: OpenCodeSessionRecord
  messages: OpenCodeMessageRecord[]
}

export interface ReadOpenCodeDbOptions {
  sessionId?: string
  sinceMs?: number
  onCount?: (total: number) => void
  onError?: () => void
}

/**
 * Read-only loader for OpenCode's local SQLite database (`~/.local/share/opencode/opencode.db`).
 * Supports both OpenCode v2 (`session_v2` + `session_message`) and legacy v1 (`session` + `message` + `part`).
 */
export async function readOpenCodeSessions(
  dbPath: string,
  options: ReadOpenCodeDbOptions = {}
): Promise<OpenCodeSessionWithMessages[]> {
  const results: OpenCodeSessionWithMessages[] = []
  for await (const row of streamOpenCodeSessions(dbPath, options)) results.push(row)
  return results
}

/** Keep only session headers and one session's messages. Iterator return closes the DB. */
export async function* streamOpenCodeSessions(
  dbPath: string,
  options: ReadOpenCodeDbOptions = {}
): AsyncGenerator<OpenCodeSessionWithMessages> {
  if (!existsSync(dbPath)) return
  const sqlite = await loadNodeSqlite()
  if (!sqlite) return

  let db: SqliteDatabaseLike | null = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 })
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
    const tables = new Set(tableRows.map((row) => row.name))

    if (tables.has('session_v2') && tables.has('session_message')) {
      return yield* readV2Sessions(db, options)
    }
    if (tables.has('session') && tables.has('message')) {
      return yield* readV1Sessions(db, tables.has('part'), options)
    }
    return
  } catch {
    options.onError?.()
    return
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
}

function* readV2Sessions(
  db: SqliteDatabaseLike,
  options: ReadOpenCodeDbOptions
): Generator<OpenCodeSessionWithMessages> {
  const whereClauses: string[] = []
  const params: unknown[] = []
  if (options.sessionId) {
    whereClauses.push('id = ?')
    params.push(options.sessionId)
  }
  if (options.sinceMs !== undefined) {
    whereClauses.push('time_updated >= ?')
    params.push(options.sinceMs)
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''
  const sessionRows = db
    .prepare(
      `SELECT id, parent_id, directory, version, agent, model, time_created, time_updated, time_idle, idle_outcome
       FROM session_v2 ${whereSql} ORDER BY time_created ASC`
    )
    .all(...params) as Array<{
    id: string
    parent_id?: string | null
    directory?: string | null
    version?: string | null
    agent?: string | null
    model?: string | null
    time_created?: number | null
    time_updated?: number | null
    time_idle?: number | null
    idle_outcome?: string | null
  }>

  const msgStmt = db.prepare(
    `SELECT id, session_id, type, seq, time_created, time_updated, data
     FROM session_message WHERE session_id = ? ORDER BY seq ASC`
  )

  options.onCount?.(sessionRows.length)
  for (const row of sessionRows) {
    const timeIdle = readTimestamp(row.time_idle)
    const parsedModel = row.model ? parseModelJson(row.model) : undefined
    const session: OpenCodeSessionRecord = {
      id: row.id,
      ...(row.parent_id ? { parentId: row.parent_id } : {}),
      ...(row.directory ? { directory: row.directory } : {}),
      ...(row.version ? { version: row.version } : {}),
      ...(row.agent ? { agent: row.agent } : {}),
      ...(parsedModel ? { model: parsedModel } : {}),
      ...(typeof row.time_created === 'number' ? { timeCreated: row.time_created } : {}),
      ...(typeof row.time_updated === 'number' ? { timeUpdated: row.time_updated } : {}),
      ...(timeIdle !== undefined ? { timeIdle } : {}),
      ...(row.idle_outcome ? { idleOutcome: row.idle_outcome } : {}),
    }

    const msgRows = msgStmt.all(row.id) as Array<{
      id: string
      session_id: string
      type: string
      seq: number
      time_created?: number | null
      time_updated?: number | null
      data: string
    }>

    const messages: OpenCodeMessageRecord[] = []
    for (const mrow of msgRows) {
      const parsed = safeJsonParse(mrow.data)
      const timeObj = isRecord(parsed?.time) ? parsed.time : undefined
      const modelObj = isRecord(parsed?.model) ? (parsed.model as OpenCodeModelRef) : undefined
      const tokensObj = isRecord(parsed?.tokens) ? (parsed.tokens as OpenCodeTokenUsage) : undefined
      const errorObj = isRecord(parsed?.error)
        ? {
            ...(typeof parsed.error.type === 'string' ? { type: parsed.error.type } : {}),
            ...(typeof parsed.error.message === 'string' ? { message: parsed.error.message } : {}),
          }
        : undefined

      const timeCreated = readTimestamp(timeObj?.created) ?? readTimestamp(mrow.time_created)
      const timeCompleted = readTimestamp(timeObj?.completed)
      const timeStreamed = readTimestamp(timeObj?.streamed)
      const tools = Array.isArray(parsed?.parts) ? parsed.parts.flatMap(readToolTiming) : []

      messages.push({
        id: mrow.id,
        sessionId: mrow.session_id,
        type: mrow.type,
        ...(tools.length ? { tools } : {}),
        seq: mrow.seq,
        ...(timeCreated !== undefined ? { timeCreated } : {}),
        ...(timeCompleted !== undefined ? { timeCompleted } : {}),
        ...(timeStreamed !== undefined ? { timeStreamed } : {}),
        ...(typeof parsed?.agent === 'string' && parsed.agent ? { agent: parsed.agent } : {}),
        ...(modelObj ? { model: modelObj } : {}),
        ...(typeof parsed?.finish === 'string' && parsed.finish ? { finish: parsed.finish } : {}),
        ...(typeof parsed?.rawFinish === 'string' && parsed.rawFinish
          ? { rawFinish: parsed.rawFinish }
          : {}),
        ...(errorObj ? { error: errorObj } : {}),
        ...(typeof parsed?.outcome === 'string' && parsed.outcome
          ? { outcome: parsed.outcome }
          : {}),
        ...(tokensObj ? { tokens: tokensObj } : {}),
      })
    }

    yield { session, messages }
  }
}

function* readV1Sessions(
  db: SqliteDatabaseLike,
  hasPartTable: boolean,
  options: ReadOpenCodeDbOptions
): Generator<OpenCodeSessionWithMessages> {
  const whereClauses: string[] = []
  const params: unknown[] = []
  if (options.sessionId) {
    whereClauses.push('id = ?')
    params.push(options.sessionId)
  }
  if (options.sinceMs !== undefined) {
    whereClauses.push('time_updated >= ?')
    params.push(options.sinceMs)
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''
  const sessionRows = db
    .prepare(
      `SELECT id, parent_id, directory, version, time_created, time_updated
       FROM session ${whereSql} ORDER BY time_created ASC`
    )
    .all(...params) as Array<{
    id: string
    parent_id?: string | null
    directory?: string | null
    version?: string | null
    time_created?: number | null
    time_updated?: number | null
  }>

  const msgStmt = db.prepare(
    `SELECT id, session_id, time_created, time_updated, data
     FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC`
  )
  const partStmt = hasPartTable
    ? db.prepare(`SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC`)
    : null

  options.onCount?.(sessionRows.length)
  for (const row of sessionRows) {
    const session: OpenCodeSessionRecord = {
      id: row.id,
      ...(row.parent_id ? { parentId: row.parent_id } : {}),
      ...(row.directory ? { directory: row.directory } : {}),
      ...(row.version ? { version: row.version } : {}),
      ...(typeof row.time_created === 'number' ? { timeCreated: row.time_created } : {}),
      ...(typeof row.time_updated === 'number' ? { timeUpdated: row.time_updated } : {}),
    }

    const toolsByMessage = new Map<string, OpenCodeToolTiming[]>()
    const partTokensByMessage = new Map<string, OpenCodeTokenUsage>()
    if (partStmt) {
      const partRows = partStmt.all(row.id) as Array<{ message_id: string; data: string }>
      for (const prow of partRows) {
        const parsed = safeJsonParse(prow.data)
        if (parsed?.type === 'tool') {
          const tools = toolsByMessage.get(prow.message_id) ?? []
          tools.push(...readToolTiming(parsed))
          toolsByMessage.set(prow.message_id, tools)
        }
        if (parsed?.type !== 'step-finish' || !isRecord(parsed.tokens)) continue
        const existing = partTokensByMessage.get(prow.message_id)
        partTokensByMessage.set(
          prow.message_id,
          sumOpenCodeTokens(existing, parsed.tokens as OpenCodeTokenUsage)
        )
      }
    }

    const msgRows = msgStmt.all(row.id) as Array<{
      id: string
      session_id: string
      time_created?: number | null
      time_updated?: number | null
      data: string
    }>

    const messages: OpenCodeMessageRecord[] = []
    for (const [idx, mrow] of msgRows.entries()) {
      const parsed = safeJsonParse(mrow.data)
      const role = typeof parsed?.role === 'string' ? parsed.role : 'unknown'
      const timeObj = isRecord(parsed?.time) ? parsed.time : undefined
      const modelId =
        typeof parsed?.modelID === 'string'
          ? parsed.modelID
          : isRecord(parsed?.model) && typeof parsed.model.modelID === 'string'
            ? parsed.model.modelID
            : undefined
      const providerID =
        typeof parsed?.providerID === 'string'
          ? parsed.providerID
          : isRecord(parsed?.model) && typeof parsed.model.providerID === 'string'
            ? parsed.model.providerID
            : undefined
      const tokens = isRecord(parsed?.tokens)
        ? (parsed.tokens as OpenCodeTokenUsage)
        : partTokensByMessage.get(mrow.id)
      const timeCreated = readTimestamp(timeObj?.created) ?? readTimestamp(mrow.time_created)
      const timeCompleted = readTimestamp(timeObj?.completed)
      const timeStreamed = readTimestamp(timeObj?.streamed)
      const tools = toolsByMessage.get(mrow.id)

      messages.push({
        id: mrow.id,
        sessionId: mrow.session_id,
        type: role,
        ...(tools?.length ? { tools } : {}),
        ...(timeStreamed !== undefined ? { timeStreamed } : {}),
        seq: idx + 1,
        ...(timeCreated !== undefined ? { timeCreated } : {}),
        ...(timeCompleted !== undefined ? { timeCompleted } : {}),
        ...(typeof parsed?.agent === 'string' && parsed.agent
          ? { agent: parsed.agent }
          : typeof parsed?.mode === 'string' && parsed.mode
            ? { agent: parsed.mode }
            : {}),
        ...(modelId || providerID
          ? {
              model: {
                ...(modelId ? { id: modelId } : {}),
                ...(providerID ? { providerID } : {}),
              },
            }
          : {}),
        ...(typeof parsed?.finish === 'string' && parsed.finish ? { finish: parsed.finish } : {}),
        ...(isRecord(parsed?.error)
          ? {
              error: {
                ...(typeof parsed.error.name === 'string' ? { type: parsed.error.name } : {}),
                ...(typeof parsed.error.message === 'string'
                  ? { message: parsed.error.message }
                  : {}),
              },
            }
          : {}),
        ...(tokens ? { tokens } : {}),
      })
    }

    yield { session, messages }
  }
}

function readToolTiming(part: unknown): OpenCodeToolTiming[] {
  if (!isRecord(part) || part.type !== 'tool' || !isRecord(part.state)) return []
  const time = part.state.time
  if (!isRecord(time) || typeof part.callID !== 'string' || typeof part.tool !== 'string') return []
  const start = readTimestamp(time.start)
  const end = readTimestamp(time.end)
  if (start === undefined) return []
  return [{ id: part.callID, name: part.tool, start, ...(end !== undefined ? { end } : {}) }]
}

function sumOpenCodeTokens(
  a: OpenCodeTokenUsage | undefined,
  b: OpenCodeTokenUsage
): OpenCodeTokenUsage {
  const n = (v: number | null | undefined): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0
  return {
    input: n(a?.input) + n(b.input),
    output: n(a?.output) + n(b.output),
    reasoning: n(a?.reasoning) + n(b.reasoning),
    cache: {
      read: n(a?.cache?.read ?? a?.cacheRead) + n(b.cache?.read ?? b.cacheRead),
      write: n(a?.cache?.write ?? a?.cacheWrite) + n(b.cache?.write ?? b.cacheWrite),
    },
  }
}

function parseModelJson(raw: string): OpenCodeModelRef | undefined {
  const parsed = safeJsonParse(raw)
  if (!parsed) return undefined
  return {
    ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
    ...(typeof parsed.providerID === 'string' ? { providerID: parsed.providerID } : {}),
    ...(typeof parsed.variant === 'string' ? { variant: parsed.variant } : {}),
  }
}

function safeJsonParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < 253402300800000
    ? value
    : undefined
}
