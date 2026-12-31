import type {
  TelemetryBreakdownItem,
  TelemetryBreakdownQuery,
  TelemetryFilter,
  TelemetryTimeRange,
} from '@toktaken/shared'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

const GROUP_BATCH_SIZE = 1_000
const PAIR_BATCH_SIZE = 10_000

/** One group per scoped owner at most. Batches are disjoint even when some owners are idle. */
export async function readOwnerBreakdowns(
  store: TelemetryStoreContract,
  timeRange: TelemetryTimeRange,
  filters: TelemetryFilter
): Promise<TelemetryBreakdownItem[]> {
  const ids = [...new Set(filters.ownerUserIds ?? [])]
  const rows: TelemetryBreakdownItem[] = []
  for (let offset = 0; offset < ids.length; offset += GROUP_BATCH_SIZE) {
    const ownerUserIds = ids.slice(offset, offset + GROUP_BATCH_SIZE)
    const batch = await store.queryBreakdown({
      timeRange,
      dimension: 'ownerUserId',
      filters: { ...filters, ownerUserIds },
      limit: ownerUserIds.length,
    })
    rows.push(...batch)
  }
  return rows
}

type GroupQuery = Omit<TelemetryBreakdownQuery, 'limit' | 'keyPage'>

/** Page by immutable group keys. Token totals and their ordering may change during ingestion. */
async function* breakdownPages(store: TelemetryStoreContract, query: GroupQuery) {
  const limit = query.secondaryDimension ? PAIR_BATCH_SIZE : GROUP_BATCH_SIZE
  const keyPage: NonNullable<TelemetryBreakdownQuery['keyPage']> = {}
  while (true) {
    const page = await store.queryBreakdown({ ...query, limit, keyPage: { ...keyPage } })
    yield page
    if (page.length < limit) return
    const { key, secondaryKey } = page[page.length - 1]!
    if (keyPage.after?.key === key && keyPage.after.secondaryKey === secondaryKey) {
      throw new Error('Telemetry breakdown cursor did not advance')
    }
    keyPage.after = { key, secondaryKey }
  }
}

export async function readBreakdownGroups(store: TelemetryStoreContract, query: GroupQuery) {
  const rows: TelemetryBreakdownItem[] = []
  for await (const page of breakdownPages(store, query)) rows.push(...page)
  return rows
}

/** Retain only a bounded number of companions per group even when every pair ties. */
export async function readTopPairs(
  store: TelemetryStoreContract,
  query: GroupQuery & {
    secondaryDimension: NonNullable<GroupQuery['secondaryDimension']>
    topPairs: NonNullable<GroupQuery['topPairs']>
  }
) {
  const byPrimary = new Map<string, TelemetryBreakdownItem[]>()
  const bySecondary = new Map<string, TelemetryBreakdownItem[]>()
  const { perKey, perSecondaryKey } = query.topPairs

  function keep(
    index: Map<string, TelemetryBreakdownItem[]>,
    key: string,
    row: TelemetryBreakdownItem,
    limit: number,
    companion: 'key' | 'secondaryKey',
    lexical: boolean
  ) {
    const best = index.get(key) ?? []
    best.push(row)
    if (best.length > limit) {
      best.sort((a, b) => {
        const diff = b.totalTokens - a.totalTokens
        if (diff) return diff
        const left = a[companion]!.trim()
        const right = b[companion]!.trim()
        // The personal effort selector compares keys directly. Other peers use locale order.
        if (!lexical) return left.localeCompare(right)
        return left < right ? -1 : left > right ? 1 : 0
      })
      best.pop()
    }
    index.set(key, best)
  }

  for await (const page of breakdownPages(store, { ...query, includeTurnCount: false })) {
    for (const row of page) {
      if (!row.key || !row.secondaryKey || row.totalTokens <= 0) continue
      keep(
        byPrimary,
        row.key,
        row,
        perKey,
        'secondaryKey',
        query.secondaryDimension === 'reasoningEffort'
      )
      if (perSecondaryKey) {
        keep(
          bySecondary,
          row.secondaryKey,
          row,
          perSecondaryKey,
          'key',
          query.dimension === 'reasoningEffort'
        )
      }
    }
  }

  const leaders = new Set<TelemetryBreakdownItem>()
  for (const groups of [byPrimary, bySecondary]) {
    for (const rows of groups.values()) for (const row of rows) leaders.add(row)
  }
  return [...leaders]
}
