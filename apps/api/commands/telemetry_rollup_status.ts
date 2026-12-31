import { BaseCommand } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import telemetryConfig from '#config/telemetry'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

export default class TelemetryRollupStatus extends BaseCommand {
  static commandName = 'telemetry:rollup-status'
  static description = 'Report aggregate dirty-rollup queue status for operations'

  static options: CommandOptions = {
    startApp: true,
  }

  async run() {
    const store = await this.app.container.make(TelemetryStoreContract)
    const observedAt = new Date()
    const queue = await store.getRollupQueueStatus()
    const oldestMs = queue.oldestEnqueuedAt ? Date.parse(queue.oldestEnqueuedAt) : null

    this.logger.info(
      JSON.stringify({
        event: 'telemetry_rollup_status',
        driver: store.driverName,
        workerMode: telemetryConfig.rollupWorker?.mode ?? 'disabled',
        observedAt: observedAt.toISOString(),
        queue: {
          supported: queue.supported,
          dirtyBucketCount: queue.dirtyBucketCount,
          oldestDirtyBucketAt: queue.oldestDirtyBucketAt,
          oldestEnqueuedAt: queue.oldestEnqueuedAt,
          oldestQueueWaitSeconds:
            oldestMs === null || !Number.isFinite(oldestMs)
              ? null
              : Math.max(0, Math.floor((observedAt.getTime() - oldestMs) / 1000)),
        },
      })
    )
  }
}
