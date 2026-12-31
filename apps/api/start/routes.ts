/*
|--------------------------------------------------------------------------
| Routes file
|--------------------------------------------------------------------------
|
| The routes file is used for defining the HTTP routes.
|
*/

import { parseTurnBody } from '#middleware/body_parser_middleware'
import { middleware } from '#start/kernel'
import router from '@adonisjs/core/services/router'
import { controllers } from '#generated/controllers'

router.get('/', () => {
  return {
    service: 'toktaken-api',
    status: 'ok',
  }
})

router
  .group(() => {
    router.get('health', [controllers.Health, 'show']).as('health.show')
    router.get('cli/version', [controllers.CliVersion, 'show']).as('cli.version')

    router
      .group(() => {
        router.get('providers', [controllers.Auth, 'providers']).as('providers')
        router.get('session', [controllers.Auth, 'session']).use(middleware.scope()).as('session')
        router.post('logout', [controllers.Auth, 'logout']).as('logout')

        router
          .group(() => {
            router.get(':provider/redirect', [controllers.Oauth, 'redirect']).as('redirect')
            router
              .post(':provider/callback', [controllers.Oauth, 'callback'])
              .use(middleware.scope())
              .as('callback')
          })
          .prefix('oauth')
          .as('oauth')
      })
      .prefix('auth')
      .as('auth')

    router
      .group(() => {
        router.get('profile', [controllers.Profile, 'show']).as('profile')
        router
          .patch('profile/visibility', [controllers.Profile, 'updateVisibility'])
          .as('profile.visibility')
        router
          .get('profile/share-preview', [controllers.Profile, 'sharePreview'])
          .as('profile.sharePreview')
      })
      .prefix('account')
      .as('account')
      .use([middleware.auth({ guards: ['web'] }), middleware.scope()])

    router
      .group(() => {
        router.get('leaderboard', [controllers.PublicProfiles, 'leaderboard']).as('leaderboard')
        router.get('profiles/:slug', [controllers.PublicProfiles, 'show']).as('profiles.show')
      })
      .prefix('public')
      .as('public')

    router
      .group(() => {
        router.post('sessions', [controllers.DeviceAuth, 'store']).as('sessions.store')
        router.get('sessions/:token', [controllers.DeviceAuth, 'show']).as('sessions.show')
        router
          .post('sessions/:token/approve', [controllers.DeviceAuth, 'approve'])
          .as('sessions.approve')
          .use(middleware.auth({ guards: ['web'] }))
        router
          .post('sessions/:token/deny', [controllers.DeviceAuth, 'deny'])
          .as('sessions.deny')
          .use(middleware.auth({ guards: ['web'] }))
        router.post('poll', [controllers.DeviceAuth, 'poll']).as('poll')
        router.post('exchange', [controllers.DeviceAuth, 'exchange']).as('exchange')
      })
      .prefix('device-auth')
      .as('deviceAuth')

    router
      .group(() => {
        router.get('/', [controllers.Devices, 'index']).as('index')
        router.post('/', [controllers.Devices, 'store']).as('store')
        router.get(':id', [controllers.Devices, 'show']).as('show')
        router.patch(':id', [controllers.Devices, 'update']).as('update')
        router.post(':id/rotate-key', [controllers.Devices, 'rotateKey']).as('rotateKey')
        router.post(':id/revoke', [controllers.Devices, 'revoke']).as('revoke')
        router.delete(':id', [controllers.Devices, 'destroy']).as('destroy')
      })
      .prefix('devices')
      .as('devices')
      .use(middleware.auth({ guards: ['web'] }))

    router
      .group(() => {
        router.get('/', [controllers.Organizations, 'index']).as('index')
        router.post('/', [controllers.Organizations, 'store']).as('store')
        router.get(':id', [controllers.Organizations, 'show']).as('show')
        router.get(':id/invite-link', [controllers.Organizations, 'inviteLink']).as('inviteLink')
        router
          .post(':id/invite-link/reset', [controllers.Organizations, 'resetInviteLink'])
          .as('resetInviteLink')
        router
          .patch(':id/members/:userId', [controllers.Organizations, 'updateMemberRole'])
          .as('members.updateRole')
        router
          .delete(':id/members/:userId', [controllers.Organizations, 'removeMember'])
          .as('members.remove')
        router
          .post(':id/transfer-ownership', [controllers.Organizations, 'transferOwnership'])
          .as('transferOwnership')
        router.post(':id/leave', [controllers.Organizations, 'leave']).as('leave')
      })
      .prefix('organizations')
      .as('organizations')
      .use(middleware.auth({ guards: ['web'] }))

    router
      .group(() => {
        router.get(':token', [controllers.Invitations, 'show']).as('show')
        router
          .post(':token/accept', [controllers.Invitations, 'accept'])
          .as('accept')
          .use(middleware.auth({ guards: ['web'] }))
      })
      .prefix('invitations')
      .as('invitations')

    router
      .group(() => {
        router
          .get('overview/personal', [controllers.TelemetryAnalytics, 'personalOverview'])
          .as('overview.personal')
        router
          .get('overview/organizations/:id', [
            controllers.TelemetryAnalytics,
            'organizationOverview',
          ])
          .as('overview.organization')
        router
          .get('realtime/personal', [controllers.TelemetryAnalytics, 'personalRealtime'])
          .as('realtime.personal')
        router
          .get('realtime/organizations/:id', [
            controllers.TelemetryAnalytics,
            'organizationRealtime',
          ])
          .as('realtime.organization')
        router
          .get('trend/personal', [controllers.TelemetryAnalytics, 'personalTrend'])
          .as('trend.personal')
        router
          .get('trend/organizations/:id', [controllers.TelemetryAnalytics, 'organizationTrend'])
          .as('trend.organization')
        router
          .get('trends/organizations/:id', [controllers.TelemetryAnalytics, 'organizationTrends'])
          .as('trends.organization')
        router
          .get('rankings/personal', [controllers.TelemetryAnalytics, 'personalRankings'])
          .as('rankings.personal')
        router
          .get('rankings/organizations/:id', [
            controllers.TelemetryAnalytics,
            'organizationRankings',
          ])
          .as('rankings.organization')
        router
          .get('leaderboard/organizations/:id', [
            controllers.TelemetryAnalytics,
            'organizationLeaderboard',
          ])
          .as('leaderboard.organization')
        router
          .get('heatmap/personal', [controllers.TelemetryAnalytics, 'personalHeatmap'])
          .as('heatmap.personal')
        router
          .get('heatmap/organizations/:id', [controllers.TelemetryAnalytics, 'organizationHeatmap'])
          .as('heatmap.organization')
        router
          .get('models-tools/personal', [controllers.TelemetryAnalytics, 'personalModelsTools'])
          .as('modelsTools.personal')
        router.get('personal', [controllers.TelemetryAnalytics, 'personal']).as('personal')
        router
          .get('organizations/:id', [controllers.TelemetryAnalytics, 'organization'])
          .as('organization')
      })
      .prefix('analytics')
      .as('analytics')
      .use(middleware.auth({ guards: ['web'] }))

    router
      .post('telemetry/project-labels', [controllers.Projects, 'register'])
      .as('telemetry.labels')
      .use([middleware.deviceAuth(), parseTurnBody])
    router
      .group(() => {
        router.get('/', [controllers.Projects, 'index']).as('index')
        router.get(':projectId', [controllers.Projects, 'show']).as('show')
        router.patch(':projectId', [controllers.Projects, 'update']).as('update')
      })
      .prefix('me/projects')
      .as('projects')
      .use(middleware.auth({ guards: ['web'] }))

    router
      .group(() => {
        router.post('realtime', [controllers.TelemetryIngest, 'storeRealtime']).as('realtime.store')
        router.post('turns', [controllers.TelemetryIngest, 'storeTurn']).as('turns.store')
        router
          .post('turns/batch', [controllers.TelemetryIngest, 'storeTurnBatch'])
          .as('turns.storeBatch')
      })
      .prefix('ingest')
      .as('ingest')
      .use([middleware.deviceAuth(), parseTurnBody])
  })
  .prefix('/api/v1')
