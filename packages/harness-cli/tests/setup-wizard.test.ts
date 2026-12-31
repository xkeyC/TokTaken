import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { pluginPaths, createCodexAdapter } from '@toktaken/harness-codex'
import {
  HarnessRegistry,
  RelayServer,
  readStoredConfig,
  resolveReporterPaths,
  updateStoredConfig,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput } from '@toktaken/shared'
import {
  buildSurfacePaletteFromBgRgb,
  CLI_VERSION,
  createCliUi,
  createDefaultHarnessRegistry,
  displayWidth,
  getActiveSurfacePalette,
  probeTerminalSurfaceTheme,
  PromptCancelledError,
  resetThemeProbeCache,
  runCli,
  runConfirmPrompt,
  runMultiSelectPrompt,
  runSelectPrompt,
  stripAnsi,
  tryOpenBrowser,
  type MultiSelectPromptOptions,
  type PromptAdapter,
  type SelectPromptOptions,
  type TerminalInputStream,
  type TerminalOutputStream,
} from '../src/index.js'

interface ScriptedPromptOptions {
  texts?: string[]
  confirms?: boolean[]
  selects?: string[]
  multiSelects?: string[][]
  isInteractive?: boolean
}

function createScriptedPrompts(script: ScriptedPromptOptions) {
  const textQueue = [...(script.texts ?? [])]
  const confirmQueue = [...(script.confirms ?? [])]
  const selectQueue = [...(script.selects ?? [])]
  const multiSelectQueue = [...(script.multiSelects ?? [])]
  const seenSelectOptions: SelectPromptOptions<string>[] = []
  const seenMultiSelectOptions: MultiSelectPromptOptions<string>[] = []

  const adapter: PromptAdapter = {
    isInteractive: script.isInteractive ?? true,
    async text(options) {
      const next = textQueue.shift()
      if (next === undefined) {
        throw new Error(`Unexpected text prompt: ${options.message}`)
      }
      const resolved = next || options.defaultValue || ''
      if (options.validate) {
        const err = options.validate(resolved)
        if (err) throw new Error(`Validation failed in test script: ${err}`)
      }
      return resolved
    },
    async confirm(options) {
      const next = confirmQueue.shift()
      if (next === undefined) {
        throw new Error(`Unexpected confirm prompt: ${options.message}`)
      }
      return next
    },
    async select<T extends string = string>(options: SelectPromptOptions<T>) {
      if (options.options[1]?.value === 'full') return options.defaultValue!
      seenSelectOptions.push(options as unknown as SelectPromptOptions<string>)
      const next = selectQueue.shift()
      if (next === undefined) {
        throw new Error(`Unexpected select prompt: ${options.message}`)
      }
      const valid = options.options.some((item) => item.value === next)
      if (!valid) {
        throw new Error(
          `Scripted select value "${next}" is not in options [${options.options.map((o) => o.value).join(', ')}] for "${options.message}"`
        )
      }
      return next as T
    },
    async multiSelect<T extends string = string>(options: MultiSelectPromptOptions<T>) {
      seenMultiSelectOptions.push(options as unknown as MultiSelectPromptOptions<string>)
      const next = multiSelectQueue.shift()
      if (next === undefined) {
        throw new Error(`Unexpected multiSelect prompt: ${options.message}`)
      }
      return next as T[]
    },
  }

  return { adapter, seenSelectOptions, seenMultiSelectOptions }
}

type MockPollStep = 'pending' | 'approved' | 'denied' | 'expired' | 'exchanged' | 'network-error' | 'server-503'

function createMockDeviceAuthAndIngestFetch(options: {
  deviceKey: string
  deviceName?: string
  pollSequence?: MockPollStep[]
  sessionPollSequences?: MockPollStep[][]
  pollIntervalMs?: number
}) {
  let savedChallenge = ''
  let savedToken = ''
  let savedPollToken = ''
  let sessionCount = 0
  let currentPollQueue: MockPollStep[] = []
  const pollIntervalMs = options.pollIntervalMs ?? 10
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const ingestedTurns: TelemetryTurnIngestInput[] = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    calls.push({ url, body })

    if (url.endsWith('/api/v1/health')) {
      return new Response(
        JSON.stringify({
          data: { service: 'toktaken-api', telemetryDriver: 'postgres' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    if (url.endsWith('/api/v1/device-auth/sessions')) {
      sessionCount += 1
      savedChallenge = String(body.codeChallenge ?? '')
      savedToken = `tok_session_${sessionCount}_1234567890abcdef`
      savedPollToken = `tt_poll_secret_${sessionCount}_1234567890abcdef`
      const configuredSequence = options.sessionPollSequences?.[sessionCount - 1] ??
        options.pollSequence ?? ['pending', 'approved']
      currentPollQueue = [...configuredSequence]
      return new Response(
        JSON.stringify({
          data: {
            sessionToken: savedToken,
            pollToken: savedPollToken,
            pollIntervalMs,
            authorizePath: `/authorize/device/${savedToken}`,
            authorizeUrl: `http://localhost:3000/authorize/device/${savedToken}`,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    }

    if (url.endsWith('/api/v1/device-auth/poll')) {
      const verifier = String(body.codeVerifier ?? '')
      const challengeCheck = createHash('sha256').update(verifier, 'utf8').digest('base64url')
      const pollToken = String(body.pollToken ?? '')
      if (pollToken !== savedPollToken || challengeCheck !== savedChallenge) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'E_DEVICE_AUTH_CODE_INVALID',
              message: 'Invalid poll token or verifier.',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      }

      const nextStep = currentPollQueue.shift() ?? 'approved'
      if (nextStep === 'network-error') {
        throw new TypeError('Simulated temporary network failure')
      }
      if (nextStep === 'server-503') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'E_SERVICE_UNAVAILABLE',
              message: 'Service temporarily unavailable',
            },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        )
      }
      if (nextStep === 'pending') {
        return new Response(
          JSON.stringify({
            data: {
              status: 'pending',
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              pollIntervalMs,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (nextStep === 'denied' || nextStep === 'expired' || nextStep === 'exchanged') {
        return new Response(JSON.stringify({ data: { status: nextStep } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      return new Response(
        JSON.stringify({
          data: {
            status: 'approved',
            device: {
              id: '11111111-2222-3333-4444-555555555555',
              name: options.deviceName ?? 'Workstation',
              kind: 'server',
              description: null,
              status: 'active',
              scopeType: 'personal',
              organizationId: null,
              keyPrefix: options.deviceKey.slice(0, 15),
              keyRotatedAt: null,
              lastSeenAt: null,
              revokedAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: null,
            },
            deviceKey: options.deviceKey,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    if (url.endsWith('/api/v1/ingest/turns/batch')) {
      const turns = (body.turns as TelemetryTurnIngestInput[]) ?? []
      ingestedTurns.push(...turns)
      return new Response(
        JSON.stringify({
          data: {
            totalTurns: turns.length,
            acceptedTurns: turns.length,
            duplicateTurns: 0,
            acceptedRequests: turns.reduce((acc, t) => acc + t.requests.length, 0),
            driver: 'postgres',
            results: turns.map((t) => ({
              turnId: t.turnId,
              sessionId: t.sessionId,
              deviceId: '11111111-2222-3333-4444-555555555555',
              acceptedRequests: t.requests.length,
              duplicate: false,
            })),
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    }

    if (url.endsWith('/api/v1/ingest/turns')) {
      const turn = body as unknown as TelemetryTurnIngestInput
      ingestedTurns.push(turn)
      return new Response(
        JSON.stringify({
          data: {
            turnId: turn.turnId,
            sessionId: turn.sessionId,
            deviceId: '11111111-2222-3333-4444-555555555555',
            acceptedRequests: turn.requests?.length ?? 1,
            duplicate: false,
            driver: 'postgres',
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    }

    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }

  return { fetchImpl, calls, ingestedTurns }
}

async function seedHistoricalSessions(homeDir: string): Promise<void> {
  // 1. Seed an Antigravity CLI transcript
  const convId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'
  const agyLogsDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
  await mkdir(agyLogsDir, { recursive: true })
  await writeFile(
    path.join(agyLogsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T10:00:00Z',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T10:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 400,
        output_tokens: 90,
      }),
    ].join('\n'),
    'utf8'
  )

  // 2. Seed a Claude Code transcript
  const ccSessionId = 'cccccccc-1111-2222-3333-dddddddddddd'
  const ccProjectDir = path.join(homeDir, '.claude', 'projects', '-tmp-history-demo')
  await mkdir(ccProjectDir, { recursive: true })
  await writeFile(
    path.join(ccProjectDir, `${ccSessionId}.jsonl`),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'u-hist-1',
        sessionId: ccSessionId,
        timestamp: '2026-12-25T11:00:00.000Z',
        cwd: '/tmp/history-demo',
        version: '2.1.358',
        message: { role: 'user', content: 'analyze code' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-hist-1',
        sessionId: ccSessionId,
        timestamp: '2026-12-25T11:00:03.000Z',
        message: {
          id: 'msg_hist_1',
          model: 'claude-opus-5-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 120 },
        },
      }),
    ].join('\n'),
    'utf8'
  )
}

describe('toktaken interactive OAuth setup wizard, historical sync & Main Control Hub', () => {
  it('stops a running relay when the Interactive Hub disables reporting', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-hub-disable-relay-'))
    const env = {
      TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
      TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
    }
    const paths = resolveReporterPaths({ env })
    const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
    const relay = new RelayServer({ paths, env, idleTimeoutMs: 60_000 })
    try {
      await updateStoredConfig(
        {
          apiUrl: 'http://127.0.0.1:3333',
          deviceKey: 'tt_dev_hub_disable_test_key',
        },
        paths
      )
      await relay.start()
      const { adapter: prompts } = createScriptedPrompts({
        selects: ['config', 'toggle-disabled', 'back', 'exit'],
      })
      assert.equal(
        await runCli({
          argv: [],
          registry,
          paths,
          env,
          prompts,
          stdout: () => {},
        }),
        0
      )
      await relay.waitUntilStopped()
      assert.equal((await readStoredConfig(paths)).disabled, true)
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('stops the running relay when the Hub removes the last installed plugin', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-hub-uninstall-relay-'))
    const env = {
      TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
      TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
    }
    const paths = resolveReporterPaths({ env })
    const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
    const relay = new RelayServer({ paths, env, idleTimeoutMs: 60_000 })
    try {
      await registry.require('claude-code').install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
      })
      await relay.start()
      const { adapter: prompts } = createScriptedPrompts({
        selects: ['harnesses', 'exit'],
        multiSelects: [[]],
      })
      assert.equal(
        await runCli({
          argv: [],
          registry,
          paths,
          env,
          prompts,
          stdout: () => {},
        }),
        0
      )
      await relay.waitUntilStopped()
      assert.equal((await registry.require('claude-code').getStatus()).installed, false)
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('discloses and approves only the selected local Codex plugin without a second confirmation', async (t) => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-review-'))
    t.after(() => rm(homeDir, { recursive: true, force: true }))
    const codexHome = path.join(homeDir, '.codex')
    await mkdir(codexHome)
    const env = { CODEX_HOME: codexHome, TOKTAKEN_DEVICE_KEY: 'tt_dev_test_only' }
    const adapter = createCodexAdapter({ codexHome })
    if (!(await adapter.getStatus()).version) return t.skip('Codex CLI not available')
    const registry = new HarnessRegistry().register(adapter)
    const paths = resolveReporterPaths({ homeDir, env })
    const configPath = path.join(codexHome, 'config.toml')
    const config = '[hooks.state."unrelated"]\nenabled = false\n'
    await writeFile(configPath, config)
    const hooksPath = path.join(codexHome, 'hooks.json')
    await writeFile(
      hooksPath,
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] },
      })
    )

    async function setup(selected = true) {
      const { adapter: prompts } = createScriptedPrompts({
        multiSelects: [selected ? ['codex'] : []],
        selects: ['none'],
      })
      let output = ''
      const choose = prompts.multiSelect
      prompts.multiSelect = async options => {
        for (const event of ['Stop', 'SubagentStop', 'SessionEnd', 'PostToolUse']) {
          assert.ok(output.replace(/[│\s]/g, '').includes(event))
        }
        assert.match(output.replace(/[│\s]/g, ''), /勾选Codex即同意安装/)
        if (!selected) assert.equal(options.options[0]?.checked, false)
        return choose(options)
      }
      prompts.confirm = async question => {
        assert.match(question.message, /更换/)
        return false
      }
      const code = await runCli({
        argv: ['setup'],
        registry,
        paths,
        env,
        prompts,
        cliEntryPath: path.join(homeDir, 'test-bin.js'),
        fetchImpl: async () => assert.fail('Unexpected request'),
        stdout: (chunk) => {
          output += chunk
        },
      })
      assert.equal(code, 0, output)
      return output
    }

    await setup(false)
    assert.equal(await readFile(configPath, 'utf8'), config)
    const previous = createCodexAdapter({ codexHome, binaryName: null })
    await previous.install({ nodePath: process.execPath, cliEntryPath: path.join(homeDir, 'old.js') })
    await setup(false)
    assert.ok((await previous.getStatus()).installed)
    assert.match(await setup(), /已批准/)
    assert.deepEqual(JSON.parse(await readFile(hooksPath, 'utf8')), {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] },
    })
    await assert.rejects(readFile(previous.getRunnerPath()), { code: 'ENOENT' })
    const written = await readFile(configPath, 'utf8')
    assert.equal(written.match(/trusted_hash/g)?.length, 4)
    assert.match(written, /toktaken@toktaken-reporter:hooks\/hooks\.json:stop:0:0/)
    assert.doesNotMatch(written, /\.codex\/hooks\.json:stop/)
    assert.match(written, /enabled = false/)
    assert.doesNotMatch(await setup(), /\/hooks\b/)
    async function doctor() {
      let report = ''
      assert.equal(
        await runCli({
          argv: ['doctor'],
          registry,
          paths,
          env,
          fetchImpl: async () => Response.json({ data: { service: 'api' } }),
          stdout: (chunk) => {
            report += chunk
          },
        }),
        0
      )
      return report
    }
    assert.match(await doctor(), /\[OK\] codex/)
    assert.equal(await readFile(configPath, 'utf8'), written)

    // Leave two approvals intact, disable one command and revoke another.
    const partial = written
      .replace(/trusted_hash = .+/, 'enabled = false')
      .replace(/trusted_hash = .+/, '')
    await writeFile(configPath, partial)
    for (const argv of [
      ['install', 'codex'],
      ['update', 'codex'],
    ]) {
      assert.equal(
        await runCli({
          argv,
          registry,
          paths,
          env,
          cliEntryPath: path.join(homeDir, 'test-bin.js'),
          stdout: () => {},
        }),
        0
      )
      assert.equal(await readFile(configPath, 'utf8'), partial)
    }
    assert.match(await setup(), /已禁用/)
    const after = await readFile(configPath, 'utf8')
    assert.equal(after.match(/trusted_hash/g)?.length, 3)
    assert.equal(after.match(/enabled = false/g)?.length, 2)
    assert.match(await setup(), /\/hooks/)
    assert.match(await doctor(), /\[REVIEW\] codex/)
    assert.equal(await readFile(configPath, 'utf8'), after)
    const plugin = await pluginPaths(adapter)
    await writeFile((await plugin.current()).runner, 'changed')
    const { reviewCodexHooks } = await import('../src/codex-approval.js')
    let warning = ''
    await reviewCodexHooks(adapter, path.join(homeDir, 'test-bin.js'), chunk => { warning += chunk }, createCliUi({ useColor: false }))
    assert.match(warning, /无法核实/)
    assert.equal(await readFile(configPath, 'utf8'), after)
    await adapter.uninstall()
    assert.equal((await adapter.getStatus()).installed, false)
    const removed = await readFile(configPath, 'utf8')
    assert.match(removed, /unrelated/)
    assert.doesNotMatch(removed, /trusted_hash|trusted_content_hash/)
    assert.equal(removed.match(/enabled = false/g)?.length, 2)
  })

  it('preserves disabled plugins and refuses a conflicting marketplace', async (t) => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), 'toktaken-disabled-'))
    t.after(() => rm(codexHome, { recursive: true, force: true }))
    const adapter = createCodexAdapter({ codexHome })
    if (!(await adapter.getStatus()).version) return t.skip('Codex unavailable')
    const options = { nodePath: process.execPath, cliEntryPath: path.join(codexHome, 'cli.js') }
    const configPath = path.join(codexHome, 'config.toml')
    await adapter.install(options)
    const installed = await readFile(configPath, 'utf8')
    const disabled = installed.replace('enabled = true', 'enabled = false')
    await writeFile(configPath, disabled)
    await assert.rejects(adapter.install(options), /已禁用/)
    assert.equal(await readFile(configPath, 'utf8'), disabled)
    const conflict = installed.replace(/source = ".+"/, 'source = ' + JSON.stringify(codexHome))
    await writeFile(configPath, conflict)
    await assert.rejects(adapter.install(options), /conflict/)
    await assert.rejects(adapter.uninstall(), /conflict/)
    assert.equal(await readFile(configPath, 'utf8'), conflict)
  })

  it('keeps the V2 refresh pending when setup preserves unchecked legacy Codex hooks', async (t) => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-legacy-codex-'))
    t.after(() => rm(homeDir, { recursive: true, force: true }))
    const adapter = createCodexAdapter({ homeDir, binaryName: null })
    const registry = new HarnessRegistry().register(adapter)
    const env = { TOKTAKEN_DEVICE_KEY: 'tt_dev_test_only' }
    const paths = resolveReporterPaths({ homeDir, env })
    await adapter.install({ nodePath: process.execPath, cliEntryPath: path.join(homeDir, 'old.js') })
    const { adapter: prompts } = createScriptedPrompts({ confirms: [false], multiSelects: [[]] })
    const code = await runCli({
      argv: ['setup'],
      registry,
      paths,
      env,
      prompts,
      cliEntryPath: path.join(homeDir, 'test-bin.js'),
      fetchImpl: async () => assert.fail('Unexpected request'),
      stdout: () => {},
    })
    assert.equal(code, 0)
    assert.ok((await adapter.getStatus()).installed)
    await assert.rejects(access(path.join(paths.stateDir, 'plugins-updated')), { code: 'ENOENT' })
  })

  it('keeps Codex approval instructions visible after setup with or without historical sync', async (t) => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-no-codex-'))
    t.after(() => rm(homeDir, { recursive: true, force: true }))
    const registry = new HarnessRegistry().register(
      createCodexAdapter({ homeDir, binaryName: null })
    )
    const env = { TOKTAKEN_DEVICE_KEY: 'tt_dev_test_only' }
    const paths = resolveReporterPaths({ homeDir, env })
    for (const choice of ['none', 'all']) {
      const { adapter: prompts } = createScriptedPrompts({
        confirms: [false],
        multiSelects: [['codex']],
        selects: [choice],
      })
      let output = ''
      assert.equal(
        await runCli({
          argv: ['setup'],
          registry,
          paths,
          env,
          prompts,
          cliEntryPath: path.join(homeDir, 'test-bin.js'),
          fetchImpl: async () => assert.fail('Unexpected request'),
          stdout: (chunk) => {
            output += chunk
          },
        }),
        0
      )
      const summary = choice === 'none' ? '已跳过历史数据同步' : '未发现需要同步'
      assert.ok(output.includes(summary))
      assert.ok(output.includes('/hooks'))
      assert.doesNotMatch(output, /后续新会话将自动实时上报/)
    }
    await assert.rejects(readFile(path.join(homeDir, '.codex', 'config.toml')), { code: 'ENOENT' })
  })

  it('first-time `toktaken setup` polls pending -> pending -> approved automatically, invokes openBrowser, and defaults historical sync to "all"', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-first-'))
    try {
      await seedHistoricalSessions(tmpDir)
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'tt_dev_real_secret_key_from_polling_9876543210',
        deviceName: 'My Dev Box',
        pollSequence: ['pending', 'pending', 'approved'],
      })
      const openedUrls: string[] = []
      const { adapter: prompts, seenSelectOptions } = createScriptedPrompts({
        texts: ['http://127.0.0.1:3333'],
        multiSelects: [['antigravity-cli', 'claude-code']],
        selects: ['all'],
      })

      let stdout = ''
      let stderr = ''
      const exitCode = await runCli({
        argv: ['setup'],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        openBrowser: (url) => {
          openedUrls.push(url)
          return true
        },
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          stdout += chunk
        },
        stderr: (chunk) => {
          stderr += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.equal(stderr, '')
      assert.deepEqual(openedUrls, ['http://localhost:3000/authorize/device/tok_session_1_1234567890abcdef'])
      assert.match(stdout, /http:\/\/localhost:3000\/authorize\/device\/tok_session_1_1234567890abcdef/)
      assert.match(stdout, /已尝试在默认浏览器打开授权页面/)
      assert.match(stdout, /正在等待浏览器确认授权/)
      assert.match(stdout, /My Dev Box/)
      assert.match(stdout, /\[antigravity-cli\] 已配置/)
      assert.match(stdout, /\[claude-code\] 已配置/)
      assert.match(stdout, /Flush result: sent=2/)

      const pollCalls = mock.calls.filter((c) => c.url.endsWith('/api/v1/device-auth/poll'))
      assert.equal(pollCalls.length, 3)

      // Verify first-time user (!hadPreviouslyInstalled) defaulted historical sync select to 'all'
      assert.equal(seenSelectOptions.length, 1)
      assert.equal(seenSelectOptions[0]?.defaultValue, 'all')
      assert.deepEqual(
        seenSelectOptions[0]?.options.map((o) => o.value),
        ['all', 'partial', 'none']
      )

      // Both antigravity-cli and claude-code historical turns were uploaded
      assert.deepEqual(mock.ingestedTurns.map((t) => t.harness).sort(), ['antigravity-cli', 'claude-code'])

      const saved = await readStoredConfig(paths)
      assert.equal(saved.apiUrl, 'http://127.0.0.1:3333')
      assert.equal(saved.deviceKey, 'tt_dev_real_secret_key_from_polling_9876543210')

      assert.equal((await registry.require('antigravity-cli').getStatus()).installed, true)
      assert.equal((await registry.require('claude-code').getStatus()).installed, true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('returning user (`hadPreviouslyInstalled`) defaults historical sync select to "none" and skips upload when chosen', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-keep-'))
    try {
      await seedHistoricalSessions(tmpDir)
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await updateStoredConfig(
        {
          apiUrl: 'http://127.0.0.1:3333',
          deviceKey: 'tt_dev_existing_persistent_key_1234567890abcdef',
        },
        paths
      )
      await registry.require('antigravity-cli').install({
        nodePath: process.execPath,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
      })

      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'unused',
      })

      // Answer "No" (false) to replacing credentials, uncheck antigravity-cli, enable claude-code, choose 'none'
      const {
        adapter: prompts,
        seenSelectOptions,
        seenMultiSelectOptions,
      } = createScriptedPrompts({
        confirms: [false],
        multiSelects: [['claude-code']],
        selects: ['none'],
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: ['install'],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.equal(mock.calls.length, 0)
      assert.equal(mock.ingestedTurns.length, 0)
      assert.match(stdout, /保留当前凭证/)
      assert.match(stdout, /已跳过历史数据同步/)

      // Verify returning user (hadPreviouslyInstalled) defaulted historical sync select to 'none'
      assert.equal(seenSelectOptions.length, 1)
      assert.equal(seenSelectOptions[0]?.defaultValue, 'none')

      // Verify previously installed harness was pre-checked in the multi-select UI
      const agyOpt = seenMultiSelectOptions[0]?.options.find((o) => o.value === 'antigravity-cli')
      const ccOpt = seenMultiSelectOptions[0]?.options.find((o) => o.value === 'claude-code')
      assert.equal(agyOpt?.checked, true)
      assert.equal(ccOpt?.checked, false)

      // Unchecked previously-installed harness is removed; newly checked harness is installed
      assert.equal((await registry.require('antigravity-cli').getStatus()).installed, false)
      assert.equal((await registry.require('claude-code').getStatus()).installed, true)

      const saved = await readStoredConfig(paths)
      assert.equal(saved.deviceKey, 'tt_dev_existing_persistent_key_1234567890abcdef')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports choosing "partial" (部分上报) in `toktaken setup` to sync only a user-selected subset of harnesses', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-partial-'))
    try {
      await seedHistoricalSessions(tmpDir)
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'tt_dev_partial_device_key_7777777777',
        deviceName: 'Partial Sync Box',
        pollSequence: ['pending', 'approved'],
      })

      const {
        adapter: prompts,
        seenSelectOptions,
        seenMultiSelectOptions,
      } = createScriptedPrompts({
        // 1st multiSelect: install both antigravity-cli and claude-code
        // 2nd multiSelect (partial historical sync): pick ONLY claude-code
        multiSelects: [['antigravity-cli', 'claude-code'], ['claude-code']],
        selects: ['partial'],
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: ['setup', '--api-url', 'http://127.0.0.1:3333'],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.equal(seenSelectOptions[0]?.defaultValue, 'all')
      assert.equal(seenMultiSelectOptions.length, 2)
      assert.match(stdout, /Flush result: sent=1/)

      // Only claude-code historical turns should have been uploaded
      assert.equal(mock.ingestedTurns.length, 1)
      assert.equal(mock.ingestedTurns[0]?.harness, 'claude-code')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('allows replacing existing credentials when user confirms Yes on `toktaken config`', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-replace-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await updateStoredConfig(
        {
          apiUrl: 'http://old.example:3333',
          deviceKey: 'tt_dev_old_key_1234567890abcdef1234567890',
        },
        paths
      )

      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'tt_dev_new_replaced_device_key_9999999999',
        deviceName: 'Replaced Device',
        pollSequence: ['approved'],
      })

      const { adapter: prompts } = createScriptedPrompts({
        confirms: [true],
        texts: ['https://telemetry.example.com'],
        multiSelects: [['claude-code']],
        selects: ['none'],
      })

      const exitCode = await runCli({
        argv: ['config'],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: () => {},
      })

      assert.equal(exitCode, 0)
      const saved = await readStoredConfig(paths)
      assert.equal(saved.apiUrl, 'https://telemetry.example.com')
      assert.equal(saved.deviceKey, 'tt_dev_new_replaced_device_key_9999999999')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('opens Interactive Main Control Hub when invoked with no arguments (`argv: []`), runs sync/config/harnesses flows, and exits cleanly', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-hub-interactive-'))
    try {
      await seedHistoricalSessions(tmpDir)
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await updateStoredConfig(
        {
          apiUrl: 'http://127.0.0.1:3333',
          deviceKey: 'tt_dev_hub_test_key_1234567890abcdef',
        },
        paths
      )

      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'unused',
      })

      // Scripted Main Hub navigation:
      // 1. Root menu -> 'harnesses' -> enable ['claude-code'] -> historical sync select 'none'
      // 2. Root menu -> 'sync' -> scope 'all' -> range 'all' -> mode 'reupload' (re-reports historical data)
      // 3. Root menu -> 'websocket' -> 'back'
      // 4. Root menu -> 'config' -> 'toggle-debug' -> 'back'
      // 5. Root menu -> 'exit'
      const { adapter: prompts, seenSelectOptions } = createScriptedPrompts({
        selects: [
          'harnesses',
          'none',
          'sync',
          'all',
          'all',
          'reupload',
          'websocket',
          'back',
          'config',
          'toggle-debug',
          'back',
          'exit',
        ],
        multiSelects: [['claude-code']],
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: [],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.match(stdout, /TokTaken CLI/)
      assert.match(stdout, /运行状态/)
      assert.match(stdout, /已启用0个 \/ 共6个 Harness/)
      assert.match(stdout, /WebSocket/)
      assert.match(stdout, /无积压数据/)
      assert.match(stdout, /本地 WebSocket 进程/)
      assert.match(stdout, /Flush result: sent=2/)
      assert.match(stdout, /已退出 TokTaken 控制台/)

      // Verify initial root menu defaultValue was 'harnesses' (since deviceKey existed but 0 harnesses were installed initially)
      assert.equal(seenSelectOptions[0]?.defaultValue, 'harnesses')

      // Both historical sessions (antigravity-cli + claude-code) were synced via Hub's `sync -> all -> reupload`
      assert.equal(mock.ingestedTurns.length, 2)

      // Config debug flag was toggled on via Hub's `config -> toggle-debug`
      const saved = await readStoredConfig(paths)
      assert.equal(saved.debug, true)
      assert.equal((await registry.require('claude-code').getStatus()).installed, true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('prints help text and exits 0 when invoked with no arguments (`argv: []`) in non-interactive mode', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-noninteractive-help-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      const { adapter: prompts } = createScriptedPrompts({
        isInteractive: false,
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: [],
        registry,
        paths,
        env,
        prompts,
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.match(stdout, /TokTaken Harness Telemetry Reporter/)
      assert.match(stdout, /Usage/)
      assert.match(stdout, /sync <harness\|all>/)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('handles select radio navigation (defaultValue, ↑/↓, j/k, number jump, Enter, Esc cancel) plus multi-select and confirm prompts', async () => {
    const input = new PassThrough() as PassThrough & TerminalInputStream
    const output = new PassThrough() as PassThrough & TerminalOutputStream
    input.isTTY = true
    output.isTTY = false
    input.setRawMode = () => {}

    // 1. Test `runSelectPrompt` starting at `defaultValue: 'none'` (index 2), navigating with ↑ and j, then Enter
    const selectPromise = runSelectPrompt(
      {
        message: '历史数据同步策略',
        defaultValue: 'none',
        options: [
          { value: 'all', label: '全部上报', hint: '推荐' },
          { value: 'partial', label: '部分上报' },
          { value: 'none', label: '完全不上报' },
        ],
      },
      { input, output }
    )

    // Starts at index 2 ('none') -> Up ('partial', idx 1) -> Up ('all', idx 0) -> 'j' ('partial', idx 1) -> '3' ('none', idx 2) -> 'k' ('partial', idx 1) -> Enter
    input.write('\x1b[A')
    input.write('\x1b[A')
    input.write('j')
    input.write('3')
    input.write('k')
    input.write('\r')
    const chosen = await selectPromise
    assert.equal(chosen, 'partial')

    // 2. Test `runSelectPrompt` cancellation on Ctrl+C (`\x03`)
    const cancelPromise = runSelectPrompt(
      {
        message: '取消测试',
        options: [
          { value: 'a', label: 'Option A' },
          { value: 'b', label: 'Option B' },
        ],
      },
      { input, output }
    )
    input.write('\x03')
    await assert.rejects(cancelPromise, PromptCancelledError)

    // 3. Test `runMultiSelectPrompt` Space toggle, arrow navigation, and Enter confirm
    const multiPromise = runMultiSelectPrompt(
      {
        message: 'Select harnesses',
        options: [
          { value: 'antigravity-cli', label: 'Antigravity CLI', checked: true },
          { value: 'claude-code', label: 'Claude Code', checked: false },
          { value: 'codex-cli', label: 'Codex CLI', checked: false },
        ],
      },
      { input, output }
    )

    input.write(' ')
    input.write('\x1b[B')
    input.write(' ')
    input.write('\x1b[B')
    input.write(' ')
    input.write('\r')

    const selected = await multiPromise
    assert.deepEqual(selected, ['claude-code', 'codex-cli'])

    // 4. Test `runConfirmPrompt`
    const confirmPromise = runConfirmPrompt(
      { message: 'Replace existing credentials?', defaultValue: false },
      { input, output }
    )
    input.write('\x1b[C')
    input.write('\r')
    const confirmed = await confirmPromise
    assert.equal(confirmed, true)
  })

  it('supports interactive OAuth flow via `toktaken upstream add staging` while preserving existing primary upstream', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-upstream-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await updateStoredConfig(
        {
          apiUrl: 'https://prod.example.com',
          deviceKey: 'tt_dev_prod_key_1234567890abcdef',
        },
        paths
      )

      const mock = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'tt_dev_staging_exchanged_key_5555555555',
        deviceName: 'Staging Box',
        pollSequence: ['pending', 'approved'],
      })

      const { adapter: prompts } = createScriptedPrompts({
        texts: ['https://staging.example.com'],
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: ['upstream', 'add', 'staging'],
        registry,
        paths,
        env,
        prompts,
        fetchImpl: mock.fetchImpl,
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.match(stdout, /上游名称\s*:\s*staging/)
      const saved = await readStoredConfig(paths)
      assert.equal(saved.upstreams?.length, 2)
      assert.equal(saved.upstreams?.[0]?.name, 'default')
      assert.equal(saved.upstreams?.[0]?.apiUrl, 'https://prod.example.com')
      assert.equal(saved.upstreams?.[1]?.name, 'staging')
      assert.equal(saved.upstreams?.[1]?.apiUrl, 'https://staging.example.com')
      assert.equal(saved.upstreams?.[1]?.deviceKey, 'tt_dev_staging_exchanged_key_5555555555')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('handles denied and expired poll outcomes with regeneration prompt and recovers from transient network/5xx errors', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-wizard-poll-edge-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      // 1. First session denied -> user confirms regenerate -> second session survives network error + 503 -> approved
      const mockRecover = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'tt_dev_recovered_after_retry_1234567890',
        deviceName: 'Recovered Box',
        sessionPollSequences: [
          ['pending', 'denied'],
          ['network-error', 'server-503', 'pending', 'approved'],
        ],
      })
      const { adapter: promptsRecover } = createScriptedPrompts({
        confirms: [true],
        multiSelects: [[]],
      })

      let stderrRecover = ''
      const exitRecover = await runCli({
        argv: ['setup', '--api-url', 'http://127.0.0.1:3333'],
        registry,
        paths,
        env,
        prompts: promptsRecover,
        fetchImpl: mockRecover.fetchImpl,
        stdout: () => {},
        stderr: (chunk) => {
          stderrRecover += chunk
        },
      })

      assert.equal(exitRecover, 0)
      assert.match(stderrRecover, /该次授权请求已在浏览器中被拒绝/)
      const saved = await readStoredConfig(paths)
      assert.equal(saved.deviceKey, 'tt_dev_recovered_after_retry_1234567890')

      // 2. Session expires -> user declines regeneration -> returns exit code 1
      const mockExpired = createMockDeviceAuthAndIngestFetch({
        deviceKey: 'unused',
        pollSequence: ['pending', 'expired'],
      })
      const { adapter: promptsExpired } = createScriptedPrompts({
        confirms: [false],
      })
      let stderrExpired = ''
      const exitExpired = await runCli({
        argv: ['setup', '--reauth', '--api-url', 'http://127.0.0.1:3333'],
        registry,
        paths,
        env,
        prompts: promptsExpired,
        fetchImpl: mockExpired.fetchImpl,
        stdout: () => {},
        stderr: (chunk) => {
          stderrExpired += chunk
        },
      })

      assert.equal(exitExpired, 1)
      assert.match(stderrExpired, /授权等待超时，链接已过期/)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('tryOpenBrowser skips headless linux SSH and opt-out environments, and spawns platform opener when GUI is present', () => {
    const spawned: Array<{ command: string; args: readonly string[] }> = []
    const fakeSpawn = (command: string, args: readonly string[]) => {
      spawned.push({ command, args })
      return {
        on: () => {},
        unref: () => {},
      }
    }

    const url = 'https://toktaken.example/authorize/device/abc123'

    // Headless Linux SSH (no DISPLAY / WAYLAND_DISPLAY / WSL) MUST NOT spawn anything
    assert.equal(tryOpenBrowser(url, {}, 'linux', fakeSpawn), false)
    assert.equal(spawned.length, 0)

    // Opt-out env vars
    assert.equal(tryOpenBrowser(url, { DISPLAY: ':0', CI: 'true' }, 'linux', fakeSpawn), false)
    assert.equal(tryOpenBrowser(url, { DISPLAY: ':0', TOKTAKEN_NO_BROWSER: '1' }, 'linux', fakeSpawn), false)
    assert.equal(tryOpenBrowser(url, { DISPLAY: ':0', BROWSER: 'none' }, 'linux', fakeSpawn), false)
    assert.equal(tryOpenBrowser(url, { DISPLAY: ':0', NODE_ENV: 'test' }, 'linux', fakeSpawn), false)
    assert.equal(spawned.length, 0)

    // Linux desktop with DISPLAY
    assert.equal(tryOpenBrowser(url, { DISPLAY: ':0' }, 'linux', fakeSpawn), true)
    assert.deepEqual(spawned.at(-1), { command: 'xdg-open', args: [url] })

    // WSL
    assert.equal(tryOpenBrowser(url, { WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', fakeSpawn), true)
    assert.deepEqual(spawned.at(-1), {
      command: 'cmd.exe',
      args: ['/c', 'start', '', url],
    })

    // macOS
    assert.equal(tryOpenBrowser(url, {}, 'darwin', fakeSpawn), true)
    assert.deepEqual(spawned.at(-1), { command: 'open', args: [url] })

    // Windows
    assert.equal(tryOpenBrowser(url, {}, 'win32', fakeSpawn), true)
    assert.deepEqual(spawned.at(-1), {
      command: 'cmd',
      args: ['/c', 'start', '', url],
    })
  })

  it('renders 3-row background-tinted prompt/section banners without horizontal crossbars and aligns every right border column', async () => {
    const lightPalette = buildSurfacePaletteFromBgRgb(248, 249, 251)
    assert.equal(lightPalette.mode, 'light')
    const darkPalette = buildSurfacePaletteFromBgRgb(18, 20, 24)
    assert.equal(darkPalette.mode, 'dark')

    const outerWidth = 88
    const ui = createCliUi({
      useColor: true,
      width: outerWidth,
      surfacePalette: lightPalette,
    })

    const cardBlock = [
      ui.banner('TokTaken CLI v0.2.0 › 管理 Harness 插件'),
      ui.railLine(),
      ui.section('运行状态', '2/2 地址'),
      ui.kvRows(
        [
          { key: '上报地址', value: 'https://token.nullatom.com' },
          { key: '上报状态', value: ui.green('● 正常') },
          {
            key: '插件状态',
            value: '已启用2个 / 共5个 Harness',
            spacerBefore: true,
          },
          { key: 'WebSocket', value: '无积压数据 · 已连接' },
        ],
        { sep: '', minKeyWidth: 9 }
      ),
      ui.railLine(),
      ui.statusLine('success', '[antigravity-cli] 已配置：/root/.gemini/config/plugins/toktaken-reporter'),
      ui.footer('↑/↓ 选择 · Enter 确认 · Esc 取消'),
    ].join('\n')

    const lines = cardBlock.split('\n')
    for (const line of lines) {
      assert.equal(
        displayWidth(line),
        outerWidth + 2,
        `Expected width ${outerWidth + 2}, got ${displayWidth(line)} for line: ${stripAnsi(line)}`
      )
      assert.doesNotMatch(stripAnsi(line), /[├┤]/, 'Section headers must not contain ├ or ┤ crossbars')
    }
    // Tinted section emits 24-bit background SGR codes across 3 rows + 1 blank untinted spacer row
    const sectionLines = ui.section('是否同步本机已有的历史会话数据？').split('\n')
    assert.equal(sectionLines.length, 4)
    assert.match(sectionLines[0]!, /\x1b\[48;2;\d+;\d+;\d+m/)
    assert.match(sectionLines[1]!, /\x1b\[48;2;\d+;\d+;\d+m/)
    assert.match(sectionLines[2]!, /\x1b\[48;2;\d+;\d+;\d+m/)
    assert.doesNotMatch(sectionLines[3]!, /\x1b\[48;2;/)
  })

  it('probeTerminalSurfaceTheme fences OSC 11 with DA1 so delayed SSH/xterm.js replies never leak into stdin', async () => {
    // 1. Simulate a 90ms SSH / WebSocket xterm.js round-trip replying in 2 chunks (OSC 11 then DA1)
    resetThemeProbeCache()
    const input1 = new PassThrough() as PassThrough & TerminalInputStream
    const output1 = new PassThrough() as PassThrough & TerminalOutputStream
    input1.isTTY = true
    output1.isTTY = true
    input1.isRaw = false
    input1.setRawMode = (mode) => {
      input1.isRaw = mode
    }

    output1.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      if (text.includes('\x1b]11;?')) {
        // Reply after 90ms (> old 35ms timeout!) in two separate packets
        setTimeout(() => {
          input1.write('\x1b]11;rgb:1414/1616/1b1b\x07')
        }, 75)
        setTimeout(() => {
          input1.write('\x1b[?62;4c')
        }, 90)
      }
    })

    await probeTerminalSurfaceTheme({
      input: input1,
      output: output1,
      env: {},
    })
    assert.equal(getActiveSurfacePalette().mode, 'dark')
    assert.equal(input1.isRaw, false)
    // Nothing remains unread in input1 buffer!
    assert.equal(input1.read(), null)

    // 2. Simulate a terminal that ignores OSC 11 and only replies to DA1 (`\x1b[?1;2c`)
    resetThemeProbeCache()
    const input2 = new PassThrough() as PassThrough & TerminalInputStream
    const output2 = new PassThrough() as PassThrough & TerminalOutputStream
    input2.isTTY = true
    output2.isTTY = true
    input2.isRaw = false
    input2.setRawMode = (mode) => {
      input2.isRaw = mode
    }
    output2.on('data', (chunk) => {
      if (chunk.toString('utf8').includes('\x1b[c')) {
        setTimeout(() => {
          input2.write('\x1b[?1;2c')
        }, 10)
      }
    })

    const t0 = Date.now()
    await probeTerminalSurfaceTheme({
      input: input2,
      output: output2,
      env: {},
      timeoutMs: 800,
    })
    const elapsed = Date.now() - t0
    // Should resolve right when DA1 arrives (~10ms), not wait for the 800ms timeout
    assert.ok(elapsed < 300, `Expected DA1 fence to resolve early, took ${elapsed}ms`)
    assert.equal(getActiveSurfacePalette().mode, 'light')
    assert.equal(input2.read(), null)
  })

  it('prominently alerts outdated installed Harness plugins in Interactive Hub and updates them in one action', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-hub-outdated-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
        TOKTAKEN_NO_ALT_SCREEN: '1',
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      const fakeCli = path.join(tmpDir, 'fake-bin.js')

      await updateStoredConfig(
        {
          apiUrl: 'https://api.example.com',
          deviceKey: 'tt_dev_hub_outdated_test_key_1234',
        },
        paths
      )
      await registry.require('antigravity-cli').install({
        nodePath: process.execPath,
        cliEntryPath: fakeCli,
        pluginVersion: '0.1.0',
      })

      const { adapter: prompts, seenSelectOptions } = createScriptedPrompts({
        selects: ['update-plugins', 'exit'],
      })

      let stdout = ''
      const exitCode = await runCli({
        argv: [],
        registry,
        paths,
        env,
        cliEntryPath: fakeCli,
        prompts,
        stdout: (chunk) => {
          stdout += chunk
        },
      })

      assert.equal(exitCode, 0)
      assert.match(stdout, /⚠ 1个需更新/)
      assert.match(stdout, /检测到 1 个已安装的 Harness 插件与当前 CLI/)
      assert.match(stdout, /Antigravity CLI\s+antigravity-cli\s+v0\.1\.0 → v/)
      assert.match(stdout, /已将 1 个 Harness 插件更新至 v/)

      // First root menu defaulted directly to `update-plugins`, second loop no longer shows it
      assert.equal(seenSelectOptions[0]?.defaultValue, 'update-plugins')
      assert.equal(seenSelectOptions[0]?.options[0]?.value, 'update-plugins')
      assert.equal(
        seenSelectOptions[1]?.options.some((opt) => opt.value === 'update-plugins'),
        false
      )

      const updatedStatus = await registry.require('antigravity-cli').getStatus({ expectedPluginVersion: CLI_VERSION })
      assert.equal(updatedStatus.installedPluginVersion, CLI_VERSION)
      assert.equal(updatedStatus.pluginUpdateAvailable, false)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

it('preselects each saved privacy mode, and cancellation leaves auth, policy and plugins untouched', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-privacy-wizard-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const paths = resolveReporterPaths({ homeDir, env: {} })
  const registry = createDefaultHarnessRegistry({ homeDir })
  let output = ''
  let calls = 0
  const base = { paths, env: {}, registry, stdout: (s: string) => { output += s },
    stderr: (s: string) => { output += s }, fetchImpl: async () => {
      calls++
      return new Response(null, { status: 503 })
    } }
  assert.equal(await runCli({ ...base, argv: ['config', 'set', '--device-key', 'tt_dev_wizard_sample'] }), 0)
  assert.match(output, /project-name-mode=partial/)
  const defaults: string[] = []
  const setup = async (action: 'full' | 'cancel' | 'enter') => {
    const script = createScriptedPrompts({ confirms: [false], multiSelects: [[]] })
    script.adapter.select = async <T extends string>(options: SelectPromptOptions<T>) => {
      assert.match(options.message, /显示项目名/)
      assert.ok(options.options.some((o) => o.label.includes('To****en')))
      assert.ok(options.options.some((o) => o.label.includes('3e134aa7')))
      defaults.push(options.defaultValue!)
      if (action === 'cancel') throw new PromptCancelledError()
      return (action === 'enter' ? options.defaultValue! : action) as T
    }
    const code = await runCli({ ...base, argv: ['setup'], prompts: script.adapter })
    assert.equal(script.seenMultiSelectOptions.length, action === 'cancel' ? 0 : 1)
    return code
  }
  assert.equal(await setup('full'), 0)
  const before = await readStoredConfig(paths)
  assert.equal(before.upstreams?.[0]?.privacy?.projectNameMode, 'full')
  assert.equal(await setup('cancel'), 130)
  assert.deepEqual(await readStoredConfig(paths), before)
  assert.equal(await setup('enter'), 0)
  assert.deepEqual(defaults, ['partial', 'full', 'full'])
  assert.equal(calls, 0)
  assert.equal(await runCli({ ...base, argv: ['config', 'set', '--project-name-mode', 'partial'] }), 0)
  assert.equal((await readStoredConfig(paths)).upstreams?.[0]?.privacy?.projectNameMode, 'partial')
  assert.equal(await runCli({ ...base, argv: ['config', 'set', '--project-name-mode', 'bad'] }), 1)
  assert.match(output, /partial 或 full/)
})
