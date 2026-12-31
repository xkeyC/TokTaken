import { LocalState } from './local-state.js'
import crypto from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { withFileLock } from './file-lock.js'
import type {
  HarnessId,
  RealtimeCursorStoreLike,
  RealtimeFileCursor,
} from './types.js'

export const DEFAULT_MAX_REALTIME_CURSORS_PER_HARNESS = 5_000

export interface FileRealtimeCursorStoreOptions {
  configDir?: string
  maxCursorsPerHarness?: number
}

export interface RealtimeCursorState {
  version: 1
  cursors: Record<string, RealtimeFileCursor>
}

export interface IncrementalJsonlReadResult {
  lines: string[]
  nextByteOffset: number
}

/**
 * Persists byte-offset cursors for mid-turn real-time transcript readers inside
 * `<realtimeCursorDir>/<harness>.json`.
 *
 * Completely isolated from `FileCursorStore` so mid-turn real-time pulses NEVER
 * advance or mutate durable turn-end `SessionCursor` watermarks.
 */
export class FileRealtimeCursorStore implements RealtimeCursorStoreLike {
  private readonly storage: LocalState
  private readonly realtimeCursorDir: string
  private readonly maxCursorsPerHarness: number

  constructor(realtimeCursorDir: string, options: FileRealtimeCursorStoreOptions = {}) {
    this.storage = new LocalState(options.configDir ?? realtimeCursorDir)
    this.realtimeCursorDir = realtimeCursorDir
    this.maxCursorsPerHarness =
      options.maxCursorsPerHarness ?? DEFAULT_MAX_REALTIME_CURSORS_PER_HARNESS
  }

  async get(harness: HarnessId, key: string): Promise<RealtimeFileCursor | null> {
    const state = await this.readState(harness)
    return state.cursors[key] ?? null
  }

  async setMany(harness: HarnessId, cursors: readonly RealtimeFileCursor[]): Promise<void> {
    if (cursors.length === 0) return
    await withFileLock(`${this.filePathFor(harness)}.lock`, async () => {
      const state = await this.readState(harness)
      for (const cursor of cursors) {
        if (!cursor.key) continue
        // Always accept the latest byteOffset (including resets when a file is truncated/replaced).
        state.cursors[cursor.key] = cursor
      }
      this.pruneOldCursors(state)
      await this.writeState(harness, state)
    })
  }

  private filePathFor(harness: HarnessId): string {
    const safeName = harness.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(this.realtimeCursorDir, `${safeName}.json`)
  }

  private async readState(harness: HarnessId): Promise<RealtimeCursorState> {
    try {
      const raw = await readFile(this.filePathFor(harness), 'utf8')
      const parsed = await this.storage.decode(raw) as Partial<RealtimeCursorState>
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.cursors &&
        typeof parsed.cursors === 'object'
      ) {
        return { version: 1, cursors: { ...parsed.cursors } }
      }
    } catch {
      // Missing or corrupted cursor file starts fresh.
    }
    return { version: 1, cursors: {} }
  }

  private async writeState(harness: HarnessId, state: RealtimeCursorState): Promise<void> {
    await mkdir(this.realtimeCursorDir, { recursive: true, mode: 0o700 })
    const target = this.filePathFor(harness)
    const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, await this.storage.encode(state), { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
  }

  private pruneOldCursors(state: RealtimeCursorState): void {
    if (!Number.isFinite(this.maxCursorsPerHarness) || this.maxCursorsPerHarness <= 0) return
    const entries = Object.entries(state.cursors)
    if (entries.length <= this.maxCursorsPerHarness) return
    entries.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    state.cursors = Object.fromEntries(entries.slice(0, this.maxCursorsPerHarness))
  }
}

/**
 * Reads only newly appended complete JSONL lines from `[effectiveOffset .. stat.size]`
 * using low-level `fs.open` + `handle.stat()` + `handle.read()`.
 *
 * - Resets `effectiveOffset = 0` when `stat.size < cursor.byteOffset` (file truncated or replaced).
 * - Consumes strictly up to the last `\n` (`0x0a`) byte so a partially flushed trailing JSONL line
 *   is left unconsumed and will be read cleanly on the next pulse.
 */
export async function readIncrementalJsonlLines(
  filePath: string,
  cursor: RealtimeFileCursor | null
): Promise<IncrementalJsonlReadResult> {
  const previousOffset =
    cursor &&
    typeof cursor.byteOffset === 'number' &&
    Number.isFinite(cursor.byteOffset) &&
    cursor.byteOffset > 0
      ? Math.floor(cursor.byteOffset)
      : 0

  let handle
  try {
    handle = await open(filePath, 'r')
  } catch {
    return { lines: [], nextByteOffset: previousOffset }
  }

  try {
    const fileStat = await handle.stat()
    const effectiveOffset = fileStat.size < previousOffset ? 0 : previousOffset
    const remainingBytes = fileStat.size - effectiveOffset

    if (remainingBytes <= 0) {
      return { lines: [], nextByteOffset: effectiveOffset }
    }

    const buffer = Buffer.allocUnsafe(remainingBytes)
    let totalRead = 0
    while (totalRead < remainingBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        remainingBytes - totalRead,
        effectiveOffset + totalRead
      )
      if (bytesRead === 0) {
        break
      }
      totalRead += bytesRead
    }

    if (totalRead === 0) {
      return { lines: [], nextByteOffset: effectiveOffset }
    }

    const slice = buffer.subarray(0, totalRead)
    const lastNewlineIndex = slice.lastIndexOf(0x0a)
    if (lastNewlineIndex < 0) {
      // Only a partial trailing line without '\n' is present; leave offset untouched for next pulse.
      return { lines: [], nextByteOffset: effectiveOffset }
    }

    const consumedBytes = lastNewlineIndex + 1
    const text = slice.subarray(0, consumedBytes).toString('utf8')
    const lines = text
      .split('\n')
      .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
      .filter((line) => line.trim().length > 0)

    return {
      lines,
      nextByteOffset: effectiveOffset + consumedBytes,
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
