<script setup lang="ts">
import type {
  OverviewRealtimeRankingDimension,
  OverviewRealtimeRankings,
  OverviewRealtimeRankingStat,
  WireId,
} from '@toktaken/shared'
import type { RealtimeMetric } from '~/lib/overview-charts'
import { computed, ref, watch } from 'vue'
import {
  buildRealtimeRankingRows,
  REALTIME_DIMENSION_OPTIONS_PERSONAL,
  REALTIME_STAT_OPTIONS,
} from '~/lib/overview-charts'

const props = withDefaults(
  defineProps<{
    rankings: OverviewRealtimeRankings
    projectNames?: Record<string, string>
    metric: RealtimeMetric
    scope: 'personal' | 'organization'
  }>(),
  {
    projectNames: undefined,
  }
)

const emit = defineEmits<{
  editProject: [projectId: WireId]
}>()

const personalDimension = ref<OverviewRealtimeRankingDimension>('device')
const dimension = computed(() =>
  props.scope === 'organization' ? 'member' : personalDimension.value
)
const stat = ref<OverviewRealtimeRankingStat>('latest')

watch(
  () => props.scope,
  () => { personalDimension.value = 'device' },
  { flush: 'sync' }
)

const rows = computed(() =>
  buildRealtimeRankingRows(
    props.rankings,
    dimension.value,
    stat.value,
    props.metric,
    props.scope === 'personal' ? props.projectNames : undefined
  )
)

const emptyText = computed(() => {
  if (dimension.value === 'project') return '近 30 分钟暂无活跃项目'
  if (dimension.value === 'member') return '近 30 分钟暂无活跃成员'
  return '近 30 分钟暂无活跃设备'
})
</script>

<template>
  <div class="pl-3 pr-2" aria-label="近 30 分钟实时排行">
    <div
      class="flex items-center justify-between gap-2 border-b border-(--md-sys-color-outline-variant) pb-1.5"
    >
      <span v-if="scope === 'organization'" class="text-xs font-medium text-muted-foreground">
        按成员
      </span>
      <MenuSelect
        v-else
        v-model="personalDimension"
        label="排行维度"
        :options="REALTIME_DIMENSION_OPTIONS_PERSONAL"
        align="start"
        trigger-variant="header"
      />
      <MenuSelect
        v-model="stat"
        label="排序口径"
        :options="REALTIME_STAT_OPTIONS"
        align="end"
        trigger-variant="header"
      />
    </div>

    <div class="h-[170px] overflow-y-auto">
      <div v-if="rows.length === 0" class="flex h-full items-center justify-center">
        <span class="ds-micro text-muted-foreground">{{ emptyText }}</span>
      </div>

      <ul v-else role="list">
        <li
          v-for="(row, index) in rows"
          :key="row.key"
          class="relative flex h-[34px] items-center justify-between gap-2"
        >
          <div class="flex min-w-0 flex-1 items-center gap-1">
            <span
              class="min-w-0 truncate text-sm font-medium text-foreground"
              :title="row.label"
            >
              {{ row.label }}
            </span>
            <button
              v-if="scope === 'personal' && row.projectId"
              type="button"
              class="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-(--md-sys-color-surface-container-high) hover:text-foreground"
              :aria-label="`编辑「${row.label}」备注`"
              title="编辑备注"
              @click="emit('editProject', row.projectId)"
            >
              <GoogleIcon name="edit" :size="15" />
            </button>
          </div>
          <span
            class="ds-num shrink-0 text-sm text-foreground"
            :title="row.detailTitle"
          >
            {{ row.formattedValue }}
          </span>

          <span
            v-if="index < rows.length - 1"
            class="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-(--md-sys-color-outline-variant)/60"
            aria-hidden="true"
          />
          <span
            class="pointer-events-none absolute bottom-0 left-0 h-[2px] bg-(--ds-series-1) transition-[width] duration-300 ease-out"
            :style="{ width: `${row.barPercent}%` }"
            aria-hidden="true"
          />
        </li>
      </ul>
    </div>
  </div>
</template>
