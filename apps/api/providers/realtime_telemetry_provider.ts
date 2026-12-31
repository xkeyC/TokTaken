import type { ApplicationService } from '@adonisjs/core/types'
import telemetryConfig from '#config/telemetry'
import DeviceKeyGenerator from '#auth/device/device_key_generator'
import DeviceRepository from '#repositories/device_repository'
import OrganizationRepository from '#repositories/organization_repository'
import DeviceAuthService from '#services/device_auth_service'
import ModelPricingService from '#services/model_pricing_service'
import TelemetryAnalyticsService from '#services/telemetry_analytics_service'
import TelemetryIngestService from '#services/telemetry_ingest_service'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import MemoryRealtimeTelemetryStore from '#telemetry/realtime/memory_realtime_store'
import { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'
import RealtimeWsGateway from '#telemetry/realtime/realtime_ws_gateway'

/**
 * Binds process-wide singletons for:
 * - `DeviceAuthService` (60s in-memory device key auth cache + revocation pub/sub)
 * - `RealtimeTelemetryStoreContract` (35m ephemeral request pulse store)
 * - `RealtimeWsGateway` (`/api/v1/ws/ingest` + `/api/v1/ws/realtime` dual-channel WS gateway)
 */
export default class RealtimeTelemetryProvider {
  constructor(protected app: ApplicationService) {}

  register() {
    this.app.container.singleton(DeviceAuthService, async (resolver) => {
      const [deviceRepository, keyGenerator] = await Promise.all([
        resolver.make(DeviceRepository),
        resolver.make(DeviceKeyGenerator),
      ])
      return new DeviceAuthService(deviceRepository, keyGenerator)
    })

    this.app.container.singleton(RealtimeTelemetryStoreContract, async (resolver) => {
      const modelPricingService = await resolver.make(ModelPricingService)
      return new MemoryRealtimeTelemetryStore(modelPricingService, {
        seedPageSize: telemetryConfig.realtime.seedPageSize,
      })
    })

    this.app.container.singleton(RealtimeWsGateway, async (resolver) => {
      const [
        deviceAuthService,
        telemetryIngestService,
        analyticsService,
        organizationRepository,
        realtimeStore,
        telemetryStore,
      ] = await Promise.all([
        resolver.make(DeviceAuthService),
        resolver.make(TelemetryIngestService),
        resolver.make(TelemetryAnalyticsService),
        resolver.make(OrganizationRepository),
        resolver.make(RealtimeTelemetryStoreContract),
        resolver.make(TelemetryStoreContract),
      ])

      return new RealtimeWsGateway(
        this.app,
        deviceAuthService,
        telemetryIngestService,
        analyticsService,
        organizationRepository,
        realtimeStore,
        telemetryStore,
        {
          maxDashboardBufferedBytes: telemetryConfig.realtime.dashboardMaxBufferedBytes,
        }
      )
    })
  }

  async ready() {
    if (this.app.getEnvironment() !== 'web') {
      return
    }

    const [server, gateway] = await Promise.all([
      this.app.container.make('server'),
      this.app.container.make(RealtimeWsGateway),
    ])

    const nodeServer = server.getNodeServer()
    if (nodeServer) {
      gateway.attachToServer(nodeServer)
    }
  }

  async shutdown() {
    if (this.app.container.hasBinding(RealtimeWsGateway)) {
      const gateway = await this.app.container.make(RealtimeWsGateway)
      await gateway.close()
    }

    if (this.app.container.hasBinding(RealtimeTelemetryStoreContract)) {
      const realtimeStore = await this.app.container.make(RealtimeTelemetryStoreContract)
      realtimeStore.dispose()
    }
  }
}
