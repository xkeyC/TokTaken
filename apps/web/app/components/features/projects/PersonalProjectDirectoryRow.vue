<script setup lang="ts">
import type { PersonalProjectEntry } from '@toktaken/shared'
import { computed } from 'vue'
import { formatZhDateTime } from '~/lib/organization-utils'
import { formatProjectShortCode, resolveMaskedProjectName } from '~/lib/personal-projects'

const props = withDefaults(
  defineProps<{
    entry: PersonalProjectEntry
    disambiguatedAlias?: string | null
    selected?: boolean
  }>(),
  {
    disambiguatedAlias: null,
    selected: false,
  }
)

const emit = defineEmits<{
  edit: [entry: PersonalProjectEntry]
  filter: [entry: PersonalProjectEntry]
}>()

const maskedName = computed(() =>
  resolveMaskedProjectName(props.entry.projectId, props.entry.maskedLabel)
)
const shortCode = computed(() => formatProjectShortCode(props.entry.projectId))
const aliasDisplay = computed(() => props.disambiguatedAlias ?? props.entry.alias)
const updatedAtLabel = computed(() => formatZhDateTime(props.entry.updatedAt) ?? '—')
</script>

<template>
  <tr :class="selected && 'bg-(--md-sys-color-secondary-container)/35'">
    <td>
      <div class="min-w-0">
        <p class="ds-title-s truncate text-foreground" :title="maskedName">
          {{ maskedName }}
        </p>
        <p v-if="entry.maskedLabel" class="ds-micro ds-num text-muted-foreground">
          短码 {{ shortCode }}
        </p>
      </div>
    </td>
    <td>
      <span
        v-if="aliasDisplay"
        class="block max-w-[320px] truncate text-sm text-foreground"
        :title="aliasDisplay"
      >
        {{ aliasDisplay }}
      </span>
      <span v-else class="text-sm text-muted-foreground">—</span>
    </td>
    <td class="ds-num whitespace-nowrap text-muted-foreground">
      {{ updatedAtLabel }}
    </td>
    <td class="whitespace-nowrap text-right">
      <div class="inline-flex items-center justify-end gap-1">
        <button
          type="button"
          class="ds-btn ds-btn--text ds-btn--sm"
          :aria-pressed="selected"
          @click="emit('filter', entry)"
        >
          {{ selected ? '已筛选' : '查看用量' }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--tonal ds-btn--sm"
          :aria-label="`编辑「${aliasDisplay || maskedName}」备注`"
          @click="emit('edit', entry)"
        >
          <GoogleIcon name="edit" :size="16" />
          编辑
        </button>
      </div>
    </td>
  </tr>
</template>
