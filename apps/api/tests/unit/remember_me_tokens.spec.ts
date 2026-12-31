import { createHash } from 'node:crypto'
import { mock } from 'node:test'
import { errors } from '@adonisjs/auth'
import { RememberMeToken } from '@adonisjs/auth/session'
import { Secret } from '@adonisjs/core/helpers'
import { test } from '@japa/runner'
import RotatingRememberMeTokensProvider from '#auth/session/rotating_remember_me_tokens_provider'
import { makeUser, MemoryTokens } from '#tests/unit/remember_me_fixtures'

const user = makeUser(1)
const other = makeUser(2)

function setup() {
  const repository = new MemoryTokens()
  const tokens = new RotatingRememberMeTokensProvider(repository, 30)
  const row = (token: RememberMeToken) => repository.rows.get(Number(token.identifier))!
  return { tokens, repository, row }
}

function wrongSecret(token: RememberMeToken) {
  return new Secret(token.value!.release().split('.')[0] + '.d3Jvbmc')
}

test.group('Rotating remember-me tokens', (group) => {
  group.each.setup(() => {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
    return () => mock.timers.reset()
  })

  test('round-trips Adonis tokens, stores only SHA-256 and expires at the exact deadline', async ({
    assert,
  }) => {
    const { tokens, row } = setup()
    const token = await tokens.create(user, '30d')
    const decoded = RememberMeToken.decode(token.value!.release())!
    const digest = createHash('sha256').update(decoded.secret.release()).digest('hex')
    assert.equal(row(token).hash, digest)
    assert.notInclude(JSON.stringify(row(token)), decoded.secret.release())
    const verified = await tokens.verify(token.value!)
    assert.equal(verified?.tokenableId, user.id)
    assert.isUndefined(verified?.value)
    assert.isNull(await tokens.verify(wrongSecret(token)))
    for (const value of ['invalid', 'eA.eA', 'OTk5OTk5OTk5OQ.eA']) {
      assert.isNull(await tokens.verify(new Secret(value)))
    }
    mock.timers.tick(30 * 86_400_000)
    assert.isNull(await tokens.verify(token.value!))
    await assert.rejects(
      () => tokens.recycle(user, token.identifier, '30d'),
      errors.E_UNAUTHORIZED_ACCESS
    )
  })

  test('locks rotation to the owner and preserves the original expiry and grace deadline', async ({
    assert,
  }) => {
    const { tokens, row } = setup()
    const first = await tokens.create(user, '30d')
    await assert.rejects(
      () => tokens.recycle(other, first.identifier, '30d'),
      errors.E_UNAUTHORIZED_ACCESS
    )
    assert.equal(await tokens.delete(other, first.identifier), 0)
    assert.isNull(row(first).rotated_at)
    mock.timers.tick(5000)
    const next = await tokens.recycle(user, first.identifier, '30d')
    assert.equal(row(first).rotated_at?.getTime(), Date.now())
    assert.equal(row(first).grace_expires_at?.getTime(), Date.now() + 30_000)
    assert.deepEqual(row(first).expires_at, first.expiresAt)
    assert.equal(next.expiresAt.getTime(), first.expiresAt.getTime() + 5000)
    assert.equal(row(next).family_id, row(first).family_id)
    assert.isNull(row(next).rotated_at)
    assert.isNull(row(next).grace_expires_at)
  })

  test('ten parallel refreshes and one at the inclusive deadline all yield valid siblings', async ({
    assert,
  }) => {
    const { tokens, row } = setup()
    const first = await tokens.create(user, '30d')
    const refresh = () => tokens.recycle(user, first.identifier, '30d')
    const siblings = await Promise.all(Array.from({ length: 10 }, refresh))
    const deadline = row(first).grace_expires_at!
    mock.timers.tick(30_000)
    assert.isNotNull(await tokens.verify(first.value!))
    siblings.push(await refresh())
    assert.equal(new Set(siblings.map((token) => token.identifier)).size, 11)
    assert.deepEqual(row(first).grace_expires_at, deadline)
    mock.timers.tick(1)
    for (const token of siblings) {
      assert.equal(row(token).family_id, row(first).family_id)
      assert.isNotNull(await tokens.verify(token.value!))
    }
  })

  test('bounds a grace burst without invalidating already issued cookies', async ({ assert }) => {
    const { tokens, repository } = setup()
    const first = await tokens.create(user, '30d')
    const refresh = () => tokens.recycle(user, first.identifier, '30d')
    const siblings = await Promise.all(Array.from({ length: 32 }, refresh))
    await assert.rejects(refresh, errors.E_UNAUTHORIZED_ACCESS)
    assert.equal(repository.rows.size, 33)
    assert.isNotNull(await tokens.verify(siblings[0].value!))
  })

  test('only a matching post-grace secret revokes the family, including descendants', async ({
    assert,
  }) => {
    const { tokens, repository } = setup()
    const first = await tokens.create(user, '30d')
    const otherBrowser = await tokens.create(user, '30d')
    const next = await tokens.recycle(user, first.identifier, '30d')
    await tokens.recycle(user, first.identifier, '30d')
    const active = await tokens.recycle(user, next.identifier, '30d')
    mock.timers.tick(30_001)
    assert.isNull(await tokens.verify(wrongSecret(first)))
    assert.isNotNull(await tokens.verify(active.value!))
    assert.isNull(await tokens.verify(first.value!))
    assert.isNull(await tokens.verify(active.value!))
    assert.deepEqual([...repository.rows.keys()], [otherBrowser.identifier])
  })

  test('commits revocation if grace expires between verify and recycle, including a missing deadline', async ({
    assert,
  }) => {
    const { tokens, repository, row } = setup()
    for (const missing of [true, false]) {
      const first = await tokens.create(user, '30d')
      await tokens.recycle(user, first.identifier, '30d')
      assert.isNotNull(await tokens.verify(first.value!))
      if (missing) row(first).grace_expires_at = null
      else mock.timers.tick(30_001)
      await assert.rejects(
        () => tokens.recycle(user, first.identifier, '30d'),
        errors.E_UNAUTHORIZED_ACCESS
      )
      assert.equal(repository.rows.size, 0)
      await assert.rejects(
        () => tokens.recycle(user, first.identifier, '30d'),
        errors.E_UNAUTHORIZED_ACCESS
      )
    }
  })

  test('logout with the incoming cookie revokes every sibling and sign-out-all is user scoped', async ({
    assert,
  }) => {
    const { tokens, repository } = setup()
    const incoming = await tokens.create(user, '30d')
    const otherBrowser = await tokens.create(user, '30d')
    const unrelated = await tokens.create(other, '30d')
    await tokens.recycle(user, incoming.identifier, '30d')
    await tokens.recycle(user, incoming.identifier, '30d')
    const verified = await tokens.verify(incoming.value!)
    assert.equal(await tokens.delete(user, verified!.identifier), 3)
    assert.isNotNull(await tokens.verify(otherBrowser.value!))
    assert.equal(await tokens.deleteAllForUser(user), 1)
    assert.deepEqual([...repository.rows.keys()], [unrelated.identifier])
  })

  test('create and recycle prune only expired rows owned by the user, preserving replay evidence', async ({
    assert,
  }) => {
    const { tokens, row } = setup()
    const first = await tokens.create(user, '1d')
    const expired = await tokens.create(user, 60)
    const unrelated = await tokens.create(other, 60)
    const next = await tokens.recycle(user, first.identifier, '1d')
    mock.timers.tick(60_000)
    const short = await tokens.create(user, 1)
    assert.isUndefined(row(expired))
    assert.isDefined(row(unrelated))
    mock.timers.tick(1000)
    await tokens.recycle(user, next.identifier, '1d')
    assert.isUndefined(row(short))
    assert.isDefined(row(first))
    assert.isNull(await tokens.verify(first.value!))
    assert.isUndefined(row(next))
  })
})
