import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { TelemetryRealtimeIngestInput } from '@toktaken/shared'
import {
  FileCursorStore, loadReporterConfig, upstreamMaskKey, transformTurnToV2,
  RelayServer,
  resolveReporterPaths,
  updateStoredConfig,
  type ReporterLogger,
  type ResolvedReporterConfig,
} from '@toktaken/harness-core'
import {
  createOpenCodeAdapter,
  extractTurnsFromOpenCodeSession,
  mapOpenCodeUsage,
  readOpenCodeSessions,
  OPENCODE_PLUGIN_MARKER,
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

describe('@toktaken/harness-opencode', () => {
  it('adds reasoning into canonical outputTokens so reasoningTokens <= outputTokens', () => {
    const mapped = mapOpenCodeUsage({
      input: 2964,
      output: 128,
      reasoning: 215,
      cache: { read: 4352, write: 100 },
    })
    assert.deepEqual(mapped, {
      inputTokens: 2964,
      outputTokens: 343,
      cacheReadTokens: 4352,
      cacheWriteTokens: 100,
      reasoningTokens: 215,
    })
  })

  it('groups OpenCode v2 user/assistant/idle messages into turns with subagent metadata', () => {
    const extracted = extractTurnsFromOpenCodeSession(
      {
        id: 'ses_sub_1',
        parentId: 'ses_parent_1',
        directory: '/tmp/oc-project',
        version: '2.0.18',
        agent: 'general',
        timeIdle: 1790086615000,
      },
      [
        {
          id: 'm_user_1',
          sessionId: 'ses_sub_1',
          type: 'user',
          seq: 1,
          timeCreated: 1790086600000,
        },
        {
          id: 'm_asst_1',
          sessionId: 'ses_sub_1',
          type: 'assistant',
          seq: 2,
          timeCreated: 1790086600200,
          timeCompleted: 1790086605600,
          agent: 'general',
          model: { id: 'kimi-for-coding', providerID: 'kimi-code-plan-cn', variant: 'high' },
          finish: 'tool-calls',
          tokens: { input: 7764, output: 136, reasoning: 16, cache: { read: 512, write: 0 } },
        },
        {
          id: 'm_asst_2',
          sessionId: 'ses_sub_1',
          type: 'assistant',
          seq: 5,
          timeCreated: 1790086606000,
          timeCompleted: 1790086614000,
          agent: 'general',
          model: { id: 'kimi-for-coding', providerID: 'kimi-code-plan-cn', variant: 'high' },
          finish: 'stop',
          tokens: { input: 1000, output: 200, reasoning: 300, cache: { read: 8000, write: 0 } },
        },
        {
          id: 'm_idle_1',
          sessionId: 'ses_sub_1',
          type: 'idle',
          seq: 6,
          timeCreated: 1790086615000,
          outcome: 'succeeded',
        },
      ]
    )

    assert.equal(extracted.turns.length, 1)
    const turn = extracted.turns[0]!
    assert.equal(turn.harness, 'opencode')
    assert.equal(turn.harnessVersion, '2.0.18')
    assert.equal(turn.status, 'completed')
    assert.equal(turn.durationMs, 13_400) // only the two observed requests, no idle tail
    assert.equal(turn.endedAt, new Date(1790086615000).toISOString())
    assert.equal(turn.requests.length, 2)
    assert.equal(turn.requests[0]?.type, 'subagent')
    assert.equal(turn.requests[0]?.subagentRole, 'general')
    assert.equal(turn.requests[0]?.provider, 'moonshot')
    assert.equal(turn.requests[0]?.reasoningEffort, 'high')
    assert.equal(turn.requests[0]?.stopReason, 'tool_use')
    assert.equal(turn.requests[0]?.durationMs, 5400)
    assert.equal(turn.requests[0]?.usage.outputTokens, 152)
    assert.equal(turn.requests[1]?.usage.outputTokens, 500)
    assert.equal(turn.requests[1]?.usage.reasoningTokens, 300)
    assert.equal(turn.requests[1]?.stopReason, 'end_turn')
    assert.equal(turn.tags?.parentSessionId, 'ses_parent_1')
  })

  it('installs/uninstalls JSONC opencode.json plugin, handles SQLite hook and offline sync', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-opencode-test-'))
    try {
      const configDir = path.join(tmpDir, '.config', 'opencode')
      const dataDir = path.join(tmpDir, '.local', 'share', 'opencode')
      await mkdir(configDir, { recursive: true })
      await mkdir(dataDir, { recursive: true })

      // Write real-world OpenCode JSONC config with trailing comma and existing user plugin.
      const configPath = path.join(configDir, 'opencode.json')
      await writeFile(
        configPath,
        `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": ["custom-user-plugin", "C:/Users/test/plugins/toktaken-telemetry.js"],\n}\n`,
        'utf8'
      )

      // Seed a real OpenCode v2 SQLite DB.
      const dbPath = path.join(dataDir, 'opencode.db')
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT NOT NULL,
          version TEXT NOT NULL,
          agent TEXT,
          model TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_idle INTEGER,
          idle_outcome TEXT
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `)
      db.prepare(
        `INSERT INTO session_v2 (id, parent_id, directory, version, agent, model, time_created, time_updated, time_idle, idle_outcome)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'ses_live_1',
        '/tmp/oc-demo',
        '2.0.18',
        'build',
        JSON.stringify({ id: 'gpt-6.1-sol', providerID: 'openai', variant: 'high' }),
        1791356760000,
        1791356765000,
        1791356765000,
        'succeeded'
      )
      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'msg_u1',
        'ses_live_1',
        'user',
        1,
        1791356760000,
        1791356760000,
        JSON.stringify({ time: { created: 1791356760000 }, text: 'hello' })
      )
      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'msg_a1',
        'ses_live_1',
        'assistant',
        2,
        1791356760500,
        1791356764500,
        JSON.stringify({
          time: { created: 1791356760500, completed: 1791356764500 },
          agent: 'build',
          model: { id: 'gpt-6.1-sol', providerID: 'openai', variant: 'high' },
          finish: 'stop',
          tokens: { input: 500, output: 100, reasoning: 40, cache: { read: 1000, write: 0 } },
        })
      )
      db.prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'msg_i1',
        'ses_live_1',
        'idle',
        3,
        1791356765000,
        1791356765000,
        JSON.stringify({ time: { created: 1791356765000 }, outcome: 'succeeded' })
      )
      db.close()

      const adapter = createOpenCodeAdapter({ configDir, dataDir, binaryName: null })
      const installRes = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
      })
      assert.equal(installRes.installed, true)
      assert.ok(existsSync(adapter.getPluginPath()))
      const pluginCode = await readFile(adapter.getPluginPath(), 'utf8')
      assert.ok(pluginCode.includes(OPENCODE_PLUGIN_MARKER))

      const savedConfig = JSON.parse(await readFile(configPath, 'utf8')) as { plugins: string[] }
      assert.equal(savedConfig.plugins.length, 1)
      assert.equal(savedConfig.plugins[0], 'custom-user-plugin')

      const status = await adapter.getStatus()
      assert.equal(status.installed, true)
      assert.equal(status.detected, true)

      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))
      const hookOut = await adapter.handleHook({
        event: 'session.idle',
        rawStdin: JSON.stringify({ event: 'session.idle', sessionId: 'ses_live_1', dbPath }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        logger: noopLogger,
        now: new Date('2026-12-27T02:00:00.000Z'),
      })
      assert.deepEqual(hookOut.stdoutJson, {})
      assert.equal(hookOut.turns.length, 1)
      assert.equal(hookOut.turns[0]?.harness, 'opencode')
      assert.equal(hookOut.turns[0]?.requests[0]?.usage.outputTokens, 140)
      assert.equal(hookOut.turns[0]?.requests[0]?.usage.reasoningTokens, 40)
      await cursorStore.setSessions(adapter.id, hookOut.cursorUpdates!)

      // Offline sync skips already reported turns unless includeReported=true.
      const syncEmpty = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(syncEmpty.scannedSessions, 1)
      assert.equal(syncEmpty.turns.length, 0)

      const syncAll = await adapter.collectTurns({ includeReported: true }, { cursorStore, logger: noopLogger })
      assert.equal(syncAll.turns.length, 1)

      const uninstallRes = await adapter.uninstall()
      assert.equal(uninstallRes.removed, true)
      assert.equal(existsSync(adapter.getPluginPath()), false)
      const afterUninstall = JSON.parse(await readFile(configPath, 'utf8')) as { plugins: string[] }
      assert.deepEqual(afterUninstall.plugins, ['custom-user-plugin'])
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('streams coalesced message.updated pulses over node:net with outputTokens = output + reasoning and zero SQLite reads', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-opencode-rt-'))
    const prevConfigDir = process.env.TOKTAKEN_CONFIG_DIR
    const prevStateDir = process.env.TOKTAKEN_STATE_DIR
    const prevCoalesce = process.env.TOKTAKEN_PLUGIN_COALESCE_MS
    let relay: RelayServer | null = null

    try {
      const stateDir = path.join(tmpDir, 'state')
      const configDir = path.join(tmpDir, 'tt-config')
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
        { apiUrl: 'http://127.0.0.1:9', deviceKey: 'tt_dev_oc_rt_key' },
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

      // Install OpenCode plugin WITHOUT any SQLite DB or CLI binary on disk.
      const ocConfigDir = path.join(tmpDir, '.config', 'opencode')
      const ocDataDir = path.join(tmpDir, '.local', 'share', 'opencode')
      const adapter = createOpenCodeAdapter({
        configDir: ocConfigDir,
        dataDir: ocDataDir,
        binaryName: null,
      })
      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'nonexistent-cli.js'),
      })

      assert.equal(existsSync(adapter.getConfigPath()), false)
      assert.equal((await adapter.getStatus()).installed, true)
      const mod = (await import(
        `${pathToFileURL(adapter.getPluginPath()).href}?t=${Date.now()}`
      )) as {
        default: {
          id: string
          setup: (ctx: {
            directory?: string
            event: { subscribe: (opts: { signal: AbortSignal }) => AsyncIterable<unknown> }
          }) => () => void
        }
      }

      const step = { sessionID: 'ses_oc_rt_1', assistantMessageID: 'msg_step' }
      const usage = { input: 42, output: 10, reasoning: 3, cache: { read: 2, write: 1 } }
      const failed = { ...step, assistantMessageID: 'partial', tokens: { input: 6, output: 1 } }
      const events = [
        { type: 'message.updated', properties: { info: { role: 'assistant', sessionID: 'ses_oc_rt_1', tokens: usage } } },
        { type: 'message.updated', properties: { info: { role: 'assistant', id: 'no-session', tokens: usage } } },
        { type: 'session.step.started', data: { ...step, model: { id: 'openai/gpt-5' } } },
        { type: 'session.step.ended', created: 1791356760500, data: { ...step, tokens: usage } },
        { type: 'session.step.ended', created: 1791356760500, data: { ...step, tokens: usage } },
        { type: 'session.step.failed', data: { ...step, assistantMessageID: 'empty' } },
        { type: 'session.step.failed', created: 1791356760600, data: {
          ...failed,
          error: { message: 'never transmit this' },
        } },
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_oc_1',
              sessionID: 'ses_oc_rt_1',
              role: 'assistant',
              modelID: 'anthropic/claude-opus-4-6-high',
              time: { created: 1791356760500 },
              tokens: { input: 1200, output: 100, reasoning: 45, cache: { read: 3000, write: 0 } },
            },
          },
        },
        // Unchanged token total for same requestId -> skipped!
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_oc_1',
              sessionID: 'ses_oc_rt_1',
              role: 'assistant',
              modelID: 'anthropic/claude-opus-4-6-high',
              time: { created: 1791356760600 },
              tokens: { input: 1200, output: 100, reasoning: 45, cache: { read: 3000, write: 0 } },
            },
          },
        },
        // Streamed token growth -> coalesces latest snapshot (`outputTokens = 180 + 60 = 240`)!
        {
          type: 'message.updated',
          properties: {
            info: {
              id: 'msg_oc_1',
              sessionID: 'ses_oc_rt_1',
              role: 'assistant',
              modelID: 'anthropic/claude-opus-4-6-high',
              time: { created: 1791356761000 },
              tokens: { input: 1200, output: 180, reasoning: 60, cache: { read: 3000, write: 500 } },
            },
          },
        },
      ]

      const dispose = mod.default.setup({
        directory: '/tmp/opencode-live-project',
        event: {
          async *subscribe() {
            for (const ev of events) {
              yield ev
            }
          },
        },
      })

      const deadline = Date.now() + 2_500
      while (receivedBatches.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      dispose()

      assert.equal(receivedBatches.length, 1)
      assert.equal(receivedBatches[0]?.harness, 'opencode')
      const profile = (await loadReporterConfig({ paths, env: {} })).upstreams[0]!
      const history = extractTurnsFromOpenCodeSession({
        id: step.sessionID, directory: '/tmp/opencode-live-project',
      }, [
        { id: step.assistantMessageID, tokens: usage },
        { id: failed.assistantMessageID, tokens: failed.tokens },
        { id: events.at(-1)!.properties!.info.id!, tokens: events.at(-1)!.properties!.info.tokens },
      ].map((row, seq) => ({ ...row, seq, sessionId: step.sessionID, type: 'assistant' })),
      { finalizeLastTurn: true })
      const wire = transformTurnToV2(history.turns[0]!, await upstreamMaskKey(profile))
      assert.ok(wire.ok)
      assert.equal(receivedBatches[0]?.identityVersion, 2)
      assert.equal(receivedBatches[0]?.projectKey, undefined)
      assert.equal(receivedBatches[0]?.projectId, wire.payload.projectId)
      assert.deepEqual(receivedBatches[0]?.requests, [
        {
          requestId: wire.payload.requests[0]!.requestId,
          model: 'gpt-5',
          inputTokens: 42, outputTokens: 13, cacheReadTokens: 2, cacheWriteTokens: 1,
          occurredAt: 1791356760500,
        },
        {
          requestId: wire.payload.requests[1]!.requestId,
          model: 'unknown',
          inputTokens: 6, outputTokens: 1,
          occurredAt: 1791356760600,
        },
        {
          requestId: wire.payload.requests[2]!.requestId,
          model: 'claude-opus-4-6',
          inputTokens: 1200,
          outputTokens: 240,
          cacheReadTokens: 3000,
          cacheWriteTokens: 500,
          occurredAt: 1791356761000,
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

  it('detects OpenCode plugin version mismatches and legacy unstamped plugins', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-opencode-ver-'))
    try {
      const configDir = path.join(tmpDir, 'config')
      const adapter = createOpenCodeAdapter({ configDir, dataDir: path.join(tmpDir, 'data'), binaryName: null })

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
        pluginVersion: '0.2.0',
      })
      const current = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(current.installed, true)
      assert.equal(current.installedPluginVersion, '0.2.0')
      assert.equal(current.pluginUpdateAvailable, false)

      const outdated = await adapter.getStatus({ expectedPluginVersion: '0.2.5' })
      assert.equal(outdated.installedPluginVersion, '0.2.0')
      assert.equal(outdated.pluginUpdateAvailable, true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

it('reads v1 tool state times and TTFT without including a question in the parent request', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opencode-timing-'))
  const file = path.join(dir, 'opencode.db')
  const db = new DatabaseSync(file)
  try {
    const t = Date.parse('2026-01-01T00:00:00Z')
    db.exec(`
      CREATE TABLE session (id, parent_id, directory, version, time_created, time_updated);
      CREATE TABLE message (id, session_id, time_created, time_updated, data);
      CREATE TABLE part (session_id, message_id, time_created, data);
      INSERT INTO session VALUES ('s', NULL, '', '1', ${t}, ${t + 7500000});
    `)
    const msg = db.prepare("INSERT INTO message VALUES (?, 's', ?, ?, ?)")
    msg.run('u', t - 1, t - 1, JSON.stringify({ role: 'user' }))
    msg.run(
      'a',
      t,
      t + 7380000,
      JSON.stringify({
        role: 'assistant',
        time: { created: t, streamed: t + 1500, completed: t + 7380000 },
        finish: 'tool-calls',
        tokens: { output: 1 },
      })
    )
    msg.run(
      'b',
      t + 7380000,
      t + 7500000,
      JSON.stringify({
        role: 'assistant',
        time: { created: t + 7380000, completed: t + 7500000 },
        finish: 'stop',
        tokens: { output: 1 },
      })
    )
    const part = db.prepare("INSERT INTO part VALUES ('s', 'a', ?, ?)")
    for (const tool of ['question', 'bash']) {
      part.run(
        t + 180000,
        JSON.stringify({
          type: 'tool',
          callID: tool,
          tool,
          state: {
            status: 'completed',
            time: { start: t + 180000, end: t + (tool === 'bash' ? 190000 : 7380000) },
          },
        })
      )
    }
    const [result] = await readOpenCodeSessions(file)
    assert.ok(result)
    const [turn] = extractTurnsFromOpenCodeSession(result.session, result.messages).turns
    assert.equal(turn?.durationMs, 310000)
    assert.equal(turn?.durationSource, 'derived')
    assert.equal(turn?.requests[0]?.durationMs, 180000)
    assert.equal(turn?.requests[0]?.ttftMs, 1500)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('holds the cursor across idle while a question is open', () => {
  const session = { id: 's', timeIdle: 1000 }
  const user = { sessionId: 's', id: 'u', type: 'user', seq: 1, timeCreated: 100 }
  const question = { id: 'q', name: 'question', start: 500 }
  const ask = {
    sessionId: 's',
    id: 'a',
    type: 'assistant',
    seq: 2,
    timeCreated: 100,
    finish: 'tool-calls',
    tokens: { output: 1 },
    tools: [question],
  }
  const pending = extractTurnsFromOpenCodeSession(session, [user, ask], { finalizeLastTurn: true })
  assert.equal(pending.highestReportedSeq, null)
  assert.equal(pending.pendingTurns, 1)
  const resumed = extractTurnsFromOpenCodeSession(session, [
    user,
    { ...ask, tools: [{ ...question, end: 10_500 }] },
    {
      sessionId: 's',
      id: 'b',
      type: 'assistant',
      seq: 3,
      timeCreated: 10_500,
      timeCompleted: 10_600,
      finish: 'stop',
      tokens: { output: 1 },
    },
  ])
  assert.equal(resumed.turns.length, 1)
  assert.equal(resumed.turns[0]?.durationMs, 500)
  assert.equal(resumed.turns[0]?.endedAt, new Date(10_600).toISOString())
})
