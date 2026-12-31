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
  TelemetryTurnIngestRecord,
  TelemetryTurnIngestResponse,
} from '@toktaken/shared'
import { DateTime } from 'luxon'
import DeviceKeyGenerator from '#auth/device/device_key_generator'
import type {
  CreateDeviceRecordDto,
  RotateDeviceKeyRecordDto,
  UpdateDeviceRecordDto,
} from '#dtos/device_dto'
import { InvalidDeviceKeyException } from '#exceptions/device_exception'
import Device from '#models/device'
import type DeviceRepository from '#repositories/device_repository'
import type OrganizationRepository from '#repositories/organization_repository'
import DeviceAuthService from '#services/device_auth_service'
import DeviceService from '#services/device_service'
import ModelPricingService from '#services/model_pricing_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'

class CountingDeviceRepository {
  readonly records = new Map<string, Device>()
  findByKeyHashCalls = 0
  touchCalls: Array<{
    deviceId: string
    ipAddress: string | null
    clientVersion: string | null
  }> = []
  failTouchLastSeen = false

  async listPersonalByOwner(userId: number, status?: DeviceStatus): Promise<Device[]> {
    return Array.from(this.records.values()).filter(
      (d) =>
        d.ownerUserId === userId && d.organizationId === null && (!status || d.status === status)
    )
  }

  async listByOrganization(organizationId: number, status?: DeviceStatus): Promise<Device[]> {
    return Array.from(this.records.values()).filter(
      (d) => d.organizationId === organizationId && (!status || d.status === status)
    )
  }

  async findById(deviceId: string): Promise<Device | null> {
    return this.records.get(deviceId) ?? null
  }

  async findByKeyHash(keyHash: string): Promise<Device | null> {
    this.findByKeyHashCalls += 1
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
    device.clientVersion = null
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

  async touchLastSeen(
    deviceId: string,
    ipAddress?: string | null,
    clientVersion?: string | null
  ): Promise<void> {
    if (this.failTouchLastSeen) {
      throw new Error('simulated touch write failure')
    }
    if (clientVersion) {
      const device = this.records.get(deviceId)
      if (device) {
        device.clientVersion = clientVersion
      }
    }
    this.touchCalls.push({
      deviceId,
      ipAddress: ipAddress ?? null,
      clientVersion: clientVersion ?? null,
    })
  }
}

class NoopTelemetryStore extends TelemetryStoreContract {
  readonly driverName = 'memory'

  async ingestTurn(record: TelemetryTurnIngestRecord): Promise<TelemetryTurnIngestResponse> {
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
    return {
      totalTurns: records.length,
      acceptedTurns: records.length,
      duplicateTurns: 0,
      acceptedRequests: 0,
      driver: this.driverName,
      results: [],
    }
  }

  async queryTimeSeries(_query: TelemetryTimeSeriesQuery): Promise<TelemetryTimeSeriesPoint[]> {
    return []
  }

  async querySummary(_query: TelemetrySummaryQuery): Promise<TelemetrySummaryMetrics> {
    return {
      eventCount: 0,
      requestCount: 0,
      turnCount: 0,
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

  async deleteByDevice(): Promise<{ deletedTurns: number; deletedRequests: number }> {
    return { deletedTurns: 0, deletedRequests: 0 }
  }

  async healthCheck(): Promise<HealthDependencyStatus> {
    return { status: 'up', driver: this.driverName }
  }
}

function createHarness() {
  const deviceRepo = new CountingDeviceRepository()
  const orgRepo = {
    async findMembership() {
      return null
    },
  } as unknown as OrganizationRepository
  const keyGen = new DeviceKeyGenerator()
  const authService = new DeviceAuthService(deviceRepo as unknown as DeviceRepository, keyGen)
  const realtimeStore = new MemoryRealtimeTelemetryStore(new ModelPricingService(), {
    sweepIntervalMs: 0,
  })
  const deviceService = new DeviceService(
    deviceRepo as unknown as DeviceRepository,
    orgRepo,
    keyGen,
    new NoopTelemetryStore(),
    authService,
    realtimeStore
  )
  return { deviceRepo, keyGen, authService, realtimeStore, deviceService }
}

test.group('DeviceAuthService 60s In-Memory Cache & Revocation Hooks', () => {
  test('serves cache hits in 0 SQL queries for 60s and throttles touchLastSeen to once per 60s', async ({
    assert,
  }) => {
    const { deviceRepo, authService, deviceService } = createHarness()
    const created = await deviceService.createDevice(42, {
      name: 'Fast MacBook',
      kind: 'mac',
    })

    const t0 = 1_700_000_000_000
    const firstCtx = await authService.authenticate(created.deviceKey, '198.51.100.1', t0)
    assert.equal(firstCtx.deviceId, created.device.id)
    assert.equal(firstCtx.name, 'Fast MacBook')
    assert.equal(deviceRepo.findByKeyHashCalls, 1)
    assert.lengthOf(deviceRepo.touchCalls, 1)

    // 25 subsequent requests inside the 60s window execute 0 SQL reads and 0 touch writes
    for (let i = 1; i <= 25; i++) {
      const hitCtx = await authService.authenticate(
        created.deviceKey,
        '198.51.100.2',
        t0 + i * 2_000
      )
      assert.equal(hitCtx.deviceId, created.device.id)
      assert.equal(hitCtx.ownerUserId, 42)
    }
    assert.equal(deviceRepo.findByKeyHashCalls, 1)
    assert.lengthOf(deviceRepo.touchCalls, 1)

    // At t0 + 60_000ms, the 60s cache TTL expires and touch throttle re-opens
    const refreshedCtx = await authService.authenticate(
      created.deviceKey,
      '198.51.100.9',
      t0 + 60_000
    )
    assert.equal(refreshedCtx.deviceId, created.device.id)
    assert.equal(deviceRepo.findByKeyHashCalls, 2)
    assert.lengthOf(deviceRepo.touchCalls, 2)
    assert.equal(deviceRepo.touchCalls[1]?.ipAddress, '198.51.100.9')
  })

  test('fires non-blocking background touchLastSeen on cache hit when touch interval elapses without blocking on failure', async ({
    assert,
  }) => {
    const { deviceRepo, authService, deviceService } = createHarness()
    authService.configureCache({ ttlMs: 180_000, touchIntervalMs: 60_000 })

    const created = await deviceService.createDevice(7, { name: 'Server A', kind: 'server' })
    const t0 = 1_700_000_000_000

    await authService.authenticate(created.deviceKey, '10.0.0.1', t0)
    assert.equal(deviceRepo.findByKeyHashCalls, 1)
    assert.lengthOf(deviceRepo.touchCalls, 1)

    // Simulate transient touch write failure at t0 + 61s while entry is still cached:
    // MUST still return cached context in 0 SQL reads and swallow touch error
    deviceRepo.failTouchLastSeen = true
    const hitCtx = await authService.authenticate(created.deviceKey, '10.0.0.2', t0 + 61_000)
    assert.equal(hitCtx.deviceId, created.device.id)
    assert.equal(deviceRepo.findByKeyHashCalls, 1)

    // Next hit at t0 + 122s (still < 180s TTL) succeeds non-blockingly in 0 SQL reads
    deviceRepo.failTouchLastSeen = false
    await authService.authenticate(created.deviceKey, '10.0.0.3', t0 + 122_000)
    await Promise.resolve()
    assert.equal(deviceRepo.findByKeyHashCalls, 1)
    assert.lengthOf(deviceRepo.touchCalls, 2)
    assert.equal(deviceRepo.touchCalls[1]?.ipAddress, '10.0.0.3')
  })

  test('evicts least-recently-used keyHash entries when maxEntries is exceeded', async ({
    assert,
  }) => {
    const { deviceRepo, authService, deviceService } = createHarness()
    authService.configureCache({ ttlMs: 60_000, maxEntries: 3 })

    const dA = await deviceService.createDevice(1, { name: 'A', kind: 'mac' })
    const dB = await deviceService.createDevice(1, { name: 'B', kind: 'mac' })
    const dC = await deviceService.createDevice(1, { name: 'C', kind: 'mac' })
    const dD = await deviceService.createDevice(1, { name: 'D', kind: 'mac' })

    const t0 = 1_700_000_000_000
    await authService.authenticate(dA.deviceKey, null, t0)
    await authService.authenticate(dB.deviceKey, null, t0 + 100)
    await authService.authenticate(dC.deviceKey, null, t0 + 200)
    assert.equal(authService.cacheSize, 3)
    assert.equal(deviceRepo.findByKeyHashCalls, 3)

    // Touch dA so dB becomes least-recently-used
    await authService.authenticate(dA.deviceKey, null, t0 + 300)
    assert.equal(deviceRepo.findByKeyHashCalls, 3)

    // Insert dD -> evicts dB
    await authService.authenticate(dD.deviceKey, null, t0 + 400)
    assert.equal(authService.cacheSize, 3)
    assert.equal(deviceRepo.findByKeyHashCalls, 4)

    // dA, dC, dD hit cache (0 SQL calls)
    await authService.authenticate(dA.deviceKey, null, t0 + 500)
    await authService.authenticate(dC.deviceKey, null, t0 + 500)
    await authService.authenticate(dD.deviceKey, null, t0 + 500)
    assert.equal(deviceRepo.findByKeyHashCalls, 4)

    // dB was evicted -> triggers SQL lookup
    await authService.authenticate(dB.deviceKey, null, t0 + 600)
    assert.equal(deviceRepo.findByKeyHashCalls, 5)
  })

  test('invalidates cache and distinguishes disconnectSockets on update, rotate-key, revoke, and delete', async ({
    assert,
  }) => {
    const { deviceRepo, authService, realtimeStore, deviceService } = createHarness()
    const events: Array<{ deviceId: string; disconnectSockets: boolean }> = []
    const unsubscribe = authService.onDeviceInvalidated((deviceId, options) => {
      events.push({ deviceId, disconnectSockets: options.disconnectSockets })
    })

    const created = await deviceService.createDevice(11, {
      name: 'Initial Name',
      kind: 'desktop',
    })
    const t0 = 1_700_000_000_000

    const initialCtx = await authService.authenticate(created.deviceKey, null, t0)
    assert.equal(initialCtx.name, 'Initial Name')
    assert.equal(initialCtx.kind, 'desktop')
    assert.equal(deviceRepo.findByKeyHashCalls, 1)

    // 1. updateDevice invalidates metadata cache WITHOUT disconnecting active WS sockets
    await deviceService.updateDevice(11, created.device.id, {
      name: 'Renamed Workstation',
      kind: 'server',
    })
    assert.deepEqual(events, [{ deviceId: created.device.id, disconnectSockets: false }])

    const renamedCtx = await authService.authenticate(created.deviceKey, null, t0 + 1_000)
    assert.equal(renamedCtx.name, 'Renamed Workstation')
    assert.equal(renamedCtx.kind, 'server')
    assert.equal(deviceRepo.findByKeyHashCalls, 2)

    // 2. rotateDeviceKey invalidates old key immediately AND notifies with disconnectSockets: true
    const rotated = await deviceService.rotateDeviceKey(11, created.device.id)
    assert.equal(events[1]?.deviceId, created.device.id)
    assert.isTrue(events[1]?.disconnectSockets)

    await assert.rejects(
      () => authService.authenticate(created.deviceKey, null, t0 + 2_000),
      InvalidDeviceKeyException
    )
    const rotatedCtx = await authService.authenticate(rotated.deviceKey, null, t0 + 2_000)
    assert.equal(rotatedCtx.deviceId, created.device.id)

    // Seed a realtime pulse for this device to verify deleteDevice also evicts from realtimeStore
    realtimeStore.ingestRealtime(
      {
        harness: 'claude-code',
        projectId: 'toktaken',
        requests: [
          {
            requestId: 'req-del-1',
            model: 'claude-sonnet-4-6',
            inputTokens: 1000,
            outputTokens: 500,
          },
        ],
      },
      rotatedCtx,
      t0 + 2_000
    )
    assert.equal(realtimeStore.buildPersonalSnapshot(11, [], t0 + 2_000).totals.totalTokens, 1500)

    // 3. revokeDevice invalidates rotated key immediately AND notifies with disconnectSockets: true
    await deviceService.revokeDevice(11, created.device.id)
    assert.equal(events[2]?.deviceId, created.device.id)
    assert.isTrue(events[2]?.disconnectSockets)

    await assert.rejects(
      () => authService.authenticate(rotated.deviceKey, null, t0 + 3_000),
      InvalidDeviceKeyException
    )

    // 4. deleteDevice evicts realtime pulses and fires disconnectSockets: true
    await deviceService.deleteDevice(11, created.device.id)
    assert.equal(events[3]?.deviceId, created.device.id)
    assert.isTrue(events[3]?.disconnectSockets)
    assert.equal(realtimeStore.buildPersonalSnapshot(11, [], t0 + 3_000).totals.totalTokens, 0)

    // Unsubscribed listener receives no further callbacks
    unsubscribe()
    authService.invalidateDevice('another-id')
    assert.lengthOf(events, 4)
  })

  test('records reported clientVersion on device and immediately persists version changes within throttle window', async ({
    assert,
  }) => {
    const { deviceRepo, deviceService, authService } = createHarness()
    authService.configureCache({ ttlMs: 60_000, touchIntervalMs: 60_000 })

    const created = await deviceService.createDevice(12, {
      name: 'Versioned Mac',
      kind: 'mac',
    })
    assert.isNull(created.device.clientVersion)

    const t0 = 1_760_000_000_000
    await authService.authenticate(created.deviceKey, '10.0.0.10', {
      nowMs: t0,
      clientVersion: '0.1.0',
    })
    assert.equal(deviceRepo.touchCalls.length, 1)
    assert.equal(deviceRepo.touchCalls[0]?.clientVersion, '0.1.0')

    // Same version inside throttle window -> does not trigger extra DB write
    await authService.authenticate(created.deviceKey, '10.0.0.10', {
      nowMs: t0 + 10_000,
      clientVersion: '0.1.0',
    })
    assert.equal(deviceRepo.touchCalls.length, 1)

    // Upgraded version inside throttle window -> triggers immediate background touch
    await authService.authenticate(created.deviceKey, '10.0.0.10', {
      nowMs: t0 + 20_000,
      clientVersion: '0.2.0',
    })
    await Promise.resolve()
    assert.equal(deviceRepo.touchCalls.length, 2)
    assert.equal(deviceRepo.touchCalls[1]?.clientVersion, '0.2.0')

    const summary = await deviceService.getDevice(12, created.device.id)
    assert.equal(summary.clientVersion, '0.2.0')
  })
})
