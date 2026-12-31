import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import { TOKTAKEN_CLIENT_VERSION_HEADER } from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import DeviceAuthService from '#services/device_auth_service'

/**
 * Authenticates headless harness/agent requests presenting a registered Device Key
 * via `Authorization: Bearer <key>` or `X-TokTaken-Device-Key: <key>` and attaches
 * the authoritative `authenticatedDevice` context onto the HttpContext.
 */
export default class DeviceAuthMiddleware {
  async handle(ctx: HttpContext, next: NextFn) {
    const deviceAuthService = await ctx.containerResolver.make(DeviceAuthService)
    const rawKey = deviceAuthService.extractKeyFromHeaders(
      ctx.request.header('authorization'),
      ctx.request.header('x-toktaken-device-key')
    )
    const clientVersion = deviceAuthService.extractClientVersionFromHeaders(
      ctx.request.header(TOKTAKEN_CLIENT_VERSION_HEADER),
      ctx.request.header('user-agent')
    )

    ctx.authenticatedDevice = await deviceAuthService.authenticate(rawKey, ctx.request.ip(), {
      clientVersion,
      deferHeartbeat: true,
    })
    const result = await next()
    if (ctx.response.getStatus() < 400) {
      deviceAuthService.heartbeat(ctx.authenticatedDevice.deviceId, ctx.request.ip(), clientVersion)
    }
    return result
  }
}

declare module '@adonisjs/core/http' {
  export interface HttpContext {
    authenticatedDevice?: AuthenticatedDeviceContext
  }
}
