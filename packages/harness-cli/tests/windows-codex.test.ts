import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCodexAdapter, pluginPaths } from '@toktaken/harness-codex'
import { RelayServer, resolveReporterPaths } from '@toktaken/harness-core'
import type { TelemetryRealtimeIngestInput, TelemetryTurnIngestInput } from '@toktaken/shared'

const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
const skip = process.platform !== 'win32' && Boolean(spawnSync(shell, ['-Version']).error)

for (const native of [false, true]) {
  it(
    native
      ? 'routes native Codex plugin hooks to a mock upstream'
      : 'routes installed PowerShell hooks through the CLI and relay to a mock upstream',
    { skip: native ? process.platform === 'win32' : skip },
    async (t) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "toktaken 李 O'Neil & $-"))
      const codexHome = path.join(dir, '.codex')
      const env = {
        ...process.env,
        CODEX_HOME: codexHome,
        TOKTAKEN_CONFIG_DIR: path.join(dir, 'config'),
        TOKTAKEN_STATE_DIR: path.join(dir, 'state'),
        TOKTAKEN_PULSE_STAMP_FILE: path.join(dir, 'stamp'),
        TOKTAKEN_API_URL: 'http://127.0.0.1:9',
        TOKTAKEN_DEVICE_KEY: 'tt_dev_test_windows_codex',
        TOKTAKEN_UPSTREAMS: '',
        TOKTAKEN_DISABLED: 'false',
      }
      const realtime: TelemetryRealtimeIngestInput[] = []
      const turns: TelemetryTurnIngestInput[] = []
      const relay = new RelayServer({
        env,
        paths: resolveReporterPaths({ env }),
        coalesceMs: 20,
        fetchImpl: async (url, init) => {
          const body = JSON.parse(String(init?.body))
          if (body.labels) return Response.json({ data: body })
          if (String(url).endsWith('/ingest/realtime')) {
            realtime.push(body)
            return new Response(null, { status: 204 })
          }
          turns.push(body)
          const { turnId, sessionId, requests } = body
          const data = {
            turnId,
            sessionId,
            deviceId: 'test',
            acceptedRequests: requests.length,
            duplicate: false,
            driver: 'postgres',
          }
          return Response.json({ data }, { status: 201 })
        },
      })
      t.after(async () => {
        await relay.stop()
        await rm(dir, { recursive: true, force: true })
      })
      await relay.start()
      const adapter = createCodexAdapter(
        native ? { codexHome } : { codexHome, platform: 'win32', binaryName: null }
      )
      if (native && !(await adapter.getStatus()).version) return t.skip('Codex unavailable')
      await adapter.install({
        nodePath: process.execPath,
        cliEntryPath: fileURLToPath(new URL('../src/bin.js', import.meta.url)),
      })
      const hooksPath = native
        ? (await (await pluginPaths(adapter)).current()).hooksPath
        : adapter.getHooksConfigPath()
      const { hooks } = JSON.parse(await readFile(hooksPath, 'utf8'))
      const transcript = path.join(dir, 'rollout-test.jsonl')
      const timestamp = new Date().toISOString()
      const lines = [
        { type: 'session_meta', payload: { id: 'session', source: 'cli' } },
        { type: 'turn_context', payload: { turn_id: 'turn', model: 'gpt-5' } },
        {
          type: 'token_usage_record',
          payload: {
            turn_id: 'turn',
            response_id: 'resp',
            usage: { input_tokens: 42, output_tokens: 5 },
          },
        },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
      ]
      await writeFile(
        transcript,
        lines.map((line) => JSON.stringify({ timestamp, ...line })).join('\n') + '\n'
      )

      async function invoke(event: string) {
        const command = hooks[event][0].hooks[0].command
        const input = JSON.stringify({
          session_id: 'session',
          transcript_path: transcript,
          hook_event_name: event,
        })
        const args = native
          ? ['-c', command]
          : ['-NoProfile', '-NonInteractive', '-Command', command]
        const output = await new Promise<string>((resolve, reject) => {
          const child = execFile(
            native ? '/bin/sh' : shell,
            args,
            { env, timeout: 15000 },
            (error, stdout) => {
              if (error) reject(error)
              else resolve(stdout)
            }
          )
          child.stdin?.end(input)
        })
        assert.equal(output.trim(), '{}')
      }

      await invoke('PostToolUse')
      await t.waitFor(() => assert.equal(realtime.length, 1), { timeout: 5000 })
      assert.equal(realtime[0]?.requests[0]?.inputTokens, 42)
      assert.match(realtime[0]?.requests[0]?.requestId ?? '', /^[a-f0-9]{32}$/)
      await invoke('Stop')
      await t.waitFor(() => assert.equal(turns.length, 1), { timeout: 5000 })
      assert.equal(turns[0]?.requests[0]?.usage.outputTokens, 5)
      assert.equal(turns[0]?.requests[0]?.requestId, realtime[0]?.requests[0]?.requestId)
      await invoke('SubagentStop')
      await invoke('SessionEnd')
      assert.equal(turns.length, 1)
    }
  )
}
