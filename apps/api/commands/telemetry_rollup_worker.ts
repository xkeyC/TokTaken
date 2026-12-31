import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import telemetryConfig from '#config/telemetry'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'

export default class TelemetryRollupWorker extends BaseCommand {
  static commandName = 'telemetry:rollup-worker'
  static description =
    'Drain dirty telemetry hour buckets and recompute 1h/1d pre-aggregated rollups'

  static options: CommandOptions = {
    startApp: true,
  }

  @flags.boolean({
    description: 'Drain until no eligible dirty buckets remain and exit',
  })
  declare once?: boolean

  @flags.boolean({
    flagName: 'bypass-debounce',
    showNegatedVariantInHelp: true,
    description: 'Bypass the 5s quiet debounce period for cold historical buckets',
  })
  declare bypassDebounce?: boolean

  @flags.number({
    flagName: 'batch-size',
    default: 100,
    description: 'Maximum dirty hour buckets processed per iteration',
  })
  declare batchSize: number

  @flags.number({
    flagName: 'interval-ms',
    default: 5000,
    description: 'Polling interval in milliseconds when running continuously',
  })
  declare intervalMs: number

  async run() {
    const telemetryStore = await this.app.container.make(TelemetryStoreContract)
    const batchSize = Math.max(1, Math.trunc(this.batchSize ?? 100))
    const intervalMs = Math.max(250, Math.trunc(this.intervalMs ?? 5000))
    const bypassQuietPeriod = this.bypassDebounce ?? Boolean(this.once)
    const workerMode = telemetryConfig.rollupWorker?.mode ?? 'disabled'

    if (!this.once && workerMode !== 'external') {
      throw new Error(
        `Continuous rollup worker requires TELEMETRY_ROLLUP_WORKER_MODE=external (current mode: ${workerMode}). Use --once for an explicit one-time drain.`
      )
    }

    if (this.once) {
      let totalBuckets = 0
      let totalUserPasses = 0

      while (!this.app.isTerminating) {
        const result = await telemetryStore.flushDirtyRollups({
          maxBuckets: batchSize,
          bypassQuietPeriod,
        })
        totalBuckets += result.processedBuckets
        totalUserPasses += result.processedUsers

        if (result.processedBuckets === 0) {
          break
        }
      }

      this.logger.info(
        `[telemetry:rollup-worker] Drained ${totalBuckets} dirty hour buckets across ${totalUserPasses} user pass(es) (bypassDebounce=${bypassQuietPeriod}).`
      )
      return
    }

    let stopping = false
    let wakeSleep: (() => void) | null = null

    const requestStop = () => {
      stopping = true
      wakeSleep?.()
    }

    process.once('SIGINT', requestStop)
    process.once('SIGTERM', requestStop)
    this.app.terminating(requestStop)

    this.logger.info(
      `[telemetry:rollup-worker] event=started mode=${workerMode} batchSize=${batchSize} intervalMs=${intervalMs} bypassDebounce=${bypassQuietPeriod}`
    )

    let heartbeatStartedAt = Date.now()
    let processedSinceHeartbeat = 0
    const logHeartbeat = (idle: boolean) => {
      const now = Date.now()
      if (now - heartbeatStartedAt < 60_000) return
      this.logger.info(
        `[telemetry:rollup-worker] event=heartbeat idle=${idle} processedBuckets=${processedSinceHeartbeat} uptimeWindowMs=${now - heartbeatStartedAt}`
      )
      heartbeatStartedAt = now
      processedSinceHeartbeat = 0
    }

    try {
      while (!stopping && !this.app.isTerminating) {
        try {
          const result = await telemetryStore.flushDirtyRollups({
            maxBuckets: batchSize,
            bypassQuietPeriod,
          })

          if (result.processedBuckets > 0) {
            processedSinceHeartbeat += result.processedBuckets
            this.logger.info(
              `[telemetry:rollup-worker] event=drained processedBuckets=${result.processedBuckets} processedUsers=${result.processedUsers}`
            )
            logHeartbeat(false)
            // Immediately check for more queued buckets before sleeping
            continue
          }
          logHeartbeat(true)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.logger.error(`[telemetry:rollup-worker] event=error message=${message}`)
        }

        if (stopping || this.app.isTerminating) {
          break
        }

        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeSleep = null
            resolve()
          }, intervalMs)
          wakeSleep = () => {
            clearTimeout(timer)
            wakeSleep = null
            resolve()
          }
        })
      }
    } finally {
      process.off('SIGINT', requestStop)
      process.off('SIGTERM', requestStop)
    }

    this.logger.info('[telemetry:rollup-worker] Stopped cleanly.')
  }
}
