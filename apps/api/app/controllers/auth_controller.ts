import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import type { AuthLogoutResponse } from '@toktaken/shared'
import AuthSessionService from '#services/auth_session_service'
import OAuthService from '#services/oauth_service'

@inject()
export default class AuthController {
  constructor(
    private readonly oauthService: OAuthService,
    private readonly authSessionService: AuthSessionService
  ) {}

  async providers({ serialize }: HttpContext) {
    return serialize(this.oauthService.listProviders())
  }

  async session({ auth, request, serialize, requestedScope }: HttpContext) {
    const authenticatedUser = (await auth.use('web').check())
      ? (auth.use('web').user ?? null)
      : null

    const scopeHeader = requestedScope ?? request.header('x-toktaken-scope') ?? null
    const sessionState = await this.authSessionService.buildSessionResponse(
      authenticatedUser,
      scopeHeader
    )

    return serialize(sessionState)
  }

  async logout({ auth, serialize }: HttpContext) {
    const guard = auth.use('web')
    await guard.check()
    await guard.logout()

    const payload: AuthLogoutResponse = { loggedOut: true }
    return serialize(payload)
  }
}
