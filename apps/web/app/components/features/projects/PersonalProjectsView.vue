<script setup lang="ts">
import type { PersonalProjectEntry, TelemetryRangePreset, WireId } from '@toktaken/shared'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { usePersonalProjectsQuery } from '~/composables/queries/usePersonalProjectsQuery'
import {
  normalizeProjectWireId,
  PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE,
} from '~/lib/personal-projects'

const VALID_RANGES = new Set<TelemetryRangePreset>(['24h', '7d', '30d'])

const route = useRoute()
const router = useRouter()

// 搜索词与分页仅保存在组件本地状态，绝不写入 URL 查询参数，防止备注关键词泄露至 URL 或埋点。
const searchInput = ref('')
const debouncedSearch = ref('')
const page = ref(1)

let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(searchInput, (next) => {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    debouncedSearch.value = next.trim()
    page.value = 1
  }, 200)
})
onScopeDispose(() => {
  if (searchTimer !== null) clearTimeout(searchTimer)
})

const selectedProjectId = computed<WireId | null>(() =>
  normalizeProjectWireId(Array.isArray(route.query.projectId) ? route.query.projectId[0] : route.query.projectId)
)

const analyticsRange = computed<TelemetryRangePreset>(() => {
  const raw = Array.isArray(route.query.range) ? route.query.range[0] : route.query.range
  return typeof raw === 'string' && VALID_RANGES.has(raw as TelemetryRangePreset)
    ? (raw as TelemetryRangePreset)
    : '7d'
})

function updateAnalyticsQuery(patch: {
  projectId?: WireId | null
  range?: TelemetryRangePreset
}) {
  const nextProjectId = patch.projectId !== undefined ? patch.projectId : selectedProjectId.value
  const nextRange = patch.range ?? analyticsRange.value
  const query: Record<string, string> = {}
  if (nextProjectId) query.projectId = nextProjectId
  if (nextRange !== '7d') query.range = nextRange
  void router.replace({ query })
}

const {
  entries,
  total,
  pageSize,
  isInitialLoading,
  isFetching,
  isLoadFailed,
  errorMessage,
  refetch,
} = usePersonalProjectsQuery({
  page,
  pageSize: PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE,
  search: debouncedSearch,
})

const editDialogOpen = ref(false)
const editingProjectId = ref<WireId | null>(null)
const editingEntry = ref<PersonalProjectEntry | null>(null)

function openEditEntry(entry: PersonalProjectEntry) {
  editingProjectId.value = entry.projectId
  editingEntry.value = entry
  editDialogOpen.value = true
}

function openEditById(projectId: WireId) {
  const found = entries.value.find((item) => item.projectId === projectId) ?? null
  editingProjectId.value = projectId
  editingEntry.value = found
  editDialogOpen.value = true
}

function handleFilterFromDirectory(entry: PersonalProjectEntry) {
  updateAnalyticsQuery({
    projectId: selectedProjectId.value === entry.projectId ? null : entry.projectId,
  })
}

function handleProjectMissing(missingId: WireId) {
  if (selectedProjectId.value === missingId) {
    updateAnalyticsQuery({ projectId: null })
  }
}
</script>

<template>
  <div class="space-y-8">
    <PageHeader
      title="项目备注"
      description="为已脱敏的项目添加仅自己可见的备注，清空后立即恢复脱敏显示"
    >
      <template #actions>
        <button
          type="button"
          class="ds-btn ds-btn--icon"
          aria-label="刷新项目列表"
          title="刷新"
          :disabled="isFetching"
          @click="refetch()"
        >
          <SpinnerIcon v-if="isFetching" :size="24" />
          <GoogleIcon v-else name="refresh" :size="24" />
        </button>
      </template>
    </PageHeader>

    <PersonalProjectDirectoryCard
      v-model:search="searchInput"
      v-model:page="page"
      :entries="entries"
      :total="total"
      :page-size="pageSize"
      :selected-project-id="selectedProjectId"
      :is-initial-loading="isInitialLoading"
      :is-fetching="isFetching"
      :is-error="isLoadFailed"
      :error-message="errorMessage"
      @edit="openEditEntry"
      @filter="handleFilterFromDirectory"
      @retry="refetch()"
    />

    <PersonalProjectAnalyticsSection
      :selected-project-id="selectedProjectId"
      :range="analyticsRange"
      :directory-entries="entries"
      @update:selected-project-id="updateAnalyticsQuery({ projectId: $event })"
      @update:range="updateAnalyticsQuery({ range: $event })"
      @edit-project="openEditById"
    />

    <ProjectAliasEditDialog
      v-model:open="editDialogOpen"
      :project-id="editingProjectId"
      :initial-entry="editingEntry"
      @missing="handleProjectMissing"
    />
  </div>
</template>
