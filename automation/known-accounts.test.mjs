import assert from 'node:assert/strict';
import test from 'node:test';

import { inertJson, inertText } from './inert-text.mjs';
import { ACTIONS_BOT, AGENT_ACCOUNT, accountLogin, countedLinkedPullRequests, isKnownAccount, knownAccounts, linkedPullRequestCounts } from './known-accounts.mjs';

test('known accounts are the registry owners, the agents\' App and the Actions bot', () => {
  assert.deepEqual([...knownAccounts()].sort(), ['deep-dark-billy[bot]', 'github-actions[bot]', 'olegbal', 'syllik']);
  assert.ok(knownAccounts({ repositories: [{ owner: 'someone' }, { owner: null }] }).has('someone'));
  assert.equal(knownAccounts({ repositories: [{ owner: null }] }).size, 2);
  assert.ok(Number.isSafeInteger(AGENT_ACCOUNT.id) && AGENT_ACCOUNT.id > 0, 'the id of the bot user');
});

test('REST and GraphQL shapes of one account give one login', () => {
  assert.equal(accountLogin({ login: 'github-actions[bot]', type: 'Bot' }), ACTIONS_BOT);
  assert.equal(accountLogin({ login: 'github-actions', __typename: 'Bot' }), ACTIONS_BOT);
  for (const login of ['syllik', 'olegbal']) {
    assert.ok(isKnownAccount({ login, type: 'User' }));
    assert.ok(isKnownAccount({ login, __typename: 'User' }));
  }
});

test('other, deleted and kindless accounts are not known', () => {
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

const OURS = 'ChipIn-one/chipin-frontend';
const linked = (fields = {}) => ({
  author: { __typename: 'User', login: 'external-user' }, mergedAt: null,
  repository: { nameWithOwner: OURS }, headRepository: { nameWithOwner: 'external-user/chipin-frontend' }, ...fields,
});
const without = key => { const node = linked(); delete node[key]; return node; };
const elsewhere = { repository: { nameWithOwner: 'external-user/other' }, headRepository: { nameWithOwner: 'external-user/other' } };
const MERGED_AT = '2026-10-01T10:00:00Z';

test('a linked pull request counts by its author, its branch or its merge', () => {
  for (const [label, node, counts] of [
    ['unknown author, other head repository', linked(), false],
    ['unknown author, deleted head repository', linked({ headRepository: null }), false],
    ['deleted author, other head repository', linked({ author: null }), false],
    ['another app, other head repository', linked({ author: { __typename: 'Bot', login: 'other-app' } }), false],
    ['unknown author, repository of another owner', linked(elsewhere), false],
    ['unknown author, merged in a repository of another owner', linked({ ...elsewhere, mergedAt: MERGED_AT }), false],
    ['owner name is matched whole', linked({ repository: { nameWithOwner: 'ChipIn-one-2/x' }, headRepository: { nameWithOwner: 'ChipIn-one-2/x' } }), false],
    ['unknown author, merged', linked({ mergedAt: MERGED_AT }), true],
    ['deleted author and head repository, merged', linked({ author: null, headRepository: null, mergedAt: MERGED_AT }), true],
    ['registry owner, other head repository', linked({ author: { __typename: 'User', login: 'olegbal' } }), true],
    ['registry owner, repository of another owner', linked({ ...elsewhere, author: { __typename: 'User', login: 'syllik' } }), true],
    ['Actions bot, other head repository', linked({ author: { __typename: 'Bot', login: 'github-actions' } }), false],
    ['Actions bot, repository of another owner', linked({ ...elsewhere, author: { __typename: 'Bot', login: 'github-actions' } }), false],
    ['Actions bot, same repository', linked({ author: { __typename: 'Bot', login: 'github-actions' }, headRepository: { nameWithOwner: OURS } }), true],
    ['Dependabot, same repository', linked({ author: { __typename: 'Bot', login: 'dependabot' }, headRepository: { nameWithOwner: OURS } }), true],
    ['unknown author, same repository', linked({ headRepository: { nameWithOwner: OURS } }), true],
    ['deleted author, same repository', linked({ author: null, headRepository: { nameWithOwner: OURS } }), true],
    ['another repository of ours', linked({ repository: { nameWithOwner: 'ChipIn-one/x' }, headRepository: { nameWithOwner: 'ChipIn-one/x' } }), true],
  ]) assert.equal(linkedPullRequestCounts(node, OURS), counts, label);
});

test('a linked pull request with a missing or malformed field counts', () => {
  for (const node of [
    ...['author', 'mergedAt', 'repository', 'headRepository'].map(without), null, {},
    linked({ author: {} }), linked({ author: { login: 'external-user' } }), linked({ author: { __typename: 'User' } }),
    linked({ repository: null }), linked({ repository: {} }), linked({ headRepository: {} }),
  ]) assert.equal(linkedPullRequestCounts(node, OURS), true, JSON.stringify(node));
});

test('the total of a linked pull request list goes down by exactly the rows left out', () => {
  const own = linked({ headRepository: { nameWithOwner: OURS } });
  assert.deepEqual(countedLinkedPullRequests({ totalCount: 3, nodes: [linked(), own, linked()] }, OURS), { totalCount: 1, nodes: [own] });
  assert.deepEqual(countedLinkedPullRequests({ totalCount: 5, nodes: [linked(), own] }, OURS), { totalCount: 4, nodes: [own] });
  assert.deepEqual(countedLinkedPullRequests({ totalCount: 0, nodes: [] }, OURS), { totalCount: 0, nodes: [] });
});
