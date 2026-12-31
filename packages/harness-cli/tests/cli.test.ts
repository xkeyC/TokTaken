import { identities } from './wire-fixture.js'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  createReporterLogger,
  DiskSpoolStore,
  HarnessRegistry,
  FileCursorStore,
  loadReporterConfig,
  RelayClient,
  RelayServer,
  resolveReporterPaths,
  TelemetryReporter,
  type HarnessAdapter,
  type SessionCursor,
} from '@toktaken/harness-core'
import type { TelemetryRealtimeIngestInput, TelemetryTurnIngestInput } from '@toktaken/shared'
import {
  CLI_VERSION,
  computeProgressSnapshot,
  createCliUi,
  createDefaultHarnessRegistry,
  DEFAULT_SYNC_CHUNK_SIZE,
  displayWidth,
  formatProgressBarRow,
  runCli,
  runHistoricalSync,
  SyncProgressRenderer,
} from '../src/index.js'

describe('toktaken CLI', () => {
  it('stops an existing relay on global disable and does not create one when already stopped', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-disable-relay-'))
    const env = {
      TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
      TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
    }
    const paths = resolveReporterPaths({ env })
    const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
    const relay = new RelayServer({ paths, env, idleTimeoutMs: 60_000 })
    try {
      await relay.start()
      assert.equal(
        await runCli({
          argv: ['config', 'set', '--disabled', 'true'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      await relay.waitUntilStopped()
      await assert.rejects(access(paths.relaySocketPath))

      assert.equal(
        await runCli({
          argv: ['config', 'set', '--disabled', 'true'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      await assert.rejects(access(paths.relaySocketPath))

      const hookRegistry = new HarnessRegistry()
      hookRegistry.register({
        id: 'alpha',
        displayName: 'alpha',
        description: 'alpha',
        supportedEvents: [],
        async getStatus() {
          return { harness: 'alpha', displayName: 'alpha', detected: false, installed: false, details: [] }
        },
        async install() {
          return { harness: 'alpha', installed: true, targetPath: '/tmp', details: [] }
        },
        async uninstall() {
          return { harness: 'alpha', removed: false, targetPath: '/tmp', details: [] }
        },
        async handleHook() {
          return {
            turns: [],
            realtime: [{ sessionId: 'disabled', requests: [{ requestId: 'disabled:r1', model: 'gpt-5.4', inputTokens: 1, outputTokens: 1 }] }],
            stdoutJson: {},
          }
        },
      })
      assert.equal(
        await runCli({
          argv: ['hook', 'alpha', 'Stop'],
          registry: hookRegistry,
          paths,
          env,
          cliEntryPath: path.join(tmpDir, 'missing-cli-entry.js'),
          stdinText: '',
          stdout: () => {},
        }),
        0
      )
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps the relay for remaining plugins and stops it after the last plugin or all plugins are removed', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-uninstall-relay-'))
    const env = {
      TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
      TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
    }
    const paths = resolveReporterPaths({ env })
    const makeRegistry = () => {
      const registry = new HarnessRegistry()
      const installed = new Map([
        ['alpha', true],
        ['beta', true],
      ])
      for (const id of ['alpha', 'beta']) {
        registry.register({
          id,
          displayName: id,
          description: id,
          supportedEvents: [],
          async getStatus() {
            return {
              harness: id,
              displayName: id,
              detected: true,
              installed: installed.get(id) ?? false,
              details: [],
            }
          },
          async install() {
            installed.set(id, true)
            return {
              harness: id,
              installed: true,
              targetPath: '/tmp',
              details: [],
            }
          },
          async uninstall() {
            const removed = installed.get(id) ?? false
            installed.set(id, false)
            return { harness: id, removed, targetPath: '/tmp', details: [] }
          },
          async handleHook() {
            return { turns: [], stdoutJson: {} }
          },
        })
      }
      return registry
    }
    const registry = makeRegistry()
    const relay = new RelayServer({ paths, env, idleTimeoutMs: 60_000 })
    let allRelay: RelayServer | null = null
    try {
      await relay.start()
      assert.equal(
        await runCli({
          argv: ['uninstall', 'alpha'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      assert.ok(await new RelayClient({ socketPath: paths.relaySocketPath }).ping())

      assert.equal(
        await runCli({
          argv: ['uninstall', 'beta'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      await relay.waitUntilStopped()
      await assert.rejects(access(paths.relaySocketPath))

      const allRegistry = makeRegistry()
      allRelay = new RelayServer({ paths, env, idleTimeoutMs: 60_000 })
      await allRelay.start()
      assert.equal(
        await runCli({
          argv: ['uninstall', 'all'],
          registry: allRegistry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      await allRelay.waitUntilStopped()
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await relay.stop()
      await allRelay?.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports config set/show, install/uninstall, and fail-open hook spooling', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-test-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      let output = ''
      const setCode = await runCli({
        argv: ['config', 'set', '--api-url', 'http://127.0.0.1:3333', '--device-key', 'tt_dev_abc123456789'],
        registry,
        paths,
        env,
        stdout: (chunk) => {
          output += chunk
        },
      })
      assert.equal(setCode, 0)
      assert.match(output, /http:\/\/127\.0\.0\.1:3333/)

      let installOut = ''
      const installCode = await runCli({
        argv: ['install', 'antigravity-cli'],
        registry,
        paths,
        env,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          installOut += chunk
        },
      })
      assert.equal(installCode, 0)
      assert.match(installOut, /antigravity-cli/)

      // Prepare a synthetic transcript and run `hook antigravity-cli Stop`.
      const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const logsDir = path.join(tmpDir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })
      const transcriptPath = path.join(logsDir, 'transcript.jsonl')
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-26T00:00:00Z',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-26T00:00:01Z',
            model: 'gemini-4-neon-high',
            input_tokens: 500,
            cache_read_tokens: 100,
            output_tokens: 50,
          }),
        ].join('\n'),
        'utf8'
      )

      let hookOut = ''
      const hookCode = await runCli({
        argv: ['hook', 'antigravity-cli', 'Stop'],
        registry,
        paths,
        env: { ...env, TOKTAKEN_DISABLED: 'false' },
        cliEntryPath: path.join(tmpDir, 'nonexistent-cli.js'),
        stdinText: JSON.stringify({
          conversationId: convId,
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
        }),
        stdout: (chunk) => {
          hookOut += chunk
        },
      })

      assert.equal(hookCode, 0)
      assert.deepEqual(JSON.parse(hookOut), { decision: 'allow' })

      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const entries = await spool.list()
      assert.equal(entries.length, 1)
      assert.equal(entries[0]?.payload.harness, 'antigravity-cli')
      assert.equal(entries[0]?.payload.requests[0]?.model, 'gemini-4-neon')
      assert.equal(entries[0]?.payload.requests[0]?.reasoningEffort, 'high')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('registers claude-code and handles install, hook spooling with {} stdout, and uninstall', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-cc-test-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      assert.ok(registry.get('claude-code'))

      let installOut = ''
      const installCode = await runCli({
        argv: ['install', 'claude-code'],
        registry,
        paths,
        env,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          installOut += chunk
        },
      })
      assert.equal(installCode, 0)
      assert.match(installOut, /Claude Code\s+claude-code\s+v/)

      const sessionId = '22222222-3333-4444-5555-666666666666'
      const projectDir = path.join(tmpDir, '.claude', 'projects', '-tmp-cc-demo')
      await mkdir(projectDir, { recursive: true })
      const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`)
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-cc-1',
            sessionId,
            timestamp: '2026-12-26T00:00:00.000Z',
            cwd: '/tmp/cc-demo',
            version: '2.1.358',
            message: { role: 'user', content: 'hello' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-cc-1',
            sessionId,
            timestamp: '2026-12-26T00:00:02.000Z',
            effort: 'medium',
            message: {
              id: 'msg_cc_1',
              model: 'claude-opus-5-5',
              stop_reason: 'end_turn',
              usage: {
                input_tokens: 12,
                output_tokens: 80,
                cache_read_input_tokens: 1000,
                cache_creation_input_tokens: 500,
                cache_creation: {
                  ephemeral_5m_input_tokens: 500,
                  ephemeral_1h_input_tokens: 0,
                },
                output_tokens_details: { thinking_tokens: 20 },
              },
            },
          }),
        ].join('\n'),
        'utf8'
      )

      let hookOut = ''
      const hookCode = await runCli({
        argv: ['hook', 'claude-code', 'Stop'],
        registry,
        paths,
        env: { ...env, TOKTAKEN_DISABLED: 'false' },
        cliEntryPath: path.join(tmpDir, 'nonexistent-cli.js'),
        stdinText: JSON.stringify({
          session_id: sessionId,
          transcript_path: transcriptPath,
          cwd: '/tmp/cc-demo',
          hook_event_name: 'Stop',
        }),
        stdout: (chunk) => {
          hookOut += chunk
        },
      })
      assert.equal(hookCode, 0)
      assert.deepEqual(JSON.parse(hookOut), {})

      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const entries = await spool.list()
      assert.equal(entries.length, 1)
      assert.equal(entries[0]?.payload.harness, 'claude-code')
      assert.equal(entries[0]?.payload.requests[0]?.model, 'claude-opus-5-5')
      assert.equal(entries[0]?.payload.requests[0]?.provider, 'anthropic')
      assert.equal(entries[0]?.payload.requests[0]?.reasoningEffort, 'medium')
      assert.equal(entries[0]?.payload.requests[0]?.usage.cacheWriteTokens, 500)
      assert.deepEqual(entries[0]?.payload.requests[0]?.usage.cacheWriteTiers, [{ ttlSeconds: 300, tokens: 500 }])

      const uninstallCode = await runCli({
        argv: ['uninstall', 'claude-code'],
        registry,
        paths,
        env,
        stdout: () => {},
      })
      assert.equal(uninstallCode, 0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('registers codex (with codex-cli/codex-app aliases), pi, and opencode and supports install/uninstall/list', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-new-adapters-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      // Verify registry canonical IDs and Codex aliases
      const ids = registry.list().map((adapter) => adapter.id)
      assert.deepEqual(ids, [
        'antigravity-cli',
        'claude-code',
        'codex',
        'pi',
        'opencode',
        'openclaw',
        'deepseek-harness',
      ])
      assert.equal(registry.get('dsh')?.id, 'deepseek-harness')
      assert.equal(registry.get('codex-cli')?.id, 'codex')
      assert.equal(registry.get('codex-app')?.id, 'codex')
      assert.equal(registry.get('pi')?.id, 'pi')
      assert.equal(registry.get('opencode')?.id, 'opencode')
      assert.equal(registry.get('openclaw')?.id, 'openclaw')

      let listOut = ''
      const listCode = await runCli({
        argv: ['list'],
        registry,
        paths,
        env,
        stdout: (chunk) => {
          listOut += chunk
        },
      })
      assert.equal(listCode, 0)
      assert.match(listOut, /codex-cli, codex-app/)
      assert.match(listOut, /\bpi\b/)
      assert.match(listOut, /\bopencode\b/)

      // Install via alias `codex-app` resolves to `codex`
      let codexInstallOut = ''
      const codexInstallCode = await runCli({
        argv: ['install', 'codex-app'],
        registry,
        paths,
        env,
        cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
        stdout: (chunk) => {
          codexInstallOut += chunk
        },
      })
      assert.equal(codexInstallCode, 0)
      assert.match(codexInstallOut, /Codex \(CLI & App\)\s+codex\s+v/)

      // Install & uninstall pi and opencode
      for (const harnessId of ['pi', 'opencode']) {
        let out = ''
        const installCode = await runCli({
          argv: ['install', harnessId],
          registry,
          paths,
          env,
          cliEntryPath: path.join(tmpDir, 'fake-bin.js'),
          stdout: (chunk) => {
            out += chunk
          },
        })
        assert.equal(installCode, 0)
        assert.match(out, new RegExp(`\\b${harnessId}\\b\\s+v`))
        assert.doesNotMatch(out, /Wrote (?:fail-open|auto-discovered)/)
        if (harnessId === 'opencode') {
          assert.match(out, /opencode reload/)
        } else {
          assert.match(out, /\/reload/)
        }

        const uninstallCode = await runCli({
          argv: ['uninstall', harnessId],
          registry,
          paths,
          env,
          stdout: () => {},
        })
        assert.equal(uninstallCode, 0)
      }

      const codexUninstallCode = await runCli({
        argv: ['uninstall', 'codex-cli'],
        registry,
        paths,
        env,
        stdout: () => {},
      })
      assert.equal(codexUninstallCode, 0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports multi-upstream CLI management, dual fan-out hook delivery, selective sync, and status --json', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-multi-upstream-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      // 1. Configure primary production upstream + add staging upstream.
      assert.equal(
        await runCli({
          argv: ['config', 'set', '--api-url', 'https://prod.example.com', '--device-key', 'tt_dev_prod_key_111111'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      let addOut = ''
      assert.equal(
        await runCli({
          argv: [
            'upstream',
            'add',
            'staging',
            '--api-url',
            'https://staging.example.com',
            '--device-key',
            'tt_dev_staging_key_222222',
          ],
          registry,
          paths,
          env,
          stdout: (chunk) => {
            addOut += chunk
          },
        }),
        0
      )
      assert.match(addOut, /Added upstream "staging"/)

      // 2. Verify `upstream list --json` lists both default (prod) and staging.
      let listJsonOut = ''
      assert.equal(
        await runCli({
          argv: ['upstream', 'list', '--json'],
          registry,
          paths,
          env,
          stdout: (chunk) => {
            listJsonOut += chunk
          },
        }),
        0
      )
      const listed = JSON.parse(listJsonOut) as {
        upstreams: Array<{ name: string; apiUrl: string; enabled: boolean }>
      }
      assert.deepEqual(
        listed.upstreams.map((u) => ({
          name: u.name,
          apiUrl: u.apiUrl,
          enabled: u.enabled,
        })),
        [
          {
            name: 'default',
            apiUrl: 'https://prod.example.com',
            enabled: true,
          },
          {
            name: 'staging',
            apiUrl: 'https://staging.example.com',
            enabled: true,
          },
        ]
      )

      // 3. Prepare a synthetic Claude Code transcript and run `hook claude-code Stop --sync`.
      const sessionId = '33333333-4444-5555-6666-777777777777'
      const projectDir = path.join(tmpDir, '.claude', 'projects', '-tmp-multi-demo')
      await mkdir(projectDir, { recursive: true })
      const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`)
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-m-1',
            sessionId,
            timestamp: '2026-12-27T00:00:00.000Z',
            cwd: '/tmp/multi-demo',
            version: '2.1.358',
            message: { role: 'user', content: 'hi' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-m-1',
            sessionId,
            timestamp: '2026-12-27T00:00:03.000Z',
            message: {
              id: 'msg_m_1',
              model: 'claude-opus-5-5',
              stop_reason: 'end_turn',
              usage: { input_tokens: 40, output_tokens: 60 },
            },
          }),
        ].join('\n'),
        'utf8'
      )

      const ingestCalls: Array<{ url: string; auth: string | null }> = []
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/v1/health')) {
          return new Response(
            JSON.stringify({
              data: { service: 'toktaken-api', telemetryDriver: 'postgres' },
            }),
            { status: 200 }
          )
        }
        const headers = new Headers(init?.headers)
        ingestCalls.push({ url, auth: headers.get('authorization') })
        const body = JSON.parse(String(init?.body)) as {
          turnId: string
          sessionId: string
          requests: unknown[]
        }
        return new Response(
          JSON.stringify({
            data: {
              turnId: body.turnId,
              sessionId: body.sessionId,
              deviceId: 'dev_multi',
              acceptedRequests: body.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      let hookOut = ''
      assert.equal(
        await runCli({
          argv: ['hook', 'claude-code', 'Stop', '--sync'],
          registry,
          paths,
          env: { ...env, TOKTAKEN_DISABLED: 'false' },
          stdinText: JSON.stringify({
            session_id: sessionId,
            transcript_path: transcriptPath,
            cwd: '/tmp/multi-demo',
            hook_event_name: 'Stop',
          }),
          fetchImpl: mockFetch,
          stdout: (chunk) => {
            hookOut += chunk
          },
        }),
        0
      )
      assert.deepEqual(JSON.parse(hookOut), {})
      assert.equal(ingestCalls.length, 2)
      assert.ok(
        ingestCalls.some(
          (c) => c.url === 'https://prod.example.com/api/v1/ingest/turns' && c.auth === 'Bearer tt_dev_prod_key_111111'
        )
      )
      assert.ok(
        ingestCalls.some(
          (c) =>
            c.url === 'https://staging.example.com/api/v1/ingest/turns' && c.auth === 'Bearer tt_dev_staging_key_222222'
        )
      )

      // 4. Selective backfill to staging ONLY via `sync --upstream staging --include-reported`.
      ingestCalls.length = 0
      let syncOut = ''
      assert.equal(
        await runCli({
          argv: ['sync', 'claude-code', '--upstream', 'staging', '--include-reported'],
          registry,
          paths,
          env,
          fetchImpl: mockFetch,
          stdout: (chunk) => {
            syncOut += chunk
          },
        }),
        0
      )
      assert.match(syncOut, /Flush result: sent=1/)
      assert.equal(ingestCalls.length, 1)
      assert.equal(ingestCalls[0]?.url, 'https://staging.example.com/api/v1/ingest/turns')

      // 5. `status --json` reports health & spool per upstream.
      let statusOut = ''
      assert.equal(
        await runCli({
          argv: ['status', '--json'],
          registry,
          paths,
          env,
          fetchImpl: mockFetch,
          stdout: (chunk) => {
            statusOut += chunk
          },
        }),
        0
      )
      const statusJson = JSON.parse(statusOut) as {
        upstreams: Array<{
          name: string
          health: { ok: boolean }
          pendingSpool: number
        }>
      }
      assert.equal(statusJson.upstreams.length, 2)
      assert.equal(statusJson.upstreams[0]?.health.ok, true)
      assert.equal(statusJson.upstreams[1]?.health.ok, true)

      // 6. Disable, re-enable, and remove staging.
      assert.equal(
        await runCli({
          argv: ['upstream', 'disable', 'staging'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      assert.equal(
        await runCli({
          argv: ['upstream', 'enable', 'staging'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
      assert.equal(
        await runCli({
          argv: ['upstream', 'remove', 'staging'],
          registry,
          paths,
          env,
          stdout: () => {},
        }),
        0
      )
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports `toktaken relay status|stop`, reports relay state in status/doctor, and routes realtime + turn hooks through RelayServer', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-relay-'))
    let relay: RelayServer | null = null
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await runCli({
        argv: ['config', 'set', '--api-url', 'http://127.0.0.1:9', '--device-key', 'tt_dev_relay_cli_key_123'],
        registry,
        paths,
        env,
        stdout: () => {},
      })

      // 1. Before starting relay: `relay status` and `doctor` report `stopped (on-demand)`.
      let stoppedStatusOut = ''
      assert.equal(
        await runCli({
          argv: ['relay', 'status'],
          registry,
          paths,
          env,
          stdout: (c) => {
            stoppedStatusOut += c
          },
        }),
        0
      )
      assert.match(stoppedStatusOut, /stopped \(on-demand\)/)

      // 2. Start RelayServer and verify `relay status --json`, `status`, and `doctor` report running pid.
      const realtimeReceived: TelemetryRealtimeIngestInput[] = []
      const turnsReceived: string[] = []
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/v1/health')) {
          return new Response(
            JSON.stringify({
              data: { service: 'api', telemetryDriver: 'postgres' },
            }),
            {
              status: 200,
            }
          )
        }
        if (url.endsWith('/api/v1/ingest/realtime')) {
          realtimeReceived.push(JSON.parse(String(init?.body)) as TelemetryRealtimeIngestInput)
          return new Response(null, { status: 204 })
        }
        const body = JSON.parse(String(init?.body)) as {
          turnId: string
          sessionId: string
          requests: unknown[]
        }
        turnsReceived.push(body.turnId)
        return new Response(
          JSON.stringify({
            data: {
              turnId: body.turnId,
              sessionId: body.sessionId,
              deviceId: 'dev_cli_relay',
              acceptedRequests: body.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      relay = new RelayServer({
        paths,
        env,
        coalesceMs: 25,
        fetchImpl: mockFetch,
      })
      await relay.start()

      let relayJsonOut = ''
      assert.equal(
        await runCli({
          argv: ['relay', 'status', '--json'],
          registry,
          paths,
          env,
          stdout: (c) => {
            relayJsonOut += c
          },
        }),
        0
      )
      const parsedRelayStatus = JSON.parse(relayJsonOut) as {
        running: boolean
        pid: number
      }
      assert.equal(parsedRelayStatus.running, true)
      assert.equal(parsedRelayStatus.pid, process.pid)

      let doctorOut = ''
      assert.equal(
        await runCli({
          argv: ['doctor'],
          registry,
          paths,
          env,
          fetchImpl: mockFetch,
          stdout: (c) => {
            doctorOut += c
          },
        }),
        0
      )
      assert.match(doctorOut, /Relay\s+:\s+running \(pid=/)

      // 3. Invoke `hook antigravity-cli PostInvocation` -> sends realtime pulse through RelayServer!
      const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb'
      const logsDir = path.join(tmpDir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })
      const transcriptPath = path.join(logsDir, 'transcript.jsonl')
      await writeFile(
        transcriptPath,
        `${[
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-28T02:00:00Z',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-28T02:00:02Z',
            model: 'gemini-4-neon-high',
            input_tokens: 900,
            output_tokens: 60,
          }),
        ].join('\n')}\n`,
        'utf8'
      )

      let postInvOut = ''
      assert.equal(
        await runCli({
          argv: ['hook', 'antigravity-cli', 'PostInvocation'],
          registry,
          paths,
          env,
          fetchImpl: mockFetch,
          stdinText: JSON.stringify({
            conversationId: convId,
            transcriptPath,
            cwd: '/tmp/cli-relay-project',
            hookEventName: 'PostInvocation',
          }),
          stdout: (c) => {
            postInvOut += c
          },
        }),
        0
      )
      assert.deepEqual(JSON.parse(postInvOut), {})

      const deadline = Date.now() + 2_000
      while (realtimeReceived.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(realtimeReceived.length, 1)
      assert.equal(realtimeReceived[0]?.requests[0]?.requestId, (await identities(paths, env)).request(convId, `${convId}:step:1`))

      // 4. Invoke `hook antigravity-cli Stop --sync` -> routes spool flush through RelayServer!
      assert.equal(
        await runCli({
          argv: ['hook', 'antigravity-cli', 'Stop', '--sync'],
          registry,
          paths,
          env,
          fetchImpl: mockFetch,
          stdinText: JSON.stringify({
            conversationId: convId,
            transcriptPath,
            cwd: '/tmp/cli-relay-project',
            terminationReason: 'NO_TOOL_CALL',
          }),
          stdout: () => {},
        }),
        0
      )
      assert.deepEqual(turnsReceived, [(await identities(paths, env)).id(`${convId}:t:0`)])

      // 5. `toktaken relay stop` shuts down the running relay cleanly.
      let stopOut = ''
      assert.equal(
        await runCli({
          argv: ['relay', 'stop'],
          registry,
          paths,
          env,
          stdout: (c) => {
            stopOut += c
          },
        }),
        0
      )
      assert.match(stopOut, /Stopped relay/)
      await relay.waitUntilStopped()
      relay = null
    } finally {
      await relay?.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports `toktaken sync all` across all sync-capable harnesses', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-sync-all-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await runCli({
        argv: ['config', 'set', '--api-url', 'https://sync.example.com', '--device-key', 'tt_dev_sync_all_key_123456'],
        registry,
        paths,
        env,
        stdout: () => {},
      })

      // Seed both Antigravity CLI and Claude Code sessions
      const convId = 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff'
      const agyLogsDir = path.join(tmpDir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
      await mkdir(agyLogsDir, { recursive: true })
      await writeFile(
        path.join(agyLogsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-27T08:00:00Z',
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-27T08:00:02Z',
            model: 'gemini-4-neon-high',
            input_tokens: 300,
            output_tokens: 80,
          }),
        ].join('\n'),
        'utf8'
      )

      const ccSessionId = '99999999-8888-7777-6666-555555555555'
      const ccProjectDir = path.join(tmpDir, '.claude', 'projects', '-tmp-sync-all')
      await mkdir(ccProjectDir, { recursive: true })
      await writeFile(
        path.join(ccProjectDir, `${ccSessionId}.jsonl`),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-sa-1',
            sessionId: ccSessionId,
            timestamp: '2026-12-27T09:00:00.000Z',
            cwd: '/tmp/sync-all',
            version: '2.1.358',
            message: { role: 'user', content: 'sync all' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-sa-1',
            sessionId: ccSessionId,
            timestamp: '2026-12-27T09:00:02.000Z',
            message: {
              id: 'msg_sa_1',
              model: 'claude-opus-5-5',
              stop_reason: 'end_turn',
              usage: { input_tokens: 150, output_tokens: 70 },
            },
          }),
        ].join('\n'),
        'utf8'
      )

      const receivedHarnesses: string[] = []
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>

        if (url.endsWith('/api/v1/ingest/turns/batch')) {
          const turns =
            (body.turns as Array<{
              harness: string
              turnId: string
              sessionId: string
              requests: unknown[]
            }>) ?? []
          for (const t of turns) receivedHarnesses.push(t.harness)
          return new Response(
            JSON.stringify({
              data: {
                totalTurns: turns.length,
                acceptedTurns: turns.length,
                duplicateTurns: 0,
                acceptedRequests: turns.length,
                driver: 'postgres',
                results: turns.map((t) => ({
                  turnId: t.turnId,
                  sessionId: t.sessionId,
                  deviceId: 'dev_sync_all',
                  acceptedRequests: t.requests.length,
                  duplicate: false,
                })),
              },
            }),
            { status: 201 }
          )
        }

        const single = body as {
          harness: string
          turnId: string
          sessionId: string
          requests: unknown[]
        }
        receivedHarnesses.push(single.harness)
        return new Response(
          JSON.stringify({
            data: {
              turnId: single.turnId,
              sessionId: single.sessionId,
              deviceId: 'dev_sync_all',
              acceptedRequests: single.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      let syncAllOut = ''
      const code = await runCli({
        argv: ['sync', 'all'],
        registry,
        paths,
        env,
        fetchImpl: mockFetch,
        stdout: (chunk) => {
          syncAllOut += chunk
        },
      })

      assert.equal(code, 0)
      assert.match(syncAllOut, /Historical Sync/)
      assert.match(syncAllOut, /\[antigravity-cli\] Scanned 1 session/)
      assert.match(syncAllOut, /\[claude-code\] Scanned 1 session/)
      assert.match(syncAllOut, /上传进度/)
      assert.match(syncAllOut, /█+/)
      assert.match(syncAllOut, /100% · 2\/2 · 剩余 0/)
      assert.match(syncAllOut, /Flush result: sent=2/)
      assert.deepEqual(receivedHarnesses.sort(), ['antigravity-cli', 'claude-code'])

      // Re-run with liveProgress: true and includeReported: true to verify live TUI dashboard
      let liveOut = ''
      const liveResult = await runHistoricalSync({
        adapters: registry.list(),
        paths,
        env,
        fetchImpl: mockFetch,
        includeReported: true,
        liveProgress: true,
        writeOut: (chunk) => {
          liveOut += chunk
        },
      })
      assert.equal(liveResult.exitCode, 0)
      assert.match(liveOut, /\x1b\[\?2026h/)
      assert.match(liveOut, /\x1b\[\d+A\r/)
      assert.match(liveOut, /\x1b\[\?25l/)
      assert.match(liveOut, /\x1b\[\?25h/)
      assert.match(liveOut, /数据源扫描/)
      assert.match(liveOut, /antigravity-cli/)
      assert.match(liveOut, /claude-code/)
      assert.match(liveOut, /数据上报/)
      assert.match(liveOut, /100% · 2\/2 · 剩余 0/)
      await assert.rejects(access(paths.relaySocketPath))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('syncs >1000 turns across >500 sessions in bounded chunks with zero spool drops and zero cursor eviction', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-sync-large-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await runCli({
        argv: [
          'config',
          'set',
          '--api-url',
          'https://large.example.com',
          '--device-key',
          'tt_dev_large_sync_key_123456',
        ],
        registry,
        paths,
        env,
        stdout: () => {},
      })

      // 625 sessions x 2 turns = 1,250 turns (exceeds legacy 1,000 spool cap AND legacy 500 cursor cap).
      const sessionCount = 625
      const turnsPerSession = 2
      const syntheticAdapter = createSyntheticSyncAdapter('codex', sessionCount, turnsPerSession)

      const receivedTurnIds = new Set<string>()
      let peakSpoolFiles = 0
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const spoolFiles = await readdir(paths.spoolDir).catch(() => [])
        const jsonCount = spoolFiles.filter((name) => name.endsWith('.json')).length
        if (jsonCount > peakSpoolFiles) {
          peakSpoolFiles = jsonCount
        }
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = JSON.parse(String(init?.body)) as { turns: TelemetryTurnIngestInput[] } | TelemetryTurnIngestInput
        if (url.endsWith('/api/v1/ingest/turns/batch') && 'turns' in body) {
          for (const turn of body.turns) receivedTurnIds.add(turn.turnId)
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
                  deviceId: 'dev_large',
                  acceptedRequests: turn.requests.length,
                  duplicate: false,
                })),
              },
            }),
            { status: 201 }
          )
        }
        const single = body as TelemetryTurnIngestInput
        receivedTurnIds.add(single.turnId)
        return new Response(
          JSON.stringify({
            data: {
              turnId: single.turnId,
              sessionId: single.sessionId,
              deviceId: 'dev_large',
              acceptedRequests: single.requests.length,
              duplicate: false,
              driver: 'postgres',
            },
          }),
          { status: 201 }
        )
      }

      let out1 = ''
      const run1 = await runHistoricalSync({
        adapters: [syntheticAdapter],
        paths,
        env,
        fetchImpl: mockFetch,
        writeOut: (chunk) => {
          out1 += chunk
        },
      })

      assert.equal(run1.exitCode, 0)
      assert.equal(run1.totalTurns, 1_250)
      assert.equal(run1.flushSummary?.sent, 1_250)
      assert.equal(run1.flushSummary?.remaining, 0)
      assert.equal(receivedTurnIds.size, 1_250)
      assert.ok(
        peakSpoolFiles <= DEFAULT_SYNC_CHUNK_SIZE,
        `Expected peak spool files (${peakSpoolFiles}) <= chunk size (${DEFAULT_SYNC_CHUNK_SIZE})`
      )
      assert.match(out1, /100% · 1,250\/1,250 · 剩余 0/)

      // Verify all 625 session cursors persisted and a second incremental sync finds 0 new turns.
      const cursorStore = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
      assert.equal((await cursorStore.getSession('codex', 'codex-sess-0000'))?.lastStepIndex, 2)
      assert.equal((await cursorStore.getSession('codex', 'codex-sess-0312'))?.lastStepIndex, 2)
      assert.equal((await cursorStore.getSession('codex', 'codex-sess-0624'))?.lastStepIndex, 2)

      const run2 = await runHistoricalSync({
        adapters: [syntheticAdapter],
        paths,
        env,
        fetchImpl: mockFetch,
        writeOut: () => {},
      })
      assert.equal(run2.exitCode, 0)
      assert.equal(run2.totalTurns, 0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('commits cursors only for delivered chunks on mid-sync outage and resumes cleanly without losing turns', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-sync-resume-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await runCli({
        argv: ['config', 'set', '--api-url', 'https://resume.example.com', '--device-key', 'tt_dev_resume_key_123456'],
        registry,
        paths,
        env,
        stdout: () => {},
      })

      // 5 sessions x 2 turns = 10 turns; chunkSize = 4 -> chunk1=[s0,s1], chunk2=[s2,s3], chunk3=[s4].
      const adapter = createSyntheticSyncAdapter('pi', 5, 2)
      const deliveredTurnIds: string[] = []
      let failRequests = false
      let batchCalls = 0

      const mockFetch: typeof fetch = async (_input, init) => {
        if (String(_input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        batchCalls += 1
        if (failRequests || batchCalls === 2) {
          return new Response(
            JSON.stringify({
              error: { code: 'E_UPSTREAM_DOWN', message: 'outage' },
            }),
            { status: 503 }
          )
        }
        const body = JSON.parse(String(init?.body)) as {
          turns: TelemetryTurnIngestInput[]
        }
        for (const turn of body.turns) deliveredTurnIds.push(turn.turnId)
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
                deviceId: 'dev_resume',
                acceptedRequests: turn.requests.length,
                duplicate: false,
              })),
            },
          }),
          { status: 201 }
        )
      }

      let failedOut = ''
      const interrupted = await runHistoricalSync({
        adapters: [adapter],
        paths,
        env,
        chunkSize: 4,
        fetchImpl: mockFetch,
        writeOut: (chunk) => {
          failedOut += chunk
        },
      })

      assert.equal(interrupted.exitCode, 1)
      assert.equal(interrupted.flushSummary?.sent, 4)
      assert.equal(interrupted.flushSummary?.deferred, 4)
      assert.equal(interrupted.flushSummary?.remaining, 4) // chunk 3 was NOT dumped into spool
      assert.match(failedOut, /40% · 4\/10 · 剩余 6/)
      assert.match(failedOut, /提前中断/)

      // Chunk 1 sessions (s0, s1) committed; chunks 2 & 3 sessions (s2, s3, s4) NOT committed.
      const cursorStore = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
      assert.ok(await cursorStore.getSession('pi', 'pi-sess-0000'))
      assert.ok(await cursorStore.getSession('pi', 'pi-sess-0001'))
      assert.equal(await cursorStore.getSession('pi', 'pi-sess-0002'), null)
      assert.equal(await cursorStore.getSession('pi', 'pi-sess-0003'), null)
      assert.equal(await cursorStore.getSession('pi', 'pi-sess-0004'), null)

      // Network recovers -> incremental sync skips s0/s1, deduplicates s2/s3 against spool, sends s2..s4 once.
      failRequests = false
      const resumed = await runHistoricalSync({
        adapters: [adapter],
        paths,
        env,
        chunkSize: 4,
        fetchImpl: mockFetch,
        writeOut: () => {},
      })

      assert.equal(resumed.exitCode, 0)
      assert.equal(resumed.totalTurns, 6)
      assert.equal(resumed.flushSummary?.sent, 6)
      assert.equal(resumed.flushSummary?.remaining, 0)
      assert.equal(deliveredTurnIds.length, 10)
      assert.equal(new Set(deliveredTurnIds).size, 10)
      assert.ok(await cursorStore.getSession('pi', 'pi-sess-0004'))
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps healthy upstream draining across chunks without retrying dead sibling upstream per chunk', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-sync-partial-upstream-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })

      await runCli({
        argv: ['config', 'set', '--api-url', 'https://prod.example.com', '--device-key', 'tt_dev_prod_key_123456'],
        registry,
        paths,
        env,
        stdout: () => {},
      })
      await runCli({
        argv: [
          'upstream',
          'add',
          'staging',
          '--api-url',
          'https://staging.example.com',
          '--device-key',
          'tt_dev_staging_key_123456',
        ],
        registry,
        paths,
        env,
        stdout: () => {},
      })

      // 6 sessions x 2 turns = 12 turns across 3 chunks of 4 turns.
      const adapter = createSyntheticSyncAdapter('opencode', 6, 2)
      let stagingDown = true
      let stagingAttemptCalls = 0
      const prodDelivered: string[] = []
      const stagingDelivered: string[] = []

      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/project-labels')) return Response.json({ data: JSON.parse(String(init?.body)) })
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = JSON.parse(String(init?.body)) as {
          turns: TelemetryTurnIngestInput[]
        }
        if (url.startsWith('https://staging.example.com')) {
          stagingAttemptCalls += 1
          if (stagingDown) {
            return new Response(
              JSON.stringify({
                error: { code: 'E_UPSTREAM_DOWN', message: 'maintenance' },
              }),
              { status: 503 }
            )
          }
          for (const turn of body.turns) stagingDelivered.push(turn.turnId)
        } else {
          for (const turn of body.turns) prodDelivered.push(turn.turnId)
        }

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
                deviceId: 'dev_multi_chunk',
                acceptedRequests: turn.requests.length,
                duplicate: false,
              })),
            },
          }),
          { status: 201 }
        )
      }

      const syncResult = await runHistoricalSync({
        adapters: [adapter],
        paths,
        env,
        chunkSize: 4,
        fetchImpl: mockFetch,
        writeOut: () => {},
      })

      assert.equal(syncResult.exitCode, 1)
      assert.equal(prodDelivered.length, 12)
      assert.equal(stagingAttemptCalls, 1) // tripped on chunk 1, NOT retried on chunks 2 & 3!
      assert.equal(syncResult.flushSummary?.dropped, 0)
      const prodSummary = syncResult.flushSummary?.upstreams?.find((u) => u.name === 'default')
      const stagingSummary = syncResult.flushSummary?.upstreams?.find((u) => u.name === 'staging')
      assert.equal(prodSummary?.sent, 12)
      assert.equal(prodSummary?.remaining, 0)
      assert.equal(stagingSummary?.remaining, 12)

      // Cursors were NOT advanced because staging still has undelivered turns.
      const cursorStore = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
      assert.equal(await cursorStore.getSession('opencode', 'opencode-sess-0000'), null)

      // Once staging recovers, a plain spool flush drains all 12 turns to staging without re-sending to prod.
      stagingDown = false
      const config = await loadReporterConfig({ paths, env })
      const spool = new DiskSpoolStore({
        spoolDir: paths.spoolDir,
        deadLetterDir: paths.deadLetterDir,
      })
      const reporter = new TelemetryReporter({
        config,
        spool,
        logger: createReporterLogger({ logFile: paths.logFile }),
        fetchImpl: mockFetch,
      })
      const recovery = await reporter.flush()
      assert.equal(recovery.sent, 12)
      assert.equal(recovery.remaining, 0)
      assert.equal(prodDelivered.length, 12)
      assert.equal(stagingDelivered.length, 12)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('formats single-line visual progress bars with accurate percentage, completed, and remaining counts', () => {
    const ui = createCliUi({ useColor: false, width: 78 })

    assert.deepEqual(computeProgressSnapshot(0, 200), {
      completed: 0,
      total: 200,
      remaining: 200,
      percent: 0,
    })
    assert.deepEqual(computeProgressSnapshot(137, 200), {
      completed: 137,
      total: 200,
      remaining: 63,
      percent: 69,
    })
    assert.deepEqual(computeProgressSnapshot(200, 200), {
      completed: 200,
      total: 200,
      remaining: 0,
      percent: 100,
    })

    const halfRow = formatProgressBarRow({
      label: '[3/5] 扫描 codex',
      completed: 330,
      total: 660,
      ui,
      labelWidth: 16,
    })
    assert.equal(halfRow.includes('\n'), false)
    assert.equal(displayWidth(halfRow), ui.width + 2)
    assert.match(halfRow, /50% · 330\/660 · 剩余 330/)
    assert.match(halfRow, /█+░+/)

    // Narrow width with very long label still clamps cleanly to a single framed row
    const narrowUi = createCliUi({ useColor: false, width: 64 })
    const clampedRow = formatProgressBarRow({
      label: '[1/5] 扫描 antigravity-cli-super-long-name',
      completed: 1250,
      total: 5000,
      ui: narrowUi,
      labelWidth: 24,
    })
    assert.equal(clampedRow.includes('\n'), false)
    assert.equal(displayWidth(clampedRow), narrowUi.width + 2)
    assert.match(clampedRow, /25% · 1,250\/5,000 · 剩余 3,750/)

    // Non-TTY renderer suppresses intermediate live overwrites and prints clean finish row
    let nonTtyOut = ''
    const nonTty = new SyncProgressRenderer({
      writeOut: (chunk) => {
        nonTtyOut += chunk
      },
      ui,
      live: false,
    })
    nonTty.update({ label: '上传进度', completed: 1, total: 4 })
    nonTty.update({ label: '上传进度', completed: 2, total: 4 })
    assert.equal(nonTtyOut, '')
    nonTty.finish({ label: '上传进度', completed: 4, total: 4 })
    assert.equal(nonTtyOut.includes('\r'), false)
    assert.match(nonTtyOut, /100% · 4\/4 · 剩余 0/)

    // TTY renderer writes in-place updates and clears cleanly before final row
    let ttyOut = ''
    const tty = new SyncProgressRenderer({
      writeOut: (chunk) => {
        ttyOut += chunk
      },
      ui,
      live: true,
      throttleMs: 0,
    })
    tty.update({ label: '上传进度', completed: 0, total: 4 })
    tty.update({ label: '上传进度', completed: 2, total: 4 })
    tty.finish({ label: '上传进度', completed: 4, total: 4 })
    assert.match(ttyOut, /\r\x1b\[2K.*0% · 0\/4 · 剩余 4/)
    assert.match(ttyOut, /\r\x1b\[2K.*50% · 2\/4 · 剩余 2/)
    assert.match(ttyOut, /100% · 4\/4 · 剩余 0\s+│\n$/)
  })

  it('warns prominently in status/doctor when installed Harness plugins mismatch CLI version and updates via `toktaken update`', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-cli-update-test-'))
    try {
      const env = {
        TOKTAKEN_CONFIG_DIR: path.join(tmpDir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(tmpDir, 'state'),
      }
      const paths = resolveReporterPaths({ env })
      const registry = createDefaultHarnessRegistry({ homeDir: tmpDir })
      const fakeCli = path.join(tmpDir, 'fake-bin.js')

      // Install antigravity-cli at older version (0.1.0), claude-code as legacy unstamped script, and codex at current CLI_VERSION.
      await registry.require('antigravity-cli').install({
        nodePath: process.execPath,
        cliEntryPath: fakeCli,
        pluginVersion: '0.1.0',
      })
      await registry.require('claude-code').install({
        nodePath: process.execPath,
        cliEntryPath: fakeCli,
        pluginVersion: CLI_VERSION,
      })
      // Strip version marker from claude-code runner to simulate legacy pre-versioning install.
      await writeFile(
        path.join(tmpDir, '.claude', 'hooks', 'toktaken-claude-code-hook.sh'),
        '#!/usr/bin/env sh\n# Legacy TokTaken runner without version header\nprintf "{}\\n"\n',
        'utf8'
      )
      await registry.require('codex').install({
        nodePath: process.execPath,
        cliEntryPath: fakeCli,
        pluginVersion: CLI_VERSION,
      })

      const healthFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ status: 'ok', service: 'toktaken-api' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })

      // 1. Human `toktaken status` surfaces prominent warning + outdated badges
      let statusOut = ''
      const statusCode = await runCli({
        argv: ['status'],
        registry,
        paths,
        env,
        fetchImpl: healthFetch,
        stdout: (chunk) => {
          statusOut += chunk
        },
      })
      assert.equal(statusCode, 0)
      assert.match(statusOut, /update available: v0\.1\.0 -> v/)
      assert.match(statusOut, /update available: unknown -> v/)
      assert.match(statusOut, new RegExp(`\\[installed v${CLI_VERSION.replaceAll('.', '\\.')}\\]`))
      assert.match(statusOut, /检测到 2 个已安装的 Harness 插件与当前 CLI/)
      assert.match(statusOut, /toktaken update/)

      // 2. Machine `toktaken status --json` exposes cliVersion & outdatedHarnesses
      let statusJsonOut = ''
      await runCli({
        argv: ['status', '--json'],
        registry,
        paths,
        env,
        fetchImpl: healthFetch,
        stdout: (chunk) => {
          statusJsonOut += chunk
        },
      })
      const statusJson = JSON.parse(statusJsonOut) as {
        cliVersion: string
        outdatedHarnesses: Array<{
          harness: string
          installedPluginVersion: string | null
          bundledPluginVersion: string
        }>
      }
      assert.equal(statusJson.cliVersion, CLI_VERSION)
      assert.equal(statusJson.outdatedHarnesses.length, 2)
      assert.deepEqual(
        statusJson.outdatedHarnesses.map((item) => [item.harness, item.installedPluginVersion]),
        [
          ['antigravity-cli', '0.1.0'],
          ['claude-code', null],
        ]
      )

      // 3. `toktaken doctor` flags outdated plugins with [OUTDATED] and warning banner
      let doctorOut = ''
      const doctorCode = await runCli({
        argv: ['doctor'],
        registry,
        paths,
        env,
        fetchImpl: healthFetch,
        stdout: (chunk) => {
          doctorOut += chunk
        },
      })
      assert.equal(doctorCode, 0)
      assert.match(doctorOut, /\[OUTDATED\] antigravity-cli/)
      assert.match(doctorOut, /\[OUTDATED\] claude-code/)
      assert.match(doctorOut, /\[REVIEW\] codex/)
      assert.match(doctorOut, /\/hooks/)
      assert.match(doctorOut, /plugin version mismatch/)
      assert.match(doctorOut, /检测到 2 个已安装的 Harness 插件与当前 CLI/)

      // 4. `toktaken update` refreshes all installed V1 integrations once, including same-version runners
      let updateOut = ''
      const updateCode = await runCli({
        argv: ['update'],
        registry,
        paths,
        env,
        cliEntryPath: fakeCli,
        stdout: (chunk) => {
          updateOut += chunk
        },
      })
      assert.equal(updateCode, 0)
      assert.match(updateOut, /Antigravity CLI\s+antigravity-cli\s+v0\.1\.0 -> v/)
      assert.match(updateOut, /Claude Code\s+claude-code\s+unknown -> v/)
      assert.match(updateOut, /\bcodex\b/)
      assert.match(updateOut, /Updated 3 Harness Plugins/)

      // Also verify `install all` is concise by default and only shows file paths with `--verbose`
      let installAllOut = ''
      const installAllCode = await runCli({
        argv: ['install', 'all'],
        registry,
        paths,
        env,
        cliEntryPath: fakeCli,
        stdout: (chunk) => {
          installAllOut += chunk
        },
      })
      assert.equal(installAllCode, 0)
      assert.match(installAllOut, /Installed 6 Harnesses/)
      assert.match(installAllOut, /opencode reload/)
      assert.match(installAllOut, /openclaw plugins reload/)
      assert.match(installAllOut, /\/reload/)
      assert.doesNotMatch(installAllOut, /Wrote plugin manifest/)
      assert.doesNotMatch(installAllOut, /Wrote fail-open hook runner/)

      let installVerboseOut = ''
      const installVerboseCode = await runCli({
        argv: ['install', 'claude-code', '--verbose'],
        registry,
        paths,
        env,
        cliEntryPath: fakeCli,
        stdout: (chunk) => {
          installVerboseOut += chunk
        },
      })
      assert.equal(installVerboseCode, 0)
      assert.match(installVerboseOut, /Wrote fail-open hook runner/)

      // 5. Re-checking status --json and running `toktaken update` again shows everything up to date
      let afterJsonOut = ''
      await runCli({
        argv: ['status', '--json'],
        registry,
        paths,
        env,
        fetchImpl: healthFetch,
        stdout: (chunk) => {
          afterJsonOut += chunk
        },
      })
      const afterJson = JSON.parse(afterJsonOut) as {
        outdatedHarnesses: unknown[]
      }
      assert.equal(afterJson.outdatedHarnesses.length, 0)

      let secondUpdateOut = ''
      const secondUpdateCode = await runCli({
        argv: ['update'],
        registry,
        paths,
        env,
        cliEntryPath: fakeCli,
        stdout: (chunk) => {
          secondUpdateOut += chunk
        },
      })
      assert.equal(secondUpdateCode, 0)
      assert.match(secondUpdateOut, /All 6 installed Harness plugin\(s\) are already up to date/)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

function createSyntheticSyncAdapter(harnessId: string, sessionCount: number, turnsPerSession: number): HarnessAdapter {
  return {
    id: harnessId,
    displayName: harnessId,
    description: `Synthetic ${harnessId} adapter`,
    supportedEvents: [],
    async getStatus() {
      return {
        harness: harnessId,
        displayName: harnessId,
        detected: true,
        installed: true,
        details: [],
      }
    },
    async install() {
      return {
        harness: harnessId,
        installed: true,
        targetPath: '/tmp',
        details: [],
      }
    },
    async uninstall() {
      return {
        harness: harnessId,
        removed: true,
        targetPath: '/tmp',
        details: [],
      }
    },
    async handleHook() {
      return { turns: [], stdoutJson: {} }
    },
    async collectTurns(options, deps) {
      const turns: TelemetryTurnIngestInput[] = []
      const cursorUpdates: SessionCursor[] = []
      options.onProgress?.({
        completed: 0,
        total: sessionCount,
        turnsFound: 0,
      })

      for (let s = 0; s < sessionCount; s += 1) {
        const sessionId = `${harnessId}-sess-${String(s).padStart(4, '0')}`
        const cursor = options.includeReported ? null : await deps.cursorStore.getSession(harnessId, sessionId)
        const afterStep = cursor?.lastStepIndex ?? 0

        let lastTurnId: string | undefined
        for (let t = 1; t <= turnsPerSession; t += 1) {
          if (t <= afterStep) continue
          const ts = new Date(Date.UTC(2026, 11, 20, 0, s, t)).toISOString()
          const turnId = `${sessionId}:t:${t}`
          lastTurnId = turnId
          turns.push({
            sessionId,
            turnId,
            harness: harnessId,
            status: 'completed',
            startedAt: ts,
            endedAt: ts,
            durationMs: 1_000,
            requests: [
              {
                requestId: `${turnId}:req:0`,
                sequence: 0,
                model: 'gpt-5-codex',
                provider: 'openai',
                type: 'main',
                status: 'ok',
                durationMs: 1_000,
                usage: {
                  inputTokens: 100,
                  outputTokens: 25,
                },
              },
            ],
          })
        }

        if (lastTurnId) {
          cursorUpdates.push({
            sessionId,
            lastStepIndex: turnsPerSession,
            lastTurnId,
            updatedAt: new Date(Date.UTC(2026, 11, 20, 1, s, 0)).toISOString(),
          })
        }

        options.onProgress?.({
          completed: s + 1,
          total: sessionCount,
          turnsFound: turns.length,
        })
      }

      return {
        turns,
        scannedSessions: sessionCount,
        cursorUpdates,
      }
    },
  }
}

it('estimates the legacy cutoff across a Codex rollout and uploads the whole turn', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toktaken-long-turn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    TOKTAKEN_CONFIG_DIR: path.join(dir, 'config'),
    TOKTAKEN_STATE_DIR: path.join(dir, 'state'),
    TOKTAKEN_API_URL: 'http://127.0.0.1:9',
    TOKTAKEN_DEVICE_KEY: 'tt_dev_synthetic_key',
  }
  const paths = resolveReporterPaths({ env })
  const registry = createDefaultHarnessRegistry({ homeDir: dir })
  const timestamp = '2026-12-24T04:00:00.000Z'
  const lines = [
    { type: 'session_meta', payload: { id: 'session', source: 'cli' } },
    { type: 'turn_context', payload: { turn_id: 'turn', model: 'gpt-5' } },
    ...Array.from({ length: 1201 }, (_, i) => ({
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn',
        response_id: `resp-${i}`,
        usage: {
          input_tokens: 18,
          cached_input_tokens: 8,
          output_tokens: 2,
          reasoning_output_tokens: 1,
        },
      },
    })),
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
  ]
  await writeFile(
    path.join(dir, 'rollout-long.jsonl'),
    lines.map((line) => JSON.stringify({ timestamp, ...line })).join('\n') + '\n'
  )
  const turns: TelemetryTurnIngestInput[] = []
  let output = ''
  const sync = (...flags: string[]) =>
    runCli({
      argv: ['sync', 'codex', '--data-dir', dir, ...flags],
      paths,
      registry,
      env,
      stdout: (s) => {
        output += s
      },
      fetchImpl: async (_, init) => {
        const turn = JSON.parse(String(init?.body))
    if (turn.labels) return Response.json({ data: turn })
        turns.push(turn)
        return Response.json({
          data: {
            sessionId: turn.sessionId,
            turnId: turn.turnId,
            deviceId: 'dev',
            acceptedRequests: turn.requests.length,
            duplicate: false,
            driver: 'postgres',
          },
        })
      },
    })
  assert.equal(await sync('--include-reported', '--dry-run'), 0)
  assert.match(output, /turns=1\s+requests=701\s+tokens=14020/)
  assert.match(output, /reqs=1201\s+tokens=24020/)
  assert.equal(turns.length, 0)
  assert.equal(await sync(), 0)
  assert.equal(await sync(), 0)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.turnId, (await identities(paths, env)).id('session:turn'))
  assert.equal(turns[0]!.requests.length, 1201)
  assert.equal(turns[0]!.requests.at(-1)?.requestId, (await identities(paths, env)).request('session', 'session:resp-1200'))
  assert.equal(turns[0]!.requests.at(-1)?.sequence, 1200)
})
