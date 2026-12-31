import type { HttpContext } from '@adonisjs/core/http'
import { test } from '@japa/runner'
import { readBrowserUserId } from '#auth/session/browser_session'
import RotatingRememberMeTokensProvider from '#auth/session/rotating_remember_me_tokens_provider'
import AuthController from '#controllers/auth_controller'
import OAuthController from '#controllers/oauth_controller'
import User from '#models/user'
import type UserRepository from '#repositories/user_repository'
import type AuthSessionService from '#services/auth_session_service'
import type OAuthService from '#services/oauth_service'
import { makeUser, MemoryTokens } from '#tests/unit/remember_me_fixtures'

test.group('Browser authentication', (group) => {
  const user = makeUser(1)
  const other = makeUser(2)
  let repository: MemoryTokens

  group.each.setup(() => {
    const original = User.rememberMeTokens
    repository = new MemoryTokens()
    User.rememberMeTokens = new RotatingRememberMeTokensProvider(repository, 30)
    return () => {
      User.rememberMeTokens = original
    }
  })

  test('OAuth replaces the prior browser family after check rotates it, even across accounts', async ({
    assert,
  }) => {
    const tokens = User.rememberMeTokens
    const incoming = await tokens.create(user, '30d')
    const separate = await tokens.create(user, '30d')
    const oauth = {
      async completeCallback(
        _provider: string,
        _payload: unknown,
        _transaction: unknown,
        id: number
      ) {
        assert.equal(id, user.id)
        return { user: other, nextPath: '/' }
      },
    } as unknown as OAuthService
    const profiles = {
      buildUserProfile: async () => ({ id: other.id }),
    } as unknown as AuthSessionService
    const guard = {
      user,
      rememberMeKeyName: 'remember_web',
      check: async () => {
        await tokens.recycle(user, incoming.identifier, '30d')
        return true
      },
      login: async (account: User, remember: boolean) => {
        assert.equal(account.id, other.id)
        assert.isTrue(remember)
        await tokens.create(account, '30d')
      },
    }
    await new OAuthController(oauth, profiles).callback({
      auth: { use: () => guard },
      session: { pull: () => ({}) },
      request: {
        body: () => ({}),
        validateUsing: async () => ({ provider: 'github' }),
        encryptedCookie: (key: string) => key === 'remember_web' && incoming.value!.release(),
        header: () => null,
      },
      params: { provider: 'github' },
      serialize: (value: unknown) => value,
    } as unknown as HttpContext)
    assert.equal(repository.rows.size, 2)
    assert.isNotNull(await tokens.verify(separate.value!))
    assert.isNull(await tokens.verify(incoming.value!))
    assert.equal(
      [...repository.rows.values()].filter((row) => row.tokenable_id === other.id).length,
      1
    )
  })

  test('logout checks first and always clears browser state, including anonymous requests', async ({
    assert,
  }) => {
    const controller = new AuthController({} as OAuthService, {} as AuthSessionService)
    for (const authenticated of [false, true]) {
      const calls: string[] = []
      const guard = {
        async check() {
          calls.push('check')
          return authenticated
        },
        async logout() {
          calls.push('logout')
        },
      }
      const result = await controller.logout({
        auth: { use: () => guard },
        serialize: (value: unknown) => value,
      } as unknown as HttpContext)
      assert.deepEqual(calls, ['check', 'logout'])
      assert.deepEqual(result, { loggedOut: true })
    }
  })

  test('read-only upgrades prefer a live session and verify the cookie and account without rotation', async ({
    assert,
  }) => {
    const tokens = User.rememberMeTokens
    const token = await tokens.create(user, '30d')
    const before = structuredClone([...repository.rows.values()])
    const users = {
      findById: async (id: number) => [user, other].find((u) => u.id === id) ?? null,
    } as UserRepository
    const context = (id?: number, cookie?: string) =>
      ({
        auth: { use: () => ({ sessionKeyName: 'auth_web', rememberMeKeyName: 'remember_web' }) },
        session: { get: (key: string) => key === 'auth_web' && id },
        request: { encryptedCookie: (key: string) => key === 'remember_web' && cookie },
      }) as unknown as HttpContext

    const cookie = token.value!.release()
    assert.equal(await readBrowserUserId(context(other.id, cookie), users), other.id)
    assert.equal(await readBrowserUserId(context(undefined, cookie), users), user.id)
    assert.deepEqual([...repository.rows.values()], before)
    await assert.rejects(() => readBrowserUserId(context(999), users))
    await assert.rejects(() => readBrowserUserId(context(undefined, 'invalid'), users))
    const missing = await tokens.create(makeUser(999), '30d')
    await assert.rejects(() =>
      readBrowserUserId(context(undefined, missing.value!.release()), users)
    )
    repository.rows.get(Number(token.identifier))!.expires_at = new Date(0)
    await assert.rejects(() => readBrowserUserId(context(undefined, cookie), users))
  })
})
