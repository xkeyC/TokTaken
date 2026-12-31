import { applyProjectMode, replaceLegacyRelay, needsPluginRefresh, markPluginsUpdated } from './privacy.js'
import {
  loadReporterConfig,
  maskDeviceKey,
  validMode,
  setProjectNameMode,
  normalizeUpstreamName,
  RelayServer,
  removeUpstreamConfig,
  resolveReporterPaths,
  updateStoredConfig,
  updateUpstreamConfig,
  upsertUpstreamConfig,
  HarnessRegistry,
  type ReporterPaths,
} from '@toktaken/harness-core'
import type { OpenBrowserFn } from './browser.js'
import {
  executeDeadLetterRepair,
  executeSpoolFlush,
  renderConfigShow,
  renderDoctorReport,
  renderHarnessList,
  renderRelayStatus,
  renderStatusReport,
  renderUpstreamList,
  stopRelayIfNoPluginsInstalled,
  stopRelayService,
} from './commands.js'
import { prepareHookRuntime } from './runtime.js'
import { runInteractiveHub } from './hub.js'
import {
  getOutdatedHarnessStatuses,
  renderInstallSummaryCard,
  updateHarnessesToBundledVersion,
} from './plugin-updates.js'
import { createTerminalPromptAdapter, type PromptAdapter } from './prompts.js'
import { loadAdapter } from './adapter-loader.js'
import { parseSimpleFlags, resolveDefaultCliEntryPath } from './arguments.js'
import { runHook } from './hook.js'
import { runSetupWizard, runUpstreamAuthorizationWizard } from './setup-wizard.js'
import {
  isSyncCapableAdapter,
  SyncCapabilityError,
  parseSinceOption,
  runHistoricalSync,
} from './sync-runner.js'
import { CLI_VERSION, createCliUi, resolveUseColor, type CliUi } from './ui.js'
import { probeTerminalSurfaceTheme } from './viewport.js'

export interface CliRunOptions {
  argv: string[]
  registry?: HarnessRegistry
  paths?: ReporterPaths
  env?: NodeJS.ProcessEnv
  stdinText?: string
  cliEntryPath?: string
  prompts?: PromptAdapter
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  useColor?: boolean
}

export async function runCli(options: CliRunOptions): Promise<number> {
  const env = options.env ?? process.env
  const paths = options.paths ?? resolveReporterPaths({ env })
  const [command, ...rest] = options.argv
  if (command === 'hook') return runHook(options)
  const target = ['sync', 'install', 'update', 'uninstall'].includes(command ?? '')
    ? parseSimpleFlags(rest).positionals[0]
    : undefined
  const targeted = !options.registry && target && target !== 'all'
  const registry =
    options.registry ??
    (targeted
      ? new HarnessRegistry()
      : (await import('./registry.js')).createDefaultHarnessRegistry())
  if (targeted) {
    const adapter = await loadAdapter(target)
    if (adapter) registry.register(adapter)
  }
  const prompts = options.prompts ?? createTerminalPromptAdapter()
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk))
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk))
  let cliEntryPath = options.cliEntryPath ?? resolveDefaultCliEntryPath()
  const hasCustomStdout = Boolean(options.stdout)
  const ui = createCliUi({
    useColor:
      options.useColor ??
      resolveUseColor({
        env,
        hasCustomStdout,
      }),
  })

  if (['install', 'update', 'uninstall'].includes(command ?? '')) {
    const adapter = target && registry.get(target)
    if (adapter && adapter.syncOnly) {
      writeErr(adapter.description + '\n')
      return 1
    }
  }
  const mayInstall =
    (!command && prompts.isInteractive) ||
    (command === 'config' && !rest.length && prompts.isInteractive) ||
    ['setup', 'init', 'configure', 'login', 'install', 'update'].includes(command ?? '')
  if (mayInstall) {
    try {
      cliEntryPath = await prepareHookRuntime(cliEntryPath, paths.stateDir)
    } catch (error) {
      writeErr(`Could not prepare hook runtime: ${error instanceof Error ? error.message : error}\n`)
      return 1
    }
  }
  const skipThemeProbe =
    command === '--version' ||
    command === '-v' ||
    rest.includes('--json') ||
    (command === 'config' && rest[0] === 'path') ||
    (command === 'relay' && rest[0] === 'serve')

  if (ui.useColor && prompts.isInteractive && !hasCustomStdout && !skipThemeProbe) {
    await probeTerminalSurfaceTheme({ env })
  }

  if (!command) {
    if (prompts.isInteractive) {
      return await runInteractiveHub({
        registry,
        paths,
        env,
        cliEntryPath,
        prompts,
        writeOut,
        writeErr,
        ui,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.openBrowser !== undefined ? { openBrowser: options.openBrowser } : {}),
        ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
      })
    }
    writeOut(formatHelpText(registry, ui))
    return 0
  }

  if (command === 'help' || command === '--help' || command === '-h') {
    writeOut(formatHelpText(registry, ui))
    return 0
  }

  if (command === '--version' || command === '-v') {
    writeOut(`${CLI_VERSION}\n`)
    return 0
  }

  try {
    switch (command) {
      case 'setup':
      case 'init':
      case 'configure':
      case 'login':
        return await handleSetup(
          rest,
          registry,
          paths,
          env,
          cliEntryPath,
          prompts,
          writeOut,
          writeErr,
          ui,
          options.fetchImpl,
          options.openBrowser,
          hasCustomStdout
        )
      case 'list':
        renderHarnessList(registry, writeOut, ui)
        return 0
      case 'config':
        return await handleConfig(
          rest,
          registry,
          paths,
          env,
          cliEntryPath,
          prompts,
          writeOut,
          writeErr,
          ui,
          options.fetchImpl,
          options.openBrowser,
          hasCustomStdout
        )
      case 'upstream':
      case 'upstreams':
        return await handleUpstream(
          rest,
          paths,
          env,
          prompts,
          writeOut,
          writeErr,
          ui,
          options.fetchImpl,
          options.openBrowser,
          hasCustomStdout
        )
      case 'install':
        return await handleInstall(
          rest,
          registry,
          paths,
          env,
          cliEntryPath,
          prompts,
          writeOut,
          writeErr,
          ui,
          options.fetchImpl,
          options.openBrowser,
          hasCustomStdout
        )
      case 'update':
        await replaceLegacyRelay(paths, env, cliEntryPath)
        const refresh = !target && needsPluginRefresh(paths)
        const result = await handleUpdate(refresh ? [...rest, '--force'] : rest, registry, cliEntryPath, writeOut, ui)
        if (refresh && !result) await markPluginsUpdated(paths)
        return result
      case 'uninstall':
        return await handleUninstall(rest, registry, paths, writeOut, writeErr, ui, Boolean(targeted))
      case 'status':
        await handleStatus(rest, registry, paths, env, writeOut, ui, options.fetchImpl)
        return 0
      case 'sync':
        return await handleSync(
          rest,
          registry,
          paths,
          env,
          writeOut,
          writeErr,
          ui,
          options.fetchImpl,
          hasCustomStdout
        )
      case 'flush':
        return await handleFlush(rest, paths, env, writeOut, ui, options.fetchImpl)
      case 'relay':
        return await handleRelay(rest, paths, env, writeOut, writeErr, ui, options.fetchImpl)
      case 'doctor': {
        const usage = 'Usage: toktaken doctor [--repair [--upstream <name>]]\n'
        if (rest.includes('--help') || rest.includes('-h')) {
          writeOut(usage)
          return 0
        }
        if (rest.length) {
          const { flags, positionals } = parseSimpleFlags(rest)
          const upstream =
            typeof flags.upstream === 'string' ? normalizeUpstreamName(flags.upstream) : null
          // Reject misspelled or incomplete filters instead of repairing every target.
          const keys = Object.keys(flags)
          if (
            flags.repair !== true ||
            positionals.length ||
            keys.some((key) => key !== 'repair' && key !== 'upstream') ||
            (flags.upstream !== undefined && !upstream) ||
            rest.filter((arg) => arg.startsWith('--')).length !== keys.length
          ) {
            writeErr(usage)
            return 1
          }
          return await executeDeadLetterRepair({
            paths,
            env,
            writeOut,
            ui,
            ...(upstream ? { upstream } : {}),
          })
        }
        await renderDoctorReport({
          registry,
          paths,
          env,
          writeOut,
          ui,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        return 0
      }
      default:
        writeErr(
          `${ui.statusLine('error', `Unknown command: "${command}"`)}\n\n${formatHelpText(registry, ui)}`
        )
        return 1
    }
  } catch (error) {
    const sensitive = ['sync', 'flush', 'doctor', 'status', 'relay'].includes(command)
    const message = sensitive && !(error instanceof SyncCapabilityError) ? '本地遥测操作失败，请检查配置和文件访问权限。' :
      error instanceof Error ? error.message : String(error)
    writeErr(`${ui.statusLine('error', `Error: ${message}`)}\n`)
    return 1
  }
}

async function handleSetup(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  cliEntryPath: string,
  prompts: PromptAdapter,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch,
  openBrowser?: OpenBrowserFn | false,
  hasCustomStdout?: boolean
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const apiUrlOverride =
    typeof parsed.flags['api-url'] === 'string' ? parsed.flags['api-url'] : undefined
  const forceReauth = Boolean(parsed.flags.reauth)

  return runSetupWizard({
    registry,
    paths,
    env,
    cliEntryPath,
    prompts,
    writeOut,
    writeErr,
    ui,
    ...(apiUrlOverride ? { apiUrlOverride } : {}),
    ...(forceReauth ? { forceReauth } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(openBrowser !== undefined ? { openBrowser } : {}),
    ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
  })
}

async function handleConfig(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  cliEntryPath: string,
  prompts: PromptAdapter,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch,
  openBrowser?: OpenBrowserFn | false,
  hasCustomStdout?: boolean
): Promise<number> {
  const [sub, ...rest] = args

  if (!sub && prompts.isInteractive) {
    return runSetupWizard({
      registry,
      paths,
      env,
      cliEntryPath,
      prompts,
      writeOut,
      writeErr,
      ui,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(openBrowser !== undefined ? { openBrowser } : {}),
      ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
    })
  }

  if (!sub || sub === 'show') {
    await renderConfigShow(paths, env, writeOut, ui)
    return 0
  }

  if (sub === 'path') {
    writeOut(`${paths.configFile}\n`)
    return 0
  }

  if (sub === 'set') {
    const parsed = parseSimpleFlags(rest)
    const patch: Parameters<typeof updateStoredConfig>[0] = {}
    let changed = false

    if (typeof parsed.flags['api-url'] === 'string') {
      patch.apiUrl = parsed.flags['api-url']
      changed = true
    }
    if (typeof parsed.flags['device-key'] === 'string') {
      patch.deviceKey = parsed.flags['device-key']
      changed = true
    }
    if (typeof parsed.flags.disabled === 'string') {
      patch.disabled = parsed.flags.disabled === 'true' || parsed.flags.disabled === '1'
      changed = true
    }
    if (typeof parsed.flags.debug === 'string') {
      patch.debug = parsed.flags.debug === 'true' || parsed.flags.debug === '1'
      changed = true
    }
    if (typeof parsed.flags['timeout-ms'] === 'string') {
      const ms = Number(parsed.flags['timeout-ms'])
      if (!Number.isFinite(ms) || ms < 250) {
        writeErr('Error: --timeout-ms must be a number >= 250.\n')
        return 1
      }
      patch.timeoutMs = ms
      changed = true
    }

    const mode = parsed.flags['project-name-mode']
    if (mode !== undefined && !validMode(mode)) {
      const { upstreams } = await loadReporterConfig({ paths, env })
      const target = parsed.flags.upstream === undefined
        ? upstreams.find((u) => u.primary) ?? upstreams[0]
        : upstreams.find((u) => u.name === parsed.flags.upstream)
      if (target) await setProjectNameMode(paths, target, 'invalid')
      writeErr(target ? '已暂停该上游上报，--project-name-mode 必须为 partial 或 full。\n' : 'Unknown upstream.\n')
      return 1
    }
    if (parsed.flags.upstream !== undefined && (mode === undefined || changed)) {
      writeErr('--upstream 仅适用于单独设置 --project-name-mode。\n')
      return 1
    }
    if (!changed && mode === undefined) {
      writeErr(
        'Usage: toktaken config set [--api-url <url>] [--device-key <key>] [--disabled true|false] [--debug true|false] [--timeout-ms <ms>] [--project-name-mode partial|full] [--upstream <name>]\n'
      )
      return 1
    }

    if (changed) await updateStoredConfig(patch, paths)
    const relayStopped =
      patch.disabled === true ? await stopRelayService({ paths, writeOut, ui, quiet: true }) : false
    const next = await loadReporterConfig({ paths, env })
    const profile = parsed.flags.upstream !== undefined
      ? next.upstreams.find((u) => u.name === parsed.flags.upstream)
      : next.upstreams.find((u) => u.primary) ?? next.upstreams[0]
    if (!profile) {
      writeErr('Unknown upstream.\n')
      return 1
    }
    if (mode !== undefined) await applyProjectMode(paths, next, profile, mode, env, cliEntryPath, fetchImpl)
    if (!validMode(profile.projectNameMode)) {
      writeErr('已暂停上报，project-name-mode 必须为 partial 或 full。\n')
      return 1
    }
    writeOut(`${profile.name} · project-name-mode=${profile.projectNameMode}\n`)
    writeOut(`${ui.statusLine('success', `Updated ${paths.configFile}`)}\n`)
    writeOut(
      `${ui.kvRows(
        [
          { key: 'apiUrl', value: `${next.apiUrl} ${ui.dim(`(${next.sources.apiUrl})`)}` },
          {
            key: 'deviceKey',
            value: `${maskDeviceKey(next.deviceKey)} ${ui.dim(`(${next.sources.deviceKey})`)}`,
          },
        ],
        { sep: '=' }
      )}\n`
    )
    if (patch.disabled === true && relayStopped) {
      writeOut(`${ui.statusLine('info', 'Stopped the local relay because reporting is disabled.')}\n`)
    }
    return 0
  }

  writeErr(`Unknown config subcommand: "${sub}". Use "show", "set", or "path".\n`)
  return 1
}

async function handleUpstream(
  args: string[],
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  prompts: PromptAdapter,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch,
  openBrowser?: OpenBrowserFn | false,
  hasCustomStdout?: boolean
): Promise<number> {
  const [sub, ...rest] = args

  if (!sub || sub === 'list' || sub === 'ls') {
    const parsed = parseSimpleFlags(rest)
    const asJson = Boolean(parsed.flags.json)
    await renderUpstreamList({ paths, env, writeOut, ui, asJson })
    return 0
  }

  if (sub === 'add') {
    const parsed = parseSimpleFlags(rest)
    let rawName = parsed.positionals[0]
    const apiUrl = typeof parsed.flags['api-url'] === 'string' ? parsed.flags['api-url'] : undefined
    const deviceKey =
      typeof parsed.flags['device-key'] === 'string' ? parsed.flags['device-key'] : undefined
    const disabled = Boolean(parsed.flags.disabled)
    let timeoutMs: number | undefined
    if (typeof parsed.flags['timeout-ms'] === 'string') {
      const ms = Number(parsed.flags['timeout-ms'])
      if (!Number.isFinite(ms) || ms < 250) {
        writeErr('Error: --timeout-ms must be a number >= 250.\n')
        return 1
      }
      timeoutMs = ms
    }

    if (!deviceKey && prompts.isInteractive) {
      if (!rawName) {
        rawName = await prompts.text({
          message: '请输入新上游名称（例如 staging、prod、test）',
          placeholder: 'staging',
          validate: (value) =>
            normalizeUpstreamName(value)
              ? null
              : '名称仅支持 1-48 位小写字母、数字、"."、"_" 或 "-"',
        })
      }
      const normalizedName = normalizeUpstreamName(rawName)
      if (!normalizedName) {
        writeErr(`Error: Invalid upstream name "${rawName}".\n`)
        return 1
      }

      return runUpstreamAuthorizationWizard({
        name: normalizedName,
        ...(apiUrl ? { defaultApiUrl: apiUrl, skipApiUrlPrompt: true } : {}),
        enabled: !disabled,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        paths,
        env,
        prompts,
        writeOut,
        writeErr,
        ui,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
      })
    }

    if (!rawName || !apiUrl || !deviceKey) {
      writeErr(
        'Usage: toktaken upstream add <name> --api-url <url> --device-key <key> [--timeout-ms <ms>] [--disabled]\n' +
          '       (Omit --device-key in an interactive terminal to authorize via browser)\n'
      )
      return 1
    }

    const result = await upsertUpstreamConfig(
      {
        name: rawName,
        apiUrl,
        deviceKey,
        enabled: !disabled,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      paths
    )

    writeOut(
      `${ui.statusLine(
        'success',
        `${result.created ? 'Added' : 'Updated'} upstream "${result.upstream.name}" in ${paths.configFile}`
      )}\n`
    )
    writeOut(
      `${ui.kvRows(
        [
          { key: 'apiUrl', value: result.upstream.apiUrl },
          { key: 'deviceKey', value: maskDeviceKey(result.upstream.deviceKey) },
          { key: 'project-name-mode', value: result.upstream.privacy?.projectNameMode ?? 'partial' },
          { key: 'enabled', value: String(result.upstream.enabled !== false) },
        ],
        { sep: '=' }
      )}\n`
    )
    return 0
  }

  if (sub === 'set') {
    const parsed = parseSimpleFlags(rest)
    const rawName = parsed.positionals[0]
    if (!rawName) {
      writeErr(
        'Usage: toktaken upstream set <name> [--api-url <url>] [--device-key <key>] [--enabled true|false] [--timeout-ms <ms>]\n'
      )
      return 1
    }

    const patch: Parameters<typeof updateUpstreamConfig>[1] = {}
    let changed = false

    if (typeof parsed.flags['api-url'] === 'string') {
      patch.apiUrl = parsed.flags['api-url']
      changed = true
    }
    if (typeof parsed.flags['device-key'] === 'string') {
      patch.deviceKey = parsed.flags['device-key']
      changed = true
    }
    if (typeof parsed.flags.enabled === 'string') {
      patch.enabled = parsed.flags.enabled === 'true' || parsed.flags.enabled === '1'
      changed = true
    }
    if (typeof parsed.flags.disabled === 'string') {
      patch.enabled = !(parsed.flags.disabled === 'true' || parsed.flags.disabled === '1')
      changed = true
    }
    if (typeof parsed.flags['timeout-ms'] === 'string') {
      const ms = Number(parsed.flags['timeout-ms'])
      if (!Number.isFinite(ms) || ms < 250) {
        writeErr('Error: --timeout-ms must be a number >= 250.\n')
        return 1
      }
      patch.timeoutMs = ms
      changed = true
    }

    if (!changed) {
      writeErr(
        'Usage: toktaken upstream set <name> [--api-url <url>] [--device-key <key>] [--enabled true|false] [--timeout-ms <ms>]\n'
      )
      return 1
    }

    const { upstream } = await updateUpstreamConfig(rawName, patch, paths)
    writeOut(
      `${ui.statusLine('success', `Updated upstream "${upstream.name}" in ${paths.configFile}`)}\n`
    )
    writeOut(
      `${ui.kvRows(
        [
          { key: 'apiUrl', value: upstream.apiUrl },
          { key: 'deviceKey', value: maskDeviceKey(upstream.deviceKey) },
          { key: 'enabled', value: String(upstream.enabled !== false) },
        ],
        { sep: '=' }
      )}\n`
    )
    return 0
  }

  if (sub === 'enable' || sub === 'disable') {
    const parsed = parseSimpleFlags(rest)
    const rawName = parsed.positionals[0]
    if (!rawName) {
      writeErr(`Usage: toktaken upstream ${sub} <name>\n`)
      return 1
    }
    const enabled = sub === 'enable'
    const { upstream } = await updateUpstreamConfig(rawName, { enabled }, paths)
    writeOut(
      `${ui.statusLine(
        'success',
        `Upstream "${upstream.name}" is now ${enabled ? 'enabled' : 'disabled'}.`
      )}\n`
    )
    return 0
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const parsed = parseSimpleFlags(rest)
    const rawName = parsed.positionals[0]
    if (!rawName) {
      writeErr('Usage: toktaken upstream remove <name>\n')
      return 1
    }
    const result = await removeUpstreamConfig(rawName, paths)
    if (!result.removed) {
      writeErr(`Upstream "${rawName}" not found.\n`)
      return 1
    }
    writeOut(
      `${ui.statusLine('success', `Removed upstream "${rawName}" from ${paths.configFile}`)}\n`
    )
    return 0
  }

  writeErr(
    `Unknown upstream subcommand: "${sub}". Use "list", "add", "set", "enable", "disable", or "remove".\n`
  )
  return 1
}

async function handleInstall(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  cliEntryPath: string,
  prompts: PromptAdapter,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch,
  openBrowser?: OpenBrowserFn | false,
  hasCustomStdout?: boolean
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const target = parsed.positionals[0]
  if (!target) {
    if (prompts.isInteractive) {
      const apiUrlOverride =
        typeof parsed.flags['api-url'] === 'string' ? parsed.flags['api-url'] : undefined
      return runSetupWizard({
        registry,
        paths,
        env,
        cliEntryPath,
        prompts,
        writeOut,
        writeErr,
        ui,
        ...(apiUrlOverride ? { apiUrlOverride } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
      })
    }
    const names = registry.listPlugins().map((item) => item.id).join(' | ')
    writeErr(`Usage: toktaken install <${names} | all> [--dir <pluginsDir>]\n`)
    return 1
  }

  const adapters = target === 'all'
    ? registry.listPlugins()
    : [registry.require(target)]
  const targetDir = typeof parsed.flags.dir === 'string' ? parsed.flags.dir : undefined
  const verbose = Boolean(parsed.flags.verbose)

  const config = await loadReporterConfig({ paths, env })
  for (const u of config.upstreams) {
    writeOut(`${u.name} · ${validMode(u.projectNameMode) ? 'project-name-mode=' + u.projectNameMode : '已暂停上报，project-name-mode 必须为 partial 或 full。'}\n`)
  }
  await replaceLegacyRelay(paths, env, cliEntryPath)
  const installedRows = []
  for (const adapter of adapters) {
    const result = await adapter.install({
      nodePath: process.execPath,
      cliEntryPath,
      pluginVersion: CLI_VERSION,
      ...(targetDir ? { targetDir } : {}),
    })
    installedRows.push({ adapter, result })
  }

  if (target === 'all' && !targetDir) await markPluginsUpdated(paths)
  writeOut(
    renderInstallSummaryCard({
      title: `TokTaken CLI v${CLI_VERSION} · Installed ${installedRows.length} Harness${installedRows.length === 1 ? '' : 'es'}`,
      rows: installedRows,
      ui,
      locale: 'en',
      verbose,
    })
  )
  return 0
}

async function handleUpdate(
  args: string[],
  registry: HarnessRegistry,
  cliEntryPath: string,
  writeOut: (s: string) => void,
  ui: CliUi
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const target = parsed.positionals[0]
  const targetDir = typeof parsed.flags.dir === 'string' ? parsed.flags.dir : undefined
  const force = Boolean(parsed.flags.force)
  const verbose = Boolean(parsed.flags.verbose)

  const candidates = !target || target === 'all' ? registry.listPlugins() : [registry.require(target)]
  const pairs = await Promise.all(
    candidates.map(async (adapter) => ({
      adapter,
      previousStatus: await adapter.getStatus({
        expectedPluginVersion: CLI_VERSION,
        ...(targetDir ? { targetDir } : {}),
      }),
    }))
  )

  let toUpdate: typeof pairs
  if (!target) {
    const installedPairs = pairs.filter((pair) => pair.previousStatus.installed)
    if (installedPairs.length === 0) {
      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · Update Harness Plugins`)}\n${ui.railLine()}\n${ui.statusLine('info', 'No installed Harness plugins found. Run `toktaken setup` or `toktaken install <harness>` first.')}\n${ui.railLine()}\n${ui.footer()}\n`
      )
      return 0
    }
    const outdatedSet = new Set(
      getOutdatedHarnessStatuses(installedPairs.map((pair) => pair.previousStatus)).map(
        (status) => status.harness
      )
    )
    toUpdate = force
      ? installedPairs
      : installedPairs.filter(({ previousStatus }) =>
          outdatedSet.has(previousStatus.harness) || previousStatus.hookRuntime === 'npx-cache'
        )
    if (toUpdate.length === 0) {
      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · Update Harness Plugins`)}\n${ui.railLine()}\n${ui.statusLine('success', `All ${installedPairs.length} installed Harness plugin(s) are already up to date (v${CLI_VERSION}).`)}\n${ui.railLine()}\n${ui.footer()}\n`
      )
      return 0
    }
  } else if (target === 'all') {
    const installedPairs = pairs.filter((pair) => pair.previousStatus.installed)
    if (installedPairs.length === 0) {
      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · Update Harness Plugins`)}\n${ui.railLine()}\n${ui.statusLine('info', 'No installed Harness plugins found. Run `toktaken install all` to install them.')}\n${ui.railLine()}\n${ui.footer()}\n`
      )
      return 0
    }
    toUpdate = installedPairs
  } else {
    toUpdate = pairs
  }

  await updateHarnessesToBundledVersion({
    targets: toUpdate,
    cliEntryPath,
    ...(targetDir ? { targetDir } : {}),
    writeOut,
    ui,
    locale: 'en',
    verbose,
  })
  return 0
}

async function handleUninstall(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  targeted: boolean
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const target = parsed.positionals[0]
  if (!target) {
    const names = registry.listPlugins().map((item) => item.id).join(' | ')
    writeErr(`Usage: toktaken uninstall <${names} | all> [--dir <pluginsDir>]\n`)
    return 1
  }

  const adapters = target === 'all'
    ? registry.listPlugins()
    : [registry.require(target)]
  const targetDir = typeof parsed.flags.dir === 'string' ? parsed.flags.dir : undefined

  writeOut(`\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · Uninstall Harness Plugins`)}\n${ui.railLine()}\n`)
  let removedCount = 0
  for (const adapter of adapters) {
    const result = await adapter.uninstall(targetDir ? { targetDir } : undefined)
    if (result.removed) removedCount += 1
    writeOut(
      `${ui.statusLine(
        result.removed ? 'success' : 'muted',
        `${ui.bold(adapter.displayName.padEnd(18))}  ${ui.dim(result.harness.padEnd(16))}  ${result.removed ? ui.green('removed') : ui.dim('not installed')}`
      )}\n`
    )
  }
  // A targeted registry cannot prove that the last plugin was removed.
  if (!targeted || !(await import('./plugin-presence.js')).hasManagedPlugin(targetDir)) {
    await stopRelayIfNoPluginsInstalled({ registry, paths, ...(targetDir ? { targetDir } : {}) })
  }
  writeOut(`${ui.railLine()}\n${ui.footer(`Removed ${removedCount} harness(es)`)}\n`)
  return 0
}

async function handleStatus(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  writeOut: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch
): Promise<void> {
  const parsed = parseSimpleFlags(args)
  const asJson = Boolean(parsed.flags.json)
  await renderStatusReport({
    registry,
    paths,
    env,
    writeOut,
    ui,
    asJson,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

async function handleSync(
  args: string[],
  registry: HarnessRegistry,
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch,
  hasCustomStdout?: boolean
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const target = parsed.positionals[0]
  if (!target) {
    writeErr(
      'Usage: toktaken sync <harness|all> [--since 24h|7d|<iso>] [--session <id>] [--data-dir <path>] [--upstream <name>] [--concurrency <1-16>] [--include-reported] [--dry-run]\n'
    )
    return 1
  }

  const adapters =
    target === 'all'
      ? registry.list().filter(isSyncCapableAdapter)
      : [registry.require(target)]

  if (target !== 'all' && (!adapters[0] || !isSyncCapableAdapter(adapters[0]))) {
    writeErr(`Harness "${adapters[0]?.id ?? target}" does not support offline sync.\n`)
    return 1
  }

  if (adapters.length === 0) {
    writeErr('No registered harnesses support offline sync.\n')
    return 1
  }

  const sinceRaw = typeof parsed.flags.since === 'string' ? parsed.flags.since : undefined
  const since = sinceRaw ? parseSinceOption(sinceRaw) : undefined
  if (sinceRaw && !since) {
    writeErr(`Invalid --since value "${sinceRaw}". Use e.g. 24h, 7d, or ISO timestamp.\n`)
    return 1
  }

  const sessionId = typeof parsed.flags.session === 'string' ? parsed.flags.session : undefined
  const dataDir = typeof parsed.flags['data-dir'] === 'string' ? parsed.flags['data-dir'] : undefined
  const upstreamRaw = typeof parsed.flags.upstream === 'string' ? parsed.flags.upstream : undefined
  const targetUpstreams = upstreamRaw
    ? upstreamRaw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    : undefined
  const includeReported = Boolean(parsed.flags['include-reported'])
  const dryRun = Boolean(parsed.flags['dry-run'])

  const concurrency =
    parsed.flags.concurrency === undefined ? undefined : Number(parsed.flags.concurrency)
  if (
    concurrency !== undefined &&
    (parsed.flags.concurrency === true ||
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 16)
  ) {
    writeErr('Expected --concurrency <1-16>.\n')
    return 1
  }
  const result = await runHistoricalSync({
    ...(concurrency !== undefined ? { concurrency } : {}),
    adapters,
    paths,
    env,
    writeOut,
    ui,
    includeReported,
    dryRun,
    liveProgress: Boolean(process.stdout.isTTY) && !hasCustomStdout,
    ...(since ? { since } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(targetUpstreams ? { targetUpstreams } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  })

  return result.exitCode
}

async function handleFlush(
  args: string[],
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  writeOut: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const quiet = Boolean(parsed.flags.quiet)
  const upstream = typeof parsed.flags.upstream === 'string' ? parsed.flags.upstream : undefined
  const maxItems =
    typeof parsed.flags.max === 'string' && Number.isFinite(Number(parsed.flags.max))
      ? Math.max(1, Math.round(Number(parsed.flags.max)))
      : undefined

  await executeSpoolFlush({
    paths,
    env,
    writeOut,
    ui,
    quiet,
    ...(upstream ? { upstream } : {}),
    ...(maxItems ? { maxItems } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  return 0
}

async function handleRelay(
  args: string[],
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  writeOut: (s: string) => void,
  writeErr: (s: string) => void,
  ui: CliUi,
  fetchImpl?: typeof fetch
): Promise<number> {
  const parsed = parseSimpleFlags(args)
  const sub = parsed.positionals[0] ?? 'status'
  const quiet = Boolean(parsed.flags.quiet)
  const asJson = Boolean(parsed.flags.json)

  if (sub === 'serve') {
    const server = new RelayServer({
      paths,
      env,
      ...(fetchImpl ? { fetchImpl } : {}),
    })
    const started = await server.start()
    if (started.status === 'already_running') {
      if (!quiet) {
        writeOut(
          `${ui.statusLine(
            'info',
            `Relay already running (pid=${started.pid ?? 'unknown'})`
          )}\n`
        )
      }
      return 0
    }

    const onSignal = () => {
      void server.stop('signal')
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
      if (!quiet) {
        writeOut(
          `${ui.statusLine(
            'success',
            `Relay running (pid=${started.pid})`
          )}\n`
        )
      }
      await server.waitUntilStopped()
    } finally {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    return 0
  }

  if (sub === 'status') {
    await renderRelayStatus({ paths, writeOut, ui, asJson })
    return 0
  }

  if (sub === 'stop') {
    await stopRelayService({ paths, writeOut, ui, quiet, asJson })
    return 0
  }

  writeErr(`Unknown relay subcommand: "${sub}". Use "status", "serve", or "stop".\n`)
  return 1
}

export function formatHelpText(
  registry: HarnessRegistry,
  ui: CliUi = createCliUi({ useColor: false })
): string {
  const harnessList = registry
    .list()
    .map((item) => ui.railLine(`${ui.cyan('•')} ${ui.bold(item.id.padEnd(18))} ${ui.dim(item.description)}`))
    .join('\n')

  const commandRows: Array<[string, string]> = [
    ['(no args)', 'Interactive Main Control Hub covering all CLI features'],
    ['setup [--api-url <url>]', 'Interactive device authorization, Harness setup & historical sync'],
    ['config [show|set|path]', 'Inspect or update API URL, device key, disabled, debug & timeout'],
    ['config set --project-name-mode partial|full', 'Set project name privacy for the primary or named upstream (--upstream <name>)'],
    ['upstream <subcommand>', 'Manage reporting upstreams (list | add | set | enable | disable | remove)'],
    ['install [harness|all]', 'Interactive setup when omitted, or install a specific harness (--verbose)'],
    ['update [harness|all]', 'Update outdated installed Harness plugins to match CLI version (--verbose)'],
    ['uninstall <harness|all>', 'Uninstall telemetry hook/plugin for a harness'],
    ['status [--json]', 'Check config, all upstreams reachability, spool queue & harnesses'],
    ['sync <harness|all> [opts]', 'Scan & report historical turns (--include-reported, --since 24h, --concurrency 4, --dry-run)'],
    ['flush [options]', 'Upload pending spooled turns (--quiet, --max <n>, --upstream <name>)'],
    ['relay [status|serve|stop]', 'Inspect or control the local multiplexed WebSocket relay'],
    ['doctor [--repair]', 'Run read-only diagnostics or re-queue safe dead letters (--upstream <name>)'],
    ['list', 'List all registered harness adapters'],
  ]

  const formattedCommands = commandRows
    .map(([cmd, desc]) => ui.railLine(`${ui.bold(cmd.padEnd(27))} ${ui.dim(desc)}`))
    .join('\n')

  return `
${ui.banner(`TokTaken Harness Telemetry Reporter v${CLI_VERSION}`)}
${ui.railLine()}
${ui.section('Usage')}
${ui.railLine(`${ui.cyan('toktaken')}                       ${ui.dim('Open interactive Main Control Hub (TTY)')}`)}
${ui.railLine(`${ui.cyan('toktaken <command> [options]')}   ${ui.dim('Execute a specific subcommand directly')}`)}
${ui.railLine()}
${ui.section('Commands')}
${formattedCommands}
${ui.railLine()}
${ui.section('Available Harnesses')}
${harnessList}
${ui.footer()}
`
}
