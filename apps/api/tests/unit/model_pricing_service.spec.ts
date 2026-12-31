import { test } from '@japa/runner'
import { NANO_USD_PER_USD, nanoUsdToUsd, type TelemetryBreakdownItem } from '@toktaken/shared'
import ModelPricingService from '#services/model_pricing_service'

function makeModelItem(
  key: string,
  overrides: Partial<TelemetryBreakdownItem> = {}
): TelemetryBreakdownItem {
  return {
    key,
    requestCount: 1,
    turnCount: 1,
    errorCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWriteByTtl: {},
    reasoningTokens: 0,
    totalTokens: 0,
    avgLatencyMs: null,
    avgTtftMs: null,
    ...overrides,
  }
}

test.group('ModelPricingService', () => {
  const service = new ModelPricingService()

  test('resolves known Claude, GPT, Gemini, DeepSeek rates with provider prefixes and falls back cleanly', ({
    assert,
  }) => {
    const opus46 = service.resolveRate('anthropic/claude-opus-4-6')
    assert.equal(opus46.input, 5)
    assert.equal(opus46.output, 25)
    assert.equal(opus46.cacheRead, 0.5)
    assert.equal(opus46.cacheWrite5m, 6.25)
    assert.equal(opus46.cacheWrite1h, 10)

    const sonnet = service.resolveRate('claude-sonnet-4-6-20260201')
    assert.equal(sonnet.input, 3)
    assert.equal(sonnet.output, 15)

    const codex = service.resolveRate('openai/gpt-5.2-codex')
    assert.equal(codex.input, 1.75)
    assert.equal(codex.output, 14)

    const gemini = service.resolveRate('gemini-4-neon')
    assert.equal(gemini.input, 1.25)
    assert.equal(gemini.output, 10)

    const fallback = service.resolveRate('custom-local-llm-70b')
    assert.equal(fallback.input, 2)
    assert.equal(fallback.output, 10)
  })

  test('computes USD cost and cache savings with TTL-tiered cache writes and zero double-counting of reasoning tokens', ({
    assert,
  }) => {
    // claude-sonnet-4-6: input=$3, output=$15, cacheRead=$0.30, write5m=$3.75, write1h=$6.00
    // input: 1M -> $3.00
    // output: 500k (includes 200k reasoning — NOT double-counted) -> $7.50
    // cacheRead: 2M -> $0.60 (savings vs $3.00 input = 2 * ($3.00 - $0.30) = $5.40)
    // cacheWrite: 1M total = 600k @ 300s ($2.25) + 400k @ 3600s ($2.40) = $4.65
    // total = 3.00 + 7.50 + 0.60 + 4.65 = $15.75
    const estimate = service.estimateBreakdownCost([
      makeModelItem('claude-sonnet-4-6', {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        reasoningTokens: 200_000,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 1_000_000,
        cacheWriteByTtl: { '300': 600_000, '3600': 400_000 },
      }),
    ])

    assert.equal(estimate.estimatedCostUsd, 15.75)
    assert.equal(estimate.cacheSavingsUsd, 5.4)
  })

  test('applies 5m write rate to untiered cache writes and returns zero for empty breakdown', ({
    assert,
  }) => {
    assert.deepEqual(service.estimateBreakdownCost([]), {
      estimatedCostUsd: 0,
      cacheSavingsUsd: 0,
    })

    // claude-opus-4-6: cacheWrite5m = $6.25/M, untiered 200k -> $1.25
    const estimate = service.estimateBreakdownCost([
      makeModelItem('claude-opus-4-6', {
        cacheWriteTokens: 200_000,
        cacheWriteByTtl: {},
      }),
    ])
    assert.equal(estimate.estimatedCostUsd, 1.25)
    assert.equal(estimate.cacheSavingsUsd, 0)
  })

  test('estimateUsageCost prices a single model usage record and estimateUsagesCost avoids rounding drift across many small rows', ({
    assert,
  }) => {
    // claude-sonnet-4-6: input=$3/M, output=$15/M, cacheRead=$0.30/M, write1h=$6/M
    const single = service.estimateUsageCost('claude-sonnet-4-6', {
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 50_000,
      cacheWriteByTtl: { '3600': 50_000 },
    })
    assert.equal(single.estimatedCostUsd, 0.93)
    assert.equal(single.cacheSavingsUsd, 0.27)

    // 10 tiny entries each costing $0.00004 (1000 input tokens on $0.04/M? Use gpt-5-nano: input=$0.05/M -> 800 tokens = $0.00004)
    // Individually each would round to $0.0000, so summing unrounded raw costs yields $0.0004 cleanly!
    const tinyEntries = Array.from({ length: 10 }, () => ({
      model: 'gpt-5-nano',
      usage: {
        inputTokens: 800,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    }))
    assert.equal(service.estimateUsageCost('gpt-5-nano', tinyEntries[0]!.usage).estimatedCostUsd, 0)
    assert.equal(service.estimateUsagesCost(tinyEntries).estimatedCostUsd, 0.0004)
  })

  test('estimateUsageCostNano computes exact integer nano-USD and nanoUsdToUsd converts cleanly without drift', ({
    assert,
  }) => {
    assert.equal(NANO_USD_PER_USD, 1_000_000_000)
    assert.equal(nanoUsdToUsd(0), 0)
    assert.equal(nanoUsdToUsd(-500), 0)
    assert.equal(nanoUsdToUsd(Number.NaN), 0)
    assert.equal(nanoUsdToUsd(Number.POSITIVE_INFINITY), 0)

    // claude-sonnet-4-6: input=$3/M, output=$15/M, cacheRead=$0.30/M, write5m=$3.75/M, write1h=$6/M
    const sonnetNano = service.estimateUsageCostNano('claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 1_000_000,
      cacheWriteByTtl: { '300': 600_000, '3600': 400_000 },
    })
    assert.equal(sonnetNano.costNanoUsd, 15_750_000_000)
    assert.equal(sonnetNano.cacheSavingsNanoUsd, 5_400_000_000)
    assert.equal(nanoUsdToUsd(sonnetNano.costNanoUsd), 15.75)
    assert.equal(nanoUsdToUsd(sonnetNano.cacheSavingsNanoUsd), 5.4)

    // gpt-5-nano: input=$0.05/M (50 nano-USD/token), cacheRead=$0.005/M (5 nano-USD/token, saving=45 nano-USD/token)
    // 1 single cacheRead token = 5 nano-USD (zero truncation to 0!)
    const singleTokenNano = service.estimateUsageCostNano('gpt-5-nano', {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
    })
    assert.equal(singleTokenNano.costNanoUsd, 5)
    assert.equal(singleTokenNano.cacheSavingsNanoUsd, 45)

    // 10 tiny requests of 800 input tokens on gpt-5-nano: 800 * 50 = 40_000 nano-USD each -> sum = 400_000 nano-USD -> $0.0004
    let summedNano = 0
    for (let i = 0; i < 10; i++) {
      const item = service.estimateUsageCostNano('gpt-5-nano', {
        inputTokens: 800,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })
      assert.equal(item.costNanoUsd, 40_000)
      summedNano += item.costNanoUsd
    }
    assert.equal(summedNano, 400_000)
    assert.equal(nanoUsdToUsd(summedNano), 0.0004)

    // deepseek-reasoner ($0.55 input, $0.14 cacheRead -> 410 nano-USD saving/token): verify zero IEEE-754 float drift
    const deepseekNano = service.estimateUsageCostNano('deepseek-reasoner', {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    })
    assert.equal(deepseekNano.costNanoUsd, 690_000_000)
    assert.equal(deepseekNano.cacheSavingsNanoUsd, 410_000_000)

    // Large token volumes compute via BigInt without precision drift and clamp cleanly to MAX_SAFE_INTEGER
    const hugeNano = service.estimateUsageCostNano('claude-opus-4', {
      inputTokens: 10_000_000_000,
      outputTokens: 10_000_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    // 10B * 15,000 + 10B * 75,000 = 900,000,000,000,000 (< MAX_SAFE_INTEGER, exact!)
    assert.equal(hugeNano.costNanoUsd, 900_000_000_000_000)
    assert.isTrue(Number.isSafeInteger(hugeNano.costNanoUsd))

    const clampedNano = service.estimateUsageCostNano('claude-opus-4', {
      inputTokens: 0,
      outputTokens: 500_000_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    assert.equal(clampedNano.costNanoUsd, Number.MAX_SAFE_INTEGER)
    assert.isTrue(Number.isSafeInteger(clampedNano.costNanoUsd))
  })
})
