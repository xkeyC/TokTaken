import type {
  PatchPersonalProjectRequest,
  PersonalProjectEntry,
  WireId,
} from '@toktaken/shared'
import { computed, ref } from 'vue'
import {
  formatPersonalProjectError,
  isProjectAliasConflictError,
  isProjectNotFoundError,
  resolveMaskedProjectName,
  validateProjectAliasInput,
} from '~/lib/personal-projects'

export interface ProjectAliasEditorDeps {
  fetchById: (projectId: WireId) => Promise<PersonalProjectEntry | null>
  patch: (projectId: WireId, payload: PatchPersonalProjectRequest) => Promise<PersonalProjectEntry>
  onSaved?: (entry: PersonalProjectEntry) => void
  onMissing?: (projectId: WireId) => void | Promise<void>
}

export function createProjectAliasEditor(deps: ProjectAliasEditorDeps) {
  const projectId = ref<WireId | null>(null)
  const entry = ref<PersonalProjectEntry | null>(null)
  const aliasInput = ref('')
  const fieldError = ref<string | null>(null)
  const alertMessage = ref<string | null>(null)
  const alertTone = ref<'danger' | 'warning'>('danger')
  const isLoadingEntry = ref(false)
  const isSubmitting = ref(false)
  const isMissing = ref(false)

  let loadToken = 0

  const maskedName = computed(() =>
    projectId.value ? resolveMaskedProjectName(projectId.value, entry.value?.maskedLabel) : ''
  )

  const canClear = computed(
    () =>
      !isLoadingEntry.value &&
      !isSubmitting.value &&
      !isMissing.value &&
      Boolean(entry.value) &&
      (entry.value?.alias !== null || aliasInput.value.length > 0)
  )

  function resetMessages() {
    fieldError.value = null
    alertMessage.value = null
    alertTone.value = 'danger'
  }

  async function open(targetProjectId: WireId, initialEntry?: PersonalProjectEntry | null) {
    const token = ++loadToken
    projectId.value = targetProjectId
    resetMessages()
    isMissing.value = false
    isSubmitting.value = false

    if (initialEntry && initialEntry.projectId === targetProjectId) {
      entry.value = initialEntry
      aliasInput.value = initialEntry.alias ?? ''
      isLoadingEntry.value = false
      return
    }

    entry.value = null
    aliasInput.value = ''
    isLoadingEntry.value = true

    try {
      const loaded = await deps.fetchById(targetProjectId)
      if (token !== loadToken) return
      if (!loaded) {
        isMissing.value = true
        alertTone.value = 'danger'
        alertMessage.value = '该项目已不存在，列表已刷新'
        await deps.onMissing?.(targetProjectId)
        return
      }
      entry.value = loaded
      aliasInput.value = loaded.alias ?? ''
    } catch (err) {
      if (token !== loadToken) return
      alertTone.value = 'danger'
      alertMessage.value = formatPersonalProjectError(err, '无法加载项目信息，请重试')
    } finally {
      if (token === loadToken) {
        isLoadingEntry.value = false
      }
    }
  }

  async function submitValue(nextAlias: string | null): Promise<boolean> {
    if (!projectId.value || !entry.value || isSubmitting.value || isMissing.value) {
      return false
    }

    const currentProjectId = projectId.value
    const currentVersion = entry.value.aliasVersion
    resetMessages()
    isSubmitting.value = true

    try {
      const updated = await deps.patch(currentProjectId, {
        alias: nextAlias,
        aliasVersion: currentVersion,
      })
      entry.value = updated
      aliasInput.value = updated.alias ?? ''
      deps.onSaved?.(updated)
      return true
    } catch (err) {
      if (isProjectAliasConflictError(err)) {
        // 409：保留用户当前输入，刷新最新版本号并提示重试
        alertTone.value = 'warning'
        try {
          const latest = await deps.fetchById(currentProjectId)
          if (!latest) {
            isMissing.value = true
            alertTone.value = 'danger'
            alertMessage.value = '该项目已不存在，列表已刷新'
            await deps.onMissing?.(currentProjectId)
            return false
          }
          entry.value = latest
          alertMessage.value = formatPersonalProjectError(err)
        } catch {
          alertMessage.value = '该项目的备注已在其他位置更新，刷新最新版本失败，请关闭后重试'
        }
        return false
      }

      if (isProjectNotFoundError(err)) {
        isMissing.value = true
        alertTone.value = 'danger'
        alertMessage.value = formatPersonalProjectError(err)
        await deps.onMissing?.(currentProjectId)
        return false
      }

      alertTone.value = 'danger'
      alertMessage.value = formatPersonalProjectError(err, '保存备注失败，请重试')
      return false
    } finally {
      isSubmitting.value = false
    }
  }

  async function save(): Promise<boolean> {
    fieldError.value = null
    const validation = validateProjectAliasInput(aliasInput.value)
    if (!validation.ok) {
      fieldError.value = validation.error
      return false
    }
    return submitValue(validation.normalized)
  }

  async function clearAlias(): Promise<boolean> {
    fieldError.value = null
    if (!entry.value) return false
    if (entry.value.alias === null) {
      aliasInput.value = ''
      resetMessages()
      return false
    }
    return submitValue(null)
  }

  return {
    projectId,
    entry,
    aliasInput,
    fieldError,
    alertMessage,
    alertTone,
    isLoadingEntry,
    isSubmitting,
    isMissing,
    maskedName,
    canClear,
    open,
    save,
    clearAlias,
    resetMessages,
  }
}
