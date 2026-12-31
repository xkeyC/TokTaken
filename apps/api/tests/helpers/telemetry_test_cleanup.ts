import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import DeviceAuthService from '#services/device_auth_service'
import { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'

const ROLLUP_AND_STATE_TABLES = [
  'telemetry_project_directory',
  'telemetry_dirty_buckets',
  'telemetry_user_watermarks',
  'telemetry_turn_rollup_1h',
  'telemetry_turn_rollup_1d',
  'telemetry_request_rollup_1h',
  'telemetry_request_rollup_1d',
  'telemetry_turn_model_rollup_1h',
  'telemetry_turn_model_rollup_1d',
] as const

/**
 * Removes raw telemetry fact rows, 1h/1d pre-aggregated rollup rows, dirty-bucket
 * entries, user watermarks, ephemeral real-time pulse entries, and cached device auth
 * contexts created for temporary test devices and users.
 */
export async function cleanupTelemetryForTest(options: {
  deviceIds?: readonly (string | undefined | null)[]
  userIds?: readonly (number | undefined | null)[]
}): Promise<void> {
  const validDeviceIds = (options.deviceIds ?? []).filter((id): id is string => Boolean(id))
  const validUserIds = (options.userIds ?? []).filter(
    (id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0
  )

  if (validDeviceIds.length > 0) {
    await db.from('telemetry_requests').whereIn('device_id', validDeviceIds).delete()
    await db.from('telemetry_turns').whereIn('device_id', validDeviceIds).delete()
    await db.from('telemetry_turn_rollup_1h').whereIn('device_id', validDeviceIds).delete()
    await db.from('telemetry_turn_rollup_1d').whereIn('device_id', validDeviceIds).delete()
    await db.from('telemetry_request_rollup_1h').whereIn('device_id', validDeviceIds).delete()
    await db.from('telemetry_request_rollup_1d').whereIn('device_id', validDeviceIds).delete()
  }

  if (validUserIds.length > 0) {
    await db.from('telemetry_requests').whereIn('owner_user_id', validUserIds).delete()
    await db.from('telemetry_turns').whereIn('owner_user_id', validUserIds).delete()
    for (const table of ROLLUP_AND_STATE_TABLES) {
      await db.from(table).whereIn('owner_user_id', validUserIds).delete()
    }
  }

  if (app.container.hasBinding(RealtimeTelemetryStoreContract)) {
    const realtimeStore = await app.container.make(RealtimeTelemetryStoreContract)
    for (const deviceId of validDeviceIds) {
      realtimeStore.evictByDevice(deviceId)
    }
    for (const userId of validUserIds) {
      realtimeStore.evictByUser(userId)
    }
  }

  if (app.container.hasBinding(DeviceAuthService)) {
    const deviceAuthService = await app.container.make(DeviceAuthService)
    for (const deviceId of validDeviceIds) {
      deviceAuthService.invalidateDevice(deviceId, { disconnectSockets: false })
    }
  }
}
