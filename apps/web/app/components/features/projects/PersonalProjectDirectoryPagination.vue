<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  total: number
  page: number
  pageSize: number
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:page': [page: number]
}>()

const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))))

function goToPage(nextPage: number) {
  const clamped = Math.max(1, Math.min(totalPages.value, nextPage))
  if (clamped !== props.page) {
    emit('update:page', clamped)
  }
}
</script>

<template>
  <footer
    class="flex flex-wrap items-center justify-between gap-3 border-t border-(--md-sys-color-outline-variant)/45 px-6 py-3"
  >
    <span class="ds-micro ds-num text-muted-foreground">
      共 {{ total }} 个项目 · 第 {{ page }} / {{ totalPages }} 页
    </span>
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="ds-btn ds-btn--text ds-btn--sm"
        :disabled="page <= 1 || disabled"
        aria-label="上一页"
        @click="goToPage(page - 1)"
      >
        <GoogleIcon name="chevron_left" :size="18" />
        上一页
      </button>
      <button
        type="button"
        class="ds-btn ds-btn--text ds-btn--sm"
        :disabled="page >= totalPages || disabled"
        aria-label="下一页"
        @click="goToPage(page + 1)"
      >
        下一页
        <GoogleIcon name="chevron_right" :size="18" />
      </button>
    </div>
  </footer>
</template>
