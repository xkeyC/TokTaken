import path from 'node:path'
import os from 'node:os'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import {
  createReporterLogger,
  DiskSpoolStore,
  ProjectLabelStore,
  RelayClient,
  resolveRelaySocketPath,
  setProjectNameMode,
  TelemetryReporter,
  type ReporterPaths,
  type ResolvedReporterConfig,
  type ResolvedUpstreamConfig,
} from '@toktaken/harness-core'

export async function applyProjectMode(
  paths: ReporterPaths,
  config: ResolvedReporterConfig,
  upstream: ResolvedUpstreamConfig,
  mode: 'partial' | 'full',
  env: NodeJS.ProcessEnv,
  cliEntryPath: string,
  fetchImpl?: typeof fetch
) {
  await setProjectNameMode(paths, upstream, mode)
  if (mode !== 'full') return
  const store = new ProjectLabelStore(paths.stateDir)
  await store.stage(upstream)
  if (!upstream.enabled || config.disabled || !(await store.pendingClears(upstream.localId!)))
    return
  const reporter = new TelemetryReporter({
    config,
    spool: new DiskSpoolStore(paths),
    logger: createReporterLogger({ logFile: paths.logFile }),
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  await reporter.flushProjectLabels([upstream])
  // Injected transports cannot be handed off to a detached process.
  if (!fetchImpl && upstream.deviceKey && (await store.pendingClears(upstream.localId!))) {
    await startRelay(paths, env, cliEntryPath)
  }
}

async function startRelay(paths: ReporterPaths, env: NodeJS.ProcessEnv, cliEntryPath: string) {
  return new RelayClient({ socketPath: paths.relaySocketPath }).ensureStarted({
    nodePath: process.execPath,
    cliEntryPath,
    env: {
      ...env,
      TMPDIR: os.tmpdir(),
      TOKTAKEN_STATE_DIR: path.dirname(paths.stateDir),
      TOKTAKEN_CONFIG_DIR: paths.configDir,
    },
  })
}

export async function replaceLegacyRelay(
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  cliEntryPath: string
) {
  const legacy = new RelayClient({
    socketPath: resolveRelaySocketPath(path.dirname(paths.stateDir)),
  })
  if (!(await legacy.ping())) return
  if (!(await legacy.stop()))
    throw new Error('旧版 Relay 无法停止，请退出后重新运行 toktaken update。')
  if (!(await startRelay(paths, env, cliEntryPath)))
    throw new Error('新版 Relay 未能启动，请重新运行 toktaken update。')
}

// Existing installations may carry the same package version as the V2 development build.
export function needsPluginRefresh(paths: ReporterPaths) {
  return !existsSync(path.join(paths.stateDir, 'plugins-updated'))
}

export async function markPluginsUpdated(paths: ReporterPaths) {
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 })
  await writeFile(path.join(paths.stateDir, 'plugins-updated'), '2\n', { mode: 0o600 })
}
