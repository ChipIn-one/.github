import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CompletionBlocked } from './completion.mjs';
import { OwnError, WITHHELD, isPublicRepository, isPublicRun, isPublishable, mayPublish, mentionsPrivate, visibleErrorText } from './public-output.mjs';
import { loadRegistry } from './registry.mjs';

const META = 'ChipIn-one/.github';
const FE = 'ChipIn-one/chipin-frontend';
const PUBLIC = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: META };

test('visibility comes from the registry; an unknown repository or value counts as private', () => {
  assert.equal(isPublicRepository(META), true);
  for (const name of [FE, 'ChipIn-one/not-registered', '', null, undefined]) assert.equal(isPublicRepository(name), false, String(name));
  const odd = { repositories: [{ repository: META, visibility: 'internal' }] };
  assert.equal(isPublicRepository(META, odd), false);
  assert.equal(mentionsPrivate(`${META}#1`, odd), true);
});

test('the run decides: public or unknown repository is public output, private repository and local runs are not', () => {
  assert.equal(isPublicRun(PUBLIC), true);
  assert.equal(isPublicRun({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/not-registered' }), true);
  assert.equal(isPublicRun({ GITHUB_ACTIONS: 'true' }), true);
  assert.equal(isPublicRun({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: FE }), false);
  assert.equal(isPublicRun({}), false);
  assert.equal(mayPublish(FE, 'x', { env: {} }), true);
  assert.equal(mayPublish(FE, 'x', { env: { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: FE } }), true);
  assert.equal(mayPublish(FE, 'x', { env: PUBLIC }), false);
  assert.equal(mayPublish(META, 'x', { env: PUBLIC }), true);
  assert.equal(mayPublish(META, [`${FE}#1`], { env: PUBLIC }), false);
});

test('mentionsPrivate finds full, short, URL and API references, and passes public ones', () => {
  for (const text of [`blocked by ${FE}#7`, 'Blocked by: chipin-backend#7', 'CHIPIN-ONE/CHIPIN-FRONTEND', 'https://github.com/other/thing/issues/1',
    'other/thing#1', 'GET /repos/ChipIn-one/not-registered/issues -> 404', { a: [`${FE}#7`] }]) assert.equal(mentionsPrivate(text), true, JSON.stringify(text));
  for (const text of [`${META}#7`, `see ${META}.`, `https://github.com/${META}/issues/1`, `https://api.github.com/repos/${META}/issues`, `https://github.com/${META}.git`,
    'PR #12 (abc1234)', '', null]) assert.equal(mentionsPrivate(text), false, JSON.stringify(text));
});

test('encoded separators, ids and short references are recognised', () => {
  for (const text of ['new-private#7', 'repo ChipIn-one%2Fnew-private', 'ChipIn-one%252Fnew-private', 'ChipIn-one\\/new-private', 'https:\\/\\/github.com\\/other\\/thing',
    'new-private%237', 'GET /repositories/998/issues/7', 'план#7', { a: ['x', { b: 'new-private#7' }] }]) assert.equal(mentionsPrivate(text), true, JSON.stringify(text));
  for (const text of ['.github#7', 'Issue #7', '#7', { a: ['line\n#7'] }, `ChipIn-one%2F.github#7`]) assert.equal(mentionsPrivate(text), false, JSON.stringify(text));
});

test('error text: only messages of our own classes that quote nothing are whole; otherwise code and HTTP status', () => {
  const shown = (error, env = PUBLIC, subject = META, registry = undefined) => visibleErrorText(error, subject, { env, registry });
  const own = text => new OwnError(text);
  assert.equal(shown(own('bad flag')), 'bad flag');
  assert.equal(shown(new CompletionBlocked('X', 'own words')), 'own words');
  for (const text of ['#123 is open', 'Quoted private title', 'I_kwDOabc123', 'GET /repositories/998/issues/7', 'new-private#7', 'ChipIn-one%2Fnew-private', 'bad flag']) {
    assert.equal(shown(new Error(text)), `ERROR: ${WITHHELD}`, text);
  }
  assert.equal(shown(new TypeError('fetch failed', { cause: Object.assign(new Error('quoted'), { code: 'ECONNRESET' }) })), `TypeError ECONNRESET: ${WITHHELD}`);
  assert.equal(shown(Object.assign(new Error('quoted'), { name: 'Quoted title', code: 'quoted text', cause: { code: 'quoted text' } })), `ERROR: ${WITHHELD}`, 'only constants');
  assert.equal(shown('Quoted private title'), `ERROR: ${WITHHELD}`, 'a thrown string');
  assert.equal(shown(new Error('GraphQL -> 502: quoted private title')), `ERROR: ${WITHHELD}, HTTP 502`);
  assert.equal(shown(new CompletionBlocked('UNREADABLE', 'Deployments are unreadable: quoted private title')), `UNREADABLE: ${WITHHELD}`, 'an own message that wraps another error');
  assert.equal(shown(own('GET /x -> 403: quoted')), `ERROR: ${WITHHELD}, HTTP 403`);
  assert.equal(shown(own('waits for new-private#7')), `ERROR: ${WITHHELD}`);
  assert.equal(shown(own('bad flag'), PUBLIC, FE), `ERROR: ${WITHHELD}`, 'private subject');
  assert.equal(shown(own('bad flag'), PUBLIC, null), `ERROR: ${WITHHELD}`);
  assert.equal(shown(own('bad flag'), PUBLIC, META, {}), `ERROR: ${WITHHELD}`, 'unusable registry');
  assert.equal(shown(new Error('quoted'), { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: FE }), 'quoted');
  assert.equal(shown(new Error('quoted'), {}), 'quoted');
});

test('isPublishable refuses text that carries the message of another error', () => {
  for (const text of ['Target x is unreadable: quoted', 'Issue read failed: quoted', 'cannot compare a with b (quoted)', 'Write failed for a|b: quoted', 'The plan could not be read: quoted']) assert.equal(isPublishable(text), false, text);
  for (const text of ['Missing single Task identity', 'Todo -> In Progress', 'Merged with a failed required check']) assert.equal(isPublishable(text), true, text);
});

test('the CLIs send their last error through the filter', async () => {
  const run = (script, args, env) => new Promise(done => {
    execFile(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => done(stderr));
  });
  const flag = `${FE}#7-title`;
  const cases = [
    ['relationships.mjs', ['reconcile', flag]],
    ['conformance.mjs', ['audit', flag]],
    ['completion.mjs', [flag], { CHIPIN_COMPLETION_WRITE: '1', CHIPIN_CANONICAL_WRITE_TOKEN: 'x' }],
    ['issue-intake.mjs', ['plan', 'reconcile', `${FE}#7`, flag]],
    ['issue-intake-request.mjs', [flag, flag]],
    ['issue-admission-pr.mjs', ['--repository', FE, '--pr', '1', '--config', `/nonexistent/${flag}`]],
    ['development-link.mjs', [flag]],
  ];
  await Promise.all(cases.map(async ([script, args, env]) => {
    const shown = await run(script, args, { ...env, ...PUBLIC });
    assert.match(shown, /details withheld/, script);
    assert.doesNotMatch(shown, /#7-title/, script);
  }));
  assert.match(await run('conformance.mjs', ['audit', flag], { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: FE }), /#7-title/, 'a private run keeps the text');
});

test('workflows: the full conformance report stays out of the workspace and of the artifact', async () => {
  const text = await readFile(new URL('../.github/workflows/conformance-audit.yml', import.meta.url), 'utf8');
  assert.match(text, /--full-report "\$RUNNER_TEMP\/conformance-full-report\.json"/);
  assert.equal(text.match(/upsert .*--report "\$RUNNER_TEMP|--report "\$RUNNER_TEMP/g).length, 2);
  const paths = /\n( +)path: \|\n((?:\1  .*\n)+)/.exec(text.slice(text.indexOf('Upload conformance artifacts')))[2].trim().split(/\n\s*/);
  assert.deepEqual(paths, ['conformance/conformance-*.json', 'conformance-report.json', 'conformance-summary.md', 'conformance-upsert.json']);
  assert.ok(loadRegistry().repositories.some(p => p.visibility === 'private'));
});
