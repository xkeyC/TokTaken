import type { HarnessSessionBatch, HarnessSyncOutput, SessionCursor } from './types.js'

export const DEFAULT_SCAN_CONCURRENCY = 4

/**
 * Ordered, pull-driven prefetch. A slow consumer holds at most one window of
 * file results. Observe failures immediately, including on early iterator return.
 */
export async function* orderedMap<T, R>(
  inputs: readonly T[],
  concurrency: number | undefined,
  read: (input: T, index: number) => Promise<R>
): AsyncGenerator<R> {
  const width = Number.isFinite(concurrency)
    ? Math.max(1, Math.min(16, Math.floor(concurrency!)))
    : DEFAULT_SCAN_CONCURRENCY
  const start = (index: number) =>
    Promise.resolve()
      .then(() => read(inputs[index]!, index))
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )
  const queue: ReturnType<typeof start>[] = []
  let next = 0
  try {
    while (next < inputs.length || queue.length) {
      while (queue.length < width && next < inputs.length) queue.push(start(next++))
      const result = await queue.shift()!
      if ('error' in result) throw result.error
      yield result.value
    }
  } finally {
    await Promise.all(queue)
  }
}

export function sessionBatch(
  since: Date | undefined,
  turns: HarnessSyncOutput['turns'] = [],
  updates: SessionCursor[] = [],
  scannedSessions = 1
): HarnessSessionBatch {
  return {
    turns,
    scannedSessions,
    ...(since ? { cursorUpdates: [], partialCursorUpdates: updates } : { cursorUpdates: updates }),
  }
}

/** Compatibility for callers that explicitly need the complete historical result. */
export async function collectSessionBatches(
  source: AsyncIterable<HarnessSessionBatch>
): Promise<HarnessSyncOutput> {
  const result = sessionBatch(undefined, [], [], 0)
  for await (const batch of source) {
    if (batch.skippedReason) result.skippedReason = batch.skippedReason
    result.scannedSessions += batch.scannedSessions
    for (const turn of batch.turns) result.turns.push(turn)
    for (const cursor of batch.cursorUpdates) result.cursorUpdates.push(cursor)
    if (batch.partialCursorUpdates) {
      result.partialCursorUpdates ??= []
      for (const cursor of batch.partialCursorUpdates) result.partialCursorUpdates.push(cursor)
    }
  }
  return result
}
