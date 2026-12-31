import type {
  OverviewRealtimeResponse,
  PersonalAnalyticsDashboardResponse,
  PersonalProjectDirectoryResponse,
  PersonalProjectEntry,
  TelemetryBreakdownItem,
  WireId,
} from '@toktaken/shared'
import {
  isWireId,
  normalizeProjectAlias,
  PROJECT_ALIAS_MAX_BYTES,
  PROJECT_ALIAS_MAX_GRAPHEMES,
  PROJECT_TEXT_FORBIDDEN,
  resolveProjectDisplayName,
} from '@toktaken/shared'
import { extractApiErrorCode } from '~/lib/organization-utils'

export const UNASSIGNED_PROJECT_KEY = 'unassigned'
export const PROJECT_ALIAS_PRIVACY_HINT = '请使用不含客户名、仓库名等敏感信息的备注'
export const PROJECT_DIRECTORY_DEFAULT_PAGE_SIZE = 25

export type ProjectDisplaySource =
  | {
      alias?: string | null
      maskedLabel?: string | null
      displayName?: string | null
    }
  | Record<string, string>
  | null
  | undefined

export type ProjectAliasValidationResult =
  | { ok: true; normalized: string | null }
  | { ok: false; error: string }

function countUtf8Bytes(value: string): number {
  let bytes = 0
  for (const char of value) {
    const point = char.codePointAt(0)!
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
  }
  return bytes
}

function countGraphemes(value: string): number {
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)
  let count = 0
  for (const _ of segments) {
    count += 1
  }
  return count
}

function isProjectEntrySource(
  source: ProjectDisplaySource
): source is { alias?: string | null; maskedLabel?: string | null; displayName?: string | null } {
  if (!source || typeof source !== 'object') return false
  return 'alias' in source || 'maskedLabel' in source || 'displayName' in source
}

export function normalizeProjectWireId(value: unknown): WireId | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return isWireId(trimmed) ? trimmed : null
}

/** 仅按 32 位小写十六进制 WireId 生成展示短码，默认 8 位。 */
export function formatProjectShortCode(projectId: WireId, length = 8): string {
  const safeLength = Math.max(8, Math.min(projectId.length, length))
  return projectId.slice(0, safeLength)
}

/** 始终展示脱敏名（部分脱敏片段或完全脱敏短码），不读取备注。 */
export function resolveMaskedProjectName(
  projectId: string | null | undefined,
  maskedLabel?: string | null,
  shortCodeLength = 8
): string {
  if (!projectId || projectId === UNASSIGNED_PROJECT_KEY || !isWireId(projectId)) {
    return resolveProjectDisplayName(null)
  }
  const trimmedMask = maskedLabel?.trim() || null
  if (trimmedMask) {
    return resolveProjectDisplayName(projectId, { maskedLabel: trimmedMask })
  }
  if (shortCodeLength > 8) {
    return `项目 ${formatProjectShortCode(projectId, shortCodeLength)}`
  }
  return resolveProjectDisplayName(projectId)
}

/**
 * 全站唯一项目显示函数（基于 shared 的 `resolveProjectDisplayName`）：
 * 本人备注 → 脱敏片段 → 「项目 <ID 前 8 位>」；无项目或非法标识显示「未归类项目」。
 * 字段缺失、加载中或请求失败时自动回退为短码，绝不暴露原始项目名称或仓库路径。
 */
export function formatProjectDisplayName(
  projectId: string | null | undefined,
  source?: ProjectDisplaySource
): string {
  if (!projectId || projectId === UNASSIGNED_PROJECT_KEY || !isWireId(projectId)) {
    return resolveProjectDisplayName(null)
  }

  if (!source) {
    return resolveProjectDisplayName(projectId)
  }

  if (isProjectEntrySource(source)) {
    const alias = source.alias?.trim() || null
    const maskedLabel = source.maskedLabel?.trim() || null
    if (alias || maskedLabel) {
      return resolveProjectDisplayName(projectId, { alias, maskedLabel })
    }
    const displayName = source.displayName?.trim() || null
    if (displayName) {
      return displayName
    }
    return resolveProjectDisplayName(projectId)
  }

  const mapped = source[projectId]?.trim()
  if (mapped) {
    return mapped
  }
  return resolveProjectDisplayName(projectId)
}

const SHORT_CODE_STEPS = [8, 12, 16, 20, 24, 32] as const

/** 为一组项目 ID 计算最短无碰撞短码（默认 8 位，碰撞时自动延长至 12/16/... 位）。 */
export function computeUniqueShortCodes(projectIds: readonly string[]): Map<string, string> {
  const uniqueIds = [...new Set(projectIds.filter(isWireId))]
  const result = new Map<string, string>()

  for (const id of uniqueIds) {
    let chosen = id.slice(0, 8)
    for (const len of SHORT_CODE_STEPS) {
      const candidate = id.slice(0, len)
      const collides = uniqueIds.some((other) => other !== id && other.slice(0, len) === candidate)
      chosen = candidate
      if (!collides) break
    }
    result.set(id, chosen)
  }

  return result
}

/**
 * 对当前列表中的重名项目名称（含重名备注）附加短码区分；
 * 不重名的项保持原样，不合并不同项目。
 */
export function disambiguateProjectLabels<
  T extends { projectId: string | null | undefined; label: string },
>(items: readonly T[]): Map<string, string> {
  const groups = new Map<string, Set<WireId>>()
  for (const item of items) {
    if (!item.projectId || !isWireId(item.projectId)) continue
    const label = item.label.trim()
    if (!label) continue
    let set = groups.get(label)
    if (!set) {
      set = new Set<WireId>()
      groups.set(label, set)
    }
    set.add(item.projectId)
  }

  const result = new Map<string, string>()
  for (const [label, idSet] of groups.entries()) {
    if (idSet.size <= 1) {
      const [onlyId] = idSet
      if (onlyId) result.set(onlyId, label)
      continue
    }
    const ids = [...idSet]
    const shortCodes = computeUniqueShortCodes(ids)
    for (const id of ids) {
      const shortCode = shortCodes.get(id) ?? formatProjectShortCode(id)
      const defaultShortLabel = resolveProjectDisplayName(id)
      result.set(id, label === defaultShortLabel ? `项目 ${shortCode}` : `${label} (${shortCode})`)
    }
  }

  return result
}

/** 使用 `@toktaken/shared` 的 `normalizeProjectAlias` 校验备注输入。 */
export function validateProjectAliasInput(raw: string): ProjectAliasValidationResult {
  const normalized = normalizeProjectAlias(raw)
  if (normalized !== undefined) {
    return { ok: true, normalized }
  }

  if (PROJECT_TEXT_FORBIDDEN.test(raw)) {
    return { ok: false, error: '备注不能包含换行符或控制字符' }
  }

  const trimmed = raw.trim()
  if (countUtf8Bytes(trimmed) > PROJECT_ALIAS_MAX_BYTES) {
    return { ok: false, error: `备注长度不能超过 ${PROJECT_ALIAS_MAX_BYTES} 字节` }
  }
  if (countGraphemes(trimmed) > PROJECT_ALIAS_MAX_GRAPHEMES) {
    return { ok: false, error: `备注不能超过 ${PROJECT_ALIAS_MAX_GRAPHEMES} 个字素` }
  }
  return { ok: false, error: '备注格式无效，请检查后重试' }
}

export function extractApiHttpStatus(err: unknown): number | null {
  const candidate = err as { statusCode?: unknown; status?: unknown; response?: { status?: unknown } } | null
  const status = candidate?.statusCode ?? candidate?.status ?? candidate?.response?.status
  return typeof status === 'number' && Number.isInteger(status) ? status : null
}

export function isProjectAliasConflictError(err: unknown): boolean {
  return (
    extractApiErrorCode(err) === 'E_PROJECT_ALIAS_CONFLICT' || extractApiHttpStatus(err) === 409
  )
}

export function isProjectNotFoundError(err: unknown): boolean {
  return extractApiErrorCode(err) === 'E_PROJECT_NOT_FOUND' || extractApiHttpStatus(err) === 404
}

const PROJECT_ERROR_MESSAGES: Record<string, string> = {
  E_PROJECT_ALIAS_CONFLICT: '该项目的备注已在其他位置更新，已为你刷新最新版本，请再次保存',
  E_PROJECT_NOT_FOUND: '该项目已不存在，列表已刷新',
  E_VALIDATION_ERROR: '备注格式不符合要求，请检查后重试',
  E_INVALID_TELEMETRY_PAYLOAD: '备注格式不符合要求，请检查后重试',
}

/** 格式化项目接口错误，绝不回显用户输入的备注原文。 */
export function formatPersonalProjectError(
  err: unknown,
  fallback = '保存备注失败，请重试'
): string {
  const code = extractApiErrorCode(err)
  if (code && PROJECT_ERROR_MESSAGES[code]) {
    return PROJECT_ERROR_MESSAGES[code]
  }
  if (isProjectAliasConflictError(err)) {
    return PROJECT_ERROR_MESSAGES.E_PROJECT_ALIAS_CONFLICT!
  }
  if (isProjectNotFoundError(err)) {
    return PROJECT_ERROR_MESSAGES.E_PROJECT_NOT_FOUND!
  }
  return fallback
}

export interface ProjectFilterOption {
  value: string
  label: string
}

/**
 * 合并目录条目与个人分析分组中的项目选项，值固定为 32 位 WireId（不含未归类），
 * 显示名走统一规则并对重名项附短码区分；加载中或缺失时回退为短码。
 */
export function buildProjectFilterOptions(options: {
  directoryEntries?: readonly PersonalProjectEntry[]
  breakdownItems?: readonly TelemetryBreakdownItem[]
  selectedProjectId?: string | null
}): ProjectFilterOption[] {
  const map = new Map<WireId, string>()

  for (const entry of options.directoryEntries ?? []) {
    if (!isWireId(entry.projectId)) continue
    map.set(entry.projectId, formatProjectDisplayName(entry.projectId, entry))
  }

  for (const item of options.breakdownItems ?? []) {
    if (!isWireId(item.key)) continue
    if (!map.has(item.key)) {
      map.set(item.key, formatProjectDisplayName(item.key, { displayName: item.label }))
    }
  }

  const selected = normalizeProjectWireId(options.selectedProjectId)
  if (selected && !map.has(selected)) {
    map.set(selected, formatProjectDisplayName(selected))
  }

  const rawItems = [...map.entries()].map(([projectId, label]) => ({ projectId, label }))
  const disambiguated = disambiguateProjectLabels(rawItems)

  return rawItems.map(({ projectId, label }) => ({
    value: projectId,
    label: disambiguated.get(projectId) ?? label,
  }))
}

/** 本地更新实时看板响应中的项目显示名，不改动分钟桶、汇总或版本号。 */
export function patchRealtimeResponseProjectName(
  data: OverviewRealtimeResponse | undefined,
  projectId: WireId,
  displayName: string
): OverviewRealtimeResponse | undefined {
  if (!data || !data.rankings.projects) return data

  const nextDisplay = formatProjectDisplayName(projectId, { displayName })
  let changed = false

  const nextProjectNames = data.projectNames ? { ...data.projectNames } : undefined
  if (
    nextProjectNames &&
    (Object.hasOwn(nextProjectNames, projectId) ||
      data.rankings.projects.some((row) => row.key === projectId))
  ) {
    if (nextProjectNames[projectId] !== nextDisplay) {
      nextProjectNames[projectId] = nextDisplay
      changed = true
    }
  }

  const nextProjects = data.rankings.projects.map((row) => {
    if (row.key !== projectId) return row
    if (row.label === nextDisplay) return row
    changed = true
    return { ...row, label: nextDisplay }
  })

  if (!changed) return data

  return {
    ...data,
    ...(nextProjectNames
      ? { projectNames: nextProjectNames }
      : { projectNames: { [projectId]: nextDisplay } }),
    rankings: {
      devices: data.rankings.devices,
      projects: nextProjects,
    },
  }
}

/** 本地同步更新个人分析缓存中的项目分组与最近轮次显示名，避免整卡闪烁重刷。 */
export function patchPersonalAnalyticsProjectName(
  data: PersonalAnalyticsDashboardResponse | undefined,
  projectId: WireId,
  displayName: string
): PersonalAnalyticsDashboardResponse | undefined {
  if (!data) return data
  const nextDisplay = formatProjectDisplayName(projectId, { displayName })
  let changed = false

  const nextProjects = data.breakdowns.projects.map((item) => {
    if (item.key !== projectId || item.label === nextDisplay) return item
    changed = true
    return { ...item, label: nextDisplay }
  })

  const nextRecentTurns = data.recentTurns.map((turn) => {
    if (turn.projectId !== projectId || turn.projectDisplayName === nextDisplay) return turn
    changed = true
    return { ...turn, projectDisplayName: nextDisplay }
  })

  if (!changed) return data

  return {
    ...data,
    breakdowns: {
      ...data.breakdowns,
      projects: nextProjects,
    },
    recentTurns: nextRecentTurns,
  }
}

/** 本地同步更新已缓存的项目目录分页条目。 */
export function patchProjectDirectoryEntry(
  data: PersonalProjectDirectoryResponse | undefined,
  entry: PersonalProjectEntry
): PersonalProjectDirectoryResponse | undefined {
  if (!data) return data
  const index = data.entries.findIndex((item) => item.projectId === entry.projectId)
  if (index === -1) return data

  const nextEntries = [...data.entries]
  nextEntries[index] = entry
  return {
    ...data,
    entries: nextEntries,
  }
}
