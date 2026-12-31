import { wire, uuid } from '#tests/helpers/wire'
import {
  connectWs,
  createWebSessionCookie,
  resolveWsBaseUrl,
  expectUpgradeStatus,
  type WsMessageQueue,
} from '#tests/helpers/telemetry_ws'
import { mock } from 'node:test'
import logger from '@adonisjs/core/services/logger'
import { randomUUID } from 'node:crypto'
import { CookieClient } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import {
  REALTIME_HTTP_INGEST_PATH,
  REALTIME_WS_DASHBOARD_PATH,
  REALTIME_WS_INGEST_PATH,
  applyRealtimeDelta,
  type OverviewRealtimeResponse,
  type TelemetryIngestWsClientMessage,
  type TelemetryIngestWsServerMessage,
  type TelemetryRealtimeWsClientMessage,
  type TelemetryRealtimeWsServerMessage,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'
import { WebSocket } from 'ws'
import Organization from '#models/organization'
import OrganizationMember from '#models/organization_member'
import User from '#models/user'
import DeviceService from '#services/device_service'
import OrganizationService from '#services/organization_service'
import TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

test.group('Realtime HTTP Fallback & Dual-Channel WebSocket Gateway (functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const createdDeviceIds: string[] = []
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
      displayName: `RT Owner ${suffix}`,
      email: `rt-owner-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `rt-owner-${suffix}`,
    })
    member = await User.create({
      displayName: `RT Member ${suffix}`,
      email: `rt-member-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `rt-member-${suffix}`,
    })
    outsider = await User.create({
      displayName: `RT Outsider ${suffix}`,
      email: `rt-outsider-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `rt-outsider-${suffix}`,
    })

    const orgService = await app.container.make(OrganizationService)
    const createdOrg = await orgService.createOrganization(owner.id, {
      name: `Realtime Org ${suffix}`,
      slug: `rt-org-${suffix}`,
    })
    orgId = createdOrg.organization.id

    await OrganizationMember.create({
      organizationId: orgId,
      userId: member.id,
      role: 'member',
    })

    const deviceService = await app.container.make(DeviceService)
    const dOwner = await deviceService.createDevice(owner.id, {
      name: 'Owner Realtime Mac',
      kind: 'mac',
    })
    ownerDeviceId = dOwner.device.id
    ownerDeviceKey = dOwner.deviceKey
    createdDeviceIds.push(ownerDeviceId)

    const dMember = await deviceService.createDevice(member.id, {
      name: 'Member Realtime Linux',
      kind: 'desktop',
    })
    memberDeviceId = dMember.device.id
    memberDeviceKey = dMember.deviceKey
    createdDeviceIds.push(memberDeviceId)
  })

  group.each.setup(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [owner?.id, member?.id, outsider?.id],
    })
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [owner?.id, member?.id, outsider?.id],
    })
    if (createdDeviceIds.length > 0) {
      await db.from('devices').whereIn('id', createdDeviceIds).delete()
    }
    if (orgId) {
      await Organization.query().where('id', orgId).delete()
    }
    for (const user of [owner, member, outsider]) {
      if (user) {
        await user.delete()
      }
    }
  })

  test('HTTP and WS preserve BIGINT, degrade malformed timings independently and retry exactly once', async ({
    client,
    assert,
  }) => {
    const headers = { 'X-TokTaken-Device-Key': ownerDeviceKey }
    const queue = await connectWs<TelemetryIngestWsServerMessage>(
      `${await resolveWsBaseUrl()}${REALTIME_WS_INGEST_PATH}`,
      headers
    )
    const warn = mock.method(logger, 'warn')
    const large = 35 * 86_400_000
    const request = {
      requestId: wire('fixture-9477'),
      startedAt: '2026-04-01T00:00:00Z',
      durationMs: large,
      ttftMs: large - 1,
      sequence: 2_147_483_647,
      model: 'gpt-5',
      type: 'main' as const,
      usage: { inputTokens: 1000, outputTokens: 1000 },
    }
    const base = {
      identityVersion: 2 as const,
      sessionId: wire('timing'),
      turnId: wire('single'),
      harness: 'test',
      endedAt: '2026-05-06T00:00:00Z',
      durationMs: large,
      requests: [request],
    }
    try {
      const single = await client
        .post('/api/v1/ingest/turns')
        .headers(headers)
        .json({ ...base, durationMs: 'bad', requests: [{ ...request, durationMs: 'invalid' }] })
      single.assertStatus(201)
      const invalid = await client
        .post('/api/v1/ingest/turns')
        .headers(headers)
        .json({ ...base, requests: [{ ...request, sequence: 2_147_483_648 }] })
      invalid.assertStatus(422)
      for (const transport of ['http', 'ws']) {
        const turns = [
          { ...base, turnId: transport + '-1' },
          {
            ...base,
            turnId: transport + '-2',
            durationSource: 'derived' as const,
            durationMs: -1,
            requests: [{ ...request, durationMs: Number.MAX_SAFE_INTEGER + 1, ttftMs: 25 }],
          },
          {
            ...base,
            turnId: transport + '-3',
            durationMs: 1e14,
            requests: [{ ...request, durationMs: 75, ttftMs: -1 }],
          },
          {
            ...base,
            turnId: transport + '-4',
            durationMs: 27,
            requests: [{ ...request, durationMs: 1.25, ttftMs: Number.MAX_SAFE_INTEGER }],
          },
        ].map((turn) => ({
          ...turn,
          turnId: wire(turn.turnId),
          requests: turn.requests.map((r) => ({ ...r, requestId: wire('request-' + turn.turnId) })),
        }))
        for (const retry of [false, true]) {
          if (transport === 'http') {
            const result = await client
              .post('/api/v1/ingest/turns/batch')
              .headers(headers)
              .json({ turns })
            result.assertStatus(retry ? 200 : 201)
            result.assertBodyContains({ data: { duplicateTurns: retry ? 4 : 0 } })
          } else {
            queue.ws.send(JSON.stringify({ type: 'turns', seq: 5, turns }))
            const ack = await queue.next()
            assert.equal(ack.type, 'turns_ack')
            if (ack.type === 'turns_ack') assert.equal(ack.data.duplicateTurns, retry ? 4 : 0)
          }
        }
        const persisted = await db
          .from('telemetry_turns')
          .where('device_id', ownerDeviceId)
          .whereIn(
            'turn_id',
            turns.map((t) => t.turnId)
          )
          .then((rows) => turns.map((t) => rows.find((r) => r.turn_id === uuid(t.turnId))))
        assert.deepEqual(
          persisted.map((row) => Number(row.duration_ms)),
          [large, 0, 0, 27]
        )
        assert.deepEqual(
          persisted.map((row) => row.duration_source),
          [null, 'unknown', 'unknown', null]
        )
        const requests = await db
          .from('telemetry_requests')
          .where('device_id', ownerDeviceId)
          .whereIn(
            'turn_id',
            turns.map((t) => t.turnId)
          )
          .then((rows) => turns.map((t) => rows.find((r) => r.turn_id === uuid(t.turnId))))
        assert.deepEqual(
          requests.map((row) => Number(row.duration_ms)),
          [large, 0, 75, 0]
        )
        assert.deepEqual(
          requests.map((row) => (row.ttft_ms === null ? null : Number(row.ttft_ms))),
          [large - 1, 25, null, null]
        )
        for (const row of [...persisted, ...requests]) {
          assert.equal(Number(row.total_tokens), 2000)
          assert.isAbove(Number(row.cost_nano_usd), 0)
        }
      }
      assert.isTrue(
        warn.mock.calls.some(
          (call) =>
            (call.arguments[0] as unknown as { event: string }).event ===
            'telemetry.timing_degraded'
        )
      )
    } finally {
      warn.mock.restore()
      await queue.close()
    }
  })

  test('POST /api/v1/ingest/realtime returns 204, validates payloads, upserts streaming requests, and hydrates after cold restart', async ({
    client,
    assert,
  }) => {
    // 1. Rejects missing device key with 401
    const unauth = await client.post(REALTIME_HTTP_INGEST_PATH).json({
      identityVersion: 2 as const,
      requests: [
        {
          requestId: wire('unauth-req'),
          model: 'claude-sonnet-4-6',
          inputTokens: 100,
          outputTokens: 50,
        },
      ],
    })
    unauth.assertStatus(401)

    // 2. Rejects malformed payload with 422
    const badPayload = await client
      .post(REALTIME_HTTP_INGEST_PATH)
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        requests: [
          {
            requestId: wire('bad-ts-req'),
            model: 'claude-sonnet-4-6',
            inputTokens: 100,
            outputTokens: 50,
            occurredAt: 'not-an-iso-date',
          },
        ],
      })
    badPayload.assertStatus(422)

    // 3. Accepts epoch ms + ISO-8601 + default occurredAt and returns 204 No Content
    const nowMs = Date.now()
    const pulse1 = await client
      .post(REALTIME_HTTP_INGEST_PATH)
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        harness: 'claude-code',
        projectId: wire('toktaken-realtime'),
        requests: [
          {
            requestId: wire(`http-stream-1-${suffix}`),
            model: 'claude-sonnet-4-6',
            inputTokens: 100_000,
            outputTokens: 10_000,
            occurredAt: nowMs - 3_000,
          },
          {
            requestId: wire(`http-stream-2-${suffix}`),
            model: 'claude-opus-4-6',
            inputTokens: 20_000,
            outputTokens: 4_000,
            occurredAt: new Date(nowMs - 2_000).toISOString(),
          },
        ],
      })
    pulse1.assertStatus(204)

    // Streaming update on http-stream-1 overwrites 110k -> 120k (without double-counting!)
    const pulse2 = await client
      .post(REALTIME_HTTP_INGEST_PATH)
      .header('X-TokTaken-Device-Key', ownerDeviceKey)
      .json({
        identityVersion: 2 as const,
        harness: 'claude-code',
        projectId: wire('toktaken-realtime'),
        requests: [
          {
            requestId: wire(`http-stream-1-${suffix}`),
            model: 'claude-sonnet-4-6',
            inputTokens: 100_000,
            outputTokens: 20_000,
            occurredAt: nowMs - 1_000,
          },
        ],
      })
    pulse2.assertStatus(204)

    const personalRes = await client.get('/api/v1/analytics/realtime/personal').loginAs(owner)
    personalRes.assertStatus(200)
    const personal = unwrapData<OverviewRealtimeResponse>(personalRes.body())

    // 120k ($0.60) + 24k ($0.20) = 144k tokens, $0.80, 2 requests, 0 turns
    assert.equal(personal.totals.totalTokens, 144_000)
    assert.equal(personal.totals.requestCount, 2)
    assert.equal(personal.totals.turnCount, 0)
    assert.closeTo(personal.totals.estimatedCostUsd, 0.8, 1e-4)
    assert.equal(personal.rankings.projects?.[0]?.key, wire('toktaken-realtime'))
    assert.equal(personal.rankings.devices?.[0]?.label, 'Owner Realtime Mac')

    // 4. Persist a finalized turn and simulate server restart (`realtimeStore.clear()`):
    //    `ensureHydrated` seeds recent requests from Postgres so realtime view is not blank!
    const turnIso = new Date(nowMs - 10_000).toISOString()
    const turnIngest = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${ownerDeviceKey}`)
      .json({
        identityVersion: 2 as const,
        sessionId: wire(`cold-sess-${suffix}`),
        turnId: wire(`cold-turn-${suffix}`),
        harness: 'claude-code',
        projectId: wire('hydrated-project'),
        startedAt: turnIso,
        endedAt: turnIso,
        durationMs: 2000,
        requests: [
          {
            requestId: wire(`cold-req-other-${suffix}`),
            model: 'claude-sonnet-4-6',
            type: 'main',
            startedAt: turnIso,
            durationMs: 2000,
            usage: { inputTokens: 25_000, outputTokens: 5_000 },
          },
          {
            requestId: wire(`cold-req-${suffix}`),
            model: 'claude-sonnet-4-6',
            type: 'main',
            startedAt: turnIso,
            durationMs: 2000,
            usage: { inputTokens: 25_000, outputTokens: 5_000 },
          },
        ],
      } satisfies TelemetryTurnIngestInput)
    turnIngest.assertStatus(201)

    const realtimeStore = await app.container.make(RealtimeTelemetryStoreContract)
    realtimeStore.clear()

    const hydratedRes = await client.get('/api/v1/analytics/realtime/personal').loginAs(owner)
    hydratedRes.assertStatus(200)
    const hydrated = unwrapData<OverviewRealtimeResponse>(hydratedRes.body())
    assert.equal(hydrated.totals.totalTokens, 60_000)
    assert.equal(hydrated.totals.requestCount, 2)
    assert.closeTo(hydrated.totals.estimatedCostUsd, 0.3, 1e-4)
    assert.equal(hydrated.rankings.projects?.[0]?.key, wire('hydrated-project'))
  })

  test('WS /api/v1/ws/ingest enforces 401 auth, handles realtime + turns + ping, and closes with 4001 on device revocation', async ({
    client,
    assert,
  }) => {
    const wsBase = await resolveWsBaseUrl()
    const ingestWsUrl = `${wsBase}${REALTIME_WS_INGEST_PATH}`

    // 1. Missing and invalid device keys rejected on HTTP upgrade with 401
    assert.equal(await expectUpgradeStatus(ingestWsUrl), 401)
    assert.equal(
      await expectUpgradeStatus(ingestWsUrl, {
        Authorization: 'Bearer tt_dev_invalid_secret_key_0000000000000000000000',
      }),
      401
    )

    // Create a dedicated temporary device to test rename vs revocation disconnect
    const deviceService = await app.container.make(DeviceService)
    const tempDev = await deviceService.createDevice(owner.id, {
      name: 'Ephemeral WS Device',
      kind: 'server',
    })
    createdDeviceIds.push(tempDev.device.id)

    const ingestQueue = await connectWs<TelemetryIngestWsServerMessage>(ingestWsUrl, {
      'X-TokTaken-Device-Key': tempDev.deviceKey,
    })

    try {
      // 2. Ping -> Pong
      ingestQueue.ws.send(
        JSON.stringify({ type: 'ping', ts: 1766900000123 } satisfies TelemetryIngestWsClientMessage)
      )
      const pong = await ingestQueue.next((m) => m.type === 'pong')
      assert.deepEqual(pong, { type: 'pong', ts: 1766900000123 })

      // 3. Realtime pulse with seq -> realtime_ack
      ingestQueue.ws.send(
        JSON.stringify({
          type: 'realtime',
          seq: 10,
          payload: {
            identityVersion: 2 as const,
            harness: 'antigravity-cli',
            projectId: wire('ws-ingest-proj'),
            requests: [
              {
                requestId: wire(`ws-rt-1-${suffix}`),
                model: 'claude-sonnet-4-6',
                inputTokens: 40_000,
                outputTokens: 10_000,
              },
            ],
          },
        } satisfies TelemetryIngestWsClientMessage)
      )
      const rtAck = await ingestQueue.next((m) => m.type === 'realtime_ack')
      assert.deepEqual(rtAck, {
        type: 'realtime_ack',
        seq: 10,
        acceptedRequests: 1,
      })

      // Invalid realtime payload -> error frame with seq
      ingestQueue.ws.send(
        JSON.stringify({
          type: 'realtime',
          seq: 11,
          payload: { identityVersion: 2 as const, requests: [] },
        })
      )
      const rtErr = await ingestQueue.next((m) => m.type === 'error')
      assert.equal(rtErr.type, 'error')
      if (rtErr.type === 'error') {
        assert.equal(rtErr.seq, 11)
        assert.equal(rtErr.code, 'E_VALIDATION_ERROR')
      }

      // 4. Durable turns over WS -> turns_ack & persisted in PostgreSQL
      const nowIso = new Date().toISOString()
      const wsTurnId = `ws-turn-1-${suffix}`
      const wsSessionId = `ws-sess-1-${suffix}`
      ingestQueue.ws.send(
        JSON.stringify({
          type: 'turns',
          seq: 20,
          turns: [
            {
              identityVersion: 2 as const,
              sessionId: wire(wsSessionId),
              turnId: wire(wsTurnId),
              harness: 'antigravity-cli',
              projectId: wire('ws-ingest-proj'),
              startedAt: nowIso,
              endedAt: nowIso,
              durationMs: 2500,
              requests: [
                {
                  requestId: wire(`ws-rt-1-${suffix}`),
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  startedAt: nowIso,
                  durationMs: 2500,
                  usage: {
                    inputTokens: 50_000,
                    outputTokens: 10_000,
                  },
                },
              ],
            },
          ],
        } satisfies TelemetryIngestWsClientMessage)
      )

      const turnsAck = await ingestQueue.next((m) => m.type === 'turns_ack')
      assert.equal(turnsAck.type, 'turns_ack')
      if (turnsAck.type === 'turns_ack') {
        assert.equal(turnsAck.seq, 20)
        assert.equal(turnsAck.data.acceptedTurns, 1)
        assert.equal(turnsAck.data.acceptedRequests, 1)
      }

      const persistedTurn = await db
        .from('telemetry_turns')
        .where('device_id', tempDev.device.id)
        .where('session_id', uuid(wsSessionId))
        .where('turn_id', uuid(wsTurnId))
        .first()
      assert.isNotNull(persistedTurn)
      assert.equal(Number(persistedTurn.total_tokens), 60_000)

      // Invalid turns payload (reasoningTokens > outputTokens) -> turns_error with retryable: false
      ingestQueue.ws.send(
        JSON.stringify({
          type: 'turns',
          seq: 21,
          turns: [
            {
              identityVersion: 2 as const,
              sessionId: wire(wsSessionId),
              turnId: wire(`ws-turn-bad-${suffix}`),
              harness: 'antigravity-cli',
              endedAt: nowIso,
              durationMs: 500,
              requests: [
                {
                  requestId: wire('bad-req'),
                  model: 'claude-sonnet-4-6',
                  type: 'main',
                  durationMs: 500,
                  usage: {
                    inputTokens: 100,
                    outputTokens: 50,
                    reasoningTokens: 90,
                  },
                },
              ],
            },
          ],
        } satisfies TelemetryIngestWsClientMessage)
      )
      const turnsErr = await ingestQueue.next((m) => m.type === 'turns_error')
      assert.equal(turnsErr.type, 'turns_error')
      if (turnsErr.type === 'turns_error') {
        assert.equal(turnsErr.seq, 21)
        assert.isFalse(turnsErr.retryable)
        assert.equal(turnsErr.code, 'E_INVALID_TELEMETRY_PAYLOAD')
      }

      // 5. Renaming device does NOT disconnect active ingest WS socket
      const renameRes = await client
        .patch(`/api/v1/devices/${tempDev.device.id}`)
        .loginAs(owner)
        .json({ name: 'Renamed Live WS Device' })
      renameRes.assertStatus(200)
      assert.equal(ingestQueue.ws.readyState, WebSocket.OPEN)

      // 6. Revoking device immediately closes active ingest WS socket with code 4001
      const closedPromise = new Promise<number>((resolve) => {
        ingestQueue.ws.once('close', (code) => resolve(code))
      })
      const revokeRes = await client
        .post(`/api/v1/devices/${tempDev.device.id}/revoke`)
        .loginAs(owner)
      revokeRes.assertStatus(200)

      const closeCode = await closedPromise
      assert.equal(closeCode, 4001)
    } finally {
      await ingestQueue.close()
    }
  })

  test('dashboard upgrades accept a remember cookie read-only and reject invalid or expired tokens', async ({
    assert,
  }) => {
    const url = (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH
    const encryption = await app.container.make('encryption')
    const cookies = new CookieClient(encryption.use())
    const headers = (value: string) => ({
      Cookie: 'remember_web=' + encodeURIComponent(cookies.encrypt('remember_web', value)!),
    })
    const token = await User.rememberMeTokens.create(owner, '30d')
    const rows = () => db.from('remember_me_tokens').where('tokenable_id', owner.id)
    const before = await rows()
    const socket = await connectWs(url, headers(token.value!.release()))
    await socket.close()
    assert.deepEqual(await rows(), before)
    assert.equal(await expectUpgradeStatus(url, headers('invalid')), 401)
    await rows()
      .where('id', Number(token.identifier))
      .update({ expires_at: new Date(0) })
    assert.equal(await expectUpgradeStatus(url, headers(token.value!.release())), 401)
  })

  test('WS /api/v1/ws/realtime authenticates session cookie, pushes coalesced personal deltas, and supports dynamic org subscribe/unsubscribe', async ({
    assert,
  }) => {
    const wsBase = await resolveWsBaseUrl()
    const dashboardWsUrl = `${wsBase}${REALTIME_WS_DASHBOARD_PATH}`
    const ingestWsUrl = `${wsBase}${REALTIME_WS_INGEST_PATH}`

    // 1. Unauthenticated or forged session cookie rejected on upgrade with 401
    assert.equal(await expectUpgradeStatus(`${dashboardWsUrl}?scope=personal`), 401)
    assert.equal(
      await expectUpgradeStatus(`${dashboardWsUrl}?scope=personal`, {
        Cookie: 'adonis-session=forged_invalid_cookie',
      }),
      401
    )

    const ownerSession = await createWebSessionCookie(owner)
    const outsiderSession = await createWebSessionCookie(outsider)

    const ownerDashboard = await connectWs<TelemetryRealtimeWsServerMessage>(
      `${dashboardWsUrl}?scope=personal`,
      { Cookie: ownerSession.cookieHeader }
    )
    const outsiderDashboard = await connectWs<TelemetryRealtimeWsServerMessage>(dashboardWsUrl, {
      Cookie: outsiderSession.cookieHeader,
    })
    const ownerIngest = await connectWs<TelemetryIngestWsServerMessage>(ingestWsUrl, {
      Authorization: `Bearer ${ownerDeviceKey}`,
    })
    const memberIngest = await connectWs<TelemetryIngestWsServerMessage>(ingestWsUrl, {
      Authorization: `Bearer ${memberDeviceKey}`,
    })

    try {
      // 2. Owner immediately receives initial personal snapshot from ?scope=personal
      const initialPersonal = await ownerDashboard.next(
        (m) => m.type === 'snapshot' && m.scope === 'personal'
      )
      assert.equal(initialPersonal.type, 'snapshot')
      if (initialPersonal.type === 'snapshot') {
        assert.equal(initialPersonal.data.totals.totalTokens, 0)
        assert.lengthOf(initialPersonal.data.points, 30)
      }

      // 3. Outsider attempting to subscribe to owner's organization receives E_ORGANIZATION_NOT_FOUND
      outsiderDashboard.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'organization',
          organizationId: orgId,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      const outsiderErr = await outsiderDashboard.next((m) => m.type === 'error')
      assert.equal(outsiderErr.type, 'error')
      if (outsiderErr.type === 'error') {
        assert.equal(outsiderErr.code, 'E_ORGANIZATION_NOT_FOUND')
        assert.equal(outsiderErr.scope, 'organization')
        assert.equal(outsiderErr.organizationId, orgId)
      }

      // 4. Owner sends 3 rapid streaming pulses over ingest WS -> dashboard WS receives one coalesced personal delta.
      for (const outTokens of [2_000, 6_000, 10_000]) {
        ownerIngest.ws.send(
          JSON.stringify({
            type: 'realtime',
            payload: {
              identityVersion: 2 as const,
              harness: 'claude-code',
              projectId: wire('live-stream-ui'),
              requests: [
                {
                  requestId: wire(`live-push-1-${suffix}`),
                  model: 'claude-sonnet-4-6',
                  inputTokens: 50_000,
                  outputTokens: outTokens,
                },
              ],
            },
          } satisfies TelemetryIngestWsClientMessage)
        )
      }

      const pushedPersonal = await ownerDashboard.next(
        (m) => m.type === 'delta' && m.scope === 'personal' && m.data.totals?.totalTokens === 60_000
      )
      if (initialPersonal.type !== 'snapshot' || pushedPersonal.type !== 'delta')
        throw new Error('Missing personal baseline or delta')
      const merged = applyRealtimeDelta(initialPersonal.data, pushedPersonal.data)
      assert.equal(merged.totals.requestCount, 1)
      assert.closeTo(merged.totals.estimatedCostUsd, 0.3, 1e-4)
      assert.equal(merged.rankings.projects?.[0]?.key, wire('live-stream-ui'))

      // 5. Dynamic organization subscribe over the SAME dashboard connection
      ownerDashboard.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'organization',
          organizationId: orgId,
        } satisfies TelemetryRealtimeWsClientMessage)
      )

      const initialOrg = await ownerDashboard.next(
        (m) => m.type === 'snapshot' && m.scope === 'organization' && m.organizationId === orgId
      )
      assert.equal(initialOrg.type, 'snapshot')
      if (initialOrg.type === 'snapshot') {
        assert.equal(initialOrg.data.totals.totalTokens, 60_000)
      }

      // 6. Teammate (`member`) sends tokens over their ingest WS -> owner's dashboard WS receives live organization push!
      memberIngest.ws.send(
        JSON.stringify({
          type: 'realtime',
          seq: 1,
          payload: {
            identityVersion: 2 as const,
            harness: 'opencode',
            projectId: wire('team-backend'),
            requests: [
              {
                requestId: wire(`member-live-1-${suffix}`),
                model: 'gpt-5.2',
                inputTokens: 100_000,
                outputTokens: 20_000,
              },
            ],
          },
        } satisfies TelemetryIngestWsClientMessage)
      )
      await memberIngest.next((m) => m.type === 'realtime_ack' && m.seq === 1)

      const pushedOrg = await ownerDashboard.next(
        (m) =>
          m.type === 'snapshot' &&
          m.scope === 'organization' &&
          m.organizationId === orgId &&
          m.data.totals.totalTokens === 180_000
      )
      assert.equal(pushedOrg.type, 'snapshot')
      if (pushedOrg.type === 'snapshot') {
        assert.equal(pushedOrg.data.totals.requestCount, 2)
        assert.isUndefined(pushedOrg.data.rankings.devices)
        assert.lengthOf(pushedOrg.data.rankings.members!, 2)
      }

      // 7. Unsubscribe from organization + ping/pong check
      ownerDashboard.ws.send(
        JSON.stringify({
          type: 'unsubscribe',
          scope: 'organization',
          organizationId: orgId,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      ownerDashboard.ws.send(
        JSON.stringify({
          type: 'ping',
          ts: 424242,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      const dashPong = await ownerDashboard.next((m) => m.type === 'pong')
      assert.deepEqual(dashPong, { type: 'pong', ts: 424242 })
    } finally {
      await Promise.all([
        ownerDashboard.close(),
        outsiderDashboard.close(),
        ownerIngest.close(),
        memberIngest.close(),
        ownerSession.cleanup(),
        outsiderSession.cleanup(),
      ])
    }
  })

  test('minute-bucket WS sends compact absolute updates alongside the legacy protocol and keeps organizations private', async ({
    assert,
  }) => {
    const session = await createWebSessionCookie(owner)
    const socket = await connectWs<TelemetryRealtimeWsServerMessage>(
      (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH,
      { Cookie: session.cookieHeader }
    )
    const ingest = await connectWs<TelemetryIngestWsServerMessage>(
      (await resolveWsBaseUrl()) + REALTIME_WS_INGEST_PATH,
      { Authorization: `Bearer ${ownerDeviceKey}` }
    )
    let reconnected: WsMessageQueue<TelemetryRealtimeWsServerMessage> | null = null
    const privateProjectIds = ['private-project-a', 'private-project-b', 'private-project-c'].map(
      (name) => wire(name + suffix)
    )
    const sameRequestId = wire(`bucket-same-request-${suffix}`)
    try {
      socket.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'personal',
          mode: 'delta',
          epoch: 71,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      socket.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'personal',
          mode: 'delta',
          bucketMode: 'minuteBuckets',
          epoch: 72,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      const [legacy, compact] = await Promise.all([
        socket.next((message) => message.type === 'snapshot' && message.epoch === 71),
        socket.next((message) => message.type === 'minute_snapshot' && message.epoch === 72),
      ])
      assert.equal(legacy.type, 'snapshot')
      assert.equal(compact.type, 'minute_snapshot')
      assert.include(socket.ws.extensions, 'permessage-deflate')
      assert.isBelow(JSON.stringify(compact).length, JSON.stringify(legacy).length)

      for (const [index, inputTokens] of [1000, 1500, 1600].entries()) {
        ingest.ws.send(
          JSON.stringify({
            type: 'realtime',
            seq: index + 1,
            payload: {
              identityVersion: 2 as const,
              projectId: privateProjectIds[index]!,
              requests: [
                {
                  requestId: sameRequestId,
                  model: 'gpt-5.2',
                  inputTokens,
                  outputTokens: 0,
                },
              ],
            },
          } satisfies TelemetryIngestWsClientMessage)
        )
      }
      await Promise.all(
        [1, 2, 3].map((seq) =>
          ingest.next((message) => message.type === 'realtime_ack' && message.seq === seq)
        )
      )

      const bucketDelta = await socket.next(
        (message) =>
          message.type === 'minute_delta' &&
          message.epoch === 72 &&
          message.buckets.some((row) => row[0] === 'total' && row[3] === 1600)
      )
      assert.equal(bucketDelta.type, 'minute_delta')
      if (bucketDelta.type === 'minute_delta') {
        assert.equal(
          bucketDelta.baseVersion,
          compact.type === 'minute_snapshot' ? compact.version : -1
        )
        assert.equal(bucketDelta.buckets.find((row) => row[0] === 'total')?.[3], 1600)
        assert.isNumber(bucketDelta.buckets.find((row) => row[0] === 'total')?.[4])
        assert.notInclude(JSON.stringify(bucketDelta), sameRequestId)
        assert.notInclude(JSON.stringify(bucketDelta), privateProjectIds[0]!)
        assert.notInclude(JSON.stringify(bucketDelta), privateProjectIds[1]!)
        // Without a directory entry the project is labelled by its short code only.
        assert.deepInclude(bucketDelta.labels, [
          'project',
          privateProjectIds[2]!,
          `项目 ${privateProjectIds[2]!.slice(0, 8)}`,
        ])
      }

      const legacyDelta = await socket.next(
        (message) => message.type === 'delta' && message.epoch === 71
      )
      assert.equal(legacyDelta.type, 'delta')

      socket.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'organization',
          organizationId: orgId,
          mode: 'delta',
          bucketMode: 'minuteBuckets',
          epoch: 73,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      const organizationSnapshot = await socket.next(
        (message) =>
          message.type === 'minute_snapshot' &&
          message.scope === 'organization' &&
          message.epoch === 73
      )
      assert.equal(organizationSnapshot.type, 'minute_snapshot')
      if (organizationSnapshot.type === 'minute_snapshot') {
        assert.isTrue(
          organizationSnapshot.buckets.every((row) => row[0] === 'total' || row[0] === 'member')
        )
        assert.notInclude(JSON.stringify(organizationSnapshot), ownerDeviceId)
        for (const secret of privateProjectIds)
          assert.notInclude(JSON.stringify(organizationSnapshot), secret)
        assert.notInclude(JSON.stringify(organizationSnapshot), sameRequestId)
      }

      await socket.close()
      reconnected = await connectWs<TelemetryRealtimeWsServerMessage>(
        (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH,
        { Cookie: session.cookieHeader }
      )
      reconnected.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'personal',
          mode: 'delta',
          bucketMode: 'minuteBuckets',
          epoch: 75,
        } satisfies TelemetryRealtimeWsClientMessage)
      )
      const reconnectSnapshot = await reconnected.next(
        (message) => message.type === 'minute_snapshot' && message.epoch === 75
      )
      assert.equal(reconnectSnapshot.type, 'minute_snapshot')
      if (reconnectSnapshot.type === 'minute_snapshot') {
        assert.equal(reconnectSnapshot.buckets.find((row) => row[0] === 'total')?.[3], 1600)
      }
    } finally {
      await Promise.all([socket.close(), reconnected?.close(), ingest.close(), session.cleanup()])
    }
  })
  test('personal projects stay private across HTTP and legacy dashboard sockets for every role', async ({
    assert,
    client,
  }) => {
    const secrets = ['secret-owner-' + suffix, 'secret-member-' + suffix].map(wire)
    const admin = await OrganizationMember.create({
      organizationId: orgId,
      userId: outsider.id,
      role: 'admin',
    })
    const users = [owner, member, outsider]
    const sessions = await Promise.all(users.map(createWebSessionCookie))
    const url = (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH
    const sockets: WsMessageQueue<TelemetryRealtimeWsServerMessage>[] = []
    const pulse = async (index: number, outputTokens: number) => {
      const res = await client
        .post(REALTIME_HTTP_INGEST_PATH)
        .header('X-TokTaken-Device-Key', [ownerDeviceKey, memberDeviceKey][index]!)
        .json({
          identityVersion: 2 as const,
          projectId: wire(secrets[index]!),
          requests: [
            {
              requestId: wire('private-' + index),
              model: 'gpt-5.2',
              inputTokens: 100,
              outputTokens,
            },
          ],
        })
      res.assertStatus(204)
    }
    const verifyOrg = (raw: string, data: OverviewRealtimeResponse, total: number) => {
      assert.deepEqual(Object.keys(data.rankings), ['members'])
      assert.lengthOf(data.rankings.members!, 2)
      assert.equal(data.totals.totalTokens, total)
      for (const value of [
        ...secrets,
        'secret-hint',
        'secret-alias',
        'projectNames',
        'projectId',
        '"projects"',
        '"devices"',
        ownerDeviceId,
        memberDeviceId,
      ]) {
        assert.notInclude(raw, value)
      }
    }
    const subscribe = {
      type: 'subscribe',
      scope: 'organization',
      organizationId: orgId,
      groupBy: 'projectKey',
      dimension: 'project',
      includeProjects: true,
    }
    const receiveOrg = async (
      socket: WsMessageQueue<TelemetryRealtimeWsServerMessage>,
      total: number
    ) => {
      const msg = await socket.next(
        (frame) =>
          frame.type === 'snapshot' &&
          frame.scope === 'organization' &&
          frame.data.totals.totalTokens === total
      )
      if (msg.type !== 'snapshot') throw new Error('Expected organization snapshot')
      verifyOrg(JSON.stringify(msg), msg.data, total)
    }
    try {
      for (const [index, projectId] of secrets.entries()) {
        const registered = await client
          .post('/api/v1/telemetry/project-labels')
          .header('X-TokTaken-Device-Key', [ownerDeviceKey, memberDeviceKey][index]!)
          .json({
            identityVersion: 2,
            labels: [{ projectId, maskedLabel: 'secret-hint', labelRevision: 1 }],
          })
        registered.assertStatus(200)
        const edited = await client
          .patch('/api/v1/me/projects/' + projectId)
          .loginAs(users[index]!)
          .json({ alias: 'secret-alias', aliasVersion: 0 })
        edited.assertStatus(200)
      }
      await pulse(0, 1)
      await pulse(1, 2)
      for (const [index, user] of users.entries()) {
        const socket = await connectWs<TelemetryRealtimeWsServerMessage>(url, {
          Cookie: sessions[index]!.cookieHeader,
        })
        sockets.push(socket)
        const res = await client
          .get('/api/v1/analytics/realtime/organizations/' + orgId)
          .qs({ groupBy: 'projectKey', projectKey: secrets[0], includeProjects: true })
          .loginAs(user)
        res.assertStatus(200)
        verifyOrg(res.text(), unwrapData(res.body()), 203)
        socket.ws.send(JSON.stringify(subscribe))
        await receiveOrg(socket, 203)
        const personal = await client.get('/api/v1/analytics/realtime/personal').loginAs(user)
        personal.assertStatus(200)
        socket.ws.send(JSON.stringify({ type: 'subscribe', scope: 'personal' }))
        const msg = await socket.next(
          (frame) => frame.type === 'snapshot' && frame.scope === 'personal'
        )
        if (msg.type !== 'snapshot') throw new Error('Expected personal snapshot')
        for (const data of [unwrapData<OverviewRealtimeResponse>(personal.body()), msg.data]) {
          assert.deepEqual(
            data.rankings.projects?.map((p) => p.key),
            secrets.slice(index, index + 1)
          )
          assert.notInclude(JSON.stringify(data), secrets[index === 0 ? 1 : 0]!)
        }
      }
      await pulse(1, 3)
      await Promise.all(sockets.map((socket) => receiveOrg(socket, 204)))
      for (const [index, socket] of sockets.entries()) {
        await socket.close()
        const fresh = await connectWs<TelemetryRealtimeWsServerMessage>(url, {
          Cookie: sessions[index]!.cookieHeader,
        })
        sockets[index] = fresh
        fresh.ws.send(JSON.stringify(subscribe))
        await receiveOrg(fresh, 204)
      }
    } finally {
      await Promise.all(sockets.map((socket) => socket.close()))
      await Promise.all(sessions.map((session) => session.cleanup()))
      await admin.delete()
    }
  })

  test('coalesced deltas match fresh analytics and legacy frames through revisions, late writes and deletion', async ({
    assert,
    client,
  }) => {
    const analytics = await app.container.make(TelemetryAnalyticsService)
    const devices = await app.container.make(DeviceService)
    const device = await devices.createDevice(owner.id, { name: 'Streaming Mac', kind: 'mac' })
    createdDeviceIds.push(device.device.id)
    const session = await createWebSessionCookie(owner)
    const url = (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH
    const open = () =>
      connectWs<TelemetryRealtimeWsServerMessage>(url, { Cookie: session.cookieHeader })
    const legacy = await open()
    const live = await open()
    const base = Math.floor(Date.now() / 60000) * 60000 + 15000
    let now = base
    const clock = mock.method(Date, 'now', () => now)
    const targets = [
      { scope: 'personal' },
      { scope: 'organization', organizationId: orgId },
    ] as const
    const baseline = new Map<string, { data: OverviewRealtimeResponse; version: number }>()
    const bytes = (msg: unknown) => Buffer.byteLength(JSON.stringify(msg))
    const sizes = targets.map(() => ({ initial: [0, 0], single: [0, 0], continuous: [0, 0] }))
    const input = (requestId: string, outputTokens: number, occurredAt = now) => ({
      requestId: wire(requestId),
      model: 'claude-sonnet-4-6',
      inputTokens: 7,
      outputTokens,
      occurredAt,
    })
    const post = async (requests: ReturnType<typeof input>[], projectKey = 'secret-owner-proj') => {
      const res = await client
        .post(REALTIME_HTTP_INGEST_PATH)
        .header('X-TokTaken-Device-Key', device.deviceKey)
        .json({ identityVersion: 2 as const, projectId: wire(projectKey), requests })
      res.assertStatus(204)
    }
    const compare = async (index: number, step: number) => {
      const target = targets[index]!
      const scope = target.scope
      const matches = (msg: TelemetryRealtimeWsServerMessage) =>
        msg.type !== 'pong' && msg.scope === scope
      const frame = await live.next(matches)
      const expected =
        target.scope === 'personal'
          ? await analytics.getPersonalRealtime(owner.id)
          : await analytics.getOrganizationRealtime(owner.id, orgId)
      const full =
        target.scope === 'organization'
          ? await legacy.next(matches)
          : { type: 'snapshot' as const, scope, data: expected, version: undefined }
      if (full.type !== 'snapshot') throw new Error('Expected snapshot')
      assert.deepEqual(full.data, expected)
      assert.isUndefined(full.version)
      if (scope === 'organization') {
        for (const key of [
          'secret-',
          'projects',
          'devices',
          device.device.id,
          'Streaming Mac',
          'requestId',
          'claude-sonnet',
        ]) {
          assert.notInclude(JSON.stringify(frame), key)
        }
      }
      const size = sizes[index]!
      if (step === 0) {
        if (frame.type !== 'snapshot' || !frame.version) throw new Error('Missing baseline')
        assert.equal(frame.epoch, index + 1)
        assert.deepEqual(frame.data, expected)
        size.initial = [bytes(full), bytes(frame)]
        baseline.set(scope, { data: frame.data, version: frame.version })
        return
      }
      if (frame.type !== 'delta')
        throw new Error('Repeated snapshot or unexpected frame ' + frame.type)
      const prior = baseline.get(scope)!
      assert.equal(frame.epoch, index + 1)
      assert.equal(frame.baseVersion, prior.version)
      assert.equal(frame.version, prior.version + 1)
      const data = applyRealtimeDelta(prior.data, frame.data)
      assert.deepEqual(data, expected)
      assert.deepEqual(applyRealtimeDelta(data, frame.data), data)
      baseline.set(scope, { data, version: frame.version })
      if (step > 0 && step <= 20) {
        assert.lengthOf(frame.data.points!, 1)
        if (step === 1) size.single = [bytes(full), bytes(frame)]
        size.continuous = [size.continuous[0]! + bytes(full), size.continuous[1]! + bytes(frame)]
      }
      return frame.data
    }
    const both = (step: number) => Promise.all([compare(0, step), compare(1, step)])
    try {
      await post([input('seed', 3, now - 60_000)])
      for (const [index, target] of targets.entries()) {
        if (target.scope === 'organization')
          legacy.ws.send(JSON.stringify({ type: 'subscribe', ...target }))
        live.ws.send(
          JSON.stringify({ type: 'subscribe', ...target, mode: 'delta', epoch: index + 1 })
        )
      }
      await both(0)
      for (let step = 1; step <= 20; step++) {
        now = base + Math.floor((step - 1) / 5) * 60_000 + step
        const id = 'stream-' + Math.floor((step - 1) / 5)
        await post([input(id, step * 113)])
        await both(step)
      }
      for (const [index, size] of sizes.entries()) {
        assert.isBelow(size.continuous[1]!, size.continuous[0]! / 3)
        console.log(
          'Dashboard bytes (uncompressed JSON, snapshot/delta) ' +
            targets[index]!.scope +
            ' ' +
            JSON.stringify(size)
        )
      }
      now++
      await post([input('stream-3', 2260)])
      await new Promise((resolve) => setTimeout(resolve, 350))
      assert.deepEqual(live.drain(), [])
      await post([input('late', 3, base), input('batch', 5, base + 60000)], 'secret-batch')
      const [late] = await both(21)
      assert.lengthOf(late!.points!, 2)
      const endedAt = new Date(base - 120000).toISOString()
      const turn = await client
        .post('/api/v1/ingest/turns')
        .header('X-TokTaken-Device-Key', device.deviceKey)
        .json({
          identityVersion: 2 as const,
          sessionId: wire('correct'),
          turnId: wire('correct'),
          harness: 'claude-code',
          projectId: wire('secret-final'),
          startedAt: endedAt,
          endedAt,
          durationMs: 1,
          requests: [
            {
              requestId: wire('stream-3'),
              type: 'main',
              model: 'claude-sonnet-4-6',
              startedAt: endedAt,
              durationMs: 1,
              usage: { inputTokens: 17, outputTokens: 3 },
            },
          ],
        })
      turn.assertStatus(201)
      const [correction] = await both(22)
      assert.lengthOf(correction!.points!, 2)
      await devices.updateDevice(owner.id, device.device.id, { name: 'Renamed Mac' })
      const renamed = await compare(0, 23)
      assert.deepEqual(Object.keys(renamed!).sort(), ['at', 'devices'])
      await devices.deleteDevice(owner.id, device.device.id)
      const [personal, organization] = await both(24)
      assert.deepEqual(personal!.devices!.remove, [device.device.id])
      assert.lengthOf(personal!.projects!.remove!, 3)
      assert.deepEqual(organization!.members!.remove, [String(owner.id)])
      assert.deepEqual(live.drain(), [])
      assert.deepEqual(legacy.drain(), [])
    } finally {
      clock.mock.restore()
      await Promise.all([live.close(), legacy.close()])
      await session.cleanup()
    }
  })

  test('silent rollover, shared deltas, resync and revocation preserve organization privacy for every role', async ({
    assert,
    client,
  }) => {
    const admin = await OrganizationMember.create({
      organizationId: orgId,
      userId: outsider.id,
      role: 'admin',
    })
    const users = [owner, member, outsider]
    const sessions = await Promise.all(users.map(createWebSessionCookie))
    const url = (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH
    const open = (index: number) =>
      connectWs<TelemetryRealtimeWsServerMessage>(url, { Cookie: sessions[index]!.cookieHeader })
    const sockets = await Promise.all(users.map((_, index) => open(index)))
    const analytics = await app.container.make(TelemetryAnalyticsService)
    const devices = await app.container.make(DeviceService)
    const device = await devices.createDevice(owner.id, { name: 'Private Mac', kind: 'mac' })
    createdDeviceIds.push(device.device.id)
    const start = Math.floor(Date.now() / 60000) * 60000
    let now = start + 58500
    const clock = mock.method(Date, 'now', () => now)
    const checkPrivacy = (msg: TelemetryRealtimeWsServerMessage) => {
      for (const key of [
        'projects',
        'devices',
        wire('secret-owner'),
        wire('secret-member'),
        'projectNames',
        device.device.id,
        memberDeviceId,
        'Private Mac',
        'requestId',
      ]) {
        assert.notInclude(JSON.stringify(msg), key)
      }
    }
    const pulse = async (isOwner: boolean, outputTokens: number, occurredAt = now) => {
      const res = await client
        .post(REALTIME_HTTP_INGEST_PATH)
        .header('X-TokTaken-Device-Key', isOwner ? device.deviceKey : memberDeviceKey)
        .json({
          identityVersion: 2 as const,
          projectId: wire(isOwner ? 'secret-owner' : 'secret-member'),
          requests: [
            {
              requestId: wire('revision'),
              inputTokens: 1,
              outputTokens,
              model: 'claude-sonnet-4-6',
              occurredAt,
            },
          ],
        })
      res.assertStatus(204)
    }
    const target = { scope: 'organization', organizationId: orgId }
    const subscribe = (index: number, epoch: number) => {
      sockets[index]!.ws.send(
        JSON.stringify({
          ...target,
          type: 'subscribe',
          mode: 'delta',
          epoch,
          groupBy: 'project',
          includeDevices: true,
          projects: ['secret-owner'],
        })
      )
    }
    const baseline = async (index: number, epoch: number) => {
      subscribe(index, epoch)
      const msg = await sockets[index]!.next()
      checkPrivacy(msg)
      if (msg.type !== 'snapshot' || !msg.version) throw new Error('Missing snapshot')
      assert.equal(msg.epoch, epoch)
      assert.deepEqual(msg.data, await analytics.getOrganizationRealtime(users[index]!.id, orgId))
      return { data: msg.data, version: msg.version }
    }
    try {
      await pulse(true, 2, start - 29 * 60000)
      await pulse(false, 2, start)
      const states = await Promise.all(sockets.map((_, i) => baseline(i, i + 1)))
      assert.equal(states[0]!.data.totals.estimatedCostUsd, 0.0001)
      assert.equal(
        states[0]!.data.points.reduce((sum, p) => sum + p.estimatedCostUsd, 0),
        0
      )
      const compare = async (rollover = false) => {
        const frames = await Promise.all(
          sockets.map(async (socket, i) => {
            const msg = await socket.next()
            checkPrivacy(msg)
            if (msg.type !== 'delta') throw new Error('Expected delta, received ' + msg.type)
            const previous = states[i]!
            assert.equal(msg.baseVersion, previous.version)
            if (rollover) {
              assert.isUndefined(msg.data.points)
              assert.deepEqual(msg.data.members?.remove, [String(owner.id)])
            }
            const data = applyRealtimeDelta(previous.data, msg.data)
            assert.deepEqual(data, await analytics.getOrganizationRealtime(users[i]!.id, orgId))
            states[i] = { data, version: msg.version }
            return msg.data
          })
        )
        assert.deepEqual(frames[1], frames[0])
        assert.deepEqual(frames[2], frames[0])
      }
      // No ingest or HTTP read while the gateway minute timer expires the oldest request.
      now = start + 60000
      await compare(true)
      await pulse(true, 5)
      await compare()
      await pulse(true, 8)
      await compare()
      await devices.deleteDevice(owner.id, device.device.id)
      await compare()
      for (const [i, socket] of sockets.entries()) {
        await baseline(i, 10 + i)
        await socket.close()
        sockets[i] = await open(i)
        await baseline(i, 20 + i)
      }
      const organizations = await app.container.make(OrganizationService)
      await organizations.removeMember(owner.id, orgId, outsider.id)
      const denied = await sockets[2]!.next()
      assert.include(denied, { type: 'error', code: 'E_ORGANIZATION_NOT_FOUND', epoch: 22 })
      subscribe(2, 33)
      assert.include(await sockets[2]!.next(), {
        type: 'error',
        code: 'E_ORGANIZATION_NOT_FOUND',
        epoch: 33,
      })
      await pulse(false, 9)
      for (const socket of sockets.slice(0, 2)) {
        const msg = await socket.next()
        checkPrivacy(msg)
        assert.equal(msg.type, 'delta')
      }
    } finally {
      clock.mock.restore()
      await Promise.all(sockets.map((socket) => socket.close()))
      await Promise.all(sessions.map((session) => session.cleanup()))
      if (!admin.$isDeleted) await admin.delete()
    }
  })

  test('rapid workspace switches isolate epochs and preserve member label corrections', async ({
    assert,
    client,
  }) => {
    const service = await app.container.make(OrganizationService)
    const analytics = await app.container.make(TelemetryAnalyticsService)
    const second = await service.createOrganization(owner.id, {
      name: 'Other Org',
      slug: 'second-' + suffix,
    })
    const session = await createWebSessionCookie(owner)
    const url = (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH
    const socket = await connectWs<TelemetryRealtimeWsServerMessage>(url, {
      Cookie: session.cookieHeader,
    })
    const previousName = member.displayName
    const now = Math.floor(Date.now() / 60000) * 60000 + 2000
    const clock = mock.method(Date, 'now', () => now)
    const send = (type: 'subscribe' | 'unsubscribe', epoch: number, organizationId?: number) =>
      socket.ws.send(
        JSON.stringify({
          type,
          scope: organizationId ? 'organization' : 'personal',
          organizationId,
          epoch,
          mode: 'delta',
        })
      )
    const pulse = async () => {
      const result = await client
        .post(REALTIME_HTTP_INGEST_PATH)
        .header('X-TokTaken-Device-Key', memberDeviceKey)
        .json({
          identityVersion: 2 as const,
          projectId: wire('secret-member'),
          requests: [
            {
              requestId: wire('active-member'),
              model: 'gpt-5.2',
              inputTokens: 111,
              outputTokens: 22,
              occurredAt: now,
            },
          ],
        })
      result.assertStatus(204)
    }
    try {
      await pulse()
      send('subscribe', 1)
      send('unsubscribe', 1)
      send('subscribe', 2, orgId)
      send('unsubscribe', 2, orgId)
      send('subscribe', 3, second.organization.id)
      send('subscribe', 4, orgId)
      send('subscribe', 5)
      const initial = await Promise.all(
        [3, 4, 5].map((epoch) =>
          socket.next((msg) => msg.type === 'snapshot' && msg.epoch === epoch)
        )
      )
      const [other, org, personal] = initial
      if (other?.type !== 'snapshot' || org?.type !== 'snapshot' || personal?.type !== 'snapshot')
        throw new Error('Missing baselines')
      assert.equal(other.data.totals.totalTokens, 0)
      assert.equal(org.data.totals.totalTokens, 133)
      assert.equal(personal.data.totals.totalTokens, 0)
      assert.notInclude(JSON.stringify(initial), wire('secret-member'))
      member.displayName = 'Renamed user'
      await member.save()
      await pulse()
      const label = await socket.next()
      if (label.type !== 'delta') throw new Error('Expected only a member rename')
      assert.equal(label.epoch, 4)
      assert.deepEqual(Object.keys(label.data).sort(), ['at', 'members'])
      assert.deepEqual(
        applyRealtimeDelta(org.data, label.data),
        await analytics.getOrganizationRealtime(owner.id, orgId)
      )
      send('subscribe', 6, orgId)
      const fresh = await socket.next()
      if (fresh.type !== 'snapshot') throw new Error('Expected resync')
      assert.equal(fresh.epoch, 6)
      assert.equal(fresh.version, label.version)
      assert.deepEqual(fresh.data, await analytics.getOrganizationRealtime(owner.id, orgId))
      assert.deepEqual(socket.drain(), [])
    } finally {
      clock.mock.restore()
      await socket.close()
      await session.cleanup()
      member.displayName = previousName
      await member.save()
      await Organization.query().where('id', second.organization.id).delete()
    }
  })
})
