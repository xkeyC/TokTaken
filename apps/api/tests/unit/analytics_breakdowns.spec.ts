import type ProjectService from '#services/project_service'
import { test } from '@japa/runner'
import type { TelemetryBreakdownItem, TelemetryBreakdownQuery } from '@toktaken/shared'
import type DeviceRepository from '#repositories/device_repository'
import type OrganizationRepository from '#repositories/organization_repository'
import type UserRepository from '#repositories/user_repository'
import ModelPricingService from '#services/model_pricing_service'
import OrganizationLeaderboardService from '#services/organization_leaderboard_service'
import PublicLeaderboardService from '#services/public_leaderboard_service'
import PublicProfileIdCodec from '#services/public_profile_id_codec'
import TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import type { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import type { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'

function cohort(size: number) {
  const members = Array.from({ length: size }, (_, i) => ({
    userId: i + 1,
    displayName: `Member ${i + 1}`,
    role: 'member',
    avatarUrl: null,
    initials: 'M',
  }))
  const organizations = {
    getListItemForUser: async () => ({ id: 1, memberCount: size }),
    listMembers: async () => members,
  } as unknown as OrganizationRepository
  const users = {
    listPublicProfiles: async () => members.map((member) => ({ ...member, id: member.userId })),
  } as unknown as UserRepository
  const calls: TelemetryBreakdownQuery[] = []
  const rows: TelemetryBreakdownItem[] = members.map(({ userId }) => ({
    key: String(userId),
    totalTokens: 100_000,
    turnCount: 1,
    inputTokens: 100_000,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWriteByTtl: {},
    totalCostUsd: 1,
    requestCount: 1,
    errorCount: 0,
    avgLatencyMs: null,
    avgTtftMs: null,
    ...(userId === size
      ? {
          totalTokens: 60_000,
          inputTokens: 1_000,
          cacheReadTokens: 49_000,
          outputTokens: 10_000,
          reasoningTokens: 8_000,
          totalCostUsd: 2,
          turnCount: 10,
          requestCount: 12,
        }
      : {}),
  }))

  const store = {
    async queryBreakdown(query: TelemetryBreakdownQuery) {
      calls.push(query)
      const ids = new Set(query.filters?.ownerUserIds)
      const key = (dimension: string, id: string) =>
        dimension === 'ownerUserId' ? id : `${dimension}-${id.padStart(4, '0')}`
      const groups = rows
        .filter((row) => ids.has(Number(row.key)))
        .map((row) => ({
          ...row,
          key: key(query.dimension, row.key),
          secondaryKey: query.secondaryDimension && key(query.secondaryDimension, row.key),
          activeOwnerCount: query.includeActiveOwnerCount ? 1 : undefined,
        }))
      const after = query.keyPage?.after?.key
      const ordered = query.keyPage
        ? groups
            .filter((row) => !after || row.key > after)
            .sort((a, b) => a.key.localeCompare(b.key))
        : groups.sort((a, b) => b.totalTokens - a.totalTokens)
      return ordered.slice(
        0,
        Math.min(query.limit ?? 12, query.secondaryDimension ? 10_000 : 1_000)
      )
    },
    async querySummary() {
      return { activeUserCount: size, totalTokens: (size - 1) * 100_000 + 60_000 }
    },
    async queryTimeSeries() {
      return []
    },
    async queryFilterValues() {
      return { models: [], harnesses: [], reasoningEfforts: [], requestTypes: [] }
    },
  } as unknown as TelemetryStoreContract
  const pricing = new ModelPricingService()
  return {
    calls,
    analytics: new TelemetryAnalyticsService(
      store,
      {} as DeviceRepository,
      organizations,
      pricing,
      {} as RealtimeTelemetryStoreContract,
      {} as ProjectService
    ),
    organization: new OrganizationLeaderboardService(organizations, store, pricing),
    leaderboard: new PublicLeaderboardService(
      users,
      store,
      new PublicProfileIdCodec('synthetic-cohort')
    ),
  }
}

test.group('Complete analytics groups', () => {
  test('counts 101 active members and keeps dashboard filters on every owner batch', async ({
    assert,
  }) => {
    for (const size of [101, 2_001]) {
      const { analytics, calls } = cohort(size)
      const result = await analytics.getOrganizationDashboard(size, 1, {
        harness: 'cli',
        model: 'm',
      })
      assert.equal(result.summary.activeMemberCount, size)
      assert.equal(result.members.at(-1)?.totalTokens, 60_000)
      assert.equal(result.members.at(-1)?.turnCount, 10)
      assert.equal(
        result.members.reduce((sum, m) => sum + m.totalTokens, 0),
        result.summary.totalTokens
      )
      const owners = calls.filter((q) => q.dimension === 'ownerUserId')
      assert.lengthOf(owners, Math.ceil(size / 1_000))
      for (const q of owners) {
        assert.deepEqual(q.filters?.harnesses, ['cli'])
        assert.deepEqual(q.filters?.models, ['m'])
      }
      assert.notProperty(result, 'devices')
    }
  })

  test('ranks the viewer beyond the first thousand by tokens and cost, including client-sortable lists', async ({
    assert,
  }) => {
    const { analytics } = cohort(1_001)
    const overview = await analytics.getOrganizationOverview(1_001, 1)
    assert.deepEqual(overview.viewerRanking.byTokens, {
      rank: 1_001,
      activeMemberCount: 1_001,
      value: 60_000,
    })
    assert.deepEqual(overview.viewerRanking.byCost, { rank: 1, activeMemberCount: 1_001, value: 2 })
    const rankings = await analytics.getOrganizationRankings(1_001, 1)
    for (const list of [rankings.members!, rankings.models, rankings.harnesses]) {
      assert.lengthOf(list, 1_001)
      assert.equal(list.at(-1)?.estimatedCostUsd, 2)
    }
    assert.notProperty(rankings, 'devices')
  })

  test('finds the 1001st token user on every alternative board and keeps full totals and shares', async ({
    assert,
  }) => {
    const { organization, leaderboard, calls } = cohort(1_001)
    const total = 100_060_000
    for (const sortBy of ['tokens', 'turns', 'reasoningTokens', 'cacheHitRate', 'cost'] as const) {
      const params = { sortBy, limit: 1 }
      const org = await organization.getLeaderboard(1_001, 1, params)
      assert.lengthOf(org.members, 1)
      assert.equal(org.summary.activeMemberCount, 1_001)
      assert.equal(org.summary.totalTokens, total)
      assert.equal(org.summary.turnCount, 1_010)
      assert.equal(org.summary.requestCount, 1_012)
      assert.equal(org.summary.reasoningTokens, 8_000)
      assert.equal(org.summary.estimatedCostUsd, 1_002)
      assert.equal(org.summary.avgCacheHitRate, 49_000 / 100_050_000)
      assert.equal(org.viewerEntry?.rank, sortBy === 'tokens' ? 1_001 : 1)
      assert.equal(org.viewerEntry?.topModel, 'model-1001')
      assert.equal(org.viewerEntry?.tokenShare, 60_000 / total)
      assert.equal(org.viewerEntry?.costShare, 2 / 1_002)
      if (sortBy !== 'tokens') {
        assert.equal(org.members[0]?.userId, 1_001)
        assert.equal(org.modelRankings[0]?.topCompanion, 'harness-1001')
        assert.equal(org.harnessRankings[0]?.topCompanion, 'model-1001')
        assert.equal(org.modelRankings[0]?.costShare, 2 / 1_002)
      }
      if (sortBy === 'cost') continue
      const pub = await leaderboard.getLeaderboard({ sortBy, limit: 1 })
      assert.lengthOf(pub.entries, 1)
      assert.equal(pub.summary.activeDeveloperCount, 1_001)
      assert.equal(pub.summary.totalTokens, total)
      assert.equal(pub.summary.turnCount, 1_010)
      assert.equal(pub.summary.requestCount, 1_012)
      assert.equal(pub.summary.avgCacheHitRate, org.summary.avgCacheHitRate)
      assert.notProperty(pub.entries[0]!, 'userId')
      assert.notProperty(pub.summary, 'estimatedCostUsd')
      if (sortBy !== 'tokens') {
        assert.equal(pub.entries[0]?.displayName, 'Member 1001')
        assert.equal(pub.entries[0]?.topHarness, 'harness-1001')
        assert.equal(pub.modelRankings[0]?.key, 'model-1001')
        assert.equal(pub.harnessRankings[0]?.key, 'harness-1001')
        assert.equal(pub.modelRankings[0]?.tokenShare, 60_000 / total)
      }
    }
    assert.isAtMost(calls.length, 9 * 9)
    assert.isTrue(calls.every((q) => Boolean(q.filters?.ownerUserIds?.length)))
  })
})
