import { Secret } from '@adonisjs/core/helpers'
import type { HttpContext } from '@adonisjs/core/http'
import User from '#models/user'
import type UserRepository from '#repositories/user_repository'

export async function revokeRememberCookie(value: unknown) {
  if (typeof value === 'string' && value) {
    await User.rememberMeTokens.revokeCookie(new Secret(value))
  }
}

/** An upgrade cannot deliver a rotated cookie or persist a replacement session. */
export async function readBrowserUserId(ctx: HttpContext, users: UserRepository): Promise<number> {
  const guard = ctx.auth.use('web')
  let userId: unknown = ctx.session?.get(guard.sessionKeyName)
  if (!userId) {
    const cookie = ctx.request.encryptedCookie(guard.rememberMeKeyName)
    if (typeof cookie === 'string' && cookie) {
      const token = await User.rememberMeTokens.verify(new Secret(cookie))
      userId = token?.tokenableId
    }
  }

  const user = typeof userId === 'number' ? await users.findById(userId) : null
  if (!user) throw new Error('Invalid or expired browser session')
  return user.id
}
