<script setup lang="ts">
import type { PersonalProjectEntry, WireId } from '@toktaken/shared'
import { computed, nextTick, useTemplateRef, watch } from 'vue'
import { usePatchPersonalProjectMutation } from '~/composables/mutations/usePatchPersonalProjectMutation'
import { usePersonalProjectLookup } from '~/composables/queries/usePersonalProjectLookup'
import { createProjectAliasEditor } from '~/composables/shared/useProjectAliasEditor'
import { formatProjectShortCode, PROJECT_ALIAS_PRIVACY_HINT } from '~/lib/personal-projects'

const open = defineModel<boolean>('open', { required: true })

const props = withDefaults(
  defineProps<{
    projectId: WireId | null
    initialEntry?: PersonalProjectEntry | null
  }>(),
  {
    initialEntry: null,
  }
)

const emit = defineEmits<{
  saved: [entry: PersonalProjectEntry]
  missing: [projectId: WireId]
}>()

const inputRef = useTemplateRef<HTMLInputElement>('aliasInput')
const { mutateAsync: patchProject } = usePatchPersonalProjectMutation()
const { fetchById, invalidateDirectory } = usePersonalProjectLookup()

const editor = createProjectAliasEditor({
  fetchById,
  patch: (projectId, payload) => patchProject({ projectId, payload }),
  onSaved: (entry) => {
    open.value = false
    emit('saved', entry)
  },
  onMissing: async (projectId) => {
    await invalidateDirectory()
    emit('missing', projectId)
  },
})

const shortCode = computed(() =>
  props.projectId ? formatProjectShortCode(props.projectId) : ''
)

const hasMaskedFragment = computed(() => Boolean(editor.entry.value?.maskedLabel))

watch(
  [open, () => props.projectId],
  async ([isOpen, nextId]) => {
    if (!isOpen || !nextId) return
    await editor.open(nextId, props.initialEntry)
    await nextTick()
    if (!editor.isMissing.value) {
      inputRef.value?.focus()
    }
  },
  { immediate: true }
)

async function handleSubmit() {
  const ok = await editor.save()
  if (!ok && editor.fieldError.value) {
    await nextTick()
    inputRef.value?.focus()
  }
}

async function handleClear() {
  await editor.clearAlias()
}
</script>

<template>
  <AppDialog v-model:open="open" title="编辑项目备注">
    <template #description>
      备注仅自己可见；清空后将立即恢复脱敏显示，不会修改任何统计数值。
    </template>

    <form class="mt-5 space-y-4" novalidate @submit.prevent="handleSubmit">
      <div class="rounded-xl bg-(--md-sys-color-surface-container-low) px-4 py-3">
        <p class="ds-micro text-muted-foreground">脱敏名</p>
        <p class="ds-title-s mt-1 break-all text-foreground">{{ editor.maskedName.value }}</p>
        <p v-if="hasMaskedFragment && shortCode" class="ds-micro ds-num mt-0.5 text-muted-foreground">
          短码 {{ shortCode }}
        </p>
      </div>

      <InlineAlert v-if="editor.alertMessage.value" :tone="editor.alertTone.value">
        {{ editor.alertMessage.value }}
      </InlineAlert>

      <div v-if="editor.isLoadingEntry.value" class="space-y-2 py-2" aria-busy="true">
        <div class="ds-skeleton h-4 w-24" />
        <div class="ds-skeleton h-10 w-full" />
      </div>

      <div v-else class="ds-field">
        <label for="project-alias-input" class="ds-field__label">备注</label>
        <input
          id="project-alias-input"
          ref="aliasInput"
          v-model="editor.aliasInput.value"
          type="text"
          autocomplete="off"
          placeholder="输入仅自己可见的备注，留空表示恢复脱敏显示"
          class="ds-input"
          :disabled="editor.isSubmitting.value || editor.isMissing.value"
          :aria-invalid="editor.fieldError.value ? 'true' : undefined"
          aria-describedby="project-alias-privacy-hint"
        >
        <p v-if="editor.fieldError.value" class="ds-field__error" role="alert">
          {{ editor.fieldError.value }}
        </p>
        <p id="project-alias-privacy-hint" class="ds-field__hint">
          {{ PROJECT_ALIAS_PRIVACY_HINT }}
        </p>
      </div>

      <div class="ds-modal__foot flex items-center justify-between gap-2">
        <button
          type="button"
          class="ds-btn ds-btn--text ds-btn--error mr-auto"
          :disabled="!editor.canClear.value"
          @click="handleClear"
        >
          清空
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--text"
          :disabled="editor.isSubmitting.value"
          @click="open = false"
        >
          取消
        </button>
        <button
          type="submit"
          class="ds-btn ds-btn--filled"
          :disabled="editor.isLoadingEntry.value || editor.isSubmitting.value || editor.isMissing.value || !editor.entry.value"
        >
          <SpinnerIcon v-if="editor.isSubmitting.value" />
          {{ editor.isSubmitting.value ? '保存中…' : '保存' }}
        </button>
      </div>
    </form>
  </AppDialog>
</template>
