import { wire } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import {
  ORGANIZATION_TRENDS_BUCKET_DAYS,
  ORGANIZATION_TRENDS_WEEK_COUNT,
  type OrganizationTrendsResponse,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import telemetryConfig from '#config/telemetry'
import Organization from '#models/organization'
import OrganizationMember from '#models/organization_member'
import User from '#models/user'
import OrganizationRepository from '#repositories/organization_repository'
import DeviceService from '#services/device_service'
import OrganizationService from '#services/organization_service'
import OrganizationTrendsService from '#services/organization_trends_service'
import { DAY_MS, HOUR_MS } from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import PostgresTelemetryStore from '#telemetry/drivers/postgres/postgres_telemetry_store'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

function getErrorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code
}

test.group('GET /api/v1/analytics/trends/organizations/:id (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const createdDeviceIds: string[] = []

  let rollupStore: PostgresTelemetryStore
  let rawStore: PostgresTelemetryStore

  let memberA: User
  let memberB: User
  let outsiderC: User
  let orgId: number
  let deviceAKey: string
  let deviceBKey: string
  let deviceCKey: string

  group.setup(async () => {
    rollupStore = new PostgresTelemetryStore({
      ...telemetryConfig.drivers.postgres,
      enableRollupReads: true,
    })
    rawStore = new PostgresTelemetryStore({
      ...telemetryConfig.drivers.postgres,
      enableRollupReads: false,
    })

    memberA = await User.create({
      displayName: `Trends Owner A ${suffix}`,
      email: `trends-a-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `trends-a-${suffix}`,
    })

    memberB = await User.create({
      displayName: `Trends Member B ${suffix}`,
      email: `trends-b-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `trends-b-${suffix}`,
    })

    outsiderC = await User.create({
      displayName: `Trends Outsider C ${suffix}`,
      email: `trends-c-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `trends-c-${suffix}`,
    })

    const orgService = await app.container.make(OrganizationService)
    const createdOrg = await orgService.createOrganization(memberA.id, {
      name: `Trends Org ${suffix}`,
      slug: `trends-org-${suffix}`,
    })
    orgId = createdOrg.organization.id

    await OrganizationMember.create({
      organizationId: orgId,
      userId: memberB.id,
      role: 'member',
    })

    const deviceService = await app.container.make(DeviceService)

    const dA = await deviceService.createDevice(memberA.id, {
      name: 'Member A Workstation',
      kind: 'mac',
    })
    deviceAKey = dA.deviceKey
    createdDeviceIds.push(dA.device.id)

    const dB = await deviceService.createDevice(memberB.id, {
      name: 'Member B Laptop',
      kind: 'desktop',
    })
    deviceBKey = dB.deviceKey
    createdDeviceIds.push(dB.device.id)

    const dC = await deviceService.createDevice(outsiderC.id, {
      name: 'Outsider C Machine',
      kind: 'server',
    })
    deviceCKey = dC.deviceKey
    createdDeviceIds.push(dC.device.id)
  })

  group.each.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [memberA?.id, memberB?.id, outsiderC?.id],
    })
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [memberA?.id, memberB?.id, outsiderC?.id],
    })
    if (createdDeviceIds.length > 0) {
      await db.from('devices').whereIn('id', createdDeviceIds).delete()
    }
    if (orgId) {
      await Organization.query().where('id', orgId).delete()
    }
    if (memberA) await memberA.delete()
    if (memberB) await memberB.delete()
    if (outsiderC) await outsiderC.delete()
  })

  test('enforces authentication (401) and organization membership guard (404 for non-member)', async ({
    client,
    assert,
  }) => {
    const unauthRes = await client.get(`/api/v1/analytics/trends/organizations/${orgId}`)
    unauthRes.assertStatus(401)

    const nonMemberRes = await client
      .get(`/api/v1/analytics/trends/organizations/${orgId}`)
      .loginAs(outsiderC)
    nonMemberRes.assertStatus(404)
    assert.equal(getErrorCode(nonMemberRes.body()), 'E_ORGANIZATION_NOT_FOUND')

    const missingOrgRes = await client
      .get('/api/v1/analytics/trends/organizations/99999999')
      .loginAs(memberA)
    missingOrgRes.assertStatus(404)
    assert.equal(getErrorCode(missingOrgRes.body()), 'E_ORGANIZATION_NOT_FOUND')
  })

  test('aggregates 52 rolling 7d buckets accurately and preserves 100% parity between rollupReads=true and rollupReads=false', async ({
    client,
    assert,
  }) => {
    const tzPlus8 = 480
    const offsetMs = tzPlus8 * 60_000
    const nowMs = Date.now()
    const localTodayStartMs = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS - offsetMs

    // Timestamps in UTC+8 local days:
    // - 35 days ago (falls in week 46: daysAgo 35 -> dayIdx = 363 - 35 = 328 -> floor(328/7) = 46)
    // - 3 days ago (falls in latest week 51: dayIdx = 360 -> floor(360/7) = 51)
    // - today (falls in latest week 51: dayIdx = 363 -> floor(363/7) = 51)
    const day35AgoAt = new Date(localTodayStartMs - 35 * DAY_MS + 4 * HOUR_MS).toISOString()
    const day3AgoAt = new Date(localTodayStartMs - 3 * DAY_MS + 6 * HOUR_MS).toISOString()
    const todayAt = new Date(Math.min(nowMs - 5_000, localTodayStartMs + 2 * HOUR_MS)).toISOString()

    // Member A ingests:
    // 1) 35d ago: claude-opus-4-6 on claude-code (60m outlier 3_600_000ms -> capped to 1_800_000ms)
    // 2) 3d ago (week 51): claude-sonnet-4-6 on claude-code (60_000ms)
    // 3) today (week 51, same member active on 2nd day in week 51!): gpt-5 on codex (120_000ms)
    const ingestARes = await client
      .post('/api/v1/ingest/turns/batch')
      .header('Authorization', `Bearer ${deviceAKey}`)
      .json({
        turns: [
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-tr-a-${suffix}`),
            turnId: wire('turn-a-35d-outlier'),
            harness: 'claude-code',
            projectId: wire('toktaken-core'),
            startedAt: new Date(Date.parse(day35AgoAt) - 3_600_000).toISOString(),
            endedAt: day35AgoAt,
            durationMs: 3_600_000,
            requests: [
              {
                requestId: wire('req-a-35d'),
                provider: 'anthropic',
                model: 'claude-opus-4-6',
                type: 'main',
                reasoningEffort: 'max',
                startedAt: new Date(Date.parse(day35AgoAt) - 15_000).toISOString(),
                durationMs: 15_000,
                usage: {
                  inputTokens: 20_000,
                  outputTokens: 10_000,
                  reasoningTokens: 4_000,
                  cacheReadTokens: 80_000,
                },
              },
            ],
          },
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-tr-a-${suffix}`),
            turnId: wire('turn-a-3d'),
            harness: 'claude-code',
            projectId: wire('toktaken-core'),
            startedAt: new Date(Date.parse(day3AgoAt) - 60_000).toISOString(),
            endedAt: day3AgoAt,
            durationMs: 60_000,
            requests: [
              {
                requestId: wire('req-a-3d'),
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
                type: 'main',
                reasoningEffort: 'high',
                startedAt: new Date(Date.parse(day3AgoAt) - 10_000).toISOString(),
                durationMs: 10_000,
                usage: {
                  inputTokens: 10_000,
                  outputTokens: 5_000,
                  reasoningTokens: 1_000,
                  cacheReadTokens: 15_000,
                },
              },
            ],
          },
          {
            identityVersion: 2 as const,
            sessionId: wire(`sess-tr-a-${suffix}`),
            turnId: wire('turn-a-today'),
            harness: 'codex',
            projectId: wire('toktaken-core'),
            startedAt: new Date(Date.parse(todayAt) - 120_000).toISOString(),
            endedAt: todayAt,
            durationMs: 120_000,
            requests: [
              {
                requestId: wire('req-a-today'),
                provider: 'openai',
                model: 'gpt-5',
                type: 'main',
                reasoningEffort: 'xhigh',
                startedAt: new Date(Date.parse(todayAt) - 12_000).toISOString(),
                durationMs: 12_000,
                usage: {
                  inputTokens: 15_000,
                  outputTokens: 5_000,
                  reasoningTokens: 3_000,
                  cacheReadTokens: 20_000,
                },
              },
            ],
          },
        ] satisfies TelemetryTurnIngestInput[],
      })
    ingestARes.assertStatus(201)

    // Member B ingests a zero-duration historical backfill turn 3d ago (week 51) with no reasoningEffort ('none' -> '无思考')
    const ingestBRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceBKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`sess-tr-b-${suffix}`),
        turnId: wire('turn-b-3d-zerodur'),
        harness: 'antigravity',
        projectId: wire('toktaken-web'),
        startedAt: day3AgoAt,
        endedAt: day3AgoAt,
        durationMs: 0,
        requests: [
          {
            requestId: wire('req-b-3d'),
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            type: 'main',
            startedAt: day3AgoAt,
            durationMs: 0,
            usage: {
              inputTokens: 8_000,
              outputTokens: 2_000,
              cacheReadTokens: 10_000,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    ingestBRes.assertStatus(201)

    // Outsider C ingests huge volume today -> MUST NEVER appear in org trends!
    const ingestCRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceCKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`sess-tr-c-${suffix}`),
        turnId: wire('turn-c-outsider'),
        harness: 'cursor',
        projectId: wire('external-proj'),
        startedAt: todayAt,
        endedAt: todayAt,
        durationMs: 50_000,
        requests: [
          {
            requestId: wire('req-c-today'),
            provider: 'openai',
            model: 'gpt-5-pro',
            type: 'main',
            startedAt: todayAt,
            durationMs: 10_000,
            usage: {
              inputTokens: 500_000,
              outputTokens: 500_000,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    ingestCRes.assertStatus(201)

    const orgRepo = await app.container.make(OrganizationRepository)
    const rollupTrendsService = new OrganizationTrendsService(orgRepo, rollupStore)
    const rawTrendsService = new OrganizationTrendsService(orgRepo, rawStore)

    const assertServiceAndHttpParity = async () => {
      const [rollupData, rawData, httpRes] = await Promise.all([
        rollupTrendsService.getOrganizationTrends(memberB.id, orgId, { tzOffsetMinutes: tzPlus8 }),
        rawTrendsService.getOrganizationTrends(memberB.id, orgId, { tzOffsetMinutes: tzPlus8 }),
        client
          .get(`/api/v1/analytics/trends/organizations/${orgId}`)
          .qs({ tzOffsetMinutes: tzPlus8 })
          .loginAs(memberB),
      ])

      httpRes.assertStatus(200)
      const body = unwrapData<OrganizationTrendsResponse>(httpRes.body())

      // Exact parity between enableRollupReads=true and enableRollupReads=false
      assert.deepEqual(
        { ...rollupData, generatedAt: 'FIXED' },
        { ...rawData, generatedAt: 'FIXED' }
      )

      // Also verify direct queryTimeSeries parity with includeTurnDuration=true
      const tsQuery = {
        timeRange: body.timeRange,
        bucket: '1d' as const,
        tzOffsetMinutes: tzPlus8,
        filters: { ownerUserIds: [memberA.id, memberB.id] },
        groupBy: ['ownerUserId' as const],
        includeTurnDuration: true,
        maxTurnDurationMs: 1_800_000,
      }
      const [routedTs, rawTs] = await Promise.all([
        rollupStore.queryTimeSeries(tsQuery),
        rawStore.queryTimeSeries(tsQuery),
      ])
      assert.deepEqual(routedTs, rawTs)

      // Structural & aggregation checks on HTTP payload
      assert.equal(body.organization.id, orgId)
      assert.equal(body.organization.role, 'member')
      assert.equal(body.organization.memberCount, 2)
      assert.equal(body.weekCount, ORGANIZATION_TRENDS_WEEK_COUNT)
      assert.equal(body.bucketDays, ORGANIZATION_TRENDS_BUCKET_DAYS)
      assert.lengthOf(body.weeklyPoints, 52)
      assert.lengthOf(body.models.points, 52)
      assert.lengthOf(body.harnesses.points, 52)
      assert.lengthOf(body.reasoningEfforts.points, 52)

      // Totals across 364d:
      // 35d ago: 20k + 10k + 80k = 110k
      // 3d ago (A): 10k + 5k + 15k = 30k
      // today (A): 15k + 5k + 20k = 40k
      // 3d ago (B): 8k + 2k + 10k = 20k
      // Grand total = 200_000 tokens, 4 turns, 4 requests (outsider C's 1M tokens excluded!)
      assert.equal(body.summary.totalTokens, 200_000)
      assert.equal(body.summary.turnCount, 4)
      assert.equal(body.summary.requestCount, 4)
      assert.equal(body.summary.memberCount, 2)
      assert.equal(body.summary.annualActiveMemberCount, 2)
      assert.equal(body.summary.latestWeekActiveMemberCount, 2)
      assert.equal(body.summary.peakWeekActiveMemberCount, 2)
      assert.equal(body.summary.activeModelCount, 3)
      assert.equal(body.summary.activeHarnessCount, 3)
      assert.equal(body.summary.activeReasoningEffortCount, 4)
      assert.isAbove(body.summary.estimatedCostUsd, 0)

      // Week 46 (35d ago): 60m outlier turn MUST be capped to 30m (1_800_000 ms)
      const week46 = body.weeklyPoints[46]!
      assert.equal(week46.totalTokens, 110_000)
      assert.equal(week46.activeMemberCount, 1)
      assert.equal(week46.activeTurnDurationMemberCount, 1)
      assert.equal(week46.totalTurnDurationMs, 1_800_000)
      assert.equal(week46.perCapitaAgentDurationMs, 1_800_000)

      // Week 51 (latest 7d): Member A active on 2 days (60s + 120s = 180_000ms) + Member B active on 1 day (0ms backfill)
      // WAU = 2 (deduped!), activeTurnDurationMemberCount = 1 (Member B excluded from runtime denominator!)
      const week51 = body.weeklyPoints[51]!
      assert.equal(week51.totalTokens, 90_000)
      assert.equal(week51.activeMemberCount, 2)
      assert.equal(week51.perCapitaTokens, 45_000)
      assert.equal(week51.activeTurnDurationMemberCount, 1)
      assert.equal(week51.totalTurnDurationMs, 180_000)
      assert.equal(week51.perCapitaAgentDurationMs, 180_000)

      // Reasoning effort human-readable labels include Max, XHigh, High, 无思考
      const effortLabels = body.reasoningEfforts.series.map((s) => s.label)
      assert.includeMembers(effortLabels, ['Max', 'XHigh', 'High', '无思考'])
    }

    // 1) Verify BEFORE flushing dirty buckets (Dirty-Aware Hybrid Read!)
    await assertServiceAndHttpParity()

    // 2) Flush dirty buckets into clean 1h & 1d rollups and verify 100% identical results!
    await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
    const remainingDirty = await db
      .from('telemetry_dirty_buckets')
      .whereIn('owner_user_id', [memberA.id, memberB.id])
    assert.lengthOf(remainingDirty, 0)

    await assertServiceAndHttpParity()
  })
})
