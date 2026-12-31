import type {
  HarnessAdapter,
  HarnessInstallResult,
  HarnessRegistry,
  HarnessStatusInfo,
} from '@toktaken/harness-core'
import { CLI_VERSION, displayWidth, padEndDisplay, type CliUi } from './ui.js'

export interface HarnessUpdateEntry {
  adapter: HarnessAdapter
  previousStatus: HarnessStatusInfo
  result: HarnessInstallResult
}

export interface HarnessInstallSummaryRow {
  adapter: HarnessAdapter
  result: HarnessInstallResult
  /** Optional status label shown next to the harness (e.g. "v0.2.0" or "v0.1.0 -> v0.2.0"). */
  versionLabel?: string
}

const HARNESS_ACTIVATION_HINTS: Readonly<Record<string, { zh: string; en: string }>> = {
  codex: {
    zh: '重启 Codex，在 `/hooks` 中检查并批准更新后的 TokTaken 命令',
    en: 'Restart Codex and review the updated TokTaken commands in `/hooks` for approval',
  },
  opencode: {
    zh: '运行 `opencode reload`（或重启 OpenCode）使插件在当前会话生效',
    en: 'Run `opencode reload` (or restart OpenCode) to activate in running sessions',
  },
  openclaw: {
    zh: '重启 OpenClaw Gateway（或运行 `openclaw plugins reload toktaken-telemetry`）以启用实时采集',
    en: 'Restart OpenClaw Gateway (or run `openclaw plugins reload toktaken-telemetry`) to activate live collection',
  },
  pi: {
    zh: '在运行中的 Pi 会话里执行 `/reload` 即可立即加载',
    en: 'Run `/reload` in active Pi sessions to load immediately',
  },
}

export function getHarnessActivationHint(
  harnessId: string,
  locale: 'zh' | 'en' = 'zh'
): string | undefined {
  return HARNESS_ACTIVATION_HINTS[harnessId]?.[locale]
}

export function renderInstallSummaryCard(options: {
  title: string
  rows: readonly HarnessInstallSummaryRow[]
  ui: CliUi
  locale?: 'zh' | 'en'
  verbose?: boolean
  embedded?: boolean
  footerHint?: string
}): string {
  const { title, rows, ui, locale = 'zh', verbose = false, embedded = false } = options
  const lines: string[] = []

  if (embedded) {
    lines.push(ui.section(title))
  } else {
    lines.push('', ui.banner(title), ui.railLine())
  }

  const maxNameWidth = Math.max(
    14,
    ...rows.map((entry) => displayWidth(entry.adapter.displayName))
  )

  for (const entry of rows) {
    const { adapter, result } = entry
    const versionText = entry.versionLabel ?? `v${CLI_VERSION}`
    const paddedName = padEndDisplay(adapter.displayName, maxNameWidth)
    const idCol = ui.dim(adapter.id.padEnd(16))
    const statusText = ui.green(versionText)
    lines.push(ui.statusLine('success', `${ui.bold(paddedName)}  ${idCol}  ${statusText}`))

    if (verbose) {
      lines.push(ui.railLine(`    ${ui.dim('↳')} ${ui.dim(result.targetPath)}`, 6))
      for (const detail of result.details) {
        lines.push(ui.railLine(`    ${ui.dim('·')} ${ui.dim(detail)}`, 6))
      }
    }

    for (const warning of result.warnings ?? []) {
      lines.push(ui.statusLine('warn', ui.yellow(warning), 4))
    }
  }

  const hints = rows
    .map((entry) => {
      const hint = getHarnessActivationHint(entry.adapter.id, locale)
      return hint ? { displayName: entry.adapter.displayName, hint } : null
    })
    .filter((item): item is { displayName: string; hint: string } => item !== null)

  if (hints.length > 0) {
    lines.push(ui.railLine())
    lines.push(ui.section(locale === 'zh' ? '生效提示' : 'Next Steps'))
    const colon = locale === 'zh' ? '：' : ': '
    for (const item of hints) {
      lines.push(
        ui.statusLine('info', `${ui.bold(item.displayName)}${ui.dim(colon)}${item.hint}`)
      )
    }
  }

  if (!embedded) {
    lines.push(ui.railLine())
    const footerHint =
      options.footerHint ??
      (locale === 'zh'
        ? `共完成 ${rows.length} 个 Harness · 运行 \`toktaken status\` 查看详情`
        : `${rows.length} harness(es) ready · run \`toktaken status\` to verify`)
    lines.push(ui.footer(footerHint))
  }

  return `${lines.join('\n')}\n`
}

export async function collectHarnessStatuses(
  registry: HarnessRegistry,
  options: { targetDir?: string; expectedPluginVersion?: string } = {}
): Promise<HarnessStatusInfo[]> {
  const expectedPluginVersion = options.expectedPluginVersion ?? CLI_VERSION
  return Promise.all(
    registry.listPlugins().map((adapter) =>
      adapter.getStatus({
        expectedPluginVersion,
        ...(options.targetDir ? { targetDir: options.targetDir } : {}),
      })
    )
  )
}

export function getOutdatedHarnessStatuses(
  statuses: readonly HarnessStatusInfo[]
): HarnessStatusInfo[] {
  return statuses.filter((status) => status.installed && Boolean(status.pluginUpdateAvailable))
}

export function formatInstalledPluginVersion(
  version: string | null | undefined,
  locale: 'zh' | 'en' = 'zh'
): string {
  if (version) {
    return `v${version}`
  }
  return locale === 'zh' ? '旧版（未记录版本）' : 'unknown'
}

export function formatPluginVersionTransition(
  status: Pick<HarnessStatusInfo, 'installedPluginVersion' | 'bundledPluginVersion'>,
  locale: 'zh' | 'en' = 'zh'
): string {
  const from = formatInstalledPluginVersion(status.installedPluginVersion, locale)
  const to = `v${status.bundledPluginVersion ?? CLI_VERSION}`
  return locale === 'zh' ? `${from} → ${to}` : `${from} -> ${to}`
}

export function renderOutdatedPluginsCallout(
  outdatedStatuses: readonly HarnessStatusInfo[],
  ui: CliUi,
  options: { actionHint?: string } = {}
): string {
  if (outdatedStatuses.length === 0) {
    return ''
  }

  const lines: string[] = [
    ui.statusLine(
      'warn',
      ui.yellow(
        ui.bold(
          `检测到 ${outdatedStatuses.length} 个已安装的 Harness 插件与当前 CLI (v${CLI_VERSION}) 版本不一致：`
        )
      )
    ),
  ]

  for (const item of outdatedStatuses) {
    const transition = formatPluginVersionTransition(item, 'zh')
    lines.push(
      ui.railLine(
        `    ${ui.yellow('•')} ${ui.bold(item.harness)} ${ui.dim(`(${item.displayName})`)}  ${ui.yellow(transition)}`,
        6
      )
    )
  }

  const actionHint =
    options.actionHint ??
    '请运行 `toktaken update` 一键更新插件，以同步当前 CLI 内置的最新修复与上报能力。'
  lines.push(ui.statusLine('warn', ui.yellow(actionHint)))
  return `${lines.join('\n')}\n`
}

export async function updateHarnessesToBundledVersion(options: {
  targets: ReadonlyArray<{ adapter: HarnessAdapter; previousStatus: HarnessStatusInfo }>
  cliEntryPath: string
  targetDir?: string
  writeOut: (chunk: string) => void
  ui: CliUi
  locale?: 'zh' | 'en'
  verbose?: boolean
  embedded?: boolean
}): Promise<HarnessUpdateEntry[]> {
  const {
    targets,
    cliEntryPath,
    targetDir,
    writeOut,
    ui,
    locale = 'en',
    verbose = false,
    embedded = false,
  } = options
  const updated: HarnessUpdateEntry[] = []

  for (const { adapter, previousStatus } of targets) {
    const result = await adapter.install({
      nodePath: process.execPath,
      cliEntryPath,
      pluginVersion: CLI_VERSION,
      ...(targetDir ? { targetDir } : {}),
    })
    updated.push({ adapter, previousStatus, result })
  }

  const title =
    locale === 'zh'
      ? `已更新 ${updated.length} 个 Harness 插件 (v${CLI_VERSION})`
      : `TokTaken CLI v${CLI_VERSION} · Updated ${updated.length} Harness Plugin${updated.length === 1 ? '' : 's'}`

  writeOut(
    renderInstallSummaryCard({
      title,
      ui,
      locale,
      verbose,
      embedded,
      rows: updated.map(({ adapter, previousStatus, result }) => ({
        adapter,
        result,
        versionLabel: previousStatus.pluginUpdateAvailable
          ? formatPluginVersionTransition(previousStatus, locale)
          : `v${CLI_VERSION}`,
      })),
    })
  )

  return updated
}
