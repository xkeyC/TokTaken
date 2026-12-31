import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateGapMs, TurnActivity } from '../src/turn-activity.js'

test('pauses inside a command exclude only that branch, even after a month', () => {
  for (const wait of [10_000, 7_200_000, 35 * 86_400_000]) {
    const activity = new TurnActivity()
    const end = 300_000 + wait
    activity.startTool('build', 0)
    activity.pause(180_000, 'build')
    activity.resume(180_000 + wait, 'build')
    activity.endTool('build', end)
    assert.deepEqual(activity.duration(0, end), { durationMs: 300_000, durationSource: 'derived' })
    activity.work(180_000, 185_000, 'subagent')
    assert.equal(activity.duration(0, end).durationMs, 305_000)
  }
})

test('parallel intervals are a union, global suspension stops all, estimates never fill pauses', () => {
  const activity = new TurnActivity()
  for (const branch of ['a', 'b', 'c']) activity.work(0, 10_000, branch)
  assert.equal(activity.duration(0, 10_000).durationMs, 10_000)
  activity.work(0, 20_000, 'main', true)
  activity.pause(2000)
  activity.resume(4000)
  activity.pause(10_000, 'a')
  activity.resume(15_000, 'a')
  assert.deepEqual(activity.duration(0, 20_000), {
    durationMs: 13_000,
    durationSource: 'estimated',
  })
})

test('silent build, network and retry spans are preserved, missing events and reversals fail closed', () => {
  const activity = new TurnActivity()
  activity.work(0, 2_400_000, 'build')
  activity.work(2_400_000, 2_760_000, 'inference')
  activity.work(2_760_000, 3_120_000, 'retry')
  assert.deepEqual(activity.duration(0, 3_120_000), {
    durationMs: 3_120_000,
    durationSource: 'derived',
  })
  activity.work(6, 4)
  activity.pause(3_120_000)
  activity.resume(1)
  activity.work(3_120_000, 9_000_000)
  assert.deepEqual(activity.duration(0, 9_000_000), {
    durationMs: 3_120_000,
    durationSource: 'estimated',
  })
  assert.equal(estimateGapMs(0, 3_120_000), 0)
  assert.equal(estimateGapMs(0, 3000), 3000)
  assert.equal(activity.duration(5, 1).durationSource, 'unknown')
  const empty = new TurnActivity()
  empty.work(0, Number.MAX_SAFE_INTEGER)
  empty.startTool('missing', 0)
  assert.deepEqual(empty.duration(0, 100_000), { durationMs: 0, durationSource: 'unknown' })
})
