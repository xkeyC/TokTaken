import { test } from '@japa/runner'
import {
  buildRequestWhereClause,
  buildTurnWhereClause,
} from '#telemetry/drivers/postgres/postgres_query_builder'

test.group('PostgreSQL telemetry query builder owner filters', () => {
  test('keeps large owner filters as one typed array parameter for request and turn queries', ({
    assert,
  }) => {
    const ownerUserIds = Array.from({ length: 22_000 }, (_, index) => index + 1)
    const timeRange = {
      from: '2026-12-20T00:00:00.000Z',
      to: '2026-12-27T00:00:00.000Z',
    }

    const requestClause = buildRequestWhereClause(timeRange, { ownerUserIds })
    const turnClause = buildTurnWhereClause(timeRange, { ownerUserIds }, '"telemetry_requests"')

    assert.include(requestClause.sql, 'owner_user_id = ANY(?::integer[])')
    assert.include(turnClause.sql, 't.owner_user_id = ANY(?::integer[])')
    assert.lengthOf(requestClause.bindings, 3)
    assert.lengthOf(turnClause.bindings, 3)
    assert.strictEqual(requestClause.bindings[2], ownerUserIds)
    assert.strictEqual(turnClause.bindings[2], ownerUserIds)
  })

  test('preserves absent and empty owner filter semantics', ({ assert }) => {
    const timeRange = {
      from: '2026-12-20T00:00:00.000Z',
      to: '2026-12-27T00:00:00.000Z',
    }
    const absent = buildRequestWhereClause(timeRange)
    const empty = buildRequestWhereClause(timeRange, { ownerUserIds: [] })

    assert.notInclude(absent.sql, 'owner_user_id')
    assert.lengthOf(absent.bindings, 2)
    assert.include(empty.sql, '1 = 0')
    assert.lengthOf(empty.bindings, 2)
  })
})
