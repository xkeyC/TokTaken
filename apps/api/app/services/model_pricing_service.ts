import { inject } from '@adonisjs/core'
import { NANO_USD_PER_USD, type TelemetryBreakdownItem } from '@toktaken/shared'

export interface ModelPriceRates {
  /** USD per 1M uncached input tokens */
  input: number
  /** USD per 1M output tokens (includes reasoning tokens) */
  output: number
  /** USD per 1M cache read tokens */
  cacheRead: number
  /** USD per 1M short-TTL (5m / default) cache write tokens */
  cacheWrite5m: number
  /** USD per 1M extended-TTL (1h+) cache write tokens */
  cacheWrite1h: number
}

export interface ModelCostEstimate {
  estimatedCostUsd: number
  cacheSavingsUsd: number
}

export interface ModelNanoCostEstimate {
  costNanoUsd: number
  cacheSavingsNanoUsd: number
}

export interface ModelUsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteByTtl?: Record<string, number>
}

export interface ModelUsageEntry {
  model: string
  usage: ModelUsageTokens
}

interface ModelPricingRule {
  prefix: string
  rates: ModelPriceRates
}

const TOKENS_PER_MILLION = 1_000_000
const NANO_USD_PER_MILLION_RATE = NANO_USD_PER_USD / TOKENS_PER_MILLION
const LONG_TTL_THRESHOLD_SECONDS = 3600

/**
 * Ordered public API list prices (USD per 1M tokens).
 * More specific prefixes MUST appear before broader family prefixes.
 */
const MODEL_PRICING_RULES: readonly ModelPricingRule[] = [
  // Anthropic Claude
  {
    prefix: 'claude-opus-4-6',
    rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  },
  {
    prefix: 'claude-opus-4-5',
    rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  },
  {
    prefix: 'claude-opus-4',
    rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30 },
  },
  {
    prefix: 'claude-3-opus',
    rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30 },
  },
  {
    prefix: 'claude-sonnet-4',
    rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  },
  {
    prefix: 'claude-3-7-sonnet',
    rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  },
  {
    prefix: 'claude-3-5-sonnet',
    rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 },
  },
  {
    prefix: 'claude-haiku-4',
    rates: { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
  },
  {
    prefix: 'claude-3-5-haiku',
    rates: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite5m: 1, cacheWrite1h: 1.6 },
  },
  {
    prefix: 'claude-3-haiku',
    rates: { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite5m: 0.3, cacheWrite1h: 0.5 },
  },

  // OpenAI GPT & o-series
  {
    prefix: 'gpt-5.2',
    rates: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite5m: 1.75, cacheWrite1h: 1.75 },
  },
  {
    prefix: 'gpt-5-mini',
    rates: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite5m: 0.25, cacheWrite1h: 0.25 },
  },
  {
    prefix: 'gpt-5-nano',
    rates: { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite5m: 0.05, cacheWrite1h: 0.05 },
  },
  {
    prefix: 'gpt-5',
    rates: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite5m: 1.25, cacheWrite1h: 1.25 },
  },
  {
    prefix: 'gpt-4.1-mini',
    rates: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite5m: 0.4, cacheWrite1h: 0.4 },
  },
  {
    prefix: 'gpt-4.1-nano',
    rates: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite5m: 0.1, cacheWrite1h: 0.1 },
  },
  {
    prefix: 'gpt-4.1',
    rates: { input: 2, output: 8, cacheRead: 0.5, cacheWrite5m: 2, cacheWrite1h: 2 },
  },
  {
    prefix: 'gpt-4o-mini',
    rates: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite5m: 0.15, cacheWrite1h: 0.15 },
  },
  {
    prefix: 'gpt-4o',
    rates: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite5m: 2.5, cacheWrite1h: 2.5 },
  },
  {
    prefix: 'o4-mini',
    rates: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite5m: 1.1, cacheWrite1h: 1.1 },
  },
  {
    prefix: 'o3-mini',
    rates: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite5m: 1.1, cacheWrite1h: 1.1 },
  },
  {
    prefix: 'o3',
    rates: { input: 2, output: 8, cacheRead: 0.5, cacheWrite5m: 2, cacheWrite1h: 2 },
  },

  // Google Gemini
  {
    prefix: 'gemini-4-neon',
    rates: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite5m: 1.25, cacheWrite1h: 1.25 },
  },
  {
    prefix: 'gemini-4-carbon',
    rates: { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite5m: 0.3, cacheWrite1h: 0.3 },
  },
  {
    prefix: 'gemini-2.5-pro',
    rates: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite5m: 1.25, cacheWrite1h: 1.25 },
  },
  {
    prefix: 'gemini-2.5-flash',
    rates: { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite5m: 0.3, cacheWrite1h: 0.3 },
  },
  {
    prefix: 'gemini-3-pro',
    rates: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite5m: 1.25, cacheWrite1h: 1.25 },
  },
  {
    prefix: 'gemini-3-flash',
    rates: { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite5m: 0.3, cacheWrite1h: 0.3 },
  },

  // DeepSeek
  {
    prefix: 'deepseek-reasoner',
    rates: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite5m: 0.55, cacheWrite1h: 0.55 },
  },
  {
    prefix: 'deepseek-r1',
    rates: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite5m: 0.55, cacheWrite1h: 0.55 },
  },
  {
    prefix: 'deepseek-chat',
    rates: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite5m: 0.27, cacheWrite1h: 0.27 },
  },
  {
    prefix: 'deepseek-v3',
    rates: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite5m: 0.27, cacheWrite1h: 0.27 },
  },
]

const FALLBACK_RATES: ModelPriceRates = {
  input: 2,
  output: 10,
  cacheRead: 0.2,
  cacheWrite5m: 2.5,
  cacheWrite1h: 4,
}

/**
 * Storage-agnostic USD cost estimator using public per-model list prices.
 * Designed so a future control-plane pricing table can replace or override
 * `resolveRate` without touching telemetry drivers or HTTP endpoints.
 */
@inject()
export default class ModelPricingService {
  resolveRate(model: string): ModelPriceRates {
    const normalized = normalizeModelName(model)
    if (!normalized) {
      return FALLBACK_RATES
    }

    for (const rule of MODEL_PRICING_RULES) {
      if (normalized === rule.prefix || normalized.startsWith(rule.prefix)) {
        return rule.rates
      }
    }

    return FALLBACK_RATES
  }

  estimateUsageCost(model: string, usage: ModelUsageTokens): ModelCostEstimate {
    const raw = this.computeRawUsageCost(model, usage)
    return {
      estimatedCostUsd: roundUsd(raw.estimatedCostUsd),
      cacheSavingsUsd: roundUsd(raw.cacheSavingsUsd),
    }
  }

  estimateUsageCostNano(model: string, usage: ModelUsageTokens): ModelNanoCostEstimate {
    const rate = this.resolveRate(model)
    const { inputTokens, outputTokens, cacheReadTokens, shortWriteTokens, longWriteTokens } =
      partitionUsageTokens(usage)

    const inputMicroNano = toScaledNanoRate(rate.input)
    const outputMicroNano = toScaledNanoRate(rate.output)
    const cacheReadMicroNano = toScaledNanoRate(rate.cacheRead)
    const write5mMicroNano = toScaledNanoRate(rate.cacheWrite5m)
    const write1hMicroNano = toScaledNanoRate(rate.cacheWrite1h)

    const rawScaledCost =
      toNonNegativeBigInt(inputTokens) * inputMicroNano +
      toNonNegativeBigInt(outputTokens) * outputMicroNano +
      toNonNegativeBigInt(cacheReadTokens) * cacheReadMicroNano +
      toNonNegativeBigInt(shortWriteTokens) * write5mMicroNano +
      toNonNegativeBigInt(longWriteTokens) * write1hMicroNano

    const unitCacheSavingMicroNano =
      inputMicroNano > cacheReadMicroNano ? inputMicroNano - cacheReadMicroNano : 0n
    const rawScaledSavings = toNonNegativeBigInt(cacheReadTokens) * unitCacheSavingMicroNano

    return {
      costNanoUsd: scaledNanoToSafeNumber(rawScaledCost),
      cacheSavingsNanoUsd: scaledNanoToSafeNumber(rawScaledSavings),
    }
  }

  estimateUsagesCost(entries: readonly ModelUsageEntry[]): ModelCostEstimate {
    let totalCost = 0
    let totalSavings = 0

    for (const entry of entries) {
      const raw = this.computeRawUsageCost(entry.model, entry.usage)
      totalCost += raw.estimatedCostUsd
      totalSavings += raw.cacheSavingsUsd
    }

    return {
      estimatedCostUsd: roundUsd(totalCost),
      cacheSavingsUsd: roundUsd(totalSavings),
    }
  }

  estimateBreakdownCost(models: readonly TelemetryBreakdownItem[]): ModelCostEstimate {
    return this.estimateUsagesCost(
      models.map((item) => ({
        model: item.key,
        usage: {
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          cacheReadTokens: item.cacheReadTokens,
          cacheWriteTokens: item.cacheWriteTokens,
          cacheWriteByTtl: item.cacheWriteByTtl,
        },
      }))
    )
  }

  private computeRawUsageCost(model: string, usage: ModelUsageTokens): ModelCostEstimate {
    const rate = this.resolveRate(model)
    const { inputTokens, outputTokens, cacheReadTokens, shortWriteTokens, longWriteTokens } =
      partitionUsageTokens(usage)

    const estimatedCostUsd =
      (inputTokens * rate.input +
        outputTokens * rate.output +
        cacheReadTokens * rate.cacheRead +
        shortWriteTokens * rate.cacheWrite5m +
        longWriteTokens * rate.cacheWrite1h) /
      TOKENS_PER_MILLION

    const unitCacheSaving = Math.max(0, rate.input - rate.cacheRead)
    const cacheSavingsUsd = (cacheReadTokens * unitCacheSaving) / TOKENS_PER_MILLION

    return { estimatedCostUsd, cacheSavingsUsd }
  }
}

interface PartitionedUsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  shortWriteTokens: number
  longWriteTokens: number
}

function partitionUsageTokens(usage: ModelUsageTokens): PartitionedUsageTokens {
  const inputTokens = Math.max(0, usage.inputTokens)
  const outputTokens = Math.max(0, usage.outputTokens)
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens)
  const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens)

  let shortWriteTokens = 0
  let longWriteTokens = 0

  if (usage.cacheWriteByTtl) {
    for (const [ttlKey, rawTokens] of Object.entries(usage.cacheWriteByTtl)) {
      const tokens = Math.max(0, rawTokens)
      if (tokens <= 0) {
        continue
      }
      const ttlSeconds = Number(ttlKey)
      if (Number.isFinite(ttlSeconds) && ttlSeconds >= LONG_TTL_THRESHOLD_SECONDS) {
        longWriteTokens += tokens
      } else {
        shortWriteTokens += tokens
      }
    }
  }

  const untieredWriteTokens = Math.max(0, cacheWriteTokens - shortWriteTokens - longWriteTokens)
  shortWriteTokens += untieredWriteTokens

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    shortWriteTokens,
    longWriteTokens,
  }
}

const MAX_SAFE_NANO_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const NANO_RATE_SCALE = BigInt(TOKENS_PER_MILLION / NANO_USD_PER_MILLION_RATE)
const NANO_RATE_HALF_SCALE = NANO_RATE_SCALE / 2n

function toScaledNanoRate(usdPerMillion: number): bigint {
  if (!Number.isFinite(usdPerMillion) || usdPerMillion <= 0) {
    return 0n
  }
  return BigInt(Math.round(usdPerMillion * TOKENS_PER_MILLION))
}

function toNonNegativeBigInt(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) {
    return 0n
  }
  return BigInt(Math.trunc(value))
}

function scaledNanoToSafeNumber(scaled: bigint): number {
  if (scaled <= 0n) {
    return 0
  }
  const rounded = (scaled + NANO_RATE_HALF_SCALE) / NANO_RATE_SCALE
  return rounded >= MAX_SAFE_NANO_BIGINT ? Number.MAX_SAFE_INTEGER : Number(rounded)
}

function normalizeModelName(rawModel: string): string {
  const trimmed = rawModel.trim().toLowerCase()
  if (!trimmed) {
    return ''
  }
  const slashIndex = trimmed.lastIndexOf('/')
  const stripped = slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed
  return stripped.replace(/_/g, '-')
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.round(value * 10_000) / 10_000
}
