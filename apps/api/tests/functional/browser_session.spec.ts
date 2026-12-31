import { errors } from '@adonisjs/auth'
import { Secret } from '@adonisjs/core/helpers'
import string from '@adonisjs/core/helpers/string'
import app from '@adonisjs/core/services/app'
import db from '@adonisjs/lucid/services/db'
import { test } from '@japa/runner'
import User from '#models/user'
import OAuthService from '#services/oauth_service'
import env from '#start/env'

test.group('Persistent browser login (functional)', (group) => {
  let user: User
  const tokens = User.rememberMeTokens
  const rows = () => db.from('remember_me_tokens').where('tokenable_id', user.id)

  group.each.setup(async () => {
    user = await User.create({ displayName: 'Persistent browser login' })
    return () => user.delete()
  })

  test('parallel HTTP refreshes issue usable HttpOnly siblings and logout revokes just that family', async ({
    client,
    assert,
  }) => {
    const first = await tokens.create(user, '30d')
    const separate = await tokens.create(user, '30d')
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        client
          .get('/api/v1/auth/session')
          .withEncryptedCookie('remember_web', first.value!.release())
      )
    )
    const cookies = new Set<string>()
    for (const response of responses) {
      response.assertStatus(200)
      response.assertSession('auth_web', user.id)
      const session = response.cookie('adonis-session')!
      const cookie = response.cookie('remember_web')!
      assert.isTrue(session.httpOnly)
      assert.equal(session.maxAge, string.seconds.parse(env.get('SESSION_AGE') ?? '2h'))
      assert.isTrue(cookie.httpOnly)
      assert.equal(cookie.maxAge, string.seconds.parse(env.get('REMEMBER_ME_TOKEN_AGE') ?? '30d'))
      cookies.add(cookie.value)
      assert.isNotNull(await tokens.verify(new Secret(cookie.value)))
    }
    assert.equal(cookies.size, 10)
    const logout = await client
      .post('/api/v1/auth/logout')
      .withEncryptedCookie('remember_web', [...cookies][0])
    logout.assertStatus(200)
    logout.assertSessionMissing('auth_web')
    assert.isEmpty(logout.cookie('remember_web')!.value)
    assert.deepEqual(await rows().select('id'), [{ id: separate.identifier }])
  })

  test('OAuth callback replaces a middleware-rotated family with one persistent login', async ({
    client,
    assert,
  }) => {
    const previous = await tokens.create(user, '30d')
    const other = await tokens.create(user, '30d')
    const oauth = await app.container.make(OAuthService)
    oauth.completeCallback = async () => ({ user, nextPath: '/' })
    app.container.swap(OAuthService, () => oauth)
    try {
      const response = await client
        .post('/api/v1/auth/oauth/github/callback')
        .withEncryptedCookie('remember_web', previous.value!.release())
        .json({ code: 'test', state: 'test' })
      response.assertStatus(200)
      response.assertSession('auth_web', user.id)
      const cookie = response.cookie('remember_web')!
      assert.isTrue(cookie.httpOnly)
      assert.isNotNull(await tokens.verify(new Secret(cookie.value)))
      assert.isNull(await tokens.verify(previous.value!))
      assert.isNotNull(await tokens.verify(other.value!))
      assert.lengthOf(await rows(), 2)
    } finally {
      app.container.restore(OAuthService)
    }
  })

  test('anonymous logout expires a corrupt remember cookie', async ({ client, assert }) => {
    const response = await client
      .post('/api/v1/auth/logout')
      .withEncryptedCookie('remember_web', 'invalid')
    response.assertStatus(200)
    assert.isEmpty(response.cookie('remember_web')!.value)
  })

  test('a stale rotation commits family revocation before throwing', async ({ assert }) => {
    const first = await tokens.create(user, '30d')
    const next = await tokens.recycle(user, first.identifier, '30d')
    await rows()
      .where('id', Number(first.identifier))
      .update({ grace_expires_at: new Date(0) })
    await assert.rejects(
      () => tokens.recycle(user, first.identifier, '30d'),
      errors.E_UNAUTHORIZED_ACCESS
    )
    assert.isNull(await tokens.verify(next.value!))
    assert.isEmpty(await rows())
  })

  test('simultaneous logout and refresh of a sibling cannot leave a live token', async ({
    assert,
  }) => {
    const first = await tokens.create(user, '30d')
    const next = await tokens.recycle(user, first.identifier, '30d')
    const [rotation, deletion] = await Promise.allSettled([
      tokens.recycle(user, next.identifier, '30d'),
      tokens.delete(user, first.identifier),
    ])
    assert.equal(deletion.status, 'fulfilled')
    if (rotation.status === 'rejected')
      assert.instanceOf(rotation.reason, errors.E_UNAUTHORIZED_ACCESS)
    assert.isEmpty(await rows())
  })
})
