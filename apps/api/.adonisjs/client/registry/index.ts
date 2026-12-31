/* eslint-disable prettier/prettier */
import type { AdonisEndpoint } from '@tuyau/core/types'
import type { Registry } from './schema.d.ts'
import type { ApiDefinition } from './tree.d.ts'

export type { Route, Path } from './schema.d.ts'

const placeholder: any = {}

const routes = {
  'health.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/health',
    tokens: [[0,"api"],[0,"v1"],[0,"health"]],
    types: placeholder as Registry['health.show']['types'],
  },
  'cli.version': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/cli/version',
    tokens: [[0,"api"],[0,"v1"],[0,"cli"],[0,"version"]],
    types: placeholder as Registry['cli.version']['types'],
  },
  'auth.providers': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/auth/providers',
    tokens: [[0,"api"],[0,"v1"],[0,"auth"],[0,"providers"]],
    types: placeholder as Registry['auth.providers']['types'],
  },
  'auth.session': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/auth/session',
    tokens: [[0,"api"],[0,"v1"],[0,"auth"],[0,"session"]],
    types: placeholder as Registry['auth.session']['types'],
  },
  'auth.logout': {
    methods: ["POST"],
    pattern: '/api/v1/auth/logout',
    tokens: [[0,"api"],[0,"v1"],[0,"auth"],[0,"logout"]],
    types: placeholder as Registry['auth.logout']['types'],
  },
  'auth.oauth.redirect': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/auth/oauth/:provider/redirect',
    tokens: [[0,"api"],[0,"v1"],[0,"auth"],[0,"oauth"],[1,"provider"],[0,"redirect"]],
    types: placeholder as Registry['auth.oauth.redirect']['types'],
  },
  'auth.oauth.callback': {
    methods: ["POST"],
    pattern: '/api/v1/auth/oauth/:provider/callback',
    tokens: [[0,"api"],[0,"v1"],[0,"auth"],[0,"oauth"],[1,"provider"],[0,"callback"]],
    types: placeholder as Registry['auth.oauth.callback']['types'],
  },
  'account.profile': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/account/profile',
    tokens: [[0,"api"],[0,"v1"],[0,"account"],[0,"profile"]],
    types: placeholder as Registry['account.profile']['types'],
  },
  'account.profile.visibility': {
    methods: ["PATCH"],
    pattern: '/api/v1/account/profile/visibility',
    tokens: [[0,"api"],[0,"v1"],[0,"account"],[0,"profile"],[0,"visibility"]],
    types: placeholder as Registry['account.profile.visibility']['types'],
  },
  'account.profile.sharePreview': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/account/profile/share-preview',
    tokens: [[0,"api"],[0,"v1"],[0,"account"],[0,"profile"],[0,"share-preview"]],
    types: placeholder as Registry['account.profile.sharePreview']['types'],
  },
  'public.leaderboard': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/public/leaderboard',
    tokens: [[0,"api"],[0,"v1"],[0,"public"],[0,"leaderboard"]],
    types: placeholder as Registry['public.leaderboard']['types'],
  },
  'public.profiles.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/public/profiles/:slug',
    tokens: [[0,"api"],[0,"v1"],[0,"public"],[0,"profiles"],[1,"slug"]],
    types: placeholder as Registry['public.profiles.show']['types'],
  },
  'deviceAuth.sessions.store': {
    methods: ["POST"],
    pattern: '/api/v1/device-auth/sessions',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"sessions"]],
    types: placeholder as Registry['deviceAuth.sessions.store']['types'],
  },
  'deviceAuth.sessions.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/device-auth/sessions/:token',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"sessions"],[1,"token"]],
    types: placeholder as Registry['deviceAuth.sessions.show']['types'],
  },
  'deviceAuth.sessions.approve': {
    methods: ["POST"],
    pattern: '/api/v1/device-auth/sessions/:token/approve',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"sessions"],[1,"token"],[0,"approve"]],
    types: placeholder as Registry['deviceAuth.sessions.approve']['types'],
  },
  'deviceAuth.sessions.deny': {
    methods: ["POST"],
    pattern: '/api/v1/device-auth/sessions/:token/deny',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"sessions"],[1,"token"],[0,"deny"]],
    types: placeholder as Registry['deviceAuth.sessions.deny']['types'],
  },
  'deviceAuth.poll': {
    methods: ["POST"],
    pattern: '/api/v1/device-auth/poll',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"poll"]],
    types: placeholder as Registry['deviceAuth.poll']['types'],
  },
  'deviceAuth.exchange': {
    methods: ["POST"],
    pattern: '/api/v1/device-auth/exchange',
    tokens: [[0,"api"],[0,"v1"],[0,"device-auth"],[0,"exchange"]],
    types: placeholder as Registry['deviceAuth.exchange']['types'],
  },
  'devices.index': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/devices',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"]],
    types: placeholder as Registry['devices.index']['types'],
  },
  'devices.store': {
    methods: ["POST"],
    pattern: '/api/v1/devices',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"]],
    types: placeholder as Registry['devices.store']['types'],
  },
  'devices.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/devices/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"],[1,"id"]],
    types: placeholder as Registry['devices.show']['types'],
  },
  'devices.update': {
    methods: ["PATCH"],
    pattern: '/api/v1/devices/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"],[1,"id"]],
    types: placeholder as Registry['devices.update']['types'],
  },
  'devices.rotateKey': {
    methods: ["POST"],
    pattern: '/api/v1/devices/:id/rotate-key',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"],[1,"id"],[0,"rotate-key"]],
    types: placeholder as Registry['devices.rotateKey']['types'],
  },
  'devices.revoke': {
    methods: ["POST"],
    pattern: '/api/v1/devices/:id/revoke',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"],[1,"id"],[0,"revoke"]],
    types: placeholder as Registry['devices.revoke']['types'],
  },
  'devices.destroy': {
    methods: ["DELETE"],
    pattern: '/api/v1/devices/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"devices"],[1,"id"]],
    types: placeholder as Registry['devices.destroy']['types'],
  },
  'organizations.index': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/organizations',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"]],
    types: placeholder as Registry['organizations.index']['types'],
  },
  'organizations.store': {
    methods: ["POST"],
    pattern: '/api/v1/organizations',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"]],
    types: placeholder as Registry['organizations.store']['types'],
  },
  'organizations.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['organizations.show']['types'],
  },
  'organizations.inviteLink': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/organizations/:id/invite-link',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"invite-link"]],
    types: placeholder as Registry['organizations.inviteLink']['types'],
  },
  'organizations.resetInviteLink': {
    methods: ["POST"],
    pattern: '/api/v1/organizations/:id/invite-link/reset',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"invite-link"],[0,"reset"]],
    types: placeholder as Registry['organizations.resetInviteLink']['types'],
  },
  'organizations.members.updateRole': {
    methods: ["PATCH"],
    pattern: '/api/v1/organizations/:id/members/:userId',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"members"],[1,"userId"]],
    types: placeholder as Registry['organizations.members.updateRole']['types'],
  },
  'organizations.members.remove': {
    methods: ["DELETE"],
    pattern: '/api/v1/organizations/:id/members/:userId',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"members"],[1,"userId"]],
    types: placeholder as Registry['organizations.members.remove']['types'],
  },
  'organizations.transferOwnership': {
    methods: ["POST"],
    pattern: '/api/v1/organizations/:id/transfer-ownership',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"transfer-ownership"]],
    types: placeholder as Registry['organizations.transferOwnership']['types'],
  },
  'organizations.leave': {
    methods: ["POST"],
    pattern: '/api/v1/organizations/:id/leave',
    tokens: [[0,"api"],[0,"v1"],[0,"organizations"],[1,"id"],[0,"leave"]],
    types: placeholder as Registry['organizations.leave']['types'],
  },
  'invitations.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/invitations/:token',
    tokens: [[0,"api"],[0,"v1"],[0,"invitations"],[1,"token"]],
    types: placeholder as Registry['invitations.show']['types'],
  },
  'invitations.accept': {
    methods: ["POST"],
    pattern: '/api/v1/invitations/:token/accept',
    tokens: [[0,"api"],[0,"v1"],[0,"invitations"],[1,"token"],[0,"accept"]],
    types: placeholder as Registry['invitations.accept']['types'],
  },
  'analytics.overview.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/overview/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"overview"],[0,"personal"]],
    types: placeholder as Registry['analytics.overview.personal']['types'],
  },
  'analytics.overview.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/overview/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"overview"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.overview.organization']['types'],
  },
  'analytics.realtime.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/realtime/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"realtime"],[0,"personal"]],
    types: placeholder as Registry['analytics.realtime.personal']['types'],
  },
  'analytics.realtime.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/realtime/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"realtime"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.realtime.organization']['types'],
  },
  'analytics.trend.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/trend/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"trend"],[0,"personal"]],
    types: placeholder as Registry['analytics.trend.personal']['types'],
  },
  'analytics.trend.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/trend/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"trend"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.trend.organization']['types'],
  },
  'analytics.trends.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/trends/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"trends"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.trends.organization']['types'],
  },
  'analytics.rankings.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/rankings/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"rankings"],[0,"personal"]],
    types: placeholder as Registry['analytics.rankings.personal']['types'],
  },
  'analytics.rankings.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/rankings/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"rankings"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.rankings.organization']['types'],
  },
  'analytics.leaderboard.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/leaderboard/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"leaderboard"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.leaderboard.organization']['types'],
  },
  'analytics.heatmap.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/heatmap/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"heatmap"],[0,"personal"]],
    types: placeholder as Registry['analytics.heatmap.personal']['types'],
  },
  'analytics.heatmap.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/heatmap/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"heatmap"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.heatmap.organization']['types'],
  },
  'analytics.modelsTools.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/models-tools/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"models-tools"],[0,"personal"]],
    types: placeholder as Registry['analytics.modelsTools.personal']['types'],
  },
  'analytics.personal': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/personal',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"personal"]],
    types: placeholder as Registry['analytics.personal']['types'],
  },
  'analytics.organization': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/analytics/organizations/:id',
    tokens: [[0,"api"],[0,"v1"],[0,"analytics"],[0,"organizations"],[1,"id"]],
    types: placeholder as Registry['analytics.organization']['types'],
  },
  'telemetry.labels': {
    methods: ["POST"],
    pattern: '/api/v1/telemetry/project-labels',
    tokens: [[0,"api"],[0,"v1"],[0,"telemetry"],[0,"project-labels"]],
    types: placeholder as Registry['telemetry.labels']['types'],
  },
  'projects.index': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/me/projects',
    tokens: [[0,"api"],[0,"v1"],[0,"me"],[0,"projects"]],
    types: placeholder as Registry['projects.index']['types'],
  },
  'projects.show': {
    methods: ["GET","HEAD"],
    pattern: '/api/v1/me/projects/:projectId',
    tokens: [[0,"api"],[0,"v1"],[0,"me"],[0,"projects"],[1,"projectId"]],
    types: placeholder as Registry['projects.show']['types'],
  },
  'projects.update': {
    methods: ["PATCH"],
    pattern: '/api/v1/me/projects/:projectId',
    tokens: [[0,"api"],[0,"v1"],[0,"me"],[0,"projects"],[1,"projectId"]],
    types: placeholder as Registry['projects.update']['types'],
  },
  'ingest.realtime.store': {
    methods: ["POST"],
    pattern: '/api/v1/ingest/realtime',
    tokens: [[0,"api"],[0,"v1"],[0,"ingest"],[0,"realtime"]],
    types: placeholder as Registry['ingest.realtime.store']['types'],
  },
  'ingest.turns.store': {
    methods: ["POST"],
    pattern: '/api/v1/ingest/turns',
    tokens: [[0,"api"],[0,"v1"],[0,"ingest"],[0,"turns"]],
    types: placeholder as Registry['ingest.turns.store']['types'],
  },
  'ingest.turns.storeBatch': {
    methods: ["POST"],
    pattern: '/api/v1/ingest/turns/batch',
    tokens: [[0,"api"],[0,"v1"],[0,"ingest"],[0,"turns"],[0,"batch"]],
    types: placeholder as Registry['ingest.turns.storeBatch']['types'],
  },
} as const satisfies Record<string, AdonisEndpoint>

export { routes }

export const registry = {
  routes,
  $tree: {} as ApiDefinition,
}

declare module '@tuyau/core/types' {
  export interface UserRegistry {
    routes: typeof routes
    $tree: ApiDefinition
  }
}
