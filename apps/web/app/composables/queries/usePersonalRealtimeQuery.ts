import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useAuthSessionQuery } from "~/composables/queries/useAuthSessionQuery";
import { useRealtimeWsSubscription } from "~/composables/shared/useRealtimeWsSubscription";
import { useWorkspaceScope } from "~/composables/shared/useWorkspaceScope";
import { keepPreviousWithinAccount } from "~/lib/account-placeholder";
import { queryKeys } from "~/lib/query-keys";
import { personalRealtimeView } from "~/lib/realtime-ws";
import { analyticsService } from "~/services/analytics.service";
import { getRealtimeTelemetryWsManager } from "~/services/realtime-ws.service";

const HTTP_FALLBACK_REFETCH_INTERVAL_MS = 30_000;

export function usePersonalRealtimeQuery() {
  const { user } = useAuthSessionQuery();
  const { isOrganizationScope } = useWorkspaceScope();
  const runtimeConfig = useRuntimeConfig();

  const userId = computed(() => user.value?.id ?? null);
  const isPersonalActive = computed(
    () => userId.value !== null && !isOrganizationScope.value,
  );
  const wsTarget = computed(() =>
    isPersonalActive.value ? ({ scope: "personal" } as const) : null,
  );

  const { isWsFallback, reconnect } = useRealtimeWsSubscription(wsTarget, {
    userId,
  });
  const shouldEnableHttp = computed(
    () => isPersonalActive.value && isWsFallback.value,
  );

  const query = useQuery({
    queryKey: computed(() =>
      queryKeys.analytics.personalRealtime(userId.value),
    ),
    queryFn: async () => {
      const fallback = await analyticsService
        .fetchPersonalRealtime()
        .then(personalRealtimeView);
      // A WebSocket baseline that arrived during the HTTP round trip is newer.
      return (
        getRealtimeTelemetryWsManager(
          runtimeConfig.public.apiBaseUrl,
        ).getLatest({
          scope: "personal",
        })?.data ?? fallback
      );
    },
    enabled: shouldEnableHttp,
    placeholderData: keepPreviousWithinAccount(() => userId.value),
    staleTime: 10_000,
    refetchInterval: computed(() =>
      shouldEnableHttp.value ? HTTP_FALLBACK_REFETCH_INTERVAL_MS : false,
    ),
    retry: 1,
  });

  const isLoadFailed = computed(
    () => isPersonalActive.value && query.isError.value && !query.data.value,
  );
  const isInitialLoading = computed(
    () => isPersonalActive.value && !query.data.value && !isLoadFailed.value,
  );

  const errorMessage = computed(() => {
    const err = query.error.value as {
      data?: { error?: { message?: string } };
    } | null;
    return err?.data?.error?.message ?? "请检查网络后重试。";
  });

  function refetch() {
    reconnect();
    return query.refetch();
  }

  return {
    ...query,
    refetch,
    realtime: computed(() => query.data.value ?? null),
    isInitialLoading,
    isLoadFailed,
    errorMessage,
  };
}
