import { wire } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type {
  OrganizationAnalyticsDashboardResponse,
  OrganizationLeaderboardResponse,
  OrganizationOverviewDashboardResponse,
  TelemetryTurnIngestRecord,
} from '@toktaken/shared'
import telemetryConfig from '#config/telemetry'
import Organization from '#models/organization'
import User from '#models/user'
import type OrganizationRepository from '#repositories/organization_repository'
import type UserRepository from '#repositories/user_repository'
import ModelPricingService from '#services/model_pricing_service'
import OrganizationLeaderboardService from '#services/organization_leaderboard_service'
import PublicLeaderboardService from '#services/public_leaderboard_service'
import PublicProfileIdCodec from '#services/public_profile_id_codec'
import TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import TelemetryIngestService from '#services/telemetry_ingest_service'
import PostgresTelemetryStore from '#telemetry/drivers/postgres/postgres_telemetry_store'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

test.group('PostgreSQL complete analytics breakdowns', (group) => {
  const raw = new PostgresTelemetryStore({
    ...telemetryConfig.drivers.postgres,
    enableRollupReads: false,
  })
  const rollup = new PostgresTelemetryStore({
    ...telemetryConfig.drivers.postgres,
    enableRollupReads: true,
  })
  let ingest: TelemetryIngestService
  const ids: number[] = []
  const devices: string[] = []
  const now = Date.now()
  const day = 86_400_000
  const history = new Date(now - 3 * day).toISOString()
  const recent = new Date(now - 60_000).toISOString()
  let sequence = 0

  group.setup(async () => {
    ingest = await app.container.make(TelemetryIngestService)
    const users = await db
      .table('users')
      .multiInsert(
        Array.from({ length: 1_001 }, (_, i) => ({
          display_name: `Breakdown ${i}`,
          created_at: new Date(),
        }))
      )
      .returning('id')
    for (const user of users) {
      ids.push(user.id)
      devices.push(randomUUID())
    }
  })
  group.each.teardown(() => cleanupTelemetryForTest({ userIds: ids, deviceIds: devices }))
  group.teardown(async () => {
    await db.from('users').whereIn('id', ids).delete()
  })

  function record(
    index: number,
    model: string,
    harness: string,
    inputTokens: number,
    reasoningTokens = 0,
    endedAt = history,
    reasoningEffort = 'high'
  ): TelemetryTurnIngestRecord {
    return ingest.buildTurnIngestRecord(
      {
        identityVersion: 2,
        turnId: wire(String(++sequence)),
        sessionId: wire('synthetic'),
        harness,
        endedAt,
        durationMs: 500,
        requests: [
          {
            requestId: wire('req' + sequence),
            model,
            type: 'main',
            durationMs: 400,
            reasoningEffort,
            usage: { inputTokens, outputTokens: reasoningTokens, reasoningTokens },
          },
        ],
      },
      {
        ownerUserId: ids[index]!,
        deviceId: devices[index]!,
        organizationId: null,
        scopeType: 'personal',
        scopeId: String(ids[index]),
        name: 'test',
        kind: 'mac',
      },
      recent
    )
  }

  // Resolve exactly these opt-in profiles and members, irrespective of other test fixtures.
  async function boards(store: PostgresTelemetryStore, sortBy: 'tokens' | 'reasoningTokens') {
    const profiles = ids.slice(0, 50).map((id) => ({
      id,
      userId: id,
      displayName: String(id),
      role: 'member',
      initials: 'T',
      avatarUrl: null,
    }))
    const orgs = {
      getListItemForUser: async () => ({ id: 1, memberCount: profiles.length }),
      listMembers: async () => profiles,
    } as unknown as OrganizationRepository
    const users = { listPublicProfiles: async () => profiles } as unknown as UserRepository
    const publicService = new PublicLeaderboardService(
      users,
      store,
      new PublicProfileIdCodec('test')
    )
    const orgService = new OrganizationLeaderboardService(orgs, store, new ModelPricingService())
    const params = { sortBy, limit: sortBy === 'tokens' ? 50 : 1 }
    const pub = await publicService.getLeaderboard(params)
    const org = await orgService.getLeaderboard(ids[49]!, 1, params)
    return {
      publicSummary: pub.summary,
      entries: pub.entries,
      models: pub.modelRankings,
      harnesses: pub.harnessRankings,
      summary: org.summary,
      viewer: org.viewerEntry,
      members: org.members,
      orgModels: org.modelRankings,
      orgHarnesses: org.harnessRankings,
    }
  }

  async function flush(indices: number[]) {
    for (const index of indices) {
      await rollup.flushDirtyRollups({ ownerUserId: ids[index]!, bypassQuietPeriod: true })
    }
  }

  test('HTTP analytics preserve the 101st filtered member and the 1001st viewer', async ({
    client,
    assert,
    cleanup,
  }) => {
    const viewer = await User.findOrFail(ids[1000]!)
    const org = await Organization.create({ name: 'Analytics', slug: `analytics-${randomUUID()}` })
    cleanup(() => org.delete())
    await db.table('organization_members').multiInsert(
      ids.map((id) => ({
        user_id: id,
        organization_id: org.id,
        created_at: new Date(),
      }))
    )
    await raw.ingestTurnBatch([
      ...ids
        .slice(0, 1000)
        .map((_, i) => record(i, 'common', i < 100 ? 'selected' : 'other', 100, 0, recent)),
      record(1000, 'tail', 'selected', 2, 1, recent),
      record(1000, 'tail', 'selected', 3, 1, recent),
    ])
    const path = '/api/v1/analytics'
    const dashboard = await client
      .get(`${path}/organizations/${org.id}`)
      .qs({ harness: 'selected' })
      .loginAs(viewer)
    dashboard.assertStatus(200)
    const data: OrganizationAnalyticsDashboardResponse = dashboard.body().data
    assert.equal(data.summary.activeMemberCount, 101)
    assert.equal(data.members[100]?.userId, viewer.id)
    assert.equal(data.members[100]?.totalTokens, 7)
    assert.equal(data.members[101]?.totalTokens, 0)
    assert.notProperty(data.breakdowns, 'devices')

    const overview = await client
      .get(`${path}/overview/organizations/${org.id}`)
      .qs({ tzOffsetMinutes: (12 - new Date(now).getUTCHours()) * 60 })
      .loginAs(viewer)
    overview.assertStatus(200)
    const today: OrganizationOverviewDashboardResponse = overview.body().data
    assert.equal(today.viewerRanking.byTokens.rank, 1001)
    assert.equal(today.viewerRanking.byTokens.activeMemberCount, 1001)
    for (const sortBy of ['tokens', 'turns'] as const) {
      const response = await client
        .get(`${path}/leaderboard/organizations/${org.id}`)
        .qs({ sortBy, limit: 1 })
        .loginAs(viewer)
      response.assertStatus(200)
      const board: OrganizationLeaderboardResponse = response.body().data
      assert.equal(board.summary.totalTokens, 100_007)
      assert.equal(board.summary.turnCount, 1002)
      assert.equal(board.viewerEntry?.rank, sortBy === 'turns' ? 1 : 1001)
      assert.equal(board.viewerEntry?.topModel, 'tail')
      assert.lengthOf(board.members, 1)
      if (sortBy === 'turns') assert.equal(board.members[0]?.userId, viewer.id)
    }
  })

  test('counts the 501st pair for 50 owners across clean and dirty windows and excludes outsiders', async ({
    assert,
  }) => {
    const records = Array.from({ length: 500 }, (_, i) =>
      record(Math.floor(i / 10), `m-${i % 10}`, `h-${i % 10}`, 100 + (i % 10))
    )
    records.push(record(49, 'tail', 'quiet', 5), record(50, 'tail', 'private', 999_999))
    await raw.ingestTurnBatch(records)
    await flush(Array.from({ length: 50 }, (_, i) => i))
    await raw.ingestTurnBatch([
      record(49, 'tail', 'quiet', 2, 0, recent),
      record(0, 'tail', 'quiet', 0, 0, recent),
      // Only the sum of both windows (100 + 10) beats the previous leader m-9 (109).
      record(0, 'm-0', 'h-0', 10, 0, recent),
    ])
    for (const store of [raw, rollup]) {
      const leaders = await store.queryBreakdown({
        timeRange: { from: history.slice(0, 10) + 'T00:00:00Z', to: new Date(now).toISOString() },
        dimension: 'ownerUserId',
        secondaryDimension: 'model',
        filters: { ownerUserIds: ids.slice(0, 50) },
        topPairs: { perKey: 1 },
        limit: 10_000,
        includeTurnCount: false,
      })
      assert.lengthOf(leaders, 50)
      assert.equal(leaders.find((r) => r.key === String(ids[0]))?.secondaryKey, 'm-0')
      assert.equal(leaders.find((r) => r.key === String(ids[1]))?.secondaryKey, 'm-9')
    }
    const result = await boards(rollup, 'tokens')
    assert.deepEqual(result, await boards(raw, 'tokens'))
    assert.equal(result.publicSummary.totalTokens, 52_267)
    assert.equal(result.models.at(-1)?.key, 'tail')
    assert.equal(result.models.at(-1)?.developerCount, 1)
    assert.equal(result.harnesses.at(-1)?.developerCount, 1)
    assert.equal(result.orgModels.at(-1)?.memberCount, 1)
    assert.equal(result.orgHarnesses.at(-1)?.memberCount, 1)
    assert.equal(result.models.at(-1)?.topCompanion, 'quiet')
    assert.equal(result.models[0]?.developerCount, 50)
    assert.notInclude(JSON.stringify(result), 'private')
  })

  test('retains low-volume leaders beyond 10,000 owner, model and harness pairs including ties', async ({
    assert,
  }) => {
    // Each owner uses a distinct permutation, so every axis has 49 * 205 + 1 combinations.
    for (let owner = 0; owner < 49; owner++) {
      await raw.ingestTurnBatch(
        Array.from({ length: 205 }, (_, i) =>
          record(owner, `m-${i}`, `h-${(i + owner) % 205}`, 100)
        )
      )
    }
    await raw.ingestTurnBatch([record(49, 'tail', 'quiet', 1, 7)])
    const expected = await boards(raw, 'reasoningTokens')
    await flush(Array.from({ length: 50 }, (_, i) => i))
    const result = await boards(rollup, 'reasoningTokens')
    assert.deepEqual(result, expected)
    assert.equal(result.publicSummary.totalTokens, 1_004_508)
    assert.equal(result.publicSummary.activeDeveloperCount, 50)
    assert.equal(result.entries[0]?.topModel, 'tail')
    assert.equal(result.entries[0]?.topHarness, 'quiet')
    assert.equal(result.viewer?.topModel, 'tail')
    assert.equal(result.viewer?.topHarness, 'quiet')
    assert.equal(result.models[0]?.developerCount, 1)
    assert.equal(result.harnesses[0]?.developerCount, 1)
    assert.equal(result.orgModels[0]?.memberCount, 1)
    assert.equal(result.orgHarnesses[0]?.memberCount, 1)
    assert.equal(result.orgModels[0]?.topCompanion, 'quiet')
    assert.equal(result.orgHarnesses[0]?.topCompanion, 'tail')
    assert.equal(result.models[0]?.tokenShare, 8 / 1_004_508)
  })

  test('keeps complete personal dimension counts and peers outside the scatter plot', async ({
    assert,
  }) => {
    const records = Array.from({ length: 1_000 }, (_, i) =>
      record(0, `m-${i}`, `h-${i}`, 100, 0, history, `effort-${i % 20}`)
    )
    records.push(record(0, 'tail', 'quiet', 5, 0, history, 'low'))
    await raw.ingestTurnBatch(records)
    await flush([0])
    const analytics = await app.container.make(TelemetryAnalyticsService)
    const result = await analytics.getPersonalModelsTools(ids[0]!)
    assert.equal(result.summary.activeModelCount, 1_001)
    assert.equal(result.summary.activeHarnessCount, 1_001)
    assert.equal(result.summary.activeReasoningEffortCount, 21)
    assert.lengthOf(result.harnessModels, 1_000)
    assert.equal(result.models.at(-1)?.harnesses[0]?.key, 'quiet')
    assert.equal(result.models.at(-1)?.primaryReasoningEffort, 'low')
    assert.equal(result.harnesses.at(-1)?.topModels[0]?.key, 'tail')
    assert.equal(result.harnesses.at(-1)?.primaryReasoningEffort, 'low')
    assert.equal(result.reasoningEfforts.at(-1)?.topModels[0]?.key, 'tail')
  })
})
