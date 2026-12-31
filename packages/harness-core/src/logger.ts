import { appendFileSync, mkdirSync, statSync, renameSync } from 'node:fs'
import path from 'node:path'
import type { ReporterLogger } from './types.js'

const MAX_LOG_BYTES = 2 * 1024 * 1024

export interface CreateLoggerOptions {
  logFile?: string
  debug?: boolean
  stderr?: boolean
}

/**
 * Fail-open logger that writes JSONL entries to disk (and optionally stderr).
 * NEVER writes to stdout so hook JSON contracts remain strictly clean.
 */
export function createReporterLogger(options: CreateLoggerOptions = {}): ReporterLogger {
  const debugEnabled = Boolean(options.debug)
  const writeStderr = Boolean(options.stderr)
  const logFile = options.logFile

  let dirReady = false

  function emit(
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    meta?: Record<string, unknown>
  ) {
    if (level === 'debug' && !debugEnabled) {
      return
    }

    // Messages are static event names. Never serialize source identifiers, paths,
    // upstream responses or exception text, even when debug logging is enabled.
    const safe = Object.entries(meta ?? {}).filter(
      ([name, value]) =>
        (typeof value === 'number' &&
          [
            'queued',
            'rejected',
            'persisted',
            'status',
            'count',
            'attempts',
            'durationMs',
            'timeoutMs',
            'delayMs',
          ].includes(name)) ||
        (name === 'reason' &&
          ['invalid_id', 'id_too_long', 'invalid_key'].includes(String(value))) ||
        (name === 'code' && value === 'E_CLIENT_UPGRADE_REQUIRED')
    )
    meta = safe.length ? Object.fromEntries(safe) : undefined
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      message,
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
    })

    if (writeStderr) {
      try {
        process.stderr.write(
          `[toktaken:${level}] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`
        )
      } catch {
        // Ignore broken pipe on stderr.
      }
    }

    if (!logFile) return

    try {
      if (!dirReady) {
        mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
        dirReady = true
      }
      rotateIfNeeded(logFile)
      appendFileSync(logFile, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Logging must never break hook execution.
    }
  }

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  }
}

function rotateIfNeeded(logFile: string): void {
  try {
    const info = statSync(logFile)
    if (info.size >= MAX_LOG_BYTES) {
      renameSync(logFile, `${logFile}.1`)
    }
  } catch {
    // File does not exist yet or cannot be rotated; ignore.
  }
}
