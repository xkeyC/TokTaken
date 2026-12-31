import type {
  ApiSuccessResponse,
  PatchPersonalProjectRequest,
  PatchPersonalProjectResponse,
  PersonalProjectDirectoryResponse,
  PersonalProjectEntry,
  PersonalProjectQueryParams,
  WireId,
} from '@toktaken/shared'
import { useApiClient } from '~/lib/api-client'
import { isProjectNotFoundError } from '~/lib/personal-projects'

/**
 * Pure HTTP transport adapter for the owner-only personal project directory endpoints.
 * UI components MUST NOT call services directly; consume via query/mutation composables.
 */
export const personalProjectService = {
  async fetchProjects(
    params: PersonalProjectQueryParams = {}
  ): Promise<PersonalProjectDirectoryResponse> {
    const client = useApiClient()
    const query: Record<string, string | number> = {}
    if (params.page !== undefined) query.page = params.page
    if (params.pageSize !== undefined) query.pageSize = params.pageSize
    const trimmedSearch = params.search?.trim()
    if (trimmedSearch) query.search = trimmedSearch

    const response = await client<ApiSuccessResponse<PersonalProjectDirectoryResponse>>(
      '/api/v1/me/projects',
      { query }
    )
    return response.data
  },

  /** 按项目 ID 读取单条目录记录；不存在或不属于本人时返回 null。 */
  async fetchProjectById(projectId: WireId): Promise<PersonalProjectEntry | null> {
    const client = useApiClient()
    try {
      const response = await client<ApiSuccessResponse<PatchPersonalProjectResponse>>(
        `/api/v1/me/projects/${projectId}`
      )
      return response.data.entry
    } catch (err) {
      if (isProjectNotFoundError(err)) return null
      throw err
    }
  },

  async patchProject(
    projectId: WireId,
    payload: PatchPersonalProjectRequest
  ): Promise<PersonalProjectEntry> {
    const client = useApiClient()
    const response = await client<ApiSuccessResponse<PatchPersonalProjectResponse>>(
      `/api/v1/me/projects/${projectId}`,
      {
        method: 'PATCH',
        body: payload,
      }
    )
    return response.data.entry
  },
}
