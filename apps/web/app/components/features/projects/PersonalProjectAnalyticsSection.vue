<script setup lang="ts">
import type { PersonalProjectEntry, TelemetryRangePreset, WireId } from '@toktaken/shared'
import type { MenuSelectOption } from '~/components/common/MenuSelect.vue'
import { computed } from 'vue'
import { usePersonalAnalyticsQuery } from '~/composables/queries/usePersonalAnalyticsQuery'
import { buildProjectFilterOptions, formatProjectDisplayName } from '~/lib/personal-projects'

const ALL_PROJECTS = '__all__'

const RANGE_OPTIONS: ReadonlyArray<MenuSelectOption<TelemetryRangePreset>> = [
  { value: '24h', label: '近 24 小时' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
]

const props = defineProps<{
  selectedProjectId: WireId | null
  range: TelemetryRangePreset
  directoryEntries: readonly PersonalProjectEntry[]
}>()

const emit = defineEmits<{
  'update:selectedProjectId': [projectId: WireId | null]
  'update:range': [range: TelemetryRangePreset]
  editProject: [projectId: WireId]
}>()

const { analytics, isInitialLoading, isFetching, isLoadFailed, errorMessage, refetch } =
  usePersonalAnalyticsQuery({
    range: () => props.range,
    projectId: () => props.selectedProjectId,
  })

const liveNames = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {}
  for (const entry of props.directoryEntries) {
    map[entry.projectId] = formatProjectDisplayName(entry.projectId, entry)
  }
  return map
})

const projectOptions = computed<MenuSelectOption<string>[]>(() => {
  const options = buildProjectFilterOptions({
    directoryEntries: props.directoryEntries,
    breakdownItems: analytics.value?.breakdowns.projects,
    selectedProjectId: props.selectedProjectId,
  })
  return [{ value: ALL_PROJECTS, label: '全部项目' }, ...options]
})

const projectSelectModel = computed<string>({
  get: () => props.selectedProjectId ?? ALL_PROJECTS,
  set: (value) =>
    emit('update:selectedProjectId', value === ALL_PROJECTS ? null : (value as WireId)),
})

const rangeSelectModel = computed<TelemetryRangePreset>({
  get: () => props.range,
  set: (value) => emit('update:range', value),
})

function handleToggleProject(projectId: WireId) {
  emit('update:selectedProjectId', props.selectedProjectId === projectId ? null : projectId)
}
</script>

<template>
  <section class="space-y-4" aria-label="按项目筛选分析">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <h2 class="ds-title-m text-foreground">按项目用量分析</h2>
        <p class="ds-caption">按项目 ID 筛选个人 Token 分布与最近轮次明细</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <MenuSelect
          v-model="projectSelectModel"
          label="按项目筛选"
          :options="projectOptions"
        />
        <MenuSelect
          v-model="rangeSelectModel"
          label="统计周期"
          :options="RANGE_OPTIONS"
        />
        <button
          v-if="selectedProjectId"
          type="button"
          class="ds-btn ds-btn--text ds-btn--sm"
          @click="emit('update:selectedProjectId', null)"
        >
          <GoogleIcon name="close" :size="16" />
          清除项目筛选
        </button>
      </div>
    </div>

    <AnalyticsLoadError v-if="isLoadFailed" :message="errorMessage" @retry="refetch()" />

    <div
      v-else-if="isInitialLoading"
      class="grid gap-5 @min-[1100px]/page:grid-cols-12"
      aria-busy="true"
    >
      <div class="ds-card ds-card--pad space-y-3 @min-[1100px]/page:col-span-5">
        <div v-for="row in 4" :key="row" class="ds-skeleton h-9 w-full" />
      </div>
      <div class="ds-card ds-card--pad space-y-3 @min-[1100px]/page:col-span-7">
        <div v-for="row in 5" :key="row" class="ds-skeleton h-9 w-full" />
      </div>
    </div>

    <div
      v-else-if="analytics"
      :class="['grid items-start gap-5 transition-opacity @min-[1100px]/page:grid-cols-12', isFetching && 'opacity-70']"
    >
      <PersonalProjectBreakdownCard
        class="@min-[1100px]/page:col-span-5"
        :items="analytics.breakdowns.projects"
        :selected-project-id="selectedProjectId"
        :live-names="liveNames"
        @toggle-project="handleToggleProject"
        @edit-project="emit('editProject', $event)"
      />
      <PersonalProjectRecentTurnsCard
        class="@min-[1100px]/page:col-span-7"
        :turns="analytics.recentTurns"
        :live-names="liveNames"
        @edit-project="emit('editProject', $event)"
      />
    </div>
  </section>
</template>
