import vine from '@vinejs/vine'
import {
  ORGANIZATION_LEADERBOARD_RANGES,
  ORGANIZATION_LEADERBOARD_SORT_BY,
  OVERVIEW_TREND_RANGES,
} from '@toktaken/shared'

export const personalAnalyticsQueryValidator = vine.create({
  range: vine.enum(['24h', '7d', '30d'] as const).optional(),
  bucket: vine.enum(['1m', '5m', '15m', '1h', '6h', '1d'] as const).optional(),
  projectId: vine
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  deviceId: vine.string().trim().uuid().optional(),
  harness: vine.string().trim().minLength(1).maxLength(64).optional(),
  model: vine.string().trim().minLength(1).maxLength(128).optional(),
  requestType: vine.enum(['main', 'subagent', 'compact', 'other'] as const).optional(),
})

export const organizationAnalyticsQueryValidator = vine.create({
  range: vine.enum(['24h', '7d', '30d'] as const).optional(),
  bucket: vine.enum(['1m', '5m', '15m', '1h', '6h', '1d'] as const).optional(),
  harness: vine.string().trim().minLength(1).maxLength(64).optional(),
  model: vine.string().trim().minLength(1).maxLength(128).optional(),
  requestType: vine.enum(['main', 'subagent', 'compact', 'other'] as const).optional(),
})

export const overviewQueryValidator = vine.create({
  tzOffsetMinutes: vine.number().min(-720).max(840).withoutDecimals().optional(),
})

export const overviewTrendQueryValidator = vine.create({
  range: vine.enum(OVERVIEW_TREND_RANGES).optional(),
  tzOffsetMinutes: vine.number().min(-720).max(840).withoutDecimals().optional(),
})

export const personalModelsToolsQueryValidator = vine.create({
  range: vine.enum(OVERVIEW_TREND_RANGES).optional(),
  tzOffsetMinutes: vine.number().min(-720).max(840).withoutDecimals().optional(),
  harness: vine.string().trim().minLength(1).maxLength(64).optional(),
  model: vine.string().trim().minLength(1).maxLength(128).optional(),
})

export const organizationLeaderboardQueryValidator = vine.create({
  range: vine.enum(ORGANIZATION_LEADERBOARD_RANGES).optional(),
  sortBy: vine.enum(ORGANIZATION_LEADERBOARD_SORT_BY).optional(),
  tzOffsetMinutes: vine.number().min(-720).max(840).withoutDecimals().optional(),
  limit: vine.number().min(1).max(200).withoutDecimals().optional(),
})
