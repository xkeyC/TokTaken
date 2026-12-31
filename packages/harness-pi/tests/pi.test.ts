import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { TelemetryRealtimeIngestInput } from '@toktaken/shared'
import {
  FileCursorStore, loadReporterConfig, upstreamMaskKey, transformTurnToV2,
  RelayServer,
  resolveReporterPaths,
  sanitizeTurnPayload,
  updateStoredConfig,
  type ReporterLogger,
  type ResolvedReporterConfig,
} from '@toktaken/harness-core'
import {
  createPiAdapter,
  extractTurnsFromPiSession,
  mapPiUsage,
  normalizePiModelAndProvider,
  parsePiSessionContent,
  PI_EXTENSION_MARKER,
} from '../src/index.js'

const noopLogger: ReporterLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const dummyConfig: ResolvedReporterConfig = {
  apiUrl: 'http://127.0.0.1:3333',
  deviceKey: 'tt_dev_test',
  upstreams: [
    {
      name: 'default',
      apiUrl: 'http://127.0.0.1:3333',
      deviceKey: 'tt_dev_test',
      enabled: true,
      timeoutMs: 3000,
      source: 'default',
      primary: true,
    },
  ],
  disabled: false,
  debug: false,
  timeoutMs: 3000,
  harnessOptions: {},
  sources: { apiUrl: 'default', deviceKey: 'file', upstreams: 'default' },
}

describe('@toktaken/harness-pi', () => {
  it('maps Pi usage preserving exclusive input, reasoning subset, and cache write tiers', () => {
    const mapped = mapPiUsage({
      input: 9267,
      output: 168,
      cacheRead: 1024,
      cacheWrite: 1500,
      cacheWrite1h: 500,
      reasoning: 76,
      totalTokens: 11959,
    })
    assert.deepEqual(mapped, {
      inputTokens: 9267,
      outputTokens: 168,
      cacheReadTokens: 1024,
      cacheWriteTokens: 1500,
      cacheWriteTiers: [
        { ttlSeconds: 300, tokens: 1000 },
        { ttlSeconds: 3600, tokens: 500 },
      ],
      reasoningTokens: 76,
    })
  })

  it('normalizes Pi provider aliases and routing suffixes', () => {
    const deepseek = normalizePiModelAndProvider(
      'deepseek-v4.1-flash::only=DeepSeek,nofallback',
      'deepseek',
      'off'
    )
    assert.equal(deepseek.model, 'deepseek-v4.1-flash')
    assert.equal(deepseek.provider, 'deepseek')
    assert.equal(deepseek.reasoningEffort, 'none')
    assert.equal(deepseek.modelRoute, 'only=DeepSeek,nofallback')

    const kimi = normalizePiModelAndProvider('k3', 'kimi-coding', 'xhigh')
    assert.equal(kimi.model, 'k3')
    assert.equal(kimi.provider, 'moonshot')
    assert.equal(kimi.rawProvider, 'kimi-coding')
    assert.equal(kimi.reasoningEffort, 'xhigh')

    const fastOpenai = normalizePiModelAndProvider('gpt-6.1-sol', 'openai-fast', 'high')
    assert.equal(fastOpenai.provider, 'openai')
    assert.equal(fastOpenai.rawProvider, 'openai-fast')
  })

  it('extracts multi-request turns, compaction usage, and exact/fallback durations', () => {
    const raw = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi-sess-1',
        timestamp: '2026-10-14T15:23:21.000Z',
        cwd: '/tmp/pi-workspace',
      }),
      JSON.stringify({
        type: 'thinking_level_change',
        id: 'th-1',
        timestamp: '2026-10-14T15:23:22.000Z',
        thinkingLevel: 'max',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        timestamp: '2026-10-14T15:23:50.000Z',
        message: { role: 'user', content: 'Inspect repo', timestamp: 1791991430000 },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        parentId: 'u-1',
        timestamp: '2026-10-14T15:23:58.660Z',
        message: {
          role: 'assistant',
          api: 'openai-responses',
          provider: 'openai',
          model: 'gpt-6.1-sol',
          stopReason: 'toolUse',
          timestamp: 1791991430000,
          responseId: 'resp_pi_1',
          durationMs: 8660,
          thinkingLevel: 'low',
          usage: {
            input: 1740,
            output: 44,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            totalTokens: 1784,
          },
        },
      }),
      // Older-style assistant message without durationMs: falls back to entry.timestamp - message.timestamp.
      JSON.stringify({
        type: 'message',
        id: 'a-2',
        parentId: 'a-1',
        timestamp: '2026-10-14T15:24:05.000Z',
        message: {
          role: 'assistant',
          api: 'anthropic-messages',
          provider: 'kimi-coding',
          model: 'k3',
          stopReason: 'stop',
          timestamp: Date.parse('2026-10-14T15:24:00.000Z'),
          usage: {
            input: 3000,
            output: 200,
            cacheRead: 1024,
            cacheWrite: 0,
            reasoning: 80,
            totalTokens: 4224,
          },
        },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'cmp-1',
        parentId: 'a-2',
        timestamp: '2026-10-14T15:24:10.000Z',
        model: 'k3',
        provider: 'kimi-coding',
        usage: {
          input: 5000,
          output: 300,
          cacheRead: 2000,
          cacheWrite: 0,
          reasoning: 50,
          totalTokens: 7300,
        },
      }),
    ].join('\n')

    const extracted = extractTurnsFromPiSession(parsePiSessionContent(raw))
    assert.equal(extracted.turns.length, 1)
    const turn = extracted.turns[0]!
    assert.equal(turn.harness, 'pi')
    assert.equal(turn.sessionId, 'pi-sess-1')
    assert.equal(turn.turnId, 'pi-sess-1:u-1')
    assert.equal(turn.status, 'completed')
    assert.equal(turn.requests.length, 3)

    assert.equal(turn.requests[0]?.durationMs, 8660)
    assert.equal(turn.requests[0]?.stopReason, 'tool_use')
    assert.equal(turn.requests[0]?.reasoningEffort, 'low')

    assert.equal(turn.requests[1]?.durationMs, 5000)
    assert.equal(turn.requests[1]?.stopReason, 'end_turn')
    assert.equal(turn.requests[1]?.provider, 'moonshot')
    assert.equal(turn.requests[1]?.reasoningEffort, 'max')
    assert.equal(turn.requests[1]?.usage.reasoningTokens, 80)

    assert.equal(turn.requests[2]?.type, 'compact')
    assert.equal(turn.requests[2]?.usage.inputTokens, 5000)
    assert.equal(turn.requests[2]?.usage.cacheReadTokens, 2000)
  })

  it('installs/uninstalls auto-discovered Pi extension, handles live hook and offline sync', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-pi-test-'))
    try {
      const agentDir = path.join(tmpDir, '.pi', 'agent')
      const adapter = createPiAdapter({ agentDir, binaryName: null })

      const installRes = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
      })
      assert.equal(installRes.installed, true)
      const extPath = adapter.getExtensionPath()
      assert.ok(existsSync(extPath))
      const extCode = await readFile(extPath, 'utf8')
      assert.ok(extCode.includes(PI_EXTENSION_MARKER))

      const status = await adapter.getStatus()
      assert.equal(status.installed, true)
      assert.equal(status.detected, true)

      const sessionsDir = path.join(agentDir, 'sessions', '--tmp-demo--')
      await mkdir(sessionsDir, { recursive: true })
      const sessionFile = path.join(sessionsDir, '2026-12-27T01-00-00-000Z_pi-live-1.jsonl')
      await writeFile(
        sessionFile,
        [
          JSON.stringify({
            type: 'session',
            version: 3,
            id: 'pi-live-1',
            timestamp: '2026-12-27T01:00:00.000Z',
            cwd: '/tmp/demo',
          }),
          JSON.stringify({
            type: 'message',
            id: 'u-live',
            timestamp: '2026-12-27T01:00:01.000Z',
            message: { role: 'user', content: 'hi', timestamp: Date.parse('2026-12-27T01:00:01.000Z') },
          }),
          JSON.stringify({
            type: 'message',
            id: 'a-live',
            timestamp: '2026-12-27T01:00:04.000Z',
            message: {
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-6.1-sol',
              stopReason: 'stop',
              timestamp: Date.parse('2026-12-27T01:00:01.200Z'),
              durationMs: 2800,
              usage: { input: 100, output: 30, cacheRead: 200, cacheWrite: 0, reasoning: 10, totalTokens: 330 },
            },
          }),
        ].join('\n'),
        'utf8'
      )

      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))
      const hookOut = await adapter.handleHook({
        event: 'agent_end',
        rawStdin: JSON.stringify({
          event: 'agent_end',
          sessionId: 'pi-live-1',
          sessionFile,
          cwd: '/tmp/demo',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        logger: noopLogger,
        now: new Date('2026-12-27T01:00:05.000Z'),
      })
      assert.deepEqual(hookOut.stdoutJson, {})
      assert.equal(hookOut.turns.length, 1)
      assert.equal(hookOut.turns[0]?.harness, 'pi')
      assert.equal(hookOut.turns[0]?.requests[0]?.usage.inputTokens, 100)
      assert.equal(hookOut.turns[0]?.requests[0]?.usage.cacheReadTokens, 200)
      await cursorStore.setSessions(adapter.id, hookOut.cursorUpdates!)

      // Offline sync skips already reported turns unless includeReported=true.
      const syncEmpty = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(syncEmpty.scannedSessions, 1)
      assert.equal(syncEmpty.turns.length, 0)

      const syncAll = await adapter.collectTurns({ includeReported: true }, { cursorStore, logger: noopLogger })
      assert.equal(syncAll.turns.length, 1)

      const uninstallRes = await adapter.uninstall()
      assert.equal(uninstallRes.removed, true)
      assert.equal(existsSync(extPath), false)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('skips copied ancestor turns from parentSession on forked sessions while inheriting thinking/model state', () => {
    const lines = parsePiSessionContent(
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi-fork-child',
          timestamp: '2026-12-27T02:00:00.000Z',
          cwd: '/tmp/fork-demo',
          parentSession: '/tmp/pi-parent.jsonl',
        }),
        JSON.stringify({
          type: 'thinking_level_change',
          id: 't-ancestor',
          timestamp: '2026-12-27T01:00:00.000Z',
          thinkingLevel: 'high',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-ancestor',
          timestamp: '2026-12-27T01:00:01.000Z',
          message: { role: 'user', timestamp: Date.parse('2026-12-27T01:00:01.000Z') },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-ancestor',
          timestamp: '2026-12-27T01:00:05.000Z',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-6-astra',
            stopReason: 'stop',
            durationMs: 4000,
            timestamp: Date.parse('2026-12-27T01:00:01.000Z'),
            usage: { input: 999, output: 111, cacheRead: 0, cacheWrite: 0, totalTokens: 1110 },
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-child',
          timestamp: '2026-12-27T02:01:00.000Z',
          message: { role: 'user', timestamp: Date.parse('2026-12-27T02:01:00.000Z') },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-child',
          timestamp: '2026-12-27T02:01:03.000Z',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-6-astra',
            stopReason: 'stop',
            durationMs: 3000,
            timestamp: Date.parse('2026-12-27T02:01:00.000Z'),
            usage: { input: 50, output: 25, cacheRead: 100, cacheWrite: 0, totalTokens: 175 },
          },
        }),
      ].join('\n')
    )

    const result = extractTurnsFromPiSession(lines, { finalizeLastTurn: true })
    assert.equal(result.turns.length, 1)
    assert.equal(result.turns[0]?.turnId, 'pi-fork-child:u-child')
    assert.equal(result.turns[0]?.requests[0]?.usage.inputTokens, 50)
    assert.equal(result.turns[0]?.requests[0]?.reasoningEffort, 'high')
  })

  it('streams coalesced message_end pulses directly over node:net to RelayServer with zero subprocess spawns', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-pi-rt-ext-'))
    const prevConfigDir = process.env.TOKTAKEN_CONFIG_DIR
    const prevStateDir = process.env.TOKTAKEN_STATE_DIR
    const prevCoalesce = process.env.TOKTAKEN_PLUGIN_COALESCE_MS
    let relay: RelayServer | null = null

    try {
      const stateDir = path.join(tmpDir, 'state')
      const configDir = path.join(tmpDir, 'config')
      process.env.TOKTAKEN_CONFIG_DIR = configDir
      process.env.TOKTAKEN_STATE_DIR = stateDir
      process.env.TOKTAKEN_PLUGIN_COALESCE_MS = '30'

      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: configDir,
          TOKTAKEN_STATE_DIR: stateDir,
        },
      })
      await updateStoredConfig(
        { apiUrl: 'http://127.0.0.1:9', deviceKey: 'tt_dev_pi_rt_key' },
        paths
      )

      const receivedBatches: TelemetryRealtimeIngestInput[] = []
      relay = new RelayServer({
        paths,
        env: {
          TOKTAKEN_CONFIG_DIR: configDir,
          TOKTAKEN_STATE_DIR: stateDir,
        },
        coalesceMs: 30,
        fetchImpl: async (_url, init) => {
          receivedBatches.push(JSON.parse(String(init?.body)) as TelemetryRealtimeIngestInput)
          return new Response(null, { status: 204 })
        },
      })
      await relay.start()

      // Install Pi extension pointing at a nonexistent CLI so zero subprocess spawns can occur.
      const agentDir = path.join(tmpDir, '.pi', 'agent')
      const adapter = createPiAdapter({ agentDir, binaryName: null })
      const installRes = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'nonexistent-cli.js'),
      })

      const mod = (await import(
        `${pathToFileURL(installRes.targetPath).href}?t=${Date.now()}`
      )) as { default: (pi: { on: (event: string, fn: (e: unknown, c: unknown) => void) => void }) => void }

      const handlers = new Map<string, (e: unknown, c: unknown) => void>()
      mod.default({
        on(event, fn) {
          handlers.set(event, fn)
        },
      })
      assert.ok(handlers.has('message_end'))

      const onMessageEnd = handlers.get('message_end')!
      const ctx = {
        cwd: '/tmp/pi-realtime-repo',
        sessionManager: {
          getSessionId: () => 'pi-rt-sess-1',
        },
      }

      // Neither event IDs nor wall time can stand in for a missing historical response ID.
      onMessageEnd({ id: 'not-an-entry', message: { role: 'assistant', usage: { input: 9 } } }, ctx)
      onMessageEnd({ message: { role: 'assistant', responseId: 'no-session', usage: { input: 9 } } }, {})
      // User message ignored; duplicate assistant responseId coalesced (latest wins).
      onMessageEnd({ message: { role: 'user', usage: { input: 50, output: 10 } } }, ctx)
      onMessageEnd(
        {
          id: 'ev_1',
          message: {
            role: 'assistant',
            responseId: 'resp_pi_rt_1',
            model: 'deepseek-v4.1-flash::only=DeepSeek',
            timestamp: 1791991430000,
            usage: { input: 500, output: 40, cacheRead: 1000, cacheWrite: 0 },
          },
        },
        ctx
      )
      const message = {
        role: 'assistant',
        responseId: 'resp_pi_rt_1',
        model: 'deepseek-v4.1-flash::only=DeepSeek',
        timestamp: 1791991431000,
        usage: { input: 500, output: 95, cacheRead: 1000, cacheWrite: 200 },
      }
      onMessageEnd({ id: 'ev_2', message }, ctx)

      const deadline = Date.now() + 2_500
      while (receivedBatches.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.equal(receivedBatches.length, 1)
      assert.equal(receivedBatches[0]?.harness, 'pi')
      const profile = (await loadReporterConfig({ paths, env: {} })).upstreams[0]!
      const history = extractTurnsFromPiSession(parsePiSessionContent([
        { type: 'session', id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd },
        { type: 'message', id: 'entry', message },
      ].map(row => JSON.stringify(row)).join('\n')), { finalizeLastTurn: true })
      const wire = transformTurnToV2(history.turns[0]!, await upstreamMaskKey(profile))
      assert.ok(wire.ok)
      assert.equal(receivedBatches[0]?.identityVersion, 2)
      assert.equal(receivedBatches[0]?.projectKey, undefined)
      assert.equal(receivedBatches[0]?.projectId, wire.payload.projectId)
      assert.deepEqual(receivedBatches[0]?.requests, [
        {
          requestId: wire.payload.requests[0]!.requestId,
          model: 'deepseek-v4.1-flash',
          inputTokens: 500,
          outputTokens: 95,
          cacheReadTokens: 1000,
          cacheWriteTokens: 200,
          occurredAt: 1791991431000,
        },
      ])
    } finally {
      if (prevConfigDir === undefined) delete process.env.TOKTAKEN_CONFIG_DIR
      else process.env.TOKTAKEN_CONFIG_DIR = prevConfigDir
      if (prevStateDir === undefined) delete process.env.TOKTAKEN_STATE_DIR
      else process.env.TOKTAKEN_STATE_DIR = prevStateDir
      if (prevCoalesce === undefined) delete process.env.TOKTAKEN_PLUGIN_COALESCE_MS
      else process.env.TOKTAKEN_PLUGIN_COALESCE_MS = prevCoalesce
      await relay?.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('detects Pi extension version mismatches', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-pi-ver-'))
    try {
      const agentDir = path.join(tmpDir, '.pi', 'agent')
      const adapter = createPiAdapter({ agentDir, binaryName: null })

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
        pluginVersion: '0.1.9',
      })
      const outdated = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(outdated.installed, true)
      assert.equal(outdated.installedPluginVersion, '0.1.9')
      assert.equal(outdated.pluginUpdateAvailable, true)

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
        pluginVersion: '0.2.0',
      })
      const current = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(current.installedPluginVersion, '0.2.0')
      assert.equal(current.pluginUpdateAvailable, false)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('preserves long shared-prefix remote responseIds without colliding or hanging during sanitization', () => {
    const sharedPrefix = 'prc1.' + 'eyJyZW1vdGUiOiJyYzEu'.repeat(10)
    const raw = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: '01a17272-2d11-724b-a6cb-fcf137f5a96a',
        timestamp: '2026-10-25T09:44:07.697Z',
        cwd: '/tmp/pi-remote',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        timestamp: '2026-10-25T09:44:10.000Z',
        message: { role: 'user', content: 'Run long remote turn', timestamp: 1792921450000 },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        timestamp: '2026-10-25T09:44:12.000Z',
        message: {
          role: 'assistant',
          provider: 'remote-claudecode',
          model: 'claude-opus-4-6',
          stopReason: 'toolUse',
          timestamp: 1792921450000,
          responseId: `${sharedPrefix}unique-step-1`,
          usage: { input: 1000, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 1120 },
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-2',
        timestamp: '2026-10-25T09:44:15.000Z',
        message: {
          role: 'assistant',
          provider: 'remote-claudecode',
          model: 'claude-opus-4-6',
          stopReason: 'stop',
          timestamp: 1792921452000,
          responseId: `${sharedPrefix}unique-step-2`,
          usage: { input: 1500, output: 200, cacheRead: 500, cacheWrite: 0, totalTokens: 2200 },
        },
      }),
    ].join('\n')

    const extracted = extractTurnsFromPiSession(parsePiSessionContent(raw))
    assert.equal(extracted.turns.length, 1)
    const turn = extracted.turns[0]!
    assert.equal(turn.requests.length, 2)
    assert.notEqual(turn.requests[0]?.requestId, turn.requests[1]?.requestId)
    assert.equal(turn.requests[0]?.requestId, turn.sessionId + ':' + sharedPrefix + 'unique-step-1')
    assert.equal(turn.requests[1]?.requestId, turn.sessionId + ':' + sharedPrefix + 'unique-step-2')
    const wire = transformTurnToV2(turn, Buffer.alloc(32))
    assert.ok(wire.ok)
    assert.notEqual(wire.payload.requests[0]?.requestId, wire.payload.requests[1]?.requestId)
    const sanitized = sanitizeTurnPayload(turn)
    assert.equal(sanitized.requests.length, 2)
    assert.equal(sanitized.requests[0]?.requestId, turn.requests[0]?.requestId)
    assert.equal(sanitized.requests[1]?.requestId, turn.requests[1]?.requestId)
  })
})

it('unions Pi toolResult durations during a question without spanning prompts', () => {
  const t = Date.parse('2026-01-01T00:00:00Z')
  const line = (time: number, message: object) =>
    JSON.stringify({
      type: 'message',
      id: String(time),
      timestamp: new Date(t + time).toISOString(),
      message,
    })
  const calls = ['bash', 'read', 'edit', 'ask_user'].map((name) => ({
    type: 'toolCall',
    id: name,
    name,
  }))
  const lines = [
    line(0, { role: 'user' }),
    line(1000, {
      role: 'assistant',
      content: calls,
      timestamp: t,
      usage: { input: 1 },
      stopReason: 'toolUse',
    }),
    ...calls.map(({ name }) => {
      const durationMs = name === 'ask_user' ? 7200000 : 10000
      return line(1000 + durationMs, {
        role: 'toolResult',
        toolCallId: name,
        toolName: name,
        durationMs,
      })
    }),
    line(7203000, {
      role: 'assistant',
      timestamp: t + 7201000,
      usage: { output: 1 },
      stopReason: 'stop',
    }),
    line(8000000, { role: 'user' }),
    line(8000000, { role: 'assistant', usage: { output: 1 }, stopReason: 'stop' }),
  ]
  const { turns } = extractTurnsFromPiSession(parsePiSessionContent(lines.join('\n')))
  assert.equal(turns.length, 2)
  assert.equal(turns[0]?.durationMs, 13000)
  assert.equal(turns[0]?.durationSource, 'derived')
  assert.equal(turns[1]?.durationSource, 'unknown')
  assert.equal(turns[1]?.requests[0]?.durationMs, 0)
})
