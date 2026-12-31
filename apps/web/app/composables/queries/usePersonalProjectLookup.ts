import type { PersonalProjectEntry, WireId } from '@toktaken/shared'
import { useQueryClient } from '@tanstack/vue-query'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import { queryKeys } from '~/lib/query-keys'
import { personalProjectService } from '~/services/personal-project.service'

/** 按 projectId 刷新单条个人项目目录记录（用于实时榜编辑入口与 409 版本刷新）。 */
export function usePersonalProjectLookup() {
  const queryClient = useQueryClient()
  const { user } = useAuthSessionQuery()

  async function fetchById(projectId: WireId): Promise<PersonalProjectEntry | null> {
    return personalProjectService.fetchProjectById(projectId)
  }

  async function invalidateDirectory(): Promise<void> {
    const userId = user.value?.id
    await queryClient.invalidateQueries({
      queryKey: userId !== undefined ? queryKeys.projects.personal(userId) : queryKeys.projects.all,
    })
  }

  return {
    fetchById,
    invalidateDirectory,
  }
}
