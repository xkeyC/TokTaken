import {
  createReporterLogger,
  DiskSpoolStore,
  ProjectLabelStore,
  validMode,
  inspectDeadLetters,
  loadReporterConfig,
  maskDeviceKey,
  RelayClient,
  repairDeadLetters,
  TelemetryReporter,
  TokTakenIngestClient,
  type DeadLetterReport,
  type FlushSummary,
  type HarnessRegistry,
  type RelayPingResponse,
  type ReporterPaths,
  type ResolvedReporterConfig,
} from '@toktaken/harness-core'
import { runtimePath, runtimeWorks } from './runtime.js'
import { formatFlushSummary } from './sync-runner.js'
import {
  collectHarnessStatuses,
  formatPluginVersionTransition,
  getOutdatedHarnessStatuses,
  renderOutdatedPluginsCallout,
} from './plugin-updates.js'
import { CLI_VERSION, type CliUi, type KeyValueRow } from './ui.js'

export function formatRelayStatusBadge(ping: RelayPingResponse | null): string {
  if (!ping) {
    return 'stopped (on-demand)'
  }
  const enabledUpstreams = ping.upstreams.filter((u) => u.enabled).length
  return `running (pid=${ping.pid}, upstreams=${enabledUpstreams})`
}

export function renderHarnessList(
  registry: HarnessRegistry,
  writeOut: (s: string) => void,
  ui: CliUi,
  embedded = false
): void {
  const adapters = registry.list()
  const title = `Registered harnesses (${adapters.length})`
  writeOut(`${embedded ? ui.section(title) : `\n${ui.banner(title)}\n${ui.railLine()}`}\n`)
  for (const [idx, adapter] of adapters.entries()) {
    if (idx > 0 && embedded) {
      writeOut(`${ui.railLine()}\n`)
    }
    const aliasText =
      adapter.aliases && adapter.aliases.length > 0
        ? ` ${ui.dim(`[aliases: ${adapter.aliases.join(', ')}]`)}`
        : ''
    writeOut(
      `${ui.railLine(`${ui.cyan('•')} ${ui.bold(adapter.id.padEnd(18))} ${adapter.displayName}${aliasText} ${ui.dim(`— ${adapter.description}`)}`, 20)}\n`
    )
  }
  if (!embedded) {
    writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
  }
}

export async function renderConfigShow(
  paths: ReporterPaths,
  env: NodeJS.ProcessEnv,
  writeOut: (s: string) => void,
  ui: CliUi,
  embedded = false
): Promise<ResolvedReporterConfig> {
  const config = await loadReporterConfig({ paths, env, readOnly: true })
  const title = '当前连接与全局配置'
  writeOut(`${embedded ? ui.section(title) : `\n${ui.banner(title)}\n${ui.railLine()}`}\n`)
  writeOut(
    `${ui.kvRows([
      { key: 'Config file', value: paths.configFile },
      { key: 'API URL', value: `${config.apiUrl} ${ui.dim(`(${config.sources.apiUrl})`)}` },
      {
        key: 'Device Key',
        value: `${maskDeviceKey(config.deviceKey)} ${ui.dim(`(${config.sources.deviceKey})`)}`,
      },
      { key: 'Project names', value: config.upstreams.map((u) => u.name + '=' +
        (validMode(u.projectNameMode) ? u.projectNameMode : 'invalid (paused)')).join(', ') },
      { key: 'Disabled', value: String(config.disabled), spacerBefore: true },
      { key: 'Debug', value: String(config.debug) },
      { key: 'Timeout', value: `${config.timeoutMs}ms` },
    ])}\n`
  )

  if (config.upstreams.length > 1) {
    writeOut(
      `${ui.railLine()}\n${ui.section(`Upstreams (${config.upstreams.length} configured, source=${config.sources.upstreams})`)}\n`
    )
    for (const upstream of config.upstreams) {
      const stateLabel = `${upstream.enabled ? 'enabled' : 'disabled'}${upstream.primary ? ', primary' : ''}`
      const badge = ui.badge(stateLabel, upstream.enabled ? 'success' : 'muted')
      writeOut(
        `${ui.railLine(`${ui.cyan('•')} ${ui.bold(upstream.name.padEnd(14))} ${badge} ${upstream.apiUrl}  ${ui.dim(`key=${maskDeviceKey(upstream.deviceKey)}`)}`, 16)}\n`
      )
    }
  }
  if (!embedded) {
    writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
  }

  return config
}

export async function renderUpstreamList(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (s: string) => void
  ui: CliUi
  asJson?: boolean
  embedded?: boolean
}): Promise<ResolvedReporterConfig> {
  const { paths, env, writeOut, ui, asJson, embedded } = options
  const config = await loadReporterConfig({ paths, env, readOnly: true })

  if (asJson) {
    writeOut(
      `${JSON.stringify(
        {
          source: config.sources.upstreams,
          upstreams: config.upstreams.map((u) => ({
            name: u.name,
            projectNameMode: validMode(u.projectNameMode) ? u.projectNameMode : 'invalid',
            apiUrl: u.apiUrl,
            deviceKey: maskDeviceKey(u.deviceKey),
            hasDeviceKey: Boolean(u.deviceKey),
            enabled: u.enabled,
            primary: Boolean(u.primary),
            timeoutMs: u.timeoutMs,
            source: u.source,
          })),
        },
        null,
        2
      )}\n`
    )
    return config
  }

  const title = `Configured upstreams (${config.upstreams.length}, source=${config.sources.upstreams})`
  writeOut(`${embedded ? ui.section(title) : `\n${ui.banner(title)}\n${ui.railLine()}`}\n`)
  for (const [idx, upstream] of config.upstreams.entries()) {
    if (idx > 0 && embedded) {
      writeOut(`${ui.railLine()}\n`)
    }
    const label = `${upstream.enabled ? 'enabled' : 'disabled'}${upstream.primary ? ', primary' : ''}`
    const badge = ui.badge(label, upstream.enabled ? 'success' : 'muted')
    const dot = upstream.enabled ? ui.green('●') : ui.dim('○')
    writeOut(
      `${ui.railLine(`${dot} ${ui.bold(upstream.name.padEnd(14))} ${badge} ${upstream.apiUrl}  ${ui.dim(`key=${maskDeviceKey(upstream.deviceKey)}  timeout=${upstream.timeoutMs}ms`)}`, 16)}\n`
    )
  }
  if (!embedded) {
    writeOut(`${ui.railLine()}\n${ui.footer()}\n`)
  }

  return config
}

export async function renderStatusReport(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (s: string) => void
  ui: CliUi
  asJson?: boolean
  embedded?: boolean
  fetchImpl?: typeof fetch
}): Promise<{
  config: ResolvedReporterConfig
  pendingSpool: number
  relayPing: RelayPingResponse | null
}> {
  const { registry, paths, env, writeOut, ui, asJson, embedded, fetchImpl } = options
  const config = await loadReporterConfig({ paths, env, readOnly: true })
  const spool = new DiskSpoolStore({
    spoolDir: paths.spoolDir,
    deadLetterDir: paths.deadLetterDir,
  })

  const upstreamNames = config.upstreams.map((u) => u.name)
  const relayClient = new RelayClient({ socketPath: paths.relaySocketPath })

  const [upstreamHealths, pendingSpool, pendingByUpstream, harnesses, relayPing] =
    await Promise.all([
      Promise.all(
        config.upstreams.map(async (upstream) => {
          const client = new TokTakenIngestClient({
            apiUrl: upstream.apiUrl,
            deviceKey: upstream.deviceKey,
            timeoutMs: Math.min(upstream.timeoutMs, 3_000),
            ...(fetchImpl ? { fetchImpl } : {}),
          })
          const health = await client.checkHealth()
          return { upstream, health }
        })
      ),
      spool.count(),
      spool.countPendingByUpstream(upstreamNames),
      collectHarnessStatuses(registry),
      relayClient.ping(),
    ])

  const labels = new ProjectLabelStore(paths.stateDir)
  const privacy = new Map(await Promise.all(config.upstreams.map(async (u) => {
    const id = u.localId!
    const projectNameMode = validMode(u.projectNameMode) ? u.projectNameMode : 'invalid'
    const pendingClears = id ? await labels.pendingClears(id) : 0
    const upgradeRequired = id ? await spool.upgradeRequired(id) : false
    return [u.name, { projectNameMode, pendingClears, upgradeRequired }] as const
  })))
  const primaryEntry =
    upstreamHealths.find((item) => item.upstream.primary) ?? upstreamHealths[0]
  const health = primaryEntry?.health ?? { ok: false, error: 'No upstream configured' }
  const outdatedHarnesses = getOutdatedHarnessStatuses(harnesses)

  if (asJson) {
    writeOut(
      `${JSON.stringify(
        {
          cliVersion: CLI_VERSION,
          config: {
            apiUrl: new URL(config.apiUrl).origin,
            deviceKey: (config.deviceKey ? 'configured' : '(not set)'),
            hasDeviceKey: Boolean(config.deviceKey),
            disabled: config.disabled,
            sources: config.sources,
          },
          health,
          relay: relayPing
            ? {
                running: true,
                pid: relayPing.pid,
                startedAt: relayPing.startedAt,
                upstreams: relayPing.upstreams,
                pendingRealtimeCount: relayPing.pendingRealtimeCount,
              }
            : {
                running: false,
              },
          upstreams: upstreamHealths.map(({ upstream, health: h }) => ({
            name: upstream.name,
            ...privacy.get(upstream.name),
            apiUrl: new URL(upstream.apiUrl).origin,
            deviceKey: (upstream.deviceKey ? 'configured' : '(not set)'),
            hasDeviceKey: Boolean(upstream.deviceKey),
            enabled: upstream.enabled,
            primary: Boolean(upstream.primary),
            source: upstream.source,
            timeoutMs: upstream.timeoutMs,
            health: h,
            pendingSpool: pendingByUpstream[upstream.name] ?? 0,
          })),
          spool: {
            pending: pendingSpool,
            byUpstream: pendingByUpstream,
          },
          harnesses: harnesses.map(({ details: _details, installPath: _install, dataPath: _data, ...rest }) => rest),
          outdatedHarnesses: outdatedHarnesses.map((item) => ({
            harness: item.harness,
            installedPluginVersion: item.installedPluginVersion ?? null,
            bundledPluginVersion: item.bundledPluginVersion ?? CLI_VERSION,
          })),
        },
        null,
        2
      )}\n`
    )
    return { config, pendingSpool, relayPing }
  }

  const relaySummaryText = formatRelayStatusBadge(relayPing)
  if (embedded) {
    writeOut(`${ui.section('连接与队列概览')}\n`)
  } else {
    writeOut(
      `\n${ui.banner(`TokTaken Harness Reporter v${CLI_VERSION} · 运行状态`)}\n${ui.railLine()}\n${ui.section('连接与队列概览')}\n`
    )
  }

  if (upstreamHealths.length <= 1) {
    const healthText = health.ok
      ? ui.green('reachable')
      : ui.red(`unreachable: ${health.error ?? 'error'}`)
    writeOut(
      `${ui.kvRows([
        { key: 'API URL', value: `${new URL(config.apiUrl).origin} (${healthText})` },
        {
          key: 'DeviceKey',
          value: `${(config.deviceKey ? 'configured' : '(not set)')} ${ui.dim(`(${config.sources.deviceKey})`)}`,
        },
        {
          key: 'Reporting',
          value: config.disabled ? ui.yellow('paused (disabled=true)') : ui.green('active'),
        },
        { key: 'Spool', value: `${pendingSpool} pending turn(s)` },
        { key: 'Relay', value: relaySummaryText },
      ])}\n`
    )
  } else {
    const enabledCount = config.upstreams.filter((u) => u.enabled).length
    writeOut(
      `${ui.kvRows([
        {
          key: 'Reporting',
          value: config.disabled ? ui.yellow('paused (disabled=true)') : ui.green('active'),
        },
        { key: 'Spool', value: `${pendingSpool} pending turn(s)` },
        { key: 'Relay', value: relaySummaryText },
      ])}\n`
    )
    writeOut(
      `${ui.railLine()}\n${ui.section(`Upstreams (${enabledCount}/${config.upstreams.length} enabled)`)}\n`
    )
    for (const { upstream, health: h } of upstreamHealths) {
      const stateBadge = ui.badge(
        upstream.enabled ? 'enabled' : 'disabled',
        upstream.enabled ? 'success' : 'muted'
      )
      const healthBadge = h.ok
        ? ui.green('reachable')
        : ui.red(`unreachable: ${h.error ?? 'error'}`)
      const pending = pendingByUpstream[upstream.name] ?? 0
      writeOut(
        `${ui.railLine(`${upstream.enabled ? ui.green('●') : ui.dim('○')} ${ui.bold(upstream.name.padEnd(14))} ${stateBadge} ${new URL(upstream.apiUrl).origin} (${healthBadge}) ${ui.dim(`· key=${(upstream.deviceKey ? 'configured' : '(not set)')} · pending=${pending}`)}`, 17)}\n`
      )
    }
  }

  if (privacy.size > 0) {
    writeOut(
      `${ui.note(
        [...privacy].map(
          ([name, info]) =>
            `${name} · project-name-mode=${info.projectNameMode} · 待清空项目提示 ${info.pendingClears}`
        ),
        { title: '隐私模式', padBottom: false }
      )}\n`
    )
    for (const [, info] of privacy) {
      if (info.upgradeRequired)
        writeOut(ui.statusLine('warn', '已暂停上报，请升级 TokTaken 客户端。') + '\n')
      if (info.projectNameMode === 'invalid')
        writeOut(ui.statusLine('warn', '已暂停上报，project-name-mode 必须为 partial 或 full。') + '\n')
    }
  }
  writeOut(`${ui.railLine()}\n${ui.section('Harnesses')}\n`)
  for (const item of harnesses) {
    const isOutdated = item.installed && Boolean(item.pluginUpdateAvailable)
    const badge = isOutdated
      ? ui.badge(`update available: ${formatPluginVersionTransition(item, 'en')}`, 'warn')
      : item.installed
        ? ui.badge(
            item.installedPluginVersion ? `installed v${item.installedPluginVersion}` : 'installed',
            'success'
          )
        : item.detected
          ? ui.badge('detected', 'info')
          : ui.badge('not found', 'muted')
    const dot = isOutdated
      ? ui.yellow('!')
      : item.installed
        ? ui.green('●')
        : item.detected
          ? ui.cyan('•')
          : ui.dim('○')
    writeOut(
      `${ui.railLine(`${dot} ${ui.bold(item.harness.padEnd(18))} ${badge}`, 21)}\n`
    )
  }
  if (outdatedHarnesses.length > 0) {
    writeOut(`${ui.railLine()}\n${renderOutdatedPluginsCallout(outdatedHarnesses, ui)}`)
  }
  if (!embedded) {
    writeOut(`${ui.footer()}\n`)
  }

  return { config, pendingSpool, relayPing }
}

export async function renderDoctorReport(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (s: string) => void
  ui: CliUi
  embedded?: boolean
  fetchImpl?: typeof fetch
}): Promise<void> {
  const { registry, paths, env, writeOut, ui, embedded, fetchImpl } = options
  const config = await loadReporterConfig({ paths, env, readOnly: true })
  const spool = new DiskSpoolStore({
    spoolDir: paths.spoolDir,
    deadLetterDir: paths.deadLetterDir,
  })
  const upstreamNames = config.upstreams.map((u) => u.name)
  const relayClient = new RelayClient({ socketPath: paths.relaySocketPath })

  const [upstreamHealths, pendingSpool, pendingByUpstream, deadLetters, statuses, relayPing] =
    await Promise.all([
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
      inspectDeadLetters({ paths, upstreams: config.upstreams }),
      collectHarnessStatuses(registry),
      relayClient.ping(),
    ])

  const primary = upstreamHealths.find((item) => item.upstream.primary) ?? upstreamHealths[0]
  const primaryHealth = primary?.health ?? { ok: false, error: 'unreachable' }

  if (embedded) {
    writeOut(`${ui.section('核心配置与连通性')}\n`)
  } else {
    writeOut(
      `\n${ui.banner(`TokTaken Reporter Doctor v${CLI_VERSION} · 本机健康诊断`)}\n${ui.railLine()}\n${ui.section('核心配置与连通性')}\n`
    )
  }

  const rows: KeyValueRow[] = []

  if (upstreamHealths.length <= 1) {
    rows.push({
      key: 'API endpoint',
      value: `${new URL(config.apiUrl).origin} -> ${
        primaryHealth.ok
          ? ui.green(
              `OK (${primaryHealth.service ?? 'api'}, driver=${primaryHealth.telemetryDriver ?? 'unknown'})`
            )
          : ui.red(`FAIL (${primaryHealth.error ?? 'unreachable'})`)
      }`,
    })
    rows.push({
      key: 'Device key',
      value: config.deviceKey
        ? `configured ${ui.dim(`(${config.sources.deviceKey})`)}`
        : ui.yellow(
            'MISSING — run `toktaken setup` or `toktaken config set --device-key <key>`'
          ),
    })
  } else {
    rows.push({
      key: 'Upstreams',
      value: `${upstreamHealths.length} configured (${config.sources.upstreams})`,
    })
  }

  rows.push({
    key: 'Spool queue',
    value: `${pendingSpool} pending, ${deadLetters.totalFiles} dead-letter`,
    spacerBefore: true,
  })
  rows.push({
    key: 'Relay',
    value: formatRelayStatusBadge(relayPing),
  })

  writeOut(`${ui.kvRows(rows, { minKeyWidth: 13 })}\n`)

  if (upstreamHealths.length > 1) {
    for (const { upstream, health } of upstreamHealths) {
      const stateBadge = ui.badge(
        upstream.enabled ? 'ON' : 'OFF',
        upstream.enabled ? 'success' : 'muted'
      )
      const healthText = health.ok
        ? ui.green(`OK (${health.service ?? 'api'}, driver=${health.telemetryDriver ?? 'unknown'})`)
        : ui.red(`FAIL (${health.error ?? 'unreachable'})`)
      const keyText = upstream.deviceKey ? 'configured' : ui.yellow('MISSING')
      const pending = pendingByUpstream[upstream.name] ?? 0
      writeOut(
        `${ui.railLine(`  ${stateBadge} ${ui.bold(upstream.name.padEnd(12))} ${new URL(upstream.apiUrl).origin} · ${healthText} · key=${keyText} · pending=${pending}`)}\n`
      )
    }
  }

  writeOut(`${ui.railLine()}\n${ui.section('Dead-letter diagnostics')}\n`)
  renderDeadLetters(deadLetters, writeOut, ui)
  if (deadLetters.repairable) {
    writeOut(
      `${ui.note(['Run `toktaken doctor --repair` to re-queue repairable records.'], { padBottom: false })}\n`
    )
  }

  const outdatedStatuses = getOutdatedHarnessStatuses(statuses)
  writeOut(`${ui.railLine()}\n${ui.section('Harnesses')}\n`)
  const runtimeHealth = new Map<string, boolean>()
  for (const [idx, status] of statuses.entries()) {
    if (idx > 0) {
      writeOut(`${ui.railLine()}\n`)
    }
    const isOutdated = status.installed && Boolean(status.pluginUpdateAvailable)
    const version = status.installedPluginVersion ?? CLI_VERSION
    if (status.hookRuntime === 'managed' && !runtimeHealth.has(version)) {
      runtimeHealth.set(version, await runtimeWorks(runtimePath(paths.stateDir, version), version))
    }
    const broken = status.hookRuntime === 'managed' && !runtimeHealth.get(version)
    const needsRepair = broken || status.hookRuntime === 'npx-cache'
    let review: string | undefined
    if (status.installed && status.harness === 'codex') {
      const { CodexHarnessAdapter } = await import('@toktaken/harness-codex')
      const { codexReviewHint, readCodexHooks } = await import('./codex-approval.js')
      const adapter = registry.get(status.harness)
      if (adapter instanceof CodexHarnessAdapter) review = codexReviewHint(await readCodexHooks(adapter))
    }
    const badge = needsRepair
      ? ui.badge('REPAIR', 'warn')
      : isOutdated
        ? ui.badge('OUTDATED', 'warn')
        : review
          ? ui.badge('REVIEW', 'warn')
          : status.installed
            ? ui.badge('OK', 'success')
            : status.detected
              ? ui.badge('UNINSTALLED', 'warn')
              : ui.badge('ABSENT', 'muted')
    writeOut(`${ui.railLine(`${badge} ${ui.bold(status.harness)} ${ui.dim(`(${status.displayName})`)}`)}\n`)
    if (review) writeOut(`${ui.statusLine('warn', review, 4)}\n`)
    if (isOutdated) {
      writeOut(
        `${ui.railLine(`    ${ui.yellow('⚠')} ${ui.yellow(`plugin version mismatch (${formatPluginVersionTransition(status, 'en')}) — run \`toktaken update\``)}`, 6)}\n`
      )
    }
    if (status.hookRuntime) {
      const reason = status.hookRuntime === 'npx-cache'
        ? 'Hooks depend on temporary npx cache'
        : broken ? 'Managed CLI failed startup check' : `Managed CLI v${version} startup OK`
      const fix = needsRepair ? ` — run toktaken update ${status.harness}` : ''
      writeOut(`${ui.railLine(`    ${reason}${fix}`, 6)}\n`)
    }
  }
  if (outdatedStatuses.length > 0) {
    writeOut(`${ui.railLine()}\n${renderOutdatedPluginsCallout(outdatedStatuses, ui)}`)
  }

  if (!embedded) {
    writeOut(`${ui.footer()}\n`)
  }
}

function renderDeadLetters(
  report: DeadLetterReport,
  writeOut: (s: string) => void,
  ui: CliUi
): void {
  const line = (text: string) => writeOut(`${ui.railLine(text)}\n`)
  line(`${report.totalFiles} files · ${report.repairable} repairable · ${report.unrepairable} unrepairable`)
  const counts = new Map<string, number>()
  for (const item of report.items) {
    for (const category of item.categories) counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  for (const [name, count] of counts) line(`${name}=${count}`)

  for (const item of report.items) line(`${item.status.toUpperCase()} · ${item.categories.join(', ')}`)
}

/** Offline recovery has no health checks, relay interactions, or delivery side effects. */
export async function executeDeadLetterRepair(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (s: string) => void
  ui: CliUi
  upstream?: string
}): Promise<number> {
  const { paths, env, writeOut, ui, upstream } = options
  const { upstreams } = await loadReporterConfig({ paths, env })
  const report = await repairDeadLetters({ paths, upstreams, ...(upstream ? { upstream } : {}) })
  writeOut(`\n${ui.banner('Dead-letter repair')}\n${ui.railLine()}\n`)
  if (upstream) writeOut(`${ui.railLine(`Selected upstream ${upstream}`)}\n`)
  renderDeadLetters(report, writeOut, ui)
  const summary = `${report.repaired} repaired · ${report.skipped} skipped · ${report.unrepairable} unrepairable · ${report.failed} failed`
  writeOut(`${ui.railLine()}\n${ui.railLine(summary)}\n`)
  if (report.repaired) {
    writeOut(`${ui.note(['Run `toktaken flush` to deliver the recovered backlog.'])}\n`)
  } else {
    writeOut(`${ui.railLine()}\n`)
  }
  writeOut(`${ui.footer()}\n`)
  return report.failed ? 1 : 0
}

export async function executeSpoolFlush(options: {
  paths: ReporterPaths
  env: NodeJS.ProcessEnv
  writeOut: (s: string) => void
  ui: CliUi
  quiet?: boolean
  upstream?: string
  maxItems?: number
  fetchImpl?: typeof fetch
}): Promise<FlushSummary> {
  const { paths, env, writeOut, ui, quiet, upstream, maxItems, fetchImpl } = options
  const config = await loadReporterConfig({ paths, env })
  const logger = createReporterLogger({ logFile: paths.logFile, debug: config.debug })
  const spool = new DiskSpoolStore({
    spoolDir: paths.spoolDir,
    deadLetterDir: paths.deadLetterDir,
  })
  const reporter = new TelemetryReporter({
    config,
    spool,
    logger,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  const relayClient = new RelayClient({
    socketPath: paths.relaySocketPath,
    logger,
  })
  const flushResult = await relayClient.requestFlush({
    wait: true,
    ...(maxItems ? { maxItems } : {}),
    ...(upstream ? { upstream } : {}),
    fallback: { reporter },
  })
  const summary =
    flushResult.summary ??
    (await reporter.flush({
      ...(maxItems ? { maxItems } : {}),
      ...(upstream ? { upstream } : {}),
    }))

  if (!quiet) {
    writeOut(formatFlushSummary('Flushed spool', summary, ui))
  }
  return summary
}

export async function renderRelayStatus(options: {
  paths: ReporterPaths
  writeOut: (s: string) => void
  ui: CliUi
  asJson?: boolean
  embedded?: boolean
}): Promise<RelayPingResponse | null> {
  const { paths, writeOut, ui, asJson, embedded } = options
  const client = new RelayClient({ socketPath: paths.relaySocketPath })
  const ping = await client.ping()

  if (asJson) {
    writeOut(
      `${JSON.stringify(
        ping
          ? {
              running: true,
              pid: ping.pid,
              startedAt: ping.startedAt,
              upstreams: ping.upstreams,
              pendingRealtimeCount: ping.pendingRealtimeCount,
            }
          : {
              running: false,
            },
        null,
        2
      )}\n`
    )
    return ping
  }

  const title = '本机多路复用实时中继 (Relay)'
  writeOut(`${embedded ? ui.section(title) : `\n${ui.banner(title)}\n${ui.railLine()}`}\n`)
  const rows: KeyValueRow[] = [
    { key: 'Relay', value: formatRelayStatusBadge(ping) },
  ]
  if (ping) {
    rows.push({ key: 'Started', value: ping.startedAt })
    rows.push({ key: 'Queued RT', value: `${ping.pendingRealtimeCount} request(s)` })
  }
  writeOut(`${ui.kvRows(rows, { minKeyWidth: 9 })}\n`)
  if (!embedded) {
    writeOut(`${ui.footer()}\n`)
  }
  return ping
}

export async function stopRelayService(options: {
  paths: ReporterPaths
  writeOut: (s: string) => void
  ui: CliUi
  quiet?: boolean
  asJson?: boolean
}): Promise<boolean> {
  const { paths, writeOut, ui, quiet, asJson } = options
  const client = new RelayClient({ socketPath: paths.relaySocketPath })
  const stopped = await client.stop()

  if (asJson) {
    writeOut(`${JSON.stringify({ stopped }, null, 2)}\n`)
    return stopped
  }

  if (!quiet) {
    writeOut(
      stopped
        ? `${ui.statusLine('success', 'Stopped relay')}\n`
        : `${ui.statusLine('info', 'Relay is not running')}\n`
    )
  }
  return stopped
}

/** Stops an existing relay after a plugin change leaves no installed plugins. */
export async function stopRelayIfNoPluginsInstalled(options: {
  registry: HarnessRegistry
  paths: ReporterPaths
  targetDir?: string
}): Promise<boolean> {
  const statuses = await Promise.all(
    options.registry.listPlugins().map((adapter) =>
      adapter.getStatus(options.targetDir ? { targetDir: options.targetDir } : undefined)
    )
  )
  if (statuses.some((status) => status.installed)) return false
  return new RelayClient({ socketPath: options.paths.relaySocketPath }).stop()
}
