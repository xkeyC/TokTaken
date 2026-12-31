import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import type { FileCursorStore } from './cursor-store.js'
import type { SessionCursor } from './types.js'

const SAMPLE = 4096
const FORMAT = 1

export const scanDigest = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex')

export function sqliteFiles(db: string): string[] {
  return [db, db + '-wal', db + '-shm']
}

interface Fingerprint {
  size: number
  mtimeMs: number
  ino: string
  birth: string
  change: string
  head: string
  tail: string
  middle: string
  full?: string
}

export interface TranscriptAnchor {
  offset: number
  line: number
  length: number
  digest: string
  cwd?: string
  version?: string
  agentLinks: [string, string][]
}

interface Watermark {
  sessionId: string
  step: number | null
  lastTurnId?: string
  prefix?: string
}

interface ScanRecord {
  files: (Fingerprint | null)[]
  scannedAt: number
  cursors: Watermark[]
  pending: boolean
  anchor?: TranscriptAnchor
}

export interface ScannedSession {
  sessionId: string
  cursor: SessionCursor | null
  /** Supply only for sessions emitting new turns. */
  update?: SessionCursor | undefined
  prefix?: string
}

interface Candidate {
  key: string
  record: ScanRecord
  required: string[]
}

function identity(info: import('node:fs').BigIntStats) {
  return {
    size: Number(info.size),
    mtimeMs: Number(info.mtimeNs) / 1e6,
    ino: info.dev + ':' + info.ino,
    birth: String(info.birthtimeNs),
    change: info.mtimeNs + ':' + info.ctimeNs,
  }
}

async function digestRange(file: FileHandle, offset: number, length: number): Promise<string> {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(Math.min(length, 128 * 1024))
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(
      buf,
      0,
      Math.min(buf.length, length - done),
      offset + done
    )
    if (!bytesRead) throw new Error('Scan input changed while reading')
    hash.update(buf.subarray(0, bytesRead))
    done += bytesRead
  }
  return hash.digest('hex')
}

async function samples(file: FileHandle, size: number) {
  const n = Math.min(size, SAMPLE)
  const head = await digestRange(file, 0, n)
  const tail = n === size ? head : await digestRange(file, size - n, n)
  const middle = size <= 2 * n ? head : await digestRange(file, Math.floor((size - n) / 2), n)
  return { head, tail, middle }
}

function matches(a: Awaited<ReturnType<typeof samples>>, b: Fingerprint): boolean {
  return a.head === b.head && a.tail === b.tail && a.middle === b.middle
}

async function fingerprint(
  filePath: string,
  old?: Fingerprint | null,
  anchor?: TranscriptAnchor,
  scannedAt = Date.now()
) {
  const file = await open(filePath, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!file) return { value: null, append: false }
  try {
    const info = await file.stat({ bigint: true })
    const meta = identity(info)
    const size = meta.size
    // Never rely on the mtime, even for old files. Use a full byte digest on
    // filesystems without precise change times or a stable inode. No JSON/SQL parsing.
    const sampledAt = old?.change === meta.change ? scannedAt : Date.now()
    const recent = Math.abs(sampledAt - meta.mtimeMs) < 2_000
    const coarse =
      !info.ino ||
      info.ctimeNs % 1_000_000n === 0n ||
      (process.platform === 'win32' && info.ctimeNs === info.birthtimeNs) ||
      (old?.change === meta.change && old.full !== undefined) ||
      (recent && (process.platform === 'win32' || info.mtimeNs % 1_000_000n === 0n)) ||
      filePath.endsWith('-shm')
    const value: Fingerprint = {
      ...meta,
      ...(await samples(file, size)),
      ...(coarse && size > SAMPLE * 2 ? { full: await digestRange(file, 0, size) } : {}),
    }
    let append = false
    if (old && old.ino === meta.ino && old.birth === meta.birth && size > old.size) {
      // Compare samples at the old EOF, not the new EOF.
      append =
        matches(await samples(file, old.size), old) &&
        (!old.full || (await digestRange(file, 0, old.size)) === old.full)
    }
    const anchorOK =
      !anchor ||
      (anchor.offset >= 0 &&
        anchor.length > 0 &&
        anchor.offset + anchor.length <= size &&
        (await digestRange(file, anchor.offset, anchor.length)) === anchor.digest)
    const end = identity(await file.stat({ bigint: true }))
    if (end.change !== meta.change || end.size !== size) throw new Error('Unstable scan input')
    return { value, append, anchorOK }
  } finally {
    await file.close()
  }
}

async function stableAfterScan(paths: string[], files: (Fingerprint | null)[]): Promise<boolean> {
  // Never pair a parser result with a newer fingerprint if an append,
  // WAL checkpoint or file replacement raced collection.
  // SQLite updates read marks through mmap without necessarily changing
  // SHM timestamps. Record the reader's own post-query marks, then verify
  // that the DB and WAL did not change under the query.
  for (const [i, file] of paths.entries()) {
    if (!file.endsWith('-shm')) continue
    const after = await fingerprint(file).catch(() => null)
    if (!after) return false
    files[i] = after.value
  }
  const stable = await Promise.all(
    paths.map(async (file, i) => {
      const now = await stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      const before = files[i]
      if (!now || !before) return !before && !now
      const after = identity(now)
      return (
        after.ino === before.ino &&
        after.birth === before.birth &&
        after.size === before.size &&
        after.change === before.change
      )
    })
  ).catch(() => null)
  return stable?.every(Boolean) ?? false
}

type Mode = 'skip' | 'append' | 'read' | 'reset'

/** A read-only decision and a tentative update for one source, possibly several SQLite files. */
export interface ScanProbe {
  mode: Mode
  previous?: ScanRecord
  /** Dependency fingerprint for sharing a single SQLite summary query across sessions. */
  dependencyKey(start: number): string
  cursor(sessionId: string, reset?: boolean): Promise<SessionCursor | null>
  stage(sessions: ScannedSession[], pending: boolean, anchor?: TranscriptAnchor): Promise<void>
}

export interface ScanStats {
  skipped: number
  resumed: number
  full: number
  /** Bytes read by the Claude JSONL parser, excluding bounded fingerprint samples. */
  transcriptBytes: number
}

/** A run-local plan. No inspect/stage call writes a cursor or a cache file. */
export class FileScanState {
  readonly stats: ScanStats = { skipped: 0, resumed: 0, full: 0, transcriptBytes: 0 }
  private readonly staged: Candidate[] = []
  private readonly confirmed = new Set<string>()
  private readonly stale = new Map<string, SessionCursor>()
  private readonly target: string
  private records: Record<string, ScanRecord> = {}
  private corrupt = false

  private constructor(
    dir: string,
    private readonly harness: string,
    private readonly store: FileCursorStore,
    private readonly initial: Readonly<Record<string, SessionCursor>>,
    private readonly filtered: boolean
  ) {
    this.target = path.join(dir, harness.replace(/[^a-zA-Z0-9._-]/g, '_') + '.json')
  }

  static async open(
    dir: string,
    harness: string,
    store: FileCursorStore,
    filtered = false
  ): Promise<FileScanState> {
    const state = new FileScanState(dir, harness, store, await store.snapshot(harness), filtered)
    try {
      const parsed = await store.storage.decode(await readFile(state.target, 'utf8')) as {version: number; records: Record<string, ScanRecord>; checksum: string}
      if (
        parsed.version !== FORMAT ||
        !parsed.records ||
        typeof parsed.records !== 'object' ||
        parsed.checksum !== scanDigest(JSON.stringify(parsed.records))
      ) {
        throw new Error('Invalid scan state')
      }
      state.records = parsed.records
    } catch (error) {
      state.corrupt = (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
    return state
  }

  async inspect(
    source: string,
    companions: string[] = [],
    kind: 'transcript' | 'sqlite' | 'enriched' = 'transcript'
  ): Promise<ScanProbe | undefined> {
    const paths = [source, ...companions].map((file) => path.resolve(file))
    const key = scanDigest(JSON.stringify(paths))
    const old = this.records[key]
    const snapshots = await Promise.all(
      paths.map((file, i) =>
        fingerprint(file, old?.files[i], i === 0 ? old?.anchor : undefined, old?.scannedAt)
      )
    ).catch(() => null)
    const main = snapshots?.[0]
    if (!snapshots || !main?.value) return undefined
    const files = snapshots.map((snapshot) => snapshot.value)
    const previous = old?.files[0]
    const rollback = new Set<string>()
    let mode: Mode = this.corrupt ? 'reset' : 'read'
    if (old && previous) {
      const same = JSON.stringify(files) === JSON.stringify(old.files)
      const replaced =
        previous.ino !== main.value.ino ||
        previous.birth !== main.value.birth ||
        main.value.size < previous.size
      if (replaced || !main.anchorOK) mode = 'reset'
      else if (same) mode = !old.pending ? 'skip' : old.anchor ? 'append' : 'read'
      else if (kind === 'sqlite')
        mode = 'read' // Validate logical row prefixes after a checkpoint.
      else if (
        kind === 'enriched' &&
        (main.append || JSON.stringify(main.value) === JSON.stringify(previous))
      )
        mode = 'read'
      else if (main.append && JSON.stringify(files.slice(1)) === JSON.stringify(old.files.slice(1)))
        mode = 'append'
      else mode = 'reset'
      for (const mark of old.cursors) {
        const live = this.initial[mark.sessionId]
        if (
          mark.step !== null &&
          (!live ||
            live.lastStepIndex < mark.step ||
            (live.lastStepIndex === mark.step &&
              mark.lastTurnId &&
              live.lastTurnId !== mark.lastTurnId))
        ) {
          rollback.add(mark.sessionId)
          if (kind === 'sqlite' && mode !== 'reset') mode = 'read'
          else mode = 'reset'
        }
      }
    }

    // Invalidate even an empty replacement which has no parsable session yet.
    if (!this.filtered && mode === 'reset' && old) {
      for (const mark of old.cursors) {
        const live = this.initial[mark.sessionId]
        if (live) this.stale.set(mark.sessionId, live)
      }
    }
    if (mode === 'skip') this.stats.skipped++
    else if (mode === 'append' && old?.anchor) this.stats.resumed++
    else this.stats.full++
    return {
      mode,
      ...(old ? { previous: old } : {}),
      dependencyKey: (start) => scanDigest(JSON.stringify(files.slice(start))),
      cursor: async (sessionId, reset = false) => {
        const live = this.initial[sessionId] ?? null
        if (mode === 'reset' || reset || rollback.has(sessionId)) {
          if (live) this.stale.set(sessionId, live)
          return null
        }
        return live
      },
      stage: async (sessions, pending, anchor) => {
        if (!sessions.length) return
        if (!(await stableAfterScan(paths, files))) return
        // A removed session may later reappear in the same DB with its seq
        // restarted at zero. Never leave its orphaned high cursor behind.
        if (kind === 'sqlite' && old && !this.filtered) {
          const active = new Set(sessions.map((session) => session.sessionId))
          for (const mark of old.cursors) {
            const live = this.initial[mark.sessionId]
            if (!active.has(mark.sessionId) && live) this.stale.set(mark.sessionId, live)
          }
        }
        if (!pending && sessions.every((s) => !s.cursor && !s.update)) return
        const required: string[] = []
        const cursors = sessions.map(({ sessionId, cursor, update, prefix }) => {
          if (update) required.push(sessionId)
          const last = update ?? cursor
          return {
            sessionId,
            step: last?.lastStepIndex ?? null,
            ...(last?.lastTurnId ? { lastTurnId: last.lastTurnId } : {}),
            ...(prefix ? { prefix } : {}),
          }
        })
        this.staged.push({
          key,
          required,
          record: {
            files,
            scannedAt: Date.now(),
            pending,
            cursors,
            ...(anchor ? { anchor } : {}),
          },
        })
      },
    }
  }

  async invalidateStaleCursors(): Promise<void> {
    const stale = [...this.stale.values()]
    this.stale.clear()
    await this.store.resetSessions(this.harness, stale)
  }

  confirm(cursors: SessionCursor[]): void {
    for (const cursor of cursors) this.confirmed.add(cursor.sessionId)
  }

  async commit(allowUnchanged: boolean): Promise<void> {
    if (!this.staged.length) return
    const current = await this.store.snapshot(this.harness)
    let changed = false
    for (const { key, record, required } of this.staged) {
      if (!required.length && !allowUnchanged) continue
      if (!required.every((id) => this.confirmed.has(id))) continue
      let consistent = true
      for (const mark of record.cursors) {
        const live = current[mark.sessionId]
        if (
          (live?.lastStepIndex ?? null) !== mark.step ||
          (mark.lastTurnId && live?.lastTurnId !== mark.lastTurnId)
        ) {
          consistent = false
          break
        }
      }
      if (!consistent) continue
      // An unchanged pending tail can be checked on every run. Avoid rewriting
      // the whole harness manifest just to refresh its scan timestamp.
      const old = this.records[key]
      if (old && JSON.stringify({ ...record, scannedAt: old.scannedAt }) === JSON.stringify(old)) {
        continue
      }
      this.records[key] = record
      changed = true
    }
    if (!changed) return
    const records = this.records
    const payload = { version: FORMAT, records, checksum: scanDigest(JSON.stringify(records)) }
    await mkdir(path.dirname(this.target), { recursive: true, mode: 0o700 })
    const tmp = this.target + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(tmp, await this.store.storage.encode(payload), { mode: 0o600 })
      await rename(tmp, this.target)
    } finally {
      await unlink(tmp).catch(() => undefined)
    }
  }
}
