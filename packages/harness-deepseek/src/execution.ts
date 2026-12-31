import { elapsedMs, TurnActivity } from '@toktaken/harness-core'
import { isTelemetryTiming } from '@toktaken/shared'

export interface ExecutionData {
  id?: string
  callId?: string
  name?: string
  message?: { toolCallId?: string }
  retryId?: string
  delayMs?: number
  owner?: string
  startedAt?: number
  finishedAt?: number
  toolCall?: { rootCallId?: string }
}

/** Per-turn v4 correlations. Never carry an open retry or approval to the next prompt. */
export class Execution {
  readonly activity = new TurnActivity()
  private readonly approvals = new Map<string, string | undefined>()
  private readonly retries = new Map<string, { start: number; delay: number | undefined }>()

  observe(type: string, at: number, data: ExecutionData, turnStart: number, owner: string) {
    const { activity } = this
    switch (type) {
      case 'tool/call':
        if (data.callId) {
          const human = data.name === 'ask_user_question' || data.name === 'exit_plan_mode'
          activity.startTool(data.callId, at, human)
        }
        break
      case 'tool/result':
        if (data.message?.toolCallId) activity.endTool(data.message.toolCallId, at)
        break
      case 'approval/asked':
        if (data.id) this.approvals.set(data.id, data.callId)
        activity.pause(at, data.callId)
        break
      case 'approval/decided': {
        if (!data.id || !this.approvals.has(data.id)) {
          activity.markIncomplete()
          break
        }
        const branch = this.approvals.get(data.id)
        this.approvals.delete(data.id)
        if (![...this.approvals.values()].includes(branch)) activity.resume(at, branch)
        break
      }
      case 'llm/retry':
        if (data.retryId) this.retries.set(data.retryId, { start: at, delay: data.delayMs })
        break
      case 'llm/retry-started': {
        const retry = data.retryId && this.retries.get(data.retryId)
        if (!retry || !data.retryId) {
          activity.markIncomplete()
          break
        }
        this.retries.delete(data.retryId)
        const elapsed = elapsedMs(retry.start, at)
        // DSH schedules fractional milliseconds. A delayed wakeup proves only
        // the scheduled wait, not the rest of a possible system suspension.
        const delay = retry.delay === undefined ? elapsed : Math.ceil(retry.delay)
        if (elapsed && isTelemetryTiming(delay)) {
          activity.work(retry.start, retry.start + Math.min(elapsed, delay), 'retry')
        } else activity.markIncomplete()
        break
      }
      case 'job/settled':
        // Owned jobs can keep working after the launching tool returns.
        if (
          data.owner === owner &&
          data.startedAt !== undefined &&
          data.startedAt >= turnStart &&
          data.finishedAt !== undefined &&
          data.finishedAt <= at
        ) {
          activity.work(data.startedAt, data.finishedAt, data.toolCall?.rootCallId)
        }
        break
    }
  }

  duration(start: number, end: number) {
    if (this.approvals.size || this.retries.size) this.activity.markIncomplete()
    return this.activity.duration(start, end)
  }
}
