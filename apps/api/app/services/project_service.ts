import { inject } from '@adonisjs/core'
import emitter from '@adonisjs/core/services/emitter'
import logger from '@adonisjs/core/services/logger'
import {
  isWireId,
  normalizeProjectAlias,
  resolveProjectDisplayName,
  type ProjectLabelsRequest,
  type ProjectLabelsResponse,
  type PersonalProjectEntry,
  type PersonalProjectQueryParams,
  type PersonalProjectDirectoryResponse,
  type PatchPersonalProjectResponse,
  type PatchPersonalProjectRequest,
  type WireId,
} from '@toktaken/shared'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import {
  PersonalProjectNotFoundException,
  ProjectAliasConflictException,
  TelemetryPayloadValidationException,
} from '#exceptions/telemetry_exception'
import ProjectRepository from '#repositories/project_repository'

declare module '@adonisjs/core/types' {
  interface EventsList {
    'project:changed': number
  }
}

function display(entry: Omit<PersonalProjectEntry, 'displayName'>): PersonalProjectEntry {
  return { ...entry, displayName: resolveProjectDisplayName(entry.projectId, entry) }
}

@inject()
export default class ProjectService {
  constructor(private readonly projects: ProjectRepository) {}

  async register(
    device: AuthenticatedDeviceContext,
    { labels }: ProjectLabelsRequest
  ): Promise<ProjectLabelsResponse> {
    const latest = new Map<WireId, (typeof labels)[number]>()
    for (const label of labels) {
      if ((latest.get(label.projectId)?.labelRevision ?? -1) < label.labelRevision)
        latest.set(label.projectId, label)
    }
    const { changed, revisions } = await this.projects.observe(device, [...latest.keys()], latest)
    if (changed) await emitter.emit('project:changed', device.ownerUserId)
    return {
      labels: labels.map(({ projectId }) => ({
        projectId,
        labelRevision: revisions.get(projectId)!,
      })),
    }
  }

  async list(
    owner: number,
    { page = 1, pageSize = 25, search }: PersonalProjectQueryParams
  ): Promise<PersonalProjectDirectoryResponse> {
    const result = await this.projects.list(owner, page, pageSize, search)
    return { ...result, entries: result.entries.map(display) }
  }

  async get(owner: number, id: WireId): Promise<PatchPersonalProjectResponse> {
    const row = await this.projects.find(owner, id)
    if (!row) throw new PersonalProjectNotFoundException()
    return { entry: display(row) }
  }

  async patch(
    owner: number,
    id: WireId,
    input: PatchPersonalProjectRequest
  ): Promise<PatchPersonalProjectResponse> {
    const alias = normalizeProjectAlias(input.alias)
    if (alias === undefined) throw new TelemetryPayloadValidationException('Invalid alias.')
    const result = await this.projects.patch(owner, id, alias, input.aliasVersion)
    if (result === 'missing') throw new PersonalProjectNotFoundException()
    if (result === 'conflict') throw new ProjectAliasConflictException()
    await emitter.emit('project:changed', owner)
    return { entry: display(result) }
  }

  async names(owner: number, keys: (string | null)[]): Promise<Record<string, string>> {
    const ids = [...new Set(keys.filter(isWireId))]
    const rows = await this.projects.findMany(owner, ids).catch(() => {
      logger.warn('Project directory unavailable, using project short codes')
      return []
    })
    const entries = new Map(rows.map((row) => [row.projectId, row]))
    return Object.fromEntries(ids.map((id) => [id, resolveProjectDisplayName(id, entries.get(id))]))
  }
}
