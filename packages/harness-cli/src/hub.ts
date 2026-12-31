import { markPluginsUpdated, needsPluginRefresh, replaceLegacyRelay } from './privacy.js'
import {
  DiskSpoolStore,
  loadReporterConfig,
  maskDeviceKey,
  normalizeApiUrl,
  normalizeUpstreamName,
  RelayClient,
  removeUpstreamConfig,
  TokTakenIngestClient,
  updateStoredConfig,
  updateUpstreamConfig,
  upsertUpstreamConfig,
  type HarnessRegistry,
  type ReporterPaths,
} from '@toktaken/harness-core'
import type { OpenBrowserFn } from './browser.js'
import {
  executeSpoolFlush,
  renderConfigShow,
  renderDoctorReport,
  renderHarnessList,
  renderUpstreamList,
  stopRelayService,
} from './commands.js'
import {
  collectHarnessStatuses,
  getOutdatedHarnessStatuses,
  renderOutdatedPluginsCallout,
  updateHarnessesToBundledVersion,
} from './plugin-updates.js'
import { PromptCancelledError, type PromptAdapter, type SelectOption } from './prompts.js'
import {
  runHarnessConfigurationStep,
  runPrimaryAuthorizationWizard,
  runUpstreamAuthorizationWizard,
} from './setup-wizard.js'
import {
  isSyncCapableAdapter,
  SyncCapabilityError,
  parseSinceOption,
  runHistoricalSync,
} from './sync-runner.js'
import { CLI_VERSION, createCliUi, type CliUi } from './ui.js'
import { createTerminalViewport, type TerminalViewport } from './viewport.js'

export interface InteractiveHubOptions {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  cliEntryPath: string
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui?: CliUi
  fetchImpl?: typeof fetch
  openBrowser?: OpenBrowserFn | false
  hasCustomStdout?: boolean
}

type RootMenuAction =
  | 'update-plugins'
  | 'harnesses'
  | 'sync'
  | 'websocket'
  | 'upstreams'
  | 'config'
  | 'doctor'
  | 'exit'

interface FlashNotice {
  tone: 'success' | 'warn' | 'error' | 'info'
  text: string
}

export async function runInteractiveHub(options: InteractiveHubOptions): Promise<number> {
  const {
    registry,
    paths,
    env,
    cliEntryPath,
    prompts,
    writeOut,
    writeErr,
    fetchImpl,
    openBrowser,
    hasCustomStdout,
  } = options
  const ui = options.ui ?? createCliUi({ useColor: false })
  const viewport = createTerminalViewport({
    enabled:
      Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
      !hasCustomStdout &&
      env.TOKTAKEN_NO_ALT_SCREEN !== '1',
    writeOut,
  })

  let rootNotice: FlashNotice | null = null
  await viewport.enter()

  try {
    while (true) {
      const snapshot = await collectOverviewSnapshot({ registry, paths, env })
      viewport.clear()
      const { config, pendingSpool, statuses, relayPing } = snapshot

      const installedStatuses = statuses.filter((s) => s.installed)
      const outdatedStatuses = getOutdatedHarnessStatuses(statuses)
      const enabledUpstreams = config.upstreams.filter((u) => u.enabled)
      const hasAnyDeviceKey =
        Boolean(config.deviceKey) || config.upstreams.some((u) => Boolean(u.deviceKey))

      const addressText = !hasAnyDeviceKey
        ? ui.yellow('未绑定设备（请先在「设备绑定与设置」中完成授权）')
        : config.upstreams.length <= 1
          ? `${config.apiUrl} ${ui.dim(`· ${maskDeviceKey(config.deviceKey)}`)}`
          : enabledUpstreams.length === config.upstreams.length
            ? `${config.apiUrl} ${ui.dim(`等${config.upstreams.length}个地址`)}`
            : `${config.apiUrl} ${ui.dim(`(已开启${enabledUpstreams.length}/${config.upstreams.length}个地址)`)}`

      const reportingText = config.disabled
        ? ui.yellow('○ 已暂停')
        : `${ui.green('● 正常')}${config.debug ? ui.dim(' · 调试日志已开') : ''}`

      const installedPreview =
        installedStatuses.length > 0
          ? ` ${ui.dim(`(${installedStatuses.map((s) => s.harness).join(', ')})`)}`
          : ''
      const outdatedSummary =
        outdatedStatuses.length > 0
          ? ` · ${ui.yellow(`⚠ ${outdatedStatuses.length}个需更新`)}`
          : ''
      const pluginText = `已启用${installedStatuses.length}个 / 共${statuses.length}个 Harness${installedPreview}${outdatedSummary}`

      const spoolText =
        pendingSpool > 0 ? ui.yellow(`${pendingSpool}条积压数据`) : '无积压数据'
      const wsConnectedCount = relayPing
        ? relayPing.upstreams.filter((u) => u.enabled && u.connected).length
        : 0
      const wsAuthFailed = relayPing
        ? relayPing.upstreams.some((u) => u.enabled && u.authFailed)
        : false
      const wsStateText = relayPing
        ? wsAuthFailed
          ? ui.red('密钥校验失败')
          : wsConnectedCount > 0 || enabledUpstreams.length === 0
            ? ui.green('已连接')
            : ui.yellow('连接中')
        : ui.dim('按需自动连接')
      const websocketText = `${spoolText} ${ui.dim('·')} ${wsStateText}`

      writeOut(
        `\n${ui.banner(`TokTaken CLI v${CLI_VERSION}`)}\n${ui.railLine()}\n${ui.section('运行状态')}\n`
      )
      writeOut(
        `${ui.kvRows(
          [
            { key: '上报地址', value: addressText },
            { key: '上报状态', value: reportingText },
            { key: '插件状态', value: pluginText, spacerBefore: true },
            { key: 'WebSocket', value: websocketText },
          ],
          { sep: '', minKeyWidth: 9 }
        )}\n`
      )

      if (outdatedStatuses.length > 0) {
        writeOut(
          `${ui.railLine()}\n${renderOutdatedPluginsCallout(outdatedStatuses, ui, {
            actionHint: '直接按 Enter 选择下方「更新过期插件」即可一键升级全部插件。',
          })}`
        )
      }

      if (rootNotice) {
        writeOut(`${ui.railLine()}\n${ui.statusLine(rootNotice.tone, rootNotice.text)}\n`)
        rootNotice = null
      }
      writeOut(`${ui.railLine()}\n`)

      const defaultAction: RootMenuAction = !hasAnyDeviceKey
        ? 'config'
        : outdatedStatuses.length > 0
          ? 'update-plugins'
          : installedStatuses.length === 0
            ? 'harnesses'
            : 'websocket'

      const menuOptions: SelectOption<RootMenuAction>[] = [
        ...(outdatedStatuses.length > 0
          ? [
              {
                value: 'update-plugins' as const,
                label: `更新过期插件 (${outdatedStatuses.length}个)`,
                hint: `一键升级至当前 CLI 版本 v${CLI_VERSION}`,
              },
            ]
          : []),
        {
          value: 'harnesses',
          label: '管理 Harness 插件',
          hint: '开启、关闭或更新各 Harness 的自动上报',
        },
        {
          value: 'sync',
          label: '上报历史数据',
          hint: '将本机过往会话记录补传或重新上报',
        },
        {
          value: 'websocket',
          label: 'WebSocket 详情',
          hint: '查看实时连接状态、补发积压数据或停止连接',
        },
        {
          value: 'upstreams',
          label: '管理上报地址',
          hint: '新增、暂停或删除数据上报服务器',
          dividerBefore: true,
        },
        {
          value: 'config',
          label: '设备绑定与设置',
          hint: '更换设备密钥、暂停上报或开启调试日志',
        },
        {
          value: 'doctor',
          label: '环境自检与日志',
          hint: '排查上报异常、检查积压和支持的 Harness',
        },
        {
          value: 'exit',
          label: '退出',
          dividerBefore: true,
        },
      ]

      let action: RootMenuAction
      try {
        action = await prompts.select<RootMenuAction>({
          message: '请选择操作',
          hint: `↑/↓ 选择 · 1-${menuOptions.length} 直达 · Enter 确认 · Esc 退出`,
          defaultValue: defaultAction,
          options: menuOptions,
        })
      } catch (error) {
        if (error instanceof PromptCancelledError) {
          viewport.leave()
          writeOut(
            viewport.enabled
              ? `${ui.dim('·')} 已退出 TokTaken 控制台。\n`
              : `${ui.footer('已退出 TokTaken 控制台。')}\n`
          )
          return 130
        }
        throw error
      }

      if (action === 'exit') {
        viewport.leave()
        writeOut(
          viewport.enabled
            ? `${ui.dim('·')} 已退出 TokTaken 控制台。\n`
            : `${ui.footer('已退出 TokTaken 控制台。')}\n`
        )
        return 0
      }

      try {
        switch (action) {
          case 'update-plugins': {
            renderSubPageHeader(viewport, ui, writeOut, '更新 Harness 插件')
            await replaceLegacyRelay(paths, env, cliEntryPath)
            const refresh = needsPluginRefresh(paths)
            const targets = (refresh ? installedStatuses : outdatedStatuses).flatMap((status) => {
              const adapter = registry.get(status.harness)
              return adapter ? [{ adapter, previousStatus: status }] : []
            })
            if (targets.length === 0) {
              writeOut(`${ui.statusLine('success', `所有已安装的 Harness 插件均已是最新版本 (v${CLI_VERSION})。`, 2)}\n`)
            } else {
              const updated = await updateHarnessesToBundledVersion({
                targets,
                cliEntryPath,
                writeOut,
                ui,
                locale: 'zh',
                embedded: true,
              })
              if (refresh) await markPluginsUpdated(paths)
              rootNotice = {
                tone: 'success',
                text: `已将 ${updated.length} 个 Harness 插件更新至 v${CLI_VERSION}。`,
              }
            }
            await viewport.waitForContinue(ui)
            break
          }
          case 'harnesses':
            viewport.clear()
            if (viewport.enabled) {
              writeOut(
                `\n${ui.banner(`TokTaken CLI v${CLI_VERSION} › 管理 Harness 插件`)}\n`
              )
            }
            await runHarnessConfigurationStep({
              registry,
              paths,
              env,
              cliEntryPath,
              prompts,
              writeOut,
              ui,
              didAuthorizeNewCredentials: false,
              suppressFooterHint: true,
              ...(hasCustomStdout ? { hasCustomStdout: true } : {}),
              ...(fetchImpl ? { fetchImpl } : {}),
            })
            await viewport.waitForContinue(ui)
            break
          case 'sync':
            await runHubSyncFlow({
              registry,
              paths,
              env,
              prompts,
              writeOut,
              ui,
              viewport,
              fetchImpl,
              hasCustomStdout,
            })
            break
          case 'websocket':
            await runHubWebSocketFlow({
              paths,
              env,
              prompts,
              writeOut,
              ui,
              viewport,
              fetchImpl,
            })
            break
          case 'upstreams':
            await runHubUpstreamsFlow({
              paths,
              env,
              prompts,
              writeOut,
              writeErr,
              ui,
              viewport,
              fetchImpl,
              openBrowser,
              hasCustomStdout,
            })
            break
          case 'config':
            await runHubConfigFlow({
              paths,
              env,
              prompts,
              writeOut,
              writeErr,
              ui,
              viewport,
              fetchImpl,
              openBrowser,
              hasCustomStdout,
            })
            break
          case 'doctor':
            await runHubDoctorFlow({
              registry,
              paths,
              env,
              prompts,
              writeOut,
              ui,
              viewport,
              fetchImpl,
            })
            break
        }
      } catch (error) {
        if (error instanceof PromptCancelledError) {
          if (!viewport.enabled) {
            writeOut(`${ui.footer('已取消当前操作，返回主菜单。')}\n`)
          }
          continue
        }
        const sensitive = ['sync', 'websocket', 'doctor'].includes(action)
        const message = sensitive && !(error instanceof SyncCapabilityError)
          ? '本地遥测操作失败，请检查配置和文件访问权限。'
          : error instanceof Error ? error.message : String(error)
        if (viewport.enabled) {
          rootNotice = { tone: 'error', text: `操作执行出错：${message}` }
        } else {
          writeErr(`${ui.statusLine('error', `操作执行出错：${message}`)}\n${ui.footer()}\n`)
        }
      }
    }
  } finally {
    viewport.leave()
  }
}

async function collectOverviewSnapshot(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
}) {
  const { registry, paths, env } = options
  const config = await loadReporterConfig({ paths, env })
  const spool = new DiskSpoolStore({
    spoolDir: paths.spoolDir,
    deadLetterDir: paths.deadLetterDir,
  })
  const relayClient = new RelayClient({ socketPath: paths.relaySocketPath })

  const [pendingSpool, statuses, relayPing] = await Promise.all([
    spool.count(),
    collectHarnessStatuses(registry),
    relayClient.ping(),
  ])

  return { config, pendingSpool, statuses, relayPing }
}

function renderSubPageHeader(
  viewport: TerminalViewport,
  ui: CliUi,
  writeOut: (chunk: string) => void,
  title: string,
  notice?: FlashNotice | null
): void {
  if (viewport.enabled) {
    viewport.clear()
    writeOut(`\n${ui.banner(`TokTaken CLI v${CLI_VERSION} › ${title}`)}\n${ui.railLine()}\n`)
  } else {
    writeOut(`${ui.railLine()}\n`)
  }
  if (notice) {
    writeOut(`${ui.statusLine(notice.tone, notice.text)}\n${ui.railLine()}\n`)
  }
}

async function runHubSyncFlow(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  ui: CliUi
  viewport: TerminalViewport
  fetchImpl: typeof fetch | undefined
  hasCustomStdout: boolean | undefined
}): Promise<void> {
  const { registry, paths, env, prompts, writeOut, ui, viewport, fetchImpl, hasCustomStdout } =
    options
  const syncAdapters = registry.list().filter(isSyncCapableAdapter)

  renderSubPageHeader(viewport, ui, writeOut, '上报历史数据')

  if (syncAdapters.length === 0) {
    writeOut(`${ui.statusLine('warn', '当前没有支持历史数据上报的 Harness。', 2)}\n`)
    await viewport.waitForContinue(ui)
    return
  }

  const scope = await prompts.select<'all' | 'partial' | 'back'>({
    message: '请选择上报范围',
    defaultValue: 'all',
    options: [
      {
        value: 'all',
        label: '全部上报',
        hint: `扫描本机全部${syncAdapters.length}个 Harness`,
      },
      {
        value: 'partial',
        label: '部分上报',
        hint: '手动勾选需要上报历史数据的 Harness',
      },
      {
        value: 'back',
        label: '返回主界面',
        dividerBefore: true,
      },
    ],
  })

  if (scope === 'back') {
    if (!viewport.enabled) writeOut(`${ui.footer()}\n`)
    return
  }

  let targetAdapters = syncAdapters
  if (scope === 'partial') {
    const statuses = await Promise.all(syncAdapters.map((a) => a.getStatus()))
    const statusMap = new Map(statuses.map((s) => [s.harness, s]))
    const hasAnyInstalled = statuses.some((s) => s.installed)

    const pickedIds = await prompts.multiSelect({
      message: '请勾选要上报历史数据的 Harness',
      options: syncAdapters.map((adapter) => {
        const status = statusMap.get(adapter.id)
        const installed = Boolean(status?.installed)
        const detected = Boolean(status?.detected)
        return {
          value: adapter.id,
          label: `${adapter.displayName} (${adapter.id})`,
          hint: adapter.syncOnly ? '仅历史同步' : installed
            ? '● 已启用'
            : detected
              ? '• 未启用'
              : status?.configDirOnly
                ? '○ 仅发现配置目录'
                : '○ 未检测到宿主',
          checked: hasAnyInstalled ? installed : detected,
        }
      }),
    })

    const pickedSet = new Set(pickedIds)
    targetAdapters = syncAdapters.filter((a) => pickedSet.has(a.id))
    if (targetAdapters.length === 0) {
      writeOut(`${ui.statusLine('info', '未选择任何 Harness，已取消。', 2)}\n`)
      await viewport.waitForContinue(ui)
      return
    }
  }

  const rangeChoice = await prompts.select<'all' | '24h' | '7d' | '30d' | 'custom'>({
    message: '请选择时间范围',
    defaultValue: 'all',
    options: [
      { value: 'all', label: '全部历史', hint: '不限时间，扫描本机现存的所有会话记录' },
      { value: '24h', label: '最近24小时', hint: '仅上报过去24小时内的会话' },
      { value: '7d', label: '最近7天', hint: '仅上报过去7天内的会话' },
      { value: '30d', label: '最近30天', hint: '仅上报过去30天内的会话' },
      {
        value: 'custom',
        label: '自定义时间',
        hint: '输入如 12h、14d 或具体日期时间',
      },
    ],
  })

  let since: Date | undefined
  if (rangeChoice === 'custom') {
    const rawSince = await prompts.text({
      message: '请输入起始时间（如 48h、14d 或 2026-01-01T00:00:00Z）',
      placeholder: '7d',
      validate: (val) =>
        parseSinceOption(val) ? null : '时间格式无效，请输入如 24h、7d 或合法 ISO 时间',
    })
    since = parseSinceOption(rawSince)
  } else if (rangeChoice !== 'all') {
    since = parseSinceOption(rangeChoice)
  }

  const modeChoice = await prompts.select<'reupload' | 'incremental' | 'dry-run'>({
    message: '请选择上报方式',
    defaultValue: 'reupload',
    options: [
      {
        value: 'reupload',
        label: '全量重报（含已上报记录）',
        hint: '重新扫描全部会话，服务端自动去重不重复统计',
      },
      {
        value: 'incremental',
        label: '仅补传未上报记录',
        hint: '只上报上次同步之后新增的会话',
      },
      {
        value: 'dry-run',
        label: '仅扫描预览',
        hint: '只统计能扫到多少条会话，不实际发送',
      },
    ],
  })

  const includeReported = modeChoice !== 'incremental'
  const dryRun = modeChoice === 'dry-run'

  let targetUpstreams: string[] | undefined
  if (!dryRun) {
    const config = await loadReporterConfig({ paths, env })
    const enabledUpstreams = config.upstreams.filter((u) => u.enabled)
    if (enabledUpstreams.length > 1) {
      const upstreamChoice = await prompts.select<string>({
        message: '请选择要发往的上报地址',
        defaultValue: '__all__',
        options: [
          {
            value: '__all__',
            label: `全部已开启地址（共${enabledUpstreams.length}个）`,
            hint: enabledUpstreams.map((u) => u.name).join(', '),
          },
          ...enabledUpstreams.map((u) => ({
            value: u.name,
            label: `仅发往 ${u.name}`,
            hint: u.apiUrl,
          })),
        ],
      })
      if (upstreamChoice !== '__all__') {
        targetUpstreams = [upstreamChoice]
      }
    }
  }

  writeOut(`${ui.railLine()}\n`)
  const result = await runHistoricalSync({
    adapters: targetAdapters,
    paths,
    env,
    writeOut,
    ui,
    includeReported,
    dryRun,
    embedded: true,
    liveProgress: Boolean(process.stdout.isTTY) && !hasCustomStdout,
    ...(since ? { since } : {}),
    ...(targetUpstreams ? { targetUpstreams } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  })

  if (!dryRun && result.totalTurns === 0) {
    writeOut(`${ui.statusLine('info', '扫描完成，没有需要上报的会话记录。', 2)}\n`)
  }
  await viewport.waitForContinue(ui)
}

async function runHubWebSocketFlow(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  ui: CliUi
  viewport: TerminalViewport
  fetchImpl: typeof fetch | undefined
}): Promise<void> {
  const { paths, env, prompts, writeOut, ui, viewport, fetchImpl } = options
  let notice: FlashNotice | null = null

  while (true) {
    const config = await loadReporterConfig({ paths, env })
    const spool = new DiskSpoolStore({
      spoolDir: paths.spoolDir,
      deadLetterDir: paths.deadLetterDir,
    })
    const relayClient = new RelayClient({ socketPath: paths.relaySocketPath })
    const upstreamNames = config.upstreams.map((u) => u.name)

    const [upstreamHealths, pendingSpool, pendingByUpstream, relayPing] = await Promise.all([
      Promise.all(
        config.upstreams.map(async (upstream) => {
          const client = new TokTakenIngestClient({
            apiUrl: upstream.apiUrl,
            deviceKey: upstream.deviceKey,
            timeoutMs: Math.min(upstream.timeoutMs, 3_000),
            ...(fetchImpl ? { fetchImpl } : {}),
          })
          return { upstream, health: await client.checkHealth() }
        })
      ),
      spool.count(),
      spool.countPendingByUpstream(upstreamNames),
      relayClient.ping(),
    ])

    renderSubPageHeader(viewport, ui, writeOut, 'WebSocket 详情', notice)
    notice = null

    const wsUpstreamsMap = new Map(
      (relayPing?.upstreams ?? []).map((item) => [item.name, item])
    )
    const connectedCount = (relayPing?.upstreams ?? []).filter(
      (u) => u.enabled && u.connected
    ).length
    const enabledCount = config.upstreams.filter((u) => u.enabled).length

    const processStatus = relayPing
      ? connectedCount > 0 || enabledCount === 0
        ? `${ui.green('● 已连接')} ${ui.dim(`(PID ${relayPing.pid})`)}`
        : `${ui.yellow('● 连接中')} ${ui.dim(`(PID ${relayPing.pid})`)}`
      : ui.dim('○ 未启动（产生新对话时自动连接）')

    const backlogText =
      pendingSpool > 0 ? ui.yellow(`${pendingSpool}条会话待补发`) : '无积压数据'

    const kvRows = [
      { key: '连接状态', value: processStatus },
      { key: '积压队列', value: backlogText },
      ...(relayPing
        ? [
            {
              key: '实时缓冲',
              value:
                relayPing.pendingRealtimeCount > 0
                  ? `${relayPing.pendingRealtimeCount}条请求待合并发送`
                  : '空闲',
            },
            { key: '启动时间', value: relayPing.startedAt },
          ]
        : []),
      { key: '本地通道', value: ui.dim(paths.relaySocketPath), spacerBefore: true },
    ]

    writeOut(`${ui.section('本地 WebSocket 进程')}\n`)
    writeOut(`${ui.kvRows(kvRows, { sep: '', minKeyWidth: 8 })}\n`)

    writeOut(`${ui.railLine()}\n${ui.section(`各上报地址连接状态（已开启${enabledCount}/${config.upstreams.length}个）`)}\n`)
    for (const { upstream, health } of upstreamHealths) {
      const wsInfo = wsUpstreamsMap.get(upstream.name)
      const wsLabel = !upstream.enabled
        ? ui.dim('已暂停')
        : relayPing
          ? wsInfo?.authFailed
            ? ui.red('WS 密钥无效')
            : wsInfo?.connected
              ? ui.green('WS 已连接')
              : ui.yellow('WS 重连中')
          : ui.dim('WS 待命')
      const httpLabel = health.ok ? ui.green('服务可达') : ui.red('服务不可达')
      const pending = pendingByUpstream[upstream.name] ?? 0
      const pendingLabel = pending > 0 ? ui.yellow(`积压${pending}条`) : ui.dim('无积压')
      const dot = upstream.enabled ? (health.ok ? ui.green('●') : ui.yellow('●')) : ui.dim('○')

      writeOut(
        `${ui.railLine(`${dot} ${ui.bold(upstream.name.padEnd(10))} ${upstream.apiUrl} ${ui.dim('·')} ${wsLabel} ${ui.dim('·')} ${httpLabel} ${ui.dim('·')} ${pendingLabel}`, 12)}\n`
      )
    }

    writeOut(`${ui.railLine()}\n`)

    const menuOptions: Array<{
      value: 'refresh' | 'flush' | 'stop' | 'back'
      label: string
      hint?: string
      dividerBefore?: boolean
    }> = [
      {
        value: 'refresh',
        label: '刷新连接状态',
        hint: '重新检测 WebSocket 与各服务器连通性',
      },
      {
        value: 'flush',
        label: '立即补发积压数据',
        hint: pendingSpool > 0 ? `当前有${pendingSpool}条积压数据` : '当前无积压数据',
      },
    ]

    if (relayPing) {
      menuOptions.push({
        value: 'stop',
        label: '断开并停止 WebSocket 进程',
        hint: '下次产生新对话时会自动重新连接',
      })
    }

    menuOptions.push({
      value: 'back',
      label: '返回主界面',
      dividerBefore: true,
    })

    const nextAction = await prompts.select<'refresh' | 'flush' | 'stop' | 'back'>({
      message: 'WebSocket 操作',
      defaultValue: pendingSpool > 0 ? 'flush' : 'back',
      options: menuOptions,
    })

    if (nextAction === 'back') {
      if (!viewport.enabled) writeOut(`${ui.footer()}\n`)
      return
    }
    if (nextAction === 'refresh') continue

    if (nextAction === 'stop') {
      const stopped = await stopRelayService({ paths, writeOut, ui, quiet: viewport.enabled })
      notice = stopped
        ? { tone: 'success', text: '已断开并停止后台 WebSocket 进程。' }
        : { tone: 'info', text: '后台 WebSocket 进程当前未运行。' }
      continue
    }

    const enabledUpstreams = config.upstreams.filter((u) => u.enabled)
    let targetUpstream: string | undefined
    if (enabledUpstreams.length > 1) {
      const pick = await prompts.select<string>({
        message: '请选择要补发到的地址',
        defaultValue: '__all__',
        options: [
          {
            value: '__all__',
            label: `全部已开启地址（共${enabledUpstreams.length}个）`,
          },
          ...enabledUpstreams.map((u) => ({
            value: u.name,
            label: u.name,
            hint: u.apiUrl,
          })),
        ],
      })
      if (pick !== '__all__') {
        targetUpstream = pick
      }
    }

    const summary = await executeSpoolFlush({
      paths,
      env,
      writeOut,
      ui,
      quiet: viewport.enabled,
      ...(targetUpstream ? { upstream: targetUpstream } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    })
    notice = {
      tone: summary.deferred > 0 && summary.sent === 0 ? 'warn' : 'success',
      text: `补发完成：成功发送${summary.sent}条，去重跳过${summary.duplicates}条，剩余${summary.remaining}条。`,
    }
  }
}

async function runHubUpstreamsFlow(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui: CliUi
  viewport: TerminalViewport
  fetchImpl: typeof fetch | undefined
  openBrowser: OpenBrowserFn | false | undefined
  hasCustomStdout: boolean | undefined
}): Promise<void> {
  const {
    paths,
    env,
    prompts,
    writeOut,
    writeErr,
    ui,
    viewport,
    fetchImpl,
    openBrowser,
    hasCustomStdout,
  } = options
  let notice: FlashNotice | null = null

  while (true) {
    renderSubPageHeader(viewport, ui, writeOut, '管理上报地址', notice)
    notice = null

    const config = await renderUpstreamList({ paths, env, writeOut, ui, embedded: true })
    writeOut(`${ui.railLine()}\n`)

    const subAction = await prompts.select<
      'add-oauth' | 'add-manual' | 'edit' | 'toggle' | 'remove' | 'back'
    >({
      message: '管理上报地址',
      defaultValue: 'back',
      options: [
        {
          value: 'add-oauth',
          label: '新增地址（浏览器登录绑定）',
          hint: '推荐：打开网页授权自动获取密钥',
        },
        {
          value: 'add-manual',
          label: '新增地址（手动填写密钥）',
          hint: '适合已有现成 tt_dev_... 密钥的场景',
        },
        {
          value: 'edit',
          label: '修改现有地址',
          hint: '更换地址、重新绑定或调整超时',
          dividerBefore: true,
        },
        {
          value: 'toggle',
          label: '开启 / 暂停某个地址',
          hint: '暂停期间不会丢失积压数据',
        },
        {
          value: 'remove',
          label: '删除某个地址',
        },
        {
          value: 'back',
          label: '返回主界面',
          dividerBefore: true,
        },
      ],
    })

    if (subAction === 'back') {
      if (!viewport.enabled) writeOut(`${ui.footer()}\n`)
      return
    }

    if (subAction === 'add-oauth') {
      const rawName = await prompts.text({
        message: '给新地址起个名字（如 local、staging、team）',
        placeholder: 'staging',
        validate: (v) =>
          normalizeUpstreamName(v)
            ? null
            : '仅支持 1-48 位小写字母、数字、"."、"_" 或 "-"',
      })
      const name = normalizeUpstreamName(rawName)!
      const code = await runUpstreamAuthorizationWizard({
        name,
        embedded: viewport.enabled,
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
      if (code === 0) {
        notice = { tone: 'success', text: `已完成上报地址 "${name}" 的授权绑定。` }
      }
      continue
    }

    if (subAction === 'add-manual') {
      const rawName = await prompts.text({
        message: '给新地址起个名字（如 local、staging、team）',
        placeholder: 'staging',
        validate: (v) =>
          normalizeUpstreamName(v)
            ? null
            : '仅支持 1-48 位小写字母、数字、"."、"_" 或 "-"',
      })
      const apiUrl = await prompts.text({
        message: '服务器地址',
        defaultValue: config.apiUrl,
        validate: (v) => (normalizeApiUrl(v) ? null : '请输入有效的 http:// 或 https:// 地址'),
      })
      const deviceKey = await prompts.text({
        message: '设备密钥',
        placeholder: 'tt_dev_...',
        validate: (v) => (v.trim().length > 0 ? null : '设备密钥不能为空'),
      })

      const result = await upsertUpstreamConfig(
        {
          name: rawName,
          apiUrl,
          deviceKey: deviceKey.trim(),
          enabled: true,
        },
        paths
      )
      const msg = `${result.created ? '已新增' : '已更新'}上报地址 "${result.upstream.name}" (${result.upstream.apiUrl})`
      if (viewport.enabled) {
        notice = { tone: 'success', text: msg }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (config.upstreams.length === 0) {
      notice = { tone: 'warn', text: '当前没有可操作的上报地址。' }
      if (!viewport.enabled) writeOut(`${ui.statusLine('warn', notice.text, 2)}\n`)
      continue
    }

    const pickedName = await prompts.select<string>({
      message: '请选择要操作的地址',
      options: config.upstreams.map((u) => ({
        value: u.name,
        label: `${u.name}${u.primary ? ' (默认)' : ''}`,
        hint: `${u.enabled ? '已开启' : '已暂停'} · ${u.apiUrl}`,
      })),
    })
    const target = config.upstreams.find((u) => u.name === pickedName)
    if (!target) continue

    if (subAction === 'toggle') {
      const nextEnabled = !target.enabled
      await updateUpstreamConfig(target.name, { enabled: nextEnabled }, paths)
      const msg = `地址 "${target.name}" 已${nextEnabled ? '开启' : '暂停'}。`
      if (viewport.enabled) {
        notice = { tone: 'success', text: msg }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (subAction === 'remove') {
      const confirmed = await prompts.confirm({
        message: `确认删除上报地址 "${target.name}" (${target.apiUrl}) 吗？`,
        defaultValue: false,
      })
      if (confirmed) {
        const res = await removeUpstreamConfig(target.name, paths)
        const msg = res.removed
          ? `已删除地址 "${target.name}"。`
          : `未在配置文件中找到 "${target.name}"（可能来自环境变量）。`
        if (viewport.enabled) {
          notice = { tone: res.removed ? 'success' : 'warn', text: msg }
        } else {
          writeOut(`${ui.statusLine(res.removed ? 'success' : 'warn', msg)}\n`)
        }
      }
      continue
    }

    if (subAction === 'edit') {
      const editMode = await prompts.select<'oauth' | 'manual' | 'timeout' | 'cancel'>({
        message: `修改地址 "${target.name}"`,
        options: [
          { value: 'oauth', label: '通过浏览器重新登录绑定', hint: target.apiUrl },
          { value: 'manual', label: '手动修改服务器地址与密钥' },
          {
            value: 'timeout',
            label: `修改请求超时时间 (当前${target.timeoutMs}ms)`,
          },
          { value: 'cancel', label: '取消', dividerBefore: true },
        ],
      })

      if (editMode === 'oauth') {
        const code = await runUpstreamAuthorizationWizard({
          name: target.name,
          defaultApiUrl: target.apiUrl,
          enabled: target.enabled,
          timeoutMs: target.timeoutMs,
          embedded: viewport.enabled,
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
        if (code === 0) {
          notice = { tone: 'success', text: `已更新地址 "${target.name}" 的授权凭证。` }
        }
      } else if (editMode === 'manual') {
        const nextUrl = await prompts.text({
          message: '服务器地址',
          defaultValue: target.apiUrl,
          validate: (v) => (normalizeApiUrl(v) ? null : '请输入有效的 http:// 或 https:// 地址'),
        })
        const nextKey = await prompts.text({
          message: '新的设备密钥（直接回车保持不变）',
          placeholder: maskDeviceKey(target.deviceKey),
        })
        await upsertUpstreamConfig(
          {
            name: target.name,
            apiUrl: nextUrl,
            ...(nextKey.trim() ? { deviceKey: nextKey.trim() } : {}),
            enabled: target.enabled,
          },
          paths
        )
        const msg = `已更新地址 "${target.name}"。`
        if (viewport.enabled) {
          notice = { tone: 'success', text: msg }
        } else {
          writeOut(`${ui.statusLine('success', msg)}\n`)
        }
      } else if (editMode === 'timeout') {
        const rawTimeout = await prompts.text({
          message: '请求超时时间 (毫秒，>= 250)',
          defaultValue: String(target.timeoutMs),
          validate: (v) =>
            Number.isFinite(Number(v)) && Number(v) >= 250 ? null : '请输入 >= 250 的整数毫秒值',
        })
        await updateUpstreamConfig(target.name, { timeoutMs: Math.round(Number(rawTimeout)) }, paths)
        const msg = `已更新 "${target.name}" 的超时时间。`
        if (viewport.enabled) {
          notice = { tone: 'success', text: msg }
        } else {
          writeOut(`${ui.statusLine('success', msg)}\n`)
        }
      }
    }
  }
}

async function runHubConfigFlow(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  writeErr: (chunk: string) => void
  ui: CliUi
  viewport: TerminalViewport
  fetchImpl: typeof fetch | undefined
  openBrowser: OpenBrowserFn | false | undefined
  hasCustomStdout: boolean | undefined
}): Promise<void> {
  const {
    paths,
    env,
    prompts,
    writeOut,
    writeErr,
    ui,
    viewport,
    fetchImpl,
    openBrowser,
    hasCustomStdout,
  } = options
  let notice: FlashNotice | null = null
  let showPathsSection = false

  while (true) {
    renderSubPageHeader(viewport, ui, writeOut, '设备绑定与设置', notice)
    notice = null

    const config = await renderConfigShow(paths, env, writeOut, ui, true)

    if (showPathsSection) {
      writeOut(`${ui.railLine()}\n${ui.section('本地配置与数据目录')}\n`)
      writeOut(
        `${ui.kvRows(
          [
            { key: '配置文件', value: paths.configFile },
            { key: '状态目录', value: paths.stateDir },
            { key: '积压队列', value: paths.spoolDir },
            { key: '失败归档', value: paths.deadLetterDir },
            { key: '同步游标', value: paths.cursorDir },
            { key: '实时通道', value: paths.relaySocketPath, spacerBefore: true },
            { key: '运行日志', value: paths.logFile },
          ],
          { sep: '' }
        )}\n`
      )
    }

    writeOut(`${ui.railLine()}\n`)

    const hasKey = Boolean(config.deviceKey)
    const subAction = await prompts.select<
      'reauth' | 'manual' | 'toggle-disabled' | 'toggle-debug' | 'timeout' | 'paths' | 'back'
    >({
      message: '设备绑定与设置',
      defaultValue: hasKey ? 'back' : 'reauth',
      options: [
        {
          value: 'reauth',
          label: hasKey ? '浏览器重新登录（更换设备密钥）' : '浏览器登录绑定本机设备',
          hint: config.apiUrl,
        },
        {
          value: 'manual',
          label: '手动修改上报地址与设备密钥',
        },
        {
          value: 'toggle-disabled',
          label: config.disabled ? '恢复数据上报' : '暂停数据上报',
          hint: config.disabled ? '当前：已暂停' : '当前：正常',
          dividerBefore: true,
        },
        {
          value: 'toggle-debug',
          label: config.debug ? '关闭调试日志' : '开启调试日志',
          hint: paths.logFile,
        },
        {
          value: 'timeout',
          label: `修改请求超时时间 (当前${config.timeoutMs}ms)`,
        },
        {
          value: 'paths',
          label: showPathsSection ? '隐藏本地目录路径' : '查看本地配置与缓存目录路径',
        },
        {
          value: 'back',
          label: '返回主界面',
          dividerBefore: true,
        },
      ],
    })

    if (subAction === 'back') {
      if (!viewport.enabled) writeOut(`${ui.footer()}\n`)
      return
    }

    if (subAction === 'reauth') {
      const ok = await runPrimaryAuthorizationWizard({
        defaultApiUrl: config.apiUrl,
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
      if (ok) {
        notice = { tone: 'success', text: '已完成设备授权并更新本机密钥。' }
      }
      continue
    }

    if (subAction === 'manual') {
      const nextUrl = await prompts.text({
        message: '服务器地址',
        defaultValue: config.apiUrl,
        validate: (v) => (normalizeApiUrl(v) ? null : '请输入有效的 http:// 或 https:// 地址'),
      })
      const nextKey = await prompts.text({
        message: '设备密钥（直接回车保持不变）',
        placeholder: maskDeviceKey(config.deviceKey),
      })
      await updateStoredConfig(
        {
          apiUrl: nextUrl,
          ...(nextKey.trim() ? { deviceKey: nextKey.trim() } : {}),
        },
        paths
      )
      const msg = `已保存配置至 ${paths.configFile}`
      if (viewport.enabled) {
        notice = { tone: 'success', text: msg }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (subAction === 'toggle-disabled') {
      const nextDisabled = !config.disabled
      await updateStoredConfig({ disabled: nextDisabled }, paths)
      const relayStopped = nextDisabled
        ? await stopRelayService({ paths, writeOut, ui, quiet: true })
        : false
      const msg = nextDisabled ? '已暂停数据上报。' : '已恢复数据上报。'
      if (viewport.enabled) {
        notice = {
          tone: 'success',
          text: relayStopped ? `${msg} 已停止本地中继。` : msg,
        }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (subAction === 'toggle-debug') {
      const nextDebug = !config.debug
      await updateStoredConfig({ debug: nextDebug }, paths)
      const msg = nextDebug ? `已开启调试日志（${paths.logFile}）。` : '已关闭调试日志。'
      if (viewport.enabled) {
        notice = { tone: 'success', text: msg }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (subAction === 'timeout') {
      const rawTimeout = await prompts.text({
        message: '请求超时时间 (毫秒，>= 250)',
        defaultValue: String(config.timeoutMs),
        validate: (v) =>
          Number.isFinite(Number(v)) && Number(v) >= 250 ? null : '请输入 >= 250 的整数毫秒值',
      })
      await updateStoredConfig({ timeoutMs: Math.round(Number(rawTimeout)) }, paths)
      const msg = '已更新请求超时时间。'
      if (viewport.enabled) {
        notice = { tone: 'success', text: msg }
      } else {
        writeOut(`${ui.statusLine('success', msg)}\n`)
      }
      continue
    }

    if (subAction === 'paths') {
      showPathsSection = !showPathsSection
    }
  }
}

async function runHubDoctorFlow(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  prompts: PromptAdapter
  writeOut: (chunk: string) => void
  ui: CliUi
  viewport: TerminalViewport
  fetchImpl: typeof fetch | undefined
}): Promise<void> {
  const { registry, paths, env, prompts, writeOut, ui, viewport, fetchImpl } = options
  let viewMode: 'doctor' | 'list' = 'doctor'

  while (true) {
    renderSubPageHeader(
      viewport,
      ui,
      writeOut,
      viewMode === 'doctor' ? '环境自检与日志' : '支持的 Harness 列表'
    )

    if (viewMode === 'doctor') {
      await renderDoctorReport({
        registry,
        paths,
        env,
        writeOut,
        ui,
        embedded: true,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
    } else {
      renderHarnessList(registry, writeOut, ui, true)
    }

    writeOut(`${ui.railLine()}\n`)
    const choice: 'list' | 'doctor' | 'back' = await prompts.select<'list' | 'doctor' | 'back'>({
      message: '自检与工具列表',
      defaultValue: 'back',
      options: [
        ...(viewMode === 'doctor'
          ? [
              {
                value: 'list' as const,
                label: '查看支持的 Harness 列表',
              },
              {
                value: 'doctor' as const,
                label: '重新运行环境自检',
              },
            ]
          : [
              {
                value: 'doctor' as const,
                label: '返回环境自检与日志视图',
              },
            ]),
        {
          value: 'back',
          label: '返回主界面',
          dividerBefore: true,
        },
      ],
    })

    if (choice === 'back') {
      if (!viewport.enabled) writeOut(`${ui.footer()}\n`)
      return
    }
    viewMode = choice
  }
}
