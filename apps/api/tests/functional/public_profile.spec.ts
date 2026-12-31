import { wire } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type {
  AuthSessionResponse,
  CreateDeviceResponse,
  PublicLeaderboardResponse,
  PublicProfileResponse,
  UpdateProfileVisibilityResponse,
} from '@toktaken/shared'
import User from '#models/user'
import PublicProfileIdCodec, { PUBLIC_PROFILE_ID_PATTERN } from '#services/public_profile_id_codec'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

function getErrorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code
}

test.group('Public Profile Visibility & Showcase API (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const legacySlug = `pub-user-${suffix}`
  const createdDeviceIds: string[] = []
  const idCodec = new PublicProfileIdCodec()
  let owner: User
  let publicId: string

  group.setup(async () => {
    owner = await User.create({
      displayName: `Public Showcase ${suffix}`,
      email: `pub-${suffix}@toktaken.test`,
      phoneNumber: '+8613900001234',
      avatarUrl: null,
      personalSlug: legacySlug,
      isPublic: false,
    })
    publicId = idCodec.encode(owner.id)
  })

  group.teardown(async () => {
    await cleanupTelemetryForTest({
      deviceIds: createdDeviceIds,
      userIds: [owner?.id],
    })
    if (createdDeviceIds.length > 0) {
      await db.from('devices').whereIn('id', createdDeviceIds).delete()
    }
    if (owner) {
      await owner.delete()
    }
  })

  test('gates public profile behind isPublic toggle and returns privacy-safe telemetry', async ({
    client,
    assert,
  }) => {
    // 1. Default private state returns 404 to unauthenticated visitors
    const initialPublicRes = await client.get(`/api/v1/public/profiles/${publicId}`)
    initialPublicRes.assertStatus(404)
    assert.equal(getErrorCode(initialPublicRes.body()), 'E_PUBLIC_PROFILE_NOT_FOUND')

    // Legacy username slug is always rejected with 404
    const legacySlugRes = await client.get(`/api/v1/public/profiles/${legacySlug}`)
    legacySlugRes.assertStatus(404)
    assert.equal(getErrorCode(legacySlugRes.body()), 'E_PUBLIC_PROFILE_NOT_FOUND')

    // 2. Unauthenticated visibility toggle & share-preview are rejected with 401
    const unauthToggle = await client
      .patch('/api/v1/account/profile/visibility')
      .json({ isPublic: true })
    unauthToggle.assertStatus(401)

    const unauthPreview = await client.get('/api/v1/account/profile/share-preview')
    unauthPreview.assertStatus(401)

    // 3. Ingest one real turn so public showcase returns live aggregated stats
    const deviceRes = await client.post('/api/v1/devices').loginAs(owner).json({
      name: 'Secret Laptop Name',
      kind: 'mac',
    })
    deviceRes.assertStatus(201)
    const createdDevice = unwrapData<CreateDeviceResponse>(deviceRes.body())
    createdDeviceIds.push(createdDevice.device.id)

    const now = new Date()
    const turnId = `pub-turn-${randomUUID().slice(0, 8)}`
    const ingestRes = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${createdDevice.deviceKey}`)
      .json({
        identityVersion: 2 as const,
        turnId: wire(turnId),
        harness: 'claude-code',
        sessionId: wire('secret-session-1'),
        projectId: wire('secret-internal-project'),
        startedAt: new Date(now.getTime() - 12_000).toISOString(),
        endedAt: now.toISOString(),
        durationMs: 12_000,
        requests: [
          {
            requestId: wire(`req-${turnId}`),
            model: 'claude-sonnet-4-5',
            provider: 'anthropic',
            type: 'main' as const,
            durationMs: 3200,
            reasoningEffort: 'high',
            usage: {
              inputTokens: 1000,
              outputTokens: 500,
              reasoningTokens: 200,
              cacheReadTokens: 4000,
              cacheWriteTokens: 500,
            },
          },
        ],
      })
    ingestRes.assertStatus(201)
    const projectId = wire('secret-internal-project')
    const label = await client
      .post('/api/v1/telemetry/project-labels')
      .header('X-TokTaken-Device-Key', createdDevice.deviceKey)
      .json({
        identityVersion: 2,
        labels: [{ projectId, maskedLabel: 'secret-hint', labelRevision: 1 }],
      })
    label.assertStatus(200)
    const patch = await client
      .patch('/api/v1/me/projects/' + projectId)
      .loginAs(owner)
      .json({ alias: 'secret-alias', aliasVersion: 0 })
    patch.assertStatus(200)

    // 3b. Authenticated private user (isPublic: false) can still fetch own share-preview
    // while public profile route continues to return 404
    const privatePreviewRes = await client
      .get('/api/v1/account/profile/share-preview?range=last_30d')
      .loginAs(owner)
    privatePreviewRes.assertStatus(200)
    const privatePreview = unwrapData<PublicProfileResponse>(privatePreviewRes.body())
    assert.equal(privatePreview.profile.displayName, owner.displayName)
    assert.equal(privatePreview.profile.personalSlug, publicId)
    assert.equal(privatePreview.summary.totalTokens, 6000)
    assert.equal(privatePreview.summary.turnCount, 1)
    assert.equal(privatePreview.topModel?.key, 'claude-sonnet-4-5')
    assert.equal(privatePreview.topHarness?.key, 'claude-code')
    const privatePreviewSerialized = JSON.stringify(privatePreview)
    assert.notInclude(privatePreviewSerialized, owner.email!)
    assert.notInclude(privatePreviewSerialized, owner.phoneNumber!)
    assert.notInclude(privatePreviewSerialized, legacySlug)
    assert.notInclude(privatePreviewSerialized, 'Secret Laptop Name')
    assert.notInclude(privatePreviewSerialized, wire('secret-internal-project'))
    assert.notInclude(privatePreviewSerialized, 'estimatedCostUsd')

    const stillPrivatePublicRes = await client.get(`/api/v1/public/profiles/${publicId}`)
    stillPrivatePublicRes.assertStatus(404)

    // 4. Enable public visibility as owner
    const enableRes = await client
      .patch('/api/v1/account/profile/visibility')
      .loginAs(owner)
      .json({ isPublic: true })
    enableRes.assertStatus(200)
    const enabled = unwrapData<UpdateProfileVisibilityResponse>(enableRes.body())
    assert.isTrue(enabled.isPublic)
    assert.equal(enabled.personalSlug, publicId)
    assert.match(enabled.personalSlug ?? '', PUBLIC_PROFILE_ID_PATTERN)
    assert.notEqual(enabled.personalSlug, legacySlug)

    // Session reflects isPublic: true and encrypted public profile ID
    const sessionRes = await client.get('/api/v1/auth/session').loginAs(owner)
    sessionRes.assertStatus(200)
    const session = unwrapData<AuthSessionResponse>(sessionRes.body())
    assert.isTrue(session.user?.isPublic)
    assert.equal(session.user?.personalSlug, publicId)

    // 5. Unauthenticated visitor can now read public profile showcase via encrypted short ID
    const publicRes = await client.get(`/api/v1/public/profiles/${publicId}?range=last_30d`)
    publicRes.assertStatus(200)
    const showcase = unwrapData<PublicProfileResponse>(publicRes.body())

    assert.equal(showcase.profile.displayName, owner.displayName)
    assert.equal(showcase.profile.personalSlug, publicId)
    assert.equal(showcase.summary.totalTokens, 6000)
    assert.equal(showcase.summary.turnCount, 1)
    assert.equal(showcase.summary.requestCount, 1)
    assert.equal(showcase.summary.totalTurnDurationMs, 12_000)
    assert.equal(showcase.topModel?.key, 'claude-sonnet-4-5')
    assert.equal(showcase.topHarness?.key, 'claude-code')
    assert.equal(showcase.reasoningEfforts[0]?.key, 'high')
    assert.equal(showcase.heatmap.days.length, 365)
    assert.isAtLeast(showcase.heatmap.summary.activeDays, 1)

    // Strictly verify zero sensitive/private data leakage (including legacy username slug)
    const serialized = JSON.stringify(showcase)
    assert.notInclude(serialized, owner.email!)
    assert.notInclude(serialized, owner.phoneNumber!)
    assert.notInclude(serialized, legacySlug)
    assert.notInclude(serialized, 'Secret Laptop Name')
    assert.notInclude(serialized, wire('secret-internal-project'))
    assert.notInclude(serialized, 'projectId')
    assert.notInclude(serialized, 'projectNames')
    assert.notInclude(serialized, 'secret-hint')
    assert.notInclude(serialized, 'secret-alias')
    assert.notInclude(serialized, 'estimatedCostUsd')

    // 5b. Unauthenticated public leaderboard includes the opted-in public user with encrypted short ID
    const boardWhilePublicRes = await client.get(
      '/api/v1/public/leaderboard?range=last_30d&sortBy=tokens'
    )
    boardWhilePublicRes.assertStatus(200)
    const boardWhilePublic = unwrapData<PublicLeaderboardResponse>(boardWhilePublicRes.body())
    const foundEntry = boardWhilePublic.entries.find((item) => item.personalSlug === publicId)
    assert.isDefined(foundEntry)
    assert.equal(foundEntry?.totalTokens, 6000)
    assert.equal(foundEntry?.topModel, 'claude-sonnet-4-5')
    assert.equal(foundEntry?.topHarness, 'claude-code')

    // Model & harness rankings include the opted-in public usage
    const foundModel = boardWhilePublic.modelRankings.find(
      (item) => item.key === 'claude-sonnet-4-5'
    )
    assert.isDefined(foundModel)
    assert.isAtLeast(foundModel?.totalTokens ?? 0, 6000)
    assert.isAtLeast(foundModel?.developerCount ?? 0, 1)
    assert.equal(foundModel?.topCompanion, 'claude-code')

    const foundHarness = boardWhilePublic.harnessRankings.find((item) => item.key === 'claude-code')
    assert.isDefined(foundHarness)
    assert.isAtLeast(foundHarness?.totalTokens ?? 0, 6000)
    assert.isAtLeast(foundHarness?.developerCount ?? 0, 1)
    assert.isString(foundHarness?.topCompanion)

    const boardSerialized = JSON.stringify(boardWhilePublic)
    assert.notInclude(boardSerialized, owner.email!)
    assert.notInclude(boardSerialized, legacySlug)
    assert.notInclude(boardSerialized, 'estimatedCostUsd')

    // 6. Disabling visibility immediately returns 404 again and removes user from leaderboard
    const disableRes = await client
      .patch('/api/v1/account/profile/visibility')
      .loginAs(owner)
      .json({ isPublic: false })
    disableRes.assertStatus(200)

    const afterDisableRes = await client.get(`/api/v1/public/profiles/${publicId}`)
    afterDisableRes.assertStatus(404)
    assert.equal(getErrorCode(afterDisableRes.body()), 'E_PUBLIC_PROFILE_NOT_FOUND')

    const boardAfterDisableRes = await client.get(
      '/api/v1/public/leaderboard?range=last_30d&sortBy=tokens'
    )
    boardAfterDisableRes.assertStatus(200)
    const boardAfterDisable = unwrapData<PublicLeaderboardResponse>(boardAfterDisableRes.body())
    assert.isUndefined(boardAfterDisable.entries.find((item) => item.personalSlug === publicId))
  })
})
