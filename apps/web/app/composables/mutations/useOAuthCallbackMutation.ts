import type {
  AuthSessionResponse,
  OAuthCallbackRequest,
  OAuthProviderName,
} from '@toktaken/shared'
import { useMutation, useQueryClient } from '@tanstack/vue-query'
import { clearAccountSessionCaches } from '~/lib/personal-project-isolation'
import { queryKeys } from '~/lib/query-keys'
import { authService, DEFAULT_AUTH_PROVIDERS } from '~/services/auth.service'
import { getRealtimeTelemetryWsManager } from '~/services/realtime-ws.service'

export interface CompleteOAuthCallbackVariables {
  provider: OAuthProviderName
  payload: OAuthCallbackRequest
}

export function useOAuthCallbackMutation() {
  const queryClient = useQueryClient()
  const runtimeConfig = useRuntimeConfig()
  const scopeHeaderState = useState<string | null>('toktaken-workspace-scope', () => null)

  return useMutation({
    mutationFn: ({ provider, payload }: CompleteOAuthCallbackVariables) =>
      authService.completeOAuthCallback(provider, payload, scopeHeaderState.value ?? undefined),
    onSuccess: (result) => {
      const previous = queryClient.getQueryData<AuthSessionResponse>(queryKeys.auth.session())
      if (previous?.user?.id !== result.user.id) {
        const wsManager = import.meta.client
          ? getRealtimeTelemetryWsManager(runtimeConfig.public.apiBaseUrl)
          : null
        clearAccountSessionCaches(queryClient, wsManager)
      }

      const nextSession: AuthSessionResponse = {
        authenticated: true,
        user: result.user,
        providers: previous?.providers?.length ? previous.providers : DEFAULT_AUTH_PROVIDERS,
      }

      queryClient.setQueryData<AuthSessionResponse>(queryKeys.auth.session(), nextSession)
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.all })
    },
  })
}
