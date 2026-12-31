import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import { InvalidDeviceKeyException } from '#exceptions/device_exception'
import TelemetryIngestService from '#services/telemetry_ingest_service'
import {
  ingestRealtimeValidator,
  ingestTurnBatchValidator,
  ingestTurnValidator,
} from '#validators/telemetry'

@inject()
export default class TelemetryIngestController {
  constructor(private readonly telemetryIngestService: TelemetryIngestService) {}

  async storeRealtime({ request, response, authenticatedDevice }: HttpContext) {
    if (!authenticatedDevice) {
      throw new InvalidDeviceKeyException()
    }

    const payload = await request.validateUsing(ingestRealtimeValidator, { data: request.body() })
    this.telemetryIngestService.ingestRealtime(payload, authenticatedDevice)
    return response.noContent()
  }

  async storeTurn({ request, response, serialize, authenticatedDevice }: HttpContext) {
    if (!authenticatedDevice) {
      throw new InvalidDeviceKeyException()
    }

    const payload = await request.validateUsing(ingestTurnValidator, { data: request.body() })
    const result = await this.telemetryIngestService.ingestTurn(payload, authenticatedDevice)
    const httpStatus = result.duplicate ? 200 : 201
    response.status(httpStatus)
    return serialize(result)
  }

  async storeTurnBatch({ request, response, serialize, authenticatedDevice }: HttpContext) {
    if (!authenticatedDevice) {
      throw new InvalidDeviceKeyException()
    }

    const payload = await request.validateUsing(ingestTurnBatchValidator, { data: request.body() })
    const result = await this.telemetryIngestService.ingestTurnBatch(payload, authenticatedDevice)
    const httpStatus = result.acceptedTurns > 0 ? 201 : 200
    response.status(httpStatus)
    return serialize(result)
  }
}
