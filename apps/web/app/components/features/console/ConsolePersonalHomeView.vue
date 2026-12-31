<script setup lang="ts">
import type { OverviewTrendRange, WireId } from '@toktaken/shared'
import type { OverviewCoverageCard } from '~/components/features/console/OverviewTodayKpiGrid.vue'
import { computed, ref } from 'vue'
import { usePersonalOverviewQuery } from '~/composables/queries/usePersonalOverviewQuery'
import { usePersonalRealtimeQuery } from '~/composables/queries/usePersonalRealtimeQuery'
import { usePersonalTrendQuery } from '~/composables/queries/usePersonalTrendQuery'
import { formatExactNumber, formatLocalTimeHHmm } from '~/lib/telemetry-format'

const trendRange = ref<OverviewTrendRange>('last_7d')
const editDialogOpen = ref(false)
const editingProjectId = ref<WireId | null>(null)

function openRealtimeProjectEdit(projectId: WireId) {
  editingProjectId.value = projectId
  editDialogOpen.value = true
}

const { overview, isInitialLoading, isLoadFailed, errorMessage, refetch } =
  usePersonalOverviewQuery()

const {
  trend,
  isInitialLoading: isTrendLoading,
  isFetching: isTrendFetching,
  isLoadFailed: isTrendError,
  refetch: refetchTrend,
} = usePersonalTrendQuery(trendRange)

const {
  realtime,
  isInitialLoading: isRealtimeLoading,
  isLoadFailed: isRealtimeError,
  refetch: refetchRealtime,
} = usePersonalRealtimeQuery()

const cutoffTime = computed(() =>
  overview.value ? formatLocalTimeHHmm(overview.value.generatedAt) : ''
)

const coverageCard = computed<OverviewCoverageCard | null>(() => {
  if (!overview.value) return null
  return {
    title: '设备与项目',
    icon: 'devices',
    primaryCount: overview.value.today.activeDeviceCount,
    primaryUnit: '台',
    primaryLabel: '活跃设备',
    secondaryCount: overview.value.today.activeProjectCount,
    secondaryUnit: '个',
    secondaryLabel: '活跃项目',
    footerLabel: '已接入设备',
    footerValue: `${formatExactNumber(overview.value.registeredDeviceCount)} 台`,
  }
})
</script>

<template>
  <div>
    <div v-if="isInitialLoading" class="space-y-5">
      <OverviewKpiSkeleton />
      <OverviewChartsSkeleton />
    </div>
    <AnalyticsLoadError v-else-if="isLoadFailed" :message="errorMessage" @retry="refetch()" />
    <div v-else-if="overview && coverageCard" class="space-y-5">
      <OverviewTodayKpiGrid
        :today="overview.today"
        :yesterday-same-time="overview.yesterdaySameTime"
        :comparison="overview.comparison"
        :coverage-card="coverageCard"
        :cutoff-time="cutoffTime"
      />
      <div class="grid items-stretch gap-5 @min-[1100px]/page:grid-cols-12">
        <OverviewTrendCard
          v-model:range="trendRange"
          class="@min-[1100px]/page:col-span-8"
          :trend="trend"
          :is-loading="isTrendLoading"
          :is-fetching="isTrendFetching"
          :is-error="isTrendError"
          @retry="refetchTrend()"
        />
        <OverviewRealtimeCard
          class="@min-[1100px]/page:col-span-4"
          scope="personal"
          :realtime="realtime"
          :is-loading="isRealtimeLoading"
          :is-error="isRealtimeError"
          @retry="refetchRealtime()"
          @edit-project="openRealtimeProjectEdit"
        />
      </div>
      <OverviewRankingsGrid scope="personal" />
      <OverviewActivityHeatmapCard scope="personal" />
      <ProjectAliasEditDialog
        v-model:open="editDialogOpen"
        :project-id="editingProjectId"
      />
    </div>
  </div>
</template>
