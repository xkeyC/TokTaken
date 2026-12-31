import { wire } from '#tests/helpers/wire'
import { randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import type {
  CreateDeviceResponse,
  DeviceListResponse,
  DeviceSummary,
  RotateDeviceKeyResponse,
} from '@toktaken/shared'
import { DEVICE_KEY_PREFIX } from '#auth/device/device_key_generator'
import Organization from '#models/organization'
import OrganizationMember from '#models/organization_member'
import User from '#models/user'
import OrganizationService from '#services/organization_service'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'

function unwrapData<T>(body: unknown): T {
  return (body as { data: T }).data
}

function getErrorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code
}

test.group('Devices CRUD & Key Lifecycle API (PostgreSQL functional)', (group) => {
  const suffix = randomUUID().slice(0, 8)
  const createdDeviceIds: string[] = []
  let owner: User
  let member: User
  let outsider: User
  let orgId: number

  group.setup(async () => {
    owner = await User.create({
      displayName: `Device Owner ${suffix}`,
      email: `dev-owner-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `dev-owner-${suffix}`,
    })
    member = await User.create({
      displayName: `Device Member ${suffix}`,
      email: `dev-member-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `dev-member-${suffix}`,
    })
    outsider = await User.create({
      displayName: `Device Outsider ${suffix}`,
      email: `dev-outsider-${suffix}@toktaken.test`,
      phoneNumber: null,
      avatarUrl: null,
      personalSlug: `dev-outsider-${suffix}`,
    })

    const orgService = await app.container.make(OrganizationService)
    const created = await orgService.createOrganization(owner.id, {
      name: `Device Org ${suffix}`,
      slug: `dev-org-${suffix}`,
    })
    orgId = created.organization.id
    await OrganizationMember.create({
      organizationId: orgId,
      userId: member.id,
      role: 'member',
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
      if (user) await user.delete()
    }
  })

  test('supports personal device register, list, update, rotate-key, revoke, delete, and isolation', async ({
    client,
    assert,
  }) => {
    // Unauthenticated rejected
    const unauth = await client.get('/api/v1/devices')
    unauth.assertStatus(401)

    // Register personal device
    const createRes = await client.post('/api/v1/devices').loginAs(owner).json({
      name: 'MacBook Pro M4',
      kind: 'mac',
      description: '主力开发机',
    })
    createRes.assertStatus(201)
    const created = unwrapData<CreateDeviceResponse>(createRes.body())
    createdDeviceIds.push(created.device.id)

    assert.isTrue(created.deviceKey.startsWith(DEVICE_KEY_PREFIX))
    assert.equal(created.device.name, 'MacBook Pro M4')
    assert.equal(created.device.kind, 'mac')
    assert.equal(created.device.description, '主力开发机')
    assert.equal(created.device.status, 'active')
    assert.equal(created.device.scopeType, 'personal')
    assert.isNull(created.device.organizationId)

    // List personal devices
    const listRes = await client.get('/api/v1/devices').loginAs(owner)
    listRes.assertStatus(200)
    const list = unwrapData<DeviceListResponse>(listRes.body())
    assert.isTrue(list.devices.some((d) => d.id === created.device.id))

    // Other user cannot view or modify personal device
    const outsiderShow = await client.get(`/api/v1/devices/${created.device.id}`).loginAs(outsider)
    outsiderShow.assertStatus(403)
    assert.equal(getErrorCode(outsiderShow.body()), 'E_DEVICE_ACCESS_DENIED')

    // Update device metadata
    const updateRes = await client
      .patch(`/api/v1/devices/${created.device.id}`)
      .loginAs(owner)
      .json({
        name: 'MacBook Studio M4',
        kind: 'desktop',
        description: null,
      })
    updateRes.assertStatus(200)
    const updated = unwrapData<DeviceSummary>(updateRes.body())
    assert.equal(updated.name, 'MacBook Studio M4')
    assert.equal(updated.kind, 'desktop')
    assert.isNull(updated.description)

    // Rotate device key
    const rotateRes = await client
      .post(`/api/v1/devices/${created.device.id}/rotate-key`)
      .loginAs(owner)
    rotateRes.assertStatus(200)
    const rotated = unwrapData<RotateDeviceKeyResponse>(rotateRes.body())
    assert.notEqual(rotated.deviceKey, created.deviceKey)
    assert.equal(rotated.device.keyPrefix, rotated.deviceKey.slice(0, 15))
    assert.isNotNull(rotated.device.keyRotatedAt)

    // Revoke device
    const revokeRes = await client
      .post(`/api/v1/devices/${created.device.id}/revoke`)
      .loginAs(owner)
    revokeRes.assertStatus(200)
    const revoked = unwrapData<DeviceSummary>(revokeRes.body())
    assert.equal(revoked.status, 'revoked')
    assert.isNotNull(revoked.revokedAt)

    // Revoked device cannot rotate key or revoke again
    const rotateRevoked = await client
      .post(`/api/v1/devices/${created.device.id}/rotate-key`)
      .loginAs(owner)
    rotateRevoked.assertStatus(409)
    assert.equal(getErrorCode(rotateRevoked.body()), 'E_DEVICE_ALREADY_REVOKED')

    // Delete device
    const deleteRes = await client.delete(`/api/v1/devices/${created.device.id}`).loginAs(owner)
    deleteRes.assertStatus(204)

    const afterDelete = await client.get(`/api/v1/devices/${created.device.id}`).loginAs(owner)
    afterDelete.assertStatus(404)
  })

  test('enforces organization RBAC for organization devices', async ({ client, assert }) => {
    // Plain member cannot create org device
    const memberCreate = await client.post('/api/v1/devices').loginAs(member).json({
      name: 'CI Runner 1',
      kind: 'vm',
      organizationId: orgId,
    })
    memberCreate.assertStatus(403)

    // Owner creates org device
    const ownerCreate = await client.post('/api/v1/devices').loginAs(owner).json({
      name: 'GPU Cluster Node',
      kind: 'server',
      organizationId: orgId,
    })
    ownerCreate.assertStatus(201)
    const created = unwrapData<CreateDeviceResponse>(ownerCreate.body())
    createdDeviceIds.push(created.device.id)
    assert.equal(created.device.scopeType, 'organization')
    assert.equal(created.device.organizationId, orgId)

    // Member can list org devices, outsider cannot
    const memberList = await client
      .get('/api/v1/devices')
      .qs({ organizationId: orgId })
      .loginAs(member)
    memberList.assertStatus(200)
    const memberDevices = unwrapData<DeviceListResponse>(memberList.body()).devices
    assert.isTrue(memberDevices.some((d) => d.id === created.device.id))

    const outsiderList = await client
      .get('/api/v1/devices')
      .qs({ organizationId: orgId })
      .loginAs(outsider)
    outsiderList.assertStatus(403)

    // Member cannot rotate key on org device
    const memberRotate = await client
      .post(`/api/v1/devices/${created.device.id}/rotate-key`)
      .loginAs(member)
    memberRotate.assertStatus(403)

    // Owner cleans up org device
    const ownerDelete = await client.delete(`/api/v1/devices/${created.device.id}`).loginAs(owner)
    ownerDelete.assertStatus(204)
  })

  test('purges all telemetry turns and requests produced by a deleted device without touching other devices', async ({
    client,
    assert,
  }) => {
    const firstCreate = await client.post('/api/v1/devices').loginAs(owner).json({
      name: 'Device To Delete',
      kind: 'mac',
    })
    firstCreate.assertStatus(201)
    const first = unwrapData<CreateDeviceResponse>(firstCreate.body())
    createdDeviceIds.push(first.device.id)

    const secondCreate = await client.post('/api/v1/devices').loginAs(owner).json({
      name: 'Device To Keep',
      kind: 'desktop',
    })
    secondCreate.assertStatus(201)
    const second = unwrapData<CreateDeviceResponse>(secondCreate.body())
    createdDeviceIds.push(second.device.id)

    const ingestPayload = (turnId: string) => ({
      identityVersion: 2 as const,
      sessionId: wire(`sess-purge-${suffix}`),
      turnId: wire(turnId),
      harness: 'claude-code',
      endedAt: new Date().toISOString(),
      durationMs: 1200,
      requests: [
        {
          requestId: wire(`${turnId}-req-1`),
          model: 'claude-sonnet-4-6',
          type: 'main' as const,
          durationMs: 1200,
          usage: { inputTokens: 200, outputTokens: 100 },
        },
      ],
    })

    const ingestFirst = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${first.deviceKey}`)
      .json(ingestPayload(`turn-del-${suffix}`))
    ingestFirst.assertStatus(201)

    const ingestSecond = await client
      .post('/api/v1/ingest/turns')
      .header('Authorization', `Bearer ${second.deviceKey}`)
      .json(ingestPayload(`turn-keep-${suffix}`))
    ingestSecond.assertStatus(201)

    const deleteRes = await client.delete(`/api/v1/devices/${first.device.id}`).loginAs(owner)
    deleteRes.assertStatus(204)

    const [deletedTurns, deletedReqs, keptTurns, keptReqs] = await Promise.all([
      db.from('telemetry_turns').where('device_id', first.device.id).count('* as total'),
      db.from('telemetry_requests').where('device_id', first.device.id).count('* as total'),
      db.from('telemetry_turns').where('device_id', second.device.id).count('* as total'),
      db.from('telemetry_requests').where('device_id', second.device.id).count('* as total'),
    ])

    assert.equal(Number(deletedTurns[0]?.total ?? 0), 0)
    assert.equal(Number(deletedReqs[0]?.total ?? 0), 0)
    assert.equal(Number(keptTurns[0]?.total ?? 0), 1)
    assert.equal(Number(keptReqs[0]?.total ?? 0), 1)
  })
})
