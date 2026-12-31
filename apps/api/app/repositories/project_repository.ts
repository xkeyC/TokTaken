import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import {
  wireIdToUuid,
  uuidToWireId,
  type ProjectLabelRegistration,
  type WireId,
} from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'

const directory = 'telemetry_project_directory'
const devices = 'telemetry_project_devices'
const key = ['owner_user_id', 'project_id']

interface ProjectRow {
  project_id: string
  alias: string | null
  alias_version: string
  masked_label: string | null
  updated_at: Date
}

function entry(row: ProjectRow) {
  return {
    projectId: uuidToWireId(row.project_id),
    alias: row.alias,
    aliasVersion: Number(row.alias_version),
    maskedLabel: row.masked_label,
    updatedAt: row.updated_at.toISOString(),
  }
}

export default class ProjectRepository {
  async observe(
    device: AuthenticatedDeviceContext,
    projects: WireId[],
    labels?: Map<WireId, ProjectLabelRegistration>
  ) {
    if (!projects.length) return { revisions: new Map<WireId, number>(), changed: false }
    return db.transaction(async (trx) => {
      const rows = [...new Set(projects)].sort().map((id) => ({
        owner_user_id: device.ownerUserId,
        project_id: wireIdToUuid(id),
        masked_label: labels?.get(id)?.maskedLabel ?? null,
        label_revision: labels?.get(id)?.labelRevision ?? -1,
        updated_at: new Date(),
      }))
      const insert = trx.knexClient(directory).insert(rows).onConflict(key)
      const revisions = new Map<WireId, number>()
      let changed = false
      if (labels) {
        // Conditional merge holds each conflicting row until the revision read is complete.
        const written = await insert
          .merge(['masked_label', 'label_revision', 'updated_at'])
          .where(directory + '.label_revision', '<', trx.knexClient.ref('excluded.label_revision'))
          .returning('project_id')
        changed = written.length > 0
        const current = await trx
          .knexClient(directory)
          .where('owner_user_id', device.ownerUserId)
          .whereIn(
            'project_id',
            rows.map((r) => r.project_id)
          )
          .select('project_id', 'label_revision')
        for (const row of current)
          revisions.set(uuidToWireId(row.project_id), Number(row.label_revision))
      } else await insert.ignore()
      await trx
        .knexClient(devices)
        .insert(
          rows.map(({ owner_user_id, project_id }) => ({
            owner_user_id,
            project_id,
            device_id: device.deviceId,
          }))
        )
        .onConflict([...key, 'device_id'])
        .ignore()
      return { revisions, changed }
    })
  }

  async findMany(owner: number, ids: WireId[]) {
    if (!ids.length) return []
    const rows = await db
      .from(directory)
      .where('owner_user_id', owner)
      .whereIn('project_id', ids.map(wireIdToUuid))
      .select('project_id', 'alias', 'masked_label')
    return rows.map((row) => ({
      projectId: uuidToWireId(row.project_id),
      alias: row.alias as string | null,
      maskedLabel: row.masked_label as string | null,
    }))
  }

  async find(owner: number, id: WireId) {
    const row: ProjectRow | undefined = await db
      .from(directory)
      .where({ owner_user_id: owner, project_id: wireIdToUuid(id) })
      .first()
    return row ? entry(row) : null
  }

  async list(owner: number, page: number, pageSize: number, search?: string) {
    const query = db.from(directory).where('owner_user_id', owner)
    if (search) {
      const match = '%' + search.replace(/[\\%_]/g, '\\$&') + '%'
      query.where((q) =>
        q
          .whereILike('alias', match)
          .orWhereILike('masked_label', match)
          .orWhereRaw('LOWER(SUBSTRING(CAST(project_id AS VARCHAR) FROM 1 FOR 8)) LIKE LOWER(?)', [
            match,
          ])
      )
    }
    const result = await query
      .orderBy('updated_at', 'desc')
      .orderBy('project_id', 'asc')
      .paginate(page, pageSize)
    return { entries: result.all().map(entry), total: result.total, page, pageSize }
  }

  async patch(owner: number, id: WireId, alias: string | null, version: number) {
    return db.transaction(async (trx) => {
      const where = { owner_user_id: owner, project_id: wireIdToUuid(id) }
      const current: ProjectRow | undefined = await trx
        .knexClient(directory)
        .where(where)
        .forUpdate()
        .first()
      if (!current) return 'missing' as const
      if (Number(current.alias_version) !== version) return 'conflict' as const
      const [row] = await trx
        .knexClient(directory)
        .where(where)
        .update({ alias, alias_version: version + 1, updated_at: new Date() })
        .returning('*')
      return entry(row)
    })
  }

  static async detach(trx: TransactionClientContract, deviceId: string, owner: number) {
    const ids = trx.knexClient(devices).where('device_id', deviceId).select('project_id')
    const affected = await trx
      .knexClient(directory)
      .where('owner_user_id', owner)
      .whereIn('project_id', ids)
      .orderBy('project_id')
      .forUpdate()
      .pluck('project_id')
    if (!affected.length) return
    await trx.knexClient(devices).where('device_id', deviceId).delete()
    await trx
      .knexClient(directory)
      .where('owner_user_id', owner)
      .whereIn('project_id', affected)
      .whereNotExists(
        trx
          .knexClient(devices)
          .where('owner_user_id', owner)
          .where(devices + '.project_id', trx.knexClient.ref(directory + '.project_id'))
      )
      .delete()
  }
}
