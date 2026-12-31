import { setTimeout as wait } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import type { TelemetryTurnIngestInput } from '@toktaken/shared'
import { E_CLIENT_UPGRADE_REQUIRED, isWireId, type WireId } from '@toktaken/shared'
import {
  IngestHttpError,
  TokTakenIngestClient,
  TURN_BATCH_BODY_BYTES,
  validateBatchAck,
  validateTurnAck,
  type TokTakenTransportClient,
} from './client.js'
import { DEFAULT_UPSTREAM_NAME, normalizeUpstreamName, validLocalId, validMode } from './config.js'
import { sanitizedTurnIdentity } from './normalizer.js'
import { transformTurnToV2, upstreamMaskKey } from './wire.js'
import { ProjectLabelStore } from './project-label-store.js'
import { DiskSpoolStore, isPendingForUpstream } from './spool.js'
import type {
  FlushProgress,
  FlushSummary,
  ReporterLogger,
  ReportTurnResult,
  ResolvedReporterConfig,
  ResolvedUpstreamConfig,
  SpoolEntry,
  SpoolTargetDelivery,
  UpstreamFlushSummary,
} from './types.js'

const MAX_RETRY_ATTEMPTS = 20
const BATCH_FLUSH_SIZE = 50
const MAX_BATCH_PROBES = 20
const MAX_UPSTREAM_PROBES = 64
const MAX_CONSECUTIVE_500S = 5

interface UpstreamRun {
  healthy: boolean
  paused: boolean
  singleOnly: boolean
  awaitingProbe: boolean
  lastError?: string
  probesLeft: number
  held: Set<string>
}

/** Shared only across the staging chunks of one sync invocation. */
export class FlushRun {
  private readonly upstreams = new Map<string, UpstreamRun>()

  state(name: string): UpstreamRun {
    let state = this.upstreams.get(name)
    if (!state) {
      state = {
        healthy: false,
        paused: false,
        singleOnly: false,
        awaitingProbe: false,
        probesLeft: MAX_UPSTREAM_PROBES,
        held: new Set(),
      }
      this.upstreams.set(name, state)
    }
    return state
  }
}

/** Bound UTF-8 JSON for {turns:[...]}, keeping a single oversized turn intact. */
function* splitByBodySize(items: PreparedFlushItem[]): Generator<PreparedFlushItem[]> {
  const overhead = Buffer.byteLength('{"turns":[]}')
  let bytes = overhead
  let batch: PreparedFlushItem[] = []
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item.entry.payload))
    if (batch.length && bytes + 1 + size > TURN_BATCH_BODY_BYTES) {
      yield batch
      batch = []
      bytes = overhead
    }
    bytes += size + (batch.length ? 1 : 0)
    batch.push(item)
  }
  if (batch.length) yield batch
}

interface PreparedFlushItem {
  entry: SpoolEntry
  deliveries: Record<string, SpoolTargetDelivery>
  mutated: boolean
}

function selectSample(items: PreparedFlushItem[], name: string): PreparedFlushItem {
  return items.reduce((best, item) => {
    const a = best.deliveries[name]!.lastAttemptAt ?? ''
    const b = item.deliveries[name]!.lastAttemptAt ?? ''
    return b <= a ? item : best
  })
}

export interface TelemetryReporterOptions {
  config: ResolvedReporterConfig
  spool: DiskSpoolStore
  logger: ReporterLogger
  /** Legacy single-upstream client override (bound to the primary upstream). */
  client?: TokTakenTransportClient
  /** Optional per-upstream client map keyed by upstream name. */
  clients?: Record<string, TokTakenTransportClient>
  /** Optional custom fetch implementation used when constructing upstream clients. */
  fetchImpl?: typeof fetch
}

export interface EnqueueTurnsOptions {
  /** Join ACKs drained before source discovery without rehashing or persisting raw IDs. */
  onPrepared?: (
    source: TelemetryTurnIngestInput,
    payload: TelemetryTurnIngestInput,
    target: string
  ) => boolean
  onPersisted?: (entry: SpoolEntry) => void
  /** Restrict enqueued turns to specific upstream name(s) instead of all enabled upstreams. */
  targetUpstreams?: readonly string[]
  /** Optional progress callback invoked while staging turns into the local spool. */
  onProgress?: (progress: { completed: number; total: number; remaining: number }) => void
}

export interface FlushOptions {
  historical?: boolean
  /** Drain labels once at the end of a multi-chunk sync. */
  deferLabels?: boolean
  run?: FlushRun
  /** Final per-target disposition after persistence, including confirmations from earlier runs. */
  onDelivery?: (
    turn: TelemetryTurnIngestInput,
    deliveries: Readonly<Record<string, SpoolTargetDelivery>>
  ) => void
  maxItems?: number
  /** Optionally flush only a single named upstream. */
  upstream?: string
  /** Optionally flush a specific subset of named upstreams in parallel. */
  upstreams?: readonly string[]
  /** Optional progress callback invoked before and after each upload batch. */
  onProgress?: (progress: FlushProgress) => void
}

/**
 * Coordinates turn sanitization, local spool buffering, multi-upstream fan-out
 * HTTP ingestion with per-upstream failure isolation, and non-blocking background flush.
 */
export class TelemetryReporter {
  private readonly config: ResolvedReporterConfig
  private readonly spool: DiskSpoolStore
  private readonly logger: ReporterLogger
  private readonly allUpstreams: ResolvedUpstreamConfig[]
  private readonly clientByUpstream: Map<string, TokTakenTransportClient>
  private readonly projectLabelStore: ProjectLabelStore

  constructor(options: TelemetryReporterOptions) {
    this.config = options.config
    this.spool = options.spool
    this.logger = options.logger
    this.allUpstreams = resolveConfiguredUpstreams(options.config)
    this.clientByUpstream = new Map()
    this.projectLabelStore = new ProjectLabelStore(options.spool.stateDirectory())

    const primaryName =
      this.allUpstreams.find((u) => u.primary)?.name ??
      this.allUpstreams[0]?.name ??
      DEFAULT_UPSTREAM_NAME

    for (const upstream of this.allUpstreams) {
      const injected =
        options.clients?.[upstream.name] ??
        (options.client && (this.allUpstreams.length === 1 || upstream.name === primaryName)
          ? options.client
          : undefined)

      this.clientByUpstream.set(
        upstream.name,
        injected ??
          new TokTakenIngestClient({
            apiUrl: upstream.apiUrl,
            deviceKey: upstream.deviceKey,
            timeoutMs: upstream.timeoutMs,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          })
      )
    }
  }

  getEnabledUpstreams(): ResolvedUpstreamConfig[] {
    return this.allUpstreams.filter((u) => u.enabled)
  }

  /**
   * Resolves and validates explicit target upstream names (or returns all enabled
   * upstreams when omitted). Throws if any requested upstream is invalid, unknown,
   * or disabled.
   */
  getTargetUpstreams(explicit?: readonly string[]): ResolvedUpstreamConfig[] {
    if (!explicit || explicit.length === 0) {
      return this.getEnabledUpstreams()
    }
    const seen = new Set<string>()
    const resolved: ResolvedUpstreamConfig[] = []
    for (const raw of explicit) {
      const name = normalizeUpstreamName(raw)
      if (!name) {
        throw new Error(`Invalid upstream name "${raw}".`)
      }
      const found = this.allUpstreams.find((u) => u.name === name)
      if (!found) {
        const known = this.allUpstreams.map((u) => u.name).join(', ')
        throw new Error(`Unknown upstream "${name}". Configured upstreams: ${known || '(none)'}`)
      }
      if (!found.enabled) {
        throw new Error(
          `Upstream "${name}" is disabled. Run \`toktaken upstream enable ${name}\` first.`
        )
      }
      if (!seen.has(found.name)) {
        seen.add(found.name)
        resolved.push(found)
      }
    }
    return resolved
  }

  async enqueueTurnsDetailed(
    turns: readonly TelemetryTurnIngestInput[],
    options: EnqueueTurnsOptions = {}
  ): Promise<{ queued: number; rejected: number; persistedTurnKeys: Set<string> }> {
    const persistedTurnKeys = new Set<string>()
    if (this.config.disabled || turns.length === 0) {
      return { queued: 0, rejected: 0, persistedTurnKeys }
    }

    const targets = this.resolveTargetUpstreamNames(options.targetUpstreams)
    if (targets.length === 0) {
      return { queued: 0, rejected: 0, persistedTurnKeys }
    }

    const total = turns.length
    options.onProgress?.({ completed: 0, total, remaining: total })

    const validTurns = turns.filter((turn) => turn.requests?.length)

    if (validTurns.length === 0) {
      options.onProgress?.({ completed: total, total, remaining: 0 })
      return { queued: 0, rejected: 0, persistedTurnKeys }
    }

    const skippedCount = total - validTurns.length
    let rejected = 0
    const persistedSources = new Map<string, Set<string>>()
    const queuedSources = new Set<string>()
    for (const upstream of this.allUpstreams.filter((item) => targets.includes(item.name))) {
      if (!validMode(upstream.projectNameMode) || !validLocalId(upstream.localId)) {
        rejected += validTurns.length
        this.logger.error('Telemetry paused because the project-name mode is invalid', {
          upstream: upstream.name,
        })
        continue
      }
      let key: Uint8Array
      try {
        key = await upstreamMaskKey(upstream)
      } catch {
        rejected += validTurns.length
        this.logger.error('Telemetry paused because the local privacy key is unavailable', {
          upstream: upstream.name,
        })
        continue
      }
      const transformed: TelemetryTurnIngestInput[] = []
      const sourceByWire = new Map<string, TelemetryTurnIngestInput>()
      const desiredLabels = new Map<WireId, string | null>()
      for (const turn of validTurns) {
        const result = transformTurnToV2(turn, key, upstream.projectNameMode, (reason) =>
          this.logger.warn('Dropped request', { reason })
        )
        if (!result.ok) {
          rejected += 1
          this.logger.warn('Dropped telemetry item during local identity conversion', {
            reason: result.reason,
            upstream: upstream.name,
          })
          continue
        }
        if (options.onPrepared?.(turn, result.payload, upstream.name) === false) continue
        transformed.push(result.payload)
        sourceByWire.set(wireTurnKey(result.payload), turn)
        if (isWireId(result.payload.projectId)) {
          desiredLabels.set(result.payload.projectId, result.projectLabel ?? null)
        }
      }
      const persisted = await this.spool.enqueueBatch(transformed, {
        upstreamId: upstream.localId,
        targetUpstreams: [upstream.name],
        onRejected: () => {
          rejected += 1
        },
      })
      if (desiredLabels.size) {
        await this.projectLabelStore
          .stage(upstream, desiredLabels)
          .catch(() => this.logger.warn('Could not stage project labels'))
      }
      for (const entry of persisted) {
        const source = sourceByWire.get(wireTurnKey(entry.payload))
        if (!source) continue
        const raw = sanitizedTurnIdentity(source)
        const keyForRaw = JSON.stringify(raw)
        const sourceKey = JSON.stringify([raw.harness, raw.sessionId, raw.turnId])
        const saved = persistedSources.get(sourceKey) ?? new Set<string>()
        saved.add(upstream.name)
        persistedSources.set(sourceKey, saved)
        queuedSources.add(keyForRaw)
        options.onPersisted?.(entry)
      }
    }
    for (const [key, saved] of persistedSources)
      if (saved.size === targets.length) persistedTurnKeys.add(key)
    const completed = Math.min(total, skippedCount + queuedSources.size)
    options.onProgress?.({ completed, total, remaining: total - completed })

    if (rejected > 0) {
      this.logger.warn('Rejected new turns without advancing session cursors', {
        rejected,
        persisted: queuedSources.size,
      })
    }

    return { queued: queuedSources.size, rejected, persistedTurnKeys }
  }

  async enqueueTurns(
    turns: readonly TelemetryTurnIngestInput[],
    options: EnqueueTurnsOptions = {}
  ): Promise<number> {
    const { queued } = await this.enqueueTurnsDetailed(turns, options)
    return queued
  }

  async reportTurnSync(turn: TelemetryTurnIngestInput): Promise<ReportTurnResult> {
    const targets = this.getEnabledUpstreams()
    if (this.config.disabled || !turn.requests?.length || !targets.length) {
      return { status: 'skipped', turnId: turn.turnId }
    }

    const entries: SpoolEntry[] = []
    const { queued, rejected } = await this.enqueueTurnsDetailed([turn], {
      onPersisted: (entry) => entries.push(entry),
    })
    if (!queued) return { status: 'skipped', turnId: turn.turnId }
    const run = new FlushRun()
    const summary = await this.flushEntries(entries, targets, { run })
    const error = targets.map((u) => run.state(u.name).lastError).find(Boolean)
    const status =
      summary.deferred || rejected
        ? 'spooled'
        : summary.dropped
          ? 'skipped'
          : summary.sent
            ? 'sent'
            : 'duplicate'
    return { status, turnId: sanitizedTurnIdentity(turn).turnId, ...(error ? { error } : {}) }
  }

  async flushProjectLabels(targets = this.getEnabledUpstreams()) {
    if (this.config.disabled) return
    await Promise.all(
      targets.map(async (upstream) => {
        if (!validLocalId(upstream.localId) || !validMode(upstream.projectNameMode)) return
        if (!upstream.enabled) return
        try {
          if (
            (await this.spool.upgradeRequired(upstream.localId)) ||
            (await this.spool.isRateLimited(labelChannel(upstream.localId)))
          )
            return
          await this.projectLabelStore.flush(upstream, this.clientByUpstream.get(upstream.name)!)
        } catch (error) {
          if (isUpgradeError(error))
            await this.pause(new FlushRun().state(upstream.name), upstream.name, error)
          else {
            // Labels are throttled separately from history, so a clear is never held back by a backfill.
            if (error instanceof IngestHttpError && error.status === 429)
              await this.spool.deferUpstream(
                labelChannel(upstream.localId),
                error.retryAfterMs ?? 1000
              )
            this.logger.warn('Project label registration deferred')
          }
        }
      })
    )
  }

  async flush(options: FlushOptions = {}): Promise<FlushSummary> {
    return this.flushEntries(this.spool.entries(), this.resolveFlushUpstreams(options), options)
  }

  private async flushEntries(
    entries: AsyncIterable<SpoolEntry> | SpoolEntry[],
    targets: ResolvedUpstreamConfig[],
    options: FlushOptions
  ): Promise<FlushSummary> {
    const run = options.run ?? new FlushRun()
    const configured = new Set(this.allUpstreams.map((u) => u.name))
    const stats = targets.map(({ name, apiUrl }): UpstreamFlushSummary => ({
      name,
      apiUrl: new URL(apiUrl).origin,
      sent: 0,
      duplicates: 0,
      deferred: 0,
      dropped: 0,
      remaining: 0,
    }))
    const totals = () =>
      stats.reduce(
        (sum, s) => ({
          sent: sum.sent + s.sent,
          duplicates: sum.duplicates + s.duplicates,
          deferred: sum.deferred + s.deferred,
          dropped: sum.dropped + s.dropped,
        }),
        { sent: 0, duplicates: 0, deferred: 0, dropped: 0 }
      )
    let processed = 0
    for await (const items of this.preparePages(entries, targets, options, run, configured)) {
      const progress = (completed: number) =>
        options.onProgress?.({
          completed: processed + completed,
          total: processed + items.length,
          remaining: items.length - completed,
          ...totals(),
        })

      if (!processed) {
        progress(0)
        await Promise.all(
          stats.map(async ({ name }) => {
            const upstream = targets.find((u) => u.name === name)!
            const state = run.state(name)
            if (!validMode(upstream.projectNameMode) || !upstream.localId) {
              state.paused = true
              state.lastError = 'E_INVALID_PROJECT_NAME_MODE'
            } else if (await this.spool.upgradeRequired(upstream.localId)) {
              state.paused = true
              state.lastError = E_CLIENT_UPGRADE_REQUIRED
            } else {
              const delay = await this.spool.remainingDelay(upstream.localId)
              if (delay && options.historical && !state.paused) await wait(delay)
              else if (delay) state.paused = true
            }
          })
        )
      }
      for (let offset = 0; offset < items.length; offset += BATCH_FLUSH_SIZE) {
        const end = Math.min(offset + BATCH_FLUSH_SIZE, items.length)
        const chunk = items.slice(offset, end)
        await Promise.all(
          stats.map(async (summary) => {
            const name = summary.name
            const state = run.state(name)
            const id = targets.find((u) => u.name === name)!.localId
            const due = (item: PreparedFlushItem) =>
              item.entry.upstreamId === id &&
              item.deliveries[name]?.status === 'pending' &&
              !state.held.has(item.entry.id)
            const client = this.clientByUpstream.get(name)!
            const pending = chunk.filter(due)
            const batches = [...splitByBodySize(pending)]
            for (const [index, batch] of batches.entries()) {
              if (state.paused) break
              const remaining = batch.filter(due)
              if (!remaining.length) continue
              // A first 500 gets just one independent health check. Prefer an item
              // outside the rejected batch, even when that item is in the next chunk.
              const probe = () => {
                const next = batches[index + 1]?.find(due)
                if (next) return next
                for (let i = end; i < items.length; i++) {
                  if (due(items[i]!)) return items[i]
                }
                return undefined
              }
              await this.deliverBatch(remaining, client, summary, state, probe, options.historical)
            }
            summary.deferred += pending.filter(
              (item) => item.deliveries[name]?.status === 'pending'
            ).length
          })
        )

        for (const item of chunk) {
          if (!hasActivePendingDelivery(item.deliveries, configured)) {
            await this.spool.remove(item.entry.id)
          } else if (item.mutated) {
            await this.spool.updateEntry(item.entry)
          }
          options.onDelivery?.(item.entry.payload, item.deliveries)
        }
        progress(end)
      }

      processed += items.length
    }

    if (!options.deferLabels) await this.flushProjectLabels(targets)
    const pending = await this.spool.countPendingByUpstream(targets.map((u) => u.name))
    for (const summary of stats) {
      summary.remaining = pending[summary.name] ?? 0
      const target = targets.find((u) => u.name === summary.name)!
      if (!validMode(target.projectNameMode)) summary.pauseReason = 'E_INVALID_PROJECT_NAME_MODE'
      else if (target.localId && (await this.spool.upgradeRequired(target.localId)))
        summary.pauseReason = E_CLIENT_UPGRADE_REQUIRED
    }
    return { ...totals(), remaining: await this.spool.count(), upstreams: stats }
  }

  /** Bound decoded spool payloads. Keep multiple HTTP batches together so
   * bootstrap probes can use a different batch without buffering the backlog. */
  private async *preparePages(
    entries: AsyncIterable<SpoolEntry> | SpoolEntry[],
    targets: ResolvedUpstreamConfig[],
    options: FlushOptions,
    run: FlushRun,
    configured: Set<string>
  ): AsyncGenerator<PreparedFlushItem[]> {
    const items: PreparedFlushItem[] = []
    if (this.config.disabled || !targets.length) return
    let total = 0
    for await (const entry of entries) {
      if (total >= (options.maxItems ?? Infinity)) break
      if (
        !targets.some(
          (u) =>
            entry.upstreamId === u.localId &&
            isPendingForUpstream(entry, u.name) &&
            !run.state(u.name).held.has(entry.id)
        )
      ) {
        if (entry.deliveries) {
          if (!hasActivePendingDelivery(entry.deliveries, configured))
            await this.spool.remove(entry.id)
          // A previous run may already have confirmed every selected target.
          options.onDelivery?.(entry.payload, entry.deliveries)
        }
        continue
      }
      if (!entry.deliveries) continue
      items.push({ entry, deliveries: entry.deliveries, mutated: false })
      total++
      if (items.length === BATCH_FLUSH_SIZE * 4) {
        yield items.splice(0)
      }
    }
    if (items.length) yield items
  }

  /**
   * Spawns a detached background `toktaken flush` process so synchronous harness hooks
   * return immediately without blocking the user's coding agent.
   */
  spawnDetachedFlush(nodePath: string, cliEntryPath: string): void {
    if (this.config.disabled) return
    try {
      const child = spawn(nodePath, [cliEntryPath, 'flush', '--quiet'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      })
      child.unref()
    } catch (error) {
      this.logger.warn('Failed to spawn detached background flush', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Only a fully validated response may change delivery state. This also guards
   * custom transports supplied by hooks and relay integrations.
   */
  private async send(
    items: PreparedFlushItem[],
    client: TokTakenTransportClient,
    stats: UpstreamFlushSummary,
    state: UpstreamRun
  ): Promise<void> {
    const turns = items.map((item) => item.entry.payload)
    const results =
      turns.length === 1
        ? [validateTurnAck(turns[0]!, await client.ingestTurn(turns[0]!))]
        : validateBatchAck(turns, await client.ingestTurnsBatch!(turns)).results

    state.healthy = true
    state.awaitingProbe = false
    const lastAttemptAt = new Date().toISOString()
    for (const [index, item] of items.entries()) {
      const duplicate = results[index]!.duplicate
      item.deliveries[stats.name] = {
        status: duplicate ? 'duplicate' : 'sent',
        attempts: item.deliveries[stats.name]!.attempts,
        lastAttemptAt,
      }
      item.mutated = true
      if (duplicate) stats.duplicates++
      else stats.sent++
    }
  }

  private async pause(state: UpstreamRun, name: string, error: unknown): Promise<void> {
    state.paused = true
    state.lastError = error instanceof IngestHttpError ? error.code : 'E_UPSTREAM_UNAVAILABLE'
    const id = this.allUpstreams.find((u) => u.name === name)?.localId
    if (id && isUpgradeError(error)) {
      await this.spool.requireUpgrade(id)
      this.logger.error('Upgrade TokTaken before resuming telemetry', {
        upstream: name,
        code: E_CLIENT_UPGRADE_REQUIRED,
      })
    } else if (id && error instanceof IngestHttpError && error.status === 429) {
      await this.spool.deferUpstream(id, error.retryAfterMs ?? 1000)
    }
    this.logger.warn('Paused spool delivery for upstream', {
      upstream: name,
      ...(error instanceof IngestHttpError ? { code: error.code, status: error.status } : {}),
      ...(error instanceof IngestHttpError && error.code === E_CLIENT_UPGRADE_REQUIRED
        ? { action: 'Upgrade the TokTaken client before resuming telemetry.' }
        : {}),
    })
  }

  private async rejectItem(
    item: PreparedFlushItem,
    error: IngestHttpError,
    stats: UpstreamFlushSummary,
    state: UpstreamRun
  ): Promise<void> {
    const name = stats.name
    const { entry, deliveries } = item
    const oversized = error.status === 413
    const attempts = deliveries[name]!.attempts + (oversized ? 0 : 1)
    const drop = !oversized && (error.status !== 500 || attempts >= MAX_RETRY_ATTEMPTS)
    const reason = ['E_VALIDATION_ERROR', 'E_VALIDATION_FAILURE'].includes(error.code)
      ? error.code
      : `HTTP_${error.status}`
    state.lastError = reason
    entry.attempts = Math.max(entry.attempts, attempts)
    entry.lastAttemptAt = new Date().toISOString()
    entry.lastError = reason
    deliveries[name] = {
      status: drop ? 'dropped' : 'pending',
      attempts,
      lastAttemptAt: entry.lastAttemptAt,
      lastError: reason,
    }
    item.mutated = true
    if (drop) {
      await this.spool.writeDeadLetterForUpstream(entry, name, reason, this.allUpstreams.length > 1)
      stats.dropped++
      this.logger.error('Moved rejected turn to dead-letter', {
        upstream: name,
        spoolId: entry.id,
        reason,
      })
    } else {
      state.held.add(entry.id)
      this.logger.warn('Kept rejected turn in spool', { upstream: name, spoolId: entry.id, reason })
    }
  }

  private async deliverBatch(
    batch: PreparedFlushItem[],
    client: TokTakenTransportClient,
    stats: UpstreamFlushSummary,
    state: UpstreamRun,
    otherSample: () => PreparedFlushItem | undefined,
    historical = false
  ): Promise<void> {
    // Breadth-first splitting checks both sides before descending further. A
    // failing site therefore stops quickly even after an earlier healthy batch.
    const queue = [batch]
    let throttles = 0
    let probes = 0
    let consecutive500s = 0
    let confirmedSibling = false
    const suspects: [PreparedFlushItem, IngestHttpError][] = []
    while (queue.length && !state.paused) {
      const items = queue.shift()!
      if (items.length > 1 && (!client.ingestTurnsBatch || state.singleOnly)) {
        queue.unshift(...items.map((item) => [item]))
        continue
      }
      try {
        await this.send(items, client, stats, state)
        confirmedSibling = true
        consecutive500s = 0
      } catch (error) {
        if (!(error instanceof IngestHttpError)) return this.pause(state, stats.name, error)
        if (error.code === E_CLIENT_UPGRADE_REQUIRED || error.status === 426) {
          return this.pause(state, stats.name, error)
        }
        if (historical && error.status === 429 && throttles++ < 3) {
          const id = items[0]!.entry.upstreamId!
          await this.spool.deferUpstream(id, error.retryAfterMs ?? 1000)
          await wait(await this.spool.remainingDelay(id))
          queue.unshift(items)
          continue
        }
        if (state.awaitingProbe || error.authFailure || error.code === 'E_INVALID_ACK') {
          return this.pause(state, stats.name, error)
        }
        if (items.length > 1 && error.status === 404) {
          state.singleOnly = true
          queue.unshift(items)
          continue
        }
        const payloadError = (error.status === 400 || error.status === 422) && !error.retryable
        if (!payloadError && error.status !== 413 && error.status !== 500) {
          return this.pause(state, stats.name, error)
        }
        if (error.status === 500) {
          if (!state.healthy || (batch.length === 1 && !confirmedSibling)) {
            if (state.probesLeft <= 0 || probes >= MAX_BATCH_PROBES) {
              return this.pause(state, stats.name, error)
            }
            state.probesLeft--
            probes++
            const sample =
              otherSample() ?? (items.length > 1 ? selectSample(items, stats.name) : undefined)
            if (!sample) {
              // A one-item staging chunk has no independent control yet. Hold it
              // without charging an attempt. The next chunk gets one request.
              state.held.add(items[0]!.entry.id)
              state.lastError = error.code
              state.awaitingProbe = true
              continue
            }
            try {
              await this.send([sample], client, stats, state)
              confirmedSibling = true
            } catch (probeError) {
              if (
                items.includes(sample) &&
                probeError instanceof IngestHttpError &&
                probeError.status === 500
              ) {
                // Rotate the sample on restart without consuming a payload retry.
                sample.deliveries[stats.name]!.lastAttemptAt = new Date().toISOString()
                sample.mutated = true
              }
              return this.pause(state, stats.name, probeError)
            }
            if (items.includes(sample)) {
              queue.unshift(items.filter((item) => item !== sample))
              continue
            }
          }
          if (++consecutive500s >= MAX_CONSECUTIVE_500S) {
            return this.pause(state, stats.name, error)
          }
        }
        if (items.length === 1) {
          if (error.status === 500) suspects.push([items[0]!, error])
          else await this.rejectItem(items[0]!, error, stats, state)
          continue
        }
        // 413 only changes the transport size. The smaller requests are
        // necessary even on a healthy server with a tighter proxy body limit.
        if (error.status !== 413) {
          if (probes + 2 > MAX_BATCH_PROBES || state.probesLeft < 2) {
            return this.pause(state, stats.name, 'Payload isolation probe budget exhausted')
          }
          probes += 2
          state.probesLeft -= 2
        }
        const mid = Math.ceil(items.length / 2)
        const halves = [items.slice(0, mid), items.slice(mid)]
        if (error.status === 413) queue.unshift(...halves)
        else queue.push(...halves)
      }
    }
    // Never spend a payload retry on a site-wide failure. Require a positive
    // control during isolation, even if this upstream worked earlier in the run.
    for (const [item, error] of suspects) {
      if (!confirmedSibling) return this.pause(state, stats.name, error)
      await this.rejectItem(item, error, stats, state)
    }
  }

  private resolveTargetUpstreamNames(explicit?: readonly string[]): string[] {
    return this.getTargetUpstreams(explicit).map((u) => u.name)
  }

  private resolveFlushUpstreams(options: FlushOptions): ResolvedUpstreamConfig[] {
    const explicitList =
      options.upstreams && options.upstreams.length > 0
        ? options.upstreams
        : options.upstream
          ? [options.upstream]
          : undefined
    return this.getTargetUpstreams(explicitList)
  }
}

function resolveConfiguredUpstreams(config: ResolvedReporterConfig): ResolvedUpstreamConfig[] {
  if (Array.isArray(config.upstreams) && config.upstreams.length > 0) {
    return config.upstreams
  }
  return [
    {
      name: DEFAULT_UPSTREAM_NAME,
      projectNameMode: 'partial',
      apiUrl: config.apiUrl,
      deviceKey: config.deviceKey,
      enabled: true,
      timeoutMs: config.timeoutMs,
      source: config.sources.apiUrl,
      primary: true,
    },
  ]
}

function wireTurnKey(turn: TelemetryTurnIngestInput): string {
  return JSON.stringify([turn.harness, turn.sessionId, turn.turnId])
}

function hasActivePendingDelivery(
  deliveries: Record<string, SpoolTargetDelivery>,
  configuredNames: ReadonlySet<string>
): boolean {
  for (const [name, state] of Object.entries(deliveries)) {
    if (state.status === 'pending' && configuredNames.has(name)) {
      return true
    }
  }
  return false
}

export { isPendingForUpstream }

function isUpgradeError(error: unknown) {
  return (
    error instanceof IngestHttpError &&
    (error.code === E_CLIENT_UPGRADE_REQUIRED || error.status === 426)
  )
}

function labelChannel(localId: string): string {
  return localId + ':labels'
}
