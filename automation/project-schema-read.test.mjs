// Schema-only Project #5 read (.github#381). Real queries go through the real GitHubClient into a fake
// GitHub that counts HTTP requests, holds any number of Project items and answers only what a query selects.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setInProgressAfterLink } from './development-link.mjs';
import * as metadata from './github-metadata.mjs';
import { readAdmission } from './issue-admission.mjs';
import { readGlobalContext, run } from './issue-intake.mjs';

const config = JSON.parse(await readFile(new URL('./metadata-migration.config.json', import.meta.url), 'utf8'));
const REPOSITORY = 'ChipIn-one/chipin-frontend';
const BODY = '## Problem\nTask has a defined problem with measurable user impact.\n\n## Outcome\nThe requested change is delivered and can be inspected.\n\n## Acceptance\n- [ ] The output is verified against requirements.';
// Revision of this fixture computed with the full Project read before .github#381 (master 2d5dd31).
const REVISION = 'b6e50073b310e6d95c12cdd38ce7f198826cde8516b89f422dbf06335fc98096';

function schemaFields({ filler = 0 } = {}) {
  const plain = (name) => ({ __typename: 'ProjectV2Field', id: 'F_' + name, name, dataType: 'TEXT', isIssueField: false, issueField: null });
  const linked = (name) => ({ __typename: 'ProjectV2Field', id: 'F_' + name, name, dataType: 'ISSUE_FIELD', isIssueField: true,
    issueField: { __typename: 'IssueFieldSingleSelect', fullDatabaseId: String(config.issueFields[name].id), name } });
  return [
    plain('Title'), ...Array.from({ length: filler }, (_, i) => plain('Filler ' + i)), linked('Priority'), linked('Severity'),
    { __typename: 'ProjectV2SingleSelectField', id: 'F_Status', name: 'Status', dataType: 'SINGLE_SELECT', isIssueField: false, issueField: null,
      options: config.project.statusValues.map((name) => ({ id: 'O_' + name, name })) },
  ];
}

function connection(nodes, after, { short = false } = {}) {
  const start = after == null ? 0 : Number(after);
  const page = nodes.slice(start, start + 100);
  const end = start + page.length;
  return { totalCount: nodes.length + (short ? 1 : 0), pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) }, nodes: page };
}

/**
 * `project(read)` returns the Project served on the read-th Project request (1-based); null = no access.
 * Items grow by `itemsAddedPerRead` on every Project request.
 */
function fakeGitHub({ items = 5, itemsAddedPerRead = 0, project = () => ({}), blockedBy = [] } = {}) {
  const log = { rest: [], graphql: [], itemPages: 0 };
  let projectReads = 0;
  const issue = {
    number: 71, node_id: 'ISSUE_ID', title: 'Complete durable task issue', body: BODY, updated_at: '2026-12-22T08:00:00Z',
    repository_url: 'https://api.github.com/repos/' + REPOSITORY, html_url: 'https://github.com/' + REPOSITORY + '/issues/71',
    type: { name: 'Task' }, assignees: [{ login: 'syllik' }], state: 'open', state_reason: null, milestone: null,
  };
  const rest = (path) => {
    const root = '/repos/' + REPOSITORY + '/issues/71';
    const name = path.split('?')[0];
    if (name === '/orgs/ChipIn-one/issue-fields') {
      return Object.entries(config.issueFields).map(([field, { id, dataType, options }]) =>
        ({ id, name: field, data_type: dataType, options: options.map((option) => ({ name: option })) }));
    }
    if (name === '/orgs/ChipIn-one/issue-types') return Object.entries(config.issueTypes).map(([type, id]) => ({ id, name: type, is_enabled: true }));
    if (name === root) return issue;
    if (name === root + '/issue-field-values') return [{ issue_field_id: config.issueFields.Priority.id, single_select_option: { name: 'P1' } }];
    if (name === root + '/dependencies/blocked_by') return blockedBy;
    if (name === root + '/dependencies/blocking' || name === root + '/sub_issues') return [];
    if (name === root + '/parent') return null;
    throw new Error('Unexpected REST path ' + path);
  };
  const graphql = (query, variables) => {
    if (/\bissue\(number/.test(query)) {
      return { repository: { issue: { number: 71, projectItems: { totalCount: 1, nodes: [{ id: 'PVTI_71', isArchived: false,
        project: { id: 'PVT_5', number: 5, owner: { __typename: 'Organization', login: 'ChipIn-one' } },
        fieldValueByName: { __typename: 'ProjectV2ItemFieldSingleSelectValue', name: 'Todo' } }] } } } };
    }
    assert.match(query, /projectV2\(number: \$number\)/);
    projectReads += 1;
    const served = project(projectReads);
    if (served === null) return { organization: { projectV2: null } };
    const { fields = schemaFields(), short = false, ...rootFields } = served;
    const answer = { fields: connection(fields, variables.fieldsAfter, { short }) };
    for (const [key, value] of Object.entries({ id: 'PVT_5', number: 5, closed: false, ...rootFields })) {
      if (new RegExp('^      ' + key + '$', 'm').test(query)) answer[key] = value;
    }
    if (/\bitems\(first/.test(query)) {
      log.itemPages += 1;
      const total = items + (projectReads - 1) * itemsAddedPerRead;
      answer.items = connection(Array.from({ length: total }, (_, i) => ({ id: 'I' + i, content: null, fieldValueByName: null })), variables.itemsAfter);
    }
    return { organization: { projectV2: answer } };
  };
  const client = new metadata.GitHubClient('fake', async (url, { body }) => {
    const path = url.replace('https://api.github.com', '');
    let value;
    if (path === '/graphql') {
      const request = JSON.parse(body);
      log.graphql.push(/query (\w+)/.exec(request.query)[1]);
      value = { data: graphql(request.query, request.variables) };
    } else {
      log.rest.push(path);
      value = rest(path);
      if (value === null) return { ok: false, status: 404, text: async () => 'Not Found' };
    }
    return { ok: true, status: 200, json: async () => structuredClone(value) };
  });
  return { client, log };
}
const admit = ({ client }, overrides) => readAdmission({ client, config, repository: REPOSITORY, number: 71, overrides });

test('one admission makes the same number of requests for any number of Project items', async () => {
  for (const items of [0, 5, 150, 1234]) {
    const github = fakeGitHub({ items });
    const { receipt, blockers } = await admit(github);
    assert.deepEqual(blockers, [], items + ' items');
    assert.equal(receipt.status, 'INTAKE_COMPLETE');
    assert.deepEqual([...github.log.graphql].sort(),
      ['MetadataIssueProjectItems', 'MetadataIssueProjectItems', 'MetadataProjectSchema', 'MetadataProjectSchema'], items + ' items');
    assert.equal(github.log.itemPages, 0);
    assert.equal(github.log.rest.length, 14, '2 organization schema + 2 x 6 Issue requests');
  }
});

test('items added to the Project during the check cannot fail it', async () => {
  const { blockers } = await admit(fakeGitHub({ items: 199, itemsAddedPerRead: 3 }));
  assert.deepEqual(blockers, []);
});

test('the revision is the one the full Project read gave, also through the readProjectSnapshot override', async () => {
  assert.equal((await admit(fakeGitHub())).receipt.revision, REVISION);
  // chipin-frontend release QA passes the full snapshot through this seam and shares it between Issues.
  const full = await admit(fakeGitHub(), { readProjectSnapshot: (client) => metadata.readProjectSnapshot(client, config) });
  assert.deepEqual(full.blockers, []);
  assert.equal(full.receipt.revision, REVISION);
});

const without = (name) => ({ fields: schemaFields().filter((field) => field.name !== name) });
const withoutOption = (name) => ({ fields: schemaFields().map((field) =>
  (field.options ? { ...field, options: field.options.filter((option) => option.name !== name) } : field)) });
const relinked = { fields: schemaFields().map((field) =>
  (field.name === 'Priority' ? { ...field, issueField: { ...field.issueField, fullDatabaseId: '7' } } : field)) };
const BROKEN = [
  ['missing Priority', without('Priority'), /Project field Priority is missing or ambiguous \(0 matches\)/],
  ['Priority linked to another Issue Field', relinked, /Project field Priority is not linked/],
  ['missing Status', without('Status'), /Project Status is missing or ambiguous/],
  ['missing Status option', withoutOption('In Progress'), /Project Status is missing option In Progress/],
  ['closed Project', { closed: true }, /Project #5 is closed/],
  ['unreadable closed state', { closed: null }, /Project #5 closed state is unreadable/],
  ['no Project or no access', null, /Project #5 is unavailable/],
  ['unreadable Project id', { id: null }, /Project #5 identity is unreadable/],
  ['another Project number', { number: 6 }, /Project #5 identity is unreadable/],
  ['incomplete field list', { short: true }, /Project fields pagination is incomplete: read 4 of 5/],
  ['empty field list', { fields: [] }, /Project fields are empty/],
];
test('a broken Project schema blocks at the first read', async () => {
  for (const [name, served, reason] of BROKEN) {
    const { receipt } = await admit(fakeGitHub({ project: () => served }));
    assert.equal(receipt.status, 'BLOCKED', name);
    assert.match(receipt.blockers.join('\n'), reason, name);
  }
});

test('Project identity or schema drift between the two reads blocks', async () => {
  for (const [name, served, reason] of [...BROKEN, ['another Project id', { id: 'PVT_OTHER' }, /revision changed/]]) {
    const { receipt } = await admit(fakeGitHub({ project: (read) => (read === 1 ? {} : served) }));
    assert.equal(receipt.status, 'BLOCKED', name);
    assert.match(receipt.blockers.join('\n'), /^(?:STALE: canonical state changed|Second canonical read-back failed)/, name);
    assert.match(receipt.blockers.join('\n'), reason, name);
  }
});

test('readProjectSchema pages the fields and fails closed on inconsistent pages', async () => {
  const fields = schemaFields({ filler: 120 });
  const github = fakeGitHub({ project: () => ({ fields }) });
  const schema = await metadata.readProjectSchema(github.client, config);
  assert.equal(github.log.graphql.length, 2);
  assert.deepEqual(schema, { id: 'PVT_5', fields });
  assert.deepEqual(metadata.verifyProjectSnapshot(config, schema), []);

  const read = (project) => metadata.readProjectSchema(fakeGitHub({ project }).client, config);
  await assert.rejects(read((page) => ({ fields, id: 'PVT_' + page })), /identity changed during pagination/);
  await assert.rejects(read(() => ({ fields, short: true })), /read 124 of 125/);

  const answers = (page) => ({ graphql: async () => ({ organization: { projectV2: { id: 'P', number: 5, closed: false, fields: page } } }) });
  const node = fields[0];
  for (const [page, reason] of [
    [undefined, /pagination is unreadable/],
    [{ totalCount: 1, nodes: [node] }, /pagination is unreadable/],
    [{ totalCount: 1, pageInfo: {}, nodes: [node] }, /pagination is unreadable/],
    [{ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] }, /pagination is unreadable/],
    [{ totalCount: 2, pageInfo: { hasNextPage: true, endCursor: null }, nodes: [node] }, /cursor is missing or repeated/],
    [{ totalCount: 9, pageInfo: { hasNextPage: true, endCursor: 'same' }, nodes: [node] }, /cursor is missing or repeated/],
    [{ totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node, null] }, /incomplete: read 1 of 2/],
  ]) await assert.rejects(metadata.readProjectSchema(answers(page), config), reason);

  let clock = 0;
  const slow = fakeGitHub({ project: () => { clock += 300; return { fields }; } });
  await assert.rejects(metadata.readProjectSchema(slow.client, config, { deadlineMs: 200, now: () => clock }),
    (error) => error.code === 'PROJECT_READ_DEADLINE');
});

test('intake reads only the Project schema: context, write path and final confirmation', async () => {
  const context = fakeGitHub({ items: 500 });
  const { project, blockers } = await readGlobalContext(context.client, config);
  assert.deepEqual(blockers, []);
  assert.equal(project.id, 'PVT_5');
  assert.deepEqual(context.log.graphql, ['MetadataProjectSchema']);

  const github = fakeGitHub({ items: 500, itemsAddedPerRead: 1 });
  const before = process.exitCode;
  let result;
  try {
    result = await run(['apply', 'reconcile', REPOSITORY + '#71', '--type', 'Task', '--priority', 'P1', '--severity', 'none',
      '--activate', 'issue-intake-v1'], { CHIPIN_ISSUE_WRITE: '1' }, { config, client: github.client, writeFile: async () => {} });
  } finally { process.exitCode = before; }
  assert.deepEqual(result.blockers, []);
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.equal(result.receipt.revision, REVISION, 'writer and admission agree on the revision');
  assert.equal(github.log.graphql.filter((name) => name === 'MetadataProjectSchema').length, 3);
  assert.equal(github.log.itemPages, 0);
});

test('the In Progress writer takes its coordinates from the schema read', async () => {
  const github = fakeGitHub({ items: 500 });
  let status = 'Todo';
  let written = null;
  const client = {
    request: async (path) => (path.includes('/pulls/')
      ? { number: 10, state: 'open', draft: false, body: 'Task identity: ' + REPOSITORY + '#71', user: { login: 'syllik' },
        head: { repo: { full_name: REPOSITORY } }, base: { ref: 'master', repo: { full_name: REPOSITORY } } }
      : { number: 71, state: 'open' }),
    graphql: async (query, variables) => {
      if (query.includes('mutation')) {
        written = variables;
        status = 'In Progress';
        return { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } };
      }
      if (query.includes('DevelopmentLinkProjectItemStatus')) return { node: { id: variables.itemId, isArchived: false, fieldValueByName: { name: status } } };
      return github.client.graphql(query, variables);
    },
  };
  const result = await setInProgressAfterLink(client, { repository: REPOSITORY, issueNumber: 71, pullRequestNumber: 10, config, wait: async () => {} });
  assert.equal(result.code, 'in-progress-set');
  assert.deepEqual(written, { projectId: 'PVT_5', fieldId: 'F_Status', optionId: 'O_In Progress', itemId: 'PVTI_71' });
  assert.deepEqual(github.log.graphql, ['MetadataIssueProjectItems', 'MetadataProjectSchema']);
});
