import './realtime-loader.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRenderer, h, nextTick, reactive } from 'vue'
const { default: Card } = await import('../app/components/features/console/OverviewRealtimeCard.vue')
const { default: Table } = await import('../app/components/features/console/OverviewRealtimeRankingTable.vue')
const { default: MetricTabsCard } = await import('../app/components/common/MetricTabsCard.vue')
const { organizationRealtimeView } = await import('../app/lib/realtime-ws.ts')

const PROJECT_A = '3e134aa70a2f26692776b5c7fb29a622'
const PROJECT_B = '9f8e7d6c5b4a3210fedcba9876543210'

const element = (tag, text = '') => ({ tag, text, children: [], props: {} })
const renderer = createRenderer({
  createElement: (tag) => element(tag),
  createText: (text) => element('#text', text),
  createComment: () => element('#comment'),
  setElementText: (node, text) => {
    node.text = text
  },
  setText: (node, text) => {
    node.text = text
  },
  patchProp: (node, name, _, value) => {
    node.props[name] = value
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent.children[node.parent.children.indexOf(node) + 1],
  insert(node, parent, anchor) {
    node.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
  },
  remove(node) {
    node.parent.children.splice(node.parent.children.indexOf(node), 1)
  },
})
const flatten = (node) => [node, ...node.children.flatMap(flatten)]
const row = (key, label = key, tokens = 12) => ({
  key,
  label,
  activeMinutes: 3,
  lastBucketStart: '2026-12-30T08:00:00.000Z',
  latestTokens: tokens,
  medianTokens: 34,
  maxTokens: 56,
  latestCostUsd: 1,
  medianCostUsd: 2,
  maxCostUsd: 3,
})

test('switching a mounted personal project table to organization locks it to members and strips project info', async () => {
  const root = element('root')
  const edited = []
  const state = reactive({
    scope: 'personal',
    isLoading: false,
    isError: false,
    realtime: {
      points: [],
      totals: { totalTokens: 12, estimatedCostUsd: 1 },
      projectNames: { [PROJECT_A]: 'To****en' },
      rankings: {
        devices: [row('dev-1', 'Mac')],
        projects: [
          row(PROJECT_A, '', 30),
          row(PROJECT_B, '', 20),
          row('unassigned', '', 10),
        ],
        members: [row('u-1', 'Alice')],
      },
    },
  })
  const app = renderer.createApp(() =>
    h(Card, { ...state, onEditProject: (id) => edited.push(id) })
  )
  const sanitizedOrg = organizationRealtimeView(state.realtime)
  assert.deepEqual(Object.keys(sanitizedOrg.rankings), ['members'])
  assert.equal('projectNames' in sanitizedOrg, false)

  app.component('MetricTabsCard', MetricTabsCard)
  app.component('OverviewRealtimeRankingTable', Table)
  app.component('OverviewRealtimeBarPlot', () => null)
  app.component('MenuSelect', (props) => h('select', props))
  app.component('GoogleIcon', () => null)
  app.component('TabIndicator', () => null)
  app.mount(root)

  const nodes = (tag) => flatten(root).filter((node) => node.tag === tag)
  const text = () => flatten(root).map((node) => node.text).join(' ')
  const left = nodes('select')[0].props
  assert.deepEqual(
    left.options.map((o) => o.label),
    ['按设备', '按项目']
  )
  left['onUpdate:modelValue']('project')
  await nextTick()

  // Mapped project shows maskedLabel; unmapped falls back to short code; unassigned shows 未归类项目
  assert.match(text(), /To\*\*\*\*en/)
  assert.match(text(), /项目 9f8e7d6c/)
  assert.match(text(), /未归类项目/)

  // Only valid WireId project rows have edit buttons (not unassigned)
  const editButtons = nodes('button').filter((node) => node.props.title === '编辑备注')
  assert.equal(editButtons.length, 2)
  editButtons[0].props.onClick()
  assert.deepEqual(edited, [PROJECT_A])

  // Switching to organization locks table to members and removes project rows & edit buttons
  state.scope = 'organization'
  await nextTick()
  assert.doesNotMatch(text(), /To\*\*\*\*en|9f8e7d6c|未归类项目|Mac/)
  assert.match(text(), /按成员.*Alice.*12/)
  assert.equal(nodes('button').filter((node) => node.props.title === '编辑备注').length, 0)
  assert.equal(nodes('select').length, 1)

  const sort = nodes('select')[0].props
  assert.deepEqual(
    sort.options.map((o) => o.label),
    ['最新值', '中位数', '最大值']
  )
  left['onUpdate:modelValue']('project')
  sort['onUpdate:modelValue']('median')
  await nextTick()
  assert.match(text(), /Alice.*34/)
  sort['onUpdate:modelValue']('max')
  await nextTick()
  assert.match(text(), /Alice.*56/)
  nodes('button')
    .filter((node) => node.props.role === 'tab')[1]
    .props.onClick()
  await nextTick()
  assert.match(text(), /Alice.*3\.00/)

  state.scope = 'personal'
  await nextTick()
  assert.match(text(), /Mac/)
  assert.doesNotMatch(text(), /To\*\*\*\*en|Alice/)
  app.unmount()
})
