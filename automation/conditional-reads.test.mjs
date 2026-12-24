// Conditional REST reads (.github#385): the real readAdmission through both real clients into one fake GitHub
// that answers If-None-Match like the live API and counts full (non-304) REST answers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CONDITIONAL_READS_MAX_CHARS, ConditionalReads, GitHubClient } from './github-metadata.mjs';
import { readAdmission } from './issue-admission.mjs';
import { GhReadClient, TokenReadClient } from './issue-admission-transport.mjs';

const config = JSON.parse(await readFile(new URL('./metadata-migration.config.json', import.meta.url), 'utf8'));
const REPOSITORY = 'ChipIn-one/chipin-frontend';
const ROOT = '/repos/' + REPOSITORY + '/issues/71';
const BODY = '## Problem\nTask has a defined problem with measurable user impact.\n\n## Outcome\nThe requested change is delivered and can be inspected.\n\n## Acceptance\n- [ ] The output is verified against requirements.';
const etagOf = (text) => 'W/"' + createHash('sha256').update(text).digest('hex') + '"';

/** `change(resources, path, nth)` may edit the resources before the nth GET of a path is answered. */
function fakeGitHub({ change = () => {} } = {}) {
  const resources = {
    '/orgs/ChipIn-one/issue-fields': Object.entries(config.issueFields).map(([name, { id, dataType, options }]) =>
      ({ id, name, data_type: dataType, options: options.map((option) => ({ name: option })) })),
    '/orgs/ChipIn-one/issue-types': Object.entries(config.issueTypes).map(([name, id]) => ({ id, name, is_enabled: true })),
    [ROOT]: {
      number: 71, node_id: 'ISSUE_ID', title: 'Complete durable task issue', body: BODY, updated_at: '2026-12-22T08:00:00Z',
      repository_url: 'https://api.github.com/repos/' + REPOSITORY, html_url: 'https://github.com/' + REPOSITORY + '/issues/71',
      type: { name: 'Task' }, assignees: [{ login: 'syllik' }], state: 'open', state_reason: null, milestone: null,
    },
    [ROOT + '/issue-field-values']: [{ issue_field_id: config.issueFields.Priority.id, single_select_option: { name: 'P1' } }],
    [ROOT + '/dependencies/blocked_by']: [],
    [ROOT + '/dependencies/blocking']: [],
    [ROOT + '/sub_issues']: [],
  };
  const log = []; // { path, status, conditional }
  const get = (path, ifNoneMatch) => {
    change(resources, path, log.filter((call) => call.path === path).length + 1);
    const value = resources[path.split('?')[0]];
    const text = value === undefined ? '{"message":"Not Found"}' : JSON.stringify(value);
    const etag = etagOf(text);
    const status = value === undefined ? 404 : ifNoneMatch === etag ? 304 : 200;
    log.push({ path, status, conditional: Boolean(ifNoneMatch) });
    return { status, etag, text: status === 304 ? '' : text };
  };
  const graphql = (query) => {
    if (/\bissue\(number/.test(query)) {
      return { repository: { issue: { number: 71, projectItems: { totalCount: 1, nodes: [{ id: 'PVTI_71', isArchived: false,
        project: { id: 'PVT_5', number: 5, owner: { __typename: 'Organization', login: 'ChipIn-one' } },
        fieldValueByName: { __typename: 'ProjectV2ItemFieldSingleSelectValue', name: 'Todo' } }] } } } };
    }
    const linked = (name) => ({ __typename: 'ProjectV2Field', id: 'F_' + name, name, dataType: 'ISSUE_FIELD', isIssueField: true,
      issueField: { __typename: 'IssueFieldSingleSelect', fullDatabaseId: String(config.issueFields[name].id), name } });
    const nodes = [linked('Priority'), linked('Severity'), { __typename: 'ProjectV2SingleSelectField', id: 'F_Status', name: 'Status',
      dataType: 'SINGLE_SELECT', isIssueField: false, issueField: null, options: config.project.statusValues.map((name) => ({ id: 'O_' + name, name })) }];
    return { organization: { projectV2: { id: 'PVT_5', number: 5, closed: false,
      fields: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } };
  };
  return { resources, log, get, graphql, full: () => log.filter(({ status }) => status !== 304) };
}

const response = ({ status, etag, text }) => new Response(status === 304 ? null : text, { status, headers: { etag } });
const included = ({ status, etag, text }) =>
  `HTTP/2.0 ${status} Any Reason\nAccess-Control-Expose-Headers: ETag, Link\r\nCache-Control: private\r\nEtag: ${etag}\r\nX-Last: 0\r\n\r\n${text}`;
// Same shape as gh 2.x: any status above 299 exits 1 with the headers and body still on stdout.
const ghResult = (answer) => {
  const stdout = included(answer);
  if (answer.status < 300) return { stdout, stderr: '' };
  throw Object.assign(new Error('Command failed'), { code: 1, stdout, stderr: `gh: HTTP ${answer.status}\n` });
};
const clients = {
  token: (github) => new TokenReadClient(new GitHubClient('fake', async (url, { headers, body }) => {
    const path = url.replace('https://api.github.com', '');
    if (path === '/graphql') return new Response(JSON.stringify({ data: github.graphql(JSON.parse(body).query) }));
    return response(github.get(path, headers['If-None-Match']));
  })),
  gh: (github) => new GhReadClient({ run: async (program, args) => {
    assert.deepEqual([program, args[0]], ['gh', 'api']);
    if (args[1] === 'graphql') {
      assert.ok(!args.includes('-i'));
      return { stdout: JSON.stringify({ data: github.graphql(args.find((arg) => arg.startsWith('query='))) }) };
    }
    assert.deepEqual(args.slice(2, 5), ['--method', 'GET', '-i']);
    const header = args[args.indexOf('-H') + 1];
    return ghResult(github.get(args[1], args.includes('-H') ? header.replace(/^If-None-Match: /, '') : undefined));
  } }),
};
const admit = (client) => readAdmission({ client, config, repository: REPOSITORY, number: 71 });

for (const [name, make] of Object.entries(clients)) {
  test(`${name}: the second read of an unchanged Issue costs only the 404 parent and still asks for everything`, async () => {
    const github = fakeGitHub();
    const { blockers, receipt } = await admit(make(github));
    assert.deepEqual(blockers, []);
    assert.equal(receipt.status, 'INTAKE_COMPLETE');
    assert.equal(github.log.length, 14, '2 organization schema + 2 x 6 Issue requests are all sent');
    assert.equal(github.full().length, 9);
    const again = github.log.filter(({ path }, index) => github.log.findIndex((call) => call.path === path) < index);
    assert.equal(again.length, 6);
    assert.deepEqual(again.filter(({ status }) => status !== 304), [{ path: ROOT + '/parent', status: 404, conditional: false }]);
  });

  test(`${name}: any Issue authority changed between the reads gives STALE`, async () => {
    const changes = {
      [ROOT]: (value) => { value[ROOT].body += '\nchanged'; },
      [ROOT + '/issue-field-values']: (value) => { value[ROOT + '/issue-field-values'][0].single_select_option.name = 'P2'; },
      [ROOT + '/parent']: (value) => { value[ROOT + '/parent'] = { ...value[ROOT], number: 70, node_id: 'PARENT' }; },
      [ROOT + '/sub_issues']: (value) => { value[ROOT + '/sub_issues'].push({ ...value[ROOT], number: 72, node_id: 'SUB' }); },
    };
    for (const [target, edit] of Object.entries(changes)) {
      const github = fakeGitHub({ change: (resources, path, nth) => { if (nth === 2 && path.split('?')[0] === target) edit(resources); } });
      const { blockers, receipt } = await admit(make(github));
      assert.equal(receipt.status, 'BLOCKED', target);
      assert.match(blockers.join('\n'), /^STALE: /, target);
    }
  });

  test(`${name}: 304 gives a fresh copy, 200 replaces the entry, 404 drops it`, async () => {
    const github = fakeGitHub();
    const client = make(github);
    const first = await client.request(ROOT);
    first.assignees.push({ login: 'mutated' });
    const second = await client.request(ROOT);
    assert.deepEqual(second, github.resources[ROOT]);
    second.title = 'mutated';
    assert.deepEqual(await client.request(ROOT), github.resources[ROOT]);
    github.resources[ROOT].title = 'New title';
    assert.equal((await client.request(ROOT)).title, 'New title');
    assert.equal((await client.request(ROOT)).title, 'New title');
    const issue = github.resources[ROOT];
    delete github.resources[ROOT];
    assert.equal(await client.request(ROOT, { allow404: true }), null);
    await assert.rejects(client.request(ROOT), { code: 'NOT_FOUND' });
    github.resources[ROOT] = issue;
    assert.equal((await client.request(ROOT)).title, 'New title');
    assert.deepEqual(github.log.map(({ status, conditional }) => [status, conditional]),
      [[200, false], [304, true], [304, true], [200, true], [304, true], [404, true], [404, false], [200, false]]);
  });

  test(`${name}: the key is the exact path and nothing is shared between instances`, async () => {
    const github = fakeGitHub();
    const client = make(github);
    await client.request(ROOT);
    await client.request(ROOT + '?page=1');
    await make(github).request(ROOT);
    assert.ok(github.log.every(({ conditional }) => !conditional));
  });

  test(`${name}: parallel GETs of one path are safe, also when the resource changes between them`, async () => {
    const github = fakeGitHub({ change: (resources, path, nth) => { if (nth === 3) resources[ROOT].title = 'New title'; } });
    const client = make(github);
    await client.request(ROOT);
    const [a, b] = await Promise.all([client.request(ROOT), client.request(ROOT)]);
    assert.deepEqual([a.title, b.title], ['Complete durable task issue', 'New title']);
    assert.notEqual(a.assignees, b.assignees);
    assert.equal((await client.request(ROOT)).title, 'New title');
  });
}

test('GitHubClient: a 304 to a request that lost its entry to a parallel 404 still returns its own copy', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const answers = [response({ status: 200, etag: '"a"', text: '{"v":1}' }), held, response({ status: 404, etag: '"n"', text: '{}' })];
  const client = new GitHubClient('t', async () => answers.shift());
  await client.request('/x');
  const slow = client.request('/x');
  assert.equal(await client.request('/x', { allow404: true }), null);
  release(response({ status: 304, etag: '"a"', text: '' }));
  assert.deepEqual(await slow, { v: 1 });
});

test('GitHubClient: writes are never conditional and a GET after a write is correct', async () => {
  const seen = [];
  let title = 'old';
  const client = new GitHubClient('t', async (url, { method, headers, body }) => {
    seen.push([method, 'If-None-Match' in headers]);
    if (method === 'PATCH') title = JSON.parse(body).title;
    const text = JSON.stringify({ title });
    const status = method === 'GET' && headers['If-None-Match'] === etagOf(text) ? 304 : 200;
    return response({ status, etag: etagOf(text), text });
  });
  await client.request('/x');
  assert.deepEqual(await client.request('/x', { method: 'PATCH', body: { title: 'new' } }), { title: 'new' });
  assert.deepEqual(await client.request('/x'), { title: 'new' });
  assert.deepEqual(await client.request('/x'), { title: 'new' });
  assert.equal(await client.requestText('/x'), '{"title":"new"}');
  assert.deepEqual(seen, [['GET', false], ['PATCH', false], ['GET', true], ['GET', true], ['GET', false]]);
});

test('GitHubClient: an error, or an answer without a headers object, leaves nothing to reuse', async () => {
  const conditional = [];
  const ok = () => response({ status: 200, etag: '"a"', text: '{"v":1}' });
  const answers = [ok(), response({ status: 502, etag: '"e"', text: 'bad' }), ok(),
    { ok: true, status: 200, json: async () => ({ v: 2 }) }, { ok: false, status: 304, text: async () => '' }];
  const client = new GitHubClient('t', async (url, { headers }) => { conditional.push('If-None-Match' in headers); return answers.shift(); }, { attempts: 1 });
  await client.request('/x');
  await assert.rejects(client.request('/x'), /^Error: GET \/x -> 502: bad$/);
  await client.request('/x');
  assert.deepEqual(await client.request('/x'), { v: 2 });
  await assert.rejects(client.request('/x'), /GET \/x -> 304/, '304 without a stored entry is an error');
  assert.deepEqual(conditional, [false, true, false, true, false]);
});

test('GhReadClient: the first empty line ends the headers; the body is never read as a header', async () => {
  const value = { body: 'a\r\n\r\nEtag: "body"\r\n\r\nHTTP/2.0 304' };
  const args = [];
  const pretty = JSON.stringify(value, null, 2) + '\n\n';
  const client = new GhReadClient({ run: async (_, list) => { args.push(list); return { stdout: 'HTTP/2.0 200 OK\nX-Any: Etag: "no"\r\n\r\n' + pretty }; } });
  assert.deepEqual(await client.request('/repos/x/y'), value);
  assert.deepEqual(await client.request('/repos/x/y'), value);
  assert.ok(!args[1].includes('-H'), 'no ETag header, no condition');
});

test('GhReadClient: failures keep their class and never carry stdout or stderr', async () => {
  const fail = (status, stderr) => async () => {
    throw Object.assign(new Error('SECRET'), { code: 1, stdout: `HTTP/2.0 ${status} X\nEtag: "a"\r\n\r\nSECRET`, stderr });
  };
  const cases = [
    [fail(404, 'gh: SECRET (HTTP 404)'), 'NOT_FOUND'], [fail(401, 'gh: SECRET (HTTP 401)'), 'PERMISSION_DENIED'],
    [fail(403, 'gh: SECRET (HTTP 403)'), 'PERMISSION_DENIED'], [fail(502, 'gh: SECRET (HTTP 502)'), 'TRANSPORT_ERROR'],
    [fail(304, 'gh: HTTP 304'), 'TRANSPORT_ERROR'],
    [async () => { throw Object.assign(new Error('SECRET'), { code: 'ENOENT' }); }, 'AUTH_UNAVAILABLE'],
    [async () => ({ stdout: 'HTTP/2.0 200 OK\nEtag: "a"\r\nSECRET' }), 'TRANSPORT_ERROR'],
    [async () => ({ stdout: 'HTTP/2.0 200 OK\nEtag: "a"\r\n\r\nSECRET' }), 'TRANSPORT_ERROR'],
    [async () => ({ stdout: 'HTTP/SECRET' }), 'TRANSPORT_ERROR'],
  ];
  for (const [run, code] of cases) {
    await assert.rejects(new GhReadClient({ run }).request('/repos/x/y'), (e) => {
      assert.equal(e.code, code);
      assert.equal(e.cause, undefined);
      assert.ok(!(JSON.stringify(e) + e.stack).includes('SECRET'));
      return true;
    });
  }
});

test('ConditionalReads: bounded, least recently used first, only a well-formed ETag is stored', () => {
  const reads = new ConditionalReads(10);
  reads.store('/a', '"a"', '12345');
  reads.store('/b', 'W/"b"', '12345');
  reads.get('/a');
  reads.store('/c', '"c"', '12345');
  assert.deepEqual(['/a', '/b', '/c'].map((path) => Boolean(reads.get(path))), [true, false, true]);
  reads.store('/a', '"a2"', '12345678901');
  assert.equal(reads.get('/a'), undefined, 'an answer over the limit drops the old entry too');
  assert.ok(reads.get('/c'));
  for (const etag of [null, '', 'bare', '"a"\r\nX-Injected: 1', '"a" "b"']) {
    reads.store('/c', etag, '1');
    assert.equal(reads.get('/c'), undefined);
  }
  assert.ok(CONDITIONAL_READS_MAX_CHARS >= 4 * 1024 * 1024);
});
