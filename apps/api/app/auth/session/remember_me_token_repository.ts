import type { RememberMeTokenDbColumns } from '@adonisjs/auth/types/session'
import type User from '#models/user'

const TABLE = 'remember_me_tokens'

export interface TokenRow extends RememberMeTokenDbColumns {
  id: number
  tokenable_id: number
  family_id: string
  rotated_at: Date | null
  grace_expires_at: Date | null
}

export interface UserTokenTransaction {
  findForUpdate(id: number): Promise<TokenRow | null>
  insert(row: Omit<TokenRow, 'id' | 'tokenable_id'>): Promise<number>
  markRotated(id: number, now: Date, graceUntil: Date): Promise<void>
  countIssuedSince(familyId: string, since: Date, sourceId: number): Promise<number>
  pruneExpired(now: Date): Promise<void>
  deleteFamily(familyId: string): Promise<number>
  deleteAll(): Promise<number>
}

export interface TokenRepository {
  find(id: number): Promise<TokenRow | null>
  forUser<T>(userId: number, work: (tokens: UserTokenTransaction) => Promise<T>): Promise<T>
}

export default class RememberMeTokenRepository implements TokenRepository {
  constructor(private readonly model: typeof User) {}

  private get client() {
    return this.model.$adapter.query(this.model).client
  }

  async find(id: number): Promise<TokenRow | null> {
    return this.client.query<TokenRow>().from(TABLE).where('id', id).first()
  }

  async forUser<T>(userId: number, work: (tokens: UserTokenTransaction) => Promise<T>): Promise<T> {
    return this.client.transaction(async (trx) => {
      // Serialize writes across siblings. A DELETE racing an INSERT on another
      // sibling could otherwise miss the new row in its statement snapshot.
      await trx.from(this.model.table).select('id').where('id', userId).forUpdate().first()
      const rows = () => trx.from(TABLE).where('tokenable_id', userId)

      return work({
        findForUpdate: async (id) => rows().where('id', id).forUpdate().first(),
        insert: async (row) => {
          const [created] = await trx
            .table<{ id: number }>(TABLE)
            .insert({ ...row, tokenable_id: userId })
            .returning('id')
          return created.id
        },
        markRotated: async (id, now, graceUntil) => {
          await rows().where('id', id).update({
            rotated_at: now,
            grace_expires_at: graceUntil,
            updated_at: now,
          })
        },
        countIssuedSince: async (familyId, since, sourceId) => {
          const result = await rows()
            .where('family_id', familyId)
            .whereNot('id', sourceId)
            .where('created_at', '>=', since)
            .count('* as total')
            .first()
          return Number(result.total)
        },
        pruneExpired: async (now) => {
          await rows().where('expires_at', '<=', now).delete()
        },
        deleteFamily: async (familyId) =>
          Number(await rows().where('family_id', familyId).delete()),
        deleteAll: async () => Number(await rows().delete()),
      })
    })
  }
}
