/* eslint-disable prettier/prettier */
import type { routes } from './index.ts'

export interface ApiDefinition {
  health: {
    show: typeof routes['health.show']
  }
  cli: {
    version: typeof routes['cli.version']
  }
  auth: {
    providers: typeof routes['auth.providers']
    session: typeof routes['auth.session']
    logout: typeof routes['auth.logout']
    oauth: {
      redirect: typeof routes['auth.oauth.redirect']
      callback: typeof routes['auth.oauth.callback']
    }
  }
  account: {
    profile: typeof routes['account.profile'] & {
      visibility: typeof routes['account.profile.visibility']
      sharePreview: typeof routes['account.profile.sharePreview']
    }
  }
  public: {
    leaderboard: typeof routes['public.leaderboard']
    profiles: {
      show: typeof routes['public.profiles.show']
    }
  }
  deviceAuth: {
    sessions: {
      store: typeof routes['deviceAuth.sessions.store']
      show: typeof routes['deviceAuth.sessions.show']
      approve: typeof routes['deviceAuth.sessions.approve']
      deny: typeof routes['deviceAuth.sessions.deny']
    }
    poll: typeof routes['deviceAuth.poll']
    exchange: typeof routes['deviceAuth.exchange']
  }
  devices: {
    index: typeof routes['devices.index']
    store: typeof routes['devices.store']
    show: typeof routes['devices.show']
    update: typeof routes['devices.update']
    rotateKey: typeof routes['devices.rotateKey']
    revoke: typeof routes['devices.revoke']
    destroy: typeof routes['devices.destroy']
  }
  organizations: {
    index: typeof routes['organizations.index']
    store: typeof routes['organizations.store']
    show: typeof routes['organizations.show']
    inviteLink: typeof routes['organizations.inviteLink']
    resetInviteLink: typeof routes['organizations.resetInviteLink']
    members: {
      updateRole: typeof routes['organizations.members.updateRole']
      remove: typeof routes['organizations.members.remove']
    }
    transferOwnership: typeof routes['organizations.transferOwnership']
    leave: typeof routes['organizations.leave']
  }
  invitations: {
    show: typeof routes['invitations.show']
    accept: typeof routes['invitations.accept']
  }
  analytics: {
    overview: {
      personal: typeof routes['analytics.overview.personal']
      organization: typeof routes['analytics.overview.organization']
    }
    realtime: {
      personal: typeof routes['analytics.realtime.personal']
      organization: typeof routes['analytics.realtime.organization']
    }
    trend: {
      personal: typeof routes['analytics.trend.personal']
      organization: typeof routes['analytics.trend.organization']
    }
    trends: {
      organization: typeof routes['analytics.trends.organization']
    }
    rankings: {
      personal: typeof routes['analytics.rankings.personal']
      organization: typeof routes['analytics.rankings.organization']
    }
    leaderboard: {
      organization: typeof routes['analytics.leaderboard.organization']
    }
    heatmap: {
      personal: typeof routes['analytics.heatmap.personal']
      organization: typeof routes['analytics.heatmap.organization']
    }
    modelsTools: {
      personal: typeof routes['analytics.modelsTools.personal']
    }
    personal: typeof routes['analytics.personal']
    organization: typeof routes['analytics.organization']
  }
  telemetry: {
    labels: typeof routes['telemetry.labels']
  }
  projects: {
    index: typeof routes['projects.index']
    show: typeof routes['projects.show']
    update: typeof routes['projects.update']
  }
  ingest: {
    realtime: {
      store: typeof routes['ingest.realtime.store']
    }
    turns: {
      store: typeof routes['ingest.turns.store']
      storeBatch: typeof routes['ingest.turns.storeBatch']
    }
  }
}
