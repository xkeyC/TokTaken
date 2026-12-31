import { encode, expectedIds } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { TelemetryTurnIngestInput } from '@toktaken/shared'
import {
  transformTurnToV2,
  createReporterLogger,
  DEFAULT_MAX_SESSIONS_PER_HARNESS,
  DEFAULT_MAX_SPOOL_FILES,
  DiskSpoolStore,
  evaluatePluginVersionStatus,
  extractPluginVersionFromContent,
  FileCursorStore,
  formatJsPluginVersionHeader,
  formatPluginVersionDetail,
  formatShellPluginVersionHeader,
  loadReporterConfig, upstreamMaskKey,
  normalizeModelIdentifier,
  removeUpstreamConfig,
  REPORTER_VERSION,
  resolveReporterPaths,
  sanitizeTurnPayload,
  TelemetryReporter,
  TokTakenDeviceAuthClient,
  TokTakenIngestClient,
  updateStoredConfig,
  updateUpstreamConfig,
  upsertUpstreamConfig,
  type FlushProgress,
} from '../src/index.js'

function sampleTurn(overrides: Partial<TelemetryTurnIngestInput> = {}): TelemetryTurnIngestInput {
  return {
    sessionId: 'sess-001',
    turnId: 'sess-001:t:0',
    harness: 'antigravity-cli',
    harnessVersion: '1.6.4',
    projectKey: 'TokTaken',
    status: 'completed',
    startedAt: '2026-12-25T04:19:12.000Z',
    endedAt: '2026-12-25T04:19:20.000Z',
    durationMs: 8000,
    requests: [
      {
        requestId: 'sess-001:step:1',
        sequence: 0,
        model: 'gemini-4-neon',
        provider: 'google',
        type: 'main',
        reasoningEffort: 'high',
        status: 'ok',
        stopReason: 'end_turn',
        streaming: true,
        startedAt: '2026-12-25T04:19:12.000Z',
        ttftMs: 1200,
        durationMs: 8000,
        usage: {
          inputTokens: 11687,
          outputTokens: 414,
          cacheReadTokens: 0,
          reasoningTokens: 231,
        },
      },
    ],
    ...overrides,
  }
}

describe('normalizeModelIdentifier', () => {
  it('splits trailing effort suffixes and infers Google provider', () => {
    assert.deepEqual(normalizeModelIdentifier('gemini-4-neon-high'), {
      model: 'gemini-4-neon',
      provider: 'google',
      reasoningEffort: 'high',
    })
    assert.deepEqual(normalizeModelIdentifier('gemini-4-neon-xhigh'), {
      model: 'gemini-4-neon',
      provider: 'google',
      reasoningEffort: 'xhigh',
    })
  })

  it('handles display parenthesized effort and provider prefixes', () => {
    assert.deepEqual(normalizeModelIdentifier('anthropic/claude-opus-4-6 (max)'), {
      model: 'claude-opus-4-6',
      provider: 'anthropic',
      reasoningEffort: 'max',
    })
  })
})

describe('sanitizeTurnPayload', () => {
  it('preserves long measured times and degrades each malformed timing independently', () => {
    const large = 35 * 86_400_000
    const turn = sampleTurn({ durationMs: large, durationSource: 'derived' })
    const request = turn.requests[0]!
    const clean = sanitizeTurnPayload({
      ...turn,
      requests: [
        { ...request, durationMs: large, ttftMs: large - 1 },
        { ...request, durationMs: Infinity, sequence: 2_147_483_648 },
        { ...request, ttftMs: -1 },
      ],
    })
    assert.equal(clean.durationSource, 'derived')
    assert.equal(clean.durationMs, large)
    assert.deepEqual(clean.requests.map((req) => [req.durationMs, req.ttftMs, req.sequence]), [
      [large, large - 1, 0],
      [0, 1200, 1],
      [8000, null, 0],
    ])
    const dirty = sanitizeTurnPayload({ ...turn, durationMs: Number.MAX_SAFE_INTEGER })
    assert.equal(dirty.durationMs, 0)
    assert.equal(dirty.durationSource, 'unknown')
    assert.equal(sanitizeTurnPayload(sampleTurn()).durationSource, undefined)
  })

  it('clamps reasoningTokens to outputTokens and deduplicates requestIds', () => {
    const dirty = sampleTurn({
      durationMs: -50,
      requests: [
        {
          requestId: 'dup-req',
          model: 'gemini-4-neon',
          type: 'main',
          durationMs: 123.7,
          usage: {
            inputTokens: 100.4,
            outputTokens: 50,
            reasoningTokens: 80,
            cacheWriteTiers: [
              { ttlSeconds: 300, tokens: 40 },
              { ttlSeconds: 300, tokens: 10 },
            ],
          },
        },
        {
          requestId: 'dup-req',
          model: 'gemini-4-neon',
          type: 'main',
          durationMs: 200,
          usage: { inputTokens: 10, outputTokens: 20 },
        },
      ],
    })

    const clean = sanitizeTurnPayload(dirty)
    assert.equal(clean.durationMs, 0)
    assert.equal(clean.requests.length, 2)
    assert.equal(clean.requests[0]?.usage.reasoningTokens, 50)
    assert.equal(clean.requests[0]?.usage.inputTokens, 100)
    assert.equal(clean.requests[0]?.durationMs, 124)
    assert.deepEqual(clean.requests[0]?.usage.cacheWriteTiers, [{ ttlSeconds: 300, tokens: 50 }])
    assert.notEqual(clean.requests[0]?.requestId, clean.requests[1]?.requestId)
  })

  it('keeps full logical IDs, including duplicate suffixes before HMAC', () => {
    const longIdA = 'session:' + 'x'.repeat(240) + 'a'
    const longIdB = 'session:' + 'x'.repeat(240) + 'b'
    const exact128 = 'x'.repeat(128)
    const dirty = sampleTurn({
      requests: [
        {
          requestId: longIdA,
          model: 'claude-opus-4-6',
          type: 'main',
          durationMs: 100,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          requestId: longIdB,
          model: 'claude-opus-4-6',
          type: 'main',
          durationMs: 100,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          requestId: exact128,
          model: 'claude-opus-4-6',
          type: 'main',
          durationMs: 100,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          requestId: exact128,
          model: 'claude-opus-4-6',
          type: 'main',
          durationMs: 100,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          requestId: exact128,
          model: 'claude-opus-4-6',
          type: 'main',
          durationMs: 100,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      ],
    })

    const clean = sanitizeTurnPayload(dirty)
    assert.equal(clean.requests.length, 5)
    const ids = clean.requests.map((r) => r.requestId)
    assert.equal(new Set(ids).size, 5)
    assert.equal(ids[0], longIdA)
    assert.equal(ids[1], longIdB)
    assert.equal(ids[4], exact128 + ':4')
    const wire = transformTurnToV2(dirty, new Uint8Array(32))
    assert.ok(wire.ok)
    assert.equal(new Set(wire.payload.requests.map((r) => r.requestId)).size, 5)
  })
})

describe('DiskSpoolStore, FileCursorStore, config, and TelemetryReporter', () => {
  it('persists config with env precedence and flushes/retries spool cleanly', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-core-test-'))
    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })

      await updateStoredConfig(
        { apiUrl: 'http://127.0.0.1:3333/', deviceKey: 'tt_dev_file_key_123456' },
        paths
      )
      const fromFile = await loadReporterConfig({ paths, env: {} })
      assert.equal(fromFile.apiUrl, 'http://127.0.0.1:3333')
      assert.equal(fromFile.deviceKey, 'tt_dev_file_key_123456')
      assert.equal(fromFile.sources.deviceKey, 'file')

      const fromEnv = await loadReporterConfig({
        paths,
        env: { TOKTAKEN_DEVICE_KEY: 'tt_dev_env_override_999' },
      })
      assert.equal(fromEnv.deviceKey, 'tt_dev_env_override_999')
      assert.equal(fromEnv.sources.deviceKey, 'env')

      const cursorStore = new FileCursorStore(paths.cursorDir)
      await cursorStore.setSessions('antigravity-cli', [
        { sessionId: 's1', lastStepIndex: 5, updatedAt: new Date().toISOString() },
      ])
      await cursorStore.setSessions('antigravity-cli', [
        { sessionId: 's1', lastStepIndex: 2, updatedAt: new Date().toISOString() },
      ])
      const cursor = await cursorStore.getSession('antigravity-cli', 's1')
      assert.equal(cursor?.lastStepIndex, 5)

      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })

      const turn1 = sampleTurn({ turnId: 'sess-001:t:0' })
      const turn2 = sampleTurn({ turnId: 'sess-001:t:8' })
      let callCount = 0
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/v1/ingest/turns/batch')) {
          return new Response(
            JSON.stringify({ error: { code: 'E_NOT_FOUND', message: 'legacy server' } }),
            { status: 404 }
          )
        }
        callCount += 1
        const body = JSON.parse(String(init?.body)) as TelemetryTurnIngestInput
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              data: {
                turnId: body.turnId,
                sessionId: body.sessionId,
                deviceId: 'dev_1',
                acceptedRequests: body.requests.length,
                duplicate: false,
                driver: 'postgres',
              },
            }),
            { status: 201 }
          )
        }
        return new Response(
          JSON.stringify({
            error: { code: 'E_INVALID_TELEMETRY_PAYLOAD', message: 'bad payload' },
          }),
          { status: 422 }
        )
      }

      const client = new TokTakenIngestClient({
        apiUrl: fromFile.apiUrl,
        deviceKey: fromFile.deviceKey,
        fetchImpl: mockFetch,
      })

      const reporter = new TelemetryReporter({
        config: fromFile,
        spool,
        client,
        logger: createReporterLogger({ logFile: paths.logFile }),
      })

      await reporter.enqueueTurns([turn1, turn1, turn2])
      assert.equal(await spool.count(), 2)
      const summary = await reporter.flush()
      assert.equal(summary.sent, 1)
      assert.equal(summary.dropped, 1)
      assert.equal(summary.remaining, 0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps spooled turns intact on 401 auth failure so fixing the key recovers them', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-auth-test-'))
    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const config = await loadReporterConfig({ paths, env: {} })
      const reporter = new TelemetryReporter({
        config,
        spool,
        logger: createReporterLogger({ logFile: paths.logFile }),
      })

      await reporter.enqueueTurns([sampleTurn()])
      const summary = await reporter.flush()
      assert.equal(summary.deferred, 1)
      assert.equal(summary.dropped, 0)
      assert.equal(summary.remaining, 1)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports multi-upstream config migration, env overrides, and isolated retry/recovery across prod + staging', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-multi-upstream-'))
    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })

      // Start with a legacy single-upstream config (production).
      await updateStoredConfig(
        { apiUrl: 'https://prod.toktaken.test/', deviceKey: 'tt_dev_prod_key_123456' },
        paths
      )

      // Adding a named "staging" upstream automatically preserves legacy primary as "default".
      const added = await upsertUpstreamConfig(
        {
          name: 'staging',
          apiUrl: 'https://staging.toktaken.test/',
          deviceKey: 'tt_dev_staging_key_987654',
        },
        paths
      )
      assert.equal(added.created, true)

      const resolved = await loadReporterConfig({ paths, env: {} })
      assert.equal(resolved.upstreams.length, 2)
      assert.equal(resolved.upstreams[0]?.name, 'default')
      assert.equal(resolved.upstreams[0]?.apiUrl, 'https://prod.toktaken.test')
      assert.equal(resolved.upstreams[0]?.deviceKey, 'tt_dev_prod_key_123456')
      assert.equal(resolved.upstreams[1]?.name, 'staging')
      assert.equal(resolved.upstreams[1]?.apiUrl, 'https://staging.toktaken.test')
      assert.equal(resolved.upstreams[1]?.deviceKey, 'tt_dev_staging_key_987654')

      // TOKTAKEN_UPSTREAMS env overrides file upstreams cleanly.
      const envConfig = await loadReporterConfig({
        paths,
        env: {
          TOKTAKEN_UPSTREAMS: JSON.stringify([
            { name: 'env-a', apiUrl: 'https://a.example', deviceKey: 'k_a' },
            { name: 'env-b', apiUrl: 'https://b.example', deviceKey: 'k_b', enabled: false },
          ]),
        },
      })
      assert.equal(envConfig.sources.upstreams, 'env')
      assert.deepEqual(
        envConfig.upstreams.map((u) => ({ name: u.name, enabled: u.enabled })),
        [
          { name: 'env-a', enabled: true },
          { name: 'env-b', enabled: false },
        ]
      )

      // Fan-out test: prod succeeds on both turns while staging is down (503).
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const logger = createReporterLogger({ logFile: paths.logFile })

      let stagingDown = true
      const calls: Array<{ url: string; auth: string | null; turnIds: string[] }> = []
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        const parsedBody = JSON.parse(String(init?.body)) as
          | TelemetryTurnIngestInput
          | { turns: TelemetryTurnIngestInput[] }
        const isBatch = 'turns' in parsedBody
        const turnList = isBatch ? parsedBody.turns : [parsedBody]
        calls.push({
          url,
          auth: headers.get('authorization'),
          turnIds: turnList.map((t) => t.turnId),
        })

        if (url.startsWith('https://staging.toktaken.test') && stagingDown) {
          return new Response(
            JSON.stringify({ error: { code: 'E_UPSTREAM_DOWN', message: 'maintenance' } }),
            { status: 503 }
          )
        }

        if (isBatch) {
          const acceptedRequests = turnList.reduce((sum, t) => sum + t.requests.length, 0)
          return new Response(
            JSON.stringify({
              data: {
                totalTurns: turnList.length,
                acceptedTurns: turnList.length,
                duplicateTurns: 0,
                acceptedRequests,
                driver: 'postgres',
                results: turnList.map((t) => ({
                  turnId: t.turnId,
                  sessionId: t.sessionId,
                  deviceId: 'dev_1',
                  acceptedRequests: t.requests.length,
                  duplicate: false,
                  driver: 'postgres',
                })),
              },
            }),
            { status: 201 }
          )
        }

        return new Response(
          JSON.stringify({
            data: {
              turnId: parsedBody.turnId,
              sessionId: parsedBody.sessionId,
              deviceId: 'dev_1',
              acceptedRequests: parsedBody.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      const reporter = new TelemetryReporter({
        config: resolved,
        spool,
        logger,
        fetchImpl: mockFetch,
      })

      await reporter.enqueueTurns([
        sampleTurn({ turnId: 'multi:t:1' }),
        sampleTurn({ turnId: 'multi:t:2' }),
      ])

      const firstFlush = await reporter.flush()
      assert.equal(firstFlush.sent, 2) // prod got BOTH turns via batch despite staging outage!
      assert.equal(firstFlush.deferred, 2) // staging deferred both turns in the failed batch
      assert.equal(firstFlush.remaining, 2) // 2 spool entries remain pending for staging

      const prodSummary1 = firstFlush.upstreams?.find((u) => u.name === 'default')
      const stagingSummary1 = firstFlush.upstreams?.find((u) => u.name === 'staging')
      assert.equal(prodSummary1?.sent, 2)
      assert.equal(prodSummary1?.remaining, 0)
      assert.equal(stagingSummary1?.deferred, 2)
      assert.equal(stagingSummary1?.remaining, 2)

      // Bring staging back online and flush again -> prod MUST NOT receive duplicates!
      stagingDown = false
      const secondFlush = await reporter.flush()
      assert.equal(secondFlush.sent, 2)
      assert.equal(secondFlush.deferred, 0)
      assert.equal(secondFlush.remaining, 0)

      const ids = await Promise.all(resolved.upstreams.map(async (u) => {
        const mask = await upstreamMaskKey(u)
        return ['multi:t:1', 'multi:t:2'].map((turnId) => encode(sampleTurn({ turnId }), mask).turnId)
      }))
      assert.notDeepEqual(ids[0], ids[1])
      const prodCalls = calls.filter((c) => c.url.startsWith('https://prod.toktaken.test'))
      const stagingCalls = calls.filter((c) => c.url.startsWith('https://staging.toktaken.test'))
      assert.deepEqual(
        prodCalls.map((c) => ({ turnIds: c.turnIds, auth: c.auth })),
        [{ turnIds: ids[0], auth: 'Bearer tt_dev_prod_key_123456' }]
      )
      assert.deepEqual(
        stagingCalls.map((c) => ({ turnIds: c.turnIds, auth: c.auth })),
        [
          { turnIds: ids[1], auth: 'Bearer tt_dev_staging_key_987654' }, // failed batch attempt
          { turnIds: ids[1], auth: 'Bearer tt_dev_staging_key_987654' }, // recovered batch attempt
        ]
      )

      // reportTurnSync partial failure only spools the failed upstream.
      calls.length = 0
      stagingDown = true
      const syncResult = await reporter.reportTurnSync(sampleTurn({ turnId: 'multi:sync:3' }))
      assert.equal(syncResult.status, 'spooled')
      assert.equal(await spool.count(), 1)
      const pendingByUpstream = await spool.countPendingByUpstream(['default', 'staging'])
      assert.deepEqual(pendingByUpstream, { default: 0, staging: 1 })

      stagingDown = false
      calls.length = 0
      const recoverSync = await reporter.flush()
      assert.equal(recoverSync.sent, 1)
      assert.equal(recoverSync.remaining, 0)
      assert.equal(calls.length, 1)
      assert.match(calls[0]?.url ?? '', /^https:\/\/staging\.toktaken\.test/)

      // Selective enqueue/flush to staging only, then disable & remove staging cleanly.
      calls.length = 0
      await reporter.enqueueTurns([sampleTurn({ turnId: 'multi:only-staging:4' })], {
        targetUpstreams: ['staging'],
      })
      const stagingOnlyFlush = await reporter.flush({ upstream: 'staging' })
      assert.equal(stagingOnlyFlush.sent, 1)
      assert.equal(stagingOnlyFlush.remaining, 0)
      assert.equal(calls.length, 1)
      assert.match(calls[0]?.url ?? '', /^https:\/\/staging\.toktaken\.test/)

      await updateUpstreamConfig('staging', { enabled: false }, paths)
      const afterDisable = await loadReporterConfig({ paths, env: {} })
      assert.equal(afterDisable.upstreams.find((u) => u.name === 'staging')?.enabled, false)

      const removed = await removeUpstreamConfig('staging', paths)
      assert.equal(removed.removed, true)
      const afterRemove = await loadReporterConfig({ paths, env: {} })
      assert.equal(afterRemove.upstreams.length, 1)
      assert.equal(afterRemove.upstreams[0]?.name, 'default')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('flushes multi-turn spool chunks via /api/v1/ingest/turns/batch and isolates a single 422 bad turn via bisection', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-batch-flush-'))
    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })

      await updateStoredConfig(
        { apiUrl: 'http://127.0.0.1:3333', deviceKey: 'tt_dev_batch_key_123456' },
        paths
      )
      const config = await loadReporterConfig({ paths, env: {} })
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const logger = createReporterLogger({ logFile: paths.logFile })

      // 1. Happy-path multi-turn batch flush (2 accepted + 1 duplicate in a single batch HTTP POST)
      const recordedEndpoints: string[] = []
      const expected = await expectedIds(paths)
      let poisonedTurnId: string | null = null

      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        recordedEndpoints.push(url)

        if (url.endsWith('/api/v1/ingest/turns/batch')) {
          const body = JSON.parse(String(init?.body)) as { turns: TelemetryTurnIngestInput[] }
          if (poisonedTurnId && body.turns.some((t) => t.turnId === poisonedTurnId)) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 'E_INVALID_TELEMETRY_PAYLOAD',
                  message: `Invalid turn ${poisonedTurnId}`,
                },
              }),
              { status: 422 }
            )
          }

          const results = body.turns.map((t) => {
            const duplicate = t.turnId === expected('batch:3:dup')
            return {
              turnId: t.turnId,
              sessionId: t.sessionId,
              deviceId: 'dev_batch',
              acceptedRequests: duplicate ? 0 : t.requests.length,
              duplicate,
              driver: 'postgres',
            }
          })
          return new Response(
            JSON.stringify({
              data: {
                totalTurns: body.turns.length,
                acceptedTurns: results.filter((r) => !r.duplicate).length,
                duplicateTurns: results.filter((r) => r.duplicate).length,
                acceptedRequests: results.reduce((s, r) => s + r.acceptedRequests, 0),
                driver: 'postgres',
                results,
              },
            }),
            { status: 201 }
          )
        }

        const single = JSON.parse(String(init?.body)) as TelemetryTurnIngestInput
        if (poisonedTurnId && single.turnId === poisonedTurnId) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'E_INVALID_TELEMETRY_PAYLOAD',
                message: `Invalid turn ${poisonedTurnId}`,
              },
            }),
            { status: 422 }
          )
        }

        return new Response(
          JSON.stringify({
            data: {
              turnId: single.turnId,
              sessionId: single.sessionId,
              deviceId: 'dev_batch',
              acceptedRequests: single.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      const reporter = new TelemetryReporter({
        config,
        spool,
        logger,
        fetchImpl: mockFetch,
      })

      await reporter.enqueueTurns([
        sampleTurn({ turnId: 'batch:ok:1' }),
        sampleTurn({ turnId: 'batch:ok:2' }),
        sampleTurn({ turnId: 'batch:3:dup' }),
      ])

      const batchSummary = await reporter.flush()
      assert.equal(batchSummary.sent, 2)
      assert.equal(batchSummary.duplicates, 1)
      assert.equal(batchSummary.dropped, 0)
      assert.equal(batchSummary.remaining, 0)
      assert.deepEqual(recordedEndpoints, ['http://127.0.0.1:3333/api/v1/ingest/turns/batch'])

      // The rejected batch splits into two turns and one turn. Only split the pair if rejected.
      recordedEndpoints.length = 0
      poisonedTurnId = expected('batch:bad:2')

      await reporter.enqueueTurns([
        sampleTurn({ turnId: 'batch:good:1' }),
        sampleTurn({ turnId: 'batch:bad:2' }),
        sampleTurn({ turnId: 'batch:good:3' }),
      ])

      const isolatedSummary = await reporter.flush()
      assert.equal(isolatedSummary.sent, 2)
      assert.equal(isolatedSummary.dropped, 1)
      assert.equal(isolatedSummary.deferred, 0)
      assert.equal(isolatedSummary.remaining, 0)
      assert.deepEqual(recordedEndpoints.slice(0, 2), [
        'http://127.0.0.1:3333/api/v1/ingest/turns/batch',
        'http://127.0.0.1:3333/api/v1/ingest/turns/batch',
      ])
      assert.ok([3, 5].includes(recordedEndpoints.length))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('TokTakenDeviceAuthClient calls /api/v1/device-auth/poll with reporter user-agent', async () => {
    const recorded: Array<{ url: string; ua: string | null; body: unknown }> = []
    const client = new TokTakenDeviceAuthClient({
      apiUrl: 'https://api.toktaken.test/',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        const headers = new Headers(init?.headers)
        recorded.push({
          url,
          ua: headers.get('user-agent'),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return new Response(
          JSON.stringify({
            data: {
              status: 'pending',
              expiresAt: '2026-12-28T10:00:00.000Z',
              pollIntervalMs: 2000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },
    })

    const res = await client.pollSession({
      pollToken: 'tt_poll_1234567890abcdef1234567890',
      codeVerifier: 'verifier_1234567890abcdef1234567890abcdef',
    })

    assert.deepEqual(res, {
      status: 'pending',
      expiresAt: '2026-12-28T10:00:00.000Z',
      pollIntervalMs: 2000,
    })
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]?.url, 'https://api.toktaken.test/api/v1/device-auth/poll')
    assert.equal(recorded[0]?.ua, `toktaken-harness-reporter/${REPORTER_VERSION}`)
  })

  it('TokTakenIngestClient sends dynamic client version headers on ingest and fetches CLI version info', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = []
    const client = new TokTakenIngestClient({
      apiUrl: 'https://api.toktaken.test',
      deviceKey: 'tt_dev_testkey1234567890',
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = Object.fromEntries(
          Object.entries((init?.headers as Record<string, string> | undefined) ?? {}).map(
            ([k, v]) => [k.toLowerCase(), v]
          )
        )
        requests.push({ url, headers })

        if (url.includes('/api/v1/cli/version')) {
          return new Response(
            JSON.stringify({
              data: {
                packageName: '@toktaken/harness-cli',
                latestVersion: '0.3.0',
                minSupportedVersion: '0.2.0',
                upgradeCommand: 'npm i -g @toktaken/harness-cli@latest',
                releaseNotesUrl: 'https://github.com/Hanmo123/TokTaken/releases',
                message: null,
                currentVersion: '0.2.0',
                updateAvailable: true,
                updateRequired: false,
                checkedAt: '2026-12-28T12:00:00.000Z',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }

        return new Response(
          JSON.stringify({
            data: {
              turnId: JSON.parse(String(init?.body)).turnId,
              sessionId: JSON.parse(String(init?.body)).sessionId,
              deviceId: 'dev_1',
              acceptedRequests: 1,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        )
      },
    })

    await client.ingestTurn(encode(sampleTurn({ sessionId: 'sess-ver-1', turnId: 'turn-ver-1' })))
    const versionInfo = await client.fetchCliVersion()

    assert.equal(requests.length, 2)
    assert.equal(requests[0]?.headers['user-agent'], `toktaken-harness-reporter/${REPORTER_VERSION}`)
    assert.equal(requests[0]?.headers['x-toktaken-client-version'], REPORTER_VERSION)
    assert.equal(
      requests[1]?.url,
      `https://api.toktaken.test/api/v1/cli/version?current=${REPORTER_VERSION}`
    )
    assert.equal(requests[1]?.headers['x-toktaken-client-version'], REPORTER_VERSION)
    assert.equal(versionInfo.latestVersion, '0.3.0')
    assert.equal(versionInfo.updateAvailable, true)
    assert.equal(versionInfo.updateRequired, false)
  })

  it('formats, extracts, and evaluates Harness plugin version markers', () => {
    const shHeader = formatShellPluginVersionHeader('v0.2.0')
    assert.equal(shHeader, '# toktaken-plugin-version: 0.2.0')
    assert.equal(extractPluginVersionFromContent(`#!/usr/bin/env sh\n${shHeader}\necho hi\n`), '0.2.0')

    const jsHeader = formatJsPluginVersionHeader('0.3.1')
    assert.equal(jsHeader, '// toktaken-plugin-version: 0.3.1')
    assert.equal(extractPluginVersionFromContent(`// marker\n${jsHeader}\nexport default {}\n`), '0.3.1')
    assert.equal(extractPluginVersionFromContent('#!/usr/bin/env sh\n# legacy script\n'), null)

    const current = evaluatePluginVersionStatus('0.2.0', '0.2.0')
    assert.equal(current.pluginUpdateAvailable, false)
    assert.equal(formatPluginVersionDetail(current), 'pluginVersion=v0.2.0')

    const outdated = evaluatePluginVersionStatus('0.1.0', '0.2.0')
    assert.equal(outdated.pluginUpdateAvailable, true)
    assert.equal(formatPluginVersionDetail(outdated), 'pluginVersion=v0.1.0 (outdated, bundled v0.2.0)')

    const legacy = evaluatePluginVersionStatus(null, '0.2.0')
    assert.equal(legacy.pluginUpdateAvailable, true)
    assert.equal(legacy.installedPluginVersion, null)
    assert.equal(formatPluginVersionDetail(legacy), 'pluginVersion=unknown (outdated, bundled v0.2.0)')
  })

  it('emits accurate enqueueTurns and multi-chunk flush progress callbacks', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-progress-test-'))
    try {
      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
          TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        },
      })
      await updateStoredConfig(
        { apiUrl: 'http://127.0.0.1:3333', deviceKey: 'tt_dev_progress_key_123456' },
        paths
      )
      const config = await loadReporterConfig({ paths, env: {} })
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })

      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { turns: TelemetryTurnIngestInput[] }
        return new Response(
          JSON.stringify({
            data: {
              totalTurns: body.turns.length,
              acceptedTurns: body.turns.length,
              duplicateTurns: 0,
              acceptedRequests: body.turns.length,
              driver: 'postgres',
              results: body.turns.map((turn) => ({
                turnId: turn.turnId,
                sessionId: turn.sessionId,
                deviceId: 'dev_progress',
                acceptedRequests: turn.requests.length,
                duplicate: false,
                driver: 'postgres',
              })),
            },
          }),
          { status: 201 }
        )
      }

      const reporter = new TelemetryReporter({
        config,
        spool,
        logger: createReporterLogger({ logFile: paths.logFile }),
        fetchImpl: mockFetch,
      })

      const turns = Array.from({ length: 55 }, (_, idx) =>
        sampleTurn({ turnId: `progress:t:${idx}` })
      )

      const enqueueSteps: Array<{ completed: number; total: number }> = []
      await reporter.enqueueTurns(turns, {
        onProgress: (step) => enqueueSteps.push(step),
      })
      assert.equal(enqueueSteps[0]?.completed, 0)
      assert.equal(enqueueSteps[0]?.total, 55)
      assert.equal(enqueueSteps.at(-1)?.completed, 55)
      assert.equal(enqueueSteps.at(-1)?.total, 55)

      const flushSteps: FlushProgress[] = []
      const summary = await reporter.flush({
        onProgress: (step) => flushSteps.push(step),
      })
      assert.equal(summary.sent, 55)
      assert.equal(summary.remaining, 0)
      assert.deepEqual(
        flushSteps.map((s) => ({
          completed: s.completed,
          total: s.total,
          remaining: s.remaining,
        })),
        [
          { completed: 0, total: 55, remaining: 55 },
          { completed: 50, total: 55, remaining: 5 },
          { completed: 55, total: 55, remaining: 0 },
        ]
      )
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('retains >500 sessions per harness in FileCursorStore without eviction and refreshes across instances', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cursor-scale-test-'))
    try {
      assert.ok(DEFAULT_MAX_SESSIONS_PER_HARNESS >= 50_000)
      const cursorDir = path.join(tmpDir, 'cursors')
      const storeA = new FileCursorStore(cursorDir)
      const storeB = new FileCursorStore(cursorDir)

      // Seed 750 sessions (exceeding the legacy 500 cap that caused codex/opencode re-scan loops).
      const batch = Array.from({ length: 750 }, (_, idx) => ({
        sessionId: `sess-${String(idx).padStart(4, '0')}`,
        lastStepIndex: idx + 1,
        updatedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, idx)).toISOString(),
      }))
      await storeA.setSessions('codex', batch)

      // Every session from oldest to newest must still be present.
      assert.equal((await storeA.getSession('codex', 'sess-0000'))?.lastStepIndex, 1)
      assert.equal((await storeA.getSession('codex', 'sess-0500'))?.lastStepIndex, 501)
      assert.equal((await storeA.getSession('codex', 'sess-0749'))?.lastStepIndex, 750)

      // External process write via storeB must be visible immediately through storeA's stat-validated cache.
      await storeB.setSessions('codex', [
        {
          sessionId: 'sess-0750',
          lastStepIndex: 99,
          updatedAt: new Date(Date.UTC(2026, 11, 2)).toISOString(),
        },
      ])
      assert.equal((await storeA.getSession('codex', 'sess-0750'))?.lastStepIndex, 99)

      // Explicit custom cap still prunes oldest entries deterministically.
      const cappedStore = new FileCursorStore(path.join(tmpDir, 'capped-cursors'), {
        maxSessionsPerHarness: 3,
      })
      await cappedStore.setSessions('pi', [
        { sessionId: 'old-1', lastStepIndex: 1, updatedAt: '2026-12-01T00:00:00.000Z' },
        { sessionId: 'old-2', lastStepIndex: 1, updatedAt: '2026-12-02T00:00:00.000Z' },
        { sessionId: 'new-3', lastStepIndex: 1, updatedAt: '2026-12-03T00:00:00.000Z' },
        { sessionId: 'new-4', lastStepIndex: 1, updatedAt: '2026-12-04T00:00:00.000Z' },
      ])
      assert.equal(await cappedStore.getSession('pi', 'old-1'), null)
      assert.equal((await cappedStore.getSession('pi', 'new-4'))?.lastStepIndex, 1)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('retains >1000 turns via DiskSpoolStore.enqueueBatch without eviction and deduplicates within batch', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-spool-scale-test-'))
    try {
      assert.ok(DEFAULT_MAX_SPOOL_FILES >= 50_000)
      const spool = new DiskSpoolStore({
        spoolDir: path.join(tmpDir, 'spool'),
        deadLetterDir: path.join(tmpDir, 'dead-letter'),
      })

      const turns = Array.from({ length: 1_200 }, (_, idx) =>
        sampleTurn({
          sessionId: `sess-${Math.floor(idx / 2)}`,
          turnId: `sess-${Math.floor(idx / 2)}:t:${idx}`,
        })
      )
      // Include a duplicate inside the same batch to verify intra-batch deduplication.
      const withDup = [...turns, turns[0]!, turns[1_199]!]
      await spool.enqueueBatch(withDup.map((t) => encode(t)), { upstreamId: 'a'.repeat(32), targetUpstreams: ['default'] })
      assert.equal(await spool.count(), 1_200)

      // A second upstream has an independent identity, payload and file.
      await spool.enqueueBatch([encode(turns[0]!, Buffer.alloc(32, 1))], { upstreamId: 'b'.repeat(32), targetUpstreams: ['staging'] })
      assert.equal(await spool.count(), 1_201)
      const pending = await spool.countPendingByUpstream(['default', 'staging'])
      assert.deepEqual(pending, { default: 1_200, staging: 1 })
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

it('splits by UTF-8 body bytes and bisects a 413 without replaying accepted turns', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-size-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const config = await loadReporterConfig({
    paths,
    env: { TOKTAKEN_API_URL: 'http://127.0.0.1:9', TOKTAKEN_DEVICE_KEY: 'tt_dev_synthetic_key' },
  })
  const seen: string[] = []
  const sizes: number[] = []
  const lengths: number[] = []
  const reporter = new TelemetryReporter({
    config,
    spool: new DiskSpoolStore(paths),
    logger: createReporterLogger({ logFile: paths.logFile }),
    fetchImpl: async (_, init) => {
      const raw = String(init?.body)
      const body = JSON.parse(raw)
      if (body.labels) return Response.json({ data: body })
      const turns: TelemetryTurnIngestInput[] = body.turns ?? [body]
      sizes.push(turns.length)
      lengths.push(Buffer.byteLength(raw))
      if (turns.length > 2) return new Response('too large', { status: 413 })
      const results = turns.map(({ turnId, sessionId, requests }) => {
        seen.push(turnId)
        return {
          turnId,
          sessionId,
          deviceId: 'test',
          duplicate: false,
          driver: 'postgres',
          acceptedRequests: requests.length,
        }
      })
      return Response.json({
        data: body.turns
          ? { results, totalTurns: turns.length, acceptedTurns: turns.length, duplicateTurns: 0 }
          : results[0],
      })
    },
  })
  await reporter.enqueueTurns(
    Array.from({ length: 8 }, (_, i) => sampleTurn({ turnId: 'small' + i }))
  )
  assert.equal((await reporter.flush()).sent, 8)
  assert.deepEqual(sizes, [8, 4, 2, 2, 4, 2, 2])
  assert.equal(new Set(seen).size, 8)
  lengths.length = 0
  const requests = Array.from({ length: 320 }, (_, i) => ({
    ...sampleTurn().requests[0]!,
    requestId: 'id' + i,
    sequence: i,
    model: '模'.repeat(120),
  }))
  await reporter.enqueueTurns(
    Array.from({ length: 4 }, (_, i) => sampleTurn({ turnId: 'large' + i, requests }))
  )
  const summary = await reporter.flush()
  assert.equal(summary.sent, 4)
  assert.equal(summary.remaining, 0)
  assert.ok(lengths.every((n) => n <= 512 * 1024))
  assert.equal(new Set(seen).size, 12)
})

it('retains the whole turn across repeated 413s', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-prefix-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const config = await loadReporterConfig({
    paths,
    env: { TOKTAKEN_API_URL: 'http://127.0.0.1:9', TOKTAKEN_DEVICE_KEY: 'tt_dev_synthetic_key' },
  })
  const spool = new DiskSpoolStore(paths)
  const requests = Array.from({ length: 501 }, (_, sequence) => ({
    ...sampleTurn().requests[0]!,
    requestId: 'id' + sequence,
    sequence,
  }))
  const turn = sampleTurn({ requests })
  const attempts: number[] = []
  const reporter = new TelemetryReporter({
    config,
    spool,
    logger: createReporterLogger({ logFile: paths.logFile }),
    fetchImpl: async (_, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.labels) return Response.json({ data: body })
      attempts.push(body.requests.length)
      if (attempts.length === 1) return new Response(null, { status: 413 })
      if (attempts.length === 2) return new Response(null, { status: 413 })
      return Response.json({
        data: {
          sessionId: body.sessionId,
          turnId: body.turnId,
          acceptedRequests: body.requests.length,
          duplicate: false,
          driver: 'postgres',
          deviceId: 'device',
        },
      })
    },
  })
  assert.equal((await reporter.reportTurnSync(turn)).status, 'spooled')
  assert.equal((await spool.list())[0]?.payload.requests.length, 501)
  const deferred = await reporter.flush()
  assert.equal(deferred.deferred, 1)
  assert.equal(deferred.remaining, 1)
  assert.equal(deferred.dropped, 0)
  assert.equal((await reporter.flush()).sent, 1)
  assert.equal(await spool.count(), 0)
  assert.deepEqual(attempts, [501, 501, 501])
})
