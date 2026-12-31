import type { MaybeRefOrGetter } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { computed, toValue } from "vue";
import { useRealtimeWsSubscription } from "~/composables/shared/useRealtimeWsSubscription";
import { queryKeys } from "~/lib/query-keys";
import { organizationRealtimeView } from "~/lib/realtime-ws";
import { analyticsService } from "~/services/analytics.service";
import { getRealtimeTelemetryWsManager } from "~/services/realtime-ws.service";

const HTTP_FALLBACK_REFETCH_INTERVAL_MS = 30_000;

export function useOrganizationRealtimeQuery(
  organizationIdSource: MaybeRefOrGetter<number | null | undefined>,
) {
  const organizationId = computed(() => {
    const value = toValue(organizationIdSource);
    return typeof value === "number" && Number.isInteger(value) && value > 0
      ? value
      : null;
  });

  const wsTarget = computed(() =>
    organizationId.value !== null
      ? ({
          scope: "organization",
          organizationId: organizationId.value,
        } as const)
      : null,
  );

  const { isWsFallback, reconnect } = useRealtimeWsSubscription(wsTarget);
  const runtimeConfig = useRuntimeConfig();
  const shouldEnableHttp = computed(
    () => organizationId.value !== null && isWsFallback.value,
  );

  const query = useQuery({
    queryKey: computed(() =>
      queryKeys.analytics.organizationRealtime(organizationId.value ?? 0),
    ),
    queryFn: async () => {
      const id = organizationId.value;
      if (id === null) {
        throw new Error("Invalid organizationId");
      }
      const fallback = await analyticsService
        .fetchOrganizationRealtime(id)
        .then(organizationRealtimeView);
      return (
        getRealtimeTelemetryWsManager(
          runtimeConfig.public.apiBaseUrl,
        ).getLatest({
          scope: "organization",
          organizationId: id,
        })?.data ?? fallback
      );
    },
    enabled: shouldEnableHttp,
    staleTime: 10_000,
    refetchInterval: computed(() =>
      shouldEnableHttp.value ? HTTP_FALLBACK_REFETCH_INTERVAL_MS : false,
    ),
    retry: 1,
  });

  const isLoadFailed = computed(
    () =>
      organizationId.value !== null && query.isError.value && !query.data.value,
  );
  const isInitialLoading = computed(
    () =>
      organizationId.value !== null && !query.data.value && !isLoadFailed.value,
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
