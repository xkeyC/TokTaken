import db from '@adonisjs/lucid/services/db'
import ProjectRepository from '#repositories/project_repository'
import type { DeviceStatus } from '@toktaken/shared'
import type { DateTime } from 'luxon'
import type {
  CreateDeviceRecordDto,
  RotateDeviceKeyRecordDto,
  UpdateDeviceRecordDto,
} from '#dtos/device_dto'
import Device from '#models/device'

/**
 * Control-plane relational repository for Device persistence (PostgreSQL / Lucid).
 */
export default class DeviceRepository {
  async listPersonalByOwner(userId: number, status?: DeviceStatus): Promise<Device[]> {
    const query = Device.query().where('ownerUserId', userId).whereNull('organizationId')

    if (status) {
      query.where('status', status)
    }

    return query.orderBy('createdAt', 'desc')
  }

  async listByOrganization(organizationId: number, status?: DeviceStatus): Promise<Device[]> {
    const query = Device.query().where('organizationId', organizationId)

    if (status) {
      query.where('status', status)
    }

    return query.orderBy('createdAt', 'desc')
  }

  async findById(deviceId: string): Promise<Device | null> {
    return Device.find(deviceId)
  }

  async findByKeyHash(keyHash: string): Promise<Device | null> {
    return Device.query().where('keyHash', keyHash).first()
  }

  async create(record: CreateDeviceRecordDto): Promise<Device> {
    return Device.create(record)
  }

  async update(device: Device, patch: UpdateDeviceRecordDto): Promise<Device> {
    device.merge(patch)
    await device.save()
    return device
  }

  async rotateKey(device: Device, payload: RotateDeviceKeyRecordDto): Promise<Device> {
    device.merge({
      keyPrefix: payload.keyPrefix,
      keyHash: payload.keyHash,
      keyRotatedAt: payload.keyRotatedAt,
    })
    await device.save()
    return device
  }

  async revoke(device: Device, revokedAt: DateTime): Promise<Device> {
    device.merge({
      status: 'revoked',
      revokedAt,
    })
    await device.save()
    return device
  }

  async delete(device: Device): Promise<void> {
    await db.transaction(async (trx) => {
      await trx.from('devices').where('id', device.id).forUpdate().first()
      await ProjectRepository.detach(trx, device.id, device.ownerUserId)
      await device.useTransaction(trx).delete()
    })
  }

  async touchLastSeen(
    deviceId: string,
    ipAddress?: string | null,
    clientVersion?: string | null
  ): Promise<void> {
    const patch: Record<string, unknown> = {
      last_seen_at: new Date(),
      last_seen_ip: ipAddress ?? null,
    }
    if (clientVersion && clientVersion.trim().length > 0) {
      patch.client_version = clientVersion.trim()
    }
    await Device.query().where('id', deviceId).update(patch)
  }
}
