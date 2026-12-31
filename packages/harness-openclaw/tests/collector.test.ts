import { transformTurnToV2 } from '@toktaken/harness-core'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  OpenClawTelemetryCollector,

  resolveOpenClawSessionId,
  type OpenClawCollectedEmission,
} from '../src/index.js'

describe('OpenClawTelemetryCollector', () => {
  it('reconciles model_call timing, tool active duration, and per-message agent_end usage without double-counting llm_output', () => {
    const emissions: OpenClawCollectedEmission[] = []
    const collector = new OpenClawTelemetryCollector({
      harnessVersion: '2026.12.23',
      delegatedHarnessMode: 'auto',
      llmOutputGraceMs: 500,
      onEmission: (e) => emissions.push(e),
    })

    const t0 = Date.parse('2026-12-28T10:00:00.000Z')
    const ctx = {
      runId: 'run-1',
      agentId: 'main',
      sessionId: 'sess-alpha-001',
      sessionKey: 'agent:main:main',
      workspaceDir: '/Users/dev/projects/toktaken',
      agentHarnessId: 'openclaw',
      modelProviderId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    }

    // Call 1: 0s -> 1.2s
    collector.onModelCallStarted(
      { runId: 'run-1', callId: 'c1', provider: 'anthropic', model: 'claude-sonnet-4-6' },
      ctx,
      t0
    )
    collector.onModelCallEnded(
      {
        runId: 'run-1',
        callId: 'c1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 1200,
        timeToFirstByteMs: 320,
        outcome: 'completed',
      },
      ctx,
      t0 + 1200
    )

    // Tool 1 (normal autonomous tool): 1.2s -> 1.7s (500ms active)
    collector.onBeforeToolCall({ runId: 'run-1', toolCallId: 'tc1', toolName: 'read_file' }, ctx, t0 + 1200)
    collector.onAfterToolCall(
      { runId: 'run-1', toolCallId: 'tc1', toolName: 'read_file', durationMs: 500 },
      ctx,
      t0 + 1700
    )

    // Human-wait tool (paused for 60s): 1.7s -> 61.7s (MUST be excluded from active duration!)
    collector.onBeforeToolCall({ runId: 'run-1', toolCallId: 'tc2', toolName: 'ask_user' }, ctx, t0 + 1700)
    collector.onAfterToolCall(
      { runId: 'run-1', toolCallId: 'tc2', toolName: 'ask_user', durationMs: 60_000 },
      ctx,
      t0 + 61_700
    )

    // Call 2: 61.7s -> 63.0s (1300ms active)
    collector.onModelCallStarted(
      { runId: 'run-1', callId: 'c2', provider: 'anthropic', model: 'claude-sonnet-4-6' },
      ctx,
      t0 + 61_700
    )
    collector.onModelCallEnded(
      {
        runId: 'run-1',
        callId: 'c2',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 1300,
        timeToFirstByteMs: 280,
        outcome: 'completed',
      },
      ctx,
      t0 + 63_000
    )

    // llm_output fires with attempt aggregate + lastAssistant (should be buffered, NOT emitted yet)
    const buffered = collector.onLlmOutput(
      {
        runId: 'run-1',
        sessionId: 'sess-alpha-001',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        usage: { input: 2500, output: 900, cacheRead: 1000, cacheWrite: 200 },
        lastAssistant: {
          id: 'entry-a2',
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          usage: { input: 1500, output: 500, cacheRead: 600, cacheWrite: 0 },
        },
      },
      ctx,
      t0 + 63_010
    )
    assert.equal(buffered, null)
    assert.equal(emissions.length, 0)

    // agent_end arrives with full session history (including earlier turn + current turn)
    const emitted = collector.onAgentEnd(
      {
        runId: 'run-1',
        success: true,
        durationMs: 63_020,
        messages: [
          { id: 'old-u1', role: 'user', content: 'old question' },
          {
            id: 'old-a1',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            usage: { input: 9999, output: 9999 },
          },
          { id: 'u2', role: 'user', content: 'current question' },
          {
            id: 'entry-a1',
            role: 'assistant',
            provider: 'anthropic',
            model: 'anthropic/claude-sonnet-4-6',
            stopReason: 'tool_use',
            timestamp: t0 + 1200,
            usage: { input: 1000, output: 400, cacheRead: 400, cacheWrite5m: 150, cacheWrite1h: 50 },
          },
          {
            id: 'entry-a2',
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            stopReason: 'end_turn',
            timestamp: t0 + 63_000,
            usage: { input: 1500, output: 500, cacheRead: 600, reasoningTokens: 120 },
          },
          {
            id: 'mirror-1',
            role: 'assistant',
            provider: 'openclaw',
            model: 'delivery-mirror',
            usage: { input: 10, output: 10 },
          },
        ],
      },
      { ...ctx, completedTurn: { sessionId: 'sess-alpha-001', entryId: 'entry-a2' } },
      t0 + 63_020
    )

    assert.ok(emitted)
    assert.equal(emissions.length, 1)

    const { turn, realtime } = emitted
    assert.equal(turn.harness, 'openclaw')
    assert.equal(turn.sessionId, 'sess-alpha-001')
    assert.equal(turn.turnId, 'sess-alpha-001:entry:entry-a2')
    assert.equal(turn.projectKey, 'toktaken')
    assert.equal(turn.status, 'completed')
    // Natural wall-clock timestamps preserved across the 60s human pause
    assert.equal(turn.startedAt, new Date(t0).toISOString())
    assert.equal(turn.endedAt, new Date(t0 + 63_020).toISOString())
    // Active autonomous work = 1200ms (call 1) + 500ms (read_file) + 1300ms (call 2) = 3000ms (60s human wait excluded!)
    assert.equal(turn.durationMs, 3000)
    assert.equal(turn.durationSource, 'derived')

    // Exactly 2 real assistant requests (old turn sliced off, delivery-mirror excluded, llm_output NOT double-counted!)
    assert.equal(turn.requests.length, 2)
    assert.equal(turn.requests[0]!.requestId, 'sess-alpha-001:entry-a1')
    assert.equal(turn.requests[0]!.model, 'claude-sonnet-4-6')
    assert.equal(turn.requests[0]!.provider, 'anthropic')
    assert.equal(turn.requests[0]!.durationMs, 1200)
    assert.equal(turn.requests[0]!.ttftMs, 320)
    assert.equal(turn.requests[0]!.usage.inputTokens, 1000)
    assert.equal(turn.requests[0]!.usage.outputTokens, 400)
    assert.equal(turn.requests[0]!.usage.cacheWriteTokens, 200)
    assert.deepEqual(turn.requests[0]!.usage.cacheWriteTiers, [
      { ttlSeconds: 300, tokens: 150 },
      { ttlSeconds: 3600, tokens: 50 },
    ])

    assert.equal(turn.requests[1]!.requestId, 'sess-alpha-001:entry-a2')
    assert.equal(turn.requests[1]!.durationMs, 1300)
    assert.equal(turn.requests[1]!.ttftMs, 280)
    assert.equal(turn.requests[1]!.usage.inputTokens, 1500)
    assert.equal(turn.requests[1]!.usage.outputTokens, 500)
    assert.equal(turn.requests[1]!.usage.reasoningTokens, 120)

    assert.ok(realtime)
    assert.equal(realtime.requests.length, 2)

    // Replay of identical runId or turnId is deduplicated
    const replay = collector.onAgentEnd(
      { runId: 'run-1', success: true, messages: [] },
      { ...ctx, completedTurn: { sessionId: 'sess-alpha-001', entryId: 'entry-a2' } },
      t0 + 64_000
    )
    assert.equal(replay, null)
    assert.equal(emissions.length, 1)

    collector.dispose()
  })

  it('never double-counts llm_output attemptUsage + lastAssistant and never fabricates per-request rows when agent_end has no messages', () => {
    const collector = new OpenClawTelemetryCollector({ llmOutputGraceMs: 0 })
    const t0 = Date.parse('2026-12-28T11:00:00.000Z')
    const ctx = {
      runId: 'run-incog',
      sessionId: 'sess-incog-1',
      modelProviderId: 'openai-codex',
      modelId: 'gpt-5.4-xhigh',
    }

    // Two model calls happened, then only llm_output arrived (incognito / older host)
    collector.onModelCallStarted({ runId: 'run-incog', callId: 'c1' }, ctx, t0)
    collector.onModelCallEnded({ runId: 'run-incog', callId: 'c1', durationMs: 800, outcome: 'completed' }, ctx, t0 + 800)
    collector.onModelCallStarted({ runId: 'run-incog', callId: 'c2' }, ctx, t0 + 900)
    collector.onModelCallEnded({ runId: 'run-incog', callId: 'c2', durationMs: 700, outcome: 'completed' }, ctx, t0 + 1600)

    const emitted = collector.onLlmOutput(
      {
        runId: 'run-incog',
        sessionId: 'sess-incog-1',
        provider: 'openai-codex',
        model: 'gpt-5.4-xhigh',
        usage: { input: 2000, output: 600, cacheRead: 300 },
        lastAssistant: {
          id: 'last-msg',
          role: 'assistant',
          usage: { input: 1100, output: 350, cacheRead: 200 },
        },
      },
      ctx,
      t0 + 1610
    )

    assert.ok(emitted)
    // Must emit AT MOST ONE turn-summary request using attemptUsage ONLY (2000/600, NOT 3100/950!)
    assert.equal(emitted.realtime, undefined)
    assert.equal(emitted.turn.requests.length, 1)
    assert.equal(emitted.turn.requests[0]!.usage.inputTokens, 2000)
    assert.equal(emitted.turn.requests[0]!.usage.outputTokens, 600)
    assert.equal(emitted.turn.requests[0]!.usage.cacheReadTokens, 300)
    assert.equal(emitted.turn.requests[0]!.model, 'gpt-5.4')
    assert.equal(emitted.turn.requests[0]!.provider, 'openai')
    assert.equal(emitted.turn.requests[0]!.reasoningEffort, 'xhigh')
    assert.equal(emitted.turn.requests[0]!.tags?.usageGranularity, undefined)
    // Multi-call turn duration must NOT be attributed to a single request row
    assert.equal(emitted.turn.requests[0]!.durationMs, 0)
    // Turn active duration still sums the two observed model calls (800 + 700 = 1500ms)
    assert.equal(emitted.turn.durationMs, 1500)

    // Case 2: only lastAssistant.usage available after 2 calls -> tagged last_call_only
    const collector2 = new OpenClawTelemetryCollector({ llmOutputGraceMs: 0 })
    const ctx2 = { runId: 'run-last-only', sessionId: 'sess-incog-2' }
    collector2.onModelCallEnded({ runId: 'run-last-only', callId: 'c1', durationMs: 400, outcome: 'completed' }, ctx2, t0 + 400)
    collector2.onModelCallEnded({ runId: 'run-last-only', callId: 'c2', durationMs: 500, outcome: 'completed' }, ctx2, t0 + 1000)
    const emitted2 = collector2.onLlmOutput(
      {
        runId: 'run-last-only',
        sessionId: 'sess-incog-2',
        model: 'gpt-5.4',
        usage: { usageReport: { state: 'unavailable' } },
        lastAssistant: {
          id: 'last-only-msg',
          role: 'assistant',
          model: 'gpt-5.4',
          usage: { input: 500, output: 100 },
        },
      },
      ctx2,
      t0 + 1010
    )
    assert.ok(emitted2)
    assert.equal(emitted2.realtime, undefined)
    assert.equal(emitted2.turn.requests.length, 1)
    assert.equal(emitted2.turn.requests[0]!.tags?.usageGranularity, undefined)
    assert.equal(emitted2.turn.requests[0]!.usage.inputTokens, 500)
    assert.equal(emitted2.turn.requests[0]!.durationMs, 0)

    collector.dispose()
    collector2.dispose()
  })

  it('records failed retry attempts, subagent parent correlation, and run_stopped / gateway_stop flushes', () => {
    const collector = new OpenClawTelemetryCollector({ llmOutputGraceMs: 500 })
    const t0 = Date.parse('2026-12-28T12:00:00.000Z')

    // Parent turn sets active turn hint on requesterSessionKey
    const parentCtx = {
      runId: 'parent-run',
      sessionId: 'parent-sess',
      sessionKey: 'agent:main:main',
    }
    collector.onModelCallEnded(
      {
        runId: 'parent-run',
        callId: 'err-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 250,
        outcome: 'error',
        errorCategory: 'rate_limit',
        failureKind: 'provider_429',
      },
      parentCtx,
      t0 + 250
    )
    collector.onModelCallEnded(
      {
        runId: 'parent-run',
        callId: 'ok-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 900,
        outcome: 'completed',
      },
      parentCtx,
      t0 + 1150
    )
    const parentEmission = collector.onAgentEnd(
      {
        runId: 'parent-run',
        success: true,
        messages: [
          {
            id: 'p-msg-1',
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            usage: { input: 400, output: 100 },
          },
        ],
      },
      { ...parentCtx, completedTurn: { sessionId: 'parent-sess', entryId: 'p-msg-1' } },
      t0 + 1160
    )
    assert.ok(parentEmission)
    assert.equal(parentEmission.turn.requests.length, 2)
    assert.equal(parentEmission.turn.requests[0]!.status, 'ok')
    assert.equal(parentEmission.turn.requests[1]!.status, 'error')
    assert.equal(parentEmission.turn.requests[1]!.errorCode, 'provider_429')
    assert.equal(parentEmission.turn.requests[1]!.usage.inputTokens, 0)

    // Spawn subagent linked to parent sessionKey
    collector.onSubagentSpawned(
      {
        runId: 'child-run',
        childSessionKey: 'agent:researcher:subagent:xyz',
        agentId: 'researcher',
        resolvedProvider: 'google',
        resolvedModel: 'gemini-2.5-pro',
      },
      {
        runId: 'child-run',
        childSessionKey: 'agent:researcher:subagent:xyz',
        requesterSessionKey: 'agent:main:main',
      },
      t0 + 1200
    )

    const childCtx = {
      runId: 'child-run',
      sessionId: 'child-sess-1',
      sessionKey: 'agent:researcher:subagent:xyz',
    }
    collector.onLlmOutput(
      {
        runId: 'child-run',
        sessionId: 'child-sess-1',
        usage: { input: 300, output: 120 },
      },
      childCtx,
      t0 + 2000
    )
    const childEmission = collector.onSubagentEnded(
      {
        runId: 'child-run',
        targetSessionKey: 'agent:researcher:subagent:xyz',
        endedAt: t0 + 2050,
      },
      childCtx,
      t0 + 2050
    )
    assert.ok(childEmission)
    assert.equal(childEmission.turn.parentTurnId, parentEmission.turn.turnId)
    assert.equal(childEmission.turn.requests[0]!.type, 'subagent')
    assert.equal(childEmission.turn.requests[0]!.subagentRole, 'subagent')
    const wire = transformTurnToV2(childEmission.turn, Buffer.alloc(32))
    assert.ok(wire.ok)
    assert.match(wire.payload.tags?.agentId ?? '', /^[0-9a-f]{32}$/)
    assert.doesNotMatch(JSON.stringify(wire.payload), /researcher/)
    assert.equal(childEmission.turn.requests[0]!.model, 'gemini-2.5-pro')

    // Run stopped cancels buffered run cleanly
    collector.onLlmOutput(
      { runId: 'stopped-run', sessionId: 'sess-stop', model: 'gpt-5.4', usage: { input: 50, output: 10 } },
      { runId: 'stopped-run', sessionId: 'sess-stop', sessionKey: 'agent:main:stop' },
      t0 + 3000
    )
    const stopped = collector.onRunStopped({ runIds: ['stopped-run'] }, t0 + 3100)
    assert.equal(stopped.length, 1)
    assert.equal(stopped[0]!.turn.status, 'cancelled')

    // Gateway stop flushes any remaining buffered runs
    collector.onLlmOutput(
      { runId: 'gw-run', sessionId: 'sess-gw', model: 'gpt-5.4', usage: { input: 80, output: 20 } },
      { runId: 'gw-run', sessionId: 'sess-gw' },
      t0 + 4000
    )
    const flushed = collector.onGatewayStop(t0 + 4100)
    assert.equal(flushed.length, 1)
    assert.equal(flushed[0]!.turn.turnId, 'sess-gw:run:gw-run')

    collector.dispose()
  })

  it('deduplicates delegated Codex/Claude/Pi turns based on delegatedHarnessMode and sibling adapter presence', () => {
    const t0 = Date.parse('2026-12-28T13:00:00.000Z')
    const makeCollector = (mode: 'auto' | 'skip' | 'include', installed: Set<string>) =>
      new OpenClawTelemetryCollector({
        delegatedHarnessMode: mode,
        llmOutputGraceMs: 0,
        isSiblingHarnessInstalled: (sibling) => installed.has(sibling),
      })

    const delegatedEvent = {
      runId: 'del-1',
      sessionId: 'sess-del-1',
      harnessId: 'codex',
      model: 'gpt-5.4',
      usage: { input: 500, output: 200 },
    }
    const delegatedCtx = { runId: 'del-1', sessionId: 'sess-del-1', agentHarnessId: 'codex' }

    // auto + codex sibling installed -> skipped to prevent double billing!
    const cAutoInstalled = makeCollector('auto', new Set(['codex']))
    assert.equal(cAutoInstalled.onLlmOutput(delegatedEvent, delegatedCtx, t0), null)

    // auto + codex sibling NOT installed -> recorded with delegatedHarness tag!
    const cAutoMissing = makeCollector('auto', new Set())
    const recordedAuto = cAutoMissing.onLlmOutput(delegatedEvent, delegatedCtx, t0)
    assert.ok(recordedAuto)
    assert.equal(recordedAuto.turn.tags?.delegatedHarness, 'codex')

    // skip + codex NOT installed -> still skipped
    const cSkip = makeCollector('skip', new Set())
    assert.equal(cSkip.onLlmOutput(delegatedEvent, delegatedCtx, t0), null)

    // include + codex installed -> still recorded
    const cInclude = makeCollector('include', new Set(['codex']))
    const recordedInclude = cInclude.onLlmOutput(delegatedEvent, delegatedCtx, t0)
    assert.ok(recordedInclude)
    assert.equal(recordedInclude.turn.tags?.delegatedHarness, 'codex')
  })

  it('enforces strict privacy whitelist and strips prompts, replies, tool payloads, credentials, and raw PII session keys', () => {
    const collector = new OpenClawTelemetryCollector({ llmOutputGraceMs: 500 })
    const t0 = Date.parse('2026-12-28T14:00:00.000Z')

    const SECRET_PROMPT = 'SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK'
    const SECRET_REPLY = 'CONFIDENTIAL_ASSISTANT_RESPONSE_42'
    const SECRET_TOOL_ARG = 'SELECT * FROM payroll WHERE ssn=123-45-6789'
    const SECRET_TOOL_OUT = 'sk-live-secret-token-abcdef123456'
    const SECRET_PHONE = '+15559876543'
    const SECRET_EMAIL = 'alice.ceo@private-corp.example'
    const SECRET_ERR_MSG = 'Authorization: Bearer top_secret_jwt_payload failed'

    const dirtyCtx = {
      runId: 'priv-run-1',
      agentId: 'main',
      sessionId: `whatsapp:${SECRET_PHONE}`,
      sessionKey: `agent:main:whatsapp:direct:${SECRET_PHONE}:${SECRET_EMAIL}`,
      senderId: SECRET_PHONE,
      chatId: 'group-secret-chat-999',
      accountId: SECRET_EMAIL,
      workspaceDir: '/tmp/workspace/my-project',
    }

    collector.onModelCallStarted(
      { runId: 'priv-run-1', callId: 'c1', provider: 'anthropic', model: 'claude-sonnet-4-6' },
      dirtyCtx,
      t0
    )
    collector.onModelCallEnded(
      {
        runId: 'priv-run-1',
        callId: 'c1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 600,
        outcome: 'completed',
        errorMessage: SECRET_ERR_MSG,
      },
      dirtyCtx,
      t0 + 600
    )
    collector.onBeforeToolCall(
      {
        runId: 'priv-run-1',
        toolCallId: 't1',
        toolName: 'bash',
        params: { command: SECRET_TOOL_ARG },
      },
      dirtyCtx,
      t0 + 610
    )
    collector.onAfterToolCall(
      {
        runId: 'priv-run-1',
        toolCallId: 't1',
        toolName: 'bash',
        durationMs: 100,
        result: { stdout: SECRET_TOOL_OUT },
        error: SECRET_ERR_MSG,
      },
      dirtyCtx,
      t0 + 710
    )

    const emission = collector.onAgentEnd(
      {
        runId: 'priv-run-1',
        success: true,
        error: SECRET_ERR_MSG,
        messages: [
          { id: 'u1', role: 'user', content: SECRET_PROMPT },
          {
            id: 'a1',
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            content: [
              { type: 'thinking', thinking: SECRET_REPLY },
              { type: 'text', text: SECRET_REPLY },
              { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: SECRET_TOOL_ARG } },
            ],
            errorMessage: SECRET_ERR_MSG,
            usage: { input: 200, output: 100 },
          },
          {
            id: 'tr1',
            role: 'toolResult',
            toolCallId: 't1',
            content: SECRET_TOOL_OUT,
          },
        ],
      },
      { ...dirtyCtx, completedTurn: { sessionId: dirtyCtx.sessionId, entryId: 'a1' } },
      t0 + 800
    )

    assert.ok(emission)
    const wire = transformTurnToV2(emission.turn, Buffer.alloc(32))
    assert.ok(wire.ok)
    const serialized = JSON.stringify(wire.payload)
    for (const forbidden of [
      SECRET_PROMPT,
      SECRET_REPLY,
      SECRET_TOOL_ARG,
      SECRET_TOOL_OUT,
      SECRET_PHONE,
      SECRET_EMAIL,
      SECRET_ERR_MSG,
      'group-secret-chat-999',
      'sk-live-secret',
      'Bearer',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Leaked forbidden string: ${forbidden}`)
    }

    // PII sessionId MUST be hashed deterministically
    assert.match(wire.payload.sessionId, /^[0-9a-f]{32}$/)
    assert.equal(
      resolveOpenClawSessionId(dirtyCtx.sessionId, dirtyCtx.sessionKey),
      emission.turn.sessionId
    )


    collector.dispose()
  })
})

it('does not pulse for a nested provider ID or invent a session for an unbound callback', () => {
  const collector = new OpenClawTelemetryCollector()
  const event = { messages: [{ message: { role: 'assistant', id: 'nested', model: 'gpt-5', usage: { input: 1, output: 2 } } }] }
  const ctx = { runId: 'run', completedTurn: { entryId: 'nested' }, sessionId: 'session' }
  const emission = collector.onAgentEnd(event, ctx)
  assert.ok(emission)
  assert.equal(emission.realtime, undefined)
  assert.equal(collector.onAgentEnd(event, { runId: 'unbound' }), null)
})
