import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import { InvalidDeviceKeyException } from '#exceptions/device_exception'
import ProjectService from '#services/project_service'
import {
  labelsValidator,
  listProjectsValidator,
  patchProjectValidator,
  projectParamsValidator,
} from '#validators/project'

@inject()
export default class ProjectsController {
  constructor(private readonly projects: ProjectService) {}

  async register({ request, serialize, authenticatedDevice }: HttpContext) {
    if (!authenticatedDevice) throw new InvalidDeviceKeyException()
    const input = await request.validateUsing(labelsValidator, { data: request.body() })
    return serialize(await this.projects.register(authenticatedDevice, input))
  }

  async index({ auth, request, serialize }: HttpContext) {
    const query = await request.validateUsing(listProjectsValidator, { data: request.qs() })
    return serialize(await this.projects.list(auth.getUserOrFail().id, query))
  }

  async show({ auth, params, request, serialize }: HttpContext) {
    const { projectId } = await request.validateUsing(projectParamsValidator, { data: params })
    return serialize(await this.projects.get(auth.getUserOrFail().id, projectId))
  }

  async update({ auth, params, request, serialize }: HttpContext) {
    const { projectId } = await request.validateUsing(projectParamsValidator, { data: params })
    const input = await request.validateUsing(patchProjectValidator, { data: request.body() })
    return serialize(await this.projects.patch(auth.getUserOrFail().id, projectId, input))
  }
}
