import type {
  TokenRepository,
  TokenRow,
  UserTokenTransaction,
} from '#auth/session/remember_me_token_repository'
import User from '#models/user'

export function makeUser(id: number) {
  const user = new User()
  user.id = id
  return user
}

/** Commit the snapshot only on success, including when authentication is rejected. */
export class MemoryTokens implements TokenRepository {
  rows = new Map<number, TokenRow>()
  private nextId = 1
  private pending = Promise.resolve()

  async find(id: number) {
    return this.rows.get(id) ?? null
  }

  forUser<T>(userId: number, work: (tokens: UserTokenTransaction) => Promise<T>) {
    const result = this.pending.then(async () => {
      const rows = new Map(this.rows)
      const owned = () => [...rows.values()].filter((row) => row.tokenable_id === userId)
      const remove = (matches: (row: TokenRow) => boolean) => {
        const targets = owned().filter(matches)
        for (const row of targets) rows.delete(row.id)
        return targets.length
      }
      const value = await work({
        findForUpdate: async (id) => owned().find((row) => row.id === id) ?? null,
        insert: async (row) => {
          const id = this.nextId++
          rows.set(id, { ...row, id, tokenable_id: userId })
          return id
        },
        markRotated: async (id, now, graceUntil) => {
          rows.set(id, {
            ...rows.get(id)!,
            rotated_at: now,
            grace_expires_at: graceUntil,
            updated_at: now,
          })
        },
        countIssuedSince: async (family, since, sourceId) =>
          owned().filter(
            (row) => row.id !== sourceId && row.family_id === family && row.created_at >= since
          ).length,
        pruneExpired: async (now) => {
          remove((row) => row.expires_at <= now)
        },
        deleteFamily: async (family) => remove((row) => row.family_id === family),
        deleteAll: async () => remove(() => true),
      })
      this.rows = rows
      return value
    })
    this.pending = result.then(
      () => {},
      () => {}
    )
    return result
  }
}
