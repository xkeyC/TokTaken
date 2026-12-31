import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import type { OAuthCallbackResponse } from '@toktaken/shared'
import { revokeRememberCookie } from '#auth/session/browser_session'
import type { OAuthTransactionState } from '#dtos/oauth_dto'
import DomainException from '#exceptions/domain_exception'
import AuthSessionService from '#services/auth_session_service'
import OAuthService from '#services/oauth_service'
import { oauthCallbackValidator, oauthRedirectValidator } from '#validators/oauth'

const OAUTH_TRANSACTION_SESSION_KEY = 'oauth_transaction'

@inject()
export default class OAuthController {
  constructor(
    private readonly oauthService: OAuthService,
    private readonly authSessionService: AuthSessionService
  ) {}

  async redirect({ params, request, response, session }: HttpContext) {
    const rawProvider = typeof params.provider === 'string' ? params.provider : 'unknown'

    try {
      const payload = await request.validateUsing(oauthRedirectValidator, {
        data: {
          provider: params.provider,
          next: request.qs().next,
        },
      })

      const { authorizationUrl, transaction } = this.oauthService.createAuthorizationRequest(
        payload.provider,
        payload.next
      )

      session.put(OAUTH_TRANSACTION_SESSION_KEY, transaction)

      return response.redirect().withQs(false).toPath(authorizationUrl)
    } catch (error) {
      const errorCode =
        error instanceof DomainException && error.code ? error.code : 'E_OAUTH_REDIRECT_FAILED'
      const failureUrl = new URL(`${this.oauthService.webAppUrl}/login`)
      failureUrl.searchParams.set('error', errorCode)
      failureUrl.searchParams.set('provider', rawProvider)

      return response.redirect().withQs(false).toPath(failureUrl.toString())
    }
  }

  async callback({ auth, params, request, serialize, session, requestedScope }: HttpContext) {
    const transaction = session.pull(OAUTH_TRANSACTION_SESSION_KEY) as
      OAuthTransactionState | undefined

    const payload = await request.validateUsing(oauthCallbackValidator, {
      data: {
        ...request.body(),
        provider: params.provider,
      },
    })

    const guard = auth.use('web')
    const currentUserId = (await guard.check()) ? (guard.user?.id ?? null) : null

    const { user, nextPath } = await this.oauthService.completeCallback(
      payload.provider,
      {
        code: payload.code,
        state: payload.state,
        error: payload.error,
        errorDescription: payload.errorDescription ?? payload.error_description,
      },
      transaction,
      currentUserId
    )

    await revokeRememberCookie(request.encryptedCookie(guard.rememberMeKeyName))
    await guard.login(user, true)

    const scopeHeader = requestedScope ?? request.header('x-toktaken-scope') ?? null
    const profile = await this.authSessionService.buildUserProfile(user, scopeHeader)

    return serialize({ user: profile, nextPath } satisfies OAuthCallbackResponse)
  }
}
