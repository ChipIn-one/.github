import assert from 'node:assert/strict';
import test from 'node:test';

import { inertJson, inertText } from './inert-text.mjs';
import { ACTIONS_BOT, accountLogin, isKnownAccount, knownAccounts } from './known-accounts.mjs';

test('known accounts are the registry owners and the Actions bot', () => {
  assert.deepEqual([...knownAccounts()].sort(), ['github-actions[bot]', 'olegbal', 'syllik']);
  assert.ok(knownAccounts({ repositories: [{ owner: 'someone' }, { owner: null }] }).has('someone'));
  assert.equal(knownAccounts({ repositories: [{ owner: null }] }).size, 1);
});

test('REST and GraphQL shapes of one account give one login', () => {
  assert.equal(accountLogin({ login: 'github-actions[bot]', type: 'Bot' }), ACTIONS_BOT);
  assert.equal(accountLogin({ login: 'github-actions', __typename: 'Bot' }), ACTIONS_BOT);
  for (const login of ['syllik', 'olegbal']) {
    assert.ok(isKnownAccount({ login, type: 'User' }));
    assert.ok(isKnownAccount({ login, __typename: 'User' }));
  }
});

test('other, look-alike, deleted and kindless accounts are not known', () => {
  for (const account of [
    { login: 'external-user', type: 'User' }, { login: 'external-user', __typename: 'User' },
    { login: 'github-actions', type: 'User' }, { login: 'github-actions', __typename: 'User' },
    { login: 'github-actions[bot]', type: 'User' }, { login: 'github-actions[bot]', __typename: 'User' },
    { login: 'syllik', __typename: 'Bot' }, { login: 'syllik[bot]', type: 'Bot' },
    { login: 'syllik', __typename: 'Mannequin' }, { login: 'syllik', type: 'Organization' }, { login: 'syllik-', type: 'User' },
    { login: 'other-app', __typename: 'Bot' }, { login: 'ghost', type: 'User' }, { login: 'syllik' }, { type: 'User' }, {}, null, undefined,
  ]) assert.equal(isKnownAccount(account), false, JSON.stringify(account));
});

test('inertText is one line in one code span without comment delimiters', () => {
  assert.equal(inertText('plain text: x_y'), '`plain text: x_y`');
  assert.equal(inertText('a`b\n\n## c\r- d\u2028e'), "`a'b ## c - d e`");
  assert.equal(inertText(3), '`3`');
  assert.equal(inertText(' \n'), '`(empty)`');
  for (const value of ['<!-- m -->', '<!--->', '<!\u200b-- x --\u200b>', '``` @syllik [x](y) <b>', '<!-- '.repeat(3)]) {
    const text = inertText(value);
    assert.doesNotMatch(text, /<!--|-->|\n/);
    assert.match(text, /^`[^`]+`$/);
  }
});

test('inertJson parses back to the same value without comment delimiters', () => {
  const value = { a: '--> <!-- x', b: [1, null, '\\u003c <'] };
  assert.deepEqual(JSON.parse(inertJson(value)), value);
  assert.doesNotMatch(inertJson(value), /[<>]/);
});
