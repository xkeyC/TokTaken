import test from 'node:test'
import assert from 'node:assert/strict'
import { applyRealtimeDelta, diffRealtime, slideRealtimeWindow } from '../dist/index.js'

const at = Date.parse('2026-12-01T12:00:00Z')
const iso = (ms) => new Date(ms).toISOString()
const totals = { totalTokens: 0, requestCount: 0, turnCount: 0, estimatedCostUsd: 0 }
const baseline = {
  generatedAt: iso(at),
  windowMinutes: 30,
  totals,
  points: Array.from({ length: 30 }, (_, i) => ({
    ...totals,
    bucketStart: iso(at - (29 - i) * 60000),
  })),
  rankings: { devices: [], projects: [] },
}
const item = (key) => ({
  key,
  label: 'Same label',
  activeMinutes: 1,
  lastBucketStart: iso(at),
  latestTokens: 2,
  medianTokens: 2,
  maxTokens: 2,
  latestCostUsd: 0,
  medianCostUsd: 0,
  maxCostUsd: 0,
})
const verify = (before, after) => {
  const delta = JSON.parse(JSON.stringify(diffRealtime(before, after)))
  const result = applyRealtimeDelta(before, delta)
  assert.deepEqual(result, after)
  assert.deepEqual(applyRealtimeDelta(result, delta), after)
  return delta
}

test('same-minute heartbeat is suppressed and idle shifts need only the server clock', () => {
  assert.equal(diffRealtime(baseline, { ...baseline, generatedAt: iso(at + 59999) }), null)
  for (const minutes of [1, 2, 30, 60]) {
    const now = at + minutes * 60000
    const points = slideRealtimeWindow(baseline.points, now)
    assert.equal(points.at(-1).bucketStart, iso(now))
    assert.equal(points[0].bucketStart, iso(now - 29 * 60000))
    assert.deepEqual(verify(baseline, { ...baseline, points, generatedAt: iso(now) }), { at: now })
  }
})

test('minute revisions overwrite exact server totals independently from rounded chart points', () => {
  const after = structuredClone(baseline)
  Object.assign(after.totals, { totalTokens: 6, estimatedCostUsd: 0.0001, requestCount: 2 })
  for (const i of [1, 29]) Object.assign(after.points[i], { totalTokens: 3, requestCount: 1 })
  const delta = verify(baseline, after)
  assert.deepEqual(delta.points, [
    [1, 3, 0, 1],
    [29, 3, 0, 1],
  ])
  assert.equal(delta.totals.estimatedCostUsd, 0.0001)
  assert.equal(delta.totals.turnCount, undefined)
  verify(after, baseline)
})

test('stable keys support tied rows, multilingual renames, additions, and removals', () => {
  const before = structuredClone(baseline)
  before.rankings.projects = ['a', 'b', 'c', 'd'].map(item)
  const after = structuredClone(before)
  after.rankings.projects = [item('c'), item('b'), { ...item('d'), label: '项目' }, item('e')]
  const delta = verify(before, after)
  assert.deepEqual(delta.projects.remove, ['a'])
  assert.equal(delta.devices, undefined)
  assert.equal(delta.totals, undefined)
  const org = { ...baseline, rankings: { members: [item('10')] } }
  const renamed = { ...org, rankings: { members: [{ ...item('10'), label: 'Alice' }] } }
  const patch = verify(org, renamed)
  assert.deepEqual(Object.keys(patch).sort(), ['at', 'members'])
  assert.deepEqual(applyRealtimeDelta(org, { ...patch, ...delta }), renamed)
})

test('private project mappings change independently of ranking values and expire with their keys', () => {
  const key = '0'.repeat(32)
  const before = { ...baseline, projectNames: {} }
  const added = {
    ...baseline,
    projectNames: { [key]: 'Same label' },
    rankings: { devices: [], projects: [item(key)] },
  }
  const insert = verify(before, added)
  assert.equal(insert.projects.upsert[0][2], '')
  assert.deepEqual(insert.projectNames, added.projectNames)
  const renamed = structuredClone(added)
  renamed.rankings.projects[0].label = renamed.projectNames[key] = '备注'
  assert.deepEqual(verify(added, renamed), { at, projectNames: renamed.projectNames })
  assert.deepEqual(verify(renamed, before), { at, projects: { remove: [key] } })
  const org = { ...baseline, rankings: { members: [item('1')] } }
  assert.deepEqual(applyRealtimeDelta(org, insert), org)
  const withoutNames = { ...insert, projectNames: undefined }
  const pending = applyRealtimeDelta(before, withoutNames)
  assert.equal(pending.rankings.projects[0].label, '项目 00000000')
})
