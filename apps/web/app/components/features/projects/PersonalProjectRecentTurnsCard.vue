<script setup lang="ts">
import type { TelemetryRecentTurnItem, WireId } from '@toktaken/shared'
import { isWireId } from '@toktaken/shared'
import { computed } from 'vue'
import { disambiguateProjectLabels, formatProjectDisplayName } from '~/lib/personal-projects'
import {
  formatCompactTokens,
  formatDurationMs,
  formatExactNumber,
  formatShortDateTime,
} from '~/lib/telemetry-format'

const props = withDefaults(
  defineProps<{
    turns: readonly TelemetryRecentTurnItem[]
    liveNames?: Record<string, string>
  }>(),
  {
    liveNames: () => ({}),
  }
)

const emit = defineEmits<{
  editProject: [projectId: WireId]
}>()

const rows = computed(() => {
  const resolved = props.turns.map((turn) => ({
    turn,
    projectId: turn.projectId && isWireId(turn.projectId) ? turn.projectId : null,
    baseLabel: formatProjectDisplayName(turn.projectId, {
      displayName: (turn.projectId ? props.liveNames[turn.projectId] : null) || turn.projectDisplayName,
    }),
  }))

  const disambiguated = disambiguateProjectLabels(
    resolved.map((entry) => ({ projectId: entry.projectId, label: entry.baseLabel }))
  )

  return resolved.map(({ turn, projectId, baseLabel }) => ({
    key: `${turn.deviceId}:${turn.sessionId}:${turn.turnId}`,
    projectId,
    projectLabel: (projectId ? disambiguated.get(projectId) : null) ?? baseLabel,
    harness: turn.harness,
    modelsLabel: turn.models.length > 0 ? turn.models.join(', ') : '—',
    totalTokens: turn.totalTokens,
    durationLabel: formatDurationMs(turn.durationMs > 0 ? turn.durationMs : null),
    endedAtLabel: formatShortDateTime(turn.endedAt),
  }))
})
</script>

<template>
  <section class="ds-card flex flex-col overflow-hidden" aria-label="最近轮次明细">
    <header class="px-6 pt-[18px] pb-2">
      <div class="ds-card__head">
        <span class="ds-card__icon">
          <GoogleIcon name="forum" :size="20" />
        </span>
        <h2 class="ds-card__title">最近轮次</h2>
      </div>
    </header>

    <div v-if="rows.length === 0" class="px-6 py-8 text-center">
      <p class="ds-caption text-muted-foreground">当前筛选条件下暂无最近轮次记录</p>
    </div>

    <div v-else class="min-w-0 flex-1 overflow-x-auto">
      <table class="ds-table ds-table--dense w-full [&_td]:px-5 [&_th]:px-5">
        <thead>
          <tr>
            <th>项目</th>
            <th>Harness</th>
            <th>模型</th>
            <th class="is-num">Token</th>
            <th class="is-num">耗时</th>
            <th class="is-num">时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key">
            <td>
              <div class="flex max-w-[200px] items-center gap-1.5">
                <span class="min-w-0 truncate text-sm font-medium text-foreground" :title="row.projectLabel">
                  {{ row.projectLabel }}
                </span>
                <button
                  v-if="row.projectId"
                  type="button"
                  class="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-(--md-sys-color-surface-container-high) hover:text-foreground"
                  :aria-label="`编辑「${row.projectLabel}」备注`"
                  title="编辑备注"
                  @click="emit('editProject', row.projectId)"
                >
                  <GoogleIcon name="edit" :size="15" />
                </button>
              </div>
            </td>
            <td class="whitespace-nowrap text-muted-foreground">{{ row.harness }}</td>
            <td>
              <span class="block max-w-[180px] truncate text-muted-foreground" :title="row.modelsLabel">
                {{ row.modelsLabel }}
              </span>
            </td>
            <td class="is-num" :title="formatExactNumber(row.totalTokens)">
              {{ formatCompactTokens(row.totalTokens) }}
            </td>
            <td class="is-num whitespace-nowrap text-muted-foreground">{{ row.durationLabel }}</td>
            <td class="is-num whitespace-nowrap text-muted-foreground">{{ row.endedAtLabel }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
