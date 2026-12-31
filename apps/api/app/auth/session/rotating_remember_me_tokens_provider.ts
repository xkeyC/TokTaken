import { randomUUID } from 'node:crypto'
import { errors } from '@adonisjs/auth'
import { RememberMeToken } from '@adonisjs/auth/session'
import type { RememberMeTokensProviderContract } from '@adonisjs/auth/types/session'
import type { Secret } from '@adonisjs/core/helpers'
import RememberMeTokenRepository, {
  type TokenRepository,
  type TokenRow,
  type UserTokenTransaction,
} from '#auth/session/remember_me_token_repository'
import type User from '#models/user'

type Identifier = RememberMeToken['identifier']
const MAX_GRACE_ISSUES = 32

function tokenId(identifier: Identifier): number | null {
  // Reject malformed or out-of-range selectors before querying an integer PK.
  const id = Number(identifier)
  return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 && String(id) === String(identifier)
    ? id
    : null
}

function isReplay(row: TokenRow, now: Date) {
  return row.rotated_at !== null && (row.grace_expires_at === null || now > row.grace_expires_at)
}

function toToken(row: TokenRow, secret?: Secret<string>) {
  return new RememberMeToken({
    identifier: row.id,
    tokenableId: row.tokenable_id,
    hash: row.hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    secret,
  })
}

export default class RotatingRememberMeTokensProvider implements RememberMeTokensProviderContract<
  typeof User
> {
  static forModel(model: typeof User, options: { graceSeconds: number }) {
    return new RotatingRememberMeTokensProvider(
      new RememberMeTokenRepository(model),
      options.graceSeconds
    )
  }

  constructor(
    private readonly repository: TokenRepository,
    private readonly graceSeconds: number
  ) {
    if (!Number.isSafeInteger(graceSeconds) || graceSeconds < 0) {
      throw new Error('REMEMBER_ME_ROTATION_GRACE_SECONDS must be a non-negative integer')
    }
  }

  async create(user: User, expiresIn: string | number) {
    return this.repository.forUser(user.id, async (tokens) => {
      const now = new Date()
      await tokens.pruneExpired(now)
      return this.issue(tokens, user.id, randomUUID(), expiresIn, now)
    })
  }

  async verify(tokenValue: Secret<string>) {
    const match = await this.matchCookie(tokenValue)
    const now = new Date()
    if (!match || match.row.expires_at <= now) return null
    if (isReplay(match.row, now)) {
      await this.revokeFamily(match.row)
      return null
    }
    return match.token
  }

  async recycle(user: User, identifier: Identifier, expiresIn: string | number) {
    const id = tokenId(identifier)
    const replacement =
      id &&
      (await this.repository.forUser(user.id, async (tokens) => {
        const row = await tokens.findForUpdate(id)
        const now = new Date()
        if (!row || row.expires_at <= now) return null
        if (isReplay(row, now)) {
          await tokens.deleteFamily(row.family_id)
          return null
        }

        if (!row.rotated_at) {
          await tokens.markRotated(id, now, new Date(now.getTime() + this.graceSeconds * 1000))
          await tokens.pruneExpired(now)
        } else if (
          (await tokens.countIssuedSince(row.family_id, row.rotated_at, id)) >= MAX_GRACE_ISSUES
        ) {
          return null
        }

        // Every parallel response can win the browser's Set-Cookie race. Leave
        // siblings valid and keep the original grace deadline fixed.
        return this.issue(tokens, user.id, row.family_id, expiresIn, now)
      }))

    // Throw only after commit, otherwise a detected replay rolls back its own revocation.
    if (!replacement) {
      throw new errors.E_UNAUTHORIZED_ACCESS('Invalid or expired remember me token', {
        guardDriverName: 'session',
      })
    }
    return replacement
  }

  async delete(user: User, identifier: Identifier) {
    const id = tokenId(identifier)
    if (!id) return 0
    return this.repository.forUser(user.id, async (tokens) => {
      const row = await tokens.findForUpdate(id)
      return row ? tokens.deleteFamily(row.family_id) : 0
    })
  }

  async deleteAllForUser(user: User) {
    return this.repository.forUser(user.id, (tokens) => tokens.deleteAll())
  }

  // OAuth can replace a different account's cookie. Bind revocation to the
  // incoming secret independently of both the session and the new user.
  async revokeCookie(tokenValue: Secret<string>) {
    const match = await this.matchCookie(tokenValue)
    return match ? this.revokeFamily(match.row) : 0
  }

  private async matchCookie(tokenValue: Secret<string>) {
    const decoded = RememberMeToken.decode(tokenValue.release())
    if (!decoded) return null
    const id = tokenId(decoded.identifier)
    if (!id) return null
    const row = await this.repository.find(id)
    if (!row) return null
    const token = toToken(row)
    return token.verify(decoded.secret) ? { row, token } : null
  }

  private revokeFamily(row: TokenRow) {
    return this.repository.forUser(row.tokenable_id, (tokens) => tokens.deleteFamily(row.family_id))
  }

  private async issue(
    tokens: UserTokenTransaction,
    userId: number,
    familyId: string,
    expiresIn: string | number,
    now: Date
  ) {
    const { hash, secret, expiresAt } = RememberMeToken.createTransientToken(userId, 40, expiresIn)
    const row = {
      hash,
      family_id: familyId,
      rotated_at: null,
      grace_expires_at: null,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
    }
    const id = await tokens.insert(row)
    return toToken({ ...row, id, tokenable_id: userId }, secret)
  }
}
