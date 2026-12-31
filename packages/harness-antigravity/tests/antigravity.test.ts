import { transformPulseToV2, transformTurnToV2 } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  createReporterLogger,
  FileCursorStore,
  FileRealtimeCursorStore,
  loadReporterConfig,
  resolveReporterPaths,
} from '@toktaken/harness-core'
import {
  createAntigravityCliAdapter,
  extractTurnsFromSteps,
  parseTranscriptContent,
} from '../src/index.js'

const SAMPLE_TRANSCRIPT = [
  JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-25T04:19:12Z',
    content: 'Fix the failing test',
  }),
  JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-25T04:19:12Z',
    model: 'gemini-4-neon-high',
    input_tokens: 11687,
    cache_read_tokens: 0,
    output_tokens: 414,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
  }),
  JSON.stringify({
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-25T04:19:20Z',
    content: 'output',
  }),
  JSON.stringify({
    step_index: 4,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-25T04:19:25Z',
    model: 'gemini-4-neon-high',
    input_tokens: 2959,
    cache_read_tokens: 11688,
    output_tokens: 733,
    content: 'All tests pass.',
  }),
  JSON.stringify({
    step_index: 8,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-25T04:30:13Z',
    content: 'Now commit',
  }),
  JSON.stringify({
    step_index: 9,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-25T04:30:13Z',
    model: 'gemini-4-neon-xhigh',
    input_tokens: 17613,
    cache_read_tokens: 0,
    output_tokens: 705,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'git commit' } }],
  }),
  JSON.stringify({
    step_index: 10,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'CANCELED',
    created_at: '2026-12-25T04:30:28Z',
  }),
].join('\n')

describe('Antigravity transcript parser', () => {
  it('groups multi-request turns, splits reasoning effort, and respects watermarks', () => {
    const steps = parseTranscriptContent(SAMPLE_TRANSCRIPT)
    const extracted = extractTurnsFromSteps(steps, {
      conversationId: 'conv-123',
      harness: 'antigravity-cli',
      harnessVersion: '1.6.4',
      projectKey: 'TokTaken',
    })

    assert.equal(extracted.turns.length, 2)
    assert.equal(extracted.highestReportedStepIndex, 9)

    const turn1 = extracted.turns[0]!
    assert.equal(turn1.turnId, 'conv-123:t:0')
    assert.equal(turn1.status, 'completed')
    assert.equal(turn1.requests.length, 2)
    assert.equal(turn1.requests[0]?.model, 'gemini-4-neon')
    assert.equal(turn1.requests[0]?.provider, 'google')
    assert.equal(turn1.requests[0]?.reasoningEffort, 'high')
    assert.equal(turn1.requests[0]?.stopReason, 'tool_use')
    assert.equal(turn1.requests[0]?.durationMs, 8000)
    assert.equal(turn1.requests[0]?.usage.inputTokens, 11687)
    assert.equal(turn1.requests[1]?.stopReason, 'end_turn')
    assert.equal(turn1.requests[1]?.durationMs, 0)
    assert.equal(turn1.requests[1]?.usage.cacheReadTokens, 11688)
    // Historical transcript without SQLite completed_at or real-time Stop hook timestamp
    // must NOT guess across turns into Turn 2's USER_INPUT; preserve the first request estimate only.
    assert.equal(turn1.durationMs, 8000)
    assert.equal(turn1.durationSource, 'estimated')
    assert.equal(turn1.endedAt, '2026-12-25T04:19:25.000Z')

    const turn2 = extracted.turns[1]!
    assert.equal(turn2.turnId, 'conv-123:t:8')
    assert.equal(turn2.status, 'cancelled')
    assert.equal(turn2.requests.length, 1)
    assert.equal(turn2.requests[0]?.reasoningEffort, 'xhigh')
    assert.equal(turn2.durationMs, 15_000)

    // Incremental extraction after step 4 only returns turn 2.
    const incremental = extractTurnsFromSteps(steps, {
      conversationId: 'conv-123',
      harness: 'antigravity-cli',
      afterStepIndex: 4,
    })
    assert.equal(incremental.turns.length, 1)
    assert.equal(incremental.turns[0]?.turnId, 'conv-123:t:8')
  })

  it('splits Stop-hook continuations within the same user segment into a distinct child turn', () => {
    const steps = parseTranscriptContent(SAMPLE_TRANSCRIPT).slice(0, 4)
    const continuation = extractTurnsFromSteps(steps, {
      conversationId: 'conv-123',
      harness: 'antigravity-cli',
      afterStepIndex: 1,
    })
    assert.equal(continuation.turns.length, 1)
    assert.equal(continuation.turns[0]?.turnId, 'conv-123:t:0:c:4')
    assert.equal(continuation.turns[0]?.parentTurnId, 'conv-123:t:0')
    assert.equal(continuation.turns[0]?.requests.length, 1)
    assert.equal(continuation.turns[0]?.requests[0]?.requestId, 'conv-123:step:4')
  })

  it('uses SQLite completed_at for historical segments and Stop hook now for real-time latest turn', () => {
    const steps = parseTranscriptContent(SAMPLE_TRANSCRIPT)

    // 1. Historical backfill WITH SQLite completed_at on Turn 1's last step -> keep both requests
    const sqliteEnrichments = new Map([
      [
        4,
        {
          stepIndex: 4,
          startedAtIso: '2026-12-25T04:19:25.000Z',
          completedAtIso: '2026-12-25T04:19:32.000Z',
          durationMs: 7000,
          inputTokens: 2959,
          outputTokens: 733,
        },
      ],
    ])
    const withSqlite = extractTurnsFromSteps(steps, {
      conversationId: 'conv-sql',
      harness: 'antigravity-cli',
      sqliteEnrichments,
    })
    assert.equal(withSqlite.turns[0]?.durationMs, 15_000) // 8s estimate + 7s measured
    assert.equal(withSqlite.turns[0]?.endedAt, '2026-12-25T04:19:32.000Z')
    assert.equal(withSqlite.turns[0]?.requests[1]?.durationMs, 7000)
    // Turn 2 has no SQLite completed_at and no Stop hook timestamp -> first request estimate
    assert.equal(withSqlite.turns[1]?.durationMs, 15_000)

    // 2. Real-time Stop hook (latestEndedAtIso) applies ONLY to the latest turn within sane window
    const singleTurnSteps = steps.slice(0, 4) // Turn 1 ends at 04:19:25
    const realtime = extractTurnsFromSteps(singleTurnSteps, {
      conversationId: 'conv-rt',
      harness: 'antigravity-cli',
      latestEndedAtIso: '2026-12-25T04:19:37.000Z',
    })
    assert.equal(realtime.turns[0]?.durationMs, 20_000) // 8s + 12s
    assert.equal(realtime.turns[0]?.endedAt, '2026-12-25T04:19:37.000Z')
    assert.equal(realtime.turns[0]?.requests[1]?.durationMs, 12_000) // 04:19:25 -> 04:19:37

    // 3. Stale Stop hook timestamp (> 30m after last step) is ignored
    const staleRealtime = extractTurnsFromSteps(singleTurnSteps, {
      conversationId: 'conv-stale',
      harness: 'antigravity-cli',
      latestEndedAtIso: '2026-12-25T06:00:00.000Z',
    })
    assert.equal(staleRealtime.turns[0]?.durationMs, 8000)
    assert.equal(staleRealtime.turns[0]?.endedAt, '2026-12-25T04:19:25.000Z')
  })
})

describe('AntigravityHarnessAdapter install & hook flow', () => {
  it('installs native plugin files, handles Stop hook incrementally, and uninstalls cleanly', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-agy-test-'))
    try {
      const adapter = createAntigravityCliAdapter({ homeDir: tmpHome, platform: 'linux' })
      assert.deepEqual(adapter.supportedEvents, ['Stop', 'PostInvocation'])
      const installResult = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: '/opt/toktaken/dist/bin.js',
      })
      assert.equal(installResult.installed, true)
      assert.ok(existsSync(path.join(installResult.targetPath, 'plugin.json')))
      assert.ok(existsSync(path.join(installResult.targetPath, 'hooks.json')))
      assert.ok(existsSync(path.join(installResult.targetPath, 'hooks', 'on-stop.sh')))
      assert.ok(existsSync(path.join(installResult.targetPath, 'hooks', 'on-post-invocation.sh')))

      const hooksJson = JSON.parse(
        await readFile(path.join(installResult.targetPath, 'hooks.json'), 'utf8')
      ) as Record<
        string,
        {
          Stop?: Array<{ command?: string }>
          PostInvocation?: Array<{ command?: string }>
        }
      >
      assert.equal(hooksJson['toktaken-telemetry']?.Stop?.[0]?.command, './hooks/on-stop.sh')
      assert.equal(
        hooksJson['toktaken-telemetry']?.PostInvocation?.[0]?.command,
        './hooks/on-post-invocation.sh'
      )

      // Simulate a conversation transcript and Stop hook invocation.
      const convId = '11111111-2222-3333-4444-555555555555'
      const logsDir = path.join(
        tmpHome,
        '.gemini',
        'antigravity-cli',
        'brain',
        convId,
        '.system_generated',
        'logs'
      )
      await mkdir(logsDir, { recursive: true })
      const transcriptPath = path.join(logsDir, 'transcript.jsonl')
      await writeFile(transcriptPath, SAMPLE_TRANSCRIPT, 'utf8')

      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpHome, 'cfg'),
          TOKTAKEN_STATE_DIR: path.join(tmpHome, 'state'),
        },
      })
      const cursorStore = new FileCursorStore(paths.cursorDir)
      const config = await loadReporterConfig({ paths, env: {} })
      const logger = createReporterLogger({ logFile: paths.logFile })

      const firstRun = await adapter.handleHook({
        event: 'Stop',
        rawStdin: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          workspacePaths: ['/root/Projects/TokTaken'],
          terminationReason: 'NO_TOOL_CALL',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: '/opt/toktaken/dist/bin.js' },
        config,
        cursorStore,
        logger,
        now: new Date(),
      })

      assert.deepEqual(firstRun.stdoutJson, { decision: 'allow' })
      assert.equal(firstRun.turns.length, 2)
      assert.equal(firstRun.cursorUpdates?.length, 1)
      await cursorStore.setSessions(adapter.id, firstRun.cursorUpdates ?? [])

      // Re-invoking Stop hook with no new steps emits zero turns.
      const secondRun = await adapter.handleHook({
        event: 'Stop',
        rawStdin: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: '/opt/toktaken/dist/bin.js' },
        config,
        cursorStore,
        logger,
        now: new Date(),
      })
      assert.equal(secondRun.turns.length, 0)

      const uninstallResult = await adapter.uninstall()
      assert.equal(uninstallResult.removed, true)
      assert.equal(existsSync(installResult.targetPath), false)
    } finally {
      await rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('auto-discovers isolated T3 Code antigravity-acp profiles for install, status, and sync', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-agy-t3-test-'))
    try {
      const t3ProfileDir = path.join(
        tmpHome,
        '.t3',
        'userdata',
        'providers',
        'antigravity',
        'deadbeef12345678'
      )
      const convId = '33333333-4444-5555-6666-777777777777'
      const logsDir = path.join(
        t3ProfileDir,
        'antigravity-acp',
        'brain',
        convId,
        '.system_generated',
        'logs'
      )
      await mkdir(logsDir, { recursive: true })
      await mkdir(path.join(t3ProfileDir, 'config'), { recursive: true })
      await writeFile(path.join(logsDir, 'transcript.jsonl'), SAMPLE_TRANSCRIPT, 'utf8')

      const adapter = createAntigravityCliAdapter({ homeDir: tmpHome, platform: 'linux' })
      const installResult = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: '/opt/toktaken/dist/bin.js',
      })
      assert.equal(installResult.installed, true)
      const t3PluginDir = path.join(t3ProfileDir, 'config', 'plugins', 'toktaken-reporter')
      assert.ok(existsSync(path.join(t3PluginDir, 'hooks.json')))
      assert.ok(existsSync(path.join(t3PluginDir, 'hooks', 'on-stop.sh')))
      const t3Config = JSON.parse(
        await readFile(path.join(t3ProfileDir, 'config', 'config.json'), 'utf8')
      ) as { plugins?: Record<string, { enabled?: boolean }> }
      assert.equal(t3Config.plugins?.['toktaken-reporter']?.enabled, true)

      const status = await adapter.getStatus()
      assert.equal(status.installed, true)
      assert.ok(status.details.some((line) => line.includes('t3-acp:deadbeef')))

      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpHome, 'cfg'),
          TOKTAKEN_STATE_DIR: path.join(tmpHome, 'state'),
        },
      })
      const collected = await adapter.collectTurns(
        {},
        {
          cursorStore: new FileCursorStore(paths.cursorDir),
          logger: createReporterLogger({ logFile: paths.logFile }),
        }
      )
      assert.equal(collected.scannedSessions, 1)
      assert.equal(collected.turns.length, 2)
      assert.equal(collected.turns[0]?.turnId, `${convId}:t:0`)
      assert.equal(collected.turns[1]?.turnId, `${convId}:t:8`)

      await adapter.uninstall()
      assert.equal(existsSync(t3PluginDir), false)
    } finally {
      await rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('extracts incremental PostInvocation realtime pulses without opening SQLite or advancing Stop cursors', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-agy-pulse-test-'))
    try {
      const adapter = createAntigravityCliAdapter({ homeDir: tmpHome })
      const convId = '99999999-8888-7777-6666-555555555555'
      const logsDir = path.join(
        tmpHome,
        '.gemini',
        'antigravity-cli',
        'brain',
        convId,
        '.system_generated',
        'logs'
      )
      await mkdir(logsDir, { recursive: true })
      const transcriptPath = path.join(logsDir, 'transcript.jsonl')

      const paths = resolveReporterPaths({
        env: {
          TOKTAKEN_CONFIG_DIR: path.join(tmpHome, 'cfg'),
          TOKTAKEN_STATE_DIR: path.join(tmpHome, 'state'),
        },
      })
      const cursorStore = new FileCursorStore(paths.cursorDir)
      const realtimeCursorStore = new FileRealtimeCursorStore(paths.realtimeCursorDir)
      const config = await loadReporterConfig({ paths, env: {} })
      const logger = createReporterLogger({ logFile: paths.logFile })

      // Write step 0 + step 1 + a partially flushed trailing line (no '\n').
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-28T01:00:00Z',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-28T01:00:02Z',
            model: 'gemini-4-neon-high',
            input_tokens: 4200,
            cache_read_tokens: 800,
            output_tokens: 150,
          }),
        ].join('\n') + '\n{"step_index":2,"type":"PLANNER_RES',
        'utf8'
      )

      const pulse1 = await adapter.handleHook({
        event: 'PostInvocation',
        rawStdin: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          workspacePaths: ['/tmp/my-agy-repo'],
          hookEventName: 'PostInvocation',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: '/opt/toktaken/dist/bin.js' },
        config,
        cursorStore,
        realtimeCursorStore,
        logger,
        now: new Date('2026-12-28T01:00:03Z'),
      })

      assert.deepEqual(pulse1.stdoutJson, {})
      assert.equal(pulse1.turns.length, 0)
      assert.equal(pulse1.realtime?.length, 1)
      assert.equal(pulse1.realtime?.[0]?.harness, 'antigravity-cli')
      assert.equal(pulse1.realtime?.[0]?.projectKey, 'my-agy-repo')
      assert.deepEqual(pulse1.realtime?.[0]?.requests, [
        {
          requestId: `${convId}:step:1`,
          model: 'gemini-4-neon',
          inputTokens: 4200,
          outputTokens: 150,
          cacheReadTokens: 800,
          occurredAt: '2026-12-28T01:00:02.000Z',
        },
      ])
      await realtimeCursorStore.setMany(adapter.id, pulse1.realtimeCursorUpdates ?? [])
      assert.equal(await cursorStore.getSession(adapter.id, convId), null)

      // Complete step 2 -> second PostInvocation reads ONLY step 2!
      await appendFile(
        transcriptPath,
        'PONSE","status":"DONE","created_at":"2026-12-28T01:00:05Z","model":"gemini-4-neon-xhigh","input_tokens":600,"output_tokens":90}\n',
        'utf8'
      )

      const pulse2 = await adapter.handleHook({
        event: 'PostInvocation',
        rawStdin: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          cwd: '/tmp/my-agy-repo',
          hookEventName: 'PostInvocation',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: '/opt/toktaken/dist/bin.js' },
        config,
        cursorStore,
        realtimeCursorStore,
        logger,
        now: new Date('2026-12-28T01:00:06Z'),
      })
      assert.equal(pulse2.turns.length, 0)
      assert.equal(pulse2.realtime?.[0]?.requests.length, 1)
      assert.equal(pulse2.realtime?.[0]?.requests[0]?.requestId, `${convId}:step:2`)
      assert.equal(pulse2.realtime?.[0]?.requests[0]?.inputTokens, 600)

      // Stop hook afterwards still extracts the full durable turn covering BOTH step 1 and step 2!
      const stopRun = await adapter.handleHook({
        event: 'Stop',
        rawStdin: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          cwd: '/tmp/my-agy-repo',
          terminationReason: 'NO_TOOL_CALL',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: '/opt/toktaken/dist/bin.js' },
        config,
        cursorStore,
        realtimeCursorStore,
        logger,
        now: new Date('2026-12-28T01:00:07Z'),
      })
      assert.deepEqual(stopRun.stdoutJson, { decision: 'allow' })
      assert.equal(stopRun.turns.length, 1)
      assert.equal(stopRun.turns[0]?.requests.length, 2)
      const mask = Buffer.alloc(32)
      const wireRequests = stopRun.turns.flatMap((turn) => {
        const result = transformTurnToV2(turn, mask)
        assert.ok(result.ok)
        return result.payload.requests.map((r) => r.requestId)
      })
      const live = [pulse1, pulse2].flatMap((p) => {
        const wire = transformPulseToV2(p.realtime![0]!, mask)
        assert.ok(wire)
        return wire.requests.map((r) => r.requestId)
      })
      assert.deepEqual(live.sort(), wireRequests.sort())

    } finally {
      await rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('keeps distinct turnIds even when SQLite enrichment repeats the same turnUuid across turns', () => {
    const steps = parseTranscriptContent(SAMPLE_TRANSCRIPT)
    const repeatedEnrichments = new Map([
      [1, { stepIndex: 1, turnUuid: 'shared-exec-uuid', inputTokens: 11687, outputTokens: 414 }],
      [9, { stepIndex: 9, turnUuid: 'shared-exec-uuid', inputTokens: 17613, outputTokens: 705 }],
    ])
    const extracted = extractTurnsFromSteps(steps, {
      conversationId: 'conv-dup',
      harness: 'antigravity-cli',
      sqliteEnrichments: repeatedEnrichments,
    })
    assert.equal(extracted.turns.length, 2)
    assert.equal(extracted.turns[0]?.turnId, 'conv-dup:t:0')
    assert.equal(extracted.turns[1]?.turnId, 'conv-dup:t:8')
  })

  it('stamps bundled plugin version and flags outdated Antigravity installs', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-agy-ver-'))
    try {
      const adapter = createAntigravityCliAdapter({ homeDir: tmpHome })
      const pluginsRoot = path.join(tmpHome, 'plugins')

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: '/opt/toktaken/dist/bin.js',
        targetDir: pluginsRoot,
        pluginVersion: '0.1.0',
      })

      const outdatedStatus = await adapter.getStatus({
        targetDir: pluginsRoot,
        expectedPluginVersion: '0.2.0',
      })
      assert.equal(outdatedStatus.installed, true)
      assert.equal(outdatedStatus.installedPluginVersion, '0.1.0')
      assert.equal(outdatedStatus.bundledPluginVersion, '0.2.0')
      assert.equal(outdatedStatus.pluginUpdateAvailable, true)

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: '/opt/toktaken/dist/bin.js',
        targetDir: pluginsRoot,
        pluginVersion: '0.2.0',
      })

      const freshStatus = await adapter.getStatus({
        targetDir: pluginsRoot,
        expectedPluginVersion: '0.2.0',
      })
      assert.equal(freshStatus.installed, true)
      assert.equal(freshStatus.installedPluginVersion, '0.2.0')
      assert.equal(freshStatus.pluginUpdateAvailable, false)
    } finally {
      await rm(tmpHome, { recursive: true, force: true })
    }
  })
})

it('upgrades Windows hooks to Node and forwards both events and stdin through spaced paths', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken agy & test-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const win = createAntigravityCliAdapter({ homeDir, platform: 'win32' })
  const cliEntryPath = path.join(homeDir, 'cli test.cjs')
  const install = { nodePath: process.execPath, cliEntryPath }
  await writeFile(
    cliEntryPath,
    [
      "const fs = require('node:fs')",
      "const input = fs.readFileSync(0, 'utf8')",
      "fs.appendFileSync(process.env.TEST_LOG, JSON.stringify([process.argv.slice(2), input]) + '\\n')",
    ].join('\n')
  )
  await createAntigravityCliAdapter({ homeDir, platform: 'linux' }).install(install)
  assert.equal((await win.getStatus()).pluginUpdateAvailable, true)
  const { targetPath } = await win.install(install)
  assert.equal((await win.getStatus()).pluginUpdateAvailable, false)
  const hooks = JSON.parse(await readFile(path.join(targetPath, 'hooks.json'), 'utf8'))[
    'toktaken-telemetry'
  ]
  const runner = path.join(targetPath, 'hooks', 'toktaken-hook.mjs')
  const log = path.join(homeDir, 'calls')
  const input = '{"conversationId":"test"}'
  const env = { ...process.env, TEST_LOG: log }
  const events = ['Stop', 'PostInvocation']
  for (const event of events) {
    const command = hooks[event][0].command
    assert.equal(command, '@"' + process.execPath + '" "' + runner + '" ' + event)
    const output =
      process.platform === 'win32'
        ? execSync(command, { input, env, shell: 'cmd.exe' })
        : execFileSync(process.execPath, [runner, event], { input, env })
    assert.deepEqual(JSON.parse(output.toString()), event === 'Stop' ? { decision: 'allow' } : {})
  }
  await t.waitFor(
    async () => {
      const calls = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.deepEqual(
        calls,
        events.map((event) => [['hook', 'antigravity-cli', event], input])
      )
    },
    { timeout: 3000 }
  )
})

it('uses SQLite tool intervals without treating the planner envelope or ask_question as execution', () => {
  const iso = (sec: number) => new Date(Date.UTC(2026, 1, 1) + sec * 1000).toISOString()
  const steps = [
    { step_index: 0, type: 'USER_INPUT', created_at: iso(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: iso(0),
      input_tokens: 5,
      tool_calls: [{ name: 'ask_question' }, { name: 'run_command' }],
    },
    { step_index: 2, type: 'GENERIC', created_at: iso(180) },
    { step_index: 3, type: 'GENERIC', created_at: iso(180) },
    { step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(7380), output_tokens: 2 },
  ]
  const sqliteEnrichments = new Map(
    [
      [1, 0, 7380],
      [2, 180, 7380],
      [3, 180, 2580],
      [4, 7380, 7500],
    ].map(([index, start, end]) => [
      index!,
      { stepIndex: index!, startedAtIso: iso(start!), completedAtIso: iso(end!) },
    ])
  )
  const [turn] = extractTurnsFromSteps(steps, {
    conversationId: 'ask',
    harness: 'antigravity-cli',
    sqliteEnrichments,
  }).turns
  assert.equal(turn?.durationMs, 2700000)
  assert.equal(turn?.durationSource, 'derived')
  assert.equal(turn?.requests[0]?.durationMs, 180000)
  assert.equal(turn?.endedAt, iso(7500))
})

it('preserves first-token evidence when a missing question dispatch makes completion ambiguous', () => {
  const start = '2026-05-01T00:00:00Z'
  const end = '2026-05-01T02:00:00Z'
  const steps = [
    { step_index: 0, type: 'USER_INPUT', created_at: start },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: start,
      input_tokens: 5,
      tool_calls: [{ name: 'ask_question' }],
    },
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: end, output_tokens: 2 },
  ]
  const sqliteEnrichments = new Map([
    [
      1,
      {
        stepIndex: 1,
        startedAtIso: start,
        completedAtIso: end,
        ttftMs: 360_000,
      },
    ],
  ])
  const [turn] = extractTurnsFromSteps(steps, {
    conversationId: 'ask',
    harness: 'antigravity-cli',
    sqliteEnrichments,
  }).turns
  assert.equal(turn?.durationMs, 360_000)
  assert.equal(turn?.durationSource, 'estimated')
  assert.equal(turn?.requests[0]?.durationMs, 0)
  assert.equal(turn?.requests[0]?.ttftMs, 360_000)
})
