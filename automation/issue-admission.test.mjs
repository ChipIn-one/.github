import assert from 'node:assert/strict';
import test from 'node:test';
import { ADMISSION_CONTRACT, assertFreshReceipt, readAdmission, requiredOwner, validateBody, verifyAdmission } from './issue-admission.mjs';
import { buildReconcilePlan, createIssue, verifyFinalState } from './issue-intake.mjs';

const config = {
  organization: 'ChipIn-one',
  project: { number: 5, statusField: 'Status', statusValues: ['Backlog', 'Todo', 'In Progress', 'Awaiting release', 'Done'] },
  issueFields: { Priority: { id: 1, options: ['P0', 'P1', 'P2', 'P3'] },
    Severity: { id: 2, options: ['Critical', 'Major', 'Minor'] } },
  issueTypes: { Task: 10, Feature: 11, Bug: 12 },
};
const BODY = '## Problem\nTask has a defined problem with measurable user impact.\n\n## Outcome\nThe requested change is delivered and can be inspected.\n\n## Acceptance\n- [ ] The output is verified against requirements.';
const FE = 'ChipIn-one/chipin-frontend', BE = 'ChipIn-one/chipin-backend', KB = 'ChipIn-one/chipin-knowledge-base';
const now = () => new Date().toISOString();
function snapshot(repo = FE, type = 'Task', owners = ['syllik']) {
  return {
    issue: {
      number: 71, node_id: 'ISSUE_ID', title: 'Complete durable task issue',
      body: BODY, updated_at: now(), repository_url: 'https://api.github.com/repos/' + repo,
      type: type ? { name: type } : null, assignees: owners.map(login => ({ login })),
      html_url: 'https://github.com/' + repo + '/issues/71', state: 'open', state_reason: null, milestone: null,
    },
    issueFieldValues: [
      { issue_field_id: 1, single_select_option: { name: 'P1' } },
      ...(type === 'Bug' ? [{ issue_field_id: 2, single_select_option: { name: 'Major' } }] : []),
    ],
    relationsReadable: true, blockedBy: [], blocking: [], parent: null, subIssues: [],
  };
}
function project(repo = FE, status = 'Backlog', times = 1) {
  return {
    id: 'PROJECT_ID',
    fields: [
      { name: 'Priority', isIssueField: true, issueField: { fullDatabaseId: '1', name: 'Priority' } },
      { name: 'Severity', isIssueField: true, issueField: { fullDatabaseId: '2', name: 'Severity' } },
      { name: 'Status', isIssueField: false, options: config.project.statusValues.map(name => ({ name })) },
    ],
    items: Array.from({ length: times }, (_, i) => ({ id: 'ITEM_' + i, repository: repo, number: 71, status })),
  };
}
// Issue-side Project items as readIssueProjectItems returns them (admission authority, .github#326).
function issueSide(repo = FE, status = 'Backlog', times = 1, archived = false) {
  return Array.from({ length: times }, (_, i) => ({ id: 'ITEM_' + i, repository: repo, number: 71, status, archived }));
}
function check(repo = FE, snap = snapshot(repo), proj = project(repo), selectedOwner = null, more = {}) {
  // Issue-side items mirror the fixture listing here; the listing itself is no longer the authority.
  const issueItems = (proj?.items ?? []).map(item => ({ ...item, archived: false }));
  return verifyAdmission({ config, repository: repo, number: 71, snapshot: snap, project: proj, issueItems, selectedOwner, ...more });
}
test('FE and BE positive exact owner admission and versioned receipt', () => {
  for (const [repo, owner] of [[FE, 'syllik'], [BE, 'olegbal']]) {
    const receipt = check(repo, snapshot(repo, 'Task', [owner, 'another-human']), project(repo)).receipt;
    assert.equal(receipt.status, 'INTAKE_COMPLETE');
    assert.equal(receipt.contractVersion, ADMISSION_CONTRACT);
    assert.ok(receipt.revision.length === 64);
    assert.deepEqual(receipt.assignees, [owner, 'another-human']);
    assertFreshReceipt(receipt, { issue: repo + '#71', revision: receipt.revision });
  }
});
test('FE/BE missing required native owner never admits, but writer adds without deleting humans', () => {
  for (const [repo, owner] of [[FE, 'syllik'], [BE, 'olegbal']]) {
    const snap = snapshot(repo, 'Task', ['another-human']);
    assert.match(check(repo, snap, project(repo)).blockers.join('\n'), new RegExp(owner + ' is missing'));
    const plan = buildReconcilePlan({ config, repository: repo, number: 71,
      classification: { issueType: 'Task', priority: 'P1', severity: null }, snapshot: snap, project: project(repo), issueItems: issueSide(repo) });
    assert.deepEqual(plan.operations, [{ kind: 'addAssignee', login: owner }]);
    assert.equal(plan.blockers.length, 0);
    assert.throws(() => requiredOwner(repo, 'incorrect'), /Owner policy conflict/);
  }
});
test('.github tasks are admitted from the registry; repositories with admission off or unregistered are rejected', () => {
  const META = 'ChipIn-one/.github';
  assert.equal(requiredOwner(META), 'syllik');
  assert.throws(() => requiredOwner(META, 'olegbal'), /Owner policy conflict/);
  const receipt = check(META, snapshot(META, 'Task', ['syllik']), project(META)).receipt;
  assert.equal(receipt.status, 'INTAKE_COMPLETE');
  assertFreshReceipt(receipt, { issue: META + '#71', revision: receipt.revision });
  assert.match(check(META, snapshot(META, 'Task', ['another-human']), project(META)).blockers.join('\n'), /syllik is missing/);
  for (const repo of ['ChipIn-one/chipin-notifications', 'ChipIn-one/slack-rofls', 'ChipIn-one/chipin-backend-python', 'other/repo', 'ChipIn-one/.GitHub', 'ChipIn-one/Chipin-Frontend', 'chipin-one/chipin-frontend']) {
    assert.throws(() => requiredOwner(repo), /Unsupported admission repository/);
    assert.match(check(repo, snapshot(repo, 'Task', ['syllik']), project(repo)).blockers.join('\n'), /Unsupported admission repository/);
  }
});
test('KB owner must be selected explicitly; unsupported/malformed owner blocks', () => {
  assert.match(check(KB, snapshot(KB, 'Task', ['owner1']), project(KB)).blockers.join('\n'), /explicitly selected/);
  assert.equal(check(KB, snapshot(KB, 'Task', ['owner1']), project(KB), 'owner1').blockers.length, 0);
  assert.match(check(KB, snapshot(KB, 'Task', ['someone']), project(KB), 'owner1').blockers.join('\n'), /owner1 is missing/);
  assert.throws(() => requiredOwner(KB, ''), /explicitly selected/);
});
test('missing Type/Priority/Bug Severity or invalid body fails read-back', () => {
  const missingType = snapshot(); missingType.issue.type = null;
  assert.match(check(FE, missingType).blockers.join('\n'), /Issue Type/);
  const noPriority = snapshot(); noPriority.issueFieldValues = [];
  assert.match(check(FE, noPriority).blockers.join('\n'), /Priority/);
  const noSeverity = snapshot(FE, 'Bug'); noSeverity.issueFieldValues.pop();
  assert.match(check(FE, noSeverity).blockers.join('\n'), /Severity/);
  assert.ok(validateBody('TODO', 'soon').length);
  const noAcceptance = snapshot(); noAcceptance.issue.body = '## Problem\nThere is a specific failure described here.\n## Outcome\nThe desired result is specifically described.';
  assert.match(check(FE, noAcceptance).blockers.join('\n'), /acceptance/);
});
test('closed cancelled/completed native Issues never authorize fresh work', () => {
  for (const [reason, status] of [['not_planned', 'Todo'], ['completed', 'Done']]) {
    const snap = snapshot();
    snap.issue.state = 'closed';
    snap.issue.state_reason = reason;
    const result = check(FE, snap, project(FE, status));
    assert.equal(result.receipt.status, 'BLOCKED');
    assert.match(result.blockers.join('\\n'), /Native Issue must be open/);
    assert.throws(() => assertFreshReceipt(result.receipt, { issue: FE + '#71' }), /INTAKE_COMPLETE/);
  }
  const unreadable = snapshot();
  unreadable.issue.state = undefined;
  assert.match(check(FE, unreadable).blockers.join('\\n'), /Native Issue must be open/);
});

test('duplicate Project items, invalid Status, stale/conflicting revision block', () => {
  assert.match(check(FE, snapshot(), project(FE, 'Backlog', 2)).blockers.join('\n'), /membership count 2/);
  assert.match(check(FE, snapshot(), project(FE, null)).blockers.join('\n'), /Status/);
  assert.match(check(FE, snapshot(), project(FE, 'DEV')).blockers.join('\n'), /Status/);
  assert.match(check(FE, snapshot(), project(FE, 'Backlog'), null, { expectedRevision: 'old' }).blockers.join('\n'), /STALE/);
  assert.match(check(FE, snapshot(), project(FE, 'Backlog'), null, { checkedAt: '2020-01-01T00:00:00Z' }).blockers.join('\n'), /STALE/);
});
test('Milestone is optional; human metadata conflicts are not overwritten', () => {
  const snap = snapshot(); snap.issue.milestone = { number: 8, title: '1.2 Telegram TMA' };
  assert.equal(check(FE, snap).receipt.milestone, '1.2 Telegram TMA');
  snap.issueFieldValues[0].single_select_option.name = 'P0';
  const plan = buildReconcilePlan({ config, repository: FE, number: 71,
    classification: { issueType: 'Task', priority: 'P1', severity: null }, snapshot: snap, project: project(), issueItems: issueSide() });
  assert.match(plan.blockers.join('\n'), /human value/);
});
test('writer create request includes native owner and read-back remains authority', async () => {
  let posted;
  await createIssue({ request: async (_path, options) => { posted = options.body; return { number: 71 }; } },
    config, BE, { issueType: 'Task', priority: 'P1', severity: null }, { title: 'Task with clear title', body: BODY });
  assert.deepEqual(posted.assignees, ['olegbal']);
  assert.equal(posted.issue_field_values[0].value, 'P1');
});
test('queued, legacy, foreign and stale receipts never authorize handoff', () => {
  const valid = check().receipt;
  for (const receipt of [{ status: 'QUEUED' }, { status: 'complete' }, { ...valid, issue: BE + '#71' },
    { ...valid, checkedAt: '2020-01-01T00:00:00Z' }, { ...valid, status: 'BLOCKED' }]) {
    assert.throws(() => assertFreshReceipt(receipt, { issue: FE + '#71' }));
  }
});
test('fresh reader blocks an Issue changed between API reads', async () => {
  const first = snapshot();
  let calls = 0;
  const output = await readAdmission({ client: {}, config, repository: FE, number: 71, overrides: {
    readOrgSchema: async () => [],
    readProjectSnapshot: async () => project(),
    readIssueProjectItems: async () => issueSide(),
    readIssueSnapshot: async () => {
      calls++;
      if (calls === 1) return first;
      return { ...first, issue: { ...first.issue, body: BODY + '\nEdited after first read' } };
    },
  } });
  assert.equal(output.receipt.status, 'BLOCKED');
  assert.match(output.blockers.join('\n'), /STALE/);
});
test('final writer receipt is only complete after positive final read-back', () => {
  const r = verifyFinalState({ config, repository: FE, number: 71,
    classification: { issueType: 'Task', priority: 'P1', severity: null },
    snapshot: snapshot(), project: project(FE, 'Backlog', 0), issueItems: issueSide() });
  assert.deepEqual(r.blockers, []);
  assert.equal(r.receipt.status, 'INTAKE_COMPLETE');
  // The listing is never read-back evidence (.github#328): Issue-side items are required.
  const listingOnly = verifyFinalState({ config, repository: FE, number: 71,
    classification: { issueType: 'Task', priority: 'P1', severity: null },
    snapshot: snapshot(), project: project() });
  assert.equal(listingOnly.receipt.status, 'BLOCKED');
  assert.ok(listingOnly.blockers.includes('Project #5 membership count 0, expected one.'));
  assert.equal(check(FE, snapshot(), project(), null, { membershipSource: 'listing' }).receipt.status, 'BLOCKED');
});

test('full final read-back rejects Issue Fields, Project Status and native relationship drift', async () => {
  const baseline = snapshot();
  const cases = [
    {
      name: 'Priority changed without Issue updated_at changing',
      lateIssue: {
        ...baseline,
        issueFieldValues: [{ issue_field_id: 1, single_select_option: { name: 'P2' } }],
      },
      lateProject: project(),
    },
    {
      name: 'Project Status changed without Issue updated_at changing',
      lateIssue: baseline,
      lateProject: project(),
      lateItems: issueSide(FE, 'Todo'),
    },
    {
      name: 'Project id changed',
      lateIssue: baseline,
      lateProject: { ...project(), id: 'OTHER_PROJECT' },
    },
    {
      name: 'native dependency changed without Issue updated_at changing',
      lateIssue: {
        ...baseline,
        blockedBy: [{ repository: BE, number: 91, state: 'open' }],
      },
      lateProject: project(),
    },
    {
      name: 'Project membership became ambiguous',
      lateIssue: baseline,
      lateProject: project(),
      lateItems: issueSide(FE, 'Backlog', 2),
    },
  ];
  for (const { name, lateIssue, lateProject, lateItems = issueSide() } of cases) {
    let issueReads = 0;
    let projectReads = 0;
    let itemReads = 0;
    const result = await readAdmission({
      client: {}, config, repository: FE, number: 71, overrides: {
        readOrgSchema: async () => [],
        readIssueSnapshot: async () => (++issueReads === 1 ? baseline : lateIssue),
        readProjectSnapshot: async () => (++projectReads === 1 ? project() : lateProject),
        readIssueProjectItems: async () => (++itemReads === 1 ? issueSide() : lateItems),
      },
    });
    assert.equal(issueReads, 2, name + ': native Issue must be read twice');
    assert.equal(projectReads, 2, name + ': Project must be read twice');
    assert.equal(itemReads, 2, name + ': Issue-side Project items must be read twice');
    assert.equal(result.receipt.status, 'BLOCKED', name);
    assert.match(result.blockers.join('\n'), /STALE/, name);
  }
});

test('second Project read failures cannot reuse an earlier positive snapshot', async () => {
  let projectReads = 0;
  const result = await readAdmission({
    client: {}, config, repository: FE, number: 71, overrides: {
      readOrgSchema: async () => [],
      readIssueSnapshot: async () => snapshot(),
      readIssueProjectItems: async () => issueSide(),
      readProjectSnapshot: async () => {
        if (++projectReads === 2) throw new Error('Project permission revoked');
        return project();
      },
    },
  });
  assert.equal(projectReads, 2);
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.match(result.blockers.join('\n'), /Second canonical read-back failed: Project permission revoked/);
});

// --- Project #5 membership from the Issue side (.github#326) -----------------------------------
// The organization Project items listing was observed to omit every item added after a point in
// time for 19+ hours while reporting a complete totalCount; admission must not depend on it.
const ORG = { __typename: 'Organization', login: 'ChipIn-one' };
const node = (id, status, { archived = false, owner = ORG, projectNumber = 5 } = {}) =>
  ({ id, isArchived: archived, project: { number: projectNumber, owner }, fieldValueByName: status ? { __typename: 'ProjectV2ItemFieldSingleSelectValue', name: status } : null });
const graphqlItems = (...nodes) => ({ graphql: async (query, variables) => {
  assert.match(query, /MetadataIssueProjectItems/);
  assert.deepEqual(variables, { owner: 'ChipIn-one', repo: 'chipin-frontend', number: 71 });
  return { repository: { issue: { number: 71, projectItems: { totalCount: nodes.length, nodes } } } };
} });
function admitWith({ client = {}, items, listing = project(FE, 'Backlog', 0) } = {}) {
  const snap = snapshot();
  return readAdmission({ client, config, repository: FE, number: 71, overrides: {
    readOrgSchema: async () => [],
    readIssueSnapshot: async () => snap,
    readProjectSnapshot: async () => listing,
    ...(items ? { readIssueProjectItems: items } : {}),
  } });
}

test('stale org listing without the Issue: Issue-side Todo item admits', async () => {
  let seen;
  const result = await admitWith({ items: async (...args) => { seen = args.slice(1); return issueSide(FE, 'Todo'); } });
  assert.deepEqual(seen, [FE, 71, 5, 'ChipIn-one']);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.deepEqual(result.receipt.project, { number: 5, itemId: 'ITEM_0', membershipCount: 1, status: 'Todo' });
  // Same through the real Issue-side reader.
  const real = await admitWith({ client: graphqlItems(node('PVTI_NEW', 'Todo')) });
  assert.deepEqual(real.blockers, []);
  assert.equal(real.receipt.project.itemId, 'PVTI_NEW');
});

test('org listing membership alone never admits: Issue-side read is the authority', async () => {
  const result = await admitWith({ items: async () => [], listing: project(FE, 'Todo', 1) });
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.ok(result.blockers.includes('Project #5 membership count 0, expected one.'));
  assert.ok(result.blockers.includes('Project #5 Status missing or unsupported.'));
});

test('archived-only Issue-side items do not count', async () => {
  const result = await admitWith({ client: graphqlItems(node('PVTI_OLD', 'Todo', { archived: true })) });
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.ok(result.blockers.includes('Project #5 membership count 0, expected one.'));
  assert.ok(result.blockers.includes('Project #5 Status missing or unsupported.'));
  // One archived plus one live item is exactly one membership.
  const mixed = await admitWith({ client: graphqlItems(node('PVTI_OLD', 'Done', { archived: true }), node('PVTI_NEW', 'Todo')) });
  assert.deepEqual(mixed.blockers, []);
  assert.equal(mixed.receipt.project.itemId, 'PVTI_NEW');
  // An item without a boolean archived state fails closed.
  const unknown = await admitWith({ items: async () => [{ id: 'X', repository: FE, number: 71, status: 'Todo', archived: null }] });
  assert.equal(unknown.receipt.status, 'BLOCKED');
  assert.ok(unknown.blockers.includes('Project #5 Issue-side item archived state unreadable.'));
});

test('two live Issue-side items block', async () => {
  const result = await admitWith({ client: graphqlItems(node('PVTI_A', 'Todo'), node('PVTI_B', 'Todo')) });
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.ok(result.blockers.includes('Project #5 membership count 2, expected one.'));
  assert.ok(result.blockers.includes('Project #5 Status missing or unsupported.'));
});

test("another owner's Project #5 is ignored", async () => {
  const user = { __typename: 'User', login: 'ChipIn-one' };
  const otherOrg = { __typename: 'Organization', login: 'other-org' };
  const ok = await admitWith({ client: graphqlItems(node('PVTI_USER', 'Done', { owner: user }), node('PVTI_OTHER', 'Done', { owner: otherOrg }), node('PVTI_ORG', 'Todo')) });
  assert.deepEqual(ok.blockers, []);
  assert.equal(ok.receipt.project.itemId, 'PVTI_ORG');
  const onlyOther = await admitWith({ client: graphqlItems(node('PVTI_USER', 'Todo', { owner: user }), node('PVTI_OTHER', 'Todo', { owner: otherOrg })) });
  assert.ok(onlyOther.blockers.includes('Project #5 membership count 0, expected one.'));
});

test('unreadable or incomplete Issue-side read blocks', async () => {
  const thrown = await admitWith({ items: async () => { throw new Error('boom'); } });
  assert.equal(thrown.receipt.status, 'BLOCKED');
  assert.ok(thrown.blockers.includes('Project #5 Issue-side items unreadable: boom'));
  assert.ok(thrown.blockers.includes('Project #5 membership count 0, expected one.'));
  const incomplete = await admitWith({ client: { graphql: async () => ({ repository: { issue: { number: 71, projectItems: { totalCount: 3, nodes: [node('PVTI_NEW', 'Todo')] } } } }) } });
  assert.equal(incomplete.receipt.status, 'BLOCKED');
  assert.match(incomplete.blockers.join('\n'), /Project #5 Issue-side items unreadable: .*incomplete: read 1 of 3/);
  const ownerless = await admitWith({ client: graphqlItems(node('PVTI_X', 'Todo', { owner: null })) });
  assert.match(ownerless.blockers.join('\n'), /Project #5 Issue-side items unreadable: .*owner is unreadable/);
});

test('second read-back: Issue-side Status drift is STALE, Issue-side read failure blocks', async () => {
  let reads = 0;
  const drift = await admitWith({ items: async () => issueSide(FE, ++reads === 1 ? 'Todo' : 'In Progress') });
  assert.equal(reads, 2);
  assert.equal(drift.receipt.status, 'BLOCKED');
  assert.match(drift.blockers.join('\n'), /STALE: canonical state changed during admission read-back: .*STALE: Issue\/metadata\/ownership\/Project revision changed/);
  let fails = 0;
  const failed = await admitWith({ items: async () => { if (++fails === 2) throw new Error('Issue-side gone'); return issueSide(FE, 'Todo'); } });
  assert.equal(failed.receipt.status, 'BLOCKED');
  assert.ok(failed.blockers.includes('Second canonical read-back failed: Issue-side gone'));
});

test('admission revision binds the Issue-side item id and Status', () => {
  const snap = snapshot();
  const revision = items => verifyAdmission({ config, repository: FE, number: 71, snapshot: snap, project: project(), issueItems: items }).receipt.revision;
  const base = revision(issueSide(FE, 'Todo'));
  assert.notEqual(base, revision(issueSide(FE, 'Backlog')));
  assert.notEqual(base, revision([{ ...issueSide(FE, 'Todo')[0], id: 'OTHER_ITEM' }]));
  assert.equal(base, revision(issueSide(FE, 'Todo')));
});

test('Issue-side reader resolving a non-array blocks, on the first read and on the second read-back', async () => {
  const first = await admitWith({ items: async () => undefined });
  assert.equal(first.receipt.status, 'BLOCKED');
  assert.ok(first.blockers.includes('Project #5 Issue-side items unreadable: non-array result'));
  assert.ok(first.blockers.includes('Project #5 membership count 0, expected one.'));
  let reads = 0;
  const second = await admitWith({ items: async () => (++reads === 1 ? issueSide(FE, 'Todo') : undefined) });
  assert.equal(reads, 2);
  assert.equal(second.receipt.status, 'BLOCKED');
  assert.ok(second.blockers.includes('Second canonical read-back failed: non-array result'));
  // verifyAdmission without Issue-side items never falls back to the listing.
  const direct = verifyAdmission({ config, repository: FE, number: 71, snapshot: snapshot(), project: project(FE, 'Todo') });
  assert.ok(direct.blockers.includes('Project #5 membership count 0, expected one.'));
});

test('listing and Issue side disagree: the Issue side wins', async () => {
  const listing = project(FE, 'Backlog', 1); // item ITEM_0 / Backlog
  const result = await admitWith({ listing, items: async () => [{ id: 'PVTI_ISSUE', repository: FE, number: 71, status: 'Todo', archived: false }] });
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.receipt.project, { number: 5, itemId: 'PVTI_ISSUE', membershipCount: 1, status: 'Todo' });
  const snap = snapshot();
  const issueRevision = verifyAdmission({ config, repository: FE, number: 71, snapshot: snap, project: listing,
    issueItems: [{ id: 'PVTI_ISSUE', repository: FE, number: 71, status: 'Todo', archived: false }] }).receipt.revision;
  const listingLike = verifyAdmission({ config, repository: FE, number: 71, snapshot: snap, project: listing,
    issueItems: [{ id: 'ITEM_0', repository: FE, number: 71, status: 'Backlog', archived: false }] }).receipt.revision;
  assert.notEqual(issueRevision, listingLike);
});
