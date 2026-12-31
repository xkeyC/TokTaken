import { isDocumentHidden } from '~/lib/realtime-ws'

export const REALTIME_WS_CLOSE_GRACE_MS = 5_000
export const REALTIME_WS_PING_INTERVAL_MS = 45_000
export const REALTIME_WS_PONG_TIMEOUT_MS = 10_000
export const REALTIME_WS_HIDDEN_IDLE_CLOSE_MS = 180_000
export const REALTIME_WS_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const

type TimerKind = 'grace' | 'hidden' | 'reconnect' | 'pong'

/**
 * Pure timer coordinator for the tab-singleton realtime WebSocket transport:
 * - 5s grace-close window on route transitions when active subscriptions hit 0
 * - 45s keep-alive ping while visible to prevent CDN idle drops
 * - 10s pong liveness timeout to detect half-open connections and recover via fallback/reconnect
 * - 3-minute hidden-tab idle close timer to eliminate background traffic
 * - Exponential backoff reconnect (1s -> 2s -> 4s -> 8s -> 15s)
 */
export class RealtimeWsScheduler {
  private reconnectAttempts = 0
  private readonly timers: Record<TimerKind, ReturnType<typeof setTimeout> | undefined> = {
    grace: undefined,
    hidden: undefined,
    reconnect: undefined,
    pong: undefined,
  }

  private pingTimer: ReturnType<typeof setInterval> | null = null

  get hasPendingReconnect(): boolean {
    return this.timers.reconnect !== undefined
  }

  resetBackoff(): void {
    this.reconnectAttempts = 0
  }

  scheduleGraceClose(onExpire: () => void): void {
    this.set('grace', REALTIME_WS_CLOSE_GRACE_MS, onExpire)
  }

  scheduleHiddenClose(onExpire: () => void): void {
    if (this.timers.hidden !== undefined) return
    this.set('hidden', REALTIME_WS_HIDDEN_IDLE_CLOSE_MS, () => {
      if (isDocumentHidden()) onExpire()
    })
  }

  scheduleReconnect(onReconnect: () => void): void {
    const idx = Math.min(this.reconnectAttempts++, REALTIME_WS_RECONNECT_DELAYS_MS.length - 1)
    const delay = REALTIME_WS_RECONNECT_DELAYS_MS[idx] ?? 15_000
    this.set('reconnect', delay, () => {
      if (!isDocumentHidden()) onReconnect()
    })
  }

  schedulePongTimeout(onTimeout: () => void): void {
    this.set('pong', REALTIME_WS_PONG_TIMEOUT_MS, () => {
      if (!isDocumentHidden()) onTimeout()
    })
  }

  clearPongTimeout(): void {
    this.clear('pong')
  }

  resetPing(onPing: () => void): void {
    this.stopPing()
    this.pingTimer = setInterval(() => {
      if (!isDocumentHidden()) onPing()
    }, REALTIME_WS_PING_INTERVAL_MS)
  }

  stopPing(): void {
    this.clear('pong')
    if (!this.pingTimer) return
    clearInterval(this.pingTimer)
    this.pingTimer = null
  }

  clear(kind: TimerKind): void {
    const handle = this.timers[kind]
    if (handle === undefined) return
    clearTimeout(handle)
    this.timers[kind] = undefined
  }

  private set(kind: TimerKind, delayMs: number, fn: () => void): void {
    this.clear(kind)
    this.timers[kind] = setTimeout(() => {
      this.timers[kind] = undefined
      fn()
    }, delayMs)
  }
}
