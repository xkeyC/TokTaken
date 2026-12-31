import crypto from 'node:crypto'
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_STALE_LOCK_MS = 15_000
const INITIAL_RETRY_DELAY_MS = 4
const MAX_RETRY_DELAY_MS = 40

interface LockMetadata {
  pid: number
  token: string
  createdAt: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function tryBreakStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath)
    const ageMs = Date.now() - info.mtimeMs
    let deadOwner = false
    if (ageMs >= 200) {
      try {
        const raw = await readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<LockMetadata>
        if (typeof parsed.pid === 'number' && isProcessDead(parsed.pid)) {
          deadOwner = true
        }
      } catch {
        // Incomplete or unreadable lock file; fall back to mtime staleness.
      }
    }
    if (!deadOwner && ageMs < staleMs) return false
    await unlink(lockPath).catch(() => undefined)
    return true
  } catch {
    return false
  }
}

/**
 * Cross-process exclusive lock backed by atomic `O_CREAT | O_EXCL` (`wx`) file creation.
 * Works identically on macOS, Linux, and Windows without native bindings.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`
  const deadline = Date.now() + timeoutMs
  let retryDelay = INITIAL_RETRY_DELAY_MS
  let acquired = false

  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        const meta: LockMetadata = { pid: process.pid, token, createdAt: Date.now() }
        await handle.writeFile(`${JSON.stringify(meta)}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      acquired = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
        continue
      }
      if (code !== 'EEXIST') throw error
      if (await tryBreakStaleLock(lockPath, staleMs)) continue
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockPath}`)
      }
      const jitter = Math.floor(Math.random() * retryDelay)
      await sleep(retryDelay + jitter)
      retryDelay = Math.min(MAX_RETRY_DELAY_MS, Math.ceil(retryDelay * 1.5))
    }
  }

  try {
    return await fn()
  } finally {
    // Only remove the lock file if it still carries our token.
    try {
      const raw = await readFile(lockPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<LockMetadata>
      if (parsed.token === token) {
        await unlink(lockPath).catch(() => undefined)
      }
    } catch {
      await unlink(lockPath).catch(() => undefined)
    }
  }
}
