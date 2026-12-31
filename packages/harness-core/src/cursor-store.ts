import { LocalState } from './local-state.js'
import crypto from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { withFileLock } from './file-lock.js'
import type { CursorStoreLike, HarnessCursorState, HarnessId, SessionCursor } from './types.js'

export const DEFAULT_MAX_SESSIONS_PER_HARNESS = 50_000

export interface FileCursorStoreOptions {
  configDir?: string
  /** Isolate date-filtered progress from durable full-history watermarks. */
  since?: Date
  /** Maximum session cursors retained per harness (<= 0 or Infinity disables pruning). Default: 50,000. */
  maxSessionsPerHarness?: number
}

interface CachedCursorState {
  ino: number
  size: number
  mtimeMs: number
  state: HarnessCursorState
}

/**
 * Persists per-harness, per-session reporting watermarks so incremental hooks and
 * offline sync never re-report already-ingested steps.
 */
export class FileCursorStore implements CursorStoreLike {
  readonly storage: LocalState
  private readonly cursorDir: string
  private readonly sinceMs: number | undefined
  private readonly maxSessionsPerHarness: number
  private readonly readCache = new Map<string, CachedCursorState>()

  constructor(cursorDir: string, options: FileCursorStoreOptions = {}) {
    this.sinceMs = options.since?.getTime()
    this.storage = new LocalState(options.configDir ?? cursorDir)
    this.cursorDir = options.since ? path.join(cursorDir, 'partial') : cursorDir
    this.maxSessionsPerHarness = options.maxSessionsPerHarness ?? DEFAULT_MAX_SESSIONS_PER_HARNESS
  }

  async getSession(harness: HarnessId, sessionId: string): Promise<SessionCursor | null> {
    const state = await this.readStateCached(harness)
    return state.sessions[sessionId] ?? null
  }

  /** Read one coherent snapshot when checking many cached files or database sessions. */
  async snapshot(harness: HarnessId): Promise<Readonly<Record<string, SessionCursor>>> {
    return (await this.readStateFromDisk(harness)).sessions
  }

  /** Discard stale file offsets without undoing a newer concurrent hook commit. */
  async resetSessions(harness: HarnessId, stale: readonly SessionCursor[]): Promise<void> {
    if (!stale.length) return
    await withFileLock(`${this.filePathFor(harness)}.lock`, async () => {
      const state = await this.readStateFromDisk(harness)
      let changed = false
      for (const cursor of stale) {
        const live = state.sessions[cursor.sessionId]
        if (live?.lastStepIndex !== cursor.lastStepIndex || live.updatedAt !== cursor.updatedAt)
          continue
        delete state.sessions[cursor.sessionId]
        changed = true
      }
      if (changed) await this.writeState(harness, state)
    })
  }

  async setSessions(harness: HarnessId, cursors: readonly SessionCursor[]): Promise<void> {
    if (cursors.length === 0) return
    // Serialize read-modify-write across concurrent hook processes via an exclusive lock.
    await withFileLock(`${this.filePathFor(harness)}.lock`, async () => {
      const state = await this.readStateFromDisk(harness)
      for (const cursor of cursors) {
        const existing = state.sessions[cursor.sessionId]
        if (!existing || cursor.lastStepIndex >= existing.lastStepIndex) {
          state.sessions[cursor.sessionId] = cursor
        }
      }
      this.pruneOldSessions(state)
      await this.writeState(harness, state)
    })
  }

  private filePathFor(harness: HarnessId): string {
    const safeName = harness.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(this.cursorDir, `${safeName}.json`)
  }

  private async readStateCached(harness: HarnessId): Promise<HarnessCursorState> {
    const target = this.filePathFor(harness)
    try {
      const info = await stat(target)
      const cached = this.readCache.get(target)
      if (
        cached &&
        cached.ino === info.ino &&
        cached.size === info.size &&
        cached.mtimeMs === info.mtimeMs
      ) {
        return cached.state
      }
      const state = await this.readStateFromDisk(harness)
      this.readCache.set(target, {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        state,
      })
      return state
    } catch {
      this.readCache.delete(target)
      return { version: 1, sessions: {} }
    }
  }

  private async readStateFromDisk(harness: HarnessId): Promise<HarnessCursorState> {
    try {
      const raw = await readFile(this.filePathFor(harness), 'utf8')
      const parsed = await this.storage.decode(raw) as Partial<HarnessCursorState> & { sinceMs?: number }
      // Reuse a partial scan for the same or a narrower window. Widening
      // requires a rescan. Keep only one partial file per harness, even for --since 7d.
      if (
        this.sinceMs !== undefined &&
        !(typeof parsed?.sinceMs === 'number' && parsed.sinceMs <= this.sinceMs)
      ) {
        return { version: 1, sessions: {} }
      }
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.sessions &&
        typeof parsed.sessions === 'object'
      ) {
        return { version: 1, sessions: { ...parsed.sessions } }
      }
    } catch {
      // Missing or corrupted cursor file starts fresh.
    }
    return { version: 1, sessions: {} }
  }

  private async writeState(harness: HarnessId, state: HarnessCursorState): Promise<void> {
    await mkdir(this.cursorDir, { recursive: true, mode: 0o700 })
    const target = this.filePathFor(harness)
    const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, await this.storage.encode({ ...state, sinceMs: this.sinceMs }), {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(temp, target)
    try {
      const info = await stat(target)
      this.readCache.set(target, {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        state: { version: 1, sessions: { ...state.sessions } },
      })
    } catch {
      this.readCache.delete(target)
    }
  }

  private pruneOldSessions(state: HarnessCursorState): void {
    if (!Number.isFinite(this.maxSessionsPerHarness) || this.maxSessionsPerHarness <= 0) return
    const entries = Object.entries(state.sessions)
    if (entries.length <= this.maxSessionsPerHarness) return
    entries.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    state.sessions = Object.fromEntries(entries.slice(0, this.maxSessionsPerHarness))
  }
}
