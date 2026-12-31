<script setup lang="ts">
import type { TelemetryBreakdownItem, WireId } from '@toktaken/shared'
import { isWireId } from '@toktaken/shared'
import { computed } from 'vue'
import { disambiguateProjectLabels, formatProjectDisplayName } from '~/lib/personal-projects'
import { formatCompactTokens, formatExactNumber, formatPercent } from '~/lib/telemetry-format'

const props = withDefaults(
  defineProps<{
    items: readonly TelemetryBreakdownItem[]
    selectedProjectId?: WireId | null
    liveNames?: Record<string, string>
  }>(),
  {
    selectedProjectId: null,
    liveNames: () => ({}),
  }
)

const emit = defineEmits<{
  toggleProject: [projectId: WireId]
  editProject: [projectId: WireId]
}>()

const rows = computed(() => {
  const total = props.items.reduce((sum, item) => sum + Math.max(0, item.totalTokens), 0)
  const resolved = props.items.map((item) => ({
    item,
    projectId: isWireId(item.key) ? item.key : null,
    baseLabel: formatProjectDisplayName(item.key, {
      displayName: props.liveNames[item.key] || item.label,
    }),
  }))
  const disambiguated = disambiguateProjectLabels(
    resolved.map((entry) => ({ projectId: entry.projectId, label: entry.baseLabel }))
  )

  return resolved.map(({ item, projectId, baseLabel }) => {
    const share = total > 0 ? item.totalTokens / total : 0
    return {
      key: item.key,
      projectId,
      label: (projectId ? disambiguated.get(projectId) : null) ?? baseLabel,
      totalTokens: item.totalTokens,
      turnCount: item.turnCount,
      share,
    }
  })
})
</script>

<template>
  <section class="ds-card flex flex-col overflow-hidden" aria-label="按项目用量分布">
    <header class="px-6 pt-[18px] pb-3">
      <div class="ds-card__head">
        <span class="ds-card__icon">
          <GoogleIcon name="insights" :size="20" />
        </span>
        <h2 class="ds-card__title">按项目用量分布</h2>
      </div>
    </header>

    <div v-if="rows.length === 0" class="px-6 py-8 text-center">
      <p class="ds-caption text-muted-foreground">所选周期内暂无项目用量记录</p>
    </div>

    <ul v-else class="divide-y divide-(--md-sys-color-outline-variant)/35 px-6 pb-4" role="list">
      <li v-for="row in rows" :key="row.key" class="py-3">
        <div class="flex items-center justify-between gap-2">
          <button
            v-if="row.projectId"
            type="button"
            :class="[
              'min-w-0 flex-1 truncate text-left text-sm font-medium transition-colors',
              selectedProjectId === row.projectId
                ? 'text-primary'
                : 'text-foreground hover:text-primary',
            ]"
            :title="row.label"
            :aria-pressed="selectedProjectId === row.projectId"
            @click="emit('toggleProject', row.projectId)"
          >
            {{ row.label }}
          </button>
          <span v-else class="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">
            {{ row.label }}
          </span>

          <span class="ds-num shrink-0 text-sm text-foreground" :title="formatExactNumber(row.totalTokens)">
            {{ formatCompactTokens(row.totalTokens) }}
          </span>
          <span class="ds-micro ds-num w-11 shrink-0 text-right text-muted-foreground">
            {{ formatPercent(row.share) }}
          </span>
          <button
            v-if="row.projectId"
            type="button"
            class="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-(--md-sys-color-surface-container-high) hover:text-foreground"
            :aria-label="`编辑「${row.label}」备注`"
            title="编辑备注"
            @click="emit('editProject', row.projectId)"
          >
            <GoogleIcon name="edit" :size="16" />
          </button>
        </div>
        <div class="mt-1.5 flex items-center gap-3">
          <ProgressMeter
            :value="row.share"
            :label="`${row.label} 占比 ${formatPercent(row.share)}`"
            class="flex-1"
          />
          <span class="ds-micro ds-num shrink-0 text-muted-foreground">
            {{ formatExactNumber(row.turnCount) }} 轮
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>
