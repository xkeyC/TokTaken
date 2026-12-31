import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { type ProjectLabelsRequest, type WireId } from '@toktaken/shared'
import {
  ProjectLabelStore,
  loadReporterConfig,
  resolveReporterPaths,
  setProjectNameMode,
} from '../src/hook.js'

test('timed-out fragments, stale callers and late responses cannot undo a clear', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'toktaken-label-state-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir: root, env: {} })
  const options = { paths, env: { TOKTAKEN_DEVICE_KEY: 'fixture' } }
  const upstream = (await loadReporterConfig(options)).upstreams[0]!
  const stale = (await loadReporterConfig(options)).upstreams[0]!
  const store = new ProjectLabelStore(paths.stateDir)
  const projectId = 'a'.repeat(32) as WireId
  const id = upstream.localId!
  const desired = new Map([[projectId, 'To****en']])
  await store.stage(upstream, desired)
  const calls: ProjectLabelsRequest[] = []
  const client = {
    async ingestTurn(): Promise<never> {
      throw Error()
    },
    async registerProjectLabels(body: ProjectLabelsRequest) {
      calls.push(body)
      if (calls.length === 1) throw Error('timeout')
      return body
    },
  }
  await assert.rejects(store.flush(upstream, client))
  await setProjectNameMode(paths, upstream, 'full')
  await store.stage(upstream)
  await store.stage(stale, desired)
  assert.equal(await store.pendingClears(id), 1)
  await store.flush(stale, client)
  assert.equal(await store.pendingClears(id), 0)
  assert.deepEqual(
    calls.map((c) => c.labels[0]!.maskedLabel),
    ['To****en', null]
  )
  assert.ok(calls[1]!.labels[0]!.labelRevision > calls[0]!.labels[0]!.labelRevision)
  await setProjectNameMode(paths, upstream, 'partial')
  await store.flush(upstream, client)
  assert.equal(calls.length, 2)
  await store.stage(upstream, desired)
  await store.flush(upstream, client)
  assert.equal(calls[2]!.labels[0]!.maskedLabel, 'To****en')
  const file = path.join(paths.stateDir, 'project-labels', id + '.json')
  assert.doesNotMatch(await readFile(file, 'utf8'), /TokTaken/)
  await rm(file)
  await store.stage(upstream, desired)
  const high = Date.now() + 60000
  await store.flush(upstream, {
    ...client,
    async registerProjectLabels(body) {
      calls.push(body)
      return {
        labels: [{ projectId, labelRevision: Math.max(high, body.labels[0]!.labelRevision) }],
      }
    },
  })
  assert.equal(calls.at(-1)!.labels[0]!.labelRevision, high + 1)
  assert.equal((await store.list(id))[0]?.registered, true)
})

test('a fragment ACK arriving after a completed clear never reopens or resends the fragment', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'toktaken-late-label-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir: root, env: {} })
  const {
    upstreams: [upstream],
  } = await loadReporterConfig({ paths, env: { TOKTAKEN_DEVICE_KEY: 'fixture' } })
  assert.ok(upstream)
  const store = new ProjectLabelStore(paths.stateDir)
  const projectId = 'b'.repeat(32) as WireId
  await store.stage(upstream, new Map([[projectId, 'To****en']]))
  let notify!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    notify = resolve
  })
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const calls: ProjectLabelsRequest[] = []
  const client = {
    async ingestTurn(): Promise<never> {
      throw Error()
    },
    async registerProjectLabels(payload: ProjectLabelsRequest) {
      calls.push(payload)
      if (calls.length === 1) {
        notify()
        await blocked
      }
      return payload
    },
  }
  const old = store.flush(upstream, client)
  await entered
  await setProjectNameMode(paths, upstream, 'full')
  await store.flush(upstream, client)
  release()
  await old
  await store.flush(upstream, client)
  assert.deepEqual(
    calls.map((c) => c.labels[0]!.maskedLabel),
    ['To****en', null]
  )
  assert.deepEqual(await store.list(upstream.localId!), [
    { ...calls[1]!.labels[0]!, registered: true },
  ])
})
