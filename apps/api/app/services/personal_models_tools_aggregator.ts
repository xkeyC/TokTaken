import type {
  PersonalHarnessEfficiencyItem,
  PersonalHarnessModelPoint,
  PersonalModelEfficiencyItem,
  PersonalModelsToolsPairShare,
  PersonalModelsToolsSummary,
  PersonalReasoningEffortItem,
  TelemetryBreakdownItem,
  TelemetrySummaryMetrics,
} from '@toktaken/shared'
import type ModelPricingService from '#services/model_pricing_service'
import type { ModelUsageEntry } from '#services/model_pricing_service'

export const MAX_PAIR_SHARES = 4
export const MAX_EFFORT_TOP_MODELS = 3

export interface BuildPersonalModelsToolsInput {
  summary: TelemetrySummaryMetrics
  modelBreakdowns: readonly TelemetryBreakdownItem[]
  harnessBreakdowns: readonly TelemetryBreakdownItem[]
  reasoningEffortBreakdowns: readonly TelemetryBreakdownItem[]
  harnessModelBreakdowns: readonly TelemetryBreakdownItem[]
  scatterPoints?: readonly TelemetryBreakdownItem[]
  effortModelBreakdowns: readonly TelemetryBreakdownItem[]
  harnessEffortBreakdowns: readonly TelemetryBreakdownItem[]
  modelPricingService: ModelPricingService
}

export interface BuildPersonalModelsToolsOutput {
  summary: PersonalModelsToolsSummary
  topModel: PersonalModelEfficiencyItem | null
  topHarness: PersonalHarnessEfficiencyItem | null
  models: PersonalModelEfficiencyItem[]
  harnesses: PersonalHarnessEfficiencyItem[]
  harnessModels: PersonalHarnessModelPoint[]
  reasoningEfforts: PersonalReasoningEffortItem[]
}

function clampedRate(numerator: number, denominator: number): number {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0 ||
    numerator <= 0
  ) {
    return 0
  }
  return Math.min(1, Math.max(0, numerator / denominator))
}

function normalizePairShares(
  entries: ReadonlyArray<{ key: string; label?: string; totalTokens: number }>,
  denominator: number,
  maxItems: number
): PersonalModelsToolsPairShare[] {
  const byKey = new Map<string, { label: string; totalTokens: number }>()
  for (const entry of entries) {
    if (!entry.key || entry.totalTokens <= 0) continue
    const existing = byKey.get(entry.key)
    if (existing) {
      existing.totalTokens += entry.totalTokens
    } else {
      byKey.set(entry.key, {
        label: entry.label?.trim() || entry.key,
        totalTokens: entry.totalTokens,
      })
    }
  }

  const sorted = Array.from(byKey.entries())
    .map(([key, value]) => ({ key, label: value.label, totalTokens: value.totalTokens }))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      return a.label.localeCompare(b.label)
    })

  const totalSum = sorted.reduce((acc, item) => acc + item.totalTokens, 0)
  const denom = Math.max(denominator, totalSum)

  return sorted.slice(0, maxItems).map((item) => ({
    key: item.key,
    label: item.label,
    totalTokens: item.totalTokens,
    share: clampedRate(item.totalTokens, denom),
  }))
}

function pickPrimaryKey(
  entries: ReadonlyArray<{ key: string; totalTokens: number }> | undefined
): string | null {
  if (!entries || entries.length === 0) return null
  const totals = new Map<string, number>()
  for (const entry of entries) {
    if (!entry.key || entry.totalTokens <= 0) continue
    totals.set(entry.key, (totals.get(entry.key) ?? 0) + entry.totalTokens)
  }
  let bestKey: string | null = null
  let bestTokens = -1
  for (const [key, tokens] of totals.entries()) {
    if (tokens > bestTokens || (tokens === bestTokens && bestKey !== null && key < bestKey)) {
      bestKey = key
      bestTokens = tokens
    }
  }
  return bestKey
}

function toUsageEntry(model: string, row: TelemetryBreakdownItem): ModelUsageEntry {
  return {
    model,
    usage: {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      cacheWriteByTtl: row.cacheWriteByTtl,
    },
  }
}

function splitOutputTokens(outputTokens: number, rawReasoningTokens: number) {
  const safeOutput = Math.max(0, outputTokens)
  const reasoningTokens = Math.min(safeOutput, Math.max(0, rawReasoningTokens))
  const normalOutputTokens = Math.max(0, safeOutput - reasoningTokens)
  return { outputTokens: safeOutput, reasoningTokens, normalOutputTokens }
}

/**
 * Pure, storage-agnostic aggregator for the Personal Models & Tools dashboard.
 * Computes model-attributed USD costs, cache savings, cache hit rates, reasoning shares,
 * and cross-dimension pairings (model <-> harness <-> reasoning effort).
 */
export function buildPersonalModelsToolsAnalytics(
  input: BuildPersonalModelsToolsInput
): BuildPersonalModelsToolsOutput {
  const {
    summary: rawSummary,
    modelBreakdowns,
    harnessBreakdowns,
    reasoningEffortBreakdowns,
    harnessModelBreakdowns,
    effortModelBreakdowns,
    harnessEffortBreakdowns,
    modelPricingService,
  } = input

  const hasMaterializedSummaryCost =
    typeof rawSummary.cacheSavingsUsd === 'number' ||
    rawSummary.totalCostUsd > 0 ||
    (modelBreakdowns.length > 0 &&
      modelBreakdowns.every((row) => typeof row.totalCostUsd === 'number'))

  const totalCostSummary = hasMaterializedSummaryCost
    ? {
        estimatedCostUsd: Math.max(0, rawSummary.totalCostUsd),
        cacheSavingsUsd: Math.max(0, rawSummary.cacheSavingsUsd ?? 0),
      }
    : modelPricingService.estimateBreakdownCost(modelBreakdowns)
  const totalTokensDenom = Math.max(
    rawSummary.totalTokens,
    modelBreakdowns.reduce((acc, row) => acc + Math.max(0, row.totalTokens), 0)
  )
  const totalCostDenom = totalCostSummary.estimatedCostUsd

  // Index (harness, model) pairs for both directions
  const harnessModelUsages = new Map<string, ModelUsageEntry[]>()
  const harnessTopModelsRaw = new Map<string, Array<{ key: string; totalTokens: number }>>()
  const modelHarnessesRaw = new Map<string, Array<{ key: string; totalTokens: number }>>()

  for (const pair of harnessModelBreakdowns) {
    const harnessKey = pair.key
    const modelKey = pair.secondaryKey ?? ''
    if (!harnessKey || !modelKey || pair.totalTokens <= 0) continue

    const usages = harnessModelUsages.get(harnessKey) ?? []
    usages.push(toUsageEntry(modelKey, pair))
    harnessModelUsages.set(harnessKey, usages)

    const hModels = harnessTopModelsRaw.get(harnessKey) ?? []
    hModels.push({ key: modelKey, totalTokens: pair.totalTokens })
    harnessTopModelsRaw.set(harnessKey, hModels)

    const mHarnesses = modelHarnessesRaw.get(modelKey) ?? []
    mHarnesses.push({ key: harnessKey, totalTokens: pair.totalTokens })
    modelHarnessesRaw.set(modelKey, mHarnesses)
  }

  // Index (reasoningEffort, model) pairs for both directions
  const effortModelUsages = new Map<string, ModelUsageEntry[]>()
  const effortTopModelsRaw = new Map<string, Array<{ key: string; totalTokens: number }>>()
  const modelEffortsRaw = new Map<string, Array<{ key: string; totalTokens: number }>>()

  for (const pair of effortModelBreakdowns) {
    const effortKey = pair.key
    const modelKey = pair.secondaryKey ?? ''
    if (!effortKey || !modelKey || pair.totalTokens <= 0) continue

    const usages = effortModelUsages.get(effortKey) ?? []
    usages.push(toUsageEntry(modelKey, pair))
    effortModelUsages.set(effortKey, usages)

    const eModels = effortTopModelsRaw.get(effortKey) ?? []
    eModels.push({ key: modelKey, totalTokens: pair.totalTokens })
    effortTopModelsRaw.set(effortKey, eModels)

    const mEfforts = modelEffortsRaw.get(modelKey) ?? []
    mEfforts.push({ key: effortKey, totalTokens: pair.totalTokens })
    modelEffortsRaw.set(modelKey, mEfforts)
  }

  // Index (harness, reasoningEffort) pairs for each harness's primary effort
  const harnessEffortsRaw = new Map<string, Array<{ key: string; totalTokens: number }>>()
  for (const pair of harnessEffortBreakdowns) {
    const harnessKey = pair.key
    const effortKey = pair.secondaryKey ?? ''
    if (!harnessKey || !effortKey || pair.totalTokens <= 0) continue
    const list = harnessEffortsRaw.get(harnessKey) ?? []
    list.push({ key: effortKey, totalTokens: pair.totalTokens })
    harnessEffortsRaw.set(harnessKey, list)
  }

  // 1. Models list
  const models: PersonalModelEfficiencyItem[] = modelBreakdowns
    .filter((row) => Boolean(row.key) && (row.totalTokens > 0 || row.requestCount > 0))
    .map((row) => {
      const cost =
        typeof row.totalCostUsd === 'number'
          ? {
              estimatedCostUsd: Math.max(0, row.totalCostUsd),
              cacheSavingsUsd: Math.max(0, row.cacheSavingsUsd ?? 0),
            }
          : modelPricingService.estimateUsageCost(row.key, {
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
              cacheReadTokens: row.cacheReadTokens,
              cacheWriteTokens: row.cacheWriteTokens,
              cacheWriteByTtl: row.cacheWriteByTtl,
            })
      const { outputTokens, reasoningTokens, normalOutputTokens } = splitOutputTokens(
        row.outputTokens,
        row.reasoningTokens
      )
      return {
        key: row.key,
        label: row.label?.trim() || row.key,
        totalTokens: row.totalTokens,
        outputTokens,
        inputTokens: row.inputTokens,
        normalOutputTokens,
        reasoningTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        tokenShare: clampedRate(row.totalTokens, totalTokensDenom),
        estimatedCostUsd: cost.estimatedCostUsd,
        costShare: clampedRate(cost.estimatedCostUsd, totalCostDenom),
        cacheSavingsUsd: cost.cacheSavingsUsd,
        cacheHitRate: clampedRate(row.cacheReadTokens, row.inputTokens + row.cacheReadTokens),
        reasoningShare: clampedRate(reasoningTokens, outputTokens),
        requestCount: row.requestCount,
        turnCount: row.turnCount,
        errorCount: row.errorCount,
        outputTokensPerSec: row.outputTokensPerSec ?? null,
        avgTurnDurationMs: row.avgTurnDurationMs ?? null,
        avgLatencyMs: row.avgLatencyMs ?? null,
        avgTtftMs: row.avgTtftMs ?? null,
        primaryReasoningEffort: pickPrimaryKey(modelEffortsRaw.get(row.key)),
        harnesses: normalizePairShares(
          modelHarnessesRaw.get(row.key) ?? [],
          row.totalTokens,
          MAX_PAIR_SHARES
        ),
      }
    })
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
      return a.label.localeCompare(b.label)
    })

  // 2. Harnesses list
  const harnesses: PersonalHarnessEfficiencyItem[] = harnessBreakdowns
    .filter((row) => Boolean(row.key) && (row.totalTokens > 0 || row.requestCount > 0))
    .map((row) => {
      const usages = harnessModelUsages.get(row.key) ?? []
      const cost =
        typeof row.totalCostUsd === 'number'
          ? {
              estimatedCostUsd: Math.max(0, row.totalCostUsd),
              cacheSavingsUsd: Math.max(0, row.cacheSavingsUsd ?? 0),
            }
          : usages.length > 0
            ? modelPricingService.estimateUsagesCost(usages)
            : { estimatedCostUsd: 0, cacheSavingsUsd: 0 }
      const { outputTokens, reasoningTokens, normalOutputTokens } = splitOutputTokens(
        row.outputTokens,
        row.reasoningTokens
      )
      return {
        key: row.key,
        label: row.label?.trim() || row.key,
        totalTokens: row.totalTokens,
        outputTokens,
        inputTokens: row.inputTokens,
        normalOutputTokens,
        reasoningTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        tokenShare: clampedRate(row.totalTokens, totalTokensDenom),
        estimatedCostUsd: cost.estimatedCostUsd,
        costShare: clampedRate(cost.estimatedCostUsd, totalCostDenom),
        cacheSavingsUsd: cost.cacheSavingsUsd,
        cacheHitRate: clampedRate(row.cacheReadTokens, row.inputTokens + row.cacheReadTokens),
        reasoningShare: clampedRate(reasoningTokens, outputTokens),
        requestCount: row.requestCount,
        turnCount: row.turnCount,
        errorCount: row.errorCount,
        outputTokensPerSec: row.outputTokensPerSec ?? null,
        avgTurnDurationMs: row.avgTurnDurationMs ?? null,
        avgLatencyMs: row.avgLatencyMs ?? null,
        avgTtftMs: row.avgTtftMs ?? null,
        topModels: normalizePairShares(
          harnessTopModelsRaw.get(row.key) ?? [],
          row.totalTokens,
          MAX_PAIR_SHARES
        ),
        primaryReasoningEffort: pickPrimaryKey(harnessEffortsRaw.get(row.key)),
      }
    })
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
      return a.label.localeCompare(b.label)
    })

  // 3. (Harness × Model) scatter points
  const harnessModels: PersonalHarnessModelPoint[] = (input.scatterPoints ?? harnessModelBreakdowns)
    .filter(
      (pair) =>
        Boolean(pair.key) &&
        Boolean(pair.secondaryKey) &&
        (pair.totalTokens > 0 || pair.requestCount > 0)
    )
    .map((pair) => {
      const harness = pair.key
      const model = pair.secondaryKey!
      const cost =
        typeof pair.totalCostUsd === 'number'
          ? {
              estimatedCostUsd: Math.max(0, pair.totalCostUsd),
              cacheSavingsUsd: Math.max(0, pair.cacheSavingsUsd ?? 0),
            }
          : modelPricingService.estimateUsageCost(model, {
              inputTokens: pair.inputTokens,
              outputTokens: pair.outputTokens,
              cacheReadTokens: pair.cacheReadTokens,
              cacheWriteTokens: pair.cacheWriteTokens,
              cacheWriteByTtl: pair.cacheWriteByTtl,
            })
      const { outputTokens, reasoningTokens, normalOutputTokens } = splitOutputTokens(
        pair.outputTokens,
        pair.reasoningTokens
      )
      return {
        key: `${harness}::${model}`,
        harness,
        model,
        totalTokens: pair.totalTokens,
        outputTokens,
        inputTokens: pair.inputTokens,
        normalOutputTokens,
        reasoningTokens,
        cacheReadTokens: pair.cacheReadTokens,
        cacheWriteTokens: pair.cacheWriteTokens,
        tokenShare: clampedRate(pair.totalTokens, totalTokensDenom),
        estimatedCostUsd: cost.estimatedCostUsd,
        costShare: clampedRate(cost.estimatedCostUsd, totalCostDenom),
        cacheSavingsUsd: cost.cacheSavingsUsd,
        cacheHitRate: clampedRate(pair.cacheReadTokens, pair.inputTokens + pair.cacheReadTokens),
        reasoningShare: clampedRate(reasoningTokens, outputTokens),
        requestCount: pair.requestCount,
        turnCount: pair.turnCount,
        errorCount: pair.errorCount,
        totalDurationMs: Math.max(0, pair.totalDurationMs ?? 0),
        outputTokensPerSec: pair.outputTokensPerSec ?? null,
        avgTurnDurationMs: pair.avgTurnDurationMs ?? null,
        avgLatencyMs: pair.avgLatencyMs ?? null,
        avgTtftMs: pair.avgTtftMs ?? null,
      }
    })
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
      return a.key.localeCompare(b.key)
    })

  // 4. Reasoning efforts list
  const reasoningEfforts: PersonalReasoningEffortItem[] = reasoningEffortBreakdowns
    .filter((row) => Boolean(row.key) && (row.totalTokens > 0 || row.requestCount > 0))
    .map((row) => {
      const usages = effortModelUsages.get(row.key) ?? []
      const cost =
        typeof row.totalCostUsd === 'number'
          ? {
              estimatedCostUsd: Math.max(0, row.totalCostUsd),
              cacheSavingsUsd: Math.max(0, row.cacheSavingsUsd ?? 0),
            }
          : usages.length > 0
            ? modelPricingService.estimateUsagesCost(usages)
            : { estimatedCostUsd: 0, cacheSavingsUsd: 0 }
      const { outputTokens, reasoningTokens } = splitOutputTokens(
        row.outputTokens,
        row.reasoningTokens
      )
      return {
        key: row.key,
        totalTokens: row.totalTokens,
        tokenShare: clampedRate(row.totalTokens, totalTokensDenom),
        outputTokens,
        reasoningTokens,
        reasoningShare: clampedRate(reasoningTokens, outputTokens),
        estimatedCostUsd: cost.estimatedCostUsd,
        costShare: clampedRate(cost.estimatedCostUsd, totalCostDenom),
        cacheHitRate: clampedRate(row.cacheReadTokens, row.inputTokens + row.cacheReadTokens),
        requestCount: row.requestCount,
        turnCount: row.turnCount,
        outputTokensPerSec: row.outputTokensPerSec ?? null,
        avgTurnDurationMs: row.avgTurnDurationMs ?? null,
        avgLatencyMs: row.avgLatencyMs ?? null,
        topModels: normalizePairShares(
          effortTopModelsRaw.get(row.key) ?? [],
          row.totalTokens,
          MAX_EFFORT_TOP_MODELS
        ),
      }
    })
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
      if (b.estimatedCostUsd !== a.estimatedCostUsd) return b.estimatedCostUsd - a.estimatedCostUsd
      return a.key.localeCompare(b.key)
    })

  const summarySplit = splitOutputTokens(rawSummary.outputTokens, rawSummary.reasoningTokens)
  const summary: PersonalModelsToolsSummary = {
    totalTokens: rawSummary.totalTokens,
    inputTokens: rawSummary.inputTokens,
    outputTokens: summarySplit.outputTokens,
    normalOutputTokens: summarySplit.normalOutputTokens,
    reasoningTokens: summarySplit.reasoningTokens,
    cacheReadTokens: rawSummary.cacheReadTokens,
    cacheWriteTokens: rawSummary.cacheWriteTokens,
    estimatedCostUsd: totalCostSummary.estimatedCostUsd,
    cacheSavingsUsd: totalCostSummary.cacheSavingsUsd,
    cacheHitRate: clampedRate(
      rawSummary.cacheReadTokens,
      rawSummary.inputTokens + rawSummary.cacheReadTokens
    ),
    reasoningShare: clampedRate(summarySplit.reasoningTokens, summarySplit.outputTokens),
    requestCount: rawSummary.requestCount,
    turnCount: rawSummary.turnCount,
    errorCount: rawSummary.errorCount,
    errorRate: clampedRate(rawSummary.errorCount, rawSummary.requestCount),
    outputTokensPerSec: rawSummary.outputTokensPerSec ?? null,
    avgTurnDurationMs: rawSummary.avgTurnDurationMs ?? null,
    avgLatencyMs: rawSummary.avgLatencyMs ?? null,
    avgTtftMs: rawSummary.avgTtftMs ?? null,
    activeModelCount: models.length,
    activeHarnessCount: harnesses.length,
    activeReasoningEffortCount: reasoningEfforts.length,
  }

  return {
    summary,
    topModel: models[0] ?? null,
    topHarness: harnesses[0] ?? null,
    models,
    harnesses,
    harnessModels,
    reasoningEfforts,
  }
}
