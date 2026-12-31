import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import {
  REALTIME_HTTP_INGEST_PATH,
  REALTIME_WS_INGEST_PATH,
  REALTIME_WS_DASHBOARD_PATH,
  applyRealtimeDelta,
  type TelemetryIngestWsServerMessage,
  type TelemetryRealtimeWsServerMessage,
} from '@toktaken/shared'
import User from '#models/user'
import DeviceService from '#services/device_service'
import { admission } from '#services/telemetry_admission'
import { TelemetryStoreContract } from '#telemetry/contracts/telemetry_store_contract'
import { RealtimeTelemetryStoreContract } from '#telemetry/realtime/realtime_store_contract'
import { cleanupTelemetryForTest } from '#tests/helpers/telemetry_test_cleanup'
import { connectWs, createWebSessionCookie, resolveWsBaseUrl } from '#tests/helpers/telemetry_ws'
import { wire, uuid } from '#tests/helpers/wire'

const turns = '/api/v1/ingest/turns'
const directory = '/api/v1/me/projects'
const labels = '/api/v1/telemetry/project-labels'
const projectId = wire('demo')
const request = {
  requestId: wire('request'),
  model: 'gpt-5',
  type: 'main' as const,
  durationMs: 5,
  usage: { inputTokens: 100, outputTokens: 20 },
}
function turn() {
  return {
    identityVersion: 2 as const,
    sessionId: wire('session'),
    turnId: wire('turn'),
    projectId,
    harness: 'test',
    endedAt: new Date().toISOString(),
    durationMs: 500,
    requests: [request],
  }
}
const pulse = {
  identityVersion: 2 as const,
  projectId,
  requests: [
    { requestId: request.requestId, model: request.model, inputTokens: 100, outputTokens: 5 },
  ],
}

test.group('Telemetry v2 protocol, privacy and directory', (group) => {
  let owner: User
  let other: User
  let deviceId: string
  let headers: Record<string, string>
  const devices: string[] = []
  const user = () => {
    const slug = 'v2-' + randomUUID().slice(0, 8)
    return User.create({ displayName: slug, email: slug + '@toktaken.test', personalSlug: slug })
  }
  group.setup(async () => {
    owner = await user()
    other = await user()
    return async () => {
      await owner.delete()
      await other.delete()
    }
  })
  group.each.setup(async () => {
    const service = await app.container.make(DeviceService)
    const device = await service.createDevice(owner.id, { name: 'test device', kind: 'mac' })
    deviceId = device.device.id
    devices.push(deviceId)
    headers = { 'X-TokTaken-Device-Key': device.deviceKey }
    return async () => {
      await cleanupTelemetryForTest({ deviceIds: devices, userIds: [owner.id, other.id] })
      await db.from('devices').whereIn('id', devices).delete()
      devices.length = 0
    }
  })
  const ingestSocket = async () =>
    connectWs<TelemetryIngestWsServerMessage>(
      (await resolveWsBaseUrl()) + REALTIME_WS_INGEST_PATH,
      headers
    )

  test('rejects mixed batches and legacy HTTP and WS before writing facts, labels or heartbeat', async ({
    client,
    assert,
  }) => {
    const secret = 'private/raw-name'
    const legacy = { ...turn(), identityVersion: undefined, projectKey: secret }
    const socket = await ingestSocket()
    const closed = once(socket.ws, 'close')
    socket.ws.send(JSON.stringify({ type: 'turns', seq: 3, turns: [turn(), legacy] }))
    const msg = await socket.next()
    assert.containsSubset(msg, {
      type: 'turns_error',
      seq: 3,
      code: 'E_CLIENT_UPGRADE_REQUIRED',
      retryable: false,
    })
    assert.notInclude(JSON.stringify(msg), secret)
    const [code] = await closed
    assert.equal(code, 1008)
    for (const [path, body] of [
      [turns + '/batch', { turns: [turn(), legacy] }],
      [REALTIME_HTTP_INGEST_PATH, { ...pulse, identityVersion: 1 }],
      [turns, legacy],
      [labels, { labels: [] }],
    ] as const) {
      const res = await client.post(path).headers(headers).json(body)
      res.assertStatus(426)
      res.assertBodyContains({ error: { code: 'E_CLIENT_UPGRADE_REQUIRED', retryable: false } })
      assert.notInclude(res.text(), secret)
    }
    for (const table of [
      'telemetry_requests',
      'telemetry_turns',
      'telemetry_dirty_buckets',
      'telemetry_project_directory',
    ]) {
      assert.isEmpty(await db.from(table).where('owner_user_id', owner.id))
    }
    const device = await db.from('devices').where('id', deviceId).first()
    assert.isNull(device.last_seen_at)
  })

  test('rejects legacy realtime frames, preflights large batches and resumes immediately after upgrade', async ({
    client,
    assert,
  }) => {
    const socket = await ingestSocket()
    const closed = once(socket.ws, 'close')
    socket.ws.send(
      JSON.stringify({ type: 'realtime', seq: 1, payload: { ...pulse, identityVersion: 1 } })
    )
    assert.containsSubset(await socket.next(), {
      type: 'error',
      code: 'E_CLIENT_UPGRADE_REQUIRED',
      retryable: false,
    })
    const [code] = await closed
    assert.equal(code, 1008)
    for (let i = 0; i < 2; i++) {
      const large = await client
        .post(turns + '/batch')
        .headers(headers)
        .json({ turns: [{ projectKey: 'private'.repeat(12000) }] })
      large.assertStatus(426)
      assert.notInclude(large.text(), 'privateprivate')
    }
    const cold = await client.post(turns).headers(headers).json(turn())
    cold.assertStatus(426)
    const recovered = await client
      .post(turns)
      .headers(headers)
      .header('X-TokTaken-Identity-Version', '2')
      .json(turn())
    recovered.assertStatus(201)
    const wrong = await client
      .post(turns)
      .headers(headers)
      .header('X-TokTaken-Identity-Version', '1')
      .json(turn())
    wrong.assertStatus(426)
    const store = await app.container.make(RealtimeTelemetryStoreContract)
    assert.equal(store.buildPersonalSnapshot(owner.id, []).totals.requestCount, 1)
  })

  test('strict validation rejects unknown keys, raw IDs and unsafe tags without echoing values', async ({
    client,
    assert,
  }) => {
    const secret = 'privateRawSecret'
    for (const patch of [
      { projectKey: secret },
      { [secret]: true },
      { parentTurnId: secret },
      { sessionId: 'A'.repeat(32) },
      { projectId: '' },
      { tags: { [secret]: 'raw' } },
      { tags: { agentId: secret } },
      { requests: [{ ...request, requestId: undefined }] },
      { requests: [{ ...request, usage: { ...request.usage, [secret]: true } }] },
      { requests: [{ ...request, tags: { source: secret + '!' } }] },
    ]) {
      const res = await client
        .post(turns)
        .headers(headers)
        .json({ ...turn(), ...patch } as never)
      res.assertStatus(422)
      res.assertBodyContains({ error: { code: 'E_VALIDATION_ERROR', retryable: false } })
      assert.notInclude(res.text(), secret)
    }
    const valid = await client
      .post(turns)
      .headers(headers)
      .json({ ...turn(), projectId: null, tags: { agentId: wire('agent'), source: 'local' } })
    valid.assertStatus(201)
    const socket = await ingestSocket()
    try {
      socket.ws.send(
        JSON.stringify({ type: 'realtime', payload: { ...pulse, projectKey: secret } })
      )
      const error = await socket.next()
      assert.containsSubset(error, { type: 'error', retryable: false, code: 'E_VALIDATION_ERROR' })
      assert.notInclude(JSON.stringify(error), secret)
    } finally {
      await socket.close()
    }
  })

  test('history limit is shared across transports while live traffic still succeeds', async ({
    assert,
    client,
  }) => {
    const socket = await ingestSocket()
    try {
      const fixed = Date.now() + 5000
      for (let i = 0; i < 12; i++) admission.consume(deviceId, 'history', fixed)
      const limited = await client
        .post(turns + '/batch')
        .headers(headers)
        .json({ turns: [turn()] })
      limited.assertStatus(429)
      limited.assertHeader('Retry-After', '1')
      limited.assertBodyContains({
        error: { code: 'E_TELEMETRY_RATE_LIMITED', retryable: true, retryAfterMs: 200 },
      })
      socket.ws.send(JSON.stringify({ type: 'turns', seq: 5, turns: [turn()] }))
      assert.containsSubset(await socket.next(), {
        type: 'turns_error',
        seq: 5,
        retryable: true,
        retryAfterMs: 200,
        code: 'E_TELEMETRY_RATE_LIMITED',
      })
      const live = await client.post(REALTIME_HTTP_INGEST_PATH).headers(headers).json(pulse)
      live.assertStatus(204)
    } finally {
      await socket.close()
    }
  })

  test('deduplicates across transports, sessions and turns, then aggregates only new requests', async ({
    client,
    assert,
  }) => {
    const socket = await ingestSocket()
    const data = turn()
    try {
      socket.ws.send(JSON.stringify({ type: 'realtime', seq: 1, payload: pulse }))
      assert.containsSubset(await socket.next(), { type: 'realtime_ack', acceptedRequests: 1 })
      socket.ws.send(JSON.stringify({ type: 'turns', seq: 2, turns: [data] }))
      assert.containsSubset(await socket.next(), { type: 'turns_ack', data: { acceptedTurns: 1 } })
      const retry = await client.post(turns).headers(headers).json(data)
      retry.assertStatus(200)
      const otherTurn = {
        ...data,
        sessionId: wire('other'),
        turnId: wire('other'),
        projectId: wire('other-project'),
      }
      const batch = await client
        .post(turns + '/batch')
        .headers(headers)
        .json({ turns: [data, otherTurn] })
      batch.assertStatus(200)
      batch.assertBodyContains({ data: { duplicateTurns: 2 } })
      const fallback = await client.post(REALTIME_HTTP_INGEST_PATH).headers(headers).json(pulse)
      fallback.assertStatus(204)
      const live = await client.get('/api/v1/analytics/realtime/personal').loginAs(owner)
      live.assertBodyContains({ data: { totals: { requestCount: 1, totalTokens: 120 } } })
      for (const table of [
        'telemetry_requests',
        'telemetry_turns',
        'telemetry_project_directory',
      ]) {
        assert.lengthOf(await db.from(table).where('owner_user_id', owner.id), 1)
      }
      const partial = await client
        .post(turns)
        .headers(headers)
        .json({ ...otherTurn, requests: [request, { ...request, requestId: wire('new') }] })
      partial.assertStatus(201)
      partial.assertBodyContains({ data: { acceptedRequests: 1 } })
      const fact = await db
        .from('telemetry_turns')
        .where('device_id', deviceId)
        .where('turn_id', uuid('other'))
        .first()
      assert.equal(Number(fact.total_tokens), 120)
      assert.equal(fact.request_count, 1)
    } finally {
      await socket.close()
    }
  })

  test('reprices across a 500-row cursor boundary using the device/request key', async ({
    client,
    assert,
  }) => {
    const model = 'v2-reprice-' + deviceId
    const count = 501
    const res = await client
      .post(turns)
      .headers(headers)
      .json({
        ...turn(),
        requests: Array.from({ length: count }, (_, index) => ({
          ...request,
          model,
          requestId: wire('item-' + index),
        })),
      })
    res.assertStatus(201)
    const driver = await app.container.make(TelemetryStoreContract)
    const result = await driver.repriceTelemetry({
      modelPrefix: model,
      estimateCostNano: () => ({ costNanoUsd: 3, cacheSavingsNanoUsd: 2 }),
    })
    assert.equal(result.scannedRequests, count)
    assert.equal(result.updatedRequests, count)
    assert.equal(result.updatedTurns, 1)
    const fact = await db.from('telemetry_turns').where('device_id', deviceId).first()
    assert.equal(Number(fact.cost_nano_usd), 3 * count)
    assert.equal(Number(fact.cache_savings_nano_usd), 2 * count)
  })

  test('round trips opaque UUIDs and keeps null distinct through rollup recomputation without realtime notifications', async ({
    client,
    assert,
  }) => {
    const ids = ['0'.repeat(32), '0'.repeat(31) + '1', '8' + '0'.repeat(31), 'f'.repeat(32)].map(
      wire
    )
    const events = [...ids, null].map((id, index) => {
      const key = id ?? wire('unassigned')
      return {
        ...turn(),
        turnId: key,
        sessionId: key,
        parentTurnId: key,
        projectId: id,
        requests: [{ ...request, requestId: key }],
        endedAt: new Date(Date.UTC(2025, 1, 3, 1, 0, index)).toISOString(),
      }
    })
    const store = await app.container.make(TelemetryStoreContract)
    const live = await app.container.make(RealtimeTelemetryStoreContract)
    let notifications = 0
    const stop = live.onUsersDirty((users) => {
      if (users.has(owner.id)) notifications++
    })
    try {
      const batch = await client
        .post(turns + '/batch')
        .headers(headers)
        .json({ turns: events })
      batch.assertStatus(201)
      const old = new Date(Date.now() - 32 * 60000).toISOString()
      const stale = await client
        .post(turns)
        .headers(headers)
        .json({ ...turn(), endedAt: old })
      stale.assertStatus(201)
      assert.equal(notifications, 0)
      const query = {
        filters: { ownerUserIds: [owner.id] },
        timeRange: { from: '2025-02-03T00:00:00Z', to: '2025-02-04T00:00:00Z' },
      }
      const recent = await store.queryRecentTurns(query)
      const seeds = await store.queryRecentRealtimeSeeds(query.timeRange.from)
      for (const id of ids) {
        assert.isTrue(
          recent.some((row) => row.sessionId === id && row.turnId === id && row.projectId === id)
        )
        assert.isTrue(
          seeds.some(
            (row) => row.deviceId === deviceId && row.projectId === id && row.requestId === id
          )
        )
        const fact = await db
          .from('telemetry_turns')
          .where('device_id', deviceId)
          .where('turn_id', uuid(id))
          .first()
        assert.equal(fact.parent_turn_id, uuid(id))
        const filtered = await store.querySummary({
          ...query,
          filters: { ...query.filters, projectIds: [id] },
        })
        assert.equal(filtered.requestCount, 1)
      }
      const before = await store.querySummary(query)
      assert.equal(before.totalTokens, 600)
      assert.equal(before.activeProjectCount, 4)
      await store.flushDirtyRollups({ ownerUserId: owner.id, bypassQuietPeriod: true })
      for (const resolution of ['1d', '1h']) {
        const rows = await db
          .from('telemetry_turn_rollup_' + resolution)
          .where('device_id', deviceId)
          .where('project_id_norm', uuid(ids[0]!))
        assert.sameMembers(
          rows.map((row) => row.has_project),
          [true, false]
        )
      }
      assert.deepEqual(await store.querySummary(query), before)
    } finally {
      stop()
    }
  })

  test('serializes concurrent label clears and alias writes, authorizes the owner and supports directory search', async ({
    client,
    assert,
  }) => {
    const register = (labelRevision: number, maskedLabel: string | null, extra = {}) =>
      client
        .post(labels)
        .headers(headers)
        .json({
          identityVersion: 2 as const,
          labels: [{ projectId, maskedLabel, labelRevision, ...extra }],
        })
    const patch = (alias: string | null, aliasVersion: number, viewer = owner, id = projectId) =>
      client
        .patch(directory + '/' + id)
        .loginAs(viewer)
        .json({ alias, aliasVersion })
    const first = await register(0, 'te***st')
    first.assertStatus(200)
    first.assertBodyContains({ data: { labels: [{ projectId, labelRevision: 0 }] } })
    const unsafe = await register(1, 'te***st', { alias: 'forbidden' })
    unsafe.assertStatus(422)
    const invalid = await register(1, 'bad\nlabel')
    invalid.assertStatus(422)
    const invalidAlias = await patch('bad\nalias', 0)
    invalidAlias.assertStatus(422)
    const device = await client
      .patch(directory + '/' + projectId)
      .headers(headers)
      .json({ alias: 'secret', aliasVersion: 0 })
    device.assertStatus(401)
    const forbidden = await client.get(directory).headers(headers)
    forbidden.assertStatus(401)
    const missing = await patch('invalid', 0, owner, wire('not-found'))
    const denied = await patch('invalid', 0, other)
    denied.assertStatus(404)
    missing.assertStatus(404)
    assert.deepEqual(denied.body(), missing.body())
    const shown = await client.get(directory + '/' + projectId).loginAs(owner)
    shown.assertStatus(200)
    shown.assertBodyContains({ data: { entry: { projectId, alias: null, aliasVersion: 0 } } })
    const hidden = await client.get(directory + '/' + projectId).loginAs(other)
    hidden.assertStatus(404)
    const deviceRead = await client.get(directory + '/' + projectId).headers(headers)
    deviceRead.assertStatus(401)
    const saved = await patch('  Private label  ', 0)
    saved.assertStatus(200)
    saved.assertBodyContains({
      data: {
        entry: {
          projectId,
          alias: 'Private label',
          displayName: 'Private label',
          aliasVersion: 1,
          maskedLabel: 'te***st',
        },
      },
    })
    for (const search of ['***', 'private', projectId.slice(0, 8)]) {
      const page = await client.get(directory).loginAs(owner).qs({ page: 1, pageSize: 1, search })
      page.assertStatus(200)
      page.assertBodyContains({
        data: { entries: [{ projectId, aliasVersion: 1 }], total: 1, page: 1, pageSize: 1 },
      })
    }
    const empty = await client.get(directory).loginAs(other)
    empty.assertBodyContains({ data: { entries: [], total: 0 } })
    const results = await Promise.all([
      register(2, 'late'),
      register(4, null),
      register(3, 'still late'),
    ])
    for (const result of results) result.assertStatus(200)
    for (const rev of [1, 4]) {
      const stale = await register(rev, 'late')
      assert.deepEqual(stale.body(), { data: { labels: [{ projectId, labelRevision: 4 }] } })
    }
    const current = await client.get(directory).loginAs(owner)
    current.assertBodyContains({
      data: { entries: [{ maskedLabel: null, alias: 'Private label', aliasVersion: 1 }] },
    })
    const conflict = await patch('stale', 0)
    conflict.assertStatus(409)
    conflict.assertBodyContains({ error: { code: 'E_PROJECT_ALIAS_CONFLICT' } })
    const concurrent = await Promise.all([patch('first', 1), patch('second', 1)])
    assert.sameMembers(
      concurrent.map((res) => res.status()),
      [200, 409]
    )
    const cleared = await patch(null, 2)
    cleared.assertBodyContains({
      data: {
        entry: { alias: null, displayName: '项目 ' + projectId.slice(0, 8), aliasVersion: 3 },
      },
    })
  })

  test('filters and groups personal reports by ID, changing only the label after an edit', async ({
    client,
    assert,
  }) => {
    const secondId = wire('other-project')
    const batch = await client
      .post(turns + '/batch')
      .headers(headers)
      .json({
        turns: [
          turn(),
          {
            ...turn(),
            turnId: wire('another'),
            projectId: secondId,
            requests: [{ ...request, requestId: wire('another') }],
          },
        ],
      })
    batch.assertStatus(201)
    const names = await Promise.all(
      [projectId, secondId].map((id) =>
        client
          .patch(directory + '/' + id)
          .loginAs(owner)
          .json({ alias: 'Shared name', aliasVersion: 0 })
      )
    )
    for (const res of names) res.assertStatus(200)
    const report = await client.get('/api/v1/analytics/personal').loginAs(owner)
    report.assertStatus(200)
    report.assertHeader('Cache-Control', 'private, no-store')
    assert.notInclude(report.text(), 'projectKey')
    const data = JSON.parse(report.text()).data
    assert.sameMembers(
      data.breakdowns.projects.map((row: { key: string }) => row.key),
      [projectId, secondId]
    )
    assert.deepEqual(
      data.breakdowns.projects.map((row: { label: string }) => row.label),
      ['Shared name', 'Shared name']
    )
    assert.equal(data.summary.totalTokens, 240)
    const filtered = await client.get('/api/v1/analytics/personal').loginAs(owner).qs({ projectId })
    filtered.assertBodyContains({
      data: {
        summary: { totalTokens: 120 },
        recentTurns: [{ projectId, projectDisplayName: 'Shared name' }],
      },
    })
    const page = await client.get(directory).loginAs(owner).qs({ page: 2, pageSize: 1 })
    page.assertStatus(200)
    page.assertBodyContains({ data: { total: 2, page: 2, pageSize: 1 } })
    assert.lengthOf(JSON.parse(page.text()).data.entries, 1)
    const otherUser = await user()
    const service = await app.container.make(DeviceService)
    const temporary = await service.createDevice(otherUser.id, { name: 'temporary', kind: 'mac' })
    devices.push(temporary.device.id)
    try {
      const registration = await client
        .post(labels)
        .header('X-TokTaken-Device-Key', temporary.deviceKey)
        .json({
          identityVersion: 2,
          labels: [{ projectId, maskedLabel: 'private', labelRevision: 1 }],
        })
      registration.assertStatus(200)
    } finally {
      await otherUser.delete()
    }
    assert.isEmpty(
      await db.from('telemetry_project_directory').where('owner_user_id', otherUser.id)
    )
    assert.lengthOf(
      await db.from('telemetry_project_directory').where('owner_user_id', owner.id),
      2
    )
  })

  test('deletes directory entries only when the final contributing device disappears', async ({
    client,
    assert,
  }) => {
    const service = await app.container.make(DeviceService)
    const second = await service.createDevice(owner.id, { name: 'other', kind: 'mac' })
    devices.push(second.device.id)
    for (const h of [headers, { 'X-TokTaken-Device-Key': second.deviceKey }]) {
      const registered = await client
        .post(labels)
        .headers(h)
        .json({
          identityVersion: 2 as const,
          labels: [{ projectId, maskedLabel: null, labelRevision: 0 }],
        })
      registered.assertStatus(200)
    }
    const rows = () => db.from('telemetry_project_directory').where('owner_user_id', owner.id)
    await service.deleteDevice(owner.id, deviceId)
    assert.lengthOf(await rows(), 1)
    await service.deleteDevice(owner.id, second.device.id)
    assert.isEmpty(await rows())
  })

  test('personal snapshot maps only visible projects, alias edit sends a mapping-only delta', async ({
    client,
    assert,
  }) => {
    const registered = await client
      .post(labels)
      .headers(headers)
      .json({
        identityVersion: 2 as const,
        labels: [
          { projectId, maskedLabel: 'de***mo', labelRevision: 2 },
          { projectId: wire('hidden'), maskedLabel: 'hidden', labelRevision: 0 },
        ],
      })
    registered.assertStatus(200)
    const live = await client.post(REALTIME_HTTP_INGEST_PATH).headers(headers).json(pulse)
    live.assertStatus(204)
    const session = await createWebSessionCookie(owner)
    const socket = await connectWs<TelemetryRealtimeWsServerMessage>(
      (await resolveWsBaseUrl()) + REALTIME_WS_DASHBOARD_PATH,
      { Cookie: session.cookieHeader }
    )
    try {
      socket.ws.send(
        JSON.stringify({ type: 'subscribe', scope: 'personal', mode: 'delta', epoch: 1 })
      )
      const frame = await socket.next()
      if (frame.type !== 'snapshot') throw new Error('Missing snapshot')
      assert.deepEqual(frame.data.projectNames, { [projectId]: 'de***mo' })
      // Minute-bucket feeds carry the same private names as labels.
      socket.ws.send(
        JSON.stringify({
          type: 'subscribe',
          scope: 'personal',
          mode: 'delta',
          bucketMode: 'minuteBuckets',
          epoch: 2,
        })
      )
      const buckets = await socket.next((msg) => msg.type === 'minute_snapshot')
      if (buckets.type !== 'minute_snapshot') throw new Error('Missing bucket snapshot')
      assert.deepEqual(
        buckets.labels.filter((label) => label[0] === 'project'),
        [['project', projectId, 'de***mo']]
      )
      const edit = await client
        .patch(directory + '/' + projectId)
        .loginAs(owner)
        .json({ alias: 'Renamed', aliasVersion: 0 })
      edit.assertStatus(200)
      const delta = await socket.next((msg) => msg.type === 'delta' && !!msg.data.projectNames)
      if (delta.type !== 'delta') throw new Error('Missing delta')
      assert.deepEqual(delta.data, { at: delta.data.at, projectNames: { [projectId]: 'Renamed' } })
      const merged = applyRealtimeDelta(frame.data, delta.data)
      assert.equal(merged.rankings.projects?.[0]?.label, 'Renamed')
      assert.deepEqual(merged.totals, frame.data.totals)
      const renamed = await socket.next((msg) => msg.type === 'minute_delta')
      if (renamed.type !== 'minute_delta') throw new Error('Missing bucket delta')
      assert.equal(renamed.baseVersion, buckets.version)
      assert.deepEqual(renamed.buckets, [])
      assert.deepEqual(renamed.labels, [['project', projectId, 'Renamed']])
    } finally {
      await socket.close()
      await session.cleanup()
    }
  })
})
