import { transformPulseToV2, transformTurnToV2 } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import * as zlib from 'node:zlib'
import {
  FileCursorStore,
  FileRealtimeCursorStore,
  type ReporterLogger,
  type ResolvedReporterConfig,
} from '@toktaken/harness-core'
import {
  classifyCodexHarness,
  createCodexAdapter,
  extractTurnsFromRollout,
  inferSessionIdFromFilename,
  isCompressedRolloutPath,
  isRolloutFilePath,
  mapCodexUsage,
  parseRolloutContent,
  parseRolloutFile,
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

describe('@toktaken/harness-codex', () => {
  it('classifies codex-cli vs codex-app across CLI, Desktop App, VS Code, and T3 Code', () => {
    assert.equal(classifyCodexHarness('cli', 'codex-tui'), 'codex-cli')
    assert.equal(classifyCodexHarness('exec', 'codex_exec'), 'codex-cli')
    assert.equal(classifyCodexHarness('vscode', 'T3 Code'), 'codex-app')
    assert.equal(classifyCodexHarness('vscode', 'codex-tui'), 'codex-app')
    assert.equal(classifyCodexHarness(undefined, 'Codex Desktop'), 'codex-app')
    assert.equal(classifyCodexHarness({ subagent: 'review' }, 'Codex Desktop'), 'codex-app')
    assert.equal(classifyCodexHarness({ subagent: 'review' }, 'codex-tui'), 'codex-cli')
  })

  it('subtracts cached_input_tokens from inclusive input_tokens and keeps reasoning subset of output', () => {
    const mapped = mapCodexUsage({
      input_tokens: 12402,
      cached_input_tokens: 9728,
      cache_write_input_tokens: 0,
      output_tokens: 166,
      reasoning_output_tokens: 41,
      total_tokens: 12568,
    })
    assert.deepEqual(mapped, {
      inputTokens: 2674,
      outputTokens: 166,
      cacheReadTokens: 9728,
      cacheWriteTokens: 0,
      reasoningTokens: 41,
    })

    // Clamps reasoningTokens if a provider ever reports reasoning > output.
    const clamped = mapCodexUsage({
      input_tokens: 500,
      cached_input_tokens: 100,
      output_tokens: 20,
      reasoning_output_tokens: 35,
      total_tokens: 520,
    })
    assert.equal(clamped.inputTokens, 400)
    assert.equal(clamped.reasoningTokens, 20)
  })

  it('extracts multi-request turns, deduplicates token_count against token_usage_record, and maps codex-app', () => {
    const raw = [
      JSON.stringify({
        timestamp: '2026-11-23T11:56:02.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-codex-app-1',
          cwd: '/tmp/demo-repo',
          originator: 'T3 Code',
          cli_version: '0.171.0',
          source: 'vscode',
          model_provider: 'custom',
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: 'turn-1',
          started_at: 1795434963,
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:03.050Z',
        type: 'turn_context',
        payload: {
          turn_id: 'turn-1',
          cwd: '/tmp/demo-repo',
          model: 'gpt-6.2-sol',
          effort: 'high',
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:08.000Z',
        type: 'token_usage_record',
        payload: {
          turn_id: 'turn-1',
          response_id: 'resp_1',
          usage: {
            input_tokens: 12000,
            cached_input_tokens: 10000,
            cache_write_input_tokens: 0,
            output_tokens: 120,
            reasoning_output_tokens: 40,
            total_tokens: 12120,
          },
        },
      }),
      // Paired token_count event must NOT be double counted.
      JSON.stringify({
        timestamp: '2026-11-23T11:56:08.001Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 12000,
              cached_input_tokens: 10000,
              output_tokens: 120,
              reasoning_output_tokens: 40,
              total_tokens: 12120,
            },
            total_token_usage: {
              input_tokens: 12000,
              cached_input_tokens: 10000,
              output_tokens: 120,
              reasoning_output_tokens: 40,
              total_tokens: 12120,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:10.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-1',
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:14.500Z',
        type: 'token_usage_record',
        payload: {
          turn_id: 'turn-1',
          response_id: 'resp_2',
          usage: {
            input_tokens: 15000,
            cached_input_tokens: 12000,
            cache_write_input_tokens: 0,
            output_tokens: 200,
            reasoning_output_tokens: 60,
            total_tokens: 15200,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-23T11:56:14.550Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn-1',
          started_at: 1795434963,
          completed_at: 1795434974,
          duration_ms: 11550,
          time_to_first_token_ms: 1250,
        },
      }),
    ].join('\n')

    const extracted = extractTurnsFromRollout(parseRolloutContent(raw))
    assert.equal(extracted.turns.length, 1)
    const turn = extracted.turns[0]!
    assert.equal(turn.harness, 'codex-app')
    assert.equal(turn.harnessVersion, '0.171.0')
    assert.equal(turn.sessionId, 'sess-codex-app-1')
    assert.equal(turn.turnId, 'sess-codex-app-1:turn-1')
    assert.equal(turn.durationMs, 9500) // two request estimates, no inferred tool or idle tail
    assert.equal(turn.durationSource, 'estimated')
    assert.equal(turn.status, 'completed')
    assert.equal(turn.requests.length, 2)
    assert.equal(turn.requests[0]?.model, 'gpt-6.2-sol')
    assert.equal(turn.requests[0]?.provider, 'openai')
    assert.equal(turn.requests[0]?.reasoningEffort, 'high')
    assert.equal(turn.requests[0]?.ttftMs, 1250)
    assert.equal(turn.requests[0]?.usage.inputTokens, 2000)
    assert.equal(turn.requests[0]?.usage.cacheReadTokens, 10000)
    assert.equal(turn.requests[0]?.usage.outputTokens, 120)
    assert.equal(turn.requests[0]?.usage.reasoningTokens, 40)
    assert.equal(turn.requests[1]?.usage.inputTokens, 3000)
    assert.equal(turn.requests[1]?.durationMs, 4500)
    assert.equal(turn.tags?.originator, 'T3 Code')
  })

  it('falls back to deduplicated token_count events on legacy Codex rollouts without token_usage_record', () => {
    const raw = [
      JSON.stringify({
        timestamp: '2026-09-01T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-legacy-1',
          cwd: '/tmp/legacy-proj',
          originator: 'codex_cli_rs',
          cli_version: '0.110.0',
          source: 'cli',
        },
      }),
      JSON.stringify({
        timestamp: '2026-09-01T10:00:01.000Z',
        type: 'turn_context',
        payload: { turn_id: 'legacy-turn-1', model: 'gpt-5.3-codex', effort: 'medium' },
      }),
      JSON.stringify({
        timestamp: '2026-09-01T10:00:04.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 4100 },
            total_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 4100 },
          },
        },
      }),
      // Duplicate rate-limit refresh with identical total_token_usage should be ignored.
      JSON.stringify({
        timestamp: '2026-09-01T10:00:04.100Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 4100 },
            total_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 4100 },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-09-01T10:00:05.000Z',
        type: 'event_msg',
        payload: { type: 'turn_aborted', turn_id: 'legacy-turn-1', reason: 'interrupted', duration_ms: 4000 },
      }),
    ].join('\n')

    const extracted = extractTurnsFromRollout(parseRolloutContent(raw))
    assert.equal(extracted.turns.length, 1)
    assert.equal(extracted.turns[0]?.harness, 'codex-cli')
    assert.equal(extracted.turns[0]?.status, 'cancelled')
    assert.equal(extracted.turns[0]?.durationMs, 3000)
    assert.equal(extracted.turns[0]?.requests.length, 1)
    assert.equal(extracted.turns[0]?.requests[0]?.usage.inputTokens, 1000)
    assert.equal(extracted.turns[0]?.requests[0]?.usage.cacheReadTokens, 3000)
  })

  it('installs/uninstalls hooks.json preserving user hooks, handles live Stop hook and offline sync', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-test-'))
    try {
      const codexHome = path.join(tmpDir, '.codex')
      await mkdir(codexHome, { recursive: true })
      const hooksPath = path.join(codexHome, 'hooks.json')
      await writeFile(
        hooksPath,
        JSON.stringify({
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          },
        }),
        'utf8'
      )

      const adapter = createCodexAdapter({ codexHome, binaryName: null })
      const installResult = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
      })
      assert.equal(installResult.installed, true)
      assert.ok(existsSync(adapter.getRunnerPath()))

      const savedHooks = JSON.parse(await readFile(hooksPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
      }
      assert.equal(savedHooks.hooks.Stop?.length, 2)
      assert.equal(savedHooks.hooks.SubagentStop?.length, 1)
      assert.equal(savedHooks.hooks.SessionEnd?.length, 1)
      assert.equal(savedHooks.hooks.PostToolUse?.length, 1)

      const status = await adapter.getStatus()
      assert.equal(status.installed, true)
      assert.equal(status.detected, true)

      // Create a rollout and verify handleHook + cursor deduplication.
      const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '27')
      await mkdir(sessionDir, { recursive: true })
      const rolloutPath = path.join(sessionDir, 'rollout-2026-12-27T00-00-00-11111111-2222-3333-4444-555555555555.jsonl')
      await writeFile(
        rolloutPath,
        [
          JSON.stringify({
            timestamp: '2026-12-27T00:00:00.000Z',
            type: 'session_meta',
            payload: {
              id: '11111111-2222-3333-4444-555555555555',
              cwd: '/tmp/codex-project',
              originator: 'codex-tui',
              cli_version: '0.171.0',
              source: 'cli',
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-27T00:00:01.000Z',
            type: 'turn_context',
            payload: { turn_id: 't1', model: 'gpt-6.1-sol', effort: 'high' },
          }),
          JSON.stringify({
            timestamp: '2026-12-27T00:00:04.000Z',
            type: 'token_usage_record',
            payload: {
              turn_id: 't1',
              response_id: 'resp_live_1',
              usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 80, reasoning_output_tokens: 20, total_tokens: 2580 },
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-27T00:00:04.100Z',
            type: 'event_msg',
            payload: { type: 'task_complete', turn_id: 't1', duration_ms: 3100, time_to_first_token_ms: 600 },
          }),
        ].join('\n'),
        'utf8'
      )

      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))
      const hookOut = await adapter.handleHook({
        event: 'Stop',
        rawStdin: JSON.stringify({
          session_id: '11111111-2222-3333-4444-555555555555',
          transcript_path: rolloutPath,
          cwd: '/tmp/codex-project',
          hook_event_name: 'Stop',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        logger: noopLogger,
        now: new Date('2026-12-27T00:00:05.000Z'),
      })
      assert.deepEqual(hookOut.stdoutJson, {})
      assert.equal(hookOut.turns.length, 1)
      assert.equal(hookOut.turns[0]?.harness, 'codex-cli')
      assert.equal(hookOut.cursorUpdates?.length, 1)
      await cursorStore.setSessions(adapter.id, hookOut.cursorUpdates!)

      // Re-running offline sync without --include-reported sees 0 new turns.
      const syncEmpty = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(syncEmpty.scannedSessions, 1)
      assert.equal(syncEmpty.turns.length, 0)

      // With includeReported=true, offline sync collects the turn.
      const syncAll = await adapter.collectTurns({ includeReported: true }, { cursorStore, logger: noopLogger })
      assert.equal(syncAll.turns.length, 1)

      // Uninstall removes only TokTaken hooks and preserves user hooks.
      const uninstallResult = await adapter.uninstall()
      assert.equal(uninstallResult.removed, true)
      assert.equal(existsSync(adapter.getRunnerPath()), false)
      const afterUninstall = JSON.parse(await readFile(hooksPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
      }
      assert.equal(afterUninstall.hooks.Stop?.length, 1)
      assert.equal(afterUninstall.hooks.Stop?.[0]?.hooks[0]?.command, 'echo user-hook')
      assert.equal(afterUninstall.hooks.SubagentStop, undefined)
      assert.equal(afterUninstall.hooks.PostToolUse, undefined)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('throttles PostToolUse runner with 3s cooldown and incrementally extracts codex-app realtime pulses', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-pulse-'))
    try {
      const codexHome = path.join(tmpDir, '.codex')
      const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '28')
      await mkdir(sessionDir, { recursive: true })
      const sid = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'
      const rolloutPath = path.join(sessionDir, `rollout-2026-12-28T00-00-00-${sid}.jsonl`)

      await writeFile(
        rolloutPath,
        [
          JSON.stringify({
            timestamp: '2026-12-28T00:00:00.000Z',
            type: 'session_meta',
            payload: {
              id: sid,
              cwd: '/tmp/codex-app-repo',
              originator: 'T3 Code',
              cli_version: '0.171.0',
              source: 'vscode',
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-28T00:00:01.000Z',
            type: 'turn_context',
            payload: { turn_id: 't1', model: 'gpt-6.2-sol', effort: 'high' },
          }),
          JSON.stringify({
            timestamp: '2026-12-28T00:00:03.000Z',
            type: 'token_usage_record',
            payload: {
              turn_id: 't1',
              response_id: 'resp_rt_1',
              usage: {
                input_tokens: 12000,
                cached_input_tokens: 10000,
                cache_write_input_tokens: 0,
                output_tokens: 150,
                reasoning_output_tokens: 50,
                total_tokens: 12150,
              },
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-28T00:00:03.002Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: {
                  input_tokens: 12000,
                  cached_input_tokens: 10000,
                  output_tokens: 150,
                  total_tokens: 12150,
                },
              },
            },
          }),
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createCodexAdapter({ codexHome, binaryName: null })
      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))
      const realtimeCursorStore = new FileRealtimeCursorStore(path.join(tmpDir, 'rt-cursors'))

      const pulse1 = await adapter.handleHook({
        event: 'PostToolUse',
        rawStdin: JSON.stringify({
          session_id: sid,
          transcript_path: rolloutPath,
          hook_event_name: 'PostToolUse',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        realtimeCursorStore,
        logger: noopLogger,
        now: new Date('2026-12-28T00:00:04.000Z'),
      })

      assert.deepEqual(pulse1.stdoutJson, {})
      assert.equal(pulse1.turns.length, 0)
      assert.equal(pulse1.realtime?.length, 1)
      assert.equal(pulse1.realtime?.[0]?.harness, 'codex-app')
      assert.equal(pulse1.realtime?.[0]?.projectKey, 'codex-app-repo')
      assert.deepEqual(pulse1.realtime?.[0]?.requests, [
        {
          requestId: `${sid}:resp_rt_1`,
          model: 'gpt-6.2-sol',
          inputTokens: 2000,
          outputTokens: 150,
          cacheReadTokens: 10000,
          occurredAt: '2026-12-28T00:00:03.000Z',
        },
      ])
      await realtimeCursorStore.setMany(adapter.id, pulse1.realtimeCursorUpdates ?? [])
      assert.equal(await cursorStore.getSession(adapter.id, sid), null)

      // Append a second response without repeating session_meta/turn_context -> retains codex-app & model!
      await appendFile(
        rolloutPath,
        `${JSON.stringify({
          timestamp: '2026-12-28T00:00:06.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 't1',
            response_id: 'resp_rt_2',
            usage: {
              input_tokens: 14000,
              cached_input_tokens: 11500,
              output_tokens: 90,
              total_tokens: 14090,
            },
          },
        })}\n`,
        'utf8'
      )

      const pulse2 = await adapter.handleHook({
        event: 'PostToolUse',
        rawStdin: JSON.stringify({
          session_id: sid,
          transcript_path: rolloutPath,
          hook_event_name: 'PostToolUse',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        realtimeCursorStore,
        logger: noopLogger,
        now: new Date('2026-12-28T00:00:07.000Z'),
      })
      assert.equal(pulse2.realtime?.[0]?.harness, 'codex-app')
      assert.equal(pulse2.realtime?.[0]?.requests.length, 1)
      assert.equal(pulse2.realtime?.[0]?.requests[0]?.requestId, `${sid}:resp_rt_2`)
      assert.equal(pulse2.realtime?.[0]?.requests[0]?.model, 'gpt-6.2-sol')
      assert.equal(pulse2.realtime?.[0]?.requests[0]?.inputTokens, 2500)
      const mask = Buffer.alloc(32)
      const wireRequests = extractTurnsFromRollout(await parseRolloutFile(rolloutPath), { finalizeLastTurn: true }).turns.flatMap((turn) => {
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


      // Verify runner script 3-second cooldown on burst PostToolUse calls.
      await realtimeCursorStore.setMany(adapter.id, pulse2.realtimeCursorUpdates ?? [])
      await appendFile(rolloutPath, [
        { type: 'token_usage_record', payload: { usage: { input_tokens: 321, output_tokens: 12 } } },
        { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 15, output_tokens: 3 } } } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n')
      const skipped = await adapter.handleHook({
        event: 'PostToolUse', rawStdin: JSON.stringify({ session_id: sid, transcript_path: rolloutPath }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig, cursorStore, realtimeCursorStore, logger: noopLogger, now: new Date(),
      })
      assert.equal(skipped.realtime?.length ?? 0, 0)
      const counterFile = path.join(tmpDir, 'codex-pulse-count.log')
      const stampFile = path.join(tmpDir, 'codex-pulse.ts')
      const fakeCli = path.join(tmpDir, 'count-cli.js')
      await writeFile(path.join(tmpDir, 'package.json'), '{"type":"commonjs"}')
      await writeFile(
        fakeCli,
        `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'hit\\n')\n`
      )
      await adapter.install({ nodePath: process.execPath, cliEntryPath: fakeCli })
      const runner = adapter.getRunnerPath()
      const env = { ...process.env, TOKTAKEN_PULSE_STAMP_FILE: stampFile }
      const runtime = process.platform === 'win32' ? process.execPath : 'sh'
      assert.equal(execFileSync(runtime, [runner, 'PostToolUse'], { input: '{}', env }).toString(), '{}\n')
      assert.equal(execFileSync(runtime, [runner, 'PostToolUse'], { input: '{}', env }).toString(), '{}\n')
      const deadline = Date.now() + 3000
      while (!existsSync(counterFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const hits = (await readFile(counterFile, 'utf8')).trim().split('\n').filter(Boolean)
      assert.equal(hits.length, 1)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('recognizes rollout extensions and strips .jsonl/.jsonl.zst suffixes when inferring session IDs', () => {
    const sid = '12345678-aaaa-bbbb-cccc-1234567890ab'
    assert.equal(isRolloutFilePath('/tmp/rollout-1.jsonl'), true)
    assert.equal(isRolloutFilePath('/tmp/rollout-1.jsonl.zst'), true)
    assert.equal(isRolloutFilePath('/tmp/rollout-1.JSONL.ZST'), true)
    assert.equal(isRolloutFilePath('/tmp/rollout-1.json'), false)
    assert.equal(isRolloutFilePath('/tmp/rollout-1.txt.zst'), false)

    assert.equal(isCompressedRolloutPath('/tmp/rollout-1.jsonl'), false)
    assert.equal(isCompressedRolloutPath('/tmp/rollout-1.jsonl.zst'), true)
    assert.equal(isCompressedRolloutPath('/tmp/rollout-1.JSONL.ZST'), true)

    assert.equal(
      inferSessionIdFromFilename(`/tmp/rollout-2026-12-28T00-00-00-${sid}.jsonl`),
      sid
    )
    assert.equal(
      inferSessionIdFromFilename(`/tmp/rollout-2026-12-28T00-00-00-${sid}.jsonl.zst`),
      sid
    )
    assert.equal(
      inferSessionIdFromFilename('/tmp/archived_sessions/custom-rollout-name.jsonl.zst'),
      'custom-rollout-name'
    )
  })

  it('preserves exact 0-based physical line index parity across parseRolloutContent and streaming .jsonl/.jsonl.zst readers', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-zst-parity-'))
    try {
      const sid = '22222222-3333-4444-5555-666666666666'
      const raw = [
        '',
        JSON.stringify({
          timestamp: '2026-12-28T01:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: sid,
            cwd: '/tmp/parity-repo',
            originator: 'codex-tui',
            cli_version: '0.172.0',
            source: 'cli',
          },
        }),
        '   ',
        '{ malformed json line that must advance physical index',
        JSON.stringify({
          timestamp: '2026-12-28T01:00:01.000Z',
          type: 'turn_context',
          payload: { turn_id: 'turn-parity-1', model: 'gpt-6.2-sol', effort: 'high' },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T01:00:02.000Z',
          type: 'response_item',
          payload: { role: 'assistant', output: 'x'.repeat(32_768) },
        }),
        '',
        JSON.stringify({
          timestamp: '2026-12-28T01:00:04.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 'turn-parity-1',
            response_id: 'resp_parity_1',
            usage: {
              input_tokens: 5000,
              cached_input_tokens: 4000,
              output_tokens: 120,
              reasoning_output_tokens: 30,
              total_tokens: 5120,
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T01:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'turn-parity-1',
            duration_ms: 4000,
          },
        }),
        // Trailing non-telemetry response_item after task_complete advances activeTurn.lastLine!
        JSON.stringify({
          timestamp: '2026-12-28T01:00:05.100Z',
          type: 'response_item',
          payload: { type: 'final_summary', blob: 'y'.repeat(16_384) },
        }),
        '',
      ].join('\n')

      const jsonlPath = path.join(tmpDir, `rollout-2026-12-28T01-00-00-${sid}.jsonl`)
      const zstPath = `${jsonlPath}.zst`
      await writeFile(jsonlPath, raw, 'utf8')
      await writeFile(zstPath, zlib.zstdCompressSync(Buffer.from(raw, 'utf8')))

      const fromContent = parseRolloutContent(raw)
      const fromJsonlFile = await parseRolloutFile(jsonlPath)
      const fromZstZlib = await parseRolloutFile(zstPath)
      const fromZstCli = await parseRolloutFile(zstPath, { preferCliDecompress: true })

      const indexAndType = (lines: typeof fromContent) =>
        lines.map((l) => ({ index: l.index, type: l.entry.type, timestamp: l.entry.timestamp }))

      assert.deepEqual(indexAndType(fromJsonlFile), indexAndType(fromContent))
      assert.deepEqual(indexAndType(fromZstZlib), indexAndType(fromContent))
      assert.deepEqual(indexAndType(fromZstCli), indexAndType(fromContent))

      // Non-telemetry response_item payloads are stripped during file streaming to bound memory,
      // while parseRolloutContent keeps full raw backward-compatibility.
      const contentResponseItem = fromContent.find((l) => l.entry.type === 'response_item')
      const streamedResponseItem = fromZstZlib.find((l) => l.entry.type === 'response_item')
      assert.ok(contentResponseItem?.entry.payload)
      assert.equal(streamedResponseItem?.entry.payload, undefined)

      const extractedFromContent = extractTurnsFromRollout(fromContent)
      const extractedFromZst = extractTurnsFromRollout(fromZstZlib)
      const extractedFromZstCli = extractTurnsFromRollout(fromZstCli)
      assert.deepEqual(extractedFromZst, extractedFromContent)
      assert.deepEqual(extractedFromZstCli, extractedFromContent)
      assert.equal(extractedFromZst.highestReportedLineIndex, 9)

      // End-to-end cursor continuity when Codex compresses an already-synced .jsonl into .jsonl.zst:
      const codexHome = path.join(tmpDir, '.codex')
      const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '28')
      await mkdir(sessionDir, { recursive: true })
      const liveRollout = path.join(sessionDir, `rollout-2026-12-28T01-00-00-${sid}.jsonl`)
      await writeFile(liveRollout, raw, 'utf8')

      const adapter = createCodexAdapter({ codexHome, binaryName: null })
      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))

      const firstSync = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(firstSync.turns.length, 1)
      assert.equal(firstSync.cursorUpdates[0]?.lastStepIndex, 9)
      await cursorStore.setSessions(adapter.id, firstSync.cursorUpdates)

      // Replace .jsonl with .jsonl.zst -> cursor lastStepIndex=9 matches identically, 0 duplicate turns!
      await rm(liveRollout)
      await writeFile(`${liveRollout}.zst`, zlib.zstdCompressSync(Buffer.from(raw, 'utf8')))

      const afterCompressSync = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(afterCompressSync.scannedSessions, 1)
      assert.equal(afterCompressSync.turns.length, 0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('discovers .jsonl.zst across sessions/ and archived_sessions/, finalizes fresh .jsonl.zst, filters by sessionId, and deduplicates preferring .jsonl', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-zst-sync-'))
    try {
      const codexHome = path.join(tmpDir, '.codex')
      const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '28')
      const archivedDir = path.join(codexHome, 'archived_sessions')
      await mkdir(sessionDir, { recursive: true })
      await mkdir(archivedDir, { recursive: true })

      // 1. Freshly compressed .jsonl.zst in sessions/YYYY/MM/DD/ WITHOUT task_complete (mtime = now):
      // Must still finalize trailing turn because .jsonl.zst is already a closed archive.
      const sidSessionsZst = '33333333-1111-2222-3333-444444444444'
      const rawSessionsZst = [
        JSON.stringify({
          timestamp: '2026-12-28T02:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: sidSessionsZst,
            cwd: '/tmp/proj-sessions-zst',
            originator: 'codex-tui',
            cli_version: '0.172.0',
            source: 'cli',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T02:00:01.000Z',
          type: 'turn_context',
          payload: { turn_id: 't-unclosed', model: 'gpt-6.1-sol', effort: 'medium' },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T02:00:03.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 't-unclosed',
            response_id: 'resp_zst_1',
            usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 90, total_tokens: 3090 },
          },
        }),
      ].join('\n')
      await writeFile(
        path.join(sessionDir, `rollout-2026-12-28T02-00-00-${sidSessionsZst}.jsonl.zst`),
        zlib.zstdCompressSync(Buffer.from(rawSessionsZst, 'utf8'))
      )

      // 2. Compressed .jsonl.zst in archived_sessions/:
      const sidArchivedZst = '44444444-1111-2222-3333-555555555555'
      const rawArchivedZst = [
        JSON.stringify({
          timestamp: '2026-12-20T10:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: sidArchivedZst,
            cwd: '/tmp/proj-archived-zst',
            originator: 'T3 Code',
            cli_version: '0.170.0',
            source: 'vscode',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:01.000Z',
          type: 'turn_context',
          payload: { turn_id: 't-arch-1', model: 'gpt-6.2-sol', effort: 'high' },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:05.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 't-arch-1',
            response_id: 'resp_arch_1',
            usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 250, total_tokens: 8250 },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-20T10:00:05.200Z',
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't-arch-1', duration_ms: 4200 },
        }),
      ].join('\n')
      await writeFile(
        path.join(archivedDir, `rollout-2026-12-20T10-00-00-${sidArchivedZst}.jsonl.zst`),
        zlib.zstdCompressSync(Buffer.from(rawArchivedZst, 'utf8'))
      )

      // 3. Duplicate session where BOTH .jsonl and .jsonl.zst exist:
      // Uncompressed .jsonl has 2 turns; stale .jsonl.zst only has 1 turn -> .jsonl MUST win.
      const sidDup = '55555555-1111-2222-3333-666666666666'
      const dupTurn1Lines = [
        JSON.stringify({
          timestamp: '2026-12-28T03:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: sidDup,
            cwd: '/tmp/proj-dup',
            originator: 'codex-tui',
            cli_version: '0.172.0',
            source: 'cli',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T03:00:01.000Z',
          type: 'turn_context',
          payload: { turn_id: 't-dup-1', model: 'gpt-6.1-sol' },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T03:00:02.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 't-dup-1',
            response_id: 'resp_dup_1',
            usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 50, total_tokens: 1050 },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T03:00:02.100Z',
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't-dup-1', duration_ms: 1100 },
        }),
      ]
      const dupTurn2Lines = [
        ...dupTurn1Lines,
        JSON.stringify({
          timestamp: '2026-12-28T03:01:00.000Z',
          type: 'turn_context',
          payload: { turn_id: 't-dup-2', model: 'gpt-6.1-sol' },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T03:01:03.000Z',
          type: 'token_usage_record',
          payload: {
            turn_id: 't-dup-2',
            response_id: 'resp_dup_2',
            usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 75, total_tokens: 2075 },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T03:01:03.100Z',
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 't-dup-2', duration_ms: 3100 },
        }),
      ]
      await writeFile(
        path.join(sessionDir, `rollout-2026-12-28T03-00-00-${sidDup}.jsonl.zst`),
        zlib.zstdCompressSync(Buffer.from(dupTurn1Lines.join('\n'), 'utf8'))
      )
      await writeFile(
        path.join(sessionDir, `rollout-2026-12-28T03-00-00-${sidDup}.jsonl`),
        dupTurn2Lines.join('\n'),
        'utf8'
      )

      const adapter = createCodexAdapter({ codexHome, binaryName: null })
      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))

      // Filter specifically by a .jsonl.zst sessionId:
      const filteredArchived = await adapter.collectTurns(
        { sessionId: sidArchivedZst },
        { cursorStore, logger: noopLogger }
      )
      assert.equal(filteredArchived.scannedSessions, 1)
      assert.equal(filteredArchived.turns.length, 1)
      assert.equal(filteredArchived.turns[0]?.sessionId, sidArchivedZst)
      assert.equal(filteredArchived.turns[0]?.harness, 'codex-app')

      // Filter specifically by the duplicated sessionId -> scannedSessions === 1, .jsonl preferred (2 turns):
      const filteredDup = await adapter.collectTurns(
        { sessionId: sidDup },
        { cursorStore, logger: noopLogger }
      )
      assert.equal(filteredDup.scannedSessions, 1)
      assert.equal(filteredDup.turns.length, 2)

      // Full sync across all sessions and archived_sessions:
      const fullSync = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.equal(fullSync.scannedSessions, 3)
      assert.equal(fullSync.turns.length, 4)
      assert.ok(fullSync.turns.some((t) => t.turnId === `${sidSessionsZst}:t-unclosed`))
      assert.ok(fullSync.turns.some((t) => t.turnId === `${sidArchivedZst}:t-arch-1`))
      assert.ok(fullSync.turns.some((t) => t.turnId === `${sidDup}:t-dup-1`))
      assert.ok(fullSync.turns.some((t) => t.turnId === `${sidDup}:t-dup-2`))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('resolves compressed .jsonl.zst transcripts in Stop/SessionEnd hooks and fails open cleanly on PostToolUse and corrupt .jsonl.zst files', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-zst-hooks-'))
    try {
      const codexHome = path.join(tmpDir, '.codex')
      const sessionDir = path.join(codexHome, 'sessions', '2026', '12', '28')
      const archivedDir = path.join(codexHome, 'archived_sessions')
      await mkdir(sessionDir, { recursive: true })
      await mkdir(archivedDir, { recursive: true })

      const sidHookInPlace = '66666666-1111-2222-3333-777777777777'
      const missingJsonlPath = path.join(
        sessionDir,
        `rollout-2026-12-28T04-00-00-${sidHookInPlace}.jsonl`
      )
      const inPlaceZstPath = `${missingJsonlPath}.zst`
      const makeRolloutRaw = (sid: string, turnId: string) =>
        [
          JSON.stringify({
            timestamp: '2026-12-28T04:00:00.000Z',
            type: 'session_meta',
            payload: {
              id: sid,
              cwd: '/tmp/hook-zst-proj',
              originator: 'codex-tui',
              cli_version: '0.172.0',
              source: 'cli',
            },
          }),
          JSON.stringify({
            timestamp: '2026-12-28T04:00:01.000Z',
            type: 'turn_context',
            payload: { turn_id: turnId, model: 'gpt-6.1-sol' },
          }),
          JSON.stringify({
            timestamp: '2026-12-28T04:00:03.000Z',
            type: 'token_usage_record',
            payload: {
              turn_id: turnId,
              response_id: `resp_${turnId}`,
              usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 60, total_tokens: 1560 },
            },
          }),
        ].join('\n')

      await writeFile(
        inPlaceZstPath,
        zlib.zstdCompressSync(Buffer.from(makeRolloutRaw(sidHookInPlace, 't-inplace'), 'utf8'))
      )

      const sidArchivedOnly = '77777777-1111-2222-3333-888888888888'
      await writeFile(
        path.join(archivedDir, `rollout-2026-12-28T04-10-00-${sidArchivedOnly}.jsonl.zst`),
        zlib.zstdCompressSync(Buffer.from(makeRolloutRaw(sidArchivedOnly, 't-by-sid'), 'utf8'))
      )

      const adapter = createCodexAdapter({ codexHome, binaryName: null })
      const cursorStore = new FileCursorStore(path.join(tmpDir, 'cursors'))
      const realtimeCursorStore = new FileRealtimeCursorStore(path.join(tmpDir, 'rt-cursors'))

      // 1. Stop hook when original .jsonl transcript_path was already compressed in-place to .jsonl.zst (even without session_id):
      const stopInPlace = await adapter.handleHook({
        event: 'Stop',
        rawStdin: JSON.stringify({
          transcript_path: missingJsonlPath,
          hook_event_name: 'Stop',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        logger: noopLogger,
        now: new Date('2026-12-28T04:00:05.000Z'),
      })
      assert.equal(stopInPlace.turns.length, 1)
      assert.equal(stopInPlace.turns[0]?.turnId, `${sidHookInPlace}:t-inplace`)

      // 2. SessionEnd hook resolving archived .jsonl.zst purely by session_id (without transcript_path):
      const sessionEndBySid = await adapter.handleHook({
        event: 'SessionEnd',
        rawStdin: JSON.stringify({
          session_id: sidArchivedOnly,
          hook_event_name: 'SessionEnd',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        logger: noopLogger,
        now: new Date('2026-12-28T04:10:05.000Z'),
      })
      assert.equal(sessionEndBySid.turns.length, 1)
      assert.equal(sessionEndBySid.turns[0]?.turnId, `${sidArchivedOnly}:t-by-sid`)

      // 3. PostToolUse on a .jsonl.zst transcript fails open cleanly without corrupting realtimeCursorStore:
      await realtimeCursorStore.setMany(adapter.id, [
        {
          key: sidHookInPlace,
          byteOffset: 512,
          updatedAt: '2026-12-28T04:00:02.000Z',
          meta: { sessionId: sidHookInPlace, harness: 'codex-cli' },
        },
      ])
      const pulseOnZst = await adapter.handleHook({
        event: 'PostToolUse',
        rawStdin: JSON.stringify({
          session_id: sidHookInPlace,
          transcript_path: missingJsonlPath,
          hook_event_name: 'PostToolUse',
        }),
        cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(tmpDir, 'bin.js') },
        config: dummyConfig,
        cursorStore,
        realtimeCursorStore,
        logger: noopLogger,
        now: new Date('2026-12-28T04:00:06.000Z'),
      })
      assert.deepEqual(pulseOnZst, { turns: [], stdoutJson: {} })
      const preservedRtCursor = await realtimeCursorStore.get(adapter.id, sidHookInPlace)
      assert.equal(preservedRtCursor?.byteOffset, 512)

      // 4. Corrupt & truncated .jsonl.zst archives fail open without aborting collectTurns for sibling sessions:
      const corruptZstPath = path.join(
        sessionDir,
        'rollout-2026-12-28T04-20-00-88888888-1111-2222-3333-999999999999.jsonl.zst'
      )
      await writeFile(corruptZstPath, Buffer.from('not-a-valid-zstd-frame-at-all', 'utf8'))

      const validCompressed = zlib.zstdCompressSync(
        Buffer.from(
          makeRolloutRaw('99999999-1111-2222-3333-000000000000', 't-truncated') +
            '\n' +
            JSON.stringify({
              timestamp: '2026-12-28T04:25:00.000Z',
              type: 'response_item',
              payload: { pad: 'z'.repeat(100_000) },
            }),
          'utf8'
        )
      )
      const truncatedZstPath = path.join(
        archivedDir,
        'rollout-2026-12-28T04-25-00-99999999-1111-2222-3333-000000000000.jsonl.zst'
      )
      await writeFile(truncatedZstPath, validCompressed.subarray(0, validCompressed.length - 5))

      assert.deepEqual(await parseRolloutFile(corruptZstPath), [])
      assert.deepEqual(await parseRolloutFile(corruptZstPath, { preferCliDecompress: true }), [])
      assert.deepEqual(await parseRolloutFile(path.join(tmpDir, 'nonexistent.jsonl.zst')), [])
      assert.deepEqual(await parseRolloutFile(path.join(tmpDir, 'nonexistent.jsonl')), [])

      // Truncated archive either returns salvaged prefix lines or [] without throwing:
      const salvagedLines = await parseRolloutFile(truncatedZstPath)
      assert.ok(Array.isArray(salvagedLines))

      const resilientSync = await adapter.collectTurns({}, { cursorStore, logger: noopLogger })
      assert.ok(resilientSync.scannedSessions >= 2)
      assert.ok(resilientSync.turns.some((t) => t.turnId === `${sidHookInPlace}:t-inplace`))
      assert.ok(resilientSync.turns.some((t) => t.turnId === `${sidArchivedOnly}:t-by-sid`))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('stamps and verifies Codex hook runner plugin version', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-codex-ver-'))
    try {
      const codexHome = path.join(tmpDir, '.codex')
      const adapter = createCodexAdapter({ codexHome, binaryName: null })

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'bin.js'),
        pluginVersion: '0.1.5',
      })
      const outdated = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(outdated.installed, true)
      assert.equal(outdated.installedPluginVersion, '0.1.5')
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
})

it('keeps an active Windows turn open despite stale mtime and discovers updates with --since', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-stale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const adapter = createCodexAdapter({ codexHome: dir, platform: 'win32', binaryName: null })
  const cursorStore = new FileCursorStore(path.join(dir, 'cursors'))
  const file = path.join(dir, 'rollout-test.jsonl')
  const timestamp = new Date().toISOString()
  const stale = new Date(Date.now() - 15 * 60_000)
  const usage = (id: string) => ({
    type: 'token_usage_record',
    payload: { turn_id: 't', response_id: id, usage: { input_tokens: 5, output_tokens: 2 } },
  })
  const records = [
    { type: 'session_meta', payload: { id: 'test', source: 'cli' } },
    { type: 'turn_context', payload: { turn_id: 't', model: 'gpt-5' } },
    usage('first'),
  ]
  await writeFile(
    file,
    records.map((record) => JSON.stringify({ timestamp, ...record })).join('\n') + '\n'
  )
  await utimes(file, stale, stale)
  const collect = (since?: Date) =>
    adapter.collectTurns(
      { dataDir: dir, ...(since ? { since } : {}) },
      { cursorStore, logger: noopLogger }
    )
  const first = await collect()
  assert.equal(first.turns.length, 0)
  assert.equal(first.cursorUpdates?.length, 0)
  await appendFile(
    file,
    [usage('second'), { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } }]
      .map((record) => JSON.stringify({ timestamp, ...record }))
      .join('\n') + '\n'
  )
  await utimes(file, stale, stale)
  const second = await collect(new Date(Date.now() - 60_000))
  assert.equal(second.turns.length, 1)
  assert.equal(second.turns[0]?.turnId, 'test:t')
  assert.equal(second.turns[0]?.requests.length, 2)
})

it('retains timed items and call IDs in streamed files, and excludes only the approving branch', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-timing-'))
  try {
    const time = Date.parse('2026-01-01T00:00:00Z')
    const line = (ms: number, type: string, payload: object) =>
      JSON.stringify({ timestamp: new Date(time + ms).toISOString(), type, payload })
    const event = (ms: number, type: string, payload: object = {}) =>
      line(ms, 'event_msg', { type, turn_id: 't', ...payload })
    const raw = [
      event(0, 'task_started'),
      line(0, 'response_item', { type: 'function_call', name: 'shell', call_id: 'a' }),
      event(180000, 'exec_approval_request', { call_id: 'a' }),
      event(190000, 'item_completed', {
        item: { type: 'McpToolCall', id: 'b' },
        started_at_ms: time + 180000,
        completed_at_ms: time + 190000,
      }),
      event(7380000, 'exec_command_begin', { call_id: 'a' }),
      line(7500000, 'response_item', {
        type: 'function_call_output',
        call_id: 'a',
        output: 'private',
      }),
      line(7500000, 'token_usage_record', { turn_id: 't', usage: { input_tokens: 1 } }),
      event(7500000, 'task_complete', { duration_ms: 7500000 }),
    ].join('\n')
    const file = path.join(dir, 'turn.jsonl')
    await writeFile(file, raw)
    const streamed = await parseRolloutFile(file)
    assert.ok(!JSON.stringify(streamed).includes('private'))
    const { turns } = extractTurnsFromRollout(streamed)
    assert.deepEqual(turns, extractTurnsFromRollout(parseRolloutContent(raw)).turns)
    assert.equal(turns.length, 1)
    assert.equal(turns[0]?.durationMs, 310000)
    assert.equal(turns[0]?.durationSource, 'derived')
    assert.equal(turns[0]?.requests[0]?.durationMs, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('counts a silent 40-minute CommandExecution and ignores an unverified native total', () => {
  const t = Date.parse('2026-01-01T00:00:00Z')
  const ts = (ms: number) => new Date(t + ms).toISOString()
  const { turns } = extractTurnsFromRollout([
    {
      index: 0,
      entry: {
        type: 'event_msg',
        timestamp: ts(0),
        payload: { type: 'task_started', turn_id: 't' },
      },
    },
    {
      index: 1,
      entry: {
        type: 'event_msg',
        timestamp: ts(2400000),
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'a' },
          started_at_ms: t,
          completed_at_ms: t + 2400000,
        },
      },
    },
    {
      index: 2,
      entry: {
        type: 'token_usage_record',
        timestamp: ts(2400000),
        payload: { turn_id: 't', usage: { input_tokens: 1 } },
      },
    },
    {
      index: 3,
      entry: {
        type: 'event_msg',
        timestamp: ts(2400000),
        payload: { type: 'task_complete', turn_id: 't', duration_ms: 42 },
      },
    },
  ])
  assert.equal(turns[0]?.durationMs, 2400000)
  assert.equal(turns[0]?.durationSource, 'derived')
  assert.equal(turns[0]?.requests[0]?.durationMs, 0)
})
