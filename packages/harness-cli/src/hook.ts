import type { CliRunOptions } from './cli.js'
import { isSyncOnlyTarget, loadAdapter } from './adapter-loader.js'
import { parseSimpleFlags, resolveDefaultCliEntryPath } from './arguments.js'

/** No UI, registry barrel, relay server or WebSocket dependency on the hook path. */
export async function runHook(options: CliRunOptions): Promise<number> {
  const parsed = parseSimpleFlags(options.argv.slice(1))
  const harnessId = parsed.positionals[0]
  const event = parsed.positionals[1] ?? 'Stop'
  const syncMode = Boolean(parsed.flags.sync)
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk))
  let stdoutPayload: Record<string, unknown> = {}
  let logger: import('@toktaken/harness-core').ReporterLogger | undefined
  try {
    if (!harnessId || (!options.registry && isSyncOnlyTarget(harnessId))) {
      writeOut('{}\n')
      return 0
    }
    const adapter = options.registry
      ? options.registry.get(harnessId)
      : await loadAdapter(harnessId)
    if (!adapter || adapter.syncOnly) {
      writeOut('{}\n')
      return 0
    }
    stdoutPayload = adapter.defaultHookStdout ?? {}
    const {
      createReporterLogger,
      DiskSpoolStore,
      FileCursorStore,
      FileRealtimeCursorStore,
      loadReporterConfig,
      RelayClient,
      prepareRealtime,
      resolveReporterPaths,
      sanitizedTurnIdentity,
      TelemetryReporter,
    } = await import('@toktaken/harness-core/hook')
    const { env = process.env, fetchImpl, stdinText: stdinOverride } = options
    const paths = options.paths ?? resolveReporterPaths({ env })
    const cliEntryPath = options.cliEntryPath ?? resolveDefaultCliEntryPath()
    const config = await loadReporterConfig({ paths, env })
    logger = createReporterLogger({ logFile: paths.logFile, debug: config.debug })
    const rawStdin = stdinOverride ?? (await readAllStdin())
    const cursorStore = new FileCursorStore(paths.cursorDir, { configDir: paths.configDir })
    const realtimeCursorStore = new FileRealtimeCursorStore(paths.realtimeCursorDir, { configDir: paths.configDir })
    const hookOutput = await adapter.handleHook({
      event,
      rawStdin,
      cliCommand: { nodePath: process.execPath, cliEntryPath },
      config,
      cursorStore,
      realtimeCursorStore,
      logger,
      now: new Date(),
    })

    stdoutPayload = hookOutput.stdoutJson

    if (!config.disabled) {
      const relayClient = new RelayClient({
        socketPath: paths.relaySocketPath,
        logger,
      })
      const spawnSpec = !fetchImpl ? { nodePath: process.execPath, cliEntryPath, env } : undefined

      // Empty reads may still advance over non-usage lines. Retry rejected pulses from the old offset.
      const accepted = await relayClient.sendRealtime(await prepareRealtime(config, hookOutput.realtime ?? [], logger), spawnSpec)
      if (
        accepted &&
        hookOutput.realtimeCursorUpdates &&
        hookOutput.realtimeCursorUpdates.length > 0
      ) {
        await realtimeCursorStore.setMany(adapter.id, hookOutput.realtimeCursorUpdates)
      }

      if (hookOutput.turns.length > 0) {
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
        const { queued, persistedTurnKeys } = await reporter.enqueueTurnsDetailed(hookOutput.turns)
        if (queued > 0 && hookOutput.cursorUpdates && hookOutput.cursorUpdates.length > 0) {
          const failedSessions = new Set<string>()
          const persistedSessions = new Set<string>()
          for (const turn of hookOutput.turns) {
            const id = sanitizedTurnIdentity(turn)
            const turnKey = JSON.stringify([id.harness, id.sessionId, id.turnId])
            if (persistedTurnKeys.has(turnKey)) {
              persistedSessions.add(turn.sessionId)
              persistedSessions.add(id.sessionId)
            } else {
              failedSessions.add(turn.sessionId)
              failedSessions.add(id.sessionId)
            }
          }
          const readyCursors = hookOutput.cursorUpdates.filter((cursor) => {
            const parent = cursor.sessionId.split(/:(?:agent|subagent|source):/, 1)[0]!
            if (failedSessions.has(cursor.sessionId) || failedSessions.has(parent)) return false
            return persistedSessions.has(cursor.sessionId) || persistedSessions.has(parent)
          })
          if (readyCursors.length > 0) {
            await cursorStore.setSessions(adapter.id, readyCursors)
          }
        }

        if (queued > 0) {
          logger.info('Enqueued telemetry turns from lifecycle hook', {
            harness: adapter.id,
            event,
            queued,
            upstreams: reporter.getEnabledUpstreams().map((u) => u.name),
          })
          await relayClient.requestFlush(
            {
              wait: syncMode,
              fallback: {
                reporter,
                nodePath: process.execPath,
                cliEntryPath,
              },
            },
            spawnSpec
          )
        }
      }
    }
  } catch (error) {
    // Hooks MUST fail open and never break the host coding agent.
    logger?.error('Unhandled error in hook execution (failed open)', {
      harnessId,
      event,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  writeOut(`${JSON.stringify(stdoutPayload)}\n`)
  return 0
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return ''
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
