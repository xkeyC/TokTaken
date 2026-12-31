import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import zlib from 'node:zlib'
import type { ReporterLogger } from '@toktaken/harness-core'
import { isRecord, readFiniteNumber, readString, readTimestampMs } from './privacy.js'
import type {
  OpenClawSessionWindowRow,
  OpenClawStoredSession,
  OpenClawTranscriptRow,
} from './types.js'

const require = createRequire(import.meta.url)

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike
  close(): void
}

interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean; timeout?: number }
  ) => SqliteDatabaseLike
}

let cachedSqlite: NodeSqliteModule | null | undefined

function loadNodeSqlite(): NodeSqliteModule | null {
  if (cachedSqlite !== undefined) return cachedSqlite
  try {
    cachedSqlite = require('node:sqlite') as NodeSqliteModule
  } catch {
    cachedSqlite = null
  }
  return cachedSqlite
}

export interface OpenClawDataSource {
  source: 'sqlite' | 'jsonl'
  agentId: string
  filePath: string
}

/**
 * Discovers all persistent OpenClaw SQLite databases and legacy JSONL transcript files
 * under `<stateDir>/agents/<agentId>/`.
 * Explicitly ignores `incognito-openclaw-agent.sqlite` and temp/wal/shm sidecars.
 */
export async function discoverOpenClawDataSources(
  stateOrDataDir: string
): Promise<OpenClawDataSource[]> {
  const resolved = path.resolve(stateOrDataDir)
  if (!existsSync(resolved)) return []

  if (resolved.endsWith('.sqlite') || resolved.endsWith('.db')) {
    if (path.basename(resolved) === 'incognito-openclaw-agent.sqlite') return []
    return [{ source: 'sqlite', agentId: inferAgentIdFromPath(resolved), filePath: resolved }]
  }
  if (resolved.endsWith('.jsonl')) {
    return [{ source: 'jsonl', agentId: inferAgentIdFromPath(resolved), filePath: resolved }]
  }

  const sources: OpenClawDataSource[] = []
  const agentsDir =
    path.basename(resolved) === 'agents' ? resolved : path.join(resolved, 'agents')

  if (existsSync(agentsDir)) {
    const agentEntries = await readdir(agentsDir, { withFileTypes: true }).catch(() => [])
    for (const entry of agentEntries) {
      if (!entry.isDirectory()) continue
      const agentId = entry.name
      const agentRoot = path.join(agentsDir, agentId)

      const sqlitePath = path.join(agentRoot, 'agent', 'openclaw-agent.sqlite')
      if (existsSync(sqlitePath)) {
        sources.push({ source: 'sqlite', agentId, filePath: sqlitePath })
      }

      const sessionsDir = path.join(agentRoot, 'sessions')
      if (existsSync(sessionsDir)) {
        const files = await readdir(sessionsDir, { withFileTypes: true }).catch(() => [])
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
          sources.push({
            source: 'jsonl',
            agentId,
            filePath: path.join(sessionsDir, file.name),
          })
        }
      }
    }
  } else {
    // Also support passing a single agent's `sessions/` directory directly.
    const directFiles = await readdir(resolved, { withFileTypes: true }).catch(() => [])
    for (const file of directFiles) {
      if (file.isFile() && file.name.endsWith('.jsonl')) {
        sources.push({
          source: 'jsonl',
          agentId: inferAgentIdFromPath(path.join(resolved, file.name)),
          filePath: path.join(resolved, file.name),
        })
      } else if (file.isFile() && file.name === 'openclaw-agent.sqlite') {
        sources.push({
          source: 'sqlite',
          agentId: inferAgentIdFromPath(path.join(resolved, file.name)),
          filePath: path.join(resolved, file.name),
        })
      }
    }
  }

  sources.sort((a, b) => a.filePath.localeCompare(b.filePath))
  return sources
}

export interface ReadOpenClawOptions {
  sessionId?: string
  sinceMs?: number
  logger?: ReporterLogger
  onError?: () => void
  /** Optional Zstd decompression override (defaults to `zlib.zstdDecompressSync`). */
  decompressZstd?: (data: Uint8Array) => string | null
}

/**
 * Reads sessions and transcript events read-only from an OpenClaw agent SQLite database
 * (`agents/<agentId>/agent/openclaw-agent.sqlite`).
 */
export function readOpenClawSqliteSessions(
  dbPath: string,
  agentId: string,
  options: ReadOpenClawOptions = {}
): OpenClawStoredSession[] {
  return [...streamOpenClawSqliteSessions(dbPath, agentId, options)]
}

export function* streamOpenClawSqliteSessions(
  dbPath: string,
  agentId: string,
  options: ReadOpenClawOptions = {}
): Generator<OpenClawStoredSession> {
  if (!existsSync(dbPath)) return
  if (path.basename(dbPath) === 'incognito-openclaw-agent.sqlite') return

  const sqlite = loadNodeSqlite()
  if (!sqlite) {
    options.logger?.warn('node:sqlite unavailable; skipping OpenClaw SQLite store', { dbPath })
    return
  }

  let db: SqliteDatabaseLike | null = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 })
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name?: unknown
        }>
      )
        .map((row) => readString(row.name))
        .filter((name): name is string => Boolean(name))
    )

    if (!tables.has('transcript_events')) {
      return
    }

    const windowMap = new Map<string, OpenClawSessionWindowRow>()
    if (tables.has('session_windows')) {
      const cols = getTableColumns(db, 'session_windows')
      const selectCols = [
        'session_id',
        cols.has('session_key') ? 'session_key' : 'NULL AS session_key',
        cols.has('agent_harness_id') ? 'agent_harness_id' : 'NULL AS agent_harness_id',
        cols.has('parent_session_key') ? 'parent_session_key' : 'NULL AS parent_session_key',
        cols.has('spawned_by') ? 'spawned_by' : 'NULL AS spawned_by',
        cols.has('model_provider') ? 'model_provider' : 'NULL AS model_provider',
        cols.has('model') ? 'model' : 'NULL AS model',
        cols.has('status') ? 'status' : 'NULL AS status',
        cols.has('started_at') ? 'started_at' : 'NULL AS started_at',
        cols.has('ended_at') ? 'ended_at' : 'NULL AS ended_at',
        cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
        cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      ]

      const clauses: string[] = []
      const params: unknown[] = []
      if (options.sessionId) {
        clauses.push('session_id = ?')
        params.push(options.sessionId)
      }
      if (options.sinceMs !== undefined && cols.has('updated_at')) {
        clauses.push('(updated_at IS NULL OR updated_at >= ?)')
        params.push(options.sinceMs)
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db
        .prepare(
          `SELECT ${selectCols.join(', ')} FROM session_windows ${where} ORDER BY created_at ASC`
        )
        .all(...params) as Array<Record<string, unknown>>

      for (const row of rows) {
        const sessionId = readString(row.session_id)
        if (!sessionId) continue
        const sessionKey = readString(row.session_key)
        const agentHarnessId = readString(row.agent_harness_id)
        const parentSessionKey = readString(row.parent_session_key)
        const spawnedBy = readString(row.spawned_by)
        const modelProvider = readString(row.model_provider)
        const model = readString(row.model)
        const status = readString(row.status)
        const startedAt = readTimestampMs(row.started_at)
        const endedAt = readTimestampMs(row.ended_at)
        const createdAt = readTimestampMs(row.created_at)
        const updatedAt = readTimestampMs(row.updated_at)

        windowMap.set(sessionId, {
          sessionId,
          agentId,
          ...(sessionKey ? { sessionKey } : {}),
          ...(agentHarnessId ? { agentHarnessId } : {}),
          ...(parentSessionKey ? { parentSessionKey } : {}),
          ...(spawnedBy ? { spawnedBy } : {}),
          ...(modelProvider ? { modelProvider } : {}),
          ...(model ? { model } : {}),
          ...(status ? { status } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        })
      }
    }

    const evCols = getTableColumns(db, 'transcript_events')
    const hasZstd = evCols.has('event_zstd')
    const hasCreatedAt = evCols.has('created_at')
    const selectEventCols = [
      'session_id',
      'seq',
      'event_json',
      hasZstd ? 'event_zstd' : 'NULL AS event_zstd',
      hasCreatedAt ? 'created_at' : 'NULL AS created_at',
    ]

    const evParams: unknown[] = []
    const evWhere = options.sessionId ? 'WHERE session_id = ?' : ''
    if (options.sessionId) evParams.push(options.sessionId)

    // Preserve window creation order, then event-only sessions by ID. Never
    // materialize the event bodies of more than one session in JavaScript.
    const ids = db
      .prepare(
        `SELECT DISTINCT session_id FROM transcript_events ${evWhere} ORDER BY session_id ASC`
      )
      .all(...evParams) as Array<{ session_id: string }>
    const allSessionIds = new Set(windowMap.keys())
    for (const row of ids) {
      const id = readString(row.session_id)
      if (id) allSessionIds.add(id)
    }
    const statement = db.prepare(
      `SELECT ${selectEventCols.join(', ')} FROM transcript_events WHERE session_id = ? ORDER BY seq ASC`
    )
    const decompressZstd = options.decompressZstd ?? tryDecompressZstd
    let warnedZstdUnavailable = false
    for (const sessionId of allSessionIds) {
      const rows: OpenClawTranscriptRow[] = []
      const decodeGapSeqs: number[] = []
      for (const row of statement.all(sessionId) as Array<Record<string, unknown>>) {
        const seq = readFiniteNumber(row.seq)
        if (seq === undefined) continue
        const roundedSeq = Math.round(seq)

        let jsonText: string | null = typeof row.event_json === 'string' ? row.event_json : null
        if (
          jsonText === null &&
          row.event_zstd instanceof Uint8Array &&
          row.event_zstd.byteLength > 0
        ) {
          const decoded = decompressZstd(row.event_zstd)
          if (decoded === null) {
            decodeGapSeqs.push(roundedSeq)
            if (!warnedZstdUnavailable) {
              warnedZstdUnavailable = true
              options.logger?.warn(
                'OpenClaw SQLite contains zstd-compressed transcript_events that could not be decompressed; holding cursor before gap',
                { dbPath }
              )
            }
            continue
          }
          jsonText = decoded
        }
        if (!jsonText) continue

        let parsed: unknown
        try {
          parsed = JSON.parse(jsonText)
        } catch {
          continue
        }
        if (!isRecord(parsed)) continue

        const createdAt = readTimestampMs(row.created_at)
        rows.push({
          seq: roundedSeq,
          ...(createdAt !== undefined ? { createdAt } : {}),
          entry: parsed,
        })
      }

      const windowRow: OpenClawSessionWindowRow = windowMap.get(sessionId) ?? {
        sessionId,
        agentId,
      }

      // Extract workspace cwd from session header if present.
      const header = rows.find((r) => readString(r.entry.type) === 'session')
      const headerCwd = header ? readString(header.entry.cwd) : undefined
      if (headerCwd && !windowRow.workspaceDir) {
        windowRow.workspaceDir = headerCwd
      }

      const firstDecodeGapSeq = decodeGapSeqs.length > 0 ? Math.min(...decodeGapSeqs) : undefined
      if (!rows.length && !windowMap.has(sessionId) && firstDecodeGapSeq === undefined) continue
      yield {
        source: 'sqlite',
        sourcePath: dbPath,
        agentId,
        session: windowRow,
        rows,
        ...(rows.length === 0 && firstDecodeGapSeq === undefined ? { summaryOnly: true } : {}),
        ...(firstDecodeGapSeq !== undefined
          ? {
              incompleteGapSeq: firstDecodeGapSeq,
              incompleteGapSeqs: [...decodeGapSeqs].sort((a, b) => a - b),
            }
          : {}),
      }
    }
  } catch (error) {
    options.onError?.()
    options.logger?.warn('Failed reading OpenClaw SQLite database', {
      dbPath,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Reads a legacy OpenClaw JSONL session transcript (`agents/<agentId>/sessions/<id>.jsonl`).
 */
export async function readOpenClawJsonlSession(
  filePath: string,
  agentId: string
): Promise<OpenClawStoredSession | null> {
  let content: string
  try {
    content = await readFile(filePath, 'utf8')
  } catch {
    return null
  }

  const lines = content.split(/\r?\n/)
  const rows: OpenClawTranscriptRow[] = []
  let sessionId: string | undefined
  let workspaceDir: string | undefined
  let sessionKey: string | undefined
  let agentHarnessId: string | undefined
  let parentSessionKey: string | undefined
  let createdAt: number | undefined

  for (const [idx, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue

    if (readString(parsed.type) === 'session') {
      sessionId = readString(parsed.id) ?? sessionId
      workspaceDir = readString(parsed.cwd) ?? workspaceDir
      sessionKey = readString(parsed.sessionKey) ?? sessionKey
      agentHarnessId = readString(parsed.agentHarnessId) ?? agentHarnessId
      parentSessionKey = readString(parsed.parentSessionKey) ?? parentSessionKey
      createdAt = readTimestampMs(parsed.timestamp) ?? createdAt
    }

    const rowTs = readTimestampMs(parsed.timestamp)
    rows.push({
      seq: idx,
      ...(rowTs !== undefined ? { createdAt: rowTs } : {}),
      entry: parsed,
    })
  }

  const fallbackSessionId = path.basename(filePath, '.jsonl')
  const resolvedSessionId = sessionId ?? fallbackSessionId
  if (!resolvedSessionId || rows.length === 0) return null

  return {
    source: 'jsonl',
    sourcePath: filePath,
    agentId,
    session: {
      sessionId: resolvedSessionId,
      agentId,
      ...(sessionKey ? { sessionKey } : {}),
      ...(agentHarnessId ? { agentHarnessId } : {}),
      ...(parentSessionKey ? { parentSessionKey } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    },
    rows,
  }
}

function getTableColumns(db: SqliteDatabaseLike, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>
  return new Set(
    rows.map((row) => readString(row.name)).filter((name): name is string => Boolean(name))
  )
}

function tryDecompressZstd(data: Uint8Array): string | null {
  const fn = (zlib as unknown as { zstdDecompressSync?: (buf: Uint8Array) => Buffer })
    .zstdDecompressSync
  if (typeof fn !== 'function') return null
  try {
    return fn(data).toString('utf8')
  } catch {
    return null
  }
}

function inferAgentIdFromPath(filePath: string): string {
  const parts = path.resolve(filePath).split(path.sep)
  const agentsIdx = parts.lastIndexOf('agents')
  if (agentsIdx >= 0 && agentsIdx + 1 < parts.length) {
    const candidate = parts[agentsIdx + 1]
    if (candidate) return candidate
  }
  return 'default'
}
