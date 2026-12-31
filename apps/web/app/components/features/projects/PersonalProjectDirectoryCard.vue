<script setup lang="ts">
import type { PersonalProjectEntry, WireId } from '@toktaken/shared'
import { computed } from 'vue'
import { disambiguateProjectLabels } from '~/lib/personal-projects'

const props = withDefaults(
  defineProps<{
    entries: readonly PersonalProjectEntry[]
    total: number
    page: number
    pageSize: number
    search: string
    selectedProjectId?: WireId | null
    isInitialLoading: boolean
    isFetching: boolean
    isError: boolean
    errorMessage?: string
  }>(),
  {
    selectedProjectId: null,
    errorMessage: '',
  }
)

const emit = defineEmits<{
  'update:search': [value: string]
  'update:page': [page: number]
  edit: [entry: PersonalProjectEntry]
  filter: [entry: PersonalProjectEntry]
  retry: []
}>()

const hasSearch = computed(() => props.search.trim().length > 0)

/** 仅对当前页中重名的非空备注附短码区分，方便核对同名项目。 */
const disambiguatedAliases = computed(() =>
  disambiguateProjectLabels(
    props.entries
      .filter((entry): entry is PersonalProjectEntry & { alias: string } => Boolean(entry.alias))
      .map((entry) => ({ projectId: entry.projectId, label: entry.alias }))
  )
)
</script>

<template>
  <section class="ds-card flex flex-col overflow-hidden" aria-label="个人项目备注列表">
    <header class="flex flex-wrap items-center justify-between gap-3 px-6 pt-[18px] pb-3">
      <div class="ds-card__head min-w-0">
        <span class="ds-card__icon">
          <GoogleIcon name="folder_open" :size="20" />
        </span>
        <h2 class="ds-card__title truncate">已记录项目</h2>
        <span
          class="ds-num inline-flex h-6 shrink-0 items-center rounded-full bg-(--md-sys-color-surface-container-high) px-2.5 text-[12px] font-medium text-muted-foreground"
        >
          {{ total }} 个
        </span>
      </div>

      <div class="relative w-full max-w-[300px]">
        <GoogleIcon
          name="search"
          :size="18"
          class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
        />
        <input
          :value="search"
          type="search"
          autocomplete="off"
          placeholder="搜索脱敏名、备注或前 8 位短码…"
          aria-label="搜索项目脱敏名、备注或前 8 位短码"
          class="h-9 w-full rounded-full bg-(--md-sys-color-surface-container-low) pr-8 pl-9 text-sm text-foreground placeholder:text-muted-foreground focus:bg-(--md-sys-color-surface-container-high) focus:outline-none"
          @input="emit('update:search', ($event.target as HTMLInputElement).value)"
        >
        <button
          v-if="search"
          type="button"
          class="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
          aria-label="清空搜索"
          title="清空搜索"
          @click="emit('update:search', '')"
        >
          <GoogleIcon name="close" :size="16" />
        </button>
      </div>
    </header>

    <div v-if="isError" class="px-6 pb-5">
      <InlineAlert>
        {{ errorMessage || '无法加载项目目录，请稍后重试' }}
        <template #action>
          <button type="button" class="ds-btn ds-btn--text ds-btn--sm" @click="emit('retry')">
            重试
          </button>
        </template>
      </InlineAlert>
    </div>

    <div v-else-if="isInitialLoading" class="space-y-3 px-6 py-5" aria-busy="true">
      <div v-for="row in 5" :key="row" class="ds-skeleton h-10 w-full" />
    </div>

    <div v-else-if="entries.length === 0" class="px-6 py-8">
      <EmptyState
        :icon="hasSearch ? 'search' : 'folder_open'"
        :title="hasSearch ? '没有找到匹配的项目' : '还没有已上报的项目'"
        :description="
          hasSearch
            ? '试试搜索其他脱敏片段、备注或项目 ID 前 8 位。'
            : '接入设备并产生上报后，项目会自动出现在这里，你可以为它们添加仅自己可见的备注。'
        "
      >
        <button
          v-if="hasSearch"
          type="button"
          class="ds-btn ds-btn--tonal"
          @click="emit('update:search', '')"
        >
          清空搜索
        </button>
        <NuxtLink v-else to="/devices" class="ds-btn ds-btn--filled">接入设备</NuxtLink>
      </EmptyState>
    </div>

    <div v-else :class="['min-w-0 flex-1 overflow-x-auto transition-opacity', isFetching && 'opacity-70']">
      <table class="ds-table w-full [&_td]:px-6 [&_th]:px-6">
        <thead>
          <tr>
            <th>脱敏名</th>
            <th>备注</th>
            <th>更新时间</th>
            <th class="w-44 text-right"><span class="sr-only">操作</span></th>
          </tr>
        </thead>
        <tbody>
          <PersonalProjectDirectoryRow
            v-for="entry in entries"
            :key="entry.projectId"
            :entry="entry"
            :disambiguated-alias="disambiguatedAliases.get(entry.projectId) ?? entry.alias"
            :selected="selectedProjectId === entry.projectId"
            @edit="emit('edit', $event)"
            @filter="emit('filter', $event)"
          />
        </tbody>
      </table>
    </div>

    <PersonalProjectDirectoryPagination
      v-if="total > 0 && !isError && !isInitialLoading"
      :total="total"
      :page="page"
      :page-size="pageSize"
      :disabled="isFetching"
      @update:page="emit('update:page', $event)"
    />
  </section>
</template>
