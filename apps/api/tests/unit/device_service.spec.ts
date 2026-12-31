import ProjectRepository from '#repositories/project_repository'
import { wire } from '#tests/helpers/wire'
import { test } from '@japa/runner'
import type {
  DeviceStatus,
  HealthDependencyStatus,
  TelemetryBreakdownItem,
  TelemetryBreakdownQuery,
  TelemetryFilterValues,
  TelemetryFilterValuesQuery,
  TelemetryRecentTurnItem,
  TelemetryRecentTurnsQuery,
  TelemetrySummaryMetrics,
  TelemetrySummaryQuery,
  TelemetryTimeSeriesPoint,
  TelemetryTimeSeriesQuery,
  TelemetryTurnBatchIngestResponse,
  TelemetryTurnIngestInput,
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import { DateTime } from 'luxon'
import DeviceKeyGenerator, { DEVICE_KEY_PREFIX } from '#auth/device/device_key_generator'
import type {
  AuthenticatedDeviceContext,
  CreateDeviceRecordDto,
  RotateDeviceKeyRecordDto,
  UpdateDeviceRecordDto,
} from '#dtos/device_dto'
import { OrganizationAccessDeniedException } from '#exceptions/auth_exception'
import {
  DeviceAccessDeniedException,
  DeviceAlreadyRevokedException,
  DeviceNotFoundException,
  InvalidDeviceKeyException,
} from '#exceptions/device_exception'
import Device from '#models/device'
import OrganizationMember from '#models/organization_member'
import type DeviceRepository from '#repositories/device_repository'
import type OrganizationRepository from '#repositories/organization_repository'
import DeviceAuthService from '#services/device_auth_service'
import DeviceService from '#services/device_service'
import ModelPricingService from '#services/model_pricing_service'
import TelemetryIngestService from '#services/telemetry_ingest_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'

class InMemoryDeviceRepository {
  readonly records = new Map<string, Device>()
  readonly touchCalls: Array<{ deviceId: string; ipAddress: string | null }> = []
  failTouchLastSeen = false

  async listPersonalByOwner(userId: number, status?: DeviceStatus): Promise<Device[]> {
    return Array.from(this.records.values()).filter(
      (device) =>
        device.ownerUserId === userId &&
        device.organizationId === null &&
        (!status || device.status === status)
    )
  }

  async listByOrganization(organizationId: number, status?: DeviceStatus): Promise<Device[]> {
    return Array.from(this.records.values()).filter(
      (device) => device.organizationId === organizationId && (!status || device.status === status)
    )
  }

  async findById(deviceId: string): Promise<Device | null> {
    return this.records.get(deviceId) ?? null
  }

  async findByKeyHash(keyHash: string): Promise<Device | null> {
    for (const device of this.records.values()) {
      if (device.keyHash === keyHash) {
        return device
      }
    }
    return null
  }

  async create(record: CreateDeviceRecordDto): Promise<Device> {
    const device = new Device()
    device.id = record.id
    device.ownerUserId = record.ownerUserId
    device.organizationId = record.organizationId
    device.name = record.name
    device.kind = record.kind
    device.description = record.description
    device.status = record.status
    device.keyPrefix = record.keyPrefix
    device.keyHash = record.keyHash
    device.keyRotatedAt = null
    device.lastSeenAt = null
    device.lastSeenIp = null
    device.revokedAt = null
    device.createdAt = DateTime.utc()
    device.updatedAt = device.createdAt
    this.records.set(device.id, device)
    return device
  }

  async update(device: Device, patch: UpdateDeviceRecordDto): Promise<Device> {
    if (patch.name !== undefined) device.name = patch.name
    if (patch.kind !== undefined) device.kind = patch.kind
    if (patch.description !== undefined) device.description = patch.description
    device.updatedAt = DateTime.utc()
    return device
  }

  async rotateKey(device: Device, payload: RotateDeviceKeyRecordDto): Promise<Device> {
    device.keyPrefix = payload.keyPrefix
    device.keyHash = payload.keyHash
    device.keyRotatedAt = payload.keyRotatedAt
    device.updatedAt = DateTime.utc()
    return device
  }

  async revoke(device: Device, revokedAt: DateTime): Promise<Device> {
    device.status = 'revoked'
    device.revokedAt = revokedAt
    device.updatedAt = DateTime.utc()
    return device
  }

  async delete(device: Device): Promise<void> {
    this.records.delete(device.id)
  }

  async touchLastSeen(deviceId: string, ipAddress?: string | null): Promise<void> {
    if (this.failTouchLastSeen) {
      throw new Error('transient db write error')
    }
    this.touchCalls.push({ deviceId, ipAddress: ipAddress ?? null })
    const device = this.records.get(deviceId)
    if (device) {
      device.lastSeenAt = DateTime.utc()
      device.lastSeenIp = ipAddress ?? null
    }
  }
}

class InMemoryOrganizationRepository {
  readonly memberships = new Map<string, OrganizationMember>()

  addMembership(organizationId: number, userId: number, role: string): void {
    const member = new OrganizationMember()
    member.organizationId = organizationId
    member.userId = userId
    member.role = role
    this.memberships.set(`${organizationId}:${userId}`, member)
  }

  async findMembership(organizationId: number, userId: number): Promise<OrganizationMember | null> {
    return this.memberships.get(`${organizationId}:${userId}`) ?? null
  }
}

class RecordingTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'memory'
  readonly ingestedTurns: TelemetryTurnIngestRecord[] = []
  readonly deletedDeviceIds: string[] = []

  async ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
    this.ingestedTurns.push(record)
    return {
      turnId: record.turn.turnId,
      sessionId: record.turn.sessionId,
      deviceId: record.turn.deviceId,
      acceptedRequests: record.requests.length,
      duplicate: false,
      driver: this.driverName,
    }
  }

  async ingestTurnBatch(
    records: readonly TelemetryTurnIngestRecord[]
  ): Promise<TelemetryTurnBatchIngestResponse> {
    const results: TelemetryTurnIngestResponse[] = []
    let acceptedRequests = 0
    for (const record of records) {
      const res = await this.ingestTurn(record)
      results.push(res)
      acceptedRequests += res.acceptedRequests
    }
    return {
      totalTurns: records.length,
      acceptedTurns: records.length,
      duplicateTurns: 0,
      acceptedRequests,
      driver: this.driverName,
      results,
    }
  }

  async queryTimeSeries(_query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    return []
  }

  async querySummary(_query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    return {
      eventCount: this.ingestedTurns.length,
      requestCount: this.ingestedTurns.reduce((sum, item) => sum + item.requests.length, 0),
      turnCount: this.ingestedTurns.length,
      errorCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      avgLatencyMs: null,
    }
  }

  async queryBreakdown(_query: TelemetryBreakdownQuery): Promise<TelemetryBreakdownItem[]> {
    return []
  }

  async queryRecentTurns(_query: TelemetryRecentTurnsQuery): Promise<TelemetryRecentTurnItem[]> {
    return []
  }

  async queryFilterValues(_query: TelemetryFilterValuesQuery): Promise<TelemetryFilterValues> {
    return {
      deviceIds: [],
      harnesses: [],
      models: [],
      requestTypes: [],
      reasoningEfforts: [],
    }
  }

  async deleteByDevice(
    deviceId: string
  ): Promise<{ deletedTurns: number; deletedRequests: number }> {
    this.deletedDeviceIds.push(deviceId)
    let deletedTurns = 0
    let deletedRequests = 0
    for (let i = this.ingestedTurns.length - 1; i >= 0; i--) {
      if (this.ingestedTurns[i]?.turn.deviceId === deviceId) {
        deletedTurns += 1
        deletedRequests += this.ingestedTurns[i]!.requests.length
        this.ingestedTurns.splice(i, 1)
      }
    }
    return { deletedTurns, deletedRequests }
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    return { status: 'up', driver: this.driverName }
  }
}

test.group('DeviceKeyGenerator', () => {
  test('generates unique prefixed keys and verifies SHA-256 digests in constant time', async ({
    assert,
  }) => {
    const generator = new DeviceKeyGenerator()
    const first = generator.generate()
    const second = generator.generate()

    assert.isTrue(first.rawKey.startsWith(DEVICE_KEY_PREFIX))
    assert.isTrue(generator.isValidKeyFormat(first.rawKey))
    assert.equal(first.keyPrefix, first.rawKey.slice(0, 15))
    assert.lengthOf(first.keyHash, 64)
    assert.notEqual(first.rawKey, second.rawKey)
    assert.notEqual(first.keyHash, second.keyHash)

    assert.isTrue(generator.verifyKeyHash(first.rawKey, first.keyHash))
    assert.isFalse(generator.verifyKeyHash(second.rawKey, first.keyHash))
    assert.isFalse(generator.verifyKeyHash('invalid_key', first.keyHash))
    assert.isFalse(generator.verifyKeyHash(first.rawKey, 'short'))
  })
})

test.group('DeviceService', () => {
  test('creates, lists, updates, rotates key, revokes, and deletes personal devices with hash-only storage', async ({
    assert,
  }) => {
    const deviceRepo = new InMemoryDeviceRepository()
    const orgRepo = new InMemoryOrganizationRepository()
    const keyGen = new DeviceKeyGenerator()
    const telemetryStore = new RecordingTelemetryStore()
    const authService = new DeviceAuthService(deviceRepo as unknown as DeviceRepository, keyGen)
    const realtimeStore = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const service = new DeviceService(
      deviceRepo as unknown as DeviceRepository,
      orgRepo as unknown as OrganizationRepository,
      keyGen,
      telemetryStore,
      authService,
      realtimeStore
    )

    const created = await service.createDevice(10, {
      name: 'MacBook Pro M4',
      kind: 'mac',
      description: 'Primary dev machine',
    })

    assert.isTrue(created.deviceKey.startsWith(DEVICE_KEY_PREFIX))
    assert.equal(created.device.name, 'MacBook Pro M4')
    assert.equal(created.device.scopeType, 'personal')
    assert.isNull(created.device.organizationId)
    assert.equal(created.device.status, 'active')
    assert.equal(created.device.keyPrefix, created.deviceKey.slice(0, 15))

    const storedRecord = deviceRepo.records.get(created.device.id)!
    assert.equal(storedRecord.keyHash, keyGen.hashKey(created.deviceKey))
    assert.notEqual(storedRecord.keyHash, created.deviceKey)

    const listed = await service.listDevices(10)
    assert.lengthOf(listed.devices, 1)
    assert.equal(listed.devices[0]?.id, created.device.id)

    const updated = await service.updateDevice(10, created.device.id, {
      name: 'Workstation M4',
      description: null,
    })
    assert.equal(updated.name, 'Workstation M4')
    assert.isNull(updated.description)

    const rotated = await service.rotateDeviceKey(10, created.device.id)
    assert.notEqual(rotated.deviceKey, created.deviceKey)
    assert.equal(rotated.device.keyPrefix, rotated.deviceKey.slice(0, 15))
    assert.isNotNull(rotated.device.keyRotatedAt)
    assert.equal(storedRecord.keyHash, keyGen.hashKey(rotated.deviceKey))

    const revoked = await service.revokeDevice(10, created.device.id)
    assert.equal(revoked.status, 'revoked')
    assert.isNotNull(revoked.revokedAt)

    await assert.rejects(
      () => service.rotateDeviceKey(10, created.device.id),
      DeviceAlreadyRevokedException
    )
    await assert.rejects(
      () => service.revokeDevice(10, created.device.id),
      DeviceAlreadyRevokedException
    )

    await service.deleteDevice(10, created.device.id)
    assert.deepEqual(telemetryStore.deletedDeviceIds, [created.device.id])
    await assert.rejects(() => service.getDevice(10, created.device.id), DeviceNotFoundException)
  })

  test('enforces personal ownership and organization membership/admin roles', async ({
    assert,
  }) => {
    const deviceRepo = new InMemoryDeviceRepository()
    const orgRepo = new InMemoryOrganizationRepository()
    const keyGen = new DeviceKeyGenerator()
    const telemetryStore = new RecordingTelemetryStore()
    const authService = new DeviceAuthService(deviceRepo as unknown as DeviceRepository, keyGen)
    const realtimeStore = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const service = new DeviceService(
      deviceRepo as unknown as DeviceRepository,
      orgRepo as unknown as OrganizationRepository,
      keyGen,
      telemetryStore,
      authService,
      realtimeStore
    )

    orgRepo.addMembership(77, 1, 'owner')
    orgRepo.addMembership(77, 2, 'member')

    const personal = await service.createDevice(1, { name: 'Linux Box', kind: 'desktop' })

    await assert.rejects(
      () => service.getDevice(2, personal.device.id),
      DeviceAccessDeniedException
    )
    await assert.rejects(
      () => service.updateDevice(2, personal.device.id, { name: 'Hijacked' }),
      DeviceAccessDeniedException
    )
    await assert.rejects(
      () => service.deleteDevice(2, personal.device.id),
      DeviceAccessDeniedException
    )

    await assert.rejects(
      () => service.createDevice(2, { name: 'Org Runner', kind: 'server', organizationId: 77 }),
      OrganizationAccessDeniedException
    )
    await assert.rejects(
      () => service.listDevices(3, { organizationId: 77 }),
      OrganizationAccessDeniedException
    )

    const orgDevice = await service.createDevice(1, {
      name: 'Prod GPU Node',
      kind: 'server',
      organizationId: 77,
    })
    assert.equal(orgDevice.device.scopeType, 'organization')
    assert.equal(orgDevice.device.organizationId, 77)

    const memberList = await service.listDevices(2, { organizationId: 77 })
    assert.lengthOf(memberList.devices, 1)

    const memberRead = await service.getDevice(2, orgDevice.device.id)
    assert.equal(memberRead.id, orgDevice.device.id)

    await assert.rejects(
      () => service.rotateDeviceKey(2, orgDevice.device.id),
      DeviceAccessDeniedException
    )
  })
})

test.group('DeviceAuthService & TelemetryIngestService', () => {
  test('extracts keys from Bearer and X-TokTaken-Device-Key headers and authenticates active devices', async ({
    assert,
  }) => {
    const deviceRepo = new InMemoryDeviceRepository()
    const orgRepo = new InMemoryOrganizationRepository()
    const keyGen = new DeviceKeyGenerator()
    const telemetryStore = new RecordingTelemetryStore()
    const authService = new DeviceAuthService(deviceRepo as unknown as DeviceRepository, keyGen)
    const realtimeStore = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
      sweepIntervalMs: 0,
    })
    const deviceService = new DeviceService(
      deviceRepo as unknown as DeviceRepository,
      orgRepo as unknown as OrganizationRepository,
      keyGen,
      telemetryStore,
      authService,
      realtimeStore
    )

    orgRepo.addMembership(42, 9, 'admin')

    assert.equal(
      authService.extractKeyFromHeaders('Bearer tt_dev_token123', undefined),
      'tt_dev_token123'
    )
    assert.equal(
      authService.extractKeyFromHeaders(undefined, 'tt_dev_header456'),
      'tt_dev_header456'
    )
    assert.isNull(authService.extractKeyFromHeaders(undefined, undefined))

    const personalCreated = await deviceService.createDevice(9, {
      name: 'Dev Laptop',
      kind: 'mac',
    })
    const personalCtx = await authService.authenticate(personalCreated.deviceKey, '203.0.113.10')

    assert.deepEqual(personalCtx, {
      deviceId: personalCreated.device.id,
      ownerUserId: 9,
      organizationId: null,
      scopeType: 'personal',
      scopeId: '9',
      name: 'Dev Laptop',
      kind: 'mac',
    })
    assert.lengthOf(deviceRepo.touchCalls, 1)
    assert.equal(deviceRepo.touchCalls[0]?.ipAddress, '203.0.113.10')

    const orgCreated = await deviceService.createDevice(9, {
      name: 'CI VM',
      kind: 'vm',
      organizationId: 42,
    })

    deviceRepo.failTouchLastSeen = true
    const orgCtx = await authService.authenticate(orgCreated.deviceKey, '198.51.100.5')
    assert.equal(orgCtx.scopeType, 'organization')
    assert.equal(orgCtx.scopeId, '42')
    assert.equal(orgCtx.deviceId, orgCreated.device.id)
    deviceRepo.failTouchLastSeen = false

    await deviceService.revokeDevice(9, personalCreated.device.id)

    await assert.rejects(
      () => authService.authenticate(personalCreated.deviceKey),
      InvalidDeviceKeyException
    )
    await assert.rejects(() => authService.authenticate(''), InvalidDeviceKeyException)
    await assert.rejects(
      () => authService.authenticate('not-a-valid-key'),
      InvalidDeviceKeyException
    )
    await assert.rejects(
      () => authService.authenticate(keyGen.generate().rawKey),
      InvalidDeviceKeyException
    )
  })

  test('TelemetryIngestService authoritatively stamps deviceId and ownerUserId from AuthenticatedDeviceContext', async ({
    assert,
  }) => {
    const store = new RecordingTelemetryStore()
    const pricing = new ModelPricingService()
    const realtimeStore = new MemoryRealtimeTelemetryStore(pricing, { sweepIntervalMs: 0 })
    const ingestService = new TelemetryIngestService(
      store,
      pricing,
      realtimeStore,
      new ProjectRepository()
    )

    const deviceContext: AuthenticatedDeviceContext = {
      deviceId: '550e8400-e29b-41d4-a716-446655440000',
      ownerUserId: 9,
      organizationId: 42,
      scopeType: 'organization',
      scopeId: '42',
      name: 'CI VM',
      kind: 'vm',
    }

    const turnInput: TelemetryTurnIngestInput = {
      identityVersion: 2,
      sessionId: wire('sess-device-01'),
      turnId: wire('turn-device-01'),
      harness: 'claude-code',
      endedAt: '2026-12-24T12:00:00.000Z',
      durationMs: 1500,
      requests: [
        {
          requestId: wire('req-device-01'),
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          type: 'main',
          status: 'ok',
          durationMs: 1500,
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
        },
      ],
    }

    const response = await ingestService.ingestTurn(turnInput, deviceContext)

    assert.equal(response.acceptedRequests, 1)
    assert.equal(response.deviceId, deviceContext.deviceId)
    assert.isFalse(response.duplicate)
    assert.lengthOf(store.ingestedTurns, 1)

    const persisted = store.ingestedTurns[0]!
    assert.equal(persisted.turn.deviceId, deviceContext.deviceId)
    assert.equal(persisted.turn.ownerUserId, 9)
    for (const row of [persisted.turn, persisted.requests[0]!]) {
      for (const name of ['scopeId', 'scopeType', 'organizationId']) assert.notProperty(row, name)
    }
    assert.equal(persisted.requests[0]?.deviceId, deviceContext.deviceId)
  })
})
