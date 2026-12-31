import type { TelemetryTurnRecord, TelemetryRequestRecord } from '@toktaken/shared'

/** Compute turn metrics from the requests actually belonging to this turn. */
export function aggregateTurn(
  metadata: Omit<
    TelemetryTurnRecord,
    'usage' | 'requestCount' | 'errorRequestCount' | 'costNanoUsd' | 'cacheSavingsNanoUsd'
  >,
  normalizedRequests: readonly TelemetryRequestRecord[]
): TelemetryTurnRecord {
  let turnInputTokens = 0
  let turnOutputTokens = 0
  let turnCacheReadTokens = 0
  let turnCacheWriteTokens = 0
  let turnReasoningTokens = 0
  let turnTotalTokens = 0
  let turnCostNanoUsd = 0
  let turnCacheSavingsNanoUsd = 0
  let errorRequestCount = 0
  const turnCacheWriteByTtl: Record<string, number> = {}

  for (const {
    status: requestStatus,
    usage: normalizedUsage,
    costNanoUsd,
    cacheSavingsNanoUsd,
  } of normalizedRequests) {
    if (requestStatus !== 'ok') {
      errorRequestCount += 1
    }

    turnInputTokens += normalizedUsage.inputTokens
    turnOutputTokens += normalizedUsage.outputTokens
    turnCacheReadTokens += normalizedUsage.cacheReadTokens
    turnCacheWriteTokens += normalizedUsage.cacheWriteTokens
    turnReasoningTokens += normalizedUsage.reasoningTokens
    turnTotalTokens += normalizedUsage.totalTokens
    turnCostNanoUsd = Math.min(Number.MAX_SAFE_INTEGER, turnCostNanoUsd + costNanoUsd)
    turnCacheSavingsNanoUsd = Math.min(
      Number.MAX_SAFE_INTEGER,
      turnCacheSavingsNanoUsd + cacheSavingsNanoUsd
    )

    for (const [ttlKey, tokens] of Object.entries(normalizedUsage.cacheWriteByTtl)) {
      turnCacheWriteByTtl[ttlKey] = (turnCacheWriteByTtl[ttlKey] ?? 0) + tokens
    }
  }
  return {
    ...metadata,
    requestCount: normalizedRequests.length,
    errorRequestCount,
    usage: {
      inputTokens: turnInputTokens,
      outputTokens: turnOutputTokens,
      cacheReadTokens: turnCacheReadTokens,
      cacheWriteTokens: turnCacheWriteTokens,
      cacheWriteByTtl: turnCacheWriteByTtl,
      reasoningTokens: turnReasoningTokens,
      totalTokens: turnTotalTokens,
    },
    costNanoUsd: turnCostNanoUsd,
    cacheSavingsNanoUsd: turnCacheSavingsNanoUsd,
  }
}
