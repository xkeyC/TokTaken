import { transformPulseToV2, transformTurnToV2 } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
  type HarnessHookContext,
} from '@toktaken/harness-core'
import {
  createClaudeCodeAdapter,
  extractTurnsFromTranscript,
  mapClaudeUsage,
  mergeTokTakenHooks,
  parseTranscriptContent,
  pruneTokTakenHooks,
} from '../src/index.js'

const SID = '11111111-2222-3333-4444-555555555555'
const T0 = Date.parse('2026-12-25T06:00:00.000Z')
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString()

const U1 = {
  input_tokens: 2,
  cache_creation_input_tokens: 29043,
  cache_read_input_tokens: 0,
  output_tokens: 241,
  output_tokens_details: { thinking_tokens: 19 },
  cache_creation: { ephemeral_1h_input_tokens: 29043, ephemeral_5m_input_tokens: 0 },
  service_tier: 'standard',
}
const U2 = {
  input_tokens: 5,
  cache_creation_input_tokens: 100,
  cache_read_input_tokens: 29043,
  output_tokens: 50,
}

function prompt(uuid: string, sec: number, turnIndex: number, text = 'do it'): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    sessionId: SID,
    timestamp: at(sec),
    cwd: '/tmp/demo-project',
    version: '2.1.358',
    turnOrigin: 'human',
    turnPosition: { promptIndex: turnIndex, turnIndex },
    message: { role: 'user', content: text },
  })
}

function assistant(
  id: string,
  sec: number,
  stop: string | null,
  usage: unknown,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `a-${id}-${sec}`,
    sessionId: SID,
    timestamp: at(sec),
    effort: 'medium',
    message: { id, model: 'claude-opus-5-6', stop_reason: stop, usage, content: [] },
    ...extra,
  })
}

function toolResult(sec: number, toolUseResult: unknown = { ok: true }): string {
  return JSON.stringify({
    type: 'user',
    uuid: `tr-${sec}`,
    sessionId: SID,
    timestamp: at(sec),
    toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
  })
}

function turnDuration(sec: number, durationMs: number): string {
  return JSON.stringify({
    type: 'system',
    subtype: 'turn_duration',
    sessionId: SID,
    timestamp: at(sec),
    durationMs,
  })
}

/** Lines 0-10: two settled turns (turn 2 recovers from a synthetic API error). */
const BASE_LINES = [
  prompt('u-1', 0, 1),
  assistant('msg_a', 2, 'tool_use', U1),
  assistant('msg_a', 3, 'tool_use', U1),
  toolResult(10, { agentId: 'sub1', totalTokens: 10 }),
  assistant('msg_b', 12, 'end_turn', U2),
  turnDuration(12.5, 12500),
  '{"type":"assistant","message":{', // malformed / partially written line
  prompt('u-2', 60, 2),
  assistant('synthetic', 61, 'stop_sequence', { input_tokens: 0, output_tokens: 0 }, {
    isApiErrorMessage: true,
    message: { id: 'syn', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
  }),
  assistant('msg_c', 65, 'end_turn', U2),
  turnDuration(66, 6000),
]

const OPTS = { sessionId: SID, harness: 'claude-code', strictSessionId: true } as const

describe('mapClaudeUsage', () => {
  it('maps Anthropic usage to canonical semantics with TTL tiers and reasoning subset', () => {
    assert.deepEqual(mapClaudeUsage(U1), {
      inputTokens: 2,
      outputTokens: 241,
      cacheReadTokens: 0,
      cacheWriteTokens: 29043,
      cacheWriteTiers: [{ ttlSeconds: 3600, tokens: 29043 }],
      reasoningTokens: 19,
    })
  })

  it('assigns untiered cache writes to the 5m tier and clamps reasoning to output', () => {
    const usage = mapClaudeUsage({
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_1h_input_tokens: 100 },
      output_tokens_details: { thinking_tokens: 99 },
    })
    assert.equal(usage.cacheWriteTokens, 300)
    assert.deepEqual(usage.cacheWriteTiers, [
      { ttlSeconds: 300, tokens: 200 },
      { ttlSeconds: 3600, tokens: 100 },
    ])
    assert.equal(usage.reasoningTokens, 5)
  })

  it('tolerates missing/null usage', () => {
    assert.deepEqual(mapClaudeUsage(null), {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
  })
})

describe('extractTurnsFromTranscript', () => {
  it('dedupes streamed entries, segments turns, skips malformed lines and synthetic errors', () => {
    const lines = parseTranscriptContent(BASE_LINES.join('\n'))
    assert.equal(lines.length, BASE_LINES.length - 1)
    const result = extractTurnsFromTranscript(lines, OPTS)

    assert.equal(result.turns.length, 2)
    assert.equal(result.highestReportedLineIndex, 10)
    assert.equal(result.pendingTurns, 0)
    assert.equal(result.agentTurnLinks.get('sub1'), `${SID}:u-1`)

    const [turn1, turn2] = result.turns
    assert.ok(turn1 && turn2)
    assert.equal(turn1.turnId, `${SID}:u-1`)
    assert.equal(turn1.status, 'completed')
    // No matching tool_use or API start in this older log. Preserve the two estimates.
    assert.equal(turn1.durationMs, 5000)
    assert.equal(turn1.durationSource, 'estimated')
    assert.equal(turn1.startedAt, at(0))
    assert.equal(turn1.requests.length, 2)
    const [r1, r2] = turn1.requests
    assert.ok(r1 && r2)
    assert.equal(r1.requestId, `${SID}:msg_a`)
    assert.equal(r1.model, 'claude-opus-5-6')
    assert.equal(r1.provider, 'anthropic')
    assert.equal(r1.reasoningEffort, 'medium')
    assert.equal(r1.type, 'main')
    assert.equal(r1.stopReason, 'tool_use')
    assert.equal(r1.durationMs, 3000)
    assert.equal(r1.usage.cacheWriteTokens, 29043) // counted once despite two streamed entries
    assert.equal(r1.tags?.serviceTier, 'standard')
    assert.equal(r2.startedAt, at(10))
    assert.equal(r2.durationMs, 2000)

    assert.equal(turn2.status, 'completed')
    assert.equal(turn2.requests.length, 1)
    assert.equal(turn2.requests[0]?.requestId, `${SID}:msg_c`)
  })

  it('marks a turn ending in a synthetic API error as error and settled', () => {
    const lines = parseTranscriptContent(
      [
        prompt('u-err', 0, 1),
        assistant('msg_ok', 2, 'tool_use', U2),
        assistant('syn_end', 4, 'stop_sequence', { input_tokens: 0, output_tokens: 0 }, {
          isApiErrorMessage: true,
          message: { id: 'syn_end', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
        }),
      ].join('\n')
    )
    const result = extractTurnsFromTranscript(lines, OPTS)
    assert.equal(result.pendingTurns, 0)
    assert.equal(result.turns.length, 1)
    assert.equal(result.turns[0]?.status, 'error')
    assert.equal(result.turns[0]?.requests.length, 1)
  })

  it('does not poison cursor or produce :cont: on first emission after an empty prompt', () => {
    const beforeReply = parseTranscriptContent([...BASE_LINES, prompt('u-empty', 120, 3)].join('\n'))
    const first = extractTurnsFromTranscript(beforeReply, { ...OPTS, finalizeLastTurn: true })
    assert.equal(first.turns.length, 2)
    assert.equal(first.highestReportedLineIndex, 10)

    const afterReply = parseTranscriptContent(
      [...BASE_LINES, prompt('u-empty', 120, 3), assistant('msg_r', 122, 'end_turn', U2)].join('\n')
    )
    const second = extractTurnsFromTranscript(afterReply, {
      ...OPTS,
      afterLineIndex: first.highestReportedLineIndex ?? -1,
    })
    assert.equal(second.turns.length, 1)
    assert.equal(second.turns[0]?.turnId, `${SID}:u-empty`)
  })

  it('holds back an in-progress trailing turn unless finalized, and resumes from the cursor', () => {
    const lines = parseTranscriptContent(
      [...BASE_LINES, prompt('u-3', 120, 3), assistant('msg_d', 121, 'tool_use', U2)].join('\n')
    )
    const pending = extractTurnsFromTranscript(lines, OPTS)
    assert.equal(pending.turns.length, 2)
    assert.equal(pending.pendingTurns, 1)
    assert.equal(pending.highestReportedLineIndex, 10)
    assert.equal(pending.latestTurnId, `${SID}:u-3`)

    const finalized = extractTurnsFromTranscript(lines, {
      ...OPTS,
      afterLineIndex: 10,
      finalizeLastTurn: true,
    })
    assert.equal(finalized.turns.length, 1)
    assert.equal(finalized.turns[0]?.turnId, `${SID}:u-3`)
    assert.equal(finalized.highestReportedLineIndex, 12)

    // Requests appended to an already-reported turn become a continuation turn.
    const grown = parseTranscriptContent(
      [
        ...BASE_LINES,
        prompt('u-3', 120, 3),
        assistant('msg_d', 121, 'tool_use', U2),
        toolResult(125),
        assistant('msg_e', 130, 'end_turn', U2),
      ].join('\n')
    )
    const cont = extractTurnsFromTranscript(grown, { ...OPTS, afterLineIndex: 12 })
    assert.equal(cont.turns.length, 1)
    assert.equal(cont.turns[0]?.turnId, `${SID}:u-3:cont:14`)
    assert.equal(cont.turns[0]?.requests[0]?.requestId, `${SID}:msg_e`)
    assert.equal(cont.turns[0]?.startedAt, at(125))
  })

  it('does not split turns on compact summaries and marks interrupted turns cancelled', () => {
    const lines = parseTranscriptContent(
      [
        prompt('u-1', 0, 1),
        assistant('msg_a', 1, 'tool_use', U2),
        JSON.stringify({
          type: 'user',
          uuid: 'compact',
          sessionId: SID,
          timestamp: at(5),
          isCompactSummary: true,
          turnOrigin: 'human',
          turnPosition: { promptIndex: 1, turnIndex: 1 },
          message: { role: 'user', content: 'summary...' },
        }),
        assistant('msg_b', 6, 'tool_use', U2),
        JSON.stringify({
          type: 'user',
          uuid: 'int',
          sessionId: SID,
          timestamp: at(7),
          message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
        }),
        JSON.stringify({ type: 'assistant', sessionId: 'other-session', message: { id: 'foreign' } }),
      ].join('\n')
    )
    const result = extractTurnsFromTranscript(lines, OPTS)
    assert.equal(result.turns.length, 1)
    assert.equal(result.turns[0]?.status, 'cancelled')
    assert.deepEqual(
      result.turns[0]?.requests.map((req) => req.requestId),
      [`${SID}:msg_a`, `${SID}:msg_b`]
    )
  })
})

describe('settings merge', () => {
  it('merges idempotently and prunes back to the original settings', () => {
    const original = {
      env: { FOO: 'bar' },
      model: 'opus',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] },
    }
    const spec = [
      { event: 'Stop', command: "'/x/toktaken-claude-code-hook.sh' Stop", timeoutSeconds: 15 },
      { event: 'SubagentStop', command: "'/x/toktaken-claude-code-hook.sh' SubagentStop", timeoutSeconds: 15 },
    ]
    const first = mergeTokTakenHooks(original, spec)
    assert.equal(first.changed, true)
    const second = mergeTokTakenHooks(first.settings, spec)
    assert.equal(second.changed, false)
    const stop = (second.settings.hooks as Record<string, unknown[]>).Stop
    assert.equal(stop?.length, 2)

    const pruned = pruneTokTakenHooks(second.settings)
    assert.equal(pruned.removed, 2)
    assert.deepEqual(pruned.settings, original)
  })

  it('refuses to modify malformed hooks containers', () => {
    assert.throws(() => mergeTokTakenHooks({ hooks: [] }, []))
    assert.throws(() =>
      mergeTokTakenHooks({ hooks: { Stop: {} } }, [{ event: 'Stop', command: 'x', timeoutSeconds: 1 }])
    )
  })
})

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-claude-test-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function writeFixtureProject(claudeDir: string): Promise<{ transcriptPath: string }> {
  const projectDir = path.join(claudeDir, 'projects', '-tmp-demo-project')
  const subDir = path.join(projectDir, SID, 'subagents')
  await mkdir(subDir, { recursive: true })
  const transcriptPath = path.join(projectDir, `${SID}.jsonl`)
  await writeFile(transcriptPath, `${BASE_LINES.join('\n')}\n`, 'utf8')
  await writeFile(
    path.join(subDir, 'agent-sub1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 's-u',
        sessionId: SID,
        isSidechain: true,
        agentId: 'sub1',
        timestamp: at(4),
        message: { role: 'user', content: 'explore the repo' },
      }),
      assistant('msg_s', 8, 'end_turn', U2, { isSidechain: true, agentId: 'sub1' }),
    ].join('\n'),
    'utf8'
  )
  await writeFile(path.join(subDir, 'agent-sub1.meta.json'), JSON.stringify({ agentType: 'Explore' }))
  return { transcriptPath }
}

async function makeCtx(
  dir: string,
  event: string,
  stdin: string,
  realtimeCursorStore?: FileRealtimeCursorStore
): Promise<HarnessHookContext> {
  const env = {
    TOKTAKEN_CONFIG_DIR: path.join(dir, 'tt-config'),
    TOKTAKEN_STATE_DIR: path.join(dir, 'tt-state'),
  }
  const paths = resolveReporterPaths({ env })
  return {
    event,
    rawStdin: stdin,
    cliCommand: { nodePath: process.execPath, cliEntryPath: path.join(dir, 'bin.js') },
    config: await loadReporterConfig({ paths, env }),
    cursorStore: new FileCursorStore(paths.cursorDir),
    realtimeCursorStore:
      realtimeCursorStore ?? new FileRealtimeCursorStore(paths.realtimeCursorDir),
    logger: createReporterLogger({ logFile: paths.logFile, debug: false }),
    now: new Date(),
  }
}

describe('ClaudeCodeHarnessAdapter', () => {
  it('installs/uninstalls hooks while preserving existing settings', async () => {
    await withTmp(async (dir) => {
      const claudeDir = path.join(dir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      const settingsPath = path.join(claudeDir, 'settings.json')
      const original = {
        env: { SOME_FLAG: '1' },
        model: 'opus',
        permissions: { allow: ['Bash(ls:*)'] },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo other' }] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
        },
      }
      await writeFile(settingsPath, JSON.stringify(original, null, 2))
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      const installOpts = {
        nodePath: process.execPath,
        cliEntryPath: path.join(dir, 'missing-bin.js'),
        targetDir: claudeDir,
      }

      const first = await adapter.install(installOpts)
      assert.equal(first.installed, true)
      const afterFirst = await readFile(settingsPath, 'utf8')
      const parsed = JSON.parse(afterFirst) as {
        env: unknown
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
      }
      assert.deepEqual(parsed.env, original.env)
      assert.equal(parsed.hooks.Stop?.length, 2)
      assert.equal(parsed.hooks.SubagentStop?.length, 1)
      assert.equal(parsed.hooks.SessionEnd?.length, 1)
      assert.equal(parsed.hooks.PostToolUse?.length, 1)
      assert.match(parsed.hooks.SubagentStop?.[0]?.hooks[0]?.command ?? '', /SubagentStop$/)
      assert.match(parsed.hooks.PostToolUse?.[0]?.hooks[0]?.command ?? '', /PostToolUse$/)

      const second = await adapter.install(installOpts)
      assert.match(second.details.join('\n'), /already up to date/)
      assert.equal(await readFile(settingsPath, 'utf8'), afterFirst)

      const status = await adapter.getStatus({ targetDir: claudeDir })
      assert.equal(status.installed, true)
      assert.equal(status.detected, true)

      // Runner is fail-open: missing CLI and failing CLI both yield exactly `{}` and fully
      // drain stdin (a large payload would otherwise surface EPIPE to the writer).
      const runner = path.join(claudeDir, 'hooks', 'toktaken-claude-code-hook.sh')
      const bigPayload = JSON.stringify({ session_id: SID, padding: 'x'.repeat(1 << 20) })
      assert.equal(execFileSync('sh', [runner, 'Stop'], { input: bigPayload }).toString(), '{}\n')
      const failing = path.join(dir, 'failing.js')
      await writeFile(failing, "process.stdout.write('garbage'); process.exit(3)\n")
      await adapter.install({ ...installOpts, cliEntryPath: failing })
      assert.equal(execFileSync('sh', [runner, 'Stop'], { input: bigPayload }).toString(), '{}\n')
      // A working CLI receives the payload intact via the pipe.
      const echoing = path.join(dir, 'echoing.js')
      const received = path.join(dir, 'received.json')
      await writeFile(
        echoing,
        `let d='';process.stdin.on('data',(c)=>d+=c).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(received)},d);process.stdout.write('noise')})\n`
      )
      await writeFile(path.join(dir, 'package.json'), '{"type":"commonjs"}')
      await adapter.install({ ...installOpts, cliEntryPath: echoing })
      assert.equal(execFileSync('sh', [runner, 'Stop'], { input: bigPayload }).toString(), '{}\n')
      assert.equal(await readFile(received, 'utf8'), bigPayload)

      const removed = await adapter.uninstall({ targetDir: claudeDir })
      assert.equal(removed.removed, true)
      assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), original)
      assert.equal(existsSync(runner), false)
      assert.equal((await adapter.getStatus({ targetDir: claudeDir })).installed, false)
    })
  })

  it('refuses to install over an unparseable settings.json', async () => {
    await withTmp(async (dir) => {
      const settingsPath = path.join(dir, 'settings.json')
      await writeFile(settingsPath, '{ not json')
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      await assert.rejects(
        adapter.install({ nodePath: process.execPath, cliEntryPath: 'x', targetDir: dir })
      )
      assert.equal(await readFile(settingsPath, 'utf8'), '{ not json')
    })
  })

  it('reports main and subagent turns on Stop, linking parents and honoring cursors', async () => {
    await withTmp(async (dir) => {
      const claudeDir = path.join(dir, '.claude')
      const { transcriptPath } = await writeFixtureProject(claudeDir)
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      const stdin = JSON.stringify({
        session_id: SID,
        transcript_path: transcriptPath,
        cwd: dir,
        hook_event_name: 'Stop',
        stop_hook_active: false,
      })

      const ctx = await makeCtx(dir, 'Stop', stdin)
      const out = await adapter.handleHook(ctx)
      assert.deepEqual(out.stdoutJson, {})
      assert.equal(out.turns.length, 3)
      const sub = out.turns.find((turn) => turn.tags?.transcript === 'subagent')
      assert.ok(sub)
      assert.equal(sub.parentTurnId, `${SID}:u-1`)
      assert.equal(sub.turnId, `${SID}:agent:sub1:s-u`)
      assert.equal(sub.requests[0]?.type, 'subagent')
      assert.equal(sub.requests[0]?.subagentRole, 'Explore')
      assert.equal(sub.harnessVersion, '2.1.358')
      assert.equal(sub.projectKey, 'demo-project')
      assert.equal(out.turns[0]?.harnessVersion, '2.1.358')
      assert.equal(out.turns[0]?.projectKey, 'demo-project')

      await ctx.cursorStore.setSessions(adapter.id, out.cursorUpdates ?? [])
      const again = await adapter.handleHook(await makeCtx(dir, 'Stop', stdin))
      assert.equal(again.turns.length, 0)
    })
  })

  it('fails open on bad stdin', async () => {
    await withTmp(async (dir) => {
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      for (const stdin of ['', 'not json', '[]', JSON.stringify({ session_id: SID })]) {
        const out = await adapter.handleHook(await makeCtx(dir, 'Stop', stdin))
        assert.deepEqual(out, { turns: [], stdoutJson: {} })
      }
    })
  })

  it('backfills via collectTurns and skips already-reported sessions', async () => {
    await withTmp(async (dir) => {
      const claudeDir = path.join(dir, '.claude')
      await writeFixtureProject(claudeDir)
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      const ctx = await makeCtx(dir, 'Stop', '')
      const deps = { cursorStore: ctx.cursorStore, logger: ctx.logger }

      const first = await adapter.collectTurns({}, deps)
      assert.equal(first.scannedSessions, 1)
      assert.equal(first.turns.length, 3)
      await ctx.cursorStore.setSessions(adapter.id, first.cursorUpdates)

      assert.equal((await adapter.collectTurns({}, deps)).turns.length, 0)
      assert.equal((await adapter.collectTurns({ includeReported: true }, deps)).turns.length, 3)
      assert.equal((await adapter.collectTurns({ sessionId: 'nope' }, deps)).scannedSessions, 0)
    })
  })

  it('throttles PostToolUse runner with 3s cooldown and extracts incremental realtime pulses without advancing durable turn cursors', async () => {
    await withTmp(async (dir) => {
      const claudeDir = path.join(dir, '.claude')
      const { transcriptPath } = await writeFixtureProject(claudeDir)
      await appendFile(
        path.join(path.dirname(transcriptPath), SID, 'subagents', 'agent-sub1.jsonl'),
        '\n',
        'utf8'
      )
      const adapter = createClaudeCodeAdapter({ homeDir: dir, binaryName: null })
      const rtStore = new FileRealtimeCursorStore(path.join(dir, 'rt-cursors'))

      const stdin = JSON.stringify({
        session_id: SID,
        transcript_path: transcriptPath,
        cwd: '/tmp/demo-project',
        hook_event_name: 'PostToolUse',
      })

      // 1. First PostToolUse pulse reads main transcript + subagent transcript incrementally.
      const ctx1 = await makeCtx(dir, 'PostToolUse', stdin, rtStore)
      const pulse1 = await adapter.handleHook(ctx1)
      assert.deepEqual(pulse1.stdoutJson, {})
      assert.equal(pulse1.turns.length, 0)
      assert.equal(pulse1.realtime?.length, 1)
      assert.equal(pulse1.realtime?.[0]?.harness, 'claude-code')
      assert.equal(pulse1.realtime?.[0]?.projectKey, 'demo-project')
      assert.deepEqual(
        pulse1.realtime?.[0]?.requests.map((r) => r.requestId).sort(),
        [`${SID}:msg_a`, `${SID}:msg_b`, `${SID}:msg_c`, `${SID}:msg_s`].sort()
      )
      await rtStore.setMany(adapter.id, pulse1.realtimeCursorUpdates ?? [])
      assert.equal(await ctx1.cursorStore.getSession(adapter.id, SID), null)

      // 2. Append one new mid-turn assistant message -> second PostToolUse emits ONLY the new message!
      await appendFile(
        transcriptPath,
        `${prompt('u-live', 90, 3)}\n${assistant('msg_live_mid', 92, 'tool_use', U2)}\n`,
        'utf8'
      )
      const pulse2 = await adapter.handleHook(await makeCtx(dir, 'PostToolUse', stdin, rtStore))
      assert.equal(pulse2.turns.length, 0)
      assert.deepEqual(
        pulse2.realtime?.[0]?.requests.map((r) => r.requestId),
        [`${SID}:msg_live_mid`]
      )
      await rtStore.setMany(adapter.id, pulse2.realtimeCursorUpdates ?? [])

      // 3. Stop hook afterwards still collects ALL durable turns because FileCursorStore was untouched!
      const stopCtx = await makeCtx(
        dir,
        'Stop',
        JSON.stringify({
          session_id: SID,
          transcript_path: transcriptPath,
          cwd: '/tmp/demo-project',
          hook_event_name: 'Stop',
        }),
        rtStore
      )
      const stopOut = await adapter.handleHook(stopCtx)
      assert.equal(stopOut.turns.length, 4)
      const mask = Buffer.alloc(32)
      const wireRequests = stopOut.turns.flatMap((turn) => {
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


      const noId = JSON.parse(assistant('missing', 93, 'end_turn', U2))
      delete noId.message.id
      await appendFile(transcriptPath, JSON.stringify(noId) + '\n')
      const skip = await adapter.handleHook(await makeCtx(dir, 'PostToolUse', stdin, rtStore))
      assert.equal(skip.realtime?.length ?? 0, 0)
      // 4. Verify runner script 3-second cooldown on burst PostToolUse invocations.
      const counterFile = path.join(dir, 'pulse-count.log')
      const stampFile = path.join(dir, 'pulse.ts')
      const fakeCli = path.join(dir, 'count-cli.js')
      await writeFile(path.join(dir, 'package.json'), '{"type":"commonjs"}')
      await writeFile(
        fakeCli,
        `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'hit\\n')\n`
      )
      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: fakeCli,
        targetDir: claudeDir,
      })
      const runner = adapter.getRunnerPath(claudeDir)
      const env = { ...process.env, TOKTAKEN_PULSE_STAMP_FILE: stampFile }
      assert.equal(execFileSync('sh', [runner, 'PostToolUse'], { input: '{}', env }).toString(), '{}\n')
      assert.equal(execFileSync('sh', [runner, 'PostToolUse'], { input: '{}', env }).toString(), '{}\n')
      await new Promise((r) => setTimeout(r, 120))
      const hits = (await readFile(counterFile, 'utf8')).trim().split('\n').filter(Boolean)
      assert.equal(hits.length, 1)
    })
  })

  it('detects outdated and legacy unstamped Claude Code hook runners', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cc-ver-'))
    try {
      const claudeDir = path.join(dir, '.claude')
      const adapter = createClaudeCodeAdapter({ claudeConfigDir: claudeDir, binaryName: null })

      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: path.join(dir, 'bin.js'),
        pluginVersion: '0.2.0',
      })
      const upToDate = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(upToDate.installed, true)
      assert.equal(upToDate.installedPluginVersion, '0.2.0')
      assert.equal(upToDate.pluginUpdateAvailable, false)

      const newerExpected = await adapter.getStatus({ expectedPluginVersion: '0.3.0' })
      assert.equal(newerExpected.installedPluginVersion, '0.2.0')
      assert.equal(newerExpected.bundledPluginVersion, '0.3.0')
      assert.equal(newerExpected.pluginUpdateAvailable, true)

      // Legacy runner without version header is flagged as outdated with null version.
      await writeFile(adapter.getRunnerPath(), '#!/usr/bin/env sh\nprintf "{}\\n"\n', 'utf8')
      const legacy = await adapter.getStatus({ expectedPluginVersion: '0.2.0' })
      assert.equal(legacy.installed, true)
      assert.equal(legacy.installedPluginVersion, null)
      assert.equal(legacy.pluginUpdateAvailable, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

it('keeps a pending question in one turn across a short or multi-week wait and ignores wall duration', () => {
  for (const wait of [10, 7200, 35 * 86400]) {
    const before = [
      prompt('approval', 0, 1),
      JSON.stringify({ type: 'api-request', id: 'api1', timestamp: at(0) }),
      assistant('first', 180, 'tool_use', U1, {
        requestRef: 'api1',
        message: {
          id: 'first',
          stop_reason: 'tool_use',
          usage: U1,
          content: [{ type: 'tool_use', id: 'x', name: 'AskUserQuestion' }],
        },
      }),
    ]
    const pending = extractTurnsFromTranscript(parseTranscriptContent(before.join('\n')), {
      ...OPTS,
      finalizeLastTurn: true,
    })
    assert.equal(pending.pendingTurns, 1)
    assert.equal(pending.highestReportedLineIndex, null)
    const lines = [
      ...before,
      toolResult(180 + wait),
      JSON.stringify({ type: 'api-request', id: 'api2', timestamp: at(180 + wait) }),
      assistant('last', 300 + wait, 'end_turn', U2, { requestRef: 'api2' }),
      turnDuration(300 + wait, (300 + wait) * 1000),
    ]
    const result = extractTurnsFromTranscript(parseTranscriptContent(lines.join('\n')), OPTS)
    assert.equal(result.turns.length, 1)
    const turn = result.turns[0]!
    assert.equal(turn.startedAt, at(0))
    assert.equal(turn.endedAt, at(300 + wait))
    assert.equal(turn.durationMs, 300_000)
    assert.equal(turn.durationSource, 'derived')
    assert.deepEqual(
      turn.requests.map((req) => req.durationMs),
      [180_000, 120_000]
    )
  }
})

it('counts evidenced automatic backoff separately from a silent API request', () => {
  const lines = [
    prompt('retry', 0, 1),
    JSON.stringify({
      type: 'system',
      subtype: 'api_error',
      retryInMs: 2_400_000,
      timestamp: at(0),
    }),
    JSON.stringify({ type: 'api-request', id: 'r', timestamp: at(2400) }),
    assistant('response', 2760, 'end_turn', U2, { requestRef: 'r' }),
    turnDuration(2760, 5000),
  ]
  const [turn] = extractTurnsFromTranscript(parseTranscriptContent(lines.join('\n')), OPTS).turns
  assert.equal(turn?.durationMs, 2_760_000)
  assert.equal(turn?.durationSource, 'derived')
  assert.equal(turn?.requests[0]?.durationMs, 360_000)
})

it('estimates consecutive short inferences before their own tool dispatches', () => {
  const dispatch = (id: string, sec: number) =>
    assistant(id, sec, 'tool_use', U1, {
      message: {
        id,
        usage: U1,
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'x', name: 'Bash' }],
      },
    })
  const lines = [
    prompt('short', 0, 1),
    dispatch('a', 2),
    toolResult(3),
    dispatch('b', 5),
    toolResult(6),
    assistant('last', 8, 'end_turn', U2),
  ]
  const [turn] = extractTurnsFromTranscript(parseTranscriptContent(lines.join('\n')), OPTS).turns
  assert.deepEqual(
    turn?.requests.map((req) => req.durationMs),
    [2000, 2000, 2000]
  )
  assert.equal(turn?.durationMs, 8000)
  assert.equal(turn?.durationSource, 'estimated')
})
