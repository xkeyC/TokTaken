<script setup lang="ts">
import type { OverviewRealtimeResponse, WireId } from '@toktaken/shared'
import type { MetricTabItem } from '~/components/common/MetricTabsCard.vue'
import type { RealtimeMetric } from '~/lib/overview-charts'
import { computed, ref } from 'vue'
import { OVERVIEW_REALTIME_PLOT_HEIGHT } from '~/lib/overview-charts'
import {
  formatCompactTokens,
  formatExactNumber,
  formatExactUsd,
  formatUsd,
} from '~/lib/telemetry-format'

const props = defineProps<{
  realtime: OverviewRealtimeResponse | null
  scope: 'personal' | 'organization'
  isLoading: boolean
  isError: boolean
}>()

const emit = defineEmits<{
  retry: []
  editProject: [projectId: WireId]
}>()

const activeTab = ref<RealtimeMetric>('tokens')

const tabs = computed<MetricTabItem[]>(() => {
  const totals = props.realtime?.totals
  return [
    {
      key: 'tokens',
      label: '实时 Token',
      value: totals ? formatCompactTokens(totals.totalTokens) : '—',
      valueTitle: totals ? formatExactNumber(totals.totalTokens) : undefined,
      subText: '近 30 分钟累计',
    },
    {
      key: 'cost',
      label: '预估价值',
      value: totals ? formatUsd(totals.estimatedCostUsd) : '—',
      valueTitle: totals ? formatExactUsd(totals.estimatedCostUsd) : undefined,
      unit: totals ? 'USD' : undefined,
      subText: '近 30 分钟累计',
    },
  ]
})
</script>

<template>
  <MetricTabsCard v-model="activeTab" :tabs="tabs" compact aria-label="近 30 分钟实时指标">
    <div
      v-if="isLoading && !realtime"
      class="flex h-[372px] items-end gap-1 px-4 pt-4 pb-7"
      aria-busy="true"
      aria-label="正在加载实时数据"
    >
      <div
        v-for="bar in 24"
        :key="bar"
        class="ds-skeleton flex-1"
        :style="{ height: `${20 + ((bar * 37) % 70)}%` }"
      />
    </div>

    <div
      v-else-if="isError && !realtime"
      class="flex h-[372px] flex-col items-center justify-center gap-2.5 pb-5 text-center"
      role="alert"
    >
      <GoogleIcon name="cloud_off" :size="24" class="text-muted-foreground" />
      <p class="ds-caption">无法加载实时上报数据</p>
      <button type="button" class="ds-btn ds-btn--tonal ds-btn--sm" @click="emit('retry')">
        重试
      </button>
    </div>

    <div v-else-if="realtime" class="flex flex-col pb-5">
      <OverviewRealtimeBarPlot
        :points="realtime.points"
        :metric="activeTab"
        :height="OVERVIEW_REALTIME_PLOT_HEIGHT"
      />
      <OverviewRealtimeRankingTable
        class="mt-3"
        :rankings="realtime.rankings"
        :project-names="scope === 'personal' ? realtime.projectNames : undefined"
        :metric="activeTab"
        :scope="scope"
        @edit-project="emit('editProject', $event)"
      />
    </div>
  </MetricTabsCard>
</template>
