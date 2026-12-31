import type { QueryClient } from '@tanstack/vue-query'
import { queryKeys } from '~/lib/query-keys'

export interface RealtimeSessionController {
  clearPersonalSubscription: () => void
  resetSession: () => void
}

/**
 * 切换至组织视图时清除全部个人项目目录、个人实时映射与个人分析缓存，
 * 并取消旧的个人实时订阅，确保组织视图下内存与缓存不残留任何个人项目数据。
 */
export function clearPersonalProjectCaches(
  queryClient: QueryClient,
  wsManager?: Pick<RealtimeSessionController, 'clearPersonalSubscription'> | null
): void {
  wsManager?.clearPersonalSubscription()

  const personalPrefixes = [
    queryKeys.projects.all,
    [...queryKeys.analytics.all, 'realtime', 'personal'] as const,
    [...queryKeys.analytics.all, 'dashboard', 'personal'] as const,
  ]

  for (const queryKey of personalPrefixes) {
    void queryClient.cancelQueries({ queryKey })
    queryClient.removeQueries({ queryKey })
  }
}

/**
 * 退出登录或切换账户时清除全部账户私有缓存（项目目录、个人实时映射、分析、设备、组织等），
 * 并断开重置 WebSocket 会话与所有订阅基线。
 */
export function clearAccountSessionCaches(
  queryClient: QueryClient,
  wsManager?: Pick<RealtimeSessionController, 'resetSession'> | null
): void {
  wsManager?.resetSession()

  const privatePrefixes = [
    queryKeys.projects.all,
    queryKeys.analytics.all,
    queryKeys.devices.all,
    queryKeys.organizations.all,
    [...queryKeys.publicProfile.all, 'own-preview'] as const,
  ]

  for (const queryKey of privatePrefixes) {
    void queryClient.cancelQueries({ queryKey })
    queryClient.removeQueries({ queryKey })
  }
}
