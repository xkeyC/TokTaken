import { wire } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type {
  OrganizationLeaderboardResponse,
  OrganizationOverviewDashboardResponse,
  OverviewHeatmapResponse,
  OverviewRankingsResponse,
  PersonalModelsToolsResponse,
  PersonalOverviewDashboardResponse,
  TelemetryBreakdownQuery,
  TelemetrySummaryQuery,
  TelemetryTimeRange,
  TelemetryTimeSeriesQuery,
  TelemetryTurnIngestInput,
} from '@toktaken/shared'
import telemetryConfig from '#config/telemetry'
import Organization from '#models/organization'
import OrganizationMember from '#models/organization_member'
import User from '#models/user'
import DeviceService from '#services/device_service'
import OrganizationService from '#services/organization_service'
import { planRollupWindows } from '#telemetry/drivers/postgres/postgres_rollup_query_router'
import {
  DAY_MS,
  HOUR_MS,
  floorToUtcHourIso,
} from '#telemetry/drivers/postgres/postgres_rollup_recomputer'
import PostgresTelemetryStore from '#telemetry/drivers/postgres/postgres_telemetry_store'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

test.group(
  'PostgreSQL Multi-Resolution & Dirty-Aware Rollup Query Router (functional)',
  (group) => {
    const suffix = randomUUID().slice(0, 8)
    const createdDeviceIds: string[] = []

    let rollupStore: PostgresTelemetryStore
    let rawStore: PostgresTelemetryStore

    let userA: User
    let userB: User
    let orgId: number
    let deviceA1Id: string
    let deviceA1Key: string
    let deviceA2Id: string
    let deviceA2Key: string
    let deviceB1Id: string
    let deviceB1Key: string

    group.setup(async () => {
      rollupStore = new PostgresTelemetryStore({
        ...telemetryConfig.drivers.postgres,
        enableRollupReads: true,
      })
      rawStore = new PostgresTelemetryStore({
        ...telemetryConfig.drivers.postgres,
        enableRollupReads: false,
      })

      userA = await User.create({
        displayName: `Router User A ${suffix}`,
        email: `router-a-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `router-a-${suffix}`,
      })

      userB = await User.create({
        displayName: `Router User B ${suffix}`,
        email: `router-b-${suffix}@toktaken.test`,
        phoneNumber: null,
        avatarUrl: null,
        personalSlug: `router-b-${suffix}`,
      })

      const orgService = await app.container.make(OrganizationService)
      const createdOrg = await orgService.createOrganization(userA.id, {
        name: `Router Org ${suffix}`,
        slug: `router-org-${suffix}`,
      })
      orgId = createdOrg.organization.id

      await OrganizationMember.create({
        organizationId: orgId,
        userId: userB.id,
        role: 'member',
      })

      const deviceService = await app.container.make(DeviceService)

      const dA1 = await deviceService.createDevice(userA.id, {
        name: 'Router MacBook A1',
        kind: 'mac',
      })
      deviceA1Id = dA1.device.id
      deviceA1Key = dA1.deviceKey
      createdDeviceIds.push(deviceA1Id)

      const dA2 = await deviceService.createDevice(userA.id, {
        name: 'Router Workstation A2',
        kind: 'desktop',
      })
      deviceA2Id = dA2.device.id
      deviceA2Key = dA2.deviceKey
      createdDeviceIds.push(deviceA2Id)

      const dB1 = await deviceService.createDevice(userB.id, {
        name: 'Router Server B1',
        kind: 'server',
      })
      deviceB1Id = dB1.device.id
      deviceB1Key = dB1.deviceKey
      createdDeviceIds.push(deviceB1Id)
    })

    group.each.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: createdDeviceIds,
        userIds: [userA?.id, userB?.id],
      })
    })

    group.teardown(async () => {
      await cleanupTelemetryForTest({
        deviceIds: createdDeviceIds,
        userIds: [userA?.id, userB?.id],
      })
      if (createdDeviceIds.length > 0) {
        await db.from('devices').whereIn('id', createdDeviceIds).delete()
      }
      if (orgId) {
        await Organization.query().where('id', orgId).delete()
      }
      if (userA) await userA.delete()
      if (userB) await userB.delete()
    })

    test('trusted work survives raw, dirty, hourly, daily and backfilled reads without diluting averages', async ({
      client,
      assert,
    }) => {
      const timeRange = { from: '2026-04-03T00:00:00Z', to: '2026-04-04T00:00:00Z' }
      const filters = { ownerUserIds: [userA.id] }
      const turns = (
        ['native', 'derived', undefined, 'estimated', 'unknown', 'unknown'] as const
      ).map((durationSource, i) => ({
        identityVersion: 2 as const,
        sessionId: wire('duration'),
        turnId: wire(String(i)),
        harness: 'test',
        startedAt: '2026-04-03T08:00:00Z',
        endedAt: '2026-04-03T08:40:00Z',
        durationSource,
        durationMs: i === 5 ? 0 : 2_400_000,
        requests: [
          {
            requestId: wire('fixture-5117' + i),
            model: 'gpt-5',
            type: 'main' as const,
            durationMs: i === 5 ? 0 : 1000,
            usage: { inputTokens: 1000, outputTokens: 1000 },
          },
        ],
      }))
      const response = await client
        .post('/api/v1/ingest/turns/batch')
        .header('Authorization', `Bearer ${deviceA1Key}`)
        .json({ turns })
      response.assertStatus(201)
      const query = { filters, timeRange, maxTurnDurationMs: 1_800_000, includeTurnDuration: true }
      const verify = async (store: PostgresTelemetryStore) => {
        const summary = await store.querySummary(query)
        assert.equal(summary.totalTurnDurationMs, 10_200_000)
        assert.equal(summary.avgTurnDurationMs, 2_040_000)
        assert.equal(summary.activeTurnDurationUserCount, 1)
        assert.equal(summary.turnCount, 6)
        assert.equal(summary.totalTokens, 12000)
        assert.isAbove(summary.totalCostUsd, 0)
        assert.equal(summary.avgLatencyMs, 1000)
        assert.equal(summary.outputTokensPerSec, 1000)
        for (const dimension of ['harness', 'model'] as const) {
          const [row] = await store.queryBreakdown({ ...query, dimension })
          assert.equal(row?.avgTurnDurationMs, 2_040_000)
        }
        for (const bucket of ['1h', '1d'] as const) {
          const [point] = await store.queryTimeSeries({ ...query, bucket })
          assert.equal(point?.totalTurnDurationMs, 10_200_000)
          assert.equal(point?.validTurnDurationCount, 5)
        }
        const custom = await store.querySummary({ ...query, maxTurnDurationMs: 60_000 })
        assert.equal(custom.totalTurnDurationMs, 4_980_000)
        const raw = await store.querySummary({ filters, timeRange })
        assert.equal(raw.totalTurnDurationMs, 12_000_000)
      }
      await verify(rawStore)
      await verify(rollupStore)
      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      await verify(rollupStore)
      await rollupStore.backfillRollups({ ownerUserId: userA.id, ...timeRange })
      await verify(rollupStore)
      const rows = await rollupStore.queryRecentTurns({ filters, timeRange })
      assert.equal(rows.find((row) => row.turnId === wire('1'))?.durationSource, 'derived')
      assert.isNull(rows.find((row) => row.turnId === wire('2'))?.durationSource)
    })

    test('keeps a turn-only completion bucket when request and turn end on different days', async ({
      client,
      assert,
    }) => {
      const start = '2026-03-01T23:50:00Z'
      const res = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceA1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire('cross-day'),
          turnId: wire('long'),
          harness: 'test',
          startedAt: start,
          endedAt: '2026-03-02T05:00:00Z',
          durationSource: 'derived',
          durationMs: 2400000,
          requests: [
            {
              requestId: wire('fixture-8029'),
              model: 'gpt-5',
              type: 'main',
              startedAt: start,
              durationMs: 500,
              usage: { inputTokens: 10, outputTokens: 2 },
            },
          ],
        })
      res.assertStatus(201)
      const query = {
        filters: { ownerUserIds: [userA.id] },
        timeRange: { from: '2026-03-02T00:00:00Z', to: '2026-03-03T00:00:00Z' },
        maxTurnDurationMs: 1800000,
        includeTurnDuration: true,
      }
      const verify = async (store: PostgresTelemetryStore) => {
        const summary = await store.querySummary(query)
        assert.equal(summary.turnCount, 1)
        assert.equal(summary.totalTurnDurationMs, 2400000)
        assert.equal(summary.requestCount, 0)
        for (const dimension of ['ownerUserId', 'model'] as const) {
          const rows = await store.queryTimeSeries({ ...query, bucket: '1h', groupBy: [dimension] })
          assert.lengthOf(rows, 1)
          assert.equal(rows[0]?.bucketStart, '2026-03-02T05:00:00.000Z')
          assert.equal(rows[0]?.totalTurnDurationMs, 2400000)
          assert.equal(rows[0]?.validTurnDurationCount, 1)
          assert.equal(rows[0]?.turnCount, 1)
          assert.equal(rows[0]?.requestCount, 0)
          assert.equal(rows[0]?.totalTokens, 0)

          // Even when includeTurnDuration is false, turn-only completion buckets MUST still appear
          // with turnCount=1 so cross-day turns never vanish or diverge between raw & rollup reads.
          const rowsNoDuration = await store.queryTimeSeries({
            filters: query.filters,
            timeRange: query.timeRange,
            bucket: '1h',
            groupBy: [dimension],
            includeTurnDuration: false,
          })
          assert.lengthOf(rowsNoDuration, 1)
          assert.equal(rowsNoDuration[0]?.bucketStart, '2026-03-02T05:00:00.000Z')
          assert.equal(rowsNoDuration[0]?.turnCount, 1)
          assert.equal(rowsNoDuration[0]?.requestCount, 0)
          assert.isUndefined(rowsNoDuration[0]?.totalTurnDurationMs)
        }
      }
      await verify(rawStore)
      await verify(rollupStore)
      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      await verify(rollupStore)
    })

    test('0. planRollupWindows partitions sub-hour edges, clean 1d UTC days, partial 1h edges, and dirty hours with zero gaps or overlaps', ({
      assert,
    }) => {
      const fromMs = Date.parse('2026-11-10T15:30:00.000Z')
      const toMs = Date.parse('2026-11-14T07:20:00.000Z')
      // Dirty hour inside 2026-11-12 (splits 2026-11-12 out of 1d into 1h + raw) and adjacent to trailing sub-hour on 2026-11-14
      const dirtyHoursMs = new Set<number>([
        Date.parse('2026-11-12T10:00:00.000Z'),
        Date.parse('2026-11-14T06:00:00.000Z'),
      ])

      const planWith1d = planRollupWindows({
        fromMs,
        toMs,
        dirtyHoursMs,
        allowDay1dRollups: true,
      })

      // Only 2026-11-11 and 2026-11-13 are full clean UTC days
      assert.deepEqual(planWith1d.day1dSpans, [
        { fromIso: '2026-11-11T00:00:00.000Z', toIso: '2026-11-12T00:00:00.000Z' },
        { fromIso: '2026-11-13T00:00:00.000Z', toIso: '2026-11-14T00:00:00.000Z' },
      ])
      // Clean 1h spans: 11-10 16:00..24:00, 11-12 00:00..10:00, 11-12 11:00..24:00, 11-14 00:00..06:00
      assert.deepEqual(planWith1d.hour1hSpans, [
        { fromIso: '2026-11-10T16:00:00.000Z', toIso: '2026-11-11T00:00:00.000Z' },
        { fromIso: '2026-11-12T00:00:00.000Z', toIso: '2026-11-12T10:00:00.000Z' },
        { fromIso: '2026-11-12T11:00:00.000Z', toIso: '2026-11-13T00:00:00.000Z' },
        { fromIso: '2026-11-14T00:00:00.000Z', toIso: '2026-11-14T06:00:00.000Z' },
      ])
      // Raw spans: leading sub-hour 11-10 15:30..16:00, dirty 11-12 10:00..11:00, and coalesced dirty 06:00..07:00 + trailing 07:00..07:20!
      assert.deepEqual(planWith1d.rawSpans, [
        { fromIso: '2026-11-10T15:30:00.000Z', toIso: '2026-11-10T16:00:00.000Z' },
        { fromIso: '2026-11-12T10:00:00.000Z', toIso: '2026-11-12T11:00:00.000Z' },
        { fromIso: '2026-11-14T06:00:00.000Z', toIso: '2026-11-14T07:20:00.000Z' },
      ])

      // Total covered duration across all disjoint spans MUST equal toMs - fromMs
      const allSpans = [...planWith1d.day1dSpans, ...planWith1d.hour1hSpans, ...planWith1d.rawSpans]
        .map((s) => ({ start: Date.parse(s.fromIso), end: Date.parse(s.toIso) }))
        .sort((a, b) => a.start - b.start)
      assert.equal(allSpans[0]?.start, fromMs)
      assert.equal(allSpans[allSpans.length - 1]?.end, toMs)
      for (let i = 1; i < allSpans.length; i++) {
        assert.equal(allSpans[i]?.start, allSpans[i - 1]?.end)
      }

      // When allowDay1dRollups is false (e.g. 1h / 6h / non-UTC 1d), day1dSpans is empty and clean hours coalesce across days
      const planHourlyOnly = planRollupWindows({
        fromMs,
        toMs,
        dirtyHoursMs,
        allowDay1dRollups: false,
      })
      assert.lengthOf(planHourlyOnly.day1dSpans, 0)
      assert.deepEqual(planHourlyOnly.hour1hSpans, [
        { fromIso: '2026-11-10T16:00:00.000Z', toIso: '2026-11-12T10:00:00.000Z' },
        { fromIso: '2026-11-12T11:00:00.000Z', toIso: '2026-11-14T06:00:00.000Z' },
      ])

      // Sub-hour-only window falls directly into a single rawSpan
      const subHourPlan = planRollupWindows({
        fromMs: Date.parse('2026-11-10T10:15:00.000Z'),
        toMs: Date.parse('2026-11-10T10:45:00.000Z'),
        dirtyHoursMs: new Set(),
        allowDay1dRollups: true,
      })
      assert.lengthOf(subHourPlan.day1dSpans, 0)
      assert.lengthOf(subHourPlan.hour1hSpans, 0)
      assert.deepEqual(subHourPlan.rawSpans, [
        { fromIso: '2026-11-10T10:15:00.000Z', toIso: '2026-11-10T10:45:00.000Z' },
      ])
    })

    test('1. achieves 100% parity between rollupStore and rawStore across multi-day, UTC+8 boundaries, sub-hour edges, and dirty-aware hybrid reads', async ({
      client,
      assert,
    }) => {
      const nowMs = Date.now()
      const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
      const utcTodayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS

      // Historical timestamps spanning 10d ago, 3d ago, and yesterday (including 15:20Z vs 16:15Z crossing UTC+8 local midnight!)
      const d10BeforeUtc8Midnight = new Date(
        utcTodayStartMs - 10 * DAY_MS + 15 * HOUR_MS + 20 * 60_000
      ).toISOString()
      const d10AfterUtc8Midnight = new Date(
        utcTodayStartMs - 10 * DAY_MS + 16 * HOUR_MS + 15 * 60_000
      ).toISOString()
      const d3ZeroDurationAt = new Date(
        utcTodayStartMs - 3 * DAY_MS + 9 * HOUR_MS + 10 * 60_000
      ).toISOString()
      const d3UserBErrorAt = new Date(
        utcTodayStartMs - 3 * DAY_MS + 16 * HOUR_MS + 40 * 60_000
      ).toISOString()
      const d1IntraTurnDedupAt = new Date(
        utcTodayStartMs - 1 * DAY_MS + 11 * HOUR_MS + 25 * 60_000
      ).toISOString()

      // Batch 1 on Device A1:
      // - 10d ago (15:20Z): multi-model turn (claude-sonnet-4-6 main + claude-haiku-4-5 subagent, 5m + 1h cacheWriteTiers)
      // - 3d ago (09:10Z): historical backfill turn with durationMs = 0 (unreliable duration excluded from averages/denominators)
      // - 1d ago (11:25Z): turn calling claude-sonnet-4-6 TWICE with different reasoningEfforts ('high' & 'low')
      const resA1 = await client
        .post('/api/v1/ingest/turns/batch')
        .header('Authorization', `Bearer ${deviceA1Key}`)
        .json({
          turns: [
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-r1-a1-${suffix}`),
              turnId: wire('turn-d10-multimodel'),
              harness: 'claude-code',
              projectId: wire('toktaken-core'),
              status: 'completed',
              startedAt: new Date(Date.parse(d10BeforeUtc8Midnight) - 12_000).toISOString(),
              endedAt: d10BeforeUtc8Midnight,
              durationMs: 12_000,
              requests: [
                {
                  requestId: wire('req-d10-sonnet'),
                  sequence: 0,
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'high',
                  status: 'ok',
                  startedAt: new Date(Date.parse(d10BeforeUtc8Midnight) - 12_000).toISOString(),
                  ttftMs: 320,
                  durationMs: 8_000,
                  usage: {
                    inputTokens: 5_000,
                    outputTokens: 1_200,
                    cacheReadTokens: 20_000,
                    cacheWriteTiers: [
                      { ttlSeconds: 300, tokens: 4_000 },
                      { ttlSeconds: 3600, tokens: 2_000 },
                    ],
                    reasoningTokens: 400,
                  },
                },
                {
                  requestId: wire('req-d10-haiku'),
                  sequence: 1,
                  provider: 'anthropic',
                  model: 'claude-haiku-4-5',
                  type: 'subagent',
                  reasoningEffort: 'low',
                  status: 'ok',
                  startedAt: new Date(Date.parse(d10BeforeUtc8Midnight) - 4_000).toISOString(),
                  ttftMs: 140,
                  durationMs: 4_000,
                  usage: {
                    inputTokens: 3_000,
                    outputTokens: 600,
                    cacheReadTokens: 5_000,
                    cacheWriteTokens: 0,
                    reasoningTokens: 0,
                  },
                },
              ],
            },
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-r1-a1-${suffix}`),
              turnId: wire('turn-d3-zero-dur'),
              harness: 'antigravity',
              projectId: wire('toktaken-core'),
              status: 'completed',
              startedAt: d3ZeroDurationAt,
              endedAt: d3ZeroDurationAt,
              durationMs: 0,
              requests: [
                {
                  requestId: wire('req-d3-zero'),
                  sequence: 0,
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  status: 'ok',
                  startedAt: d3ZeroDurationAt,
                  ttftMs: 0,
                  durationMs: 0,
                  usage: {
                    inputTokens: 4_000,
                    outputTokens: 1_000,
                    cacheReadTokens: 10_000,
                  },
                },
              ],
            },
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-r1-a1-${suffix}`),
              turnId: wire('turn-d1-dedup'),
              harness: 'claude-code',
              projectId: wire('agent-runtime'),
              status: 'completed',
              startedAt: new Date(Date.parse(d1IntraTurnDedupAt) - 18_000).toISOString(),
              endedAt: d1IntraTurnDedupAt,
              durationMs: 18_000,
              requests: [
                {
                  requestId: wire('req-d1-s1'),
                  sequence: 0,
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'high',
                  status: 'ok',
                  startedAt: new Date(Date.parse(d1IntraTurnDedupAt) - 18_000).toISOString(),
                  ttftMs: 280,
                  durationMs: 10_000,
                  usage: {
                    inputTokens: 6_000,
                    outputTokens: 1_500,
                    cacheReadTokens: 15_000,
                    reasoningTokens: 500,
                  },
                },
                {
                  requestId: wire('req-d1-s2'),
                  sequence: 1,
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'subagent',
                  reasoningEffort: 'low',
                  status: 'ok',
                  startedAt: new Date(Date.parse(d1IntraTurnDedupAt) - 8_000).toISOString(),
                  ttftMs: 190,
                  durationMs: 8_000,
                  usage: {
                    inputTokens: 2_000,
                    outputTokens: 500,
                    cacheReadTokens: 4_000,
                    reasoningTokens: 0,
                  },
                },
              ],
            },
          ] satisfies TelemetryTurnIngestInput[],
        })
      resA1.assertStatus(201)

      // Batch 2 on Device A2:
      // - 10d ago at 16:15Z (00:15+08:00 next local day in UTC+8!): 60-min outlier turn (3_600_000 ms -> capped to 1_800_000 ms) on gpt-5
      const resA2Hist = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceA2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`sess-r1-a2-${suffix}`),
          turnId: wire('turn-d10-outlier-60m'),
          harness: 'codex',
          projectId: wire('agent-runtime'),
          status: 'completed',
          startedAt: new Date(Date.parse(d10AfterUtc8Midnight) - 10_000).toISOString(),
          endedAt: d10AfterUtc8Midnight,
          durationMs: 3_600_000,
          requests: [
            {
              requestId: wire('req-d10-gpt5'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5',
              type: 'main',
              reasoningEffort: 'xhigh',
              status: 'ok',
              startedAt: new Date(Date.parse(d10AfterUtc8Midnight) - 10_000).toISOString(),
              ttftMs: 450,
              durationMs: 10_000,
              usage: {
                inputTokens: 8_000,
                outputTokens: 2_000,
                cacheReadTokens: 16_000,
                reasoningTokens: 1_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      resA2Hist.assertStatus(201)

      // Batch 3 on User B Device B1:
      // - 3d ago at 16:40Z (00:40+08:00 next local day in UTC+8): turn containing an error request
      const resB1 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceB1Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`sess-r1-b1-${suffix}`),
          turnId: wire('turn-d3-userb-err'),
          harness: 'claude-code',
          projectId: wire('billing-engine'),
          status: 'error',
          startedAt: new Date(Date.parse(d3UserBErrorAt) - 9_000).toISOString(),
          endedAt: d3UserBErrorAt,
          durationMs: 9_000,
          requests: [
            {
              requestId: wire('req-b1-ok'),
              sequence: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              type: 'main',
              reasoningEffort: 'medium',
              status: 'ok',
              startedAt: new Date(Date.parse(d3UserBErrorAt) - 9_000).toISOString(),
              ttftMs: 260,
              durationMs: 5_000,
              usage: {
                inputTokens: 6_000,
                outputTokens: 1_500,
                cacheReadTokens: 12_000,
                reasoningTokens: 300,
              },
            },
            {
              requestId: wire('req-b1-err'),
              sequence: 1,
              provider: 'anthropic',
              model: 'claude-haiku-4-5',
              type: 'compact',
              status: 'error',
              errorCode: 'rate_limit',
              httpStatus: 429,
              startedAt: new Date(Date.parse(d3UserBErrorAt) - 4_000).toISOString(),
              ttftMs: null,
              durationMs: 4_000,
              usage: {
                inputTokens: 2_000,
                outputTokens: 0,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      resB1.assertStatus(201)

      // Flush all historical dirty buckets into 1h & 1d rollups
      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      const dirtyAfterFlush = await db
        .from('telemetry_dirty_buckets')
        .whereIn('owner_user_id', [userA.id, userB.id])
      assert.lengthOf(dirtyAfterFlush, 0)

      // Now ingest ONE fresh turn in the current UTC hour WITHOUT flushing rollups
      // -> exercises Dirty-Aware Hybrid Read (1d clean + 1h clean + raw dirty + sub-hour leading/trailing edges)!
      const freshHotEndMs = Math.max(currentHourStartMs + 2_000, nowMs - 15_000)
      const freshHotEndIso = new Date(freshHotEndMs).toISOString()
      const freshHotStartIso = new Date(freshHotEndMs - 5_000).toISOString()
      const resFreshHot = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceA2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`sess-r1-hot-${suffix}`),
          turnId: wire('turn-hot-unflushed'),
          harness: 'codex',
          projectId: wire('toktaken-core'),
          status: 'completed',
          startedAt: freshHotStartIso,
          endedAt: freshHotEndIso,
          durationMs: 5_000,
          requests: [
            {
              requestId: wire('req-hot-gpt5'),
              sequence: 0,
              provider: 'openai',
              model: 'gpt-5',
              type: 'main',
              reasoningEffort: 'high',
              status: 'ok',
              startedAt: freshHotStartIso,
              ttftMs: 210,
              durationMs: 5_000,
              usage: {
                inputTokens: 7_000,
                outputTokens: 1_400,
                cacheReadTokens: 14_000,
                reasoningTokens: 600,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      resFreshHot.assertStatus(201)

      const dirtyBeforeQueries = await db
        .from('telemetry_dirty_buckets')
        .where('owner_user_id', userA.id)
      assert.lengthOf(dirtyBeforeQueries, 1)
      assert.equal(
        floorToUtcHourIso(dirtyBeforeQueries[0].bucket_start),
        new Date(currentHourStartMs).toISOString()
      )

      // Sub-hour leading edge (12d ago + 17m) and sub-hour trailing edge (freshHotEndMs + 13m)
      const subHourRange: TelemetryTimeRange = {
        from: new Date(utcTodayStartMs - 12 * DAY_MS + 17 * 60_000).toISOString(),
        to: new Date(freshHotEndMs + 13 * 60_000).toISOString(),
      }
      const orgFilters = { ownerUserIds: [userA.id, userB.id] }
      const userAFilters = { ownerUserIds: [userA.id] }

      // --- A. querySummary Parity ---
      const summaryCases: TelemetrySummaryQuery[] = [
        { timeRange: subHourRange, filters: userAFilters },
        { timeRange: subHourRange, filters: userAFilters, maxTurnDurationMs: 1_800_000 },
        { timeRange: subHourRange, filters: orgFilters, maxTurnDurationMs: 1_800_000 },
        {
          timeRange: subHourRange,
          filters: { ...orgFilters, harnesses: ['claude-code'] },
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          filters: { ...userAFilters, deviceIds: [deviceA1Id] },
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          filters: { ...orgFilters, models: ['claude-sonnet-4-6'] },
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          filters: userAFilters,
          includeCacheWriteByTtl: true,
        },
      ]

      for (const q of summaryCases) {
        const [routed, raw] = await Promise.all([
          rollupStore.querySummary(q),
          rawStore.querySummary(q),
        ])
        assert.deepEqual(routed, raw)
      }

      // Spot-check capping & distinct counts on org summary
      const uncappedUserASummary = await rollupStore.querySummary({
        timeRange: subHourRange,
        filters: userAFilters,
      })
      const cappedUserASummary = await rollupStore.querySummary({
        timeRange: subHourRange,
        filters: userAFilters,
        maxTurnDurationMs: 1_800_000,
      })
      // 60-min turn (3_600_000) capped to 30m (1_800_000) reduces totalTurnDurationMs by exactly 1_800_000
      assert.equal(
        (uncappedUserASummary.totalTurnDurationMs ?? 0) -
          (cappedUserASummary.totalTurnDurationMs ?? 0),
        1_800_000
      )
      // User A has 5 turns total (including hot unflushed turn!), 2 active devices, 2 active projects
      assert.equal(cappedUserASummary.turnCount, 5)
      assert.equal(cappedUserASummary.activeDeviceCount, 2)
      assert.equal(cappedUserASummary.activeProjectCount, 2)

      // --- B. queryTimeSeries Parity (1h, 6h, 1d UTC, 1d UTC+8, and grouped) ---
      const timeSeriesCases: TelemetryTimeSeriesQuery[] = [
        { timeRange: subHourRange, bucket: '1h', tzOffsetMinutes: 0, filters: orgFilters },
        { timeRange: subHourRange, bucket: '6h', tzOffsetMinutes: 0, filters: orgFilters },
        { timeRange: subHourRange, bucket: '6h', tzOffsetMinutes: 480, filters: orgFilters },
        { timeRange: subHourRange, bucket: '1d', tzOffsetMinutes: 0, filters: orgFilters },
        { timeRange: subHourRange, bucket: '1d', tzOffsetMinutes: 480, filters: orgFilters },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['model'],
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['harness'],
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 0,
          filters: orgFilters,
          includeTurnDuration: true,
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['ownerUserId'],
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['harness'],
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['model'],
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          bucket: '1d',
          tzOffsetMinutes: 480,
          filters: orgFilters,
          groupBy: ['ownerUserId'],
          includeTurnDuration: true,
          maxTurnDurationMs: 60_000,
        },
      ]

      for (const q of timeSeriesCases) {
        const [routed, raw] = await Promise.all([
          rollupStore.queryTimeSeries(q),
          rawStore.queryTimeSeries(q),
        ])
        assert.deepEqual(routed, raw)
      }

      // Verify 15:20Z and 16:15Z on day -10 fall into the SAME UTC 1d bucket,
      // but into TWO DIFFERENT local 1d buckets in UTC+8 (tzOffsetMinutes = 480)!
      const utc1d = await rollupStore.queryTimeSeries({
        timeRange: subHourRange,
        bucket: '1d',
        tzOffsetMinutes: 0,
        filters: userAFilters,
      })
      const utc81d = await rollupStore.queryTimeSeries({
        timeRange: subHourRange,
        bucket: '1d',
        tzOffsetMinutes: 480,
        filters: userAFilters,
      })
      const d10UtcBucketIso = new Date(utcTodayStartMs - 10 * DAY_MS).toISOString()
      const d10UtcPoint = utc1d.find((p) => p.bucketStart === d10UtcBucketIso)
      assert.isDefined(d10UtcPoint)
      assert.equal(d10UtcPoint?.turnCount, 2) // both 15:20Z and 16:15Z are on the same UTC date

      const d10Utc8BeforeIso = new Date(utcTodayStartMs - 10 * DAY_MS - 8 * HOUR_MS).toISOString()
      const d10Utc8AfterIso = new Date(utcTodayStartMs - 10 * DAY_MS + 16 * HOUR_MS).toISOString()
      assert.equal(utc81d.find((p) => p.bucketStart === d10Utc8BeforeIso)?.turnCount, 1)
      assert.equal(utc81d.find((p) => p.bucketStart === d10Utc8AfterIso)?.turnCount, 1)

      // --- C. queryBreakdown Parity (1D & 2D + includeTurnDuration + 30m cap) ---
      const breakdownCases: TelemetryBreakdownQuery[] = [
        {
          timeRange: subHourRange,
          dimension: 'ownerUserId',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'deviceId',
          filters: userAFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'harness',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'projectId',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'model',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'reasoningEffort',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'reasoningEffort',
          filters: { ...userAFilters, models: ['claude-sonnet-4-6'] },
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'requestType',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'provider',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'harness',
          secondaryDimension: 'model',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'model',
          secondaryDimension: 'harness',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'ownerUserId',
          secondaryDimension: 'model',
          filters: orgFilters,
          includeTurnDuration: true,
          maxTurnDurationMs: 1_800_000,
        },
        {
          timeRange: subHourRange,
          dimension: 'ownerUserId',
          secondaryDimension: 'harness',
          filters: orgFilters,
        },
        {
          timeRange: subHourRange,
          dimension: 'reasoningEffort',
          secondaryDimension: 'model',
          filters: orgFilters,
        },
        {
          timeRange: subHourRange,
          dimension: 'harness',
          secondaryDimension: 'reasoningEffort',
          filters: orgFilters,
        },
      ]

      for (const q of breakdownCases) {
        const [routed, raw] = await Promise.all([
          rollupStore.queryBreakdown(q),
          rawStore.queryBreakdown(q),
        ])
        assert.deepEqual(routed, raw)
      }

      // --- D. queryFilterValues Parity ---
      for (const filters of [userAFilters, orgFilters]) {
        const [routed, raw] = await Promise.all([
          rollupStore.queryFilterValues({ timeRange: subHourRange, filters }),
          rawStore.queryFilterValues({ timeRange: subHourRange, filters }),
        ])
        assert.deepEqual(routed, raw)
      }
    })

    test('2. late out-of-order historical backfill (toktaken sync) matches rawStore BEFORE and AFTER worker flush and updates all analytical HTTP endpoints', async ({
      client,
      assert,
    }) => {
      const tzPlus8 = 480
      const offsetMs = tzPlus8 * 60_000
      const nowMs = Date.now()
      const localTodayStartMs = Math.floor((nowMs + offsetMs) / DAY_MS) * DAY_MS - offsetMs

      // Initial activity: 1 turn 5 local days ago + 1 turn today, already flushed into 1h & 1d rollups
      const fiveDaysAgoInitialAt = new Date(
        localTodayStartMs - 5 * DAY_MS + 3 * HOUR_MS
      ).toISOString()
      const todayAt = new Date(Math.min(nowMs - 5_000, localTodayStartMs + 60_000)).toISOString()

      const initialRes = await client
        .post('/api/v1/ingest/turns/batch')
        .header('Authorization', `Bearer ${deviceA1Key}`)
        .json({
          turns: [
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-bf-init-${suffix}`),
              turnId: wire('turn-bf-init-5d'),
              harness: 'claude-code',
              projectId: wire('toktaken'),
              startedAt: fiveDaysAgoInitialAt,
              endedAt: fiveDaysAgoInitialAt,
              durationMs: 6_000,
              requests: [
                {
                  requestId: wire('req-bf-init-5d'),
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'medium',
                  startedAt: fiveDaysAgoInitialAt,
                  durationMs: 6_000,
                  usage: { inputTokens: 20_000, outputTokens: 5_000, cacheReadTokens: 30_000 },
                },
              ],
            },
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-bf-init-${suffix}`),
              turnId: wire('turn-bf-init-today'),
              harness: 'claude-code',
              projectId: wire('toktaken'),
              startedAt: todayAt,
              endedAt: todayAt,
              durationMs: 4_000,
              requests: [
                {
                  requestId: wire('req-bf-init-today'),
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'high',
                  startedAt: todayAt,
                  durationMs: 4_000,
                  usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 8_000 },
                },
              ],
            },
          ] satisfies TelemetryTurnIngestInput[],
        })
      initialRes.assertStatus(201)

      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })

      // Baseline 7-day tokens = 55_000 (5d ago) + 20_000 (today) = 75_000
      const baselineOverviewRes = await client
        .get('/api/v1/analytics/overview/personal')
        .qs({ tzOffsetMinutes: tzPlus8 })
        .loginAs(userA)
      baselineOverviewRes.assertStatus(200)
      const baselineOverview = unwrapData<PersonalOverviewDashboardResponse>(
        baselineOverviewRes.body()
      )
      assert.equal(baselineOverview.last7d.totals.totalTokens, 75_000)

      // Simulate `toktaken sync` uploading late historical turns into that ALREADY-ROLLED-UP day 5 days ago
      // (100_000 input + 20_000 output = 120_000 expensive claude-opus-4-6 tokens)
      const fiveDaysAgoBackfillAt = new Date(
        localTodayStartMs - 5 * DAY_MS + 10 * HOUR_MS
      ).toISOString()
      const backfillRes = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceA2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`sess-bf-late-${suffix}`),
          turnId: wire('turn-bf-late-5d'),
          harness: 'antigravity',
          projectId: wire('backfill-repo'),
          startedAt: new Date(Date.parse(fiveDaysAgoBackfillAt) - 10_000).toISOString(),
          endedAt: fiveDaysAgoBackfillAt,
          durationMs: 10_000,
          requests: [
            {
              requestId: wire('req-bf-late-opus'),
              provider: 'anthropic',
              model: 'claude-opus-4-6',
              type: 'main',
              reasoningEffort: 'high',
              startedAt: new Date(Date.parse(fiveDaysAgoBackfillAt) - 10_000).toISOString(),
              ttftMs: 500,
              durationMs: 10_000,
              usage: {
                inputTokens: 100_000,
                outputTokens: 20_000,
                reasoningTokens: 8_000,
              },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      backfillRes.assertStatus(201)

      const dirtyBeforeWorker = await db
        .from('telemetry_dirty_buckets')
        .where('owner_user_id', userA.id)
      assert.lengthOf(dirtyBeforeWorker, 1)

      const windowRange: TelemetryTimeRange = {
        from: new Date(localTodayStartMs - 6 * DAY_MS).toISOString(),
        to: new Date(localTodayStartMs + DAY_MS).toISOString(),
      }
      const filters = { ownerUserIds: [userA.id] }

      const verifyStoreAndEndpoints = async () => {
        // 1) Store-level parity between rollupStore and rawStore
        const [sumRollup, sumRaw, tsRollup, tsRaw, bdRollup, bdRaw] = await Promise.all([
          rollupStore.querySummary({
            timeRange: windowRange,
            filters,
            maxTurnDurationMs: 1_800_000,
          }),
          rawStore.querySummary({ timeRange: windowRange, filters, maxTurnDurationMs: 1_800_000 }),
          rollupStore.queryTimeSeries({
            timeRange: windowRange,
            bucket: '1d',
            tzOffsetMinutes: tzPlus8,
            filters,
          }),
          rawStore.queryTimeSeries({
            timeRange: windowRange,
            bucket: '1d',
            tzOffsetMinutes: tzPlus8,
            filters,
          }),
          rollupStore.queryBreakdown({
            timeRange: windowRange,
            dimension: 'model',
            filters,
            includeTurnDuration: true,
            maxTurnDurationMs: 1_800_000,
          }),
          rawStore.queryBreakdown({
            timeRange: windowRange,
            dimension: 'model',
            filters,
            includeTurnDuration: true,
            maxTurnDurationMs: 1_800_000,
          }),
        ])
        assert.deepEqual(sumRollup, sumRaw)
        assert.deepEqual(tsRollup, tsRaw)
        assert.deepEqual(bdRollup, bdRaw)
        assert.equal(sumRollup.totalTokens, 195_000) // 75_000 + 120_000 backfilled

        // 2) HTTP Endpoints all reflect 195_000 tokens and updated Opus cost!
        const [pOverviewRes, oOverviewRes, heatmapRes, rankingsRes, modelsToolsRes, orgLbRes] =
          await Promise.all([
            client
              .get('/api/v1/analytics/overview/personal')
              .qs({ tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
            client
              .get(`/api/v1/analytics/overview/organizations/${orgId}`)
              .qs({ tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
            client
              .get('/api/v1/analytics/heatmap/personal')
              .qs({ tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
            client
              .get('/api/v1/analytics/rankings/personal')
              .qs({ range: 'last_7d', tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
            client
              .get('/api/v1/analytics/models-tools/personal')
              .qs({ range: 'last_7d', tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
            client
              .get(`/api/v1/analytics/leaderboard/organizations/${orgId}`)
              .qs({ range: 'last_7d', tzOffsetMinutes: tzPlus8 })
              .loginAs(userA),
          ])

        pOverviewRes.assertStatus(200)
        oOverviewRes.assertStatus(200)
        heatmapRes.assertStatus(200)
        rankingsRes.assertStatus(200)
        modelsToolsRes.assertStatus(200)
        orgLbRes.assertStatus(200)

        const pOverview = unwrapData<PersonalOverviewDashboardResponse>(pOverviewRes.body())
        const oOverview = unwrapData<OrganizationOverviewDashboardResponse>(oOverviewRes.body())
        const heatmap = unwrapData<OverviewHeatmapResponse>(heatmapRes.body())
        const rankings = unwrapData<OverviewRankingsResponse>(rankingsRes.body())
        const modelsTools = unwrapData<PersonalModelsToolsResponse>(modelsToolsRes.body())
        const orgLb = unwrapData<OrganizationLeaderboardResponse>(orgLbRes.body())

        assert.equal(pOverview.last7d.totals.totalTokens, 195_000)
        assert.isAbove(pOverview.last7d.totals.estimatedCostUsd, 1.0)
        assert.equal(oOverview.last7d.totals.totalTokens, 195_000)
        assert.equal(heatmap.summary.totalTokens, 195_000)
        assert.isAbove(heatmap.summary.estimatedCostUsd, 1.0)
        assert.equal(rankings.totals.totalTokens, 195_000)
        assert.equal(rankings.models[0]?.key, 'claude-opus-4-6')
        assert.equal(modelsTools.summary.totalTokens, 195_000)
        assert.equal(modelsTools.topModel?.key, 'claude-opus-4-6')
        assert.equal(orgLb.summary.totalTokens, 195_000)
        assert.isAbove(orgLb.summary.estimatedCostUsd, 1.0)
        assert.isAbove(
          orgLb.harnessRankings.reduce((sum, item) => sum + item.estimatedCostUsd, 0),
          1.0
        )
      }

      // Verify BEFORE rollup worker runs (Dirty-Aware Hybrid Read!)
      await verifyStoreAndEndpoints()

      // Now drain dirty buckets into 1h & 1d rollups and verify clean 1d/1h rollup read matches 100%!
      const flushRes = await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      assert.equal(flushRes.processedBuckets, 1)
      assert.equal(flushRes.processedUsers, 1)

      const dirtyAfterWorker = await db
        .from('telemetry_dirty_buckets')
        .where('owner_user_id', userA.id)
      assert.lengthOf(dirtyAfterWorker, 0)

      await verifyStoreAndEndpoints()
    })

    test('3. deleteByDevice preserves 100% parity between rollupStore and rawStore both BEFORE and AFTER flushDirtyRollups and zeroes out when all devices are removed', async ({
      client,
      assert,
    }) => {
      const nowMs = Date.now()
      const utcTodayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS
      const sharedHour4dAgo = new Date(
        utcTodayStartMs - 4 * DAY_MS + 14 * HOUR_MS + 10_000
      ).toISOString()
      const yesterdayAt = new Date(
        utcTodayStartMs - 1 * DAY_MS + 9 * HOUR_MS + 15_000
      ).toISOString()

      // Device A1 ingests turns 4d ago (shared hour) and yesterday -> total 30_000 tokens
      const ingestA1 = await client
        .post('/api/v1/ingest/turns/batch')
        .header('Authorization', `Bearer ${deviceA1Key}`)
        .json({
          turns: [
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-del-a1-${suffix}`),
              turnId: wire('turn-del-a1-4d'),
              harness: 'claude-code',
              projectId: wire('proj-a1'),
              startedAt: sharedHour4dAgo,
              endedAt: sharedHour4dAgo,
              durationMs: 8_000,
              requests: [
                {
                  requestId: wire('req-del-a1-1'),
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'high',
                  startedAt: sharedHour4dAgo,
                  ttftMs: 250,
                  durationMs: 8_000,
                  usage: { inputTokens: 10_000, outputTokens: 5_000 },
                },
              ],
            },
            {
              identityVersion: 2 as const,
              sessionId: wire(`sess-del-a1-${suffix}`),
              turnId: wire('turn-del-a1-1d'),
              harness: 'claude-code',
              projectId: wire('proj-a1'),
              startedAt: yesterdayAt,
              endedAt: yesterdayAt,
              durationMs: 6_000,
              requests: [
                {
                  requestId: wire('req-del-a1-2'),
                  provider: 'anthropic',
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  reasoningEffort: 'medium',
                  startedAt: yesterdayAt,
                  ttftMs: 200,
                  durationMs: 6_000,
                  usage: { inputTokens: 12_000, outputTokens: 3_000 },
                },
              ],
            },
          ] satisfies TelemetryTurnIngestInput[],
        })
      ingestA1.assertStatus(201)

      // Device A2 ingests a turn in the SAME UTC hour 4d ago -> 50_000 tokens on gpt-5
      const ingestA2 = await client
        .post('/api/v1/ingest/turns')
        .header('Authorization', `Bearer ${deviceA2Key}`)
        .json({
          identityVersion: 2 as const,
          sessionId: wire(`sess-del-a2-${suffix}`),
          turnId: wire('turn-del-a2-4d'),
          harness: 'codex',
          projectId: wire('proj-a2'),
          startedAt: sharedHour4dAgo,
          endedAt: sharedHour4dAgo,
          durationMs: 10_000,
          requests: [
            {
              requestId: wire('req-del-a2-1'),
              provider: 'openai',
              model: 'gpt-5',
              type: 'main',
              reasoningEffort: 'xhigh',
              startedAt: sharedHour4dAgo,
              ttftMs: 400,
              durationMs: 10_000,
              usage: { inputTokens: 40_000, outputTokens: 10_000, reasoningTokens: 4_000 },
            },
          ],
        } satisfies TelemetryTurnIngestInput)
      ingestA2.assertStatus(201)

      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })

      const queryRange: TelemetryTimeRange = {
        from: new Date(utcTodayStartMs - 6 * DAY_MS).toISOString(),
        to: new Date(utcTodayStartMs + DAY_MS).toISOString(),
      }
      const filters = { ownerUserIds: [userA.id] }

      const assertFullParity = async (expectedTokens: number, expectedDevices: number) => {
        const [
          sumRollup,
          sumRaw,
          tsRollup,
          tsRaw,
          bdModelRollup,
          bdModelRaw,
          bdDevRollup,
          bdDevRaw,
          fvRollup,
          fvRaw,
        ] = await Promise.all([
          rollupStore.querySummary({ timeRange: queryRange, filters }),
          rawStore.querySummary({ timeRange: queryRange, filters }),
          rollupStore.queryTimeSeries({
            timeRange: queryRange,
            bucket: '1d',
            tzOffsetMinutes: 480,
            filters,
          }),
          rawStore.queryTimeSeries({
            timeRange: queryRange,
            bucket: '1d',
            tzOffsetMinutes: 480,
            filters,
          }),
          rollupStore.queryBreakdown({
            timeRange: queryRange,
            dimension: 'model',
            filters,
            includeTurnDuration: true,
          }),
          rawStore.queryBreakdown({
            timeRange: queryRange,
            dimension: 'model',
            filters,
            includeTurnDuration: true,
          }),
          rollupStore.queryBreakdown({
            timeRange: queryRange,
            dimension: 'deviceId',
            filters,
            includeTurnDuration: true,
          }),
          rawStore.queryBreakdown({
            timeRange: queryRange,
            dimension: 'deviceId',
            filters,
            includeTurnDuration: true,
          }),
          rollupStore.queryFilterValues({ timeRange: queryRange, filters }),
          rawStore.queryFilterValues({ timeRange: queryRange, filters }),
        ])

        assert.deepEqual(sumRollup, sumRaw)
        assert.deepEqual(tsRollup, tsRaw)
        assert.deepEqual(bdModelRollup, bdModelRaw)
        assert.deepEqual(bdDevRollup, bdDevRaw)
        assert.deepEqual(fvRollup, fvRaw)
        assert.equal(sumRollup.totalTokens, expectedTokens)
        assert.equal(sumRollup.activeDeviceCount, expectedDevices)
      }

      // Both devices active: 30_000 + 50_000 = 80_000 tokens across 2 devices
      await assertFullParity(80_000, 2)

      // Delete Device A1 -> must reduce immediately to 50_000 tokens & 1 device BEFORE flushDirtyRollups!
      await rollupStore.deleteByDevice(deviceA1Id)
      await assertFullParity(50_000, 1)

      // Flush dirty buckets -> must STILL equal 50_000 tokens & 1 device from clean 1d/1h rollups!
      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      await assertFullParity(50_000, 1)

      // Delete remaining Device A2 -> must return cleanly to 0 BEFORE and AFTER flushDirtyRollups!
      await rollupStore.deleteByDevice(deviceA2Id)
      await assertFullParity(0, 0)

      await rollupStore.flushDirtyRollups({ bypassQuietPeriod: true })
      await assertFullParity(0, 0)
    })
  }
)
