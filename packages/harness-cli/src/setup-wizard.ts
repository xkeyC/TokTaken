import { applyProjectMode, replaceLegacyRelay, markPluginsUpdated } from './privacy.js'
import os from 'node:os'
import { emitKeypressEvents, type Key } from 'node:readline'
import {
  DEFAULT_API_URL,
  DeviceAuthHttpError,
  generatePkcePair,
  inferLocalDeviceKind,
  loadReporterConfig,
  maskDeviceKey,
  normalizeApiUrl,
  TokTakenDeviceAuthClient,
  updateStoredConfig,
  upsertUpstreamConfig,
  type HarnessRegistry,
  type HarnessStatusInfo,
  type ReporterPaths,
} from '@toktaken/harness-core'
import { tryOpenBrowser, type OpenBrowserFn } from './browser.js'
import {
  collectHarnessStatuses,
  formatPluginVersionTransition,
  getHarnessActivationHint,
  getOutdatedHarnessStatuses,
  renderOutdatedPluginsCallout,
} from './plugin-updates.js'
import { stopRelayIfNoPluginsInstalled } from './commands.js'
import { PromptCancelledError, type PromptAdapter } from './prompts.js'
import {
  isSyncCapableAdapter,
  runHistoricalSync,
  type HistoricalSyncResult,
} from './sync-runner.js'
import { CLI_VERSION, createCliUi, type CliUi } from './ui.js'

export type HistoricalSyncChoice = 'all' | 'partial' | 'none'

export interface SetupWizardOptions {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  cliEntryPath: string
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui?: CliUi
  apiUrlOverride?: string
  forceReauth?: boolean
  suppressFooterHint?: boolean
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  hasCustomStdout?: boolean
  hostname?: string
}

export interface PrimaryAuthFlowOptions {
  defaultApiUrl?: string
  skipApiUrlPrompt?: boolean
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui?: CliUi
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  hasCustomStdout?: boolean
  hostname?: string
}

export interface UpstreamAuthFlowOptions {
  name: string
  defaultApiUrl?: string
  skipApiUrlPrompt?: boolean
  enabled?: boolean
  timeoutMs?: number
  embedded?: boolean
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui?: CliUi
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  hasCustomStdout?: boolean
  hostname?: string
}

export interface HarnessConfigurationStepOptions {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  cliEntryPath: string
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  ui?: CliUi
  didAuthorizeNewCredentials?: boolean
  suppressFooterHint?: boolean
  hasCustomStdout?: boolean
  fetchImpl?: typeof fetch
}

const MIN_POLL_INTERVAL_MS = 10
const MAX_POLL_INTERVAL_MS = 10_000
const DEFAULT_POLL_INTERVAL_MS = 2000
const DEFAULT_SESSION_TTL_MS = 10 * 60_000

export async function runSetupWizard(options: SetupWizardOptions): Promise<number> {
  const { registry, paths, env, cliEntryPath, prompts, writeOut, writeErr } = options
  const ui = options.ui ?? createCliUi({ useColor: false })

  if (!prompts.isInteractive) {
    writeErr(
      'Interactive terminal (TTY) is required for setup wizard. Use `toktaken config set` and `toktaken install <harness>` in non-interactive environments.\n'
    )
    return 1
  }

  try {
    if (!options.suppressFooterHint) {
      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · 本机接入与配置向导`)}\n${ui.railLine()}\n`
      )
    } else {
      writeOut(`${ui.railLine()}\n`)
    }

    const config = await loadReporterConfig({ paths, env, readOnly: true })
    const hasExistingAuth = Boolean(config.deviceKey && config.apiUrl)
    let needsAuth = !hasExistingAuth || Boolean(options.forceReauth)
    let credentials: { apiUrl: string; deviceKey: string } | undefined
    let didAuthorizeNewCredentials = false

    if (hasExistingAuth && !options.forceReauth) {
      writeOut(`${ui.section('当前已保存的连接配置')}\n`)
      const kv = [
        { key: '服务器地址', value: `${config.apiUrl} ${ui.dim(`(${config.sources.apiUrl})`)}` },
        {
          key: '设备密钥',
          value: `${maskDeviceKey(config.deviceKey)} ${ui.dim(`(${config.sources.deviceKey})`)}`,
        },
      ]
      if (config.upstreams.length > 1) {
        kv.push({ key: '已配置上游', value: `${config.upstreams.length} 个` })
      }
      writeOut(`${ui.kvRows(kv, { sep: '' })}\n`)
      if (config.upstreams.length > 1) {
        for (const upstream of config.upstreams) {
          const stateBadge = upstream.enabled
            ? ui.badge('enabled', 'success')
            : ui.badge('disabled', 'muted')
          writeOut(
            `${ui.railLine(`  ${ui.dim('•')} ${upstream.name.padEnd(14)} ${stateBadge} ${upstream.apiUrl} ${ui.dim(`(${maskDeviceKey(upstream.deviceKey)})`)}`)}\n`
          )
        }
      }
      writeOut(`${ui.railLine()}\n`)

      const shouldReplace = await prompts.confirm({
        message:
          config.upstreams.length > 1
            ? '已有服务器地址和设备密钥，是否需要更换主上游凭证？'
            : '已有服务器地址和设备密钥，是否需要更换？',
        defaultValue: false,
      })

      if (shouldReplace) {
        needsAuth = true
        if (config.sources.apiUrl === 'env' || config.sources.deviceKey === 'env') {
          writeOut(
            `${ui.statusLine(
              'warn',
              '提示：当前环境变量 TOKTAKEN_API_URL / TOKTAKEN_DEVICE_KEY 优先级高于配置文件，更换后请同步更新环境变量。',
              2
            )}\n`
          )
        }
      } else {
        writeOut(`${ui.statusLine('info', '保留当前凭证，直接进入 Harness 配置界面。')}\n`)
      }
    }

    if (needsAuth) {
      writeOut(`${ui.railLine()}\n`)
      const authorized = await runAuthorizationFlow({
        defaultApiUrl: options.apiUrlOverride ?? config.apiUrl ?? DEFAULT_API_URL,
        skipApiUrlPrompt: Boolean(
          options.apiUrlOverride && normalizeApiUrl(options.apiUrlOverride)
        ),
        paths,
        env,
        prompts,
        writeOut,
        writeErr,
        ui,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.openBrowser !== undefined ? { openBrowser: options.openBrowser } : {}),
        ...(options.hasCustomStdout ? { hasCustomStdout: true } : {}),
        ...(options.hostname ? { hostname: options.hostname } : {}),
        onAuthorized: async ({ apiUrl, deviceKey }) => {
          credentials = { apiUrl, deviceKey }
        },
      })

      if (!authorized) {
        return 1
      }
      didAuthorizeNewCredentials = true
    }

    const primary = config.upstreams.find((u) => u.primary) ?? config.upstreams[0]!
    writeOut(
      `${ui.note(
        ['部分脱敏仅发首尾字符，完全脱敏不发名称；均可在控制台备注'],
        { title: `隐私说明 · ${primary.name}` }
      )}\n`
    )
    const mode = await prompts.select<'partial' | 'full'>({
      message: '你希望如何显示项目名？',
      defaultValue: primary.projectNameMode === 'full' ? 'full' : 'partial',
      options: [
        { value: 'partial', label: '部分脱敏（默认）    TokTaken → To****en' },
        { value: 'full', label: '完全脱敏            TokTaken → 项目 3e134aa7' },
      ],
    })
    if (credentials) await updateStoredConfig(credentials, paths)
    const next = await loadReporterConfig({ paths, env })
    await applyProjectMode(paths, next, next.upstreams.find((u) => u.primary) ?? next.upstreams[0]!, mode, env, cliEntryPath, options.fetchImpl)
    await replaceLegacyRelay(paths, env, cliEntryPath)
    const refreshedAll = await runHarnessConfigurationStep({
      registry,
      paths,
      env,
      cliEntryPath,
      prompts,
      writeOut,
      ui,
      didAuthorizeNewCredentials,
      ...(options.suppressFooterHint ? { suppressFooterHint: true } : {}),
      ...(options.hasCustomStdout ? { hasCustomStdout: true } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })

    if (refreshedAll) await markPluginsUpdated(paths)
    return 0
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      writeOut(`${ui.footer('已取消配置。')}\n`)
      return 130
    }
    throw error
  }
}

/**
 * Interactive PKCE device authorization flow for updating the primary stored credentials
 * without re-running the full Harness configuration wizard.
 */
export async function runPrimaryAuthorizationWizard(
  options: PrimaryAuthFlowOptions
): Promise<boolean> {
  const ui = options.ui ?? createCliUi({ useColor: false })
  const config = await loadReporterConfig({ paths: options.paths, env: options.env })
  options.writeOut(`${ui.railLine()}\n`)

  return runAuthorizationFlow({
    defaultApiUrl: options.defaultApiUrl ?? config.apiUrl ?? DEFAULT_API_URL,
    skipApiUrlPrompt: Boolean(
      options.skipApiUrlPrompt && normalizeApiUrl(options.defaultApiUrl)
    ),
    paths: options.paths,
    env: options.env,
    prompts: options.prompts,
    writeOut: options.writeOut,
    writeErr: options.writeErr,
    ui,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.openBrowser !== undefined ? { openBrowser: options.openBrowser } : {}),
    ...(options.hasCustomStdout ? { hasCustomStdout: true } : {}),
    ...(options.hostname ? { hostname: options.hostname } : {}),
    onAuthorized: async ({ apiUrl, deviceKey }) => {
      await updateStoredConfig({ apiUrl, deviceKey }, options.paths)
    },
  })
}

/**
 * Interactive PKCE device authorization flow for adding or updating a named upstream
 * (e.g. `toktaken upstream add staging`).
 */
export async function runUpstreamAuthorizationWizard(
  options: UpstreamAuthFlowOptions
): Promise<number> {
  const { name, paths, env, prompts, writeOut, writeErr } = options
  const ui = options.ui ?? createCliUi({ useColor: false })

  if (!prompts.isInteractive) {
    writeErr(
      'Interactive terminal (TTY) is required when --device-key is omitted. Pass --api-url and --device-key in non-interactive mode.\n'
    )
    return 1
  }

  try {
    if (options.embedded) {
      writeOut(`${ui.railLine()}\n`)
    } else {
      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} · 新增上报地址 (${name})`)}\n${ui.railLine()}\n`
      )
    }
    const authorized = await runAuthorizationFlow({
      defaultApiUrl: options.defaultApiUrl ?? DEFAULT_API_URL,
      skipApiUrlPrompt: Boolean(options.skipApiUrlPrompt && normalizeApiUrl(options.defaultApiUrl)),
      paths,
      env,
      prompts,
      writeOut,
      writeErr,
      ui,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.openBrowser !== undefined ? { openBrowser: options.openBrowser } : {}),
      ...(options.hasCustomStdout ? { hasCustomStdout: true } : {}),
      ...(options.hostname ? { hostname: options.hostname } : {}),
      onAuthorized: async ({ apiUrl, deviceKey }) => {
        await upsertUpstreamConfig(
          {
            name,
            apiUrl,
            deviceKey,
            ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          },
          paths
        )
      },
    })

    if (!authorized) {
      return 1
    }

    writeOut(`${ui.railLine()}\n${ui.kvRows([{ key: '上游名称', value: name }], { minKeyWidth: 10 })}\n`)
    writeOut(
      `${ui.railLine()}\n${ui.statusLine(
        'info',
        '后续上报将自动同步推送到所有已启用的上游。运行 `toktaken status` 查看状态。',
        2
      )}\n`
    )
    if (!options.embedded) {
      writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
    }
    return 0
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      writeOut(`${ui.footer('已取消配置。')}\n`)
      return 130
    }
    throw error
  }
}

export async function runHarnessConfigurationStep(
  options: HarnessConfigurationStepOptions
): Promise<boolean> {
  const { registry, paths, env, cliEntryPath, prompts, writeOut } = options
  const ui = options.ui ?? createCliUi({ useColor: false })

  const adapters = registry.listPlugins()
  const statuses = await collectHarnessStatuses(registry)
  const statusMap = new Map<string, HarnessStatusInfo>(
    statuses.map((status) => [status.harness, status])
  )
  const outdatedStatuses = getOutdatedHarnessStatuses(statuses)

  // Capture whether ANY Harness was already installed BEFORE mutating hook/plugin state.
  const hadPreviouslyInstalled = statuses.some((item) => item.installed)

  if (outdatedStatuses.length > 0) {
    writeOut(
      `${ui.railLine()}\n${renderOutdatedPluginsCallout(outdatedStatuses, ui, {
        actionHint: '勾选需更新的 Harness，按 Enter 更新至当前 CLI 版本。',
      })}`
    )
  }

  const { CodexHarnessAdapter } = await import('@toktaken/harness-codex')
  const { readCodexHooks, reviewCodexHooks } = await import('./codex-approval.js')
  const codex = registry.get('codex')
  const codexInstalled = statusMap.get('codex')?.installed
  const keepCodex = codexInstalled && codex instanceof CodexHarnessAdapter &&
    (await readCodexHooks(codex))?.every(hook => hook.status === 'trusted')
  const disclosureItems = [
    '仅上报模型/Token/耗时/标识等用量数据，不发送对话正文',
    '触发时机：PostToolUse / Stop / SubagentStop / SessionEnd 等会话事件',
    ...(codex
      ? ['勾选 Codex 即同意安装共用插件并授权执行上述命令']
      : []),
  ]
  writeOut(`${ui.note(disclosureItems, { title: '上报说明' })}\n`)
  const selectedIds = await prompts.multiSelect({
    message: '请选择要配置上报插件的 Harness',
    hint: '↑/↓ 移动 · Space 勾选 · A 全选 · Enter 确认 · Esc 取消',
    options: adapters.map((adapter) => {
      const status = statusMap.get(adapter.id)
      const installed = Boolean(status?.installed)
      const detected = Boolean(status?.detected)
      const badge =
        installed && status?.pluginUpdateAvailable
          ? `⚠ 需更新 (${formatPluginVersionTransition(status, 'zh')})`
          : installed
            ? `● 已安装${status?.installedPluginVersion ? ` (v${status.installedPluginVersion})` : ''}`
            : detected
              ? '• 检测到程序或会话数据'
              : status?.configDirOnly
                ? '○ 仅发现配置目录'
                : '○ 未检测到宿主'
      return {
        value: adapter.id,
        label: `${adapter.displayName} (${adapter.id})`,
        hint: adapter === codex && installed ? `${badge} · ${keepCodex ? '取消勾选将卸载' : '未勾选保留现状'}` : badge,
        checked: adapter === codex ? Boolean(keepCodex) : hadPreviouslyInstalled ? installed : detected,
      }
    }),
  })

  const selectedSet = new Set(selectedIds)
  let installedCount = 0
  let removedCount = 0
  let printedActionCount = 0
  const activationHints: Array<{ displayName: string; hint: string }> = []

  for (const adapter of adapters) {
    const previousStatus = statusMap.get(adapter.id)
    const wasInstalled = Boolean(previousStatus?.installed)

    if (selectedSet.has(adapter.id)) {
      const result = await adapter.install({
        nodePath: process.execPath,
        cliEntryPath,
        pluginVersion: CLI_VERSION,
      })
      installedCount += 1
      printedActionCount += 1
      const actionText =
        previousStatus?.installed && previousStatus.pluginUpdateAvailable
          ? `[${result.harness}] 已更新插件 (${formatPluginVersionTransition(previousStatus, 'zh')})`
          : `[${result.harness}] 已配置 (v${CLI_VERSION})`
      writeOut(`${ui.statusLine('success', actionText, 2)}\n`)
      for (const warning of result.warnings ?? []) {
        writeOut(`${ui.statusLine('warn', warning, 4)}\n`)
      }
      if (adapter instanceof CodexHarnessAdapter && prompts.isInteractive) {
        await reviewCodexHooks(adapter, cliEntryPath, writeOut, ui)
      }
      const hint = getHarnessActivationHint(adapter.id, 'zh')
      if (hint && !(adapter instanceof CodexHarnessAdapter)) {
        activationHints.push({ displayName: adapter.displayName, hint })
      }
    } else if (wasInstalled && (adapter !== codex || keepCodex)) {
      const result = await adapter.uninstall()
      if (result.removed) {
        removedCount += 1
        printedActionCount += 1
        writeOut(
          `${ui.statusLine(
            'info',
            `[${result.harness}] 已取消配置（移除插件）`,
            2
          )}\n`
        )
      }
    }
  }

  await stopRelayIfNoPluginsInstalled({ registry, paths })

  if (activationHints.length > 0) {
    writeOut(`${ui.railLine()}\n`)
    for (const item of activationHints) {
      writeOut(`${ui.statusLine('info', `${ui.bold(item.displayName)}${ui.dim('：')}${item.hint}`, 2)}\n`)
    }
  }

  if (printedActionCount > 0) {
    writeOut(`${ui.railLine()}\n`)
  }

  if (installedCount === 0 && removedCount === 0) {
    writeOut(`${ui.statusLine('muted', '未选择任何 Harness，未作变更。', 2)}\n`)
  } else {
    writeOut(
      `${ui.statusLine(
        'success',
        `配置完成：已安装${installedCount}个 Harness${removedCount > 0 ? `，已移除${removedCount}个` : ''}。`
      )}\n`
    )
  }

  const selectedAdaptersWithSync = adapters.filter(
    (adapter) => selectedSet.has(adapter.id) && isSyncCapableAdapter(adapter)
  )

  if (selectedAdaptersWithSync.length > 0) {
    writeOut(`${ui.railLine()}\n`)
    const defaultSyncChoice: HistoricalSyncChoice = hadPreviouslyInstalled ? 'none' : 'all'

    const syncChoice = await prompts.select<HistoricalSyncChoice>({
      message: '是否同步本机已有的历史会话数据？',
      hint: '↑/↓ 选择 · Enter 确认 · Esc 取消',
      defaultValue: defaultSyncChoice,
      options: [
        {
          value: 'all',
          label: '全部上报',
          hint: `同步所有已选 Harness 的历史会话${!hadPreviouslyInstalled ? '（首次接入推荐）' : ''}`,
        },
        {
          value: 'partial',
          label: '部分上报',
          hint: '手动勾选需要同步历史数据的 Harness',
        },
        {
          value: 'none',
          label: '完全不上报',
          hint: `跳过历史数据同步${hadPreviouslyInstalled ? '（默认）' : ''}`,
        },
      ],
    })

    const includeReported = Boolean(options.didAuthorizeNewCredentials)

    if (syncChoice === 'none') {
      writeOut(`${ui.statusLine('info', '已跳过历史数据同步。', 2)}\n`)
    } else if (syncChoice === 'all') {
      const syncResult = await runHistoricalSync({
        adapters: selectedAdaptersWithSync,
        paths,
        env,
        writeOut,
        ui,
        includeReported,
        embedded: true,
        liveProgress: Boolean(process.stdout.isTTY) && !options.hasCustomStdout,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
      writePostSyncSummary(syncResult, writeOut, ui)
    } else if (syncChoice === 'partial') {
      const partialCandidates = adapters.filter(
        (adapter) =>
          isSyncCapableAdapter(adapter) &&
          (selectedSet.has(adapter.id) || Boolean(statusMap.get(adapter.id)?.detected))
      )

      writeOut(`${ui.railLine()}\n`)
      const chosenIds = await prompts.multiSelect({
        message: '请选择需要同步历史数据的 Harness',
        hint: '↑/↓ 移动 · Space 勾选 · A 全选 · Enter 确认 · Esc 取消',
        options: partialCandidates.map((adapter) => {
          const isEnabledNow = selectedSet.has(adapter.id)
          return {
            value: adapter.id,
            label: `${adapter.displayName} (${adapter.id})`,
            hint: isEnabledNow ? '● 已选择' : '• 本机可用',
            checked: isEnabledNow,
          }
        }),
      })

      const chosenSet = new Set(chosenIds)
      const chosenAdapters = partialCandidates.filter((adapter) => chosenSet.has(adapter.id))

      if (chosenAdapters.length === 0) {
        writeOut(
          `${ui.statusLine('info', '未选择需要同步的 Harness，已跳过历史数据同步。', 2)}\n`
        )
      } else {
        const syncResult = await runHistoricalSync({
          adapters: chosenAdapters,
          paths,
          env,
          writeOut,
          ui,
          includeReported,
          embedded: true,
          liveProgress: Boolean(process.stdout.isTTY) && !options.hasCustomStdout,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        writePostSyncSummary(syncResult, writeOut, ui)
      }
    }
  }

  if (!options.suppressFooterHint) {
    writeOut(
      `${ui.railLine()}\n${ui.footer('运行 `toktaken` 打开控制台，或运行 `toktaken status` 查看上报状态')}\n`
    )
  }

  // An unchecked, untrusted Codex installation keeps its existing hook runtime.
  return !codexInstalled || Boolean(keepCodex) || selectedSet.has('codex')
}

async function runAuthorizationFlow(options: {
  defaultApiUrl: string
  skipApiUrlPrompt: boolean
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui: CliUi
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  hasCustomStdout?: boolean
  hostname?: string
  onAuthorized: (result: { apiUrl: string; deviceKey: string }) => Promise<void>
}): Promise<boolean> {
  const { paths, env, prompts, writeOut, writeErr, ui, onAuthorized } = options
  let currentApiUrl = normalizeApiUrl(options.defaultApiUrl) ?? DEFAULT_API_URL
  let askApiUrl = !options.skipApiUrlPrompt

  while (true) {
    if (askApiUrl) {
      const inputUrl = await prompts.text({
        message: 'TokTaken 服务器地址',
        defaultValue: currentApiUrl,
        validate: (value) =>
          normalizeApiUrl(value) ? null : '请输入有效的 http:// 或 https:// 地址',
      })
      currentApiUrl = normalizeApiUrl(inputUrl) ?? currentApiUrl
    }

    const authClient = new TokTakenDeviceAuthClient({
      apiUrl: currentApiUrl,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })

    const pkce = generatePkcePair()
    const suggestedName = (options.hostname ?? os.hostname()).trim() || 'my-device'
    const suggestedKind = inferLocalDeviceKind(process.platform, env)

    writeOut(`${ui.statusLine('info', `正在向服务端 (${currentApiUrl}) 请求授权链接…`, 2)}\n`)

    let session: Awaited<ReturnType<TokTakenDeviceAuthClient['createSession']>>
    try {
      session = await authClient.createSession({
        suggestedName,
        suggestedKind,
        codeChallenge: pkce.codeChallenge,
        clientName: `toktaken-cli/${CLI_VERSION}`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeErr(
        `${ui.statusLine('error', `无法生成授权链接（${currentApiUrl}）：${message}`, 2)}\n`
      )
      const retry = await prompts.confirm({
        message: '是否重新输入服务器地址并重试？',
        defaultValue: true,
      })
      if (!retry) return false
      askApiUrl = true
      continue
    }

    const expiresText = formatExpiryTime(session.expiresAt)
    writeOut(
      `${ui.railLine()}\n${ui.box(
        [
          '请在浏览器确认设备名称并点击「授权并创建设备」，终端将自动完成绑定：',
          '',
          ui.cyan(session.authorizeUrl),
          '',
          ui.dim(`链接有效期至 ${expiresText}`),
        ],
        { title: '浏览器设备授权', tone: 'cyan' }
      )}\n${ui.railLine()}\n`
    )

    const shouldTryOpenBrowser =
      options.openBrowser !== false &&
      (typeof options.openBrowser === 'function' || !options.fetchImpl)

    if (shouldTryOpenBrowser) {
      let browserOpened = false
      try {
        const opener: OpenBrowserFn =
          typeof options.openBrowser === 'function'
            ? options.openBrowser
            : (url) => tryOpenBrowser(url, env)
        browserOpened = Boolean(await opener(session.authorizeUrl))
      } catch {
        browserOpened = false
      }
      if (browserOpened) {
        writeOut(
          `${ui.statusLine('info', '已尝试在默认浏览器打开授权页面；若未弹出请手动打开上方链接。', 2)}\n`
        )
      }
    }

    const useLiveTty =
      Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
      !options.hasCustomStdout &&
      !options.fetchImpl

    const pollOutcome = await pollUntilTerminal({
      authClient,
      pollToken: session.pollToken,
      codeVerifier: pkce.codeVerifier,
      initialPollIntervalMs: session.pollIntervalMs,
      initialExpiresAt: session.expiresAt,
      useLiveTty,
      writeOut,
      ui,
    })

    if (pollOutcome.status === 'approved') {
      await onAuthorized({
        apiUrl: currentApiUrl,
        deviceKey: pollOutcome.deviceKey,
      })

      writeOut(`${ui.statusLine('success', ui.bold('设备授权成功！'))}\n${ui.railLine()}\n`)
      writeOut(
        `${ui.kvRows(
          [
            { key: '设备名称', value: pollOutcome.device.name },
            { key: '服务器地址', value: currentApiUrl },
            { key: '本机密钥', value: maskDeviceKey(pollOutcome.deviceKey), spacerBefore: true },
            { key: '配置文件', value: paths.configFile },
          ],
          { sep: '', minKeyWidth: 10 }
        )}\n`
      )
      return true
    }

    const errorMessage = formatPollOutcomeError(pollOutcome)

    writeErr(`${ui.statusLine('error', errorMessage, 2)}\n`)
    const regenerate = await prompts.confirm({
      message: '是否重新生成新的授权链接？',
      defaultValue: true,
    })
    if (!regenerate) return false
    askApiUrl = false
  }
}

type PollLoopOutcome =
  | {
      status: 'approved'
      device: { id: string; name: string }
      deviceKey: string
    }
  | {
      status: 'denied' | 'expired' | 'exchanged'
    }
  | {
      status: 'error'
      message: string
    }

async function pollUntilTerminal(options: {
  authClient: TokTakenDeviceAuthClient
  pollToken: string
  codeVerifier: string
  initialPollIntervalMs: number
  initialExpiresAt: string
  useLiveTty: boolean
  writeOut: (chunk: string) => void
  ui: CliUi
}): Promise<PollLoopOutcome> {
  const { authClient, pollToken, codeVerifier, useLiveTty, writeOut, ui } = options
  let pollIntervalMs = clampPollInterval(options.initialPollIntervalMs)
  let expiresAtMs = parseExpiryMs(options.initialExpiresAt, Date.now() + DEFAULT_SESSION_TTL_MS)

  const waiter = createPollingWaiter({ useLiveTty, writeOut, ui })
  try {
    while (true) {
      if (waiter.isCancelled()) {
        throw new PromptCancelledError()
      }
      if (Date.now() >= expiresAtMs) {
        return { status: 'expired' }
      }

      try {
        const pollResult = await authClient.pollSession({
          pollToken,
          codeVerifier,
        })

        if (waiter.isCancelled()) {
          throw new PromptCancelledError()
        }

        if (pollResult.status === 'approved') {
          return {
            status: 'approved',
            device: pollResult.device,
            deviceKey: pollResult.deviceKey,
          }
        }

        if (pollResult.status !== 'pending') {
          return { status: pollResult.status }
        }

        pollIntervalMs = clampPollInterval(pollResult.pollIntervalMs ?? pollIntervalMs)
        expiresAtMs = parseExpiryMs(pollResult.expiresAt, expiresAtMs)

        const remainingMs = expiresAtMs - Date.now()
        if (remainingMs <= 0) {
          return { status: 'expired' }
        }

        await waiter.sleep(Math.min(pollIntervalMs, remainingMs))
      } catch (error) {
        if (error instanceof PromptCancelledError) {
          throw error
        }
        if (error instanceof DeviceAuthHttpError) {
          const isTransient = error.status === 0 || error.status >= 500
          const remainingMs = expiresAtMs - Date.now()
          if (isTransient && remainingMs > 0) {
            const backoffMs = Math.min(pollIntervalMs * 2, 5000, remainingMs)
            await waiter.sleep(Math.max(MIN_POLL_INTERVAL_MS, backoffMs))
            continue
          }
          if (remainingMs <= 0) {
            return { status: 'expired' }
          }
          return {
            status: 'error',
            message: formatPollError(error),
          }
        }
        throw error
      }
    }
  } finally {
    waiter.cleanup()
  }
}

function createPollingWaiter(options: {
  useLiveTty: boolean
  writeOut: (chunk: string) => void
  ui: CliUi
}): {
  isCancelled: () => boolean
  sleep: (ms: number) => Promise<void>
  cleanup: () => void
} {
  const { useLiveTty, writeOut, ui } = options

  if (!useLiveTty) {
    writeOut(`${ui.statusLine('info', '正在等待浏览器确认授权…', 2)}\n`)
    return {
      isCancelled: () => false,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      cleanup: () => {},
    }
  }

  let cancelled = false
  let pendingReject: ((err: Error) => void) | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  let frameIdx = 0

  const renderLine = () => {
    const frame = spinnerFrames[frameIdx % spinnerFrames.length]!
    frameIdx += 1
    const content = `${ui.cyan(frame)} 正在等待浏览器确认授权... ${ui.dim('(按 Ctrl+C 或 Esc 取消)')}`
    writeOut(`\r\x1b[2K${ui.railLine(content)}`)
  }

  const input = process.stdin
  emitKeypressEvents(input)
  const wasRaw = Boolean(input.isRaw)
  if (typeof input.setRawMode === 'function') {
    input.setRawMode(true)
  }
  input.resume()

  const onKeypress = (_str: string | undefined, key: Key | undefined) => {
    if ((key?.ctrl && key.name === 'c') || key?.name === 'escape') {
      cancelled = true
      if (pendingTimer) {
        clearTimeout(pendingTimer)
        pendingTimer = null
      }
      if (pendingReject) {
        const reject = pendingReject
        pendingReject = null
        reject(new PromptCancelledError())
      }
    }
  }

  input.on('keypress', onKeypress)
  renderLine()
  const ticker = setInterval(renderLine, 500)

  return {
    isCancelled: () => cancelled,
    sleep: (ms) =>
      new Promise<void>((resolve, reject) => {
        if (cancelled) {
          reject(new PromptCancelledError())
          return
        }
        pendingReject = reject
        pendingTimer = setTimeout(() => {
          pendingTimer = null
          pendingReject = null
          resolve()
        }, ms)
      }),
    cleanup: () => {
      clearInterval(ticker)
      if (pendingTimer) {
        clearTimeout(pendingTimer)
        pendingTimer = null
      }
      pendingReject = null
      input.removeListener('keypress', onKeypress)
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(wasRaw)
      }
      input.pause()
      writeOut('\r\x1b[2K')
    },
  }
}

function clampPollInterval(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_POLL_INTERVAL_MS
  }
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(value)))
}

function parseExpiryMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? fallbackMs : parsed
}

function writePostSyncSummary(
  result: HistoricalSyncResult,
  writeOut: (chunk: string) => void,
  ui: CliUi
): void {
  if (result.totalTurns === 0) {
    writeOut(`${ui.statusLine('info', '未发现需要同步的本机历史会话数据。', 2)}\n`)
    return
  }

  const deferred = result.flushSummary?.deferred ?? 0
  if (deferred > 0) {
    writeOut(
      `${ui.statusLine(
        'warn',
        `历史数据扫描完成，部分记录 (${deferred} 条) 已暂存至本地待发队列，稍后将自动重传。`,
        2
      )}\n`
    )
    return
  }

  writeOut(
    `${ui.statusLine(
      'success',
      `历史会话数据同步完成（共扫描 ${result.totalSessions} 个会话，处理 ${result.totalTurns} 轮对话）。`,
      2
    )}\n`
  )
}

function formatPollOutcomeError(
  outcome: Exclude<PollLoopOutcome, { status: 'approved' }>
): string {
  switch (outcome.status) {
    case 'denied':
      return '该次授权请求已在浏览器中被拒绝。'
    case 'expired':
      return '授权等待超时，链接已过期。'
    case 'exchanged':
      return '该授权会话已被使用，无法重复获取密钥。'
    case 'error':
      return outcome.message
  }
}

function formatPollError(error: DeviceAuthHttpError): string {
  switch (error.code) {
    case 'E_DEVICE_AUTH_SESSION_NOT_FOUND':
      return '授权会话不存在或已失效。'
    case 'E_DEVICE_AUTH_CODE_INVALID':
      return '授权会话校验失败，请重新生成授权链接。'
    case 'E_DEVICE_AUTH_SESSION_EXPIRED':
    case 'E_DEVICE_AUTH_CODE_EXPIRED':
      return '授权等待超时，链接已过期。'
    case 'E_DEVICE_AUTH_SESSION_DENIED':
      return '该次授权请求已在浏览器中被拒绝。'
    case 'E_DEVICE_AUTH_SESSION_ALREADY_EXCHANGED':
      return '该授权会话已被使用，无法重复获取密钥。'
    case 'E_DEVICE_AUTH_TOO_MANY_ATTEMPTS':
      return '授权校验失败次数过多，本次授权已失效。'
    default:
      return error.message
  }
}

function formatExpiryTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}
