import './realtime-loader.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { QueryClient } from '@tanstack/vue-query'

const {
  buildProjectFilterOptions,
  disambiguateProjectLabels,
  formatProjectDisplayName,
  normalizeProjectWireId,
  patchPersonalAnalyticsProjectName,
  patchProjectDirectoryEntry,
  patchRealtimeResponseProjectName,
  resolveMaskedProjectName,
  validateProjectAliasInput,
} = await import('../app/lib/personal-projects.ts')
const { clearAccountSessionCaches, clearPersonalProjectCaches } =
  await import('../app/lib/personal-project-isolation.ts')
const { createProjectAliasEditor } =
  await import('../app/composables/shared/useProjectAliasEditor.ts')
const { syncUpdatedPersonalProjectCaches } =
  await import('../app/composables/mutations/usePatchPersonalProjectMutation.ts')
const { queryKeys } = await import('../app/lib/query-keys.ts')

const ID_A = '3e134aa70a2f26692776b5c7fb29a622'
const ID_B = '9f8e7d6c5b4a3210fedcba9876543210'
const ID_COLLIDE_8 = '3e134aa7ffff26692776b5c7fb29a622'

function makeEntry(overrides = {}) {
  return {
    projectId: ID_A,
    maskedLabel: 'To****en',
    alias: null,
    displayName: 'To****en',
    aliasVersion: 0,
    updatedAt: '2026-12-30T08:00:00.000Z',
    ...overrides,
  }
}

test('display priority: alias -> maskedLabel -> short code -> unassigned, never leaks non-wireId', () => {
  // 1. Alias wins over maskedLabel and short code
  assert.equal(
    formatProjectDisplayName(ID_A, { alias: '工作项目 A', maskedLabel: 'To****en' }),
    '工作项目 A'
  )
  // 2. MaskedLabel wins over short code when alias is null/empty
  assert.equal(
    formatProjectDisplayName(ID_A, { alias: null, maskedLabel: 'To****en' }),
    'To****en'
  )
  // 3. Short code fallback when both alias and maskedLabel are missing/loading/failed
  assert.equal(formatProjectDisplayName(ID_A, { alias: null, maskedLabel: null }), '项目 3e134aa7')
  assert.equal(formatProjectDisplayName(ID_A, null), '项目 3e134aa7')
  assert.equal(formatProjectDisplayName(ID_A, undefined), '项目 3e134aa7')
  assert.equal(formatProjectDisplayName(ID_A, {}), '项目 3e134aa7')
  // 4. Lookup map source
  assert.equal(formatProjectDisplayName(ID_A, { [ID_A]: '映射名' }), '映射名')
  assert.equal(formatProjectDisplayName(ID_B, { [ID_A]: '映射名' }), '项目 9f8e7d6c')
  // 5. Unassigned & invalid IDs
  assert.equal(formatProjectDisplayName(null), '未归类项目')
  assert.equal(formatProjectDisplayName(undefined), '未归类项目')
  assert.equal(formatProjectDisplayName('unassigned'), '未归类项目')
  assert.equal(formatProjectDisplayName('/Users/secret/repo', { alias: 'ignored' }), '未归类项目')
  // 6. Masked display ignores alias
  assert.equal(resolveMaskedProjectName(ID_A, 'To****en'), 'To****en')
  assert.equal(resolveMaskedProjectName(ID_A, null), '项目 3e134aa7')
  assert.equal(resolveMaskedProjectName(null, 'To****en'), '未归类项目')
})

test('alias validation boundaries: Chinese, emoji, ZWJ, combining accents, 64 graphemes, 512 bytes, newlines, control chars, whitespace', () => {
  // Whitespace-only or empty clears alias (returns null)
  assert.deepEqual(validateProjectAliasInput(''), { ok: true, normalized: null })
  assert.deepEqual(validateProjectAliasInput('   \u3000  '), { ok: true, normalized: null })

  // Chinese & trimmed whitespace
  assert.deepEqual(validateProjectAliasInput('  核心工作台  '), {
    ok: true,
    normalized: '核心工作台',
  })

  // Simple emoji & ZWJ emoji sequence (each counts as 1 grapheme)
  const zwj = '👩🏽‍💻' // 1 extended grapheme, 15 UTF-8 bytes
  assert.deepEqual(validateProjectAliasInput(`${zwj}项目`), { ok: true, normalized: `${zwj}项目` })

  // Combining accent (e + U+0301 counts as 1 grapheme)
  const combining = 'Cafe\u0301'
  assert.deepEqual(validateProjectAliasInput(combining), { ok: true, normalized: combining })

  // Exactly 64 graphemes (combining accents) -> allowed
  const exact64 = 'e\u0301'.repeat(64)
  assert.equal(validateProjectAliasInput(exact64).ok, true)

  // 65 graphemes -> rejected
  const over64 = 'a'.repeat(65)
  const over64Res = validateProjectAliasInput(over64)
  assert.equal(over64Res.ok, false)

  // 512 bytes exact (<= 64 graphemes: 32 * 15 bytes = 480 bytes + 32 ASCII bytes = 512 bytes, 64 graphemes) -> allowed
  const exact512Bytes = zwj.repeat(32) + 'a'.repeat(32)
  assert.equal(Buffer.byteLength(exact512Bytes, 'utf8'), 512)
  assert.equal(validateProjectAliasInput(exact512Bytes).ok, true)

  // > 512 UTF-8 bytes even within <= 64 graphemes (35 * 15 = 525 bytes, 35 graphemes) -> rejected
  const over512Bytes = zwj.repeat(35)
  assert.equal(Buffer.byteLength(over512Bytes, 'utf8'), 525)
  const over512Res = validateProjectAliasInput(over512Bytes)
  assert.equal(over512Res.ok, false)

  // Newlines, line/paragraph separators, control characters -> rejected
  for (const invalid of ['a\nb', 'a\rb', 'a\tb', 'a\x00b', 'a\u2028b', 'a\u2029b']) {
    const res = validateProjectAliasInput(invalid)
    assert.equal(res.ok, false)
  }
})

test('alias editor flow: save, clear, 409 preserves input & refreshes version, 404 refreshes list, generic failure preserves input', async () => {
  const savedLog = []
  const missingLog = []
  let serverEntry = makeEntry({ alias: null, aliasVersion: 1 })
  let nextPatchBehavior = null

  const editor = createProjectAliasEditor({
    fetchById: async (id) => (serverEntry && serverEntry.projectId === id ? { ...serverEntry } : null),
    patch: async (id, payload) => {
      if (nextPatchBehavior) {
        const behavior = nextPatchBehavior
        nextPatchBehavior = null
        return behavior(id, payload)
      }
      serverEntry = {
        ...serverEntry,
        alias: payload.alias,
        aliasVersion: payload.aliasVersion + 1,
        displayName: payload.alias ?? serverEntry.maskedLabel ?? `项目 ${id.slice(0, 8)}`,
      }
      return { ...serverEntry }
    },
    onSaved: (entry) => savedLog.push(entry),
    onMissing: (id) => {
      missingLog.push(id)
    },
  })

  // Opening an unaliased project starts with empty input (never pre-fills masked or raw name)
  await editor.open(ID_A, serverEntry)
  assert.equal(editor.aliasInput.value, '')
  assert.equal(editor.maskedName.value, 'To****en')

  // 1. Save failure preserves user input & prompts retry
  editor.aliasInput.value = '我的备注'
  nextPatchBehavior = async () => {
    throw Object.assign(new Error('Network down'), { statusCode: 503 })
  }
  assert.equal(await editor.save(), false)
  assert.equal(editor.aliasInput.value, '我的备注')
  assert.match(editor.alertMessage.value ?? '', /重试/)

  // 2. 409 conflict preserves user input, refreshes latest server version, and next save succeeds
  serverEntry = { ...serverEntry, alias: '其他端备注', aliasVersion: 4, displayName: '其他端备注' }
  nextPatchBehavior = async () => {
    throw { statusCode: 409, data: { error: { code: 'E_PROJECT_ALIAS_CONFLICT' } } }
  }
  assert.equal(await editor.save(), false)
  assert.equal(editor.aliasInput.value, '我的备注')
  assert.equal(editor.entry.value?.aliasVersion, 4)
  assert.equal(editor.alertTone.value, 'warning')
  assert.match(editor.alertMessage.value ?? '', /刷新最新版本/)

  // Retrying save now uses refreshed aliasVersion 4
  assert.equal(await editor.save(), true)
  assert.equal(savedLog.at(-1).alias, '我的备注')
  assert.equal(savedLog.at(-1).aliasVersion, 5)
  assert.equal(savedLog.at(-1).displayName, '我的备注')

  // 3. Clear alias sends alias: null and immediately restores masked display
  assert.equal(await editor.clearAlias(), true)
  assert.equal(savedLog.at(-1).alias, null)
  assert.equal(savedLog.at(-1).displayName, 'To****en')
  assert.equal(editor.aliasInput.value, '')

  // 4. 404 shows missing message and triggers list refresh
  editor.aliasInput.value = '再次编辑'
  nextPatchBehavior = async () => {
    throw { statusCode: 404, data: { error: { code: 'E_PROJECT_NOT_FOUND' } } }
  }
  assert.equal(await editor.save(), false)
  assert.equal(editor.isMissing.value, true)
  assert.match(editor.alertMessage.value ?? '', /不存在/)
  assert.deepEqual(missingLog, [ID_A])
})

test('duplicate aliases append short codes and extend length when 8-char prefixes collide', () => {
  const map = disambiguateProjectLabels([
    { projectId: ID_A, label: '工作项目 A' },
    { projectId: ID_B, label: '工作项目 A' },
  ])
  assert.equal(map.get(ID_A), '工作项目 A (3e134aa7)')
  assert.equal(map.get(ID_B), '工作项目 A (9f8e7d6c)')

  // Colliding 8-char hex prefix extends to 12 chars
  const extended = disambiguateProjectLabels([
    { projectId: ID_A, label: '同名项目' },
    { projectId: ID_COLLIDE_8, label: '同名项目' },
  ])
  assert.equal(extended.get(ID_A), '同名项目 (3e134aa70a2f)')
  assert.equal(extended.get(ID_COLLIDE_8), '同名项目 (3e134aa7ffff)')

  // Unique label stays untouched
  const single = disambiguateProjectLabels([{ projectId: ID_A, label: '唯一备注' }])
  assert.equal(single.get(ID_A), '唯一备注')
})

test('project filter options merge directory and breakdowns by WireId, disambiguate duplicates, and reject non-wireId URL params', () => {
  assert.equal(normalizeProjectWireId(ID_A), ID_A)
  assert.equal(normalizeProjectWireId('not-a-wire-id'), null)
  assert.equal(normalizeProjectWireId('工作项目 A'), null)

  const options = buildProjectFilterOptions({
    directoryEntries: [
      makeEntry({ projectId: ID_A, alias: '重复名', displayName: '重复名' }),
      makeEntry({ projectId: ID_B, alias: '重复名', displayName: '重复名' }),
    ],
    breakdownItems: [
      { key: 'unassigned', label: '未归类项目' },
      { key: ID_COLLIDE_8, label: 'To****en' },
    ],
    selectedProjectId: '11223344556677889900aabbccddeeff',
  })

  assert.deepEqual(options, [
    { value: ID_A, label: '重复名 (3e134aa7)' },
    { value: ID_B, label: '重复名 (9f8e7d6c)' },
    { value: ID_COLLIDE_8, label: 'To****en' },
    { value: '11223344556677889900aabbccddeeff', label: '项目 11223344' },
  ])
})

test('local mutation cache sync updates directory, analytics, and realtime caches without wiping data', () => {
  const queryClient = new QueryClient()
  const userId = 42
  const updated = makeEntry({ alias: '新备注', displayName: '新备注', aliasVersion: 2 })
  const wsCalls = []

  queryClient.setQueryData(queryKeys.projects.directory(userId, { page: 1, pageSize: 25 }), {
    entries: [makeEntry()],
    page: 1,
    pageSize: 25,
    total: 1,
  })
  queryClient.setQueryData(queryKeys.analytics.personalRealtime(userId), {
    generatedAt: '2026-12-30T08:00:00.000Z',
    windowMinutes: 30,
    points: [],
    totals: { totalTokens: 10, estimatedCostUsd: 0.01, turnCount: 1, requestCount: 1 },
    projectNames: { [ID_A]: 'To****en' },
    rankings: {
      devices: [],
      projects: [{ key: ID_A, label: 'To****en', activeMinutes: 1, lastBucketStart: '2026-12-30T08:00:00.000Z', latestTokens: 10, medianTokens: 10, maxTokens: 10, latestCostUsd: 0.01, medianCostUsd: 0.01, maxCostUsd: 0.01 }],
    },
  })
  queryClient.setQueryData(queryKeys.analytics.personalDashboard(userId, { range: '7d', bucket: '6h' }), {
    breakdowns: { projects: [{ key: ID_A, label: 'To****en', totalTokens: 10 }] },
    recentTurns: [{ turnId: 't1', projectId: ID_A, projectDisplayName: 'To****en' }],
  })

  syncUpdatedPersonalProjectCaches(queryClient, userId, updated, {
    patchPersonalProjectName: (id, name) => wsCalls.push([id, name]),
  })

  assert.equal(
    queryClient.getQueryData(queryKeys.projects.directory(userId, { page: 1, pageSize: 25 })).entries[0].displayName,
    '新备注'
  )
  assert.equal(
    queryClient.getQueryData(queryKeys.analytics.personalRealtime(userId)).projectNames[ID_A],
    '新备注'
  )
  assert.equal(
    queryClient.getQueryData(queryKeys.analytics.personalRealtime(userId)).rankings.projects[0].label,
    '新备注'
  )
  assert.equal(
    queryClient.getQueryData(queryKeys.analytics.personalDashboard(userId, { range: '7d', bucket: '6h' })).breakdowns.projects[0].label,
    '新备注'
  )
  assert.equal(
    queryClient.getQueryData(queryKeys.analytics.personalDashboard(userId, { range: '7d', bucket: '6h' })).recentTurns[0].projectDisplayName,
    '新备注'
  )
  assert.deepEqual(wsCalls, [[ID_A, '新备注']])
  assert.equal(patchProjectDirectoryEntry(undefined, updated), undefined)
  assert.equal(patchRealtimeResponseProjectName(undefined, ID_A, 'x'), undefined)
  assert.equal(patchPersonalAnalyticsProjectName(undefined, ID_A, 'x'), undefined)
  queryClient.clear()
})

test('isolation: switching to organization clears personal project/realtime caches and unsubscribes; logout/account switch resets everything', () => {
  const queryClient = new QueryClient()
  const userA = 101
  const userB = 202
  const wsEvents = []
  const wsStub = {
    clearPersonalSubscription: () => wsEvents.push('clearPersonal'),
    resetSession: () => wsEvents.push('resetSession'),
  }

  // Account-scoped keys keep User A and User B completely separated
  assert.notDeepEqual(
    queryKeys.projects.directory(userA, { page: 1 }),
    queryKeys.projects.directory(userB, { page: 1 })
  )
  assert.notDeepEqual(
    queryKeys.analytics.personalRealtime(userA),
    queryKeys.analytics.personalRealtime(userB)
  )

  queryClient.setQueryData(queryKeys.projects.directory(userA, { page: 1 }), { entries: [makeEntry()], total: 1, page: 1, pageSize: 25 })
  queryClient.setQueryData(queryKeys.analytics.personalRealtime(userA), { projectNames: { [ID_A]: 'A 私有' } })
  queryClient.setQueryData(queryKeys.analytics.personalDashboard(userA, { range: '7d' }), { recentTurns: [] })
  queryClient.setQueryData(queryKeys.analytics.organizationRealtime(9), { rankings: { members: [] } })

  // 1. Switching to organization clears personal caches & personal WS subscription, keeps org cache intact
  clearPersonalProjectCaches(queryClient, wsStub)
  assert.equal(queryClient.getQueryData(queryKeys.projects.directory(userA, { page: 1 })), undefined)
  assert.equal(queryClient.getQueryData(queryKeys.analytics.personalRealtime(userA)), undefined)
  assert.equal(queryClient.getQueryData(queryKeys.analytics.personalDashboard(userA, { range: '7d' })), undefined)
  assert.ok(queryClient.getQueryData(queryKeys.analytics.organizationRealtime(9)))
  assert.deepEqual(wsEvents, ['clearPersonal'])

  // 2. Logout / account switch wipes all private caches (including org/devices) & resets WS session
  queryClient.setQueryData(queryKeys.projects.directory(userA, { page: 1 }), { entries: [makeEntry()], total: 1, page: 1, pageSize: 25 })
  queryClient.setQueryData(queryKeys.devices.list(), [{ id: 'dev-1' }])
  clearAccountSessionCaches(queryClient, wsStub)
  assert.equal(queryClient.getQueryData(queryKeys.projects.directory(userA, { page: 1 })), undefined)
  assert.equal(queryClient.getQueryData(queryKeys.analytics.organizationRealtime(9)), undefined)
  assert.equal(queryClient.getQueryData(queryKeys.devices.list()), undefined)
  assert.deepEqual(wsEvents, ['clearPersonal', 'resetSession'])

  queryClient.clear()
})
