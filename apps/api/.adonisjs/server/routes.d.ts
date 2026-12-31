import '@adonisjs/core/types/http'

type ParamValue = string | number | bigint | boolean

export type ScannedRoutes = {
  ALL: {
    'health.show': { paramsTuple?: []; params?: {} }
    'cli.version': { paramsTuple?: []; params?: {} }
    'auth.providers': { paramsTuple?: []; params?: {} }
    'auth.session': { paramsTuple?: []; params?: {} }
    'auth.logout': { paramsTuple?: []; params?: {} }
    'auth.oauth.redirect': { paramsTuple: [ParamValue]; params: {'provider': ParamValue} }
    'auth.oauth.callback': { paramsTuple: [ParamValue]; params: {'provider': ParamValue} }
    'account.profile': { paramsTuple?: []; params?: {} }
    'account.profile.visibility': { paramsTuple?: []; params?: {} }
    'account.profile.sharePreview': { paramsTuple?: []; params?: {} }
    'public.leaderboard': { paramsTuple?: []; params?: {} }
    'public.profiles.show': { paramsTuple: [ParamValue]; params: {'slug': ParamValue} }
    'deviceAuth.sessions.store': { paramsTuple?: []; params?: {} }
    'deviceAuth.sessions.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'deviceAuth.sessions.approve': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'deviceAuth.sessions.deny': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'deviceAuth.poll': { paramsTuple?: []; params?: {} }
    'deviceAuth.exchange': { paramsTuple?: []; params?: {} }
    'devices.index': { paramsTuple?: []; params?: {} }
    'devices.store': { paramsTuple?: []; params?: {} }
    'devices.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'devices.update': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'devices.rotateKey': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'devices.revoke': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'devices.destroy': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.index': { paramsTuple?: []; params?: {} }
    'organizations.store': { paramsTuple?: []; params?: {} }
    'organizations.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.inviteLink': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.resetInviteLink': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.members.updateRole': { paramsTuple: [ParamValue,ParamValue]; params: {'id': ParamValue,'userId': ParamValue} }
    'organizations.members.remove': { paramsTuple: [ParamValue,ParamValue]; params: {'id': ParamValue,'userId': ParamValue} }
    'organizations.transferOwnership': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.leave': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'invitations.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'invitations.accept': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'analytics.overview.personal': { paramsTuple?: []; params?: {} }
    'analytics.overview.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.realtime.personal': { paramsTuple?: []; params?: {} }
    'analytics.realtime.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trend.personal': { paramsTuple?: []; params?: {} }
    'analytics.trend.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trends.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.rankings.personal': { paramsTuple?: []; params?: {} }
    'analytics.rankings.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.leaderboard.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.heatmap.personal': { paramsTuple?: []; params?: {} }
    'analytics.heatmap.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.modelsTools.personal': { paramsTuple?: []; params?: {} }
    'analytics.personal': { paramsTuple?: []; params?: {} }
    'analytics.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'telemetry.labels': { paramsTuple?: []; params?: {} }
    'projects.index': { paramsTuple?: []; params?: {} }
    'projects.show': { paramsTuple: [ParamValue]; params: {'projectId': ParamValue} }
    'projects.update': { paramsTuple: [ParamValue]; params: {'projectId': ParamValue} }
    'ingest.realtime.store': { paramsTuple?: []; params?: {} }
    'ingest.turns.store': { paramsTuple?: []; params?: {} }
    'ingest.turns.storeBatch': { paramsTuple?: []; params?: {} }
  }
  GET: {
    'health.show': { paramsTuple?: []; params?: {} }
    'cli.version': { paramsTuple?: []; params?: {} }
    'auth.providers': { paramsTuple?: []; params?: {} }
    'auth.session': { paramsTuple?: []; params?: {} }
    'auth.oauth.redirect': { paramsTuple: [ParamValue]; params: {'provider': ParamValue} }
    'account.profile': { paramsTuple?: []; params?: {} }
    'account.profile.sharePreview': { paramsTuple?: []; params?: {} }
    'public.leaderboard': { paramsTuple?: []; params?: {} }
    'public.profiles.show': { paramsTuple: [ParamValue]; params: {'slug': ParamValue} }
    'deviceAuth.sessions.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'devices.index': { paramsTuple?: []; params?: {} }
    'devices.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.index': { paramsTuple?: []; params?: {} }
    'organizations.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.inviteLink': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'invitations.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'analytics.overview.personal': { paramsTuple?: []; params?: {} }
    'analytics.overview.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.realtime.personal': { paramsTuple?: []; params?: {} }
    'analytics.realtime.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trend.personal': { paramsTuple?: []; params?: {} }
    'analytics.trend.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trends.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.rankings.personal': { paramsTuple?: []; params?: {} }
    'analytics.rankings.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.leaderboard.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.heatmap.personal': { paramsTuple?: []; params?: {} }
    'analytics.heatmap.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.modelsTools.personal': { paramsTuple?: []; params?: {} }
    'analytics.personal': { paramsTuple?: []; params?: {} }
    'analytics.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'projects.index': { paramsTuple?: []; params?: {} }
    'projects.show': { paramsTuple: [ParamValue]; params: {'projectId': ParamValue} }
  }
  HEAD: {
    'health.show': { paramsTuple?: []; params?: {} }
    'cli.version': { paramsTuple?: []; params?: {} }
    'auth.providers': { paramsTuple?: []; params?: {} }
    'auth.session': { paramsTuple?: []; params?: {} }
    'auth.oauth.redirect': { paramsTuple: [ParamValue]; params: {'provider': ParamValue} }
    'account.profile': { paramsTuple?: []; params?: {} }
    'account.profile.sharePreview': { paramsTuple?: []; params?: {} }
    'public.leaderboard': { paramsTuple?: []; params?: {} }
    'public.profiles.show': { paramsTuple: [ParamValue]; params: {'slug': ParamValue} }
    'deviceAuth.sessions.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'devices.index': { paramsTuple?: []; params?: {} }
    'devices.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.index': { paramsTuple?: []; params?: {} }
    'organizations.show': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.inviteLink': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'invitations.show': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'analytics.overview.personal': { paramsTuple?: []; params?: {} }
    'analytics.overview.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.realtime.personal': { paramsTuple?: []; params?: {} }
    'analytics.realtime.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trend.personal': { paramsTuple?: []; params?: {} }
    'analytics.trend.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.trends.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.rankings.personal': { paramsTuple?: []; params?: {} }
    'analytics.rankings.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.leaderboard.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.heatmap.personal': { paramsTuple?: []; params?: {} }
    'analytics.heatmap.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'analytics.modelsTools.personal': { paramsTuple?: []; params?: {} }
    'analytics.personal': { paramsTuple?: []; params?: {} }
    'analytics.organization': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'projects.index': { paramsTuple?: []; params?: {} }
    'projects.show': { paramsTuple: [ParamValue]; params: {'projectId': ParamValue} }
  }
  POST: {
    'auth.logout': { paramsTuple?: []; params?: {} }
    'auth.oauth.callback': { paramsTuple: [ParamValue]; params: {'provider': ParamValue} }
    'deviceAuth.sessions.store': { paramsTuple?: []; params?: {} }
    'deviceAuth.sessions.approve': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'deviceAuth.sessions.deny': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'deviceAuth.poll': { paramsTuple?: []; params?: {} }
    'deviceAuth.exchange': { paramsTuple?: []; params?: {} }
    'devices.store': { paramsTuple?: []; params?: {} }
    'devices.rotateKey': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'devices.revoke': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.store': { paramsTuple?: []; params?: {} }
    'organizations.resetInviteLink': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.transferOwnership': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.leave': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'invitations.accept': { paramsTuple: [ParamValue]; params: {'token': ParamValue} }
    'telemetry.labels': { paramsTuple?: []; params?: {} }
    'ingest.realtime.store': { paramsTuple?: []; params?: {} }
    'ingest.turns.store': { paramsTuple?: []; params?: {} }
    'ingest.turns.storeBatch': { paramsTuple?: []; params?: {} }
  }
  PATCH: {
    'account.profile.visibility': { paramsTuple?: []; params?: {} }
    'devices.update': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.members.updateRole': { paramsTuple: [ParamValue,ParamValue]; params: {'id': ParamValue,'userId': ParamValue} }
    'projects.update': { paramsTuple: [ParamValue]; params: {'projectId': ParamValue} }
  }
  DELETE: {
    'devices.destroy': { paramsTuple: [ParamValue]; params: {'id': ParamValue} }
    'organizations.members.remove': { paramsTuple: [ParamValue,ParamValue]; params: {'id': ParamValue,'userId': ParamValue} }
  }
}
declare module '@adonisjs/core/types/http' {
  export interface RoutesList extends ScannedRoutes {}
}