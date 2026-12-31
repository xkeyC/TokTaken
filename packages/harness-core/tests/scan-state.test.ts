import assert from 'node:assert/strict'
import {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { FileCursorStore, FileScanState, resolveReporterPaths, sqliteFiles } from '../src/index.js'

const sessionId = 'session'
const cursor = {
  sessionId,
  lastStepIndex: 5,
  lastTurnId: 'last',
  updatedAt: '2026-01-01T00:00:00Z',
}

async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'scan-state-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const store = new FileCursorStore(paths.cursorDir)
  const open = () => FileScanState.open(paths.scanStateDir, 'test', store)
  const source = path.join(homeDir, 'source')
  await writeFile(source, 'source\n')
  return { source, store, open, dir: paths.scanStateDir }
}

test('a matching cursor alone is insufficient to commit newly scanned turns', async (t) => {
  const f = await fixture(t)
  const state = await f.open()
  const probe = await state.inspect(f.source)
  await probe!.stage([{ sessionId, cursor: null, update: cursor }], false)
  await f.store.setSessions('test', [cursor])
  await state.commit(true)
  await assert.rejects(stat(f.dir), { code: 'ENOENT' })
  state.confirm([cursor])
  await state.commit(false)
  assert.deepEqual(await readdir(f.dir), ['test.json'])
  assert.equal((await (await f.open()).inspect(f.source))?.mode, 'skip')
})

test('racing appends cannot be published as a completed scan or undo concurrent hook progress', async (t) => {
  const f = await fixture(t)
  await f.store.setSessions('test', [cursor])
  const state = await f.open()
  const probe = await state.inspect(f.source)
  await appendFile(f.source, 'more\n')
  await probe!.stage([{ sessionId, cursor }], false)
  await state.commit(true)
  await assert.rejects(stat(f.dir), { code: 'ENOENT' })
  const stable = await f.open()
  await (await stable.inspect(f.source))!.stage([{ sessionId, cursor }], false)
  await stable.commit(true)
  await writeFile(f.source, '')
  const reset = await f.open()
  assert.equal((await reset.inspect(f.source))?.mode, 'reset')
  await f.store.setSessions('test', [
    { ...cursor, lastStepIndex: 99, updatedAt: '2026-02-01T00:00:00Z' },
  ])
  await reset.invalidateStaleCursors()
  assert.equal((await f.store.getSession('test', sessionId))?.lastStepIndex, 99)
})

test('detects writes outside the samples under coarse same-second mtime and stale manifests', async (t) => {
  const f = await fixture(t)
  const coarse = new Date(Math.floor(Date.now() / 1000) * 1000)
  const bytes = Buffer.alloc(80_000, 1)
  await writeFile(f.source, bytes)
  await utimes(f.source, coarse, coarse)
  await f.store.setSessions('test', [cursor])
  const state = await f.open()
  await (await state.inspect(f.source))!.stage([{ sessionId, cursor }], false)
  await state.commit(true)
  bytes[16000] = 2
  await writeFile(f.source, bytes)
  await utimes(f.source, coarse, coarse)
  assert.equal((await (await f.open()).inspect(f.source))?.mode, 'reset')
  const manifest = path.join(f.dir, 'test.json')
  const encoded = await readFile(manifest, 'utf8')
  assert.ok(!encoded.includes(sessionId))
  await writeFile(manifest, encoded.slice(10))
  assert.equal((await (await f.open()).inspect(f.source))?.mode, 'reset')
})

test('SQLite companion presence, mutation and disappearance all defeat skipping', async (t) => {
  const f = await fixture(t)
  await f.store.setSessions('test', [cursor])
  const companions = sqliteFiles(f.source).slice(1)
  const inspect = (state: FileScanState) => state.inspect(f.source, companions, 'sqlite')
  const commit = async () => {
    const state = await f.open()
    const probe = await inspect(state)
    assert.equal(probe?.mode, 'read')
    await probe.stage([{ sessionId, cursor }], false)
    await state.commit(true)
    assert.equal((await inspect(await f.open()))?.mode, 'skip')
  }
  await commit()
  for (const file of companions) {
    await writeFile(file, 'a')
    await commit()
    await writeFile(file, 'b')
    await commit()
    await rm(file)
    await commit()
  }
})
