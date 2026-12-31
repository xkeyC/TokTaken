/* eslint-disable prettier/prettier */
/// <reference path="../manifest.d.ts" />

import type { ExtractBody, ExtractErrorResponse, ExtractQuery, ExtractQueryForGet, ExtractRawResponse, ExtractResponse, Method, PathWithRegistry, PatternsByMethod, RouteWithRegistry } from '@tuyau/core/types'
import type { InferInput, SimpleError } from '@vinejs/vine/types'
import type { routes } from './index.ts'

export type ParamValue = string | number | bigint | boolean

export interface Registry {
  'health.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/health'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/health_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/health_controller').default['show']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/health_controller').default['show']>>>
    }
  }
  'cli.version': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/cli/version'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/cli_version').cliVersionQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/cli_version_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/cli_version_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/cli_version_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'auth.providers': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/auth/providers'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['providers']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['providers']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['providers']>>>
    }
  }
  'auth.session': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/auth/session'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['session']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['session']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['session']>>>
    }
  }
  'auth.logout': {
    methods: ["POST"]
    pattern: '/api/v1/auth/logout'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['logout']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['logout']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/auth_controller').default['logout']>>>
    }
  }
  'auth.oauth.redirect': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/auth/oauth/:provider/redirect'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { provider: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/oauth').oauthRedirectValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['redirect']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['redirect']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['redirect']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'auth.oauth.callback': {
    methods: ["POST"]
    pattern: '/api/v1/auth/oauth/:provider/callback'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/oauth').oauthCallbackValidator)>>
      paramsTuple: [ParamValue]
      params: { provider: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/oauth').oauthCallbackValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['callback']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['callback']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/oauth_controller').default['callback']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'account.profile': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/account/profile'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['show']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['show']>>>
    }
  }
  'account.profile.visibility': {
    methods: ["PATCH"]
    pattern: '/api/v1/account/profile/visibility'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/public_profile').updateProfileVisibilityValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/public_profile').updateProfileVisibilityValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['updateVisibility']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['updateVisibility']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['updateVisibility']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'account.profile.sharePreview': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/account/profile/share-preview'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/public_profile').publicProfileQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['sharePreview']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['sharePreview']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/profile_controller').default['sharePreview']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'public.leaderboard': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/public/leaderboard'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/public_profile').publicLeaderboardQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['leaderboard']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['leaderboard']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['leaderboard']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'public.profiles.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/public/profiles/:slug'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { slug: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/public_profile').publicProfileQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/public_profiles_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.sessions.store': {
    methods: ["POST"]
    pattern: '/api/v1/device-auth/sessions'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device_auth').createDeviceAuthSessionValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/device_auth').createDeviceAuthSessionValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['store']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.sessions.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/device-auth/sessions/:token'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { token: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/device_auth').deviceAuthTokenParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.sessions.approve': {
    methods: ["POST"]
    pattern: '/api/v1/device-auth/sessions/:token/approve'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device_auth').deviceAuthTokenParamValidator)>|InferInput<(typeof import('#validators/device_auth').approveDeviceAuthSessionValidator)>>
      paramsTuple: [ParamValue]
      params: { token: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device_auth').deviceAuthTokenParamValidator)>|InferInput<(typeof import('#validators/device_auth').approveDeviceAuthSessionValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['approve']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['approve']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['approve']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.sessions.deny': {
    methods: ["POST"]
    pattern: '/api/v1/device-auth/sessions/:token/deny'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device_auth').deviceAuthTokenParamValidator)>>
      paramsTuple: [ParamValue]
      params: { token: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device_auth').deviceAuthTokenParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['deny']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['deny']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['deny']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.poll': {
    methods: ["POST"]
    pattern: '/api/v1/device-auth/poll'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device_auth').pollDeviceAuthSessionValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/device_auth').pollDeviceAuthSessionValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['poll']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['poll']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['poll']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'deviceAuth.exchange': {
    methods: ["POST"]
    pattern: '/api/v1/device-auth/exchange'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device_auth').exchangeDeviceAuthCodeValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/device_auth').exchangeDeviceAuthCodeValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['exchange']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['exchange']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/device_auth_controller').default['exchange']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.index': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/devices'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/device').listDevicesQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['index']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['index']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['index']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.store': {
    methods: ["POST"]
    pattern: '/api/v1/devices'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device').createDeviceValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/device').createDeviceValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['store']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/devices/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.update': {
    methods: ["PATCH"]
    pattern: '/api/v1/devices/:id'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>|InferInput<(typeof import('#validators/device').updateDeviceValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>|InferInput<(typeof import('#validators/device').updateDeviceValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['update']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['update']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['update']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.rotateKey': {
    methods: ["POST"]
    pattern: '/api/v1/devices/:id/rotate-key'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['rotateKey']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['rotateKey']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['rotateKey']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.revoke': {
    methods: ["POST"]
    pattern: '/api/v1/devices/:id/revoke'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['revoke']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['revoke']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['revoke']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'devices.destroy': {
    methods: ["DELETE"]
    pattern: '/api/v1/devices/:id'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/device').deviceIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['destroy']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['destroy']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/devices_controller').default['destroy']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.index': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/organizations'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['index']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['index']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['index']>>>
    }
  }
  'organizations.store': {
    methods: ["POST"]
    pattern: '/api/v1/organizations'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').createOrganizationValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').createOrganizationValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['store']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['store']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.inviteLink': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/organizations/:id/invite-link'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['inviteLink']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['inviteLink']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['inviteLink']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.resetInviteLink': {
    methods: ["POST"]
    pattern: '/api/v1/organizations/:id/invite-link/reset'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['resetInviteLink']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['resetInviteLink']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['resetInviteLink']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.members.updateRole': {
    methods: ["PATCH"]
    pattern: '/api/v1/organizations/:id/members/:userId'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').organizationMemberParamsValidator)>|InferInput<(typeof import('#validators/organization').updateOrganizationMemberRoleValidator)>>
      paramsTuple: [ParamValue, ParamValue]
      params: { id: ParamValue; userId: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').organizationMemberParamsValidator)>|InferInput<(typeof import('#validators/organization').updateOrganizationMemberRoleValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['updateMemberRole']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['updateMemberRole']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['updateMemberRole']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.members.remove': {
    methods: ["DELETE"]
    pattern: '/api/v1/organizations/:id/members/:userId'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').organizationMemberParamsValidator)>>
      paramsTuple: [ParamValue, ParamValue]
      params: { id: ParamValue; userId: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').organizationMemberParamsValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['removeMember']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['removeMember']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['removeMember']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.transferOwnership': {
    methods: ["POST"]
    pattern: '/api/v1/organizations/:id/transfer-ownership'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/organization').transferOrganizationOwnershipValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/organization').transferOrganizationOwnershipValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['transferOwnership']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['transferOwnership']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['transferOwnership']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'organizations.leave': {
    methods: ["POST"]
    pattern: '/api/v1/organizations/:id/leave'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['leave']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['leave']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/organizations_controller').default['leave']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'invitations.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/invitations/:token'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { token: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').invitationTokenParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'invitations.accept': {
    methods: ["POST"]
    pattern: '/api/v1/invitations/:token/accept'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/organization').invitationTokenParamValidator)>>
      paramsTuple: [ParamValue]
      params: { token: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/organization').invitationTokenParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['accept']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['accept']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/invitations_controller').default['accept']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.overview.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/overview/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').overviewQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalOverview']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalOverview']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalOverview']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.overview.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/overview/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').overviewQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationOverview']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationOverview']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationOverview']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.realtime.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/realtime/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: {}
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRealtime']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRealtime']>>>
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRealtime']>>>
    }
  }
  'analytics.realtime.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/realtime/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRealtime']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRealtime']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRealtime']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.trend.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/trend/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').overviewTrendQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalTrend']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalTrend']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalTrend']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.trend.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/trend/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').overviewTrendQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrend']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrend']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrend']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.trends.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/trends/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').overviewQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrends']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrends']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationTrends']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.rankings.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/rankings/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').overviewTrendQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRankings']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRankings']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalRankings']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.rankings.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/rankings/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').overviewTrendQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRankings']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRankings']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationRankings']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.leaderboard.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/leaderboard/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').organizationLeaderboardQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationLeaderboard']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationLeaderboard']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationLeaderboard']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.heatmap.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/heatmap/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').overviewQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalHeatmap']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalHeatmap']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalHeatmap']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.heatmap.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/heatmap/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').overviewQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationHeatmap']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationHeatmap']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organizationHeatmap']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.modelsTools.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/models-tools/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').personalModelsToolsQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalModelsTools']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalModelsTools']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personalModelsTools']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.personal': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/personal'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/analytics').personalAnalyticsQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personal']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personal']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['personal']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'analytics.organization': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/analytics/organizations/:id'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { id: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/organization').organizationIdParamValidator)>|InferInput<(typeof import('#validators/analytics').organizationAnalyticsQueryValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organization']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organization']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_analytics_controller').default['organization']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'telemetry.labels': {
    methods: ["POST"]
    pattern: '/api/v1/telemetry/project-labels'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/project').labelsValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/project').labelsValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['register']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['register']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['register']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'projects.index': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/me/projects'
    types: {
      body: {}
      paramsTuple: []
      params: {}
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/project').listProjectsValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['index']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['index']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['index']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'projects.show': {
    methods: ["GET","HEAD"]
    pattern: '/api/v1/me/projects/:projectId'
    types: {
      body: {}
      paramsTuple: [ParamValue]
      params: { projectId: ParamValue }
      query: ExtractQueryForGet<InferInput<(typeof import('#validators/project').projectParamsValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['show']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['show']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'projects.update': {
    methods: ["PATCH"]
    pattern: '/api/v1/me/projects/:projectId'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/project').projectParamsValidator)>|InferInput<(typeof import('#validators/project').patchProjectValidator)>>
      paramsTuple: [ParamValue]
      params: { projectId: ParamValue }
      query: ExtractQuery<InferInput<(typeof import('#validators/project').projectParamsValidator)>|InferInput<(typeof import('#validators/project').patchProjectValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['update']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['update']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/projects_controller').default['update']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'ingest.realtime.store': {
    methods: ["POST"]
    pattern: '/api/v1/ingest/realtime'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/telemetry').ingestRealtimeValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/telemetry').ingestRealtimeValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeRealtime']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeRealtime']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeRealtime']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'ingest.turns.store': {
    methods: ["POST"]
    pattern: '/api/v1/ingest/turns'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/telemetry').ingestTurnValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/telemetry').ingestTurnValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurn']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurn']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurn']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
  'ingest.turns.storeBatch': {
    methods: ["POST"]
    pattern: '/api/v1/ingest/turns/batch'
    types: {
      body: ExtractBody<InferInput<(typeof import('#validators/telemetry').ingestTurnBatchValidator)>>
      paramsTuple: []
      params: {}
      query: ExtractQuery<InferInput<(typeof import('#validators/telemetry').ingestTurnBatchValidator)>>
      response: ExtractResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurnBatch']>>>
      errorResponse: ExtractErrorResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurnBatch']>>> | { status: 422; response: { errors: SimpleError[] } }
      rawResponse: ExtractRawResponse<Awaited<ReturnType<import('#controllers/telemetry_ingest_controller').default['storeTurnBatch']>>> | { status: 422; response: { errors: SimpleError[] } }
    }
  }
}

export namespace Route {
  export type Request<Name extends keyof typeof routes> = RouteWithRegistry.Request<typeof routes, Name>
  export type Response<Name extends keyof typeof routes> = RouteWithRegistry.Response<typeof routes, Name>
  export type Params<Name extends keyof typeof routes> = RouteWithRegistry.Params<typeof routes, Name>
  export type Body<Name extends keyof typeof routes> = RouteWithRegistry.Body<typeof routes, Name>
  export type Query<Name extends keyof typeof routes> = RouteWithRegistry.Query<typeof routes, Name>
  export type Error<Name extends keyof typeof routes> = RouteWithRegistry.Error<typeof routes, Name>
}

export namespace Path {
  export type Request<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Request<typeof routes, M, P>
  export type Response<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Response<typeof routes, M, P>
  export type Params<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Params<typeof routes, M, P>
  export type Body<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Body<typeof routes, M, P>
  export type Query<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Query<typeof routes, M, P>
  export type Error<M extends Method, P extends PatternsByMethod<typeof routes, M>> =
    PathWithRegistry.Error<typeof routes, M, P>
}
