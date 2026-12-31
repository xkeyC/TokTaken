import { wire, type TurnFixture } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type {
  OrganizationAnalyticsDashboardResponse,
  OrganizationOverviewDashboardResponse,
  OverviewHeatmapResponse,
  OverviewRankingsResponse,
  OverviewRealtimeResponse,
  OverviewTrendResponse,
  PersonalAnalyticsDashboardResponse,
  PersonalModelsToolsResponse,
  PersonalOverviewDashboardResponse,
  TelemetryTurnIngestInput,
} from '@toktaken/shared'
import Device from '#models/device'
import Organization from '#models/organization'
import OrganizationMember from '#models/organization_member'
import User from '#models/user'
import DeviceService from '#services/device_service'
import OrganizationService from '#services/organization_service'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'
import PersonalTelemetrySeeder from '../../database/seeders/personal_telemetry_seeder.js'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

test.group('GET /api/v1/analytics/personal (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  let userA: User
  let userB: User
  let deviceA1Id: string
  let deviceA1Key: string
  let deviceA2Id: string
  let deviceA2Key: string
  let deviceB1Id: string
  let deviceB1Key: string

  group.setup(async () => {
    userA = await User.create({
      displayName: `Analytics User A ${suffix}`,
      email: `analytics-a-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `analytics-a-${suffix}`,
    })

    userB = await User.create({
      displayName: `Analytics User B ${suffix}`,
      email: `analytics-b-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `analytics-b-${suffix}`,
    })

    const deviceService = await app.container.make(DeviceService)

    const dA1 = await deviceService.createDevice(userA.id, {
      name: 'Alpha MacBook',
      kind: 'mac',
    })
    deviceA1Id = dA1.device.id
    deviceA1Key = dA1.deviceKey

    const dA2 = await deviceService.createDevice(userA.id, {
      name: 'Beta GPU Server',
      kind: 'server',
    })
    deviceA2Id = dA2.device.id
    deviceA2Key = dA2.deviceKey

    const dB1 = await deviceService.createDevice(userB.id, {
      name: 'User B Machine',
      kind: 'desktop',
    })
    deviceB1Id = dB1.device.id
    deviceB1Key = dB1.deviceKey
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: [deviceA1Id, deviceA2Id, deviceB1Id],
      userIds: [userA?.id, userB?.id],
    })
    if (userA) {
      await userA.delete()
    }
    if (userB) {
      await userB.delete()
    }
  })

  test('rejects unauthenticated requests with 401 and returns zero-filled empty dashboard for new user', async ({
    client,
    assert,
  }) => {
    const unauthRes = await client.get('/api/v1/analytics/personal')
    unauthRes.assertStatus(401)

    const emptyRes = await client
      .get('/api/v1/analytics/personal')
      .qs({ range: '24h' })
      .loginAs(userA)
    emptyRes.assertStatus(200)

    const body = unwrapData<PersonalAnalyticsDashboardResponse>(emptyRes.body())
    assert.equal(body.range, '24h')
    assert.equal(body.bucket, '1h')
    assert.lengthOf(body.timeSeries, 24)
    assert.isTrue(
      body.timeSeries.every((point) => point.totalTokens === 0 && point.eventCount === 0)
    )

    assert.equal(body.summary.requestCount, 0)
    assert.equal(body.summary.turnCount, 0)
    assert.equal(body.summary.totalTokens, 0)
    assert.equal(body.summary.cacheHitRate, 0)
    assert.equal(body.summary.reasoningShare, 0)
    assert.equal(body.summary.errorRate, 0)
    assert.isNull(body.summary.avgLatencyMs)
    assert.isNull(body.summary.avgTtftMs)
    assert.isNull(body.summary.avgTurnDurationMs)

    assert.lengthOf(body.breakdowns.models, 0)
    assert.lengthOf(body.breakdowns.requestTypes, 0)
    assert.lengthOf(body.breakdowns.harnesses, 0)
    assert.lengthOf(body.breakdowns.devices, 0)
    assert.lengthOf(body.breakdowns.reasoningEfforts, 0)
    assert.lengthOf(body.recentTurns, 0)
    assert.lengthOf(body.filterOptions.devices, 0)
  })

  test('computes exact KPIs, TTL tiers, breakdowns, recent turns, filters, and enforces strict user isolation', async ({
    client,
    assert,
  }) => {
    const nowMs = Date.now()
    const t1Start = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString()
    const t1End = new Date(nowMs - 2 * 60 * 60 * 1000 + 8000).toISOString()
    const t2Start = new Date(nowMs - 30 * 60 * 1000).toISOString()
    const t2End = new Date(nowMs - 30 * 60 * 1000 + 4000).toISOString()

    // Turn 1 on User A Device 1 (claude-code): 2 requests (main ok + subagent error)
    const turnA1: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(`sess-a1-${suffix}`),
      turnId: wire(`turn-a1-${suffix}`),
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      projectId: wire('toktaken'),
      status: 'completed',
      startedAt: t1Start,
      endedAt: t1End,
      durationMs: 8000,
      requests: [
        {
          requestId: wire('req-a1-main'),
          sequence: 0,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          type: 'main',
          reasoningEffort: 'high',
          status: 'ok',
          startedAt: t1Start,
          ttftMs: 400,
          durationMs: 5000,
          usage: {
            inputTokens: 1000,
            outputTokens: 1000,
            cacheReadTokens: 9000,
            cacheWriteTiers: [
              { ttlSeconds: 300, tokens: 2000 },
              { ttlSeconds: 3600, tokens: 1000 },
            ],
            reasoningTokens: 400,
          },
        },
        {
          requestId: wire('req-a1-sub'),
          sequence: 1,
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          type: 'subagent',
          subagentRole: 'researcher',
          reasoningEffort: 'medium',
          status: 'error',
          errorCode: 'rate_limit',
          httpStatus: 429,
          startedAt: new Date(Date.parse(t1Start) + 5000).toISOString(),
          ttftMs: 600,
          durationMs: 3000,
          usage: {
            inputTokens: 500,
            outputTokens: 200,
            cacheReadTokens: 1000,
            cacheWriteTiers: [{ ttlSeconds: 300, tokens: 500 }],
            reasoningTokens: 100,
          },
        },
      ],
    }

    // Turn 2 on User A Device 2 (antigravity): 1 compact request
    const turnA2: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(`sess-a2-${suffix}`),
      turnId: wire(`turn-a2-${suffix}`),
      harness: 'antigravity',
      harnessVersion: '1.8.2',
      projectId: wire('agent-runtime'),
      status: 'completed',
      startedAt: t2Start,
      endedAt: t2End,
      durationMs: 4000,
      requests: [
        {
          requestId: wire('req-a2-compact'),
          sequence: 0,
          provider: 'google',
          model: 'gemini-4-neon',
          type: 'compact',
          status: 'ok',
          startedAt: t2Start,
          ttftMs: 200,
          durationMs: 1000,
          usage: {
            inputTokens: 500,
            outputTokens: 300,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
        },
      ],
    }

    // Turn 3 on User B Device 1 (must NEVER appear in User A's analytics!)
    const turnB1: TurnFixture = {
      identityVersion: 2 as const,
      sessionId: wire(`sess-b1-${suffix}`),
      turnId: wire(`turn-b1-${suffix}`),
      harness: 'codex',
      projectId: wire('secret-other-user'),
      status: 'completed',
      startedAt: t2Start,
      endedAt: t2End,
      durationMs: 9999,
      requests: [
        {
          requestId: wire('req-b1-main'),
          sequence: 0,
          provider: 'openai',
          model: 'gpt-5.2-codex',
          type: 'main',
          reasoningEffort: 'xhigh',
          status: 'ok',
          startedAt: t2Start,
          ttftMs: 900,
          durationMs: 9999,
          usage: {
            inputTokens: 50000,
            outputTokens: 20000,
            cacheReadTokens: 100000,
            cacheWriteTiers: [{ ttlSeconds: 300, tokens: 30000 }],
            reasoningTokens: 10000,
          },
        },
      ],
    }

    const ingestA1 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA1Key}`)
      .json(turnA1)
    ingestA1.assertStatus(201)

    const ingestA2 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceA2Key}`)
      .json(turnA2)
    ingestA2.assertStatus(201)

    const ingestB1 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${deviceB1Key}`)
      .json(turnB1)
    ingestB1.assertStatus(201)

    // 1. Unfiltered personal dashboard for User A (range=7d -> default bucket=6h, 28 buckets)
    const fullRes = await client.get('/api/v1/analytics/personal').loginAs(userA)
    fullRes.assertStatus(200)
    const dashboard = unwrapData<PersonalAnalyticsDashboardResponse>(fullRes.body())

    assert.equal(dashboard.range, '7d')
    assert.equal(dashboard.bucket, '6h')
    assert.lengthOf(dashboard.timeSeries, 28)

    // Exact totals for User A (strictly isolated from User B's 200,000 tokens!)
    // input: 1000 + 500 + 500 = 2000
    // output: 1000 + 200 + 300 = 1500
    // cacheRead: 9000 + 1000 + 0 = 10000
    // cacheWrite: 3000 + 500 + 0 = 3500 (300s: 2500, 3600s: 1000)
    // reasoning: 400 + 100 + 0 = 500
    // total: 2000 + 1500 + 10000 + 3500 = 17000
    assert.equal(dashboard.summary.requestCount, 3)
    assert.equal(dashboard.summary.turnCount, 2)
    assert.equal(dashboard.summary.errorCount, 1)
    assert.equal(dashboard.summary.inputTokens, 2000)
    assert.equal(dashboard.summary.outputTokens, 1500)
    assert.equal(dashboard.summary.cacheReadTokens, 10000)
    assert.equal(dashboard.summary.cacheWriteTokens, 3500)
    assert.deepEqual(dashboard.summary.cacheWriteByTtl, { '300': 2500, '3600': 1000 })
    assert.equal(dashboard.summary.reasoningTokens, 500)
    assert.equal(dashboard.summary.totalTokens, 17000)
    assert.equal(dashboard.summary.avgLatencyMs, 3000) // (5000 + 3000 + 1000) / 3
    assert.equal(dashboard.summary.avgTtftMs, 400) // (400 + 600 + 200) / 3
    assert.equal(dashboard.summary.avgTurnDurationMs, 6000) // (8000 + 4000) / 2
    assert.closeTo(dashboard.summary.cacheHitRate, 10000 / 12000, 1e-6)
    assert.closeTo(dashboard.summary.reasoningShare, 500 / 1500, 1e-6)
    assert.closeTo(dashboard.summary.errorRate, 1 / 3, 1e-6)

    // Sum of timeSeries buckets matches summary totalTokens
    const seriesTotalTokens = dashboard.timeSeries.reduce((sum, pt) => sum + pt.totalTokens, 0)
    assert.equal(seriesTotalTokens, 17000)

    // Breakdowns: models ordered by totalTokens DESC
    assert.deepEqual(
      dashboard.breakdowns.models.map((item) => item.key),
      ['claude-sonnet-4-6', 'claude-opus-4-6', 'gemini-4-neon']
    )
    assert.deepEqual(dashboard.breakdowns.models[0]?.cacheWriteByTtl, { '300': 2000, '3600': 1000 })

    // Breakdowns: devices enriched with device.name
    assert.equal(dashboard.breakdowns.devices[0]?.key, deviceA1Id)
    assert.equal(dashboard.breakdowns.devices[0]?.label, 'Alpha MacBook')
    assert.equal(dashboard.breakdowns.devices[1]?.key, deviceA2Id)
    assert.equal(dashboard.breakdowns.devices[1]?.label, 'Beta GPU Server')

    // Breakdowns: requestTypes, harnesses, reasoningEfforts
    assert.includeMembers(
      dashboard.breakdowns.requestTypes.map((item) => item.key),
      ['main', 'subagent', 'compact']
    )
    assert.includeMembers(
      dashboard.breakdowns.harnesses.map((item) => item.key),
      ['claude-code', 'antigravity']
    )
    assert.includeMembers(
      dashboard.breakdowns.reasoningEfforts.map((item) => item.key),
      ['high', 'medium', 'none']
    )

    // Recent turns ordered by endedAt DESC with enriched deviceName, deviceKind & models
    assert.lengthOf(dashboard.recentTurns, 2)
    assert.equal(dashboard.recentTurns[0]?.turnId, turnA2.turnId)
    assert.equal(dashboard.recentTurns[0]?.deviceName, 'Beta GPU Server')
    assert.equal(dashboard.recentTurns[0]?.deviceKind, 'server')
    assert.deepEqual(dashboard.recentTurns[0]?.models, ['gemini-4-neon'])

    assert.equal(dashboard.recentTurns[1]?.turnId, turnA1.turnId)
    assert.equal(dashboard.recentTurns[1]?.deviceName, 'Alpha MacBook')
    assert.equal(dashboard.recentTurns[1]?.deviceKind, 'mac')
    assert.deepEqual(dashboard.recentTurns[1]?.models, ['claude-opus-4-6', 'claude-sonnet-4-6'])

    // Filter options exclude User B's values
    assert.deepEqual(dashboard.filterOptions.models, [
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'gemini-4-neon',
    ])
    assert.deepEqual(dashboard.filterOptions.harnesses, ['antigravity', 'claude-code'])
    assert.deepEqual(
      dashboard.filterOptions.devices.map((d) => ({ id: d.id, name: d.name, kind: d.kind })),
      [
        { id: deviceA1Id, name: 'Alpha MacBook', kind: 'mac' },
        { id: deviceA2Id, name: 'Beta GPU Server', kind: 'server' },
      ]
    )

    // 2. Filtering by model narrows summary/timeSeries/recentTurns while preserving filterOptions
    const byModelRes = await client
      .get('/api/v1/analytics/personal')
      .qs({ range: '24h', model: 'claude-opus-4-6' })
      .loginAs(userA)
    byModelRes.assertStatus(200)
    const byModel = unwrapData<PersonalAnalyticsDashboardResponse>(byModelRes.body())

    assert.equal(byModel.summary.requestCount, 1)
    assert.equal(byModel.summary.turnCount, 1)
    assert.equal(byModel.summary.errorCount, 1)
    assert.equal(byModel.summary.totalTokens, 2200)
    assert.equal(byModel.summary.avgTurnDurationMs, 8000)
    assert.lengthOf(byModel.recentTurns, 1)
    assert.equal(byModel.recentTurns[0]?.turnId, turnA1.turnId)
    // filterOptions remain full base-scope options so dropdowns don't lose choices
    assert.lengthOf(byModel.filterOptions.models, 3)
    assert.lengthOf(byModel.filterOptions.devices, 2)

    // 3. Filtering by deviceId + harness + requestType
    const byDeviceRes = await client
      .get('/api/v1/analytics/personal')
      .qs({
        range: '24h',
        deviceId: deviceA2Id,
        harness: 'antigravity',
        requestType: 'compact',
      })
      .loginAs(userA)
    byDeviceRes.assertStatus(200)
    const byDevice = unwrapData<PersonalAnalyticsDashboardResponse>(byDeviceRes.body())

    assert.equal(byDevice.summary.requestCount, 1)
    assert.equal(byDevice.summary.turnCount, 1)
    assert.equal(byDevice.summary.totalTokens, 800)
    assert.equal(byDevice.summary.errorCount, 0)
    assert.lengthOf(byDevice.recentTurns, 1)
    assert.equal(byDevice.recentTurns[0]?.turnId, turnA2.turnId)

    // 4. User B sees ONLY User B's telemetry
    const userBRes = await client
      .get('/api/v1/analytics/personal')
      .qs({ range: '24h' })
      .loginAs(userB)
    userBRes.assertStatus(200)
    const userBDashboard = unwrapData<PersonalAnalyticsDashboardResponse>(userBRes.body())

    assert.equal(userBDashboard.summary.requestCount, 1)
    assert.equal(userBDashboard.summary.turnCount, 1)
    assert.equal(userBDashboard.summary.totalTokens, 200000)
    assert.deepEqual(userBDashboard.filterOptions.models, ['gpt-5.2-codex'])
  })

  test('PersonalTelemetrySeeder seeds realistic 30-day data and is idempotent on re-run', async ({
    client,
    assert,
  }) => {
    const seedUser = await User.create({
      displayName: `Seeder User ${suffix}`,
      email: `seeder-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `seeder-${suffix}`,
    })

    const prevSeedUserId = process.env.SEED_USER_ID
    process.env.SEED_USER_ID = String(seedUser.id)

    try {
      const seeder = new PersonalTelemetrySeeder(db.connection())
      await seeder.run()

      const firstDevices = await Device.query()
        .where('ownerUserId', seedUser.id)
        .whereNull('organizationId')
      assert.lengthOf(firstDevices, 3)
      assert.isTrue(firstDevices.every((device) => device.lastSeenAt !== null))

      const firstTurnCountRow = await db
        .from('telemetry_turns')
        .where('owner_user_id', seedUser.id)
        .count('* as total')
        .first()
      const firstTurnCount = Number(firstTurnCountRow?.total ?? 0)
      assert.equal(firstTurnCount, 200)

      // Re-run seeder -> MUST create zero duplicate devices or turns
      await seeder.run()

      const secondDevices = await Device.query()
        .where('ownerUserId', seedUser.id)
        .whereNull('organizationId')
      assert.lengthOf(secondDevices, 3)

      const secondTurnCountRow = await db
        .from('telemetry_turns')
        .where('owner_user_id', seedUser.id)
        .count('* as total')
        .first()
      assert.equal(Number(secondTurnCountRow?.total ?? 0), 200)

      // Query seeded user's 30d personal analytics dashboard
      const res = await client
        .get('/api/v1/analytics/personal')
        .qs({ range: '30d' })
        .loginAs(seedUser)
      res.assertStatus(200)
      const dashboard = unwrapData<PersonalAnalyticsDashboardResponse>(res.body())

      assert.equal(dashboard.range, '30d')
      assert.equal(dashboard.bucket, '1d')
      assert.lengthOf(dashboard.timeSeries, 30)
      assert.isAbove(dashboard.summary.turnCount, 180)
      assert.isAbove(dashboard.summary.requestCount, 300)
      assert.isAbove(dashboard.summary.cacheHitRate, 0.5)
      assert.isAbove(dashboard.summary.reasoningShare, 0.1)
      assert.isBelow(dashboard.summary.reasoningShare, 1)
      assert.lengthOf(dashboard.breakdowns.devices, 3)
      assert.lengthOf(dashboard.recentTurns, 20)
      assert.isAbove(Object.keys(dashboard.summary.cacheWriteByTtl ?? {}).length, 0)
    } finally {
      if (prevSeedUserId === undefined) {
        delete process.env.SEED_USER_ID
      } else {
        process.env.SEED_USER_ID = prevSeedUserId
      }

      await cleanupTelemetryForTest({ userIds: [seedUser.id] })
      await seedUser.delete()
    }
  })
})

test.group(
  'GET /api/v1/analytics/organizations/:id (WakaTime-style member aggregation)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    let owner: User
    let member: User
    let inactiveMember: User
    let outsider: User
    let orgId: number
    let ownerDeviceId: string
    let ownerDeviceKey: string
    let memberDeviceId: string
    let memberDeviceKey: string
    let outsiderDeviceId: string
    let outsiderDeviceKey: string

    group.setup(async () => {
      owner = await User.create({
        displayName: `Org Owner ${suffix}`,
        email: `org-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `org-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Org Member ${suffix}`,
        email: `org-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `org-member-${suffix}`,
      })
      inactiveMember = await User.create({
        displayName: `Org Quiet ${suffix}`,
        email: `org-quiet-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `org-quiet-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Org Outsider ${suffix}`,
        email: `org-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `org-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Team Analytics ${suffix}`,
        slug: `team-analytics-${suffix}`,
      })
      orgId = created.organization.id

      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })
      await OrganizationMember.create({
        organizationId: orgId,
        userId: inactiveMember.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const dOwner = await deviceService.createDevice(owner.id, {
        name: 'Owner Private Mac',
        kind: 'mac',
      })
      ownerDeviceId = dOwner.device.id
      ownerDeviceKey = dOwner.deviceKey

      const dMember = await deviceService.createDevice(member.id, {
        name: 'Member Private Linux',
        kind: 'desktop',
      })
      memberDeviceId = dMember.device.id
      memberDeviceKey = dMember.deviceKey

      const dOutsider = await deviceService.createDevice(outsider.id, {
        name: 'Outsider Machine',
        kind: 'server',
      })
      outsiderDeviceId = dOutsider.device.id
      outsiderDeviceKey = dOutsider.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDeviceId, memberDeviceId, outsiderDeviceId],
        userIds: [owner?.id, member?.id, inactiveMember?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, inactiveMember, outsider]) {
        if (user) {
          await user.delete()
        }
      }
    })

    test('aggregates telemetry across organization members, hides private turns/devices, and blocks non-members', async ({
      client,
      assert,
    }) => {
      const nowMs = Date.now()
      const tStart = new Date(nowMs - 90 * 60 * 1000).toISOString()
      const tEnd = new Date(nowMs - 90 * 60 * 1000 + 3000).toISOString()

      // Owner personal device reports 10,000 tokens
      const ownerIngest = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`org-sess-owner-${suffix}`),
          turnId: wire(`org-turn-owner-${suffix}`),
          harness: 'claude-code',
          projectId: wire('private-owner-repo'),
          status: 'completed',
          startedAt: tStart,
          endedAt: tEnd,
          durationMs: 3000,
          requests: [
            {
              requestId: wire('req-owner-1'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              reasoningEffort: 'high',
              status: 'ok',
              startedAt: tStart,
              ttftMs: 300,
              durationMs: 3000,
              usage: {
                inputTokens: 1000,
                outputTokens: 1000,
                cacheReadTokens: 7000,
                cacheWriteTokens: 1000,
                reasoningTokens: 400,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      ownerIngest.assertStatus(201)

      // Member personal device reports 25,000 tokens
      const memberIngest = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${memberDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`org-sess-member-${suffix}`),
          turnId: wire(`org-turn-member-${suffix}`),
          harness: 'codex',
          projectId: wire('private-member-repo'),
          status: 'completed',
          startedAt: tStart,
          endedAt: tEnd,
          durationMs: 5000,
          requests: [
            {
              requestId: wire('req-member-1'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              reasoningEffort: 'medium',
              status: 'ok',
              startedAt: tStart,
              ttftMs: 500,
              durationMs: 5000,
              usage: {
                inputTokens: 5000,
                outputTokens: 5000,
                cacheReadTokens: 15000,
                cacheWriteTokens: 0,
                reasoningTokens: 2000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      memberIngest.assertStatus(201)

      // Outsider reports 900,000 tokens (must NEVER leak into organization totals)
      const outsiderIngest = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${outsiderDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`org-sess-outsider-${suffix}`),
          turnId: wire(`org-turn-outsider-${suffix}`),
          harness: 'codex',
          status: 'completed',
          startedAt: tStart,
          endedAt: tEnd,
          durationMs: 2000,
          requests: [
            {
              requestId: wire('req-outsider-1'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              status: 'ok',
              startedAt: tStart,
              durationMs: 2000,
              usage: {
                inputTokens: 300000,
                outputTokens: 100000,
                cacheReadTokens: 500000,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      outsiderIngest.assertStatus(201)

      // Unauthenticated & non-member access rejected
      const unauthRes = await client.get(`/api/v1/analytics/organizations/${orgId}`)
      unauthRes.assertStatus(401)

      const outsiderRes = await client
        .get(`/api/v1/analytics/organizations/${orgId}`)
        .loginAs(outsider)
      outsiderRes.assertStatus(404)

      // Organization member queries aggregated team dashboard
      const orgRes = await client
        .get(`/api/v1/analytics/organizations/${orgId}`)
        .qs({ range: '24h' })
        .loginAs(member)
      orgRes.assertStatus(200)

      const body = unwrapData<OrganizationAnalyticsDashboardResponse>(orgRes.body())
      assert.notProperty(body.summary, 'activeProjectCount')
      for (const key of [
        wire('private-owner-repo'),
        wire('private-member-repo'),
        'projectId',
        'projectNames',
        'projects',
        'maskedLabel',
        'alias',
      ]) {
        assert.notInclude(orgRes.text(), key)
      }
      assert.equal(body.organization.id, orgId)
      assert.equal(body.organization.memberCount, 3)
      assert.equal(body.organization.role, 'member')
      assert.equal(body.summary.memberCount, 3)
      assert.equal(body.summary.activeMemberCount, 2)
      assert.equal(body.summary.totalTokens, 35000) // 10,000 + 25,000 (outsider excluded)
      assert.equal(body.summary.requestCount, 2)
      assert.equal(body.summary.turnCount, 2)
      assert.equal(body.summary.inputTokens, 6000)
      assert.equal(body.summary.outputTokens, 6000)
      assert.equal(body.summary.cacheReadTokens, 22000)
      assert.equal(body.summary.cacheWriteTokens, 1000)
      assert.equal(body.summary.reasoningTokens, 2400)

      // Privacy boundary: NO private recentTurns or devices exposed in organization response
      const rawBody = body as unknown as Record<string, unknown>
      assert.isUndefined(rawBody.recentTurns)
      assert.isUndefined((body.breakdowns as unknown as Record<string, unknown>).devices)
      assert.isUndefined((body.filterOptions as unknown as Record<string, unknown>).devices)

      // Members ordered by totalTokens DESC, including inactive member with 0 tokens
      assert.lengthOf(body.members, 3)
      assert.equal(body.members[0]?.userId, member.id)
      assert.equal(body.members[0]?.totalTokens, 25000)
      assert.equal(body.members[1]?.userId, owner.id)
      assert.equal(body.members[1]?.totalTokens, 10000)
      assert.equal(body.members[2]?.userId, inactiveMember.id)
      assert.equal(body.members[2]?.totalTokens, 0)

      // Filtering org dashboard by model narrows totals while retaining base filter options
      const filteredRes = await client
        .get(`/api/v1/analytics/organizations/${orgId}`)
        .qs({ range: '24h', model: 'claude-sonnet-4-6' })
        .loginAs(owner)
      filteredRes.assertStatus(200)
      const filtered = unwrapData<OrganizationAnalyticsDashboardResponse>(filteredRes.body())
      assert.equal(filtered.summary.totalTokens, 10000)
      assert.equal(filtered.summary.activeMemberCount, 1)
      assert.deepEqual(filtered.filterOptions.models, ['claude-sonnet-4-6', 'gpt-5.2-codex'])

      // Personal view remains strictly personal (owner only sees their own 10,000 tokens)
      const personalRes = await client
        .get('/api/v1/analytics/personal')
        .qs({ range: '24h' })
        .loginAs(owner)
      personalRes.assertStatus(200)
      const personal = unwrapData<PersonalAnalyticsDashboardResponse>(personalRes.body())
      assert.equal(personal.summary.totalTokens, 10000)
    })
  }
)

test.group(
  'GET /api/v1/analytics/overview/{personal,organizations/:id} (Today + Yesterday same-time)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    const DAY_MS = 24 * 60 * 60 * 1000
    const HOUR_MS = 60 * 60 * 1000
    let owner: User
    let member: User
    let quietMember: User
    let outsider: User
    let orgId: number
    let ownerDevice1Id: string
    let ownerDevice1Key: string
    let ownerDevice2Id: string
    let ownerDevice2Key: string
    let memberDeviceId: string
    let memberDeviceKey: string

    group.setup(async () => {
      owner = await User.create({
        displayName: `Overview Owner ${suffix}`,
        email: `overview-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `overview-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Overview Member ${suffix}`,
        email: `overview-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `overview-member-${suffix}`,
      })
      quietMember = await User.create({
        displayName: `Overview Quiet ${suffix}`,
        email: `overview-quiet-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `overview-quiet-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Overview Outsider ${suffix}`,
        email: `overview-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `overview-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Overview Org ${suffix}`,
        slug: `overview-org-${suffix}`,
      })
      orgId = created.organization.id

      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })
      await OrganizationMember.create({
        organizationId: orgId,
        userId: quietMember.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const d1 = await deviceService.createDevice(owner.id, { name: 'MacBook Pro', kind: 'mac' })
      ownerDevice1Id = d1.device.id
      ownerDevice1Key = d1.deviceKey

      const d2 = await deviceService.createDevice(owner.id, { name: 'Dev Server', kind: 'server' })
      ownerDevice2Id = d2.device.id
      ownerDevice2Key = d2.deviceKey

      const dm = await deviceService.createDevice(member.id, {
        name: 'Member Laptop',
        kind: 'mac',
      })
      memberDeviceId = dm.device.id
      memberDeviceKey = dm.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDevice1Id, ownerDevice2Id, memberDeviceId],
        userIds: [owner?.id, member?.id, quietMember?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, quietMember, outsider]) {
        if (user) {
          await user.delete()
        }
      }
    })

    test('computes today 5-part split, USD estimate, turn duration, active counts, and strict yesterday same-time cutoff', async ({
      client,
      assert,
    }) => {
      // Pick a tzOffsetMinutes where local time right now is ~12:00 noon so both
      // "2h earlier today" and "3h later yesterday (after cutoff)" stay cleanly on their respective days.
      const nowMs = Date.now()
      const utcMinutesOfDay = Math.floor((nowMs % DAY_MS) / 60_000)
      let tzOffsetMinutes = 720 - utcMinutesOfDay
      if (tzOffsetMinutes < -720) {
        tzOffsetMinutes += 1440
      }

      const todayT1Start = new Date(nowMs - 2 * HOUR_MS).toISOString()
      const todayT1End = new Date(nowMs - 2 * HOUR_MS + 6000).toISOString()
      const todayT2Start = new Date(nowMs - HOUR_MS).toISOString()
      const todayT2End = new Date(nowMs - HOUR_MS + 4000).toISOString()

      const yestBeforeStart = new Date(nowMs - DAY_MS - 2 * HOUR_MS).toISOString()
      const yestBeforeEnd = new Date(nowMs - DAY_MS - 2 * HOUR_MS + 5000).toISOString()
      // Yesterday AFTER current time-of-day (~15:00 local vs ~12:00 now) -> MUST be excluded from yesterdaySameTime!
      const yestAfterStart = new Date(nowMs - DAY_MS + 3 * HOUR_MS).toISOString()
      const yestAfterEnd = new Date(nowMs - DAY_MS + 3 * HOUR_MS + 5000).toISOString()

      // Owner Today Turn 1 on Device 1 (project: toktaken, claude-sonnet-4-6)
      // input=100k, output=40k (reasoning=15k -> normalOutput=25k), cacheRead=200k, cacheWrite=60k (300s)
      // total = 400k; cost = 0.1*3 + 0.04*15 + 0.2*0.3 + 0.06*3.75 = 0.3 + 0.6 + 0.06 + 0.225 = $1.185
      const r1 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`ov-s1-${suffix}`),
          turnId: wire(`ov-t1-${suffix}`),
          harness: 'claude-code',
          projectId: wire('toktaken'),
          status: 'completed',
          startedAt: todayT1Start,
          endedAt: todayT1End,
          durationMs: 6000,
          requests: [
            {
              requestId: wire('ov-req-1'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: todayT1Start,
              durationMs: 6000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 40_000,
                cacheReadTokens: 200_000,
                cacheWriteTiers: [{ ttlSeconds: 300, tokens: 60_000 }],
                reasoningTokens: 15_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r1.assertStatus(201)

      // Owner Today Turn 2 on Device 2 (project: agent-runtime, claude-sonnet-4-6)
      // input=100k, output=20k (reasoning=5k -> normalOutput=15k), cacheRead=80k, cacheWrite=0
      // total = 200k; cost = 0.1*3 + 0.02*15 + 0.08*0.3 = 0.3 + 0.3 + 0.024 = $0.624
      // Owner Today combined: total=600k, cost=$1.809, turns=2, requests=2, avgTurnDuration=5000ms, devices=2, projects=2
      const r2 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`ov-s2-${suffix}`),
          turnId: wire(`ov-t2-${suffix}`),
          harness: 'antigravity',
          projectId: wire('agent-runtime'),
          status: 'completed',
          startedAt: todayT2Start,
          endedAt: todayT2End,
          durationMs: 4000,
          requests: [
            {
              requestId: wire('ov-req-2'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: todayT2Start,
              durationMs: 4000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 80_000,
                cacheWriteTokens: 0,
                reasoningTokens: 5_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r2.assertStatus(201)

      // Owner Yesterday BEFORE cutoff: 300k total (so today 600k -> +100% = +1.0)
      const r3 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`ov-s3-${suffix}`),
          turnId: wire(`ov-t3-${suffix}`),
          harness: 'claude-code',
          projectId: wire('toktaken'),
          status: 'completed',
          startedAt: yestBeforeStart,
          endedAt: yestBeforeEnd,
          durationMs: 5000,
          requests: [
            {
              requestId: wire('ov-req-3'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: yestBeforeStart,
              durationMs: 5000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 180_000,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r3.assertStatus(201)

      // Owner Yesterday AFTER cutoff (1,000,000 tokens — MUST NOT be counted in yesterdaySameTime!)
      const r4 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`ov-s4-${suffix}`),
          turnId: wire(`ov-t4-${suffix}`),
          harness: 'claude-code',
          projectId: wire('after-cutoff-proj'),
          status: 'completed',
          startedAt: yestAfterStart,
          endedAt: yestAfterEnd,
          durationMs: 9000,
          requests: [
            {
              requestId: wire('ov-req-4'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: yestAfterStart,
              durationMs: 9000,
              usage: {
                inputTokens: 500_000,
                outputTokens: 100_000,
                cacheReadTokens: 400_000,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r4.assertStatus(201)

      // Member Today Turn on project 'billing-engine' (100k tokens)
      const r5 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${memberDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`ov-sm-${suffix}`),
          turnId: wire(`ov-tm-${suffix}`),
          harness: 'codex',
          projectId: wire('billing-engine'),
          status: 'completed',
          startedAt: todayT2Start,
          endedAt: todayT2End,
          durationMs: 2000,
          requests: [
            {
              requestId: wire('ov-req-m1'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              status: 'ok',
              startedAt: todayT2Start,
              durationMs: 2000,
              usage: {
                inputTokens: 40_000,
                outputTokens: 10_000,
                cacheReadTokens: 50_000,
                cacheWriteTokens: 0,
                reasoningTokens: 2_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r5.assertStatus(201)

      // 1. Personal Overview for Owner
      const personalRes = await client
        .get('/api/v1/analytics/overview/personal')
        .qs({ tzOffsetMinutes })
        .loginAs(owner)
      personalRes.assertStatus(200)

      const personal = unwrapData<PersonalOverviewDashboardResponse>(personalRes.body())
      assert.equal(personal.tzOffsetMinutes, tzOffsetMinutes)
      assert.equal(personal.registeredDeviceCount, 2)
      assert.equal(personal.today.totalTokens, 600_000)
      assert.equal(personal.today.inputTokens, 200_000)
      assert.equal(personal.today.normalOutputTokens, 40_000) // 60k output - 20k reasoning
      assert.equal(personal.today.reasoningTokens, 20_000)
      assert.equal(personal.today.cacheReadTokens, 280_000)
      assert.equal(personal.today.cacheWriteTokens, 60_000)
      // 5 mutually exclusive segments sum strictly to totalTokens
      assert.equal(
        personal.today.inputTokens +
          personal.today.normalOutputTokens +
          personal.today.reasoningTokens +
          personal.today.cacheReadTokens +
          personal.today.cacheWriteTokens,
        personal.today.totalTokens
      )
      assert.closeTo(personal.today.estimatedCostUsd, 1.809, 1e-4)
      assert.equal(personal.today.turnCount, 2)
      assert.equal(personal.today.requestCount, 2)
      assert.equal(personal.today.avgTurnDurationMs, 5000)
      assert.equal(personal.today.activeDeviceCount, 2)
      assert.equal(personal.today.activeProjectCount, 2)

      // Yesterday same-time excludes the 1,000,000-token turn that occurred AFTER current time-of-day!
      assert.equal(personal.yesterdaySameTime.totalTokens, 300_000)
      assert.equal(personal.yesterdaySameTime.turnCount, 1)
      assert.equal(personal.yesterdaySameTime.requestCount, 1)
      assert.equal(personal.comparison.totalTokensDeltaRate, 1) // (600k - 300k) / 300k = +100%
      assert.equal(personal.comparison.turnCountDeltaRate, 1) // (2 - 1) / 1 = +100%

      // 7-day trend includes 7 local calendar days: today matches today's KPIs, yesterday includes full day (300k + 1M)
      assert.lengthOf(personal.last7d.days, 7)
      assert.equal(personal.last7d.days[6]?.totalTokens, 600_000)
      assert.closeTo(personal.last7d.days[6]?.estimatedCostUsd ?? 0, 1.809, 1e-4)
      assert.equal(personal.last7d.days[6]?.turnCount, 2)
      assert.equal(personal.last7d.days[6]?.requestCount, 2)
      assert.equal(personal.last7d.days[5]?.totalTokens, 1_300_000)
      assert.closeTo(personal.last7d.days[5]?.estimatedCostUsd ?? 0, 3.774, 1e-4)
      assert.equal(personal.last7d.totals.totalTokens, 1_900_000)
      assert.closeTo(personal.last7d.totals.estimatedCostUsd, 5.583, 1e-4)
      assert.equal(personal.last7d.totals.turnCount, 4)
      assert.equal(personal.last7d.totals.requestCount, 4)
      assert.equal(personal.last7d.previousTotals.totalTokens, 0)
      assert.isNull(personal.last7d.comparison.totalTokensDeltaRate)

      // Member has zero yesterday turns -> comparison rates MUST be null (no division by zero)
      const memberPersonalRes = await client
        .get('/api/v1/analytics/overview/personal')
        .qs({ tzOffsetMinutes })
        .loginAs(member)
      memberPersonalRes.assertStatus(200)
      const memberPersonal = unwrapData<PersonalOverviewDashboardResponse>(memberPersonalRes.body())
      assert.equal(memberPersonal.today.totalTokens, 100_000)
      assert.isNull(memberPersonal.comparison.totalTokensDeltaRate)
      assert.isNull(memberPersonal.comparison.estimatedCostDeltaRate)

      // 2. Organization Overview aggregates Owner + Member, hides device counts, rejects outsider
      const outsiderRes = await client
        .get(`/api/v1/analytics/overview/organizations/${orgId}`)
        .qs({ tzOffsetMinutes })
        .loginAs(outsider)
      outsiderRes.assertStatus(404)

      const orgRes = await client
        .get(`/api/v1/analytics/overview/organizations/${orgId}`)
        .qs({ tzOffsetMinutes })
        .loginAs(member)
      orgRes.assertStatus(200)

      const org = unwrapData<OrganizationOverviewDashboardResponse>(orgRes.body())
      assert.equal(org.organization.id, orgId)
      assert.equal(org.organization.memberCount, 3)
      assert.equal(org.today.totalTokens, 700_000) // 600k owner + 100k member
      assert.equal(org.today.turnCount, 3)
      assert.equal(org.today.requestCount, 3)
      assert.equal(org.today.activeMemberCount, 2)
      assert.notProperty(org.today, 'activeProjectCount')
      assert.equal(org.today.avgTurnDurationMs, 4000) // (6000 + 4000 + 2000) / 3
      assert.equal(org.today.totalTurnDurationMs, 12000) // 6000 + 4000 + 2000
      assert.equal(org.today.activeTurnDurationMemberCount, 2)
      assert.equal(org.today.perCapitaAgentDurationMs, 6000) // 12000 / 2 active members
      assert.equal(org.yesterdaySameTime.totalTokens, 300_000)
      assert.equal(org.yesterdaySameTime.perCapitaAgentDurationMs, 5000) // 5000 / 1 active member yesterday
      assert.equal(org.comparison.perCapitaAgentDurationDeltaRate, 0.2) // (6000 - 5000) / 5000 = +20%
      // Member has 100k tokens vs Owner's 600k tokens -> Member is rank 2 / 2 active members
      assert.equal(org.viewerRanking.byTokens.rank, 2)
      assert.equal(org.viewerRanking.byTokens.activeMemberCount, 2)
      assert.equal(org.viewerRanking.byTokens.value, 100_000)
      assert.equal(org.viewerRanking.byCost.rank, 2)
      assert.equal(org.viewerRanking.byCost.activeMemberCount, 2)
      assert.isAbove(org.viewerRanking.byCost.value, 0)
      assert.lengthOf(org.last7d.days, 7)
      assert.equal(org.last7d.days[6]?.totalTokens, 700_000)
      assert.equal(org.last7d.totals.totalTokens, 2_000_000)
      assert.isUndefined((org.today as unknown as Record<string, unknown>).activeDeviceCount)
      assert.isUndefined((org as unknown as Record<string, unknown>).registeredDeviceCount)

      // Owner views the same organization overview -> rank 1 / 2 active members
      const ownerOrgRes = await client
        .get(`/api/v1/analytics/overview/organizations/${orgId}`)
        .qs({ tzOffsetMinutes })
        .loginAs(owner)
      ownerOrgRes.assertStatus(200)
      const ownerOrg = unwrapData<OrganizationOverviewDashboardResponse>(ownerOrgRes.body())
      assert.equal(ownerOrg.viewerRanking.byTokens.rank, 1)
      assert.equal(ownerOrg.viewerRanking.byTokens.activeMemberCount, 2)
      assert.equal(ownerOrg.viewerRanking.byTokens.value, 600_000)
      assert.equal(ownerOrg.viewerRanking.byCost.rank, 1)
      assert.closeTo(ownerOrg.viewerRanking.byCost.value, 1.809, 1e-4)

      // Inactive member views the same organization overview -> rank null / 2 active members
      const quietOrgRes = await client
        .get(`/api/v1/analytics/overview/organizations/${orgId}`)
        .qs({ tzOffsetMinutes })
        .loginAs(quietMember)
      quietOrgRes.assertStatus(200)
      const quietOrg = unwrapData<OrganizationOverviewDashboardResponse>(quietOrgRes.body())
      assert.isNull(quietOrg.viewerRanking.byTokens.rank)
      assert.equal(quietOrg.viewerRanking.byTokens.activeMemberCount, 2)
      assert.equal(quietOrg.viewerRanking.byTokens.value, 0)
      assert.isNull(quietOrg.viewerRanking.byCost.rank)
      assert.equal(quietOrg.viewerRanking.byCost.activeMemberCount, 2)
      assert.equal(quietOrg.viewerRanking.byCost.value, 0)

      // 3. Zero-duration historical backfill turn is excluded from duration totals/averages/denominator
      //    while outlier > 30m turn is capped at 1,800,000 ms (30 min) by PostgreSQL LEAST(...)
      const deviceService = await app.container.make(DeviceService)
      const dQuiet = await deviceService.createDevice(quietMember.id, {
        name: 'Quiet Backfill Laptop',
        kind: 'mac',
      })
      try {
        // Quiet member uploads a historical turn with unreliable duration (durationMs = 0)
        const rZero = await client
          .post('/api/v1/ingest/turns')
          .header('Authorization', `Bearer ${dQuiet.deviceKey}`)
          .json({
            identityVersion: 2 as const,
            sessionId: wire(`ov-sq-${suffix}`),
            turnId: wire(`ov-tq-zero-${suffix}`),
            harness: 'antigravity-cli',
            projectId: wire('backfill-proj'),
            status: 'completed',
            startedAt: todayT2Start,
            endedAt: todayT2Start,
            durationMs: 0,
            requests: [
              {
                requestId: wire('ov-req-q0'),
                sequence: 0,
                provider: 'google',
                model: 'gemini-4-neon',
                type: 'main',
                status: 'ok',
                startedAt: todayT2Start,
                durationMs: 0,
                usage: {
                  inputTokens: 30_000,
                  outputTokens: 20_000,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              },
            ],
          } satisfies TelemetryTurnIngestInput)
        rZero.assertStatus(201)

        // Owner uploads an outlier 2-hour turn (7,200,000 ms) -> must be capped to 30m (1,800,000 ms)
        const rOutlier = await client
          .post('/api/v1/ingest/turns')
          .header('Authorization', `Bearer ${ownerDevice1Key}`)
          .json({
            identityVersion: 2 as const,
            sessionId: wire(`ov-s-out-${suffix}`),
            turnId: wire(`ov-t-out-${suffix}`),
            harness: 'antigravity-cli',
            projectId: wire('toktaken'),
            status: 'completed',
            startedAt: todayT2Start,
            endedAt: todayT2End,
            durationMs: 7_200_000,
            requests: [
              {
                requestId: wire('ov-req-out'),
                sequence: 0,
                provider: 'google',
                model: 'gemini-4-neon',
                type: 'main',
                status: 'ok',
                startedAt: todayT2Start,
                durationMs: 5000,
                usage: {
                  inputTokens: 10_000,
                  outputTokens: 5_000,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              },
            ],
          } satisfies TelemetryTurnIngestInput)
        rOutlier.assertStatus(201)

        const cappedRes = await client
          .get(`/api/v1/analytics/overview/organizations/${orgId}`)
          .qs({ tzOffsetMinutes })
          .loginAs(quietMember)
        cappedRes.assertStatus(200)
        const capped = unwrapData<OrganizationOverviewDashboardResponse>(cappedRes.body())

        // Tokens & active members include quietMember (3 active users, quietMember rank 3/3)
        assert.equal(capped.today.activeMemberCount, 3)
        assert.equal(capped.today.totalTokens, 765_000) // 700k + 50k + 15k
        assert.equal(capped.viewerRanking.byTokens.rank, 3)
        assert.equal(capped.viewerRanking.byTokens.activeMemberCount, 3)
        // Duration stats exclude quietMember's durationMs=0 turn (denominator stays 2)
        // and cap owner's 7,200,000 ms turn to 1,800,000 ms: total = 12,000 + 1,800,000 = 1,812,000
        assert.equal(capped.today.activeTurnDurationMemberCount, 2)
        assert.equal(capped.today.totalTurnDurationMs, 1_812_000)
        assert.equal(capped.today.perCapitaAgentDurationMs, 906_000) // 1,812,000 / 2
      } finally {
        await db.from('telemetry_requests').where('device_id', dQuiet.device.id).delete()
        await db.from('telemetry_turns').where('device_id', dQuiet.device.id).delete()
        await db.from('devices').where('id', dQuiet.device.id).delete()
      }
    })
  }
)

test.group(
  'Overview 7-day trend (last7d) & Realtime 30-minute endpoints (PostgreSQL functional)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    const MINUTE_MS = 60_000
    const HOUR_MS = 60 * 60 * 1000
    const DAY_MS = 24 * 60 * 60 * 1000
    let owner: User
    let member: User
    let outsider: User
    let orgId: number
    let ownerDeviceId: string
    let ownerDeviceKey: string
    let memberDeviceId: string
    let memberDeviceKey: string
    let outsiderDeviceId: string
    let outsiderDeviceKey: string

    function formatUtcDateLabel(epochMs: number, tzOffsetMinutes: number): string {
      const shifted = new Date(epochMs + tzOffsetMinutes * 60_000)
      const y = shifted.getUTCFullYear()
      const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
      const d = String(shifted.getUTCDate()).padStart(2, '0')
      return `${y}-${m}-${d}`
    }

    group.setup(async () => {
      owner = await User.create({
        displayName: `Trend Owner ${suffix}`,
        email: `trend-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Trend Member ${suffix}`,
        email: `trend-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-member-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Trend Outsider ${suffix}`,
        email: `trend-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Trend Org ${suffix}`,
        slug: `trend-org-${suffix}`,
      })
      orgId = created.organization.id

      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const dOwner = await deviceService.createDevice(owner.id, {
        name: 'Trend Owner Mac',
        kind: 'mac',
      })
      ownerDeviceId = dOwner.device.id
      ownerDeviceKey = dOwner.deviceKey

      const dMember = await deviceService.createDevice(member.id, {
        name: 'Trend Member Linux',
        kind: 'desktop',
      })
      memberDeviceId = dMember.device.id
      memberDeviceKey = dMember.deviceKey

      const dOutsider = await deviceService.createDevice(outsider.id, {
        name: 'Trend Outsider Box',
        kind: 'server',
      })
      outsiderDeviceId = dOutsider.device.id
      outsiderDeviceKey = dOutsider.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDeviceId, memberDeviceId, outsiderDeviceId],
        userIds: [owner?.id, member?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, outsider]) {
        if (user) {
          await user.delete()
        }
      }
    })

    test('last7d aligns days to local tzOffsetMinutes, avoids multi-model turn double-counting, and compares against previous 7d window', async ({
      client,
      assert,
    }) => {
      const tzPlus8 = 480
      const offsetMs = tzPlus8 * 60_000
      const nowMs = Date.now()
      const todayStartPlus8Ms = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS - offsetMs

      // Event at 02:00 local UTC+8 (18:00 UTC on previous UTC date) 3 days ago:
      // 1 turn with 2 DIFFERENT models (claude-sonnet-4-6 + claude-opus-4-6) + 1h cacheWrite tier
      const multiModelDayStartMs = todayStartPlus8Ms - 3 * DAY_MS
      const multiModelAt = new Date(multiModelDayStartMs + 2 * HOUR_MS).toISOString()
      const multiModelEnd = new Date(multiModelDayStartMs + 2 * HOUR_MS + 5000).toISOString()

      const rMulti = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`tr-s-multi-${suffix}`),
          turnId: wire(`tr-t-multi-${suffix}`),
          harness: 'claude-code',
          projectId: wire('toktaken'),
          status: 'completed',
          startedAt: multiModelAt,
          endedAt: multiModelEnd,
          durationMs: 5000,
          requests: [
            {
              requestId: wire('tr-req-sonnet'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: multiModelAt,
              durationMs: 3000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 100_000,
                cacheWriteTiers: [{ ttlSeconds: 3600, tokens: 50_000 }],
                reasoningTokens: 5_000,
              },
            },
            {
              requestId: wire('tr-req-opus'),
              sequence: 1,
              provider: 'anthropic',
              model: 'claude-opus-4-6',
              type: 'subagent',
              status: 'ok',
              startedAt: new Date(multiModelDayStartMs + 2 * HOUR_MS + 3000).toISOString(),
              durationMs: 2000,
              usage: {
                inputTokens: 40_000,
                outputTokens: 10_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 2_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rMulti.assertStatus(201)

      // Event in previous 7-day window (8 days before todayStartPlus8Ms -> inside [today-13d, today-6d))
      const prev7dAt = new Date(todayStartPlus8Ms - 8 * DAY_MS + 4 * HOUR_MS).toISOString()
      const prev7dEnd = new Date(todayStartPlus8Ms - 8 * DAY_MS + 4 * HOUR_MS + 2000).toISOString()
      const rPrev = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`tr-s-prev-${suffix}`),
          turnId: wire(`tr-t-prev-${suffix}`),
          harness: 'claude-code',
          status: 'completed',
          startedAt: prev7dAt,
          endedAt: prev7dEnd,
          durationMs: 2000,
          requests: [
            {
              requestId: wire('tr-req-prev'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: prev7dAt,
              durationMs: 2000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                cacheReadTokens: 40_000,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rPrev.assertStatus(201)

      // Event older than 14 days (15 days ago -> MUST be excluded from both totals and previousTotals)
      const ancientAt = new Date(todayStartPlus8Ms - 15 * DAY_MS + 4 * HOUR_MS).toISOString()
      const rAncient = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`tr-s-old-${suffix}`),
          turnId: wire(`tr-t-old-${suffix}`),
          harness: 'claude-code',
          status: 'completed',
          startedAt: ancientAt,
          endedAt: ancientAt,
          durationMs: 1000,
          requests: [
            {
              requestId: wire('tr-req-old'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: ancientAt,
              durationMs: 1000,
              usage: {
                inputTokens: 900_000,
                outputTokens: 99_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rAncient.assertStatus(201)

      // Member event 1 day ago (included in organization overview, excluded from owner personal overview)
      const memberDayAt = new Date(todayStartPlus8Ms - 1 * DAY_MS + 3 * HOUR_MS).toISOString()
      const rMember = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${memberDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`tr-s-mem-${suffix}`),
          turnId: wire(`tr-t-mem-${suffix}`),
          harness: 'codex',
          status: 'completed',
          startedAt: memberDayAt,
          endedAt: memberDayAt,
          durationMs: 1000,
          requests: [
            {
              requestId: wire('tr-req-mem'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              status: 'ok',
              startedAt: memberDayAt,
              durationMs: 1000,
              usage: {
                inputTokens: 60_000,
                outputTokens: 20_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rMember.assertStatus(201)

      // Query owner personal overview in UTC+8
      const resPlus8 = await client
        .get('/api/v1/analytics/overview/personal')
        .qs({ tzOffsetMinutes: tzPlus8 })
        .loginAs(owner)
      resPlus8.assertStatus(200)
      const plus8 = unwrapData<PersonalOverviewDashboardResponse>(resPlus8.body())

      assert.lengthOf(plus8.last7d.days, 7)
      const expectedDatePlus8 = formatUtcDateLabel(multiModelDayStartMs, tzPlus8)
      const multiDayPoint = plus8.last7d.days.find((d) => d.date === expectedDatePlus8)
      assert.isDefined(multiDayPoint)
      assert.equal(multiDayPoint!.bucketStart, new Date(multiModelDayStartMs).toISOString())
      assert.equal(multiDayPoint!.totalTokens, 320_000)
      assert.equal(multiDayPoint!.inputTokens, 140_000)
      assert.equal(multiDayPoint!.normalOutputTokens, 23_000)
      assert.equal(multiDayPoint!.reasoningTokens, 7_000)
      assert.equal(multiDayPoint!.cacheReadTokens, 100_000)
      assert.equal(multiDayPoint!.cacheWriteTokens, 50_000)
      // Multi-model single turn MUST report turnCount === 1 (zero double-counting!) and requestCount === 2
      assert.equal(multiDayPoint!.turnCount, 1)
      assert.equal(multiDayPoint!.requestCount, 2)
      // Cost: sonnet ($0.93 incl. 1h TTL cache write) + opus ($0.45) = $1.38
      assert.closeTo(multiDayPoint!.estimatedCostUsd, 1.38, 1e-4)

      assert.equal(plus8.last7d.totals.totalTokens, 320_000)
      assert.closeTo(plus8.last7d.totals.estimatedCostUsd, 1.38, 1e-4)
      assert.equal(plus8.last7d.totals.turnCount, 1)
      assert.equal(plus8.last7d.totals.requestCount, 2)

      assert.equal(plus8.last7d.previousTotals.totalTokens, 160_000)
      assert.closeTo(plus8.last7d.previousTotals.estimatedCostUsd, 0.612, 1e-4)
      assert.equal(plus8.last7d.previousTotals.turnCount, 1)
      assert.equal(plus8.last7d.previousTotals.requestCount, 1)

      assert.equal(plus8.last7d.comparison.totalTokensDeltaRate, 1)
      assert.closeTo(plus8.last7d.comparison.estimatedCostDeltaRate ?? 0, 1.2549, 1e-4)
      assert.equal(plus8.last7d.comparison.turnCountDeltaRate, 0)
      assert.equal(plus8.last7d.comparison.requestCountDeltaRate, 1)

      // Same event queried in UTC-5 lands on the PREVIOUS local calendar date (02:00 UTC+8 = 13:00 prev day UTC-5)
      const tzMinus5 = -300
      const resMinus5 = await client
        .get('/api/v1/analytics/overview/personal')
        .qs({ tzOffsetMinutes: tzMinus5 })
        .loginAs(owner)
      resMinus5.assertStatus(200)
      const minus5 = unwrapData<PersonalOverviewDashboardResponse>(resMinus5.body())
      const expectedDateMinus5 = formatUtcDateLabel(multiModelDayStartMs + 2 * HOUR_MS, tzMinus5)
      assert.notEqual(expectedDateMinus5, expectedDatePlus8)
      const shiftedDayPoint = minus5.last7d.days.find((d) => d.date === expectedDateMinus5)
      assert.isDefined(shiftedDayPoint)
      assert.equal(shiftedDayPoint!.totalTokens, 320_000)
      assert.equal(shiftedDayPoint!.turnCount, 1)

      // Organization overview last7d aggregates owner + member
      const orgRes = await client
        .get(`/api/v1/analytics/overview/organizations/${orgId}`)
        .qs({ tzOffsetMinutes: tzPlus8 })
        .loginAs(member)
      orgRes.assertStatus(200)
      const orgBody = unwrapData<OrganizationOverviewDashboardResponse>(orgRes.body())
      assert.lengthOf(orgBody.last7d.days, 7)
      assert.equal(orgBody.last7d.totals.totalTokens, 400_000)
      assert.equal(orgBody.last7d.totals.turnCount, 2)
      assert.equal(orgBody.last7d.totals.requestCount, 3)
    })

    test('GET /api/v1/analytics/realtime/{personal,organizations/:id} returns 30 zero-filled UTC minutes, excludes stale data, and enforces isolation', async ({
      client,
      assert,
    }) => {
      // Unauthenticated checks
      const unauthPersonal = await client.get('/api/v1/analytics/realtime/personal')
      unauthPersonal.assertStatus(401)
      const unauthOrg = await client.get(`/api/v1/analytics/realtime/organizations/${orgId}`)
      unauthOrg.assertStatus(401)

      const nowMs = Date.now()
      const minute5AgoMs = Math.floor((nowMs - 5 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS
      const minute2AgoMs = Math.floor((nowMs - 2 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS
      const minute35AgoMs = Math.floor((nowMs - 35 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS

      // Owner multi-model turn 5 minutes ago:
      // sonnet: 50k in + 10k out = 60k ($0.15 + $0.15 = $0.30)
      // opus: 20k in + 4k out = 24k ($0.10 + $0.10 = $0.20)
      // combined: 84k tokens, $0.50, 1 turn (NOT 2), 2 requests
      const ownerRecentStart = new Date(minute5AgoMs + 10_000).toISOString()
      const ownerRecentEnd = new Date(minute5AgoMs + 15_000).toISOString()
      const rOwnerRecent = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rt-s-owner-${suffix}`),
          turnId: wire(`rt-t-owner-${suffix}`),
          harness: 'claude-code',
          projectId: wire('toktaken-core'),
          status: 'completed',
          startedAt: ownerRecentStart,
          endedAt: ownerRecentEnd,
          durationMs: 5000,
          requests: [
            {
              requestId: wire('rt-req-owner-1'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: ownerRecentStart,
              durationMs: 2000,
              usage: { inputTokens: 50_000, outputTokens: 10_000 },
            },
            {
              requestId: wire('rt-req-owner-2'),
              sequence: 1,
              provider: 'anthropic',
              model: 'claude-opus-4-6',
              type: 'subagent',
              status: 'ok',
              startedAt: new Date(minute5AgoMs + 12_000).toISOString(),
              durationMs: 3000,
              usage: { inputTokens: 20_000, outputTokens: 4_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rOwnerRecent.assertStatus(201)

      // Owner stale turn 35 minutes ago (MUST be excluded from 30m window!)
      const ownerStaleAt = new Date(minute35AgoMs + 10_000).toISOString()
      const rOwnerStale = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rt-s-stale-${suffix}`),
          turnId: wire(`rt-t-stale-${suffix}`),
          harness: 'claude-code',
          status: 'completed',
          startedAt: ownerStaleAt,
          endedAt: ownerStaleAt,
          durationMs: 1000,
          requests: [
            {
              requestId: wire('rt-req-stale'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: ownerStaleAt,
              durationMs: 1000,
              usage: { inputTokens: 400_000, outputTokens: 100_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rOwnerStale.assertStatus(201)

      // Member turn 2 minutes ago: gpt-5.2-codex 100k in + 20k out = 120k ($0.175 + $0.28 = $0.455)
      const memberRecentAt = new Date(minute2AgoMs + 10_000).toISOString()
      const rMemberRecent = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${memberDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rt-s-mem-${suffix}`),
          turnId: wire(`rt-t-mem-${suffix}`),
          harness: 'codex',
          projectId: wire('agent-sdk'),
          status: 'completed',
          startedAt: memberRecentAt,
          endedAt: memberRecentAt,
          durationMs: 1000,
          requests: [
            {
              requestId: wire('rt-req-mem'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              status: 'ok',
              startedAt: memberRecentAt,
              durationMs: 1000,
              usage: { inputTokens: 100_000, outputTokens: 20_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rMemberRecent.assertStatus(201)

      // Outsider turn 2 minutes ago (700k tokens — MUST NOT leak to owner or org!)
      const outsiderRecentAt = new Date(minute2AgoMs + 15_000).toISOString()
      const rOutsiderRecent = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${outsiderDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rt-s-out-${suffix}`),
          turnId: wire(`rt-t-out-${suffix}`),
          harness: 'codex',
          status: 'completed',
          startedAt: outsiderRecentAt,
          endedAt: outsiderRecentAt,
          durationMs: 1000,
          requests: [
            {
              requestId: wire('rt-req-out'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5.2-codex',
              type: 'main',
              status: 'ok',
              startedAt: outsiderRecentAt,
              durationMs: 1000,
              usage: { inputTokens: 600_000, outputTokens: 100_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      rOutsiderRecent.assertStatus(201)

      // 1. Personal realtime for owner
      const personalRes = await client.get('/api/v1/analytics/realtime/personal').loginAs(owner)
      personalRes.assertStatus(200)
      const personal = unwrapData<OverviewRealtimeResponse>(personalRes.body())

      assert.equal(personal.windowMinutes, 30)
      assert.lengthOf(personal.points, 30)
      for (let i = 1; i < personal.points.length; i++) {
        assert.equal(
          Date.parse(personal.points[i]!.bucketStart) -
            Date.parse(personal.points[i - 1]!.bucketStart),
          MINUTE_MS
        )
      }

      const ownerBucketIso = new Date(minute5AgoMs).toISOString()
      const ownerBucket = personal.points.find((p) => p.bucketStart === ownerBucketIso)
      assert.isDefined(ownerBucket)
      assert.equal(ownerBucket!.totalTokens, 84_000)
      assert.closeTo(ownerBucket!.estimatedCostUsd, 0.5, 1e-4)
      assert.equal(ownerBucket!.turnCount, 0)
      assert.equal(ownerBucket!.requestCount, 2)

      // All other 29 minute buckets are zero-filled
      const nonZeroPersonal = personal.points.filter((p) => p.totalTokens > 0)
      assert.lengthOf(nonZeroPersonal, 1)

      assert.equal(personal.totals.totalTokens, 84_000)
      assert.closeTo(personal.totals.estimatedCostUsd, 0.5, 1e-4)
      assert.equal(personal.totals.turnCount, 0)
      assert.equal(personal.totals.requestCount, 2)

      // Personal realtime rankings include devices + projects (no members)
      assert.isDefined(personal.rankings.devices)
      assert.isUndefined(personal.rankings.members)
      assert.lengthOf(personal.rankings.devices!, 1)
      assert.equal(personal.rankings.devices![0]!.key, ownerDeviceId)
      assert.equal(personal.rankings.devices![0]!.latestTokens, 84_000)
      assert.equal(personal.rankings.devices![0]!.medianTokens, 84_000)
      assert.equal(personal.rankings.devices![0]!.maxTokens, 84_000)
      assert.closeTo(personal.rankings.devices![0]!.latestCostUsd, 0.5, 1e-4)
      assert.lengthOf(personal.rankings.projects!, 1)
      assert.equal(personal.rankings.projects![0]!.key, wire('toktaken-core'))
      assert.equal(personal.rankings.projects![0]!.latestTokens, 84_000)

      // 2. Organization realtime rejects non-member with 404
      const outsiderRes = await client
        .get(`/api/v1/analytics/realtime/organizations/${orgId}`)
        .loginAs(outsider)
      outsiderRes.assertStatus(404)

      // 3. Organization realtime aggregates owner + member and excludes outsider & stale turns
      const orgRes = await client
        .get(`/api/v1/analytics/realtime/organizations/${orgId}`)
        .loginAs(member)
      orgRes.assertStatus(200)
      const orgRealtime = unwrapData<OverviewRealtimeResponse>(orgRes.body())

      assert.equal(orgRealtime.windowMinutes, 30)
      assert.lengthOf(orgRealtime.points, 30)

      const orgOwnerBucket = orgRealtime.points.find((p) => p.bucketStart === ownerBucketIso)
      assert.isDefined(orgOwnerBucket)
      assert.equal(orgOwnerBucket!.totalTokens, 84_000)
      assert.closeTo(orgOwnerBucket!.estimatedCostUsd, 0.5, 1e-4)

      const memberBucketIso = new Date(minute2AgoMs).toISOString()
      const orgMemberBucket = orgRealtime.points.find((p) => p.bucketStart === memberBucketIso)
      assert.isDefined(orgMemberBucket)
      assert.equal(orgMemberBucket!.totalTokens, 120_000)
      assert.closeTo(orgMemberBucket!.estimatedCostUsd, 0.455, 1e-4)
      assert.equal(orgMemberBucket!.turnCount, 0)
      assert.equal(orgMemberBucket!.requestCount, 1)

      assert.equal(orgRealtime.totals.totalTokens, 204_000)
      assert.closeTo(orgRealtime.totals.estimatedCostUsd, 0.955, 1e-4)
      assert.equal(orgRealtime.totals.turnCount, 0)
      assert.equal(orgRealtime.totals.requestCount, 3)

      // Organization realtime rankings contain members only
      assert.isUndefined(orgRealtime.rankings.devices)
      assert.isDefined(orgRealtime.rankings.members)
      assert.lengthOf(orgRealtime.rankings.members!, 2)
      assert.equal(orgRealtime.rankings.members![0]!.key, String(member.id))
      assert.equal(orgRealtime.rankings.members![0]!.latestTokens, 120_000)
      assert.equal(orgRealtime.rankings.members![1]!.key, String(owner.id))
      assert.equal(orgRealtime.rankings.members![1]!.latestTokens, 84_000)
      assert.deepEqual(Object.keys(orgRealtime.rankings), ['members'])
      assert.notInclude(JSON.stringify(orgRealtime), wire('agent-sdk'))
      assert.notInclude(JSON.stringify(orgRealtime), 'toktaken-core')
    })
  }
)

test.group(
  'GET /api/v1/analytics/trend/{personal,organizations/:id} (multi-range trend + previous period)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    let owner: User
    let member: User
    let outsider: User
    let orgId: number
    let ownerDeviceId: string
    let ownerDeviceKey: string
    let memberDeviceId: string
    let memberDeviceKey: string

    group.setup(async () => {
      owner = await User.create({
        displayName: `Trend Owner ${suffix}`,
        email: `trend-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Trend Member ${suffix}`,
        email: `trend-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-member-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Trend Outsider ${suffix}`,
        email: `trend-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `trend-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Trend Team ${suffix}`,
        slug: `trend-team-${suffix}`,
      })
      orgId = created.organization.id
      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const dOwner = await deviceService.createDevice(owner.id, {
        name: 'Trend Owner Mac',
        kind: 'mac',
      })
      ownerDeviceId = dOwner.device.id
      ownerDeviceKey = dOwner.deviceKey

      const dMember = await deviceService.createDevice(member.id, {
        name: 'Trend Member Linux',
        kind: 'desktop',
      })
      memberDeviceId = dMember.device.id
      memberDeviceKey = dMember.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDeviceId, memberDeviceId],
        userIds: [owner?.id, member?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, outsider]) {
        if (user) await user.delete()
      }
    })

    test('returns current and previous-period trend buckets for multiple ranges and enforces org isolation', async ({
      client,
      assert,
    }) => {
      const DAY_MS = 24 * 60 * 60 * 1000
      const nowMs = Date.now()
      const tzOffsetMinutes = 0
      const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS

      // 2 days ago (inside last_7d current period): owner 100k tokens
      const twoDaysAgoAt = new Date(todayStartMs - 2 * DAY_MS + 6 * 3600_000).toISOString()
      // 9 days ago (inside last_7d previous period): owner 50k tokens
      const nineDaysAgoAt = new Date(todayStartMs - 9 * DAY_MS + 6 * 3600_000).toISOString()
      // Yesterday 03:00 UTC (inside yesterday current period): member 60k tokens
      const yesterday3am = new Date(todayStartMs - DAY_MS + 3 * 3600_000).toISOString()
      // Day before yesterday 03:00 UTC (inside yesterday previous period): member 30k tokens
      const twoDaysAgo3am = new Date(todayStartMs - 2 * DAY_MS + 3 * 3600_000).toISOString()

      const ingest = async (key: string, id: string, at: string, inputTokens: number) => {
        const res = await client
          .post('/api/v1/ingest/turns')
          .header('Authorization', `Bearer ${key}`)
          .json({
            identityVersion: 2 as const,
            sessionId: wire(`tr-s-${id}-${suffix}`),
            turnId: wire(`tr-t-${id}-${suffix}`),
            harness: 'claude-code',
            status: 'completed',
            startedAt: at,
            endedAt: at,
            durationMs: 1000,
            requests: [
              {
                requestId: wire(`tr-req-${id}`),
                sequence: 0,
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
                type: 'main',
                status: 'ok',
                startedAt: at,
                durationMs: 1000,
                usage: { inputTokens, outputTokens: 0 },
              },
            ],
          } satisfies TelemetryTurnIngestInput)
        res.assertStatus(201)
      }

      await ingest(ownerDeviceKey, 'cur7', twoDaysAgoAt, 100_000)
      await ingest(ownerDeviceKey, 'prev7', nineDaysAgoAt, 50_000)
      await ingest(memberDeviceKey, 'yest', yesterday3am, 60_000)
      await ingest(memberDeviceKey, 'prevyest', twoDaysAgo3am, 30_000)

      // 1. Personal last_7d (default)
      const res7d = await client
        .get('/api/v1/analytics/trend/personal')
        .qs({ range: 'last_7d', tzOffsetMinutes })
        .loginAs(owner)
      res7d.assertStatus(200)
      const body7d = unwrapData<OverviewTrendResponse>(res7d.body())

      assert.equal(body7d.range, 'last_7d')
      assert.equal(body7d.bucket, '1d')
      assert.lengthOf(body7d.points, 7)
      assert.lengthOf(body7d.previousPoints, 7)
      assert.equal(body7d.totals.totalTokens, 100_000)
      assert.equal(body7d.previousTotals.totalTokens, 50_000)
      assert.closeTo(body7d.comparison.totalTokensDeltaRate!, 1.0, 1e-4)
      assert.equal(
        body7d.points.reduce((sum, p) => sum + p.totalTokens, 0),
        100_000
      )
      assert.equal(
        body7d.previousPoints.reduce((sum, p) => sum + p.totalTokens, 0),
        50_000
      )

      // 2. Organization yesterday (hourly, 24 buckets each, aggregates owner + member)
      const orgYestRes = await client
        .get(`/api/v1/analytics/trend/organizations/${orgId}`)
        .qs({ range: 'yesterday', tzOffsetMinutes })
        .loginAs(member)
      orgYestRes.assertStatus(200)
      const orgYest = unwrapData<OverviewTrendResponse>(orgYestRes.body())

      assert.equal(orgYest.range, 'yesterday')
      assert.equal(orgYest.bucket, '1h')
      assert.lengthOf(orgYest.points, 24)
      assert.lengthOf(orgYest.previousPoints, 24)
      assert.equal(orgYest.points[3]?.totalTokens, 60_000)
      assert.equal(orgYest.previousPoints[3]?.totalTokens, 30_000)
      assert.equal(orgYest.previousPoints[6]?.totalTokens, 100_000)
      assert.equal(orgYest.totals.totalTokens, 60_000)
      assert.equal(orgYest.previousTotals.totalTokens, 130_000)

      // 3. Invalid range rejected with 422 & outsider rejected with 404
      const invalidRes = await client
        .get('/api/v1/analytics/trend/personal?range=invalid_range')
        .loginAs(owner)
      invalidRes.assertStatus(422)

      const outsiderRes = await client
        .get(`/api/v1/analytics/trend/organizations/${orgId}`)
        .qs({ range: 'last_30d' })
        .loginAs(outsider)
      outsiderRes.assertStatus(404)
    })
  }
)

test.group(
  'GET /api/v1/analytics/rankings/{personal,organizations/:id} (Model / Harness / Device & Member)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    let owner: User
    let member: User
    let outsider: User
    let orgId: number
    let ownerDevice1Id: string
    let ownerDevice1Key: string
    let ownerDevice2Id: string
    let ownerDevice2Key: string
    let memberDeviceId: string
    let memberDeviceKey: string

    group.setup(async () => {
      owner = await User.create({
        displayName: `Rank Owner ${suffix}`,
        email: `rank-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: 'https://example.com/avatars/rank-owner.png',
        personalSlug: `rank-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Rank Member ${suffix}`,
        email: `rank-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `rank-member-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Rank Outsider ${suffix}`,
        email: `rank-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `rank-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Rank Org ${suffix}`,
        slug: `rank-org-${suffix}`,
      })
      orgId = created.organization.id
      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const d1 = await deviceService.createDevice(owner.id, {
        name: 'MacBook Studio',
        kind: 'mac',
      })
      ownerDevice1Id = d1.device.id
      ownerDevice1Key = d1.deviceKey

      const d2 = await deviceService.createDevice(owner.id, {
        name: 'Linux Rig',
        kind: 'server',
      })
      ownerDevice2Id = d2.device.id
      ownerDevice2Key = d2.deviceKey

      const dm = await deviceService.createDevice(member.id, {
        name: 'Secret Member Laptop',
        kind: 'mac',
      })
      memberDeviceId = dm.device.id
      memberDeviceKey = dm.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDevice1Id, ownerDevice2Id, memberDeviceId],
        userIds: [owner?.id, member?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, outsider]) {
        if (user) await user.delete()
      }
    })

    test('computes token & USD cost rankings for models, harnesses, devices (personal) and members (org)', async ({
      client,
      assert,
    }) => {
      const DAY_MS = 24 * 60 * 60 * 1000
      const nowMs = Date.now()
      const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS
      const twoDaysAgoAt = new Date(todayStartMs - 2 * DAY_MS + 4 * 3600_000).toISOString()

      // Device 1 (MacBook Studio) + claude-code: 100k input + 20k output on claude-opus-4-6 (high cost, fewer tokens)
      const r1 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rk-s1-${suffix}`),
          turnId: wire(`rk-t1-${suffix}`),
          harness: 'claude-code',
          status: 'completed',
          startedAt: twoDaysAgoAt,
          endedAt: twoDaysAgoAt,
          durationMs: 1200,
          requests: [
            {
              requestId: wire('rk-req-1'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-opus-4-6',
              type: 'main',
              status: 'ok',
              startedAt: twoDaysAgoAt,
              durationMs: 1200,
              usage: { inputTokens: 100_000, outputTokens: 20_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r1.assertStatus(201)

      // Device 2 (Linux Rig) + codex: 400k input + 100k output on gpt-4o-mini (more tokens, much lower cost)
      const r2 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${ownerDevice2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rk-s2-${suffix}`),
          turnId: wire(`rk-t2-${suffix}`),
          harness: 'codex',
          status: 'completed',
          startedAt: twoDaysAgoAt,
          endedAt: twoDaysAgoAt,
          durationMs: 900,
          requests: [
            {
              requestId: wire('rk-req-2'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-4o-mini',
              type: 'main',
              status: 'ok',
              startedAt: twoDaysAgoAt,
              durationMs: 900,
              usage: { inputTokens: 400_000, outputTokens: 100_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r2.assertStatus(201)

      // Member device + cursor: 50k input on claude-sonnet-4-6
      const r3 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${memberDeviceKey}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`rk-s3-${suffix}`),
          turnId: wire(`rk-t3-${suffix}`),
          harness: 'cursor',
          status: 'completed',
          startedAt: twoDaysAgoAt,
          endedAt: twoDaysAgoAt,
          durationMs: 800,
          requests: [
            {
              requestId: wire('rk-req-3'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              status: 'ok',
              startedAt: twoDaysAgoAt,
              durationMs: 800,
              usage: { inputTokens: 50_000, outputTokens: 0 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      r3.assertStatus(201)

      // 1. Personal rankings (last_7d)
      const personalRes = await client
        .get('/api/v1/analytics/rankings/personal')
        .qs({ range: 'last_7d', tzOffsetMinutes: 0 })
        .loginAs(owner)
      personalRes.assertStatus(200)
      const personal = unwrapData<OverviewRankingsResponse>(personalRes.body())

      assert.equal(personal.range, 'last_7d')
      assert.equal(personal.totals.totalTokens, 620_000)
      assert.isAbove(personal.totals.estimatedCostUsd, 0)
      assert.isUndefined(personal.members)

      // Models ordered by totalTokens desc: gpt-4o-mini (500k) > claude-opus-4-6 (120k),
      // while claude-opus-4-6 has strictly higher USD cost!
      assert.lengthOf(personal.models, 2)
      assert.equal(personal.models[0]?.key, 'gpt-4o-mini')
      assert.equal(personal.models[0]?.totalTokens, 500_000)
      assert.equal(personal.models[1]?.key, 'claude-opus-4-6')
      assert.equal(personal.models[1]?.totalTokens, 120_000)
      assert.isAbove(personal.models[1]!.estimatedCostUsd, personal.models[0]!.estimatedCostUsd)

      // Harnesses: codex (500k) > claude-code (120k), cost claude-code > codex
      assert.lengthOf(personal.harnesses, 2)
      assert.equal(personal.harnesses[0]?.key, 'codex')
      assert.equal(personal.harnesses[1]?.key, 'claude-code')
      assert.isAbove(
        personal.harnesses[1]!.estimatedCostUsd,
        personal.harnesses[0]!.estimatedCostUsd
      )

      // Devices: Linux Rig (500k) > MacBook Studio (120k), cost MacBook Studio > Linux Rig
      assert.isDefined(personal.devices)
      assert.lengthOf(personal.devices!, 2)
      assert.equal(personal.devices![0]?.label, 'Linux Rig')
      assert.equal(personal.devices![1]?.label, 'MacBook Studio')
      assert.isAbove(personal.devices![1]!.estimatedCostUsd, personal.devices![0]!.estimatedCostUsd)
      assert.isUndefined(personal.devices![0]?.avatarUrl)
      assert.isUndefined(personal.devices![0]?.initials)

      // 2. Organization rankings: aggregates owner + member, exposes members with avatarUrl/initials, omits devices
      const orgRes = await client
        .get(`/api/v1/analytics/rankings/organizations/${orgId}`)
        .qs({ range: 'last_7d', tzOffsetMinutes: 0 })
        .loginAs(member)
      orgRes.assertStatus(200)
      const org = unwrapData<OverviewRankingsResponse>(orgRes.body())

      assert.equal(org.totals.totalTokens, 670_000)
      assert.isUndefined(org.devices)
      assert.isDefined(org.members)
      assert.lengthOf(org.members!, 2)
      assert.equal(org.members![0]?.label, owner.displayName)
      assert.equal(org.members![0]?.totalTokens, 620_000)
      assert.equal(org.members![0]?.avatarUrl, 'https://example.com/avatars/rank-owner.png')
      assert.equal(org.members![0]?.initials, owner.initials)
      assert.equal(org.members![1]?.label, member.displayName)
      assert.equal(org.members![1]?.totalTokens, 50_000)
      assert.isNull(org.members![1]?.avatarUrl)
      assert.equal(org.members![1]?.initials, member.initials)
      assert.lengthOf(org.harnesses, 3)

      // 3. Outsider blocked with 404
      const outsiderRes = await client
        .get(`/api/v1/analytics/rankings/organizations/${orgId}`)
        .qs({ range: 'last_7d' })
        .loginAs(outsider)
      outsiderRes.assertStatus(404)
    })
  }
)

test.group(
  'GET /api/v1/analytics/heatmap/{personal,organizations/:id} (Trailing 365-day activity)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    let owner: User
    let member: User
    let outsider: User
    let orgId: number
    let ownerDeviceId: string
    let ownerDeviceKey: string
    let memberDeviceId: string
    let memberDeviceKey: string

    group.setup(async () => {
      owner = await User.create({
        displayName: `Heatmap Owner ${suffix}`,
        email: `hm-owner-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `hm-owner-${suffix}`,
      })
      member = await User.create({
        displayName: `Heatmap Member ${suffix}`,
        email: `hm-member-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `hm-member-${suffix}`,
      })
      outsider = await User.create({
        displayName: `Heatmap Outsider ${suffix}`,
        email: `hm-outsider-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `hm-outsider-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const created = await orgService.createOrganization(owner.id, {
        name: `Heatmap Org ${suffix}`,
        slug: `hm-org-${suffix}`,
      })
      orgId = created.organization.id
      await OrganizationMember.create({
        organizationId: orgId,
        userId: member.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)
      const dOwner = await deviceService.createDevice(owner.id, {
        name: 'Heatmap Mac',
        kind: 'mac',
      })
      ownerDeviceId = dOwner.device.id
      ownerDeviceKey = dOwner.deviceKey

      const dMember = await deviceService.createDevice(member.id, {
        name: 'Heatmap Server',
        kind: 'server',
      })
      memberDeviceId = dMember.device.id
      memberDeviceKey = dMember.deviceKey
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: [ownerDeviceId, memberDeviceId],
        userIds: [owner?.id, member?.id, outsider?.id],
      })
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      for (const user of [owner, member, outsider]) {
        if (user) await user.delete()
      }
    })

    test('returns 365 zero-filled days with activeDays, streaks, org aggregation, and blocks outsiders', async ({
      client,
      assert,
    }) => {
      const DAY_MS = 24 * 60 * 60 * 1000
      const nowMs = Date.now()
      const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS
      const ingestAt = async (
        deviceKey: string,
        turnKey: string,
        daysAgo: number,
        inputTokens: number
      ) => {
        const at = new Date(todayStartMs - daysAgo * DAY_MS + 1000).toISOString()
        const res = await client
          .post('/api/v1/ingest/turns')
          .header('Authorization', `Bearer ${deviceKey}`)
          .json({
            identityVersion: 2 as const,
            sessionId: wire(`hm-sess-${turnKey}-${suffix}`),
            turnId: wire(`hm-turn-${turnKey}-${suffix}`),
            harness: 'claude-code',
            status: 'completed',
            startedAt: at,
            endedAt: at,
            durationMs: 1000,
            requests: [
              {
                requestId: wire(`hm-req-${turnKey}`),
                sequence: 0,
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
                type: 'main',
                status: 'ok',
                startedAt: at,
                durationMs: 1000,
                usage: { inputTokens, outputTokens: 10_000 },
              },
            ],
          } satisfies TelemetryTurnIngestInput)
        res.assertStatus(201)
      }

      // Owner: 3-day historical streak (20, 19, 18 days ago) + 2-day current streak (1, 0 days ago)
      await ingestAt(ownerDeviceKey, 'o-20', 20, 40_000)
      await ingestAt(ownerDeviceKey, 'o-19', 19, 90_000)
      await ingestAt(ownerDeviceKey, 'o-18', 18, 50_000)
      await ingestAt(ownerDeviceKey, 'o-1', 1, 70_000)
      await ingestAt(ownerDeviceKey, 'o-0', 0, 110_000)
      // Out-of-window (370 days ago) MUST be excluded
      await ingestAt(ownerDeviceKey, 'o-370', 370, 500_000)

      // Member: active 2 days ago — bridges owner's current streak to 3 days in Org view!
      await ingestAt(memberDeviceKey, 'm-2', 2, 60_000)

      // 1. Personal heatmap (owner)
      const personalRes = await client
        .get('/api/v1/analytics/heatmap/personal')
        .qs({ tzOffsetMinutes: 0 })
        .loginAs(owner)
      personalRes.assertStatus(200)
      const personal = unwrapData<OverviewHeatmapResponse>(personalRes.body())

      assert.lengthOf(personal.days, 365)
      assert.equal(personal.summary.activeDays, 5)
      assert.equal(personal.summary.longestStreakDays, 3)
      assert.equal(personal.summary.currentStreakDays, 2)
      assert.equal(personal.summary.totalTokens, 410_000)
      assert.equal(personal.summary.maxDailyTokens, 120_000)
      assert.isAbove(personal.summary.estimatedCostUsd, 0)
      assert.equal(personal.days[364]?.totalTokens, 120_000)
      assert.equal(personal.days[363]?.totalTokens, 80_000)
      assert.equal(personal.days[362]?.totalTokens, 0)

      // 2. Organization heatmap (owner + member combined)
      const orgRes = await client
        .get(`/api/v1/analytics/heatmap/organizations/${orgId}`)
        .qs({ tzOffsetMinutes: 0 })
        .loginAs(member)
      orgRes.assertStatus(200)
      const org = unwrapData<OverviewHeatmapResponse>(orgRes.body())

      assert.lengthOf(org.days, 365)
      assert.equal(org.summary.activeDays, 6)
      assert.equal(org.summary.longestStreakDays, 3)
      assert.equal(org.summary.currentStreakDays, 3)
      assert.equal(org.summary.totalTokens, 480_000)
      assert.equal(org.days[362]?.totalTokens, 70_000)

      // 3. Outsider blocked with 404
      const outsiderRes = await client
        .get(`/api/v1/analytics/heatmap/organizations/${orgId}`)
        .qs({ tzOffsetMinutes: 0 })
        .loginAs(outsider)
      outsiderRes.assertStatus(404)
    })
  }
)

test.group('GET /api/v1/analytics/models-tools/personal (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  let owner: User
  let otherUser: User
  let ownerDeviceId: string
  let ownerDeviceKey: string
  let otherDeviceId: string
  let otherDeviceKey: string

  group.setup(async () => {
    owner = await User.create({
      displayName: `MT Owner ${suffix}`,
      email: `mt-owner-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `mt-owner-${suffix}`,
    })
    otherUser = await User.create({
      displayName: `MT Other ${suffix}`,
      email: `mt-other-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `mt-other-${suffix}`,
    })

    const deviceService = await app.container.make(DeviceService)
    const ownerDev = await deviceService.createDevice(owner.id, {
      name: 'MT MacBook',
      kind: 'mac',
    })
    ownerDeviceId = ownerDev.device.id
    ownerDeviceKey = ownerDev.deviceKey

    const otherDev = await deviceService.createDevice(otherUser.id, {
      name: 'MT Other Box',
      kind: 'desktop',
    })
    otherDeviceId = otherDev.device.id
    otherDeviceKey = otherDev.deviceKey
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: [ownerDeviceId, otherDeviceId],
      userIds: [owner?.id, otherUser?.id],
    })
    for (const user of [owner, otherUser]) {
      if (user) await user.delete()
    }
  })

  test('computes model speed, capped turn duration, cache hit rate, reasoning efforts, filters, and isolation', async ({
    client,
    assert,
  }) => {
    const unauthRes = await client.get('/api/v1/analytics/models-tools/personal')
    unauthRes.assertStatus(401)

    const nowIso = new Date().toISOString()

    // Turn 1: antigravity-cli + gemini-4-neon (high) — reliable 10s request producing 1000 output tokens => 100 tok/s
    const res1 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`mt-sess-1-${suffix}`),
        turnId: wire(`mt-turn-1-${suffix}`),
        harness: 'antigravity-cli',
        status: 'completed',
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 20_000,
        requests: [
          {
            requestId: wire(`mt-req-1-${suffix}`),
            sequence: 0,
            provider: 'google',
            model: 'gemini-4-neon',
            type: 'main',
            reasoningEffort: 'high',
            status: 'ok',
            startedAt: nowIso,
            ttftMs: 500,
            durationMs: 10_000,
            usage: {
              inputTokens: 20_000,
              cacheReadTokens: 80_000,
              outputTokens: 1_000,
              reasoningTokens: 400,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    res1.assertStatus(201)

    // Turn 2: antigravity-cli + gemini-4-neon (high) — durationMs = 0 (unreliable historical backfill) MUST be excluded from speed & avgTurnDurationMs!
    const res2 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`mt-sess-2-${suffix}`),
        turnId: wire(`mt-turn-2-${suffix}`),
        harness: 'antigravity-cli',
        status: 'completed',
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 0,
        requests: [
          {
            requestId: wire(`mt-req-2-${suffix}`),
            sequence: 0,
            provider: 'google',
            model: 'gemini-4-neon',
            type: 'main',
            reasoningEffort: 'high',
            status: 'ok',
            startedAt: nowIso,
            durationMs: 0,
            usage: {
              inputTokens: 10_000,
              cacheReadTokens: 40_000,
              outputTokens: 5_000,
              reasoningTokens: 2_000,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    res2.assertStatus(201)

    // Turn 3: claude-code + claude-opus-4-6 (medium) — outlier 2h turn duration capped at 30m (1_800_000ms), 500 output tokens in 10s => 50 tok/s
    const res3 = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`mt-sess-3-${suffix}`),
        turnId: wire(`mt-turn-3-${suffix}`),
        harness: 'claude-code',
        status: 'completed',
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 7_200_000,
        requests: [
          {
            requestId: wire(`mt-req-3-${suffix}`),
            sequence: 0,
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            type: 'main',
            reasoningEffort: 'medium',
            status: 'ok',
            startedAt: nowIso,
            ttftMs: 800,
            durationMs: 10_000,
            usage: {
              inputTokens: 25_000,
              cacheReadTokens: 25_000,
              outputTokens: 500,
              reasoningTokens: 100,
            },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    res3.assertStatus(201)

    // Other user's data MUST NOT leak into owner's personal view
    const resOther = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${otherDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`mt-sess-other-${suffix}`),
        turnId: wire(`mt-turn-other-${suffix}`),
        harness: 'other-harness',
        status: 'completed',
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs: 5_000,
        requests: [
          {
            requestId: wire(`mt-req-other-${suffix}`),
            sequence: 0,
            provider: 'openai',
            model: 'gpt-5',
            type: 'main',
            status: 'ok',
            startedAt: nowIso,
            durationMs: 5_000,
            usage: { inputTokens: 900_000, outputTokens: 100_000 },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    resOther.assertStatus(201)

    const res = await client
      .get('/api/v1/analytics/models-tools/personal')
      .qs({ range: 'last_7d', tzOffsetMinutes: 0 })
      .loginAs(owner)
    res.assertStatus(200)
    const data = unwrapData<PersonalModelsToolsResponse>(res.body())

    assert.equal(data.range, 'last_7d')
    assert.deepEqual(data.filterOptions.harnesses, ['antigravity-cli', 'claude-code'])
    assert.deepEqual(data.filterOptions.models, ['claude-opus-4-6', 'gemini-4-neon'])
    assert.equal(data.topModel?.key, 'gemini-4-neon')
    assert.equal(data.topHarness?.key, 'antigravity-cli')

    // Weighted speed: (1000 + 500) output tokens / (10s + 10s) = 75 tok/s (Turn 2 with durationMs=0 excluded!)
    assert.equal(data.summary.outputTokensPerSec, 75)
    // Capped avg turn duration: (20_000 + 1_800_000) / 2 = 910_000 ms (Turn 2 with durationMs=0 excluded!)
    assert.equal(data.summary.avgTurnDurationMs, 910_000)

    const gemini = data.models.find((m) => m.key === 'gemini-4-neon')!
    assert.equal(gemini.outputTokensPerSec, 100)
    assert.equal(gemini.avgTurnDurationMs, 20_000)
    assert.closeTo(gemini.cacheHitRate, 0.8, 0.0001)
    assert.equal(gemini.primaryReasoningEffort, 'high')

    const opus = data.models.find((m) => m.key === 'claude-opus-4-6')!
    assert.equal(opus.outputTokensPerSec, 50)
    assert.equal(opus.avgTurnDurationMs, 1_800_000)
    assert.closeTo(opus.cacheHitRate, 0.5, 0.0001)
    assert.equal(opus.primaryReasoningEffort, 'medium')

    // (Harness × Model) scatter points carry additive totalDurationMs (excluding durationMs=0) and capped pair avgTurnDurationMs
    assert.lengthOf(data.harnessModels, 2)
    const agyGemini = data.harnessModels.find((p) => p.key === 'antigravity-cli::gemini-4-neon')!
    assert.equal(agyGemini.harness, 'antigravity-cli')
    assert.equal(agyGemini.model, 'gemini-4-neon')
    assert.equal(agyGemini.totalDurationMs, 10_000) // Turn 1 (10s) + Turn 2 (0ms excluded)
    assert.equal(agyGemini.avgTurnDurationMs, 20_000)
    assert.equal(agyGemini.outputTokensPerSec, 100)
    assert.closeTo(agyGemini.cacheHitRate, 0.8, 0.0001)

    const ccOpus = data.harnessModels.find((p) => p.key === 'claude-code::claude-opus-4-6')!
    assert.equal(ccOpus.totalDurationMs, 10_000)
    assert.equal(ccOpus.avgTurnDurationMs, 1_800_000) // 2h capped to 30m
    assert.equal(ccOpus.outputTokensPerSec, 50)
    assert.isAbove(ccOpus.estimatedCostUsd, 0)

    // Harness filter isolates only claude-code while preserving full filterOptions
    const filteredRes = await client
      .get('/api/v1/analytics/models-tools/personal')
      .qs({ range: 'last_7d', tzOffsetMinutes: 0, harness: 'claude-code' })
      .loginAs(owner)
    filteredRes.assertStatus(200)
    const filtered = unwrapData<PersonalModelsToolsResponse>(filteredRes.body())
    assert.equal(filtered.filters.harness, 'claude-code')
    assert.lengthOf(filtered.models, 1)
    assert.equal(filtered.models[0]?.key, 'claude-opus-4-6')
    assert.lengthOf(filtered.harnessModels, 1)
    assert.equal(filtered.harnessModels[0]?.key, 'claude-code::claude-opus-4-6')
    assert.deepEqual(filtered.filterOptions.harnesses, ['antigravity-cli', 'claude-code'])
  })
})
