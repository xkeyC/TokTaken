import { randomBytes, randomUUID } from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import {
  DEVICE_AUTH_CODE_PREFIX,
  DEVICE_AUTH_DEFAULT_POLL_INTERVAL_MS,
  DEVICE_AUTH_POLL_TOKEN_PREFIX,
  type ApproveDeviceAuthSessionResponse,
  type CreateDeviceAuthSessionResponse,
  type DeviceAuthSessionPreviewResponse,
  type ExchangeDeviceAuthCodeResponse,
  type PollDeviceAuthSessionResponse,
} from '@toktaken/shared'
import { DEVICE_KEY_PREFIX } from '#auth/device/device_key_generator'
import User from '#models/user'
import { computePkceChallenge } from '#services/device_auth_session_service'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

test.group('Device Authorization OAuth2 Flow API (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const createdSessionTokens: string[] = []
  const createdDeviceIds: string[] = []
  let owner: User

  group.setup(async () => {
    owner = await User.create({
      displayName: `CLI Auth Owner ${suffix}`,
      email: `cli-auth-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `cli-auth-${suffix}`,
    })
  })

  group.teardown(async () => {
    if (createdSessionTokens.length > 0) {
      await db.from('device_auth_sessions').whereIn('session_token', createdSessionTokens).delete()
    }
    if (createdDeviceIds.length > 0) {
      await db.from('devices').whereIn('id', createdDeviceIds).delete()
    }
    if (owner) {
      await owner.delete()
    }
  })

  test('completes full CLI URL creation -> poll(pending) -> web approval -> poll(approved) -> replay(exchanged) -> device key ingest auth', async ({
    client,
    assert,
  }) => {
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = computePkceChallenge(codeVerifier)

    // 1. CLI requests authorization URL (public endpoint)
    const createRes = await client.post('/api/v1/device-auth/sessions').json({
      suggestedName: `workstation-poll-${suffix}`,
      suggestedKind: 'mac',
      codeChallenge,
      clientName: 'toktaken-cli/0.2.0',
    })
    createRes.assertStatus(201)
    const session = unwrapData<CreateDeviceAuthSessionResponse>(createRes.body())
    createdSessionTokens.push(session.sessionToken)

    assert.isTrue(session.pollToken.startsWith(DEVICE_AUTH_POLL_TOKEN_PREFIX))
    assert.equal(session.pollIntervalMs, DEVICE_AUTH_DEFAULT_POLL_INTERVAL_MS)
    assert.include(session.authorizeUrl, `/authorize/device/${session.sessionToken}`)
    assert.notInclude(session.authorizeUrl, session.pollToken)

    // 2. Public preview returns pending state without leaking deviceKey
    const previewRes = await client.get(`/api/v1/device-auth/sessions/${session.sessionToken}`)
    previewRes.assertStatus(200)
    const preview = unwrapData<DeviceAuthSessionPreviewResponse>(previewRes.body())
    assert.equal(preview.status, 'pending')
    assert.equal(preview.suggestedName, `workstation-poll-${suffix}`)
    assert.equal(preview.suggestedKind, 'mac')
    assert.notProperty(preview, 'deviceKey')

    // 3. Initial CLI poll returns pending
    const pollPendingRes = await client.post('/api/v1/device-auth/poll').json({
      pollToken: session.pollToken,
      codeVerifier,
    })
    pollPendingRes.assertStatus(200)
    const pollPending = unwrapData<PollDeviceAuthSessionResponse>(pollPendingRes.body())
    assert.equal(pollPending.status, 'pending')
    if (pollPending.status === 'pending') {
      assert.equal(pollPending.pollIntervalMs, DEVICE_AUTH_DEFAULT_POLL_INTERVAL_MS)
    }

    // 4. Unauthenticated approval is blocked
    const unauthApprove = await client
      .post(`/api/v1/device-auth/sessions/${session.sessionToken}/approve`)
      .json({ name: `Laptop Poll ${suffix}`, kind: 'mac' })
    unauthApprove.assertStatus(401)

    // 5. Logged-in user approves and creates device (returns deviceKey for subtle fallback copy)
    const approveRes = await client
      .post(`/api/v1/device-auth/sessions/${session.sessionToken}/approve`)
      .loginAs(owner)
      .json({
        name: `Laptop Poll ${suffix}`,
        kind: 'mac',
        description: 'Authorized via CLI PKCE polling flow',
      })
    approveRes.assertStatus(200)
    const approved = unwrapData<ApproveDeviceAuthSessionResponse>(approveRes.body())
    createdDeviceIds.push(approved.device.id)

    assert.equal(approved.device.name, `Laptop Poll ${suffix}`)
    assert.isTrue(approved.deviceKey.startsWith(DEVICE_KEY_PREFIX))
    assert.isTrue(approved.authorizationCode.startsWith(DEVICE_AUTH_CODE_PREFIX))

    // 6. CLI poll returns approved + real device key once
    const pollApprovedRes = await client.post('/api/v1/device-auth/poll').json({
      pollToken: session.pollToken,
      codeVerifier,
    })
    pollApprovedRes.assertStatus(200)
    const pollApproved = unwrapData<PollDeviceAuthSessionResponse>(pollApprovedRes.body())
    assert.equal(pollApproved.status, 'approved')
    if (pollApproved.status !== 'approved') {
      throw new Error('Expected approved poll response')
    }
    assert.equal(pollApproved.device.id, approved.device.id)
    assert.equal(pollApproved.deviceKey, approved.deviceKey)

    // 7. Replay poll returns exchanged (no key leaked)
    const pollReplayRes = await client.post('/api/v1/device-auth/poll').json({
      pollToken: session.pollToken,
      codeVerifier,
    })
    pollReplayRes.assertStatus(200)
    const pollReplay = unwrapData<PollDeviceAuthSessionResponse>(pollReplayRes.body())
    assert.deepEqual(pollReplay, { status: 'exchanged' })

    // 8. Polled device key works on /api/v1/ingest/turns (passes auth -> reaches version check 426)
    const ingestRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${pollApproved.deviceKey}`)
      .json({} as never)
    ingestRes.assertStatus(426)
  })

  test('retains legacy manual code exchange endpoint for backward compatibility', async ({
    client,
    assert,
  }) => {
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = computePkceChallenge(codeVerifier)

    const createRes = await client.post('/api/v1/device-auth/sessions').json({
      suggestedName: `workstation-${suffix}`,
      suggestedKind: 'mac',
      codeChallenge,
      clientName: 'toktaken-cli/0.1.0',
    })
    createRes.assertStatus(201)
    const session = unwrapData<CreateDeviceAuthSessionResponse>(createRes.body())
    createdSessionTokens.push(session.sessionToken)

    const approveRes = await client
      .post(`/api/v1/device-auth/sessions/${session.sessionToken}/approve`)
      .loginAs(owner)
      .json({
        name: `Laptop ${suffix}`,
        kind: 'mac',
        description: 'Authorized via legacy CLI exchange flow',
      })
    approveRes.assertStatus(200)
    const approved = unwrapData<ApproveDeviceAuthSessionResponse>(approveRes.body())
    createdDeviceIds.push(approved.device.id)

    const exchangeRes = await client.post('/api/v1/device-auth/exchange').json({
      sessionToken: session.sessionToken,
      authorizationCode: approved.authorizationCode,
      codeVerifier,
    })
    exchangeRes.assertStatus(200)
    const exchanged = unwrapData<ExchangeDeviceAuthCodeResponse>(exchangeRes.body())
    assert.equal(exchanged.device.id, approved.device.id)
    assert.equal(exchanged.deviceKey, approved.deviceKey)

    const replayRes = await client.post('/api/v1/device-auth/exchange').json({
      sessionToken: session.sessionToken,
      authorizationCode: approved.authorizationCode,
      codeVerifier,
    })
    replayRes.assertStatus(409)
  })
})
