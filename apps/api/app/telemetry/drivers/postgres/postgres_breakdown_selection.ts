import type { TelemetryBreakdownQuery } from '@toktaken/shared'
import type { ParameterizedClause } from '#telemetry/drivers/postgres/postgres_query_builder'

/** Applied once to grouped totals, including after all raw/hour/day fragments are stitched. */
export function selectBreakdownGroups(
  groupedSql: string,
  query: TelemetryBreakdownQuery
): ParameterizedClause {
  const pair = Boolean(query.secondaryDimension)
  const limit = Math.max(1, Math.min(pair ? 10_000 : 1_000, query.limit ?? 12))
  const keys = pair ? 'dim_key, secondary_key' : 'dim_key'
  const bindings: ParameterizedClause['bindings'] = []
  const predicates: string[] = []
  let source = groupedSql

  if (query.topPairs) {
    if (!pair) throw new Error('topPairs requires a secondary dimension')
    // Keep ties so that the service can apply its existing locale-aware tie breakers.
    const ranks = ['RANK() OVER (PARTITION BY dim_key ORDER BY total_tokens DESC) AS primary_rank']
    const conditions = ['primary_rank <= ?']
    bindings.push(query.topPairs.perKey)
    if (query.topPairs.perSecondaryKey) {
      ranks.push(
        'RANK() OVER (PARTITION BY secondary_key ORDER BY total_tokens DESC) AS secondary_rank'
      )
      conditions.push('secondary_rank <= ?')
      bindings.push(query.topPairs.perSecondaryKey)
    }
    source = `SELECT grouped.*, ${ranks.join(', ')}
      FROM (${groupedSql}) grouped
      WHERE total_tokens > 0 AND BTRIM(dim_key) <> '' AND BTRIM(secondary_key) <> ''`
    predicates.push(`(${conditions.join(' OR ')})`)
  }

  const after = query.keyPage?.after
  if (after) {
    if (pair && after.secondaryKey === undefined) throw new Error('Incomplete breakdown cursor')
    predicates.push(pair ? '(dim_key, secondary_key) > (?, ?)' : 'dim_key > ?')
    bindings.push(after.key)
    if (pair) bindings.push(after.secondaryKey!)
  }

  const where = predicates.length ? `WHERE ${predicates.join(' AND ')}` : ''
  const order = query.keyPage ? keys : `total_tokens DESC, ${keys}`
  return {
    sql: `SELECT * FROM (${source}) candidates ${where} ORDER BY ${order} LIMIT ?`,
    bindings: [...bindings, limit],
  }
}

export const ACTIVE_OWNER_COUNT_SQL =
  ', COUNT(DISTINCT owner_user_id) FILTER (WHERE total_tokens > 0) AS active_owner_count'
