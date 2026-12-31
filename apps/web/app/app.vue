<script setup lang="ts">
import { useQueryClient } from '@tanstack/vue-query'
import { watch } from 'vue'
import { useAuthSessionQuery } from '~/composables/queries/useAuthSessionQuery'
import { clearAccountSessionCaches } from '~/lib/personal-project-isolation'
import { getRealtimeTelemetryWsManager } from '~/services/realtime-ws.service'

const queryClient = useQueryClient()
const runtimeConfig = useRuntimeConfig()
const { user } = useAuthSessionQuery()

watch(
  () => user.value?.id ?? null,
  (nextUserId, previousUserId) => {
    if (previousUserId !== undefined && previousUserId !== null && nextUserId !== previousUserId) {
      const wsManager = import.meta.client
        ? getRealtimeTelemetryWsManager(runtimeConfig.public.apiBaseUrl)
        : null
      clearAccountSessionCaches(queryClient, wsManager)
    }
  }
)
</script>

<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>
