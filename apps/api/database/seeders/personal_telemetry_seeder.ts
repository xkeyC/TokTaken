import { createHash, randomUUID } from 'node:crypto'
import app from '@adonisjs/core/services/app'
import { BaseSeeder } from '@adonisjs/lucid/seeders'
import type {
  DeviceKind,
  TelemetryRequestInput,
  TelemetryRequestType,
  TelemetryTurnIngestInput,
} from '@toktaken/shared'
import { DateTime } from 'luxon'
import DeviceKeyGenerator from '#auth/device/device_key_generator'
import type { AuthenticatedDeviceContext } from '#dtos/device_dto'
import Device from '#models/device'
import User from '#models/user'
import TelemetryIngestService from '#services/telemetry_ingest_service'

function seedId(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

interface SeedDeviceBlueprint {
  name: string
  kind: DeviceKind
  description: string
  weight: number
}

interface ModelSpec {
  model: string
  provider: string
  weight: number
  supportsReasoning: boolean
  supportsCacheTtlTiers: boolean
}

interface HarnessSpec {
  name: string
  version: string
  weight: number
}

const SEED_DEVICES: readonly SeedDeviceBlueprint[] = [
  {
    name: 'MacBook Pro M4 Max',
    kind: 'mac',
    description: '日常主力开发笔记本',
    weight: 0.5,
  },
  {
    name: 'Tokyo GPU Devbox',
    kind: 'server',
    description: '远程高并发 Agent 运行节点',
    weight: 0.3,
  },
  {
    name: 'Workstation Linux',
    kind: 'desktop',
    description: '桌面 Linux 编译与调试主机',
    weight: 0.2,
  },
]

const HARNESSES: readonly HarnessSpec[] = [
  { name: 'claude-code', version: '2.1.4', weight: 0.38 },
  { name: 'antigravity', version: '1.8.2', weight: 0.28 },
  { name: 'codex', version: '0.14.0', weight: 0.2 },
  { name: 'cursor', version: '0.49.6', weight: 0.14 },
]

const PROJECTS = ['toktaken', 'agent-runtime', 'billing-engine', 'infra-k8s'] as const

const MODELS: readonly ModelSpec[] = [
  {
    model: 'claude-opus-4-6',
    provider: 'anthropic',
    weight: 0.24,
    supportsReasoning: true,
    supportsCacheTtlTiers: true,
  },
  {
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
    weight: 0.3,
    supportsReasoning: true,
    supportsCacheTtlTiers: true,
  },
  {
    model: 'gemini-4-neon',
    provider: 'google',
    weight: 0.2,
    supportsReasoning: true,
    supportsCacheTtlTiers: false,
  },
  {
    model: 'gemini-4-carbon',
    provider: 'google',
    weight: 0.12,
    supportsReasoning: true,
    supportsCacheTtlTiers: false,
  },
  {
    model: 'gpt-5.2-codex',
    provider: 'openai',
    weight: 0.14,
    supportsReasoning: true,
    supportsCacheTtlTiers: false,
  },
]

const SUBAGENT_ROLES = ['researcher', 'implementer', 'reviewer'] as const
const REASONING_EFFORTS = ['high', 'medium', 'xhigh', 'low', null] as const

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/**
 * Deterministic Mulberry32 PRNG so seeded telemetry is realistic, varied, and reproducible.
 */
function createPrng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min
}

function pickWeighted<T extends { weight: number }>(rng: () => number, items: readonly T[]): T {
  const total = items.reduce((sum, item) => sum + item.weight, 0)
  let roll = rng() * total
  for (const item of items) {
    roll -= item.weight
    if (roll <= 0) {
      return item
    }
  }
  return items[items.length - 1]!
}

function pickOne<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!
}

/**
 * Generates a realistic timestamp inside [now - maxAgeDays, now - minAgeDays],
 * biased toward daytime/evening developer hours (09:00–23:30 UTC+8) when spanning full days.
 */
function pickTurnEndedAtMs(
  rng: () => number,
  nowMs: number,
  indexInWindow: number,
  windowTotal: number,
  minOffsetMs: number,
  maxOffsetMs: number,
  biasWorkHours: boolean
): number {
  const span = maxOffsetMs - minOffsetMs
  const frac = (indexInWindow + rng() * 0.85) / windowTotal
  let candidate = nowMs - (minOffsetMs + Math.floor(frac * span))

  if (biasWorkHours) {
    // Shift UTC+8 hour into active coding window [9, 23] ~82% of the time.
    const utc8Offset = 8 * HOUR_MS
    const localMs = candidate + utc8Offset
    const dayStartLocal = Math.floor(localMs / DAY_MS) * DAY_MS
    const isWorkHour = rng() < 0.82
    const targetHour = isWorkHour ? randInt(rng, 9, 23) : randInt(rng, 0, 8)
    const targetMinute = randInt(rng, 0, 59)
    const adjusted = dayStartLocal + targetHour * HOUR_MS + targetMinute * 60_000 - utc8Offset
    if (adjusted < nowMs - 120_000 && adjusted >= nowMs - 30 * DAY_MS + 60_000) {
      candidate = adjusted
    }
  }

  return Math.min(nowMs - 60_000, candidate)
}

export default class PersonalTelemetrySeeder extends BaseSeeder {
  async run() {
    const user = await this.resolveTargetUser()
    const keyGenerator = new DeviceKeyGenerator()
    const ingestService = await app.container.make(TelemetryIngestService)

    const devices = await this.ensurePersonalDevices(user, keyGenerator)
    const rng = createPrng(0x546f6b54)
    const nowMs = Date.now()

    // 200 deterministic turns: 40 in last 24h, 80 in days 1..7, 80 in days 7..30.
    const windows = [
      { count: 40, minOffsetMs: 5 * 60_000, maxOffsetMs: DAY_MS - 10 * 60_000, bias: false },
      { count: 80, minOffsetMs: DAY_MS, maxOffsetMs: 7 * DAY_MS - HOUR_MS, bias: true },
      { count: 80, minOffsetMs: 7 * DAY_MS, maxOffsetMs: 30 * DAY_MS - HOUR_MS, bias: true },
    ]

    const latestSeenByDevice = new Map<string, number>()
    let turnCounter = 0
    let insertedTurns = 0
    let skippedTurns = 0
    let totalRequests = 0

    for (const windowSpec of windows) {
      for (let i = 0; i < windowSpec.count; i++) {
        turnCounter += 1
        const turnPad = String(turnCounter).padStart(4, '0')
        const sessionNumber = Math.floor((turnCounter - 1) / 4) + 1
        const sessionId = `seed-session-${String(sessionNumber).padStart(3, '0')}`
        const turnId = `seed-turn-${turnPad}`

        const deviceBlueprint = pickWeighted(rng, SEED_DEVICES)
        const device = devices.get(deviceBlueprint.name)!
        const harness = pickWeighted(rng, HARNESSES)
        const projectSeed = pickOne(rng, PROJECTS)

        const endedAtMs = pickTurnEndedAtMs(
          rng,
          nowMs,
          i,
          windowSpec.count,
          windowSpec.minOffsetMs,
          windowSpec.maxOffsetMs,
          windowSpec.bias
        )

        const requestCount = randInt(rng, 1, 5)
        const requests: TelemetryRequestInput[] = []
        let totalTurnDurationMs = 0
        let hasError = false

        // Build per-request durations first so timestamps flow chronologically to endedAtMs.
        const reqDurations: number[] = []
        for (let r = 0; r < requestCount; r++) {
          const duration = randInt(rng, 1400, 14500)
          reqDurations.push(duration)
          totalTurnDurationMs += duration
        }
        const turnStartedAtMs = endedAtMs - totalTurnDurationMs - randInt(rng, 150, 900)
        let cursorMs = turnStartedAtMs

        for (let seq = 0; seq < requestCount; seq++) {
          const reqType = this.pickRequestType(rng, seq)
          const modelSpec = pickWeighted(rng, MODELS)
          const isError = rng() < 0.025
          if (isError) {
            hasError = true
          }

          const reasoningEffort =
            modelSpec.supportsReasoning && reqType !== 'compact'
              ? pickOne(rng, REASONING_EFFORTS)
              : null

          const durationMs = reqDurations[seq]!
          const ttftMs = isError
            ? randInt(rng, 280, 1800)
            : Math.min(durationMs - 200, randInt(rng, 350, 2600))

          const inputTokens =
            reqType === 'compact' ? randInt(rng, 400, 1800) : randInt(rng, 600, 8500)
          const cacheReadTokens =
            reqType === 'other' ? randInt(rng, 1500, 12000) : randInt(rng, 12000, 160000)

          const write5m = randInt(rng, 800, 14000)
          const write1h =
            modelSpec.supportsCacheTtlTiers && rng() < 0.55 ? randInt(rng, 1200, 18000) : 0
          const cacheWriteTiers = [
            { ttlSeconds: 300, tokens: write5m },
            ...(write1h > 0 ? [{ ttlSeconds: 3600, tokens: write1h }] : []),
          ]

          const outputTokens = isError
            ? randInt(rng, 40, 240)
            : reqType === 'compact'
              ? randInt(rng, 300, 1600)
              : randInt(rng, 400, 6500)

          const reasoningTokens =
            reasoningEffort && !isError
              ? Math.min(outputTokens, Math.round(outputTokens * (0.2 + rng() * 0.45)))
              : 0

          const isRateLimit = rng() < 0.65
          const requestStartedAt = new Date(cursorMs).toISOString()
          cursorMs += durationMs

          requests.push({
            requestId: seedId(`seed-req-${turnPad}-${seq}`),
            sequence: seq,
            provider: modelSpec.provider,
            model: modelSpec.model,
            type: reqType,
            subagentRole: reqType === 'subagent' ? pickOne(rng, SUBAGENT_ROLES) : undefined,
            reasoningEffort: reasoningEffort ?? undefined,
            status: isError ? 'error' : 'ok',
            errorCode: isError ? (isRateLimit ? 'rate_limit' : 'timeout') : undefined,
            httpStatus: isError ? (isRateLimit ? 429 : 504) : 200,
            stopReason: isError ? 'error' : seq < requestCount - 1 ? 'tool_use' : 'end_turn',
            streaming: true,
            startedAt: requestStartedAt,
            ttftMs,
            durationMs,
            usage: {
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTiers,
              reasoningTokens,
            },
          })
        }

        const turnInput: TelemetryTurnIngestInput = {
          identityVersion: 2,
          sessionId: seedId(sessionId),
          turnId: seedId(turnId),
          harness: harness.name,
          harnessVersion: harness.version,
          projectId: seedId(projectSeed),
          status: hasError && rng() < 0.4 ? 'error' : 'completed',
          startedAt: new Date(turnStartedAtMs).toISOString(),
          endedAt: new Date(endedAtMs).toISOString(),
          durationMs: Math.max(500, endedAtMs - turnStartedAtMs),
          requests,
          tags: { source: 'seed' },
        }

        const deviceContext: AuthenticatedDeviceContext = {
          deviceId: device.id,
          ownerUserId: user.id,
          organizationId: null,
          scopeType: 'personal',
          scopeId: String(user.id),
          name: device.name,
          kind: deviceBlueprint.kind,
        }

        const result = await ingestService.ingestTurn(turnInput, deviceContext)
        if (result.duplicate) {
          skippedTurns += 1
        } else {
          insertedTurns += 1
          totalRequests += result.acceptedRequests
        }

        const prevLatest = latestSeenByDevice.get(device.id) ?? 0
        if (endedAtMs > prevLatest) {
          latestSeenByDevice.set(device.id, endedAtMs)
        }
      }
    }

    for (const [deviceId, latestMs] of latestSeenByDevice.entries()) {
      const device = Array.from(devices.values()).find((item) => item.id === deviceId)
      if (!device) {
        continue
      }
      const candidate = DateTime.fromMillis(latestMs, { zone: 'utc' })
      if (!device.lastSeenAt || device.lastSeenAt.toMillis() < latestMs) {
        device.lastSeenAt = candidate
        await device.save()
      }
    }

    console.info(
      `[PersonalTelemetrySeeder] User #${user.id} (${user.displayName}): ` +
        `inserted ${insertedTurns} turns (${totalRequests} requests), skipped ${skippedTurns} duplicate turns across ${devices.size} devices.`
    )
  }

  private async resolveTargetUser(): Promise<User> {
    const rawUserId = process.env.SEED_USER_ID?.trim()
    if (rawUserId) {
      const parsedId = Number(rawUserId)
      if (!Number.isInteger(parsedId) || parsedId <= 0) {
        throw new Error(`Invalid SEED_USER_ID "${rawUserId}". Expected a positive integer user ID.`)
      }
      const user = await User.find(parsedId)
      if (!user) {
        throw new Error(`No user found with SEED_USER_ID=${parsedId}.`)
      }
      return user
    }

    const firstUser = await User.query().orderBy('id', 'asc').first()
    if (!firstUser) {
      throw new Error(
        'PersonalTelemetrySeeder requires at least one existing user in the users table. Sign in once or create a user before seeding.'
      )
    }

    return firstUser
  }

  private async ensurePersonalDevices(
    user: User,
    keyGenerator: DeviceKeyGenerator
  ): Promise<Map<string, Device>> {
    const devices = new Map<string, Device>()

    for (const blueprint of SEED_DEVICES) {
      let device = await Device.query()
        .where('ownerUserId', user.id)
        .whereNull('organizationId')
        .where('name', blueprint.name)
        .first()

      if (!device) {
        const generatedKey = keyGenerator.generate()
        device = await Device.create({
          id: randomUUID(),
          ownerUserId: user.id,
          organizationId: null,
          name: blueprint.name,
          kind: blueprint.kind,
          description: blueprint.description,
          status: 'active',
          keyPrefix: generatedKey.keyPrefix,
          keyHash: generatedKey.keyHash,
        })
      }

      devices.set(blueprint.name, device)
    }

    return devices
  }

  private pickRequestType(rng: () => number, sequence: number): TelemetryRequestType {
    if (sequence === 0) {
      return 'main'
    }
    const roll = rng()
    if (roll < 0.44) return 'main'
    if (roll < 0.85) return 'subagent'
    if (roll < 0.955) return 'compact'
    return 'other'
  }
}
