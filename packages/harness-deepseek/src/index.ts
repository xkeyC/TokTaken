import { readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as zlib from 'node:zlib'
import {
  collectSessionBatches,
  orderedMap,
  sessionBatch,
  type HarnessAdapter,
  type HarnessSyncDeps,
  type HarnessSyncOptions,
} from '@toktaken/harness-core'
import { id, parseSession } from './session.js'

async function sessions(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries
      .filter((f) => f.isFile() && f.name === 'session.v4.jsonl.zstd')
      .map((f) => path.join(f.parentPath, f.name))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function createDeepSeekAdapter(options: { homeDir?: string } = {}): HarnessAdapter {
  const displayName = 'DeepSeek Harness'
  const root = path.join(
    process.env.DSH_HOME || path.join(options.homeDir ?? os.homedir(), '.dsh'),
    'sessions'
  )
  const description = 'Historical sync only. Run toktaken sync dsh.'
  const unsupported = async (): Promise<never> => {
    throw new Error(description)
  }
  return {
    id,
    aliases: ['dsh', 'deepseek'],
    displayName,
    description,
    supportedEvents: [],
    syncOnly: true,
    install: unsupported,
    uninstall: unsupported,
    handleHook: unsupported,
    async getStatus(opts) {
      const dataPath = opts?.dataDir ?? root
      return {
        harness: id,
        displayName,
        detected: (await sessions(dataPath)).length > 0,
        installed: false,
        dataPath,
        details: [description],
      }
    },
    collectTurns(opts, deps) {
      return collectSessionBatches(this.streamTurns!(opts, deps))
    },
    async *streamTurns(opts: HarnessSyncOptions, { cursorStore, logger }: HarnessSyncDeps) {
      if (typeof zlib.zstdDecompressSync !== 'function') {
        const skippedReason =
          'DeepSeek Harness requires Zstandard. Upgrade to Node.js 22.15+ or 24+.'
        logger.warn(skippedReason)
        yield { ...sessionBatch(undefined, [], [], 0), skippedReason }
        return
      }
      const files = await sessions(opts.dataDir ?? root)
      const seen = new Set<string>()
      const reads = orderedMap(files, opts.concurrency, async (file, index) => {
        const scan = await opts.scanState?.inspect(file)
        if (scan?.mode === 'skip') return undefined
        // Keep JSON parsing errors out of logs: they can contain transcript excerpts.
        const session = await parseSession(file, opts.sessionId).catch(() => {
          logger.warn('Skipped unreadable DSH session. Retry sync after writes finish.', {
            index,
          })
          return undefined
        })
        return session ? { session, scan } : undefined
      })
      let completed = 0
      let turnsFound = 0
      for await (const item of reads) {
        const result = sessionBatch(opts.since)
        // Session IDs live inside compressed headers. Copies can overlap.
        if (files.length > 1) result.sharedCursors = true
        if (item) {
          const { session, scan } = item
          const updates = result.partialCursorUpdates ?? result.cursorUpdates
          const { sessionId, parts } = session
          const cursor = opts.includeReported
            ? null
            : await (scan?.cursor(sessionId) ?? cursorStore.getSession(id, sessionId))
          let last = -1
          for (const { seq, turn } of parts) {
            if (seq <= (cursor?.lastStepIndex ?? -1) || seen.has(turn.turnId)) continue
            if (opts.since && Date.parse(turn.endedAt) < opts.since.getTime()) continue
            seen.add(turn.turnId)
            result.turns.push(turn)
            last = seq
          }
          if (last >= 0)
            updates.push({
              sessionId,
              lastStepIndex: last,
              updatedAt: new Date().toISOString(),
            })
          await scan?.stage(
            [
              {
                sessionId,
                cursor,
                update: last >= 0 ? updates.at(-1) : undefined,
              },
            ],
            session.pending
          )
        }
        turnsFound += result.turns.length
        opts.onProgress?.({ completed: ++completed, total: files.length, turnsFound })
        yield result
      }
    },
  }
}
