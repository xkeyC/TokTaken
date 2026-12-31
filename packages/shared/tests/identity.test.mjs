import assert from 'node:assert/strict'
import test from 'node:test'
import {
  E_CLIENT_UPGRADE_REQUIRED, identityVersion, isLabelRevision, isMaskedLabel, isWireId,
  normalizeProjectAlias, resolveProjectDisplayName, uuidToWireId, wireIdToUuid,
} from '../dist/index.js'

test('v2 protocol and UUID containers preserve every bit', () => {
  assert.equal(identityVersion, 2)
  assert.equal(E_CLIENT_UPGRADE_REQUIRED, 'E_CLIENT_UPGRADE_REQUIRED')
  for (const id of ['800000001234abcd0000abcdef012345', '0b2e1ffa30d6b9ad7700d3b85366c3ca',
    '0'.repeat(32), 'f'.repeat(32)]) {
    assert.ok(isWireId(id))
    assert.equal(uuidToWireId(wireIdToUuid(id).toUpperCase()), id)
  }
  assert.equal(wireIdToUuid('800000001234abcd0000abcdef012345'), '80000000-1234-abcd-0000-abcdef012345')
  for (const value of [null, [], 'A'.repeat(32), '0'.repeat(31), 'g'.repeat(32), '0'.repeat(32) + '\n']) {
    assert.equal(isWireId(value), false)
    assert.throws(() => wireIdToUuid(value), TypeError)
  }
  assert.throws(() => uuidToWireId('0'.repeat(32)), TypeError)
  assert.throws(() => uuidToWireId('0000-00000000-0000-0000-000000000000'), TypeError)
})

test('label validation accepts full state and enforces bytes without pattern checks', () => {
  for (const label of [null, '', 'no stars', '😀'.repeat(32)]) assert.ok(isMaskedLabel(label))
  for (const label of [undefined, false, '😀'.repeat(32) + 'a']) assert.equal(isMaskedLabel(label), false)
  for (const char of ['\n', '\r', '\t', '\0', '\x7f', '\x85', '\u2028', '\u2029']) {
    assert.equal(isMaskedLabel('a' + char), false)
    assert.equal(normalizeProjectAlias(char + 'a'), undefined)
  }
  assert.ok(isLabelRevision(1700000000000))
  for (const n of [NaN, -1, 0.5, 2 ** 53, '1']) assert.equal(isLabelRevision(n), false)
})

test('alias clearing, trimming, grapheme count and independent byte budget', () => {
  for (const value of [null, '', '　 ']) assert.equal(normalizeProjectAlias(value), null)
  assert.equal(normalizeProjectAlias(42), undefined)
  const alias = 'e\u0301'.repeat(63) + '👩🏽‍💻'
  assert.equal(normalizeProjectAlias('  ' + alias + '　'), alias)
  assert.equal(normalizeProjectAlias(alias + 'a'), undefined)
  const limit = '😀' + '\u0301'.repeat(254)
  assert.equal(normalizeProjectAlias(limit), limit)
  assert.equal(normalizeProjectAlias(limit + 'a'), undefined)
})

test('project display priority and unclassified events', () => {
  const id = '3e134aa70a2f26692776b5c7fb29a622'
  assert.equal(resolveProjectDisplayName(id, { alias: 'A', maskedLabel: 'To****en' }), 'A')
  assert.equal(resolveProjectDisplayName(id, { alias: null, maskedLabel: 'To****en' }), 'To****en')
  assert.equal(resolveProjectDisplayName(id), '项目 3e134aa7')
  assert.equal(resolveProjectDisplayName('0'.repeat(32)), '项目 00000000')
  assert.equal(resolveProjectDisplayName(null, { alias: 'A' }), '未归类项目')
})

test('plain tag values exclude paths, URLs, repository slugs and addresses', async () => {
  const { isAllowedTelemetryTag } = await import('../dist/index.js')
  for (const value of ['build', 'gpt-5.2', 'codex_cli_rs', 'priority', 'openai-responses'])
    assert.equal(isAllowedTelemetryTag('agent', value), true, value)
  for (const value of [
    'owner/SecretRepo',
    '/Users/someone/SecretRepo',
    'C:\\Users\\someone\\SecretRepo',
    'https://example.test/repo',
    'someone@example.test',
    '.hidden',
    'has space',
    '',
    'x'.repeat(65),
  ])
    assert.equal(isAllowedTelemetryTag('agent', value), false, value)
  assert.equal(isAllowedTelemetryTag('unknownKey', 'build'), false)
})
