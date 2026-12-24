import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertFreshReceipt } from './issue-admission.mjs';
import {
  buildReconcilePlan,
  reserveCreateState,
  publicIntakeResult,
  run,
  validateClassification,
  verifyFinalState,
} from './issue-intake.mjs';

const config = {
  organization: 'ChipIn-one',
  project: {
    number: 5,
    statusField: 'Status',
    statusValues: ['Backlog', 'Todo', 'In Progress', 'Awaiting release', 'Done'],
  },
  issueFields: {
    Priority: { id: 1, options: ['P0', 'P1', 'P2', 'P3'] },
    Severity: { id: 2, options: ['Critical', 'Major', 'Minor'] },
  },
  issueTypes: { Task: 10, Bug: 11, Feature: 12 },
};

const DURABLE_BODY = '## Problem\nCurrent task behavior is incorrect and requires a concrete change.\n\n## Outcome\nDeliver a verifiable change with a stable outcome.\n\n## Acceptance\n- [ ] Verified result matches the specified behavior.\n';

const classification = {
  issueType: 'Bug',
  priority: 'P1',
  severity: 'Major',
};

function issueSnapshot({ type = null, priority = null, severity = null, state = 'open', stateReason = null } = {}) {
  const issueFieldValues = [];
  if (priority) issueFieldValues.push({ issue_field_id: 1, single_select_option: { name: priority } });
  if (severity) issueFieldValues.push({ issue_field_id: 2, single_select_option: { name: severity } });
  return {
    issue: {
      number: 999,
      repository_url: 'https://api.github.com/repos/ChipIn-one/chipin-frontend',
      title: 'Canonical intake test task',
      body: DURABLE_BODY,
      updated_at: '2026-10-09T12:00:00Z',
      assignees: [{ login: 'syllik' }],
      type: type ? { name: type } : null,
      node_id: 'ISSUE_NODE',
      html_url: 'https://github.com/ChipIn-one/chipin-frontend/issues/999',
      state,
      state_reason: stateReason,
    },
    issueFieldValues,
    blockedBy: [],
    blocking: [],
    parent: null,
    subIssues: [],
    relationsReadable: true,
  };
}

function project({ items = [] } = {}) {
  return {
    id: 'PROJECT',
    fields: [
      { name: 'Priority', isIssueField: true, issueField: { fullDatabaseId: '1', name: 'Priority' } },
      { name: 'Severity', isIssueField: true, issueField: { fullDatabaseId: '2', name: 'Severity' } },
      {
        id: 'STATUS_FIELD',
        name: 'Status',
        isIssueField: false,
        options: config.project.statusValues.map((name) => ({ id: 'STATUS_' + name, name })),
      },
    ],
    items,
  };
}

// Issue-side Project rows (readIssueProjectItems shape, the membership authority since .github#328).
function side(items = []) {
  return items.map((row) => ({ archived: false, ...row }));
}

// Issue-side reads served in order from `sequence` (arrays of listing-style items); the last one repeats.
function issueSideSequence(sequence) {
  let reads = 0;
  return async () => side(sequence[Math.min(reads++, sequence.length - 1)]);
}

function fullIssue() {
  return issueSnapshot({ type: 'Bug', priority: 'P1', severity: 'Major' });
}

function argsFor(operation = 'reconcile', target = 'ChipIn-one/chipin-frontend#999') {
  return [
    'apply', operation, target,
    '--type', 'Bug',
    '--priority', 'P1',
    '--severity', 'Major',
    ...(operation === 'create' ? ['--body', DURABLE_BODY] : []),
    '--activate', 'issue-intake-v1',
  ];
}

async function withoutExitLeak(fn) {
  const before = process.exitCode;
  process.exitCode = undefined;
  try { return await fn(); }
  finally { process.exitCode = before; }
}

test('fully explicit intake writes missing metadata, membership and Status, then returns a receipt', async () => {
  let issueReads = 0;
  let metadataWrites = 0;
  let membershipWrites = 0;
  let statusWrites = 0;
  // Issue-side reads: plan, reconcile, membership wait, Status read-back, final read-backs.
  const sides = [
    [],
    [],
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
  ];

  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      return issueReads === 1 ? issueSnapshot() : fullIssue();
    },
    // The organization listing stays stale (never shows the Issue): it is not a membership authority.
    readProjectSnapshot: async () => project(),
    writeIssueMetadata: async () => { metadataWrites += 1; },
    readIssueProjectItems: issueSideSequence(sides),
    addProjectMembership: async () => { membershipWrites += 1; return 'ITEM'; },
    initializeProjectStatus: async () => { statusWrites += 1; },
    projectMembershipReadDelayMs: 0,
    sleep: async () => {},
    writeFile: async () => {},
  }));

  assert.equal(result.action, 'complete');
  assert.equal(result.pending, undefined, 'a stale listing never turns a visible Issue-side item into pending-readback');
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.deepEqual(result.blockers, []);
  assert.equal(metadataWrites, 1);
  assert.equal(membershipWrites, 1);
  assert.equal(statusWrites, 1);
  assert.equal(result.receipt.project.membershipCount, 1);
  assert.equal(result.receipt.project.status, 'Backlog');
  assert.equal(result.receipt.issueType, 'Bug');
  assert.equal(result.receipt.milestone, null);
});

test('project read-back tolerates indexing beyond the legacy six-read window and waits for Status', async () => {
  let issueReads = 0;
  let membershipWrites = 0;
  let statusWrites = 0;
  let sleeps = 0;
  const delayed = Array.from({ length: 6 }, () => []);
  const sides = [
    [],
    [],
    ...delayed,
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
  ];

  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      return issueReads === 1 ? issueSnapshot() : fullIssue();
    },
    readProjectSnapshot: async () => project(),
    writeIssueMetadata: async () => {},
    readIssueProjectItems: issueSideSequence(sides),
    addProjectMembership: async () => { membershipWrites += 1; return 'ITEM'; },
    initializeProjectStatus: async (_client, _config, _project, itemId) => {
      statusWrites += 1;
      assert.equal(itemId, 'ITEM');
    },
    projectMembershipReadDelayMs: 0,
    sleep: async () => { sleeps += 1; },
    writeFile: async () => {},
  }));

  assert.equal(result.action, 'complete');
  assert.deepEqual(result.blockers, []);
  assert.equal(membershipWrites, 1);
  assert.equal(statusWrites, 1);
  assert.equal(sleeps, 6);
  assert.equal(result.receipt.project.membershipCount, 1);
  assert.equal(result.receipt.project.status, 'Backlog');
});


test('late Status initialization gets its own read-back after the final membership attempt', async () => {
  let issueReads = 0;
  let statusWrites = 0;
  const sides = [
    [],
    [],
    [],
    [],
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
    [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
  ];

  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      return issueReads === 1 ? issueSnapshot() : fullIssue();
    },
    readProjectSnapshot: async () => project(),
    writeIssueMetadata: async () => {},
    readIssueProjectItems: issueSideSequence(sides),
    addProjectMembership: async () => 'ITEM',
    initializeProjectStatus: async () => { statusWrites += 1; },
    projectMembershipReadAttempts: 3,
    projectStatusReadAttempts: 1,
    projectMembershipReadDelayMs: 0,
    sleep: async () => {},
    writeFile: async () => {},
  }));

  assert.equal(result.action, 'complete');
  assert.deepEqual(result.blockers, []);
  assert.equal(statusWrites, 1);
  assert.equal(result.receipt.project.membershipCount, 1);
  assert.equal(result.receipt.project.status, 'Backlog');
});

test('stale Project snapshot never overwrites an existing human-owned Status', async () => {
  let issueReads = 0;
  let membershipWrites = 0;
  let statusWrites = 0;

  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      return issueReads === 1 ? issueSnapshot() : fullIssue();
    },
    // the organization listing is stale: the Issue side already shows the item with a human Status
    readProjectSnapshot: async () => project(),
    writeIssueMetadata: async () => {},
    readIssueProjectItems: async () => side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'In Progress' }]),
    addProjectMembership: async () => { membershipWrites += 1; return 'ITEM'; },
    initializeProjectStatus: async () => { statusWrites += 1; },
    projectMembershipReadDelayMs: 0,
    sleep: async () => {},
    writeFile: async () => {},
  }));

  assert.equal(result.action, 'complete');
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.blockers, []);
  assert.equal(membershipWrites, 0);
  assert.equal(statusWrites, 0);
  assert.ok(result.applied.includes('project-membership:already-present'));
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.equal(result.receipt.project.membershipCount, 1);
  assert.equal(result.receipt.project.status, 'In Progress');
});

test('missing milestone is valid canonical intake and does not gate completion', () => {
  const { blockers, classification: checked } = validateClassification(config, {
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
  });
  assert.deepEqual(blockers, []);
  assert.deepEqual(checked, { issueType: 'Feature', priority: 'P2', severity: null });
});

test('Done is accepted only as a mirror of closed/completed Issue state', () => {
  const doneProject = project({
    items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Done' }],
  });
  const completed = issueSnapshot({
    type: 'Bug', priority: 'P1', severity: 'Major',
    state: 'closed', stateReason: 'completed',
  });
  const plan = buildReconcilePlan({
    config, repository: 'ChipIn-one/chipin-frontend', number: 999,
    classification, snapshot: completed, project: doneProject, issueItems: side(doneProject.items),
  });
  assert.equal(plan.action, 'noop');
  assert.deepEqual(plan.blockers, []);

  const final = verifyFinalState({
    config, repository: 'ChipIn-one/chipin-frontend', number: 999,
    classification, snapshot: completed, project: doneProject, issueItems: side(doneProject.items),
  });
  assert.deepEqual(final.blockers, []);
  assert.equal(final.receipt.project.status, 'Done');
  assert.equal(final.receipt.contractVersion, 'chipin-terminal-reconciliation/v1');
  assert.equal(final.receipt.status, 'TERMINAL_RECONCILED');
  assert.throws(() => assertFreshReceipt(final.receipt, { issue: 'ChipIn-one/chipin-frontend#999' }),
    /INTAKE_COMPLETE/);
});

test('Done on an open or not-planned Issue fails closed', () => {
  const doneProject = project({
    items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Done' }],
  });
  const snapshots = [
    fullIssue(),
    issueSnapshot({ type: 'Bug', priority: 'P1', severity: 'Major', state: 'closed', stateReason: 'not_planned' }),
  ];
  for (const snapshot of snapshots) {
    const plan = buildReconcilePlan({
      config, repository: 'ChipIn-one/chipin-frontend', number: 999,
      classification, snapshot, project: doneProject, issueItems: side(doneProject.items),
    });
    assert.equal(plan.action, 'incomplete');
    assert.match(plan.blockers.join('\n'), /Project Status Done is derived from Issue closed\/completed/);
  }
});

test('retired DEV status still fails closed', () => {
  const legacyProject = project({
    items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'DEV' }],
  });
  const plan = buildReconcilePlan({
    config, repository: 'ChipIn-one/chipin-frontend', number: 999,
    classification, snapshot: fullIssue(), project: legacyProject, issueItems: side(legacyProject.items),
  });
  assert.equal(plan.action, 'incomplete');
  assert.match(plan.blockers.join('\n'), /Project Status DEV is retired or unsupported/);
});

test('existing human values are preserved and mismatches block overwrite', () => {
  const same = buildReconcilePlan({
    config,
    repository: 'ChipIn-one/chipin-frontend',
    number: 999,
    classification,
    snapshot: fullIssue(),
    project: project(),
    issueItems: side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' }]),
  });
  assert.equal(same.action, 'noop');
  assert.deepEqual(same.operations, []);

  const conflict = buildReconcilePlan({
    config,
    repository: 'ChipIn-one/chipin-frontend',
    number: 999,
    classification,
    snapshot: issueSnapshot({ type: 'Bug', priority: 'P0', severity: 'Major' }),
    project: project(),
    issueItems: side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' }]),
  });
  assert.equal(conflict.action, 'incomplete');
  assert.match(conflict.blockers.join('\n'), /refusing to overwrite/);
});

test('Severity is type-specific: Bug requires it while Task can omit it', () => {
  assert.match(validateClassification(config, {
    issueType: 'Bug', priority: 'P1', severity: 'none',
  }).blockers.join('\n'), /Severity is required for Bug/);

  assert.deepEqual(validateClassification(config, {
    issueType: 'Task', priority: 'P2', severity: 'none',
  }).blockers, []);
});

test('missing membership is planned for add; duplicate membership is fail-closed', () => {
  const plan = (issueItems, listing = project()) => buildReconcilePlan({
    config,
    repository: 'ChipIn-one/chipin-frontend',
    number: 999,
    classification,
    snapshot: fullIssue(),
    project: listing,
    issueItems,
  });
  const missing = plan([]);
  assert.equal(missing.operations.some((operation) => operation.kind === 'addProjectMembership'), true);

  const duplicate = plan(side([
    { id: 'A', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' },
    { id: 'B', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' },
  ]));
  assert.equal(duplicate.action, 'incomplete');
  assert.match(duplicate.blockers.join('\n'), /duplicate membership/);

  // .github#328: the listing never decides membership; a stale listing without the item plans no add.
  const stale = plan(side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' }]));
  assert.equal(stale.action, 'noop');
  assert.equal(stale.observed.membershipCount, 1);
  const listingOnly = plan([], project({ items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' }] }));
  assert.equal(listingOnly.operations.some((operation) => operation.kind === 'addProjectMembership'), true);

  // Archived items never count: archived plus live is one membership, archived-only blocks instead of a second add.
  const mixed = plan([
    { id: 'OLD', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Done', archived: true },
    { id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo', archived: false },
  ]);
  assert.equal(mixed.action, 'noop');
  assert.equal(mixed.observed.status, 'Todo');
  const archivedOnly = plan([{ id: 'OLD', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo', archived: true }]);
  assert.equal(archivedOnly.action, 'incomplete');
  assert.deepEqual(archivedOnly.operations.filter((operation) => operation.kind === 'addProjectMembership'), []);
  assert.match(archivedOnly.blockers.join('\n'), /is archived \(1 archived, none live\); unarchive it manually/);

  // Unreadable Issue-side items (not an array, or a non-boolean archived state) block every Project write.
  for (const unreadable of [null, undefined, [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo', archived: null }]]) {
    const blocked = plan(unreadable);
    assert.equal(blocked.action, 'incomplete');
    assert.deepEqual(blocked.operations.filter((operation) => operation.kind === 'addProjectMembership' || operation.kind === 'initializeStatus'), []);
    assert.match(blocked.blockers.join('\n'), /membership is unreadable/);
  }
});

test('retry after partial create uses persisted issue identity and never creates a duplicate issue', async () => {
  let createCalls = 0;
  let issueReads = 0;
  let projectReads = 0;
  const result = await withoutExitLeak(() => run([
    ...argsFor('create', 'ChipIn-one/chipin-frontend'),
    '--title', 'Retry-safe test',
    '--state', '/tmp/state.json',
  ], { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({
      project: project({ items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }] }),
      blockers: [],
    }),
    readCreateState: async () => ({
      issueRef: 'ChipIn-one/chipin-frontend#999',
      classification,
      title: 'Retry-safe test',
    }),
    createIssue: async () => { createCalls += 1; throw new Error('must not create'); },
    readIssueSnapshot: async () => { issueReads += 1; return fullIssue(); },
    readProjectSnapshot: async () => {
      projectReads += 1;
      return project({ items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }] });
    },
    readIssueProjectItems: async () => side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }]),
    writeFile: async () => {},
  }));
  assert.equal(createCalls, 0);
  assert.equal(result.action, 'complete');
  assert.equal(result.applied.includes('resume-existing-issue'), true);
  assert.ok(issueReads >= 2);
  assert.ok(projectReads >= 1);
});


test('create rejects colliding resolved state and output paths before any write or API call', async () => {
  let reserveCalls = 0;
  let createCalls = 0;

  await assert.rejects(
    () => withoutExitLeak(() => run([
      ...argsFor('create', 'ChipIn-one/chipin-frontend'),
      '--title', 'Path collision',
      '--state', './same-create.json',
      '--output', 'same-create.json',
    ], { CHIPIN_ISSUE_WRITE: '1' }, {
      config,
      client: {},
      reserveCreateState: async () => { reserveCalls += 1; },
      createIssue: async () => {
        createCalls += 1;
        return { number: 999 };
      },
      writeFile: async () => {},
    })),
    /--state and --output to resolve to different paths/,
  );

  assert.equal(reserveCalls, 0);
  assert.equal(createCalls, 0);
});

test('unwritable create checkpoint fails before the API create call', async () => {
  let createCalls = 0;
  const result = await withoutExitLeak(() => run([
    ...argsFor('create', 'ChipIn-one/chipin-frontend'),
    '--title', 'Checkpoint preflight test',
    '--state', '/unwritable/state.json',
  ], { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readCreateState: async () => null,
    reserveCreateState: async () => { throw new Error('EACCES checkpoint'); },
    createIssue: async () => {
      createCalls += 1;
      return { number: 999 };
    },
    writeFile: async () => {},
  }));

  assert.equal(createCalls, 0);
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /EACCES checkpoint/);
});

test('create reservation is exclusive across concurrent claimants', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chipin-issue-intake-'));
  const statePath = join(directory, 'state.json');
  const value = {
    schemaVersion: 1,
    repository: 'ChipIn-one/chipin-frontend',
    classification,
    title: 'Concurrent create',
    phase: 'reserved-before-create',
  };

  try {
    const settled = await Promise.allSettled([
      reserveCreateState(statePath, value),
      reserveCreateState(statePath, value),
    ]);
    assert.equal(settled.filter((entry) => entry.status === 'fulfilled').length, 1);
    const rejected = settled.filter((entry) => entry.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.code, 'EEXIST');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('unreadable body file fails before checkpoint reservation or API create', async () => {
  let reserveCalls = 0;
  let createCalls = 0;
  const result = await withoutExitLeak(() => run([
    ...argsFor('create', 'ChipIn-one/chipin-frontend'),
    '--title', 'Unreadable body',
    '--body-file', '/missing/body.md',
    '--state', '/tmp/state.json',
  ], { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readCreateState: async () => null,
    readFile: async () => { throw new Error('ENOENT body'); },
    reserveCreateState: async () => { reserveCalls += 1; },
    createIssue: async () => {
      createCalls += 1;
      return { number: 999 };
    },
    writeFile: async () => {},
  }));

  assert.equal(reserveCalls, 0);
  assert.equal(createCalls, 0);
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /ENOENT body/);
});

test('reserved checkpoint without identity fails closed instead of creating a duplicate', async () => {
  let createCalls = 0;
  const result = await withoutExitLeak(() => run([
    ...argsFor('create', 'ChipIn-one/chipin-frontend'),
    '--title', 'Uncertain prior create',
    '--state', '/tmp/state.json',
  ], { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readCreateState: async () => ({
      schemaVersion: 1,
      repository: 'ChipIn-one/chipin-frontend',
      classification,
      title: 'Uncertain prior create',
      phase: 'reserved-before-create',
    }),
    createIssue: async () => {
      createCalls += 1;
      return { number: 999 };
    },
    writeFile: async () => {},
  }));

  assert.equal(createCalls, 0);
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /creation outcome is uncertain/);
});

test('API permission failure yields incomplete receipt and does not continue to Project writes', async () => {
  let projectWrites = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => issueSnapshot(),
    writeIssueMetadata: async () => { throw new Error('403 Forbidden'); },
    readIssueProjectItems: async () => [],
    addProjectMembership: async () => { projectWrites += 1; },
    initializeProjectStatus: async () => { projectWrites += 1; },
    writeFile: async () => {},
  }));
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /403 Forbidden/);
  assert.equal(projectWrites, 0);
});

test('read-back failure after a write is incomplete, never false success', async () => {
  let issueReads = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      if (issueReads === 1) return issueSnapshot();
      throw new Error('simulated read-back outage');
    },
    readIssueProjectItems: async () => [],
    writeIssueMetadata: async () => {},
    writeFile: async () => {},
  }));
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /read-back failed/);
});

test('final verification requires exactly one membership and a readable Status', () => {
  const result = verifyFinalState({
    config,
    repository: 'ChipIn-one/chipin-frontend',
    number: 999,
    classification,
    snapshot: fullIssue(),
    project: project(),
    issueItems: side([{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }]),
  });
  assert.match(result.blockers.join('\n'), /Status is missing/);
  // The listing alone is never read-back evidence, and archived items never count.
  for (const issueItems of [[], null, [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog', archived: true }]]) {
    const listingOnly = verifyFinalState({
      config, repository: 'ChipIn-one/chipin-frontend', number: 999, classification, snapshot: fullIssue(),
      project: project({ items: [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }] }), issueItems,
    });
    assert.equal(listingOnly.receipt.status, 'BLOCKED');
    assert.match(listingOnly.blockers.join('\n'), /membership count is 0/);
  }
});


test('agent entrypoint requires completed ChipIn intake after gh issue create', async () => {
  const agents = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8');
  assert.match(agents, /`gh issue create` alone is not completion/);
  assert.match(agents, /automation\/issue-intake\.md/);
  assert.match(agents, /exactly one Project #5 membership with readable Status and read-back receipt/);
});

test('cancelled or unreadable Issues never plan canonical metadata or Project writes', () => {
  for (const [state, reason] of [['closed', 'not_planned'], ['closed', null], [null, null]]) {
    const snapshot = issueSnapshot({ state, stateReason: reason });
    snapshot.issue.assignees = [];
    const plan = buildReconcilePlan({
      config, repository: 'ChipIn-one/chipin-frontend', number: 999,
      classification, snapshot, project: project(), issueItems: [],
    });
    assert.equal(plan.action, 'incomplete');
    assert.deepEqual(plan.operations, []);
    assert.match(plan.blockers.join(' '), /refusing all intake mutations/);
  }
});

test('closed/completed keeps its separate terminal Project Done reconciliation path', () => {
  const snapshot = issueSnapshot({
    type: 'Bug', priority: 'P1', severity: 'Major',
    state: 'closed', stateReason: 'completed',
  });
  const plan = buildReconcilePlan({
    config, repository: 'ChipIn-one/chipin-frontend', number: 999,
    classification, snapshot,
    project: project(),
    issueItems: side([{
      id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Done',
    }]),
  });
  assert.deepEqual(plan.operations, []);
  assert.equal(plan.action, 'noop');
});

test('PR-shaped, mismatched and unreadable native Issue identities cannot plan writes', () => {
  const variants = [
    snapshot => { snapshot.issue.pull_request = { url: 'https://api.github.com/repos/ChipIn-one/chipin-frontend/pulls/999' }; },
    snapshot => { snapshot.issue.number = 1000; },
    snapshot => { snapshot.issue.repository_url = 'https://api.github.com/repos/ChipIn-one/chipin-backend'; },
    snapshot => { snapshot.issue.node_id = null; },
  ];
  for (const mutate of variants) {
    const snapshot = issueSnapshot();
    snapshot.issue.assignees = [];
    mutate(snapshot);
    const plan = buildReconcilePlan({
      config, repository: 'ChipIn-one/chipin-frontend', number: 999,
      classification, snapshot, project: project(), issueItems: [],
    });
    assert.equal(plan.action, 'incomplete');
    assert.deepEqual(plan.operations, []);
    assert.match(plan.blockers.join(' '), /Native Issue identity.*PR-shaped/);
  }
});

test('final intake read-back revalidates native Issue and Project revision before INTAKE_COMPLETE', async () => {
  const stable = project({ items: [{
    id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog',
  }] });
  let issueReads = 0;
  let projectReads = 0;
  let itemReads = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config, client: {},
    readGlobalContext: async () => ({ project: stable, blockers: [] }),
    readIssueSnapshot: async () => { issueReads++; return fullIssue(); },
    readProjectSnapshot: async () => { projectReads++; return stable; },
    readIssueProjectItems: async () => { itemReads++; return side(stable.items); },
    writeFile: async () => {},
  }));
  assert.equal(result.action, 'complete');
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.equal(result.receipt.project.status, 'Backlog');
  assert.ok(issueReads >= 4, 'final confirmation must reread the native Issue');
  assert.ok(projectReads >= 2, 'final confirmation must reread Project #5');
  assert.equal(itemReads, 4, 'plan, reconcile and both final read-backs read the Issue-side items');
});

test('Project Status change at final receipt boundary blocks stale INTAKE_COMPLETE', async () => {
  const original = project({ items: [{
    id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog',
  }] });
  const changed = project({ items: [{
    id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'In Progress',
  }] });
  let itemReads = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config, client: {},
    readGlobalContext: async () => ({ project: original, blockers: [] }),
    readIssueSnapshot: async () => fullIssue(),
    readProjectSnapshot: async () => original,
    // plan, reconcile and the first final read see Backlog; the confirming re-read sees In Progress
    readIssueProjectItems: async () => side((++itemReads <= 3 ? original : changed).items),
    writeFile: async () => {},
  }));
  assert.equal(result.action, 'incomplete');
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.equal(result.receipt.project.status, 'In Progress');
  assert.ok(result.blockers.some(message => message.includes('STALE: native Issue/metadata/Project')));
});

test('late duplicate Project membership or missing final read denies writer completion', async () => {
  const original = project({ items: [{
    id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog',
  }] });
  const duplicate = project({ items: [
    { id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' },
    { id: 'ITEM2', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' },
  ] });
  for (const failure of ['duplicate', 'unreadable', 'issue-side-unreadable']) {
    let projectReads = 0;
    let itemReads = 0;
    const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
      config, client: {},
      readGlobalContext: async () => ({ project: original, blockers: [] }),
      readIssueSnapshot: async () => fullIssue(),
      readProjectSnapshot: async () => {
        if (++projectReads === 1 || failure !== 'unreadable') return original;
        throw new Error('Project #5 API 403');
      },
      readIssueProjectItems: async () => {
        if (++itemReads <= 3) return side(original.items);
        if (failure === 'duplicate') return side(duplicate.items);
        if (failure === 'issue-side-unreadable') throw new Error('Issue projectItems API 502');
        return side(original.items);
      },
      writeFile: async () => {},
    }));
    assert.equal(result.action, 'incomplete');
    assert.notEqual(result.receipt?.status, 'INTAKE_COMPLETE');
    assert.match(result.blockers.join(' '), { duplicate: /membership count 2/, unreadable: /403/, 'issue-side-unreadable': /502/ }[failure]);
  }
});

test('Issue body drift after final Project read cannot admit older revision', async () => {
  const stable = project({ items: [{
    id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog',
  }] });
  let issueReads = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, {
    config, client: {},
    readGlobalContext: async () => ({ project: stable, blockers: [] }),
    readIssueSnapshot: async () => {
      const issue = fullIssue();
      if (++issueReads >= 4) issue.issue.body += '\\nExtra human-owned acceptance detail.';
      return issue;
    },
    readProjectSnapshot: async () => stable,
    readIssueProjectItems: async () => side(stable.items),
    writeFile: async () => {},
  }));
  assert.equal(result.action, 'incomplete');
  assert.equal(result.receipt.status, 'BLOCKED');
  assert.ok(result.blockers.some(message => message.includes('STALE: native Issue/metadata/Project')));
});

// `sides`: Issue-side reads in order (plan, reconcile, waits, read-backs); the organization listing stays stale.
function pendingOverrides({ sides = [[]], onAdd, now, extra = {} } = {}) {
  let issueReads = 0;
  return {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readIssueSnapshot: async () => {
      issueReads += 1;
      return issueReads === 1 ? issueSnapshot() : fullIssue();
    },
    readProjectSnapshot: async () => project(),
    readIssueProjectItems: issueSideSequence(sides),
    writeIssueMetadata: async () => {},
    addProjectMembership: async () => { onAdd?.(); return 'ITEM'; },
    initializeProjectStatus: async () => {},
    projectMembershipReadDelayMs: 2000,
    sleep: async () => {},
    now,
    writeFile: async () => {},
    ...extra,
  };
}

test('membership add succeeds but the Issue side lags past the budget -> pending-readback, not BLOCKED', async () => {
  let adds = 0;
  let clock = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [[]],
    onAdd: () => { adds += 1; },
    now: () => { clock += 20000; return clock; },
    extra: { projectMembershipReadBudgetMs: 100000 },
  })));

  assert.equal(result.action, 'pending-readback');
  assert.deepEqual(result.blockers, []);
  assert.equal(result.receipt, null);
  assert.equal(result.pending.code, 'PROJECT_MEMBERSHIP_READBACK_PENDING');
  assert.match(result.pending.detail, /not visible on the Issue side/u);
  assert.equal(adds, 1);
  // Status is initialised on the returned item id before the membership wait
  assert.deepEqual(result.applied, ['issue-metadata', 'project-membership', 'status:Backlog']);

  // next drain: the Issue side shows the item -> the add is skipped and the intake completes
  let laterAdds = 0;
  const later = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
    ],
    onAdd: () => { laterAdds += 1; },
  })));
  assert.equal(later.action, 'complete');
  assert.equal(laterAdds, 0);
  assert.deepEqual(later.applied, ['issue-metadata', 'project-membership:already-present', 'status:Backlog']);
});

test('the Issue-side Project view prevents a second add while the listing is stale, and duplicates stay rejected', async () => {
  let adds = 0;
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
    ],
    onAdd: () => { adds += 1; },
  })));
  assert.equal(result.action, 'complete');
  assert.equal(adds, 0);
  assert.ok(result.applied.includes('project-membership:already-present'));

  const duplicate = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [[
      { id: 'A', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null },
      { id: 'B', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null },
    ]],
    onAdd: () => { adds += 1; },
  })));
  assert.equal(duplicate.action, 'incomplete');
  assert.match(duplicate.blockers.join(' '), /duplicate membership \(2 items/u);
  assert.equal(adds, 0);

  // A duplicate that appears between the plan and the reconcile read is still refused before any add.
  const late = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [[], [
      { id: 'A', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null },
      { id: 'B', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null },
    ]],
    onAdd: () => { adds += 1; },
  })));
  assert.match(late.blockers.join(' '), /duplicate membership \(2 items on the Issue\)/u);
  assert.equal(adds, 0);
});

test('membership wait is a time budget: reads stop when the next delay would exceed it, and succeed within it', async () => {
  let clock = 0;
  let reads = 0;
  const counting = pendingOverrides({
    sides: [[]],
    now: () => { clock += 30000; return clock; },
    extra: { projectMembershipReadBudgetMs: 240000, projectMembershipReadAttempts: 1000 },
  });
  const originalRead = counting.readIssueProjectItems;
  counting.readIssueProjectItems = async (...args) => { reads += 1; return originalRead(...args); };
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, counting));
  assert.equal(result.action, 'pending-readback');
  // 2 initial Issue-side reads (plan, reconcile), then one read per loop iteration; now() advances 30 s
  // per call (startedAt, then one check per iteration), so the 8th iteration sees 242 s > 240 s and stops: 2 + 8 reads.
  assert.equal(reads, 10);

  let fixedClock = 0;
  const within = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [
      [],
      [],
      ...Array.from({ length: 20 }, () => []),
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
    ],
    now: () => { fixedClock += 5000; return fixedClock; },
  })));
  assert.equal(within.action, 'complete');
});

test('Status is set on the known item id right after the add; a lagging Status read-back is pending, not BLOCKED', async () => {
  const statusCalls = [];
  const complete = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [
      [],
      [],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog' }],
    ],
    extra: { initializeProjectStatus: async (_client, _config, _project, itemId) => { statusCalls.push(itemId); } },
  })));
  assert.equal(complete.action, 'complete');
  assert.deepEqual(statusCalls, ['ITEM'], 'exactly one Status write, on the id returned by the add');

  const lagging = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [
      [],
      [],
      [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: null }],
    ],
    extra: { projectStatusReadAttempts: 2 },
  })));
  assert.equal(lagging.action, 'pending-readback');
  assert.equal(lagging.pending.code, 'PROJECT_STATUS_READBACK_PENDING');
  assert.deepEqual(lagging.blockers, []);

  // a human Status visible on the Issue side is never overwritten, and a stale listing no longer delays completion
  let writes = 0;
  const notOurs = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [[{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo' }]],
    extra: { initializeProjectStatus: async () => { writes += 1; }, projectStatusReadAttempts: 1 },
  })));
  assert.equal(writes, 0, 'Issue side shows a human Status: nothing is initialised');
  assert.equal(notOurs.action, 'complete');
  assert.equal(notOurs.pending, undefined);
  assert.equal(notOurs.receipt.project.status, 'Todo');
});

// ---- Archived and unreadable Issue-side items (.github#328) ----

test('archived plus live Issue-side items: the live item is the membership, nothing is added', async () => {
  let adds = 0;
  const statusCalls = [];
  const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
    sides: [[
      { id: 'OLD', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Done', archived: true },
      { id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog', archived: false },
    ]],
    onAdd: () => { adds += 1; },
    extra: { initializeProjectStatus: async (_c, _cfg, _p, itemId, value) => { statusCalls.push({ itemId, value }); } },
  })));
  assert.equal(result.action, 'complete');
  assert.equal(adds, 0);
  assert.deepEqual(statusCalls, []);
  assert.equal(result.receipt.status, 'INTAKE_COMPLETE');
  assert.deepEqual(result.receipt.project, { number: 5, itemId: 'ITEM', membershipCount: 1, status: 'Backlog' });
});

test('archived-only Issue-side item: BLOCKED with a clear reason, never re-added or left at count 0 silently', async () => {
  const archived = [{ id: 'OLD', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Todo', archived: true }];
  for (const sides of [[archived], [[], archived]]) { // archived at plan time, or archived between plan and reconcile
    let adds = 0;
    let statusWrites = 0;
    const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
      sides,
      onAdd: () => { adds += 1; },
      extra: { initializeProjectStatus: async () => { statusWrites += 1; } },
    })));
    assert.equal(result.action, 'incomplete');
    assert.equal(adds, 0);
    assert.equal(statusWrites, 0);
    assert.match(result.blockers.join('\n'), /item of ChipIn-one\/chipin-frontend#999 is archived \(1 archived, none live\); unarchive it manually/);
    assert.notEqual(result.receipt?.status, 'INTAKE_COMPLETE');
  }
});

test('unreadable Issue-side items block before any Project write', async () => {
  const cases = [
    async () => { throw new Error('Issue projectItems API 502'); },
    async () => [{ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status: 'Backlog', archived: null }],
    async () => null,
  ];
  for (const readIssueProjectItems of cases) {
    let projectWrites = 0;
    const result = await withoutExitLeak(() => run(argsFor(), { CHIPIN_ISSUE_WRITE: '1' }, pendingOverrides({
      onAdd: () => { projectWrites += 1; },
      extra: { readIssueProjectItems, initializeProjectStatus: async () => { projectWrites += 1; } },
    })));
    assert.equal(result.action, 'incomplete');
    assert.equal(projectWrites, 0);
    assert.match(result.blockers.join('\n'), /Issue-side items unreadable|membership is unreadable/);
    assert.equal(result.blockers.filter((blocker) => /unreadable/.test(blocker)).length, 1, 'one blocker per unreadable Issue-side read');
  }
  // A failed read is reported once, with its own cause (not also as a non-array result).
  const failed = await withoutExitLeak(() => run(['plan', ...argsFor().slice(1)], {}, pendingOverrides({
    extra: { readIssueProjectItems: async () => { throw new Error('Issue projectItems API 502'); } },
  })));
  assert.deepEqual(failed.blockers, ['Project #5 Issue-side items unreadable: Issue projectItems API 502; refusing Project writes.']);
});

// ---- --status Backlog|Todo on create (.github#218) ----

// `sides`: Issue-side reads in order; the organization listing stays stale (never shows the Issue).
function createRun({ status = undefined, sides = [[]], statusCalls, extra = {}, state = null } = {}) {
  let issueReads = 0;
  return withoutExitLeak(() => run([
    ...argsFor('create', 'ChipIn-one/chipin-frontend'),
    '--title', 'Approved plan sub-task',
    '--state', '/tmp/state-218.json',
    ...(status === undefined ? [] : ['--status', status]),
  ], { CHIPIN_ISSUE_WRITE: '1' }, {
    config,
    client: {},
    readGlobalContext: async () => ({ project: project(), blockers: [] }),
    readCreateState: async () => state,
    reserveCreateState: async () => {},
    writeCreateState: async () => {},
    createIssue: async () => ({ number: 999, html_url: 'https://github.com/ChipIn-one/chipin-frontend/issues/999' }),
    readIssueSnapshot: async () => { issueReads += 1; return fullIssue(); },
    readProjectSnapshot: async () => project(),
    readIssueProjectItems: issueSideSequence(sides),
    addProjectMembership: async () => 'ITEM',
    initializeProjectStatus: async (_client, _config, _project, itemId, value) => { statusCalls.push({ itemId, value }); },
    projectMembershipReadDelayMs: 0,
    sleep: async () => {},
    writeFile: async () => {},
    ...extra,
  }));
}

const item = (status) => ({ id: 'ITEM', repository: 'ChipIn-one/chipin-frontend', number: 999, status, archived: false });

test('create without --status keeps the Backlog default', async () => {
  const statusCalls = [];
  const result = await createRun({ statusCalls, sides: [[], [], [item('Backlog')]] });
  assert.equal(result.action, 'complete');
  assert.deepEqual(statusCalls, [{ itemId: 'ITEM', value: 'Backlog' }]);
  assert.equal(result.initialStatus, 'Backlog');
  assert.equal(result.receipt.project.status, 'Backlog');
});

test('create --status Todo never overwrites a Status already visible on the item', async () => {
  const statusCalls = [];
  const result = await createRun({
    status: 'Todo', statusCalls, sides: [[item('In Progress')]],
  });
  assert.equal(result.action, 'complete');
  assert.deepEqual(statusCalls, []);
  assert.ok(result.applied.includes('project-membership:already-present'));
  assert.equal(result.receipt.project.status, 'In Progress');
  assert.equal(result.initialStatusApplied, false);
  assert.match(result.initialStatusNote, /Requested initial Status Todo was not written: the item already had Status In Progress/);
});

test('create --status Todo blocks when the written Status reads back as something else', async () => {
  const statusCalls = [];
  const result = await createRun({ status: 'Todo', statusCalls, sides: [[], [], [item('Backlog')]] });
  assert.equal(result.action, 'incomplete');
  assert.deepEqual(statusCalls, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.match(result.blockers.join('\n'), /Project Status is Backlog after the Todo write; the Todo was not confirmed/);
  assert.equal(result.initialStatusApplied, true);
});

test('--status accepts only Backlog or Todo and only with create', async () => {
  for (const value of ['In Progress', 'Awaiting release', 'Done', 'todo', '']) {
    await assert.rejects(createRun({ status: value, statusCalls: [] }), /Unsupported --status|Missing|expected one of/);
  }
  await assert.rejects(withoutExitLeak(() => run([...argsFor(), '--status', 'Todo'], { CHIPIN_ISSUE_WRITE: '1' }, { config })),
    /--status is supported only with create/);
});

test('create retry with a different --status than the checkpoint fails closed', async () => {
  const statusCalls = [];
  const result = await createRun({
    status: 'Todo', statusCalls, sides: [[item('Backlog')]],
    state: { issueRef: 'ChipIn-one/chipin-frontend#999', classification, title: 'Approved plan sub-task', initialStatus: 'Backlog' },
  });
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /State initial Status differs from this retry/);
  assert.deepEqual(statusCalls, []);
});

test('plan create reports the requested initial Status', async () => {
  const result = await withoutExitLeak(() => run([
    'plan', 'create', 'ChipIn-one/chipin-frontend', '--type', 'Task', '--priority', 'P2', '--severity', 'none',
    '--title', 'Approved plan sub-task', '--body', DURABLE_BODY, '--status', 'Todo',
  ], {}, { config, client: {}, readGlobalContext: async () => ({ project: project(), blockers: [] }), writeFile: async () => {} }));
  assert.equal(result.action, 'ready-to-create');
  assert.equal(result.initialStatus, 'Todo');
});

test('a legacy create checkpoint without initialStatus resumes only as Backlog', async () => {
  const legacy = { issueRef: 'ChipIn-one/chipin-frontend#999', classification, title: 'Approved plan sub-task' };
  const todo = await createRun({ status: 'Todo', statusCalls: [], sides: [[item('Backlog')]], state: legacy });
  assert.equal(todo.action, 'incomplete');
  assert.match(todo.blockers.join('\n'), /State initial Status differs from this retry/);
  const backlog = await createRun({ statusCalls: [], sides: [[item('Backlog')]], state: legacy });
  assert.equal(backlog.action, 'complete');
  assert.ok(backlog.applied.includes('resume-existing-issue'));
  assert.equal(backlog.initialStatusApplied, false);
});

// ---- Todo vs the Project #5 built-in "Item added to project" Backlog (.github#236) ----

const T0 = Date.parse('2026-10-30T00:00:00Z');
const TODO_STATE = { issueRef: 'ChipIn-one/chipin-frontend#999', classification, title: 'Approved plan sub-task', initialStatus: 'Todo' };

// A fake Project board with a clock: sleep() advances it, the built-in workflow sets Backlog when the clock reaches
// `builtinAt` (ms after the add, null = never) and overwrites whatever Status is there, like the real one.
// Membership and Status are served by the Issue side (`issueLagReads` reads after the add still show nothing);
// the organization listing is stale and never shows the item (.github#328).
function board({ builtinAt = null, humanStatus = null, added = false, status = null, updatedAt = null, issueLagReads = 0 } = {}) {
  const b = {
    clock: T0, addedAt: added ? T0 : null, status, updatedAt, writes: [], adds: 0, lag: issueLagReads,
    tick() {
      if (b.addedAt !== null && builtinAt !== null && b.builtinFired !== true && b.clock >= b.addedAt + builtinAt) {
        b.builtinFired = true; b.status = 'Backlog'; b.updatedAt = new Date(b.clock).toISOString();
      }
    },
    overrides: {
      now: () => b.clock,
      sleep: async (ms) => { b.clock += ms; },
      addProjectMembership: async () => {
        b.adds += 1; b.addedAt = b.clock;
        if (humanStatus) { b.status = humanStatus; b.updatedAt = new Date(b.clock).toISOString(); }
        return 'ITEM';
      },
      readProjectSnapshot: async () => project(),
      readIssueProjectItems: async () => {
        b.tick();
        if (b.addedAt === null) return [];
        if (b.lag > 0) { b.lag -= 1; return []; }
        return [item(b.status)];
      },
      initializeProjectStatus: async (_c, _cfg, _p, itemId, value) => {
        b.writes.push({ itemId, value }); b.status = value; b.updatedAt = new Date(b.clock).toISOString();
      },
    },
  };
  return b;
}

function todoRun(b, { state = null, extra = {}, checkpoints = [] } = {}) {
  return createRun({
    status: 'Todo', statusCalls: [], state,
    extra: { projectMembershipReadDelayMs: 2000, ...b.overrides, writeCreateState: async (_path, value) => { checkpoints.push(value); }, ...extra },
  });
}

test('Todo, built-in Backlog lands before any write: waited for, then overridden once and settled', async () => {
  const b = board({ builtinAt: 4000 });
  const checkpoints = [];
  const result = await todoRun(b, { checkpoints });
  assert.equal(result.action, 'complete');
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }], 'nothing written right after the add; one override after the Backlog');
  assert.ok(result.applied.includes('status:Todo:override-built-in-backlog'));
  assert.equal(result.initialStatusApplied, true);
  assert.match(result.initialStatusNote, /overridden to the requested Todo/);
  assert.equal(result.receipt.project.status, 'Todo');
  assert.equal(checkpoints.at(-1).addedItemId, 'ITEM');
  assert.equal(checkpoints.at(-1).todoWritten, true);
});

test('Todo, built-in never fires: Todo is written directly only after the wait, and settles', async () => {
  const b = board();
  const result = await todoRun(b);
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.ok(b.clock - T0 >= 28000, 'waited the bounded budget before writing');
  assert.ok(result.applied.includes('status:Todo'));
  assert.equal(result.applied.includes('status:Todo:override-built-in-backlog'), false);
  assert.equal(result.initialStatusApplied, true);
  assert.equal(result.receipt.project.status, 'Todo');
});

test('Todo, built-in Backlog lands after the direct write (inside the settle): BLOCKED, never retried', async () => {
  const b = board({ builtinAt: 31000 });
  const result = await todoRun(b, { extra: { todoOverrideWaitBudgetMs: 30000 } });
  assert.equal(result.action, 'incomplete');
  assert.equal(b.writes.length, 1, 'one write only, no override loop');
  assert.match(result.blockers.join('\n'), /Project Status is Backlog after the Todo write and settle re-read/);
  assert.match(result.initialStatusNote, /Todo override blocked/);
  assert.equal(result.initialStatusApplied, true);
});

test('Todo, resume after pending-readback still overrides the item this create added', async () => {
  const b = board({ builtinAt: 1000, issueLagReads: 200 });
  const checkpoints = [];
  const first = await todoRun(b, { checkpoints, extra: { projectMembershipReadAttempts: 3 } });
  assert.equal(first.action, 'pending-readback');
  assert.deepEqual(b.writes, []);
  assert.equal(checkpoints.at(-1).addedItemId, 'ITEM');
  b.lag = 0; b.clock += 5000;
  const second = await todoRun(b, { state: checkpoints.at(-1) });
  assert.equal(second.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.ok(second.applied.includes('resume-existing-issue'));
  assert.ok(second.applied.includes('status:Todo:override-built-in-backlog'));
  assert.equal(second.initialStatusApplied, true);
  assert.equal(b.adds, 1);
  assert.equal(second.receipt.project.status, 'Todo');
});

test('Todo, resume after our own Todo write that the built-in then reverted is blocked, not overridden twice', async () => {
  const b = board({ added: true, status: 'Backlog', updatedAt: new Date(T0 + 5000).toISOString() });
  const result = await todoRun(b, { state: { ...TODO_STATE, addedItemId: 'ITEM', addedAt: new Date(T0).toISOString(), todoWritten: true } });
  assert.equal(result.action, 'incomplete');
  assert.deepEqual(b.writes, []);
  assert.match(result.blockers.join('\n'), /not overridden twice/);
  assert.match(result.initialStatusNote, /not overridden twice/);
});

test('Todo, resume after our Todo write that stayed Todo is complete and not misreported', async () => {
  const b = board({ added: true, status: 'Todo', updatedAt: new Date(T0 + 5000).toISOString() });
  const result = await todoRun(b, { state: { ...TODO_STATE, addedItemId: 'ITEM', addedAt: new Date(T0).toISOString(), todoWritten: true } });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, []);
  assert.equal(result.initialStatusApplied, false);
  assert.equal('initialStatusNote' in result, false);
});

test('Todo never overwrites a human Backlog on an item that existed before this run', async () => {
  const b = board({ added: true, status: 'Backlog', updatedAt: new Date(T0 - 86400000).toISOString() });
  const result = await todoRun(b);
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, []);
  assert.equal(b.adds, 0);
  assert.equal(result.receipt.project.status, 'Backlog');
  assert.equal(result.initialStatusApplied, false);
  assert.match(result.initialStatusNote, /already had Status Backlog, which is preserved/);
});

test('Todo preserves a non-Backlog Status a human set right after the add (built-in never fires)', async () => {
  const b = board({ humanStatus: 'In Progress' });
  const result = await todoRun(b);
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, []);
  assert.equal(result.receipt.project.status, 'In Progress');
  assert.equal(result.initialStatusApplied, false);
  assert.match(result.initialStatusNote, /already had Status In Progress, which is preserved/);
});

test('Todo with an old checkpoint (no addedItemId) never overrides a Backlog', async () => {
  const b = board({ added: true, status: 'Backlog', updatedAt: new Date(T0 + 1000).toISOString() });
  const result = await todoRun(b, { state: TODO_STATE });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, []);
  assert.equal(result.receipt.project.status, 'Backlog');
  assert.equal(result.initialStatusApplied, false);
  assert.match(result.initialStatusNote, /already had Status Backlog, which is preserved/);
});

test('Backlog requested is unchanged by the Todo override logic', async () => {
  const b = board({ builtinAt: 4000 });
  const result = await createRun({ statusCalls: [], extra: { ...b.overrides } });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Backlog' }]);
  assert.equal(result.receipt.project.status, 'Backlog');
});

test('a checkpoint that cannot record the added item blocks instead of silently dropping the override', async () => {
  const b = board();
  const result = await todoRun(b, { extra: { writeCreateState: async (_p, value) => { if (value.addedItemId) throw new Error('disk full'); } } });
  assert.equal(result.action, 'incomplete');
  assert.match(result.blockers.join('\n'), /Create checkpoint could not record the added Project item ITEM: disk full/);
});

test('Todo, resume with todoWritten and an Issue side that still shows no Status is pending again, not an error', async () => {
  const b = board({ added: true });
  const result = await todoRun(b, { state: { ...TODO_STATE, addedItemId: 'ITEM', todoWritten: true } });
  assert.equal(result.action, 'pending-readback');
  assert.equal(result.pending.code, 'PROJECT_STATUS_READBACK_PENDING');
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(b.writes, []);
});

test('Todo override written but the Issue side keeps showing Backlog: BLOCKED with an accurate note', async () => {
  const b = board({ builtinAt: 4000 });
  const result = await todoRun(b, { extra: { initializeProjectStatus: async (_c, _cfg, _p, itemId, value) => { b.writes.push({ itemId, value }); } } });
  assert.equal(result.action, 'incomplete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.ok(result.applied.includes('status:Todo:override-built-in-backlog'));
  assert.equal(result.initialStatusApplied, true);
  assert.match(result.initialStatusNote, /Todo override blocked: this run wrote Todo but the read-back still shows Backlog/);
  assert.doesNotMatch(result.initialStatusNote, /was overridden to the requested Todo/);
});

test('checkpoint persist failure after the Todo write is BLOCKED but the receipt still says Todo was applied', async () => {
  const b = board();
  const result = await todoRun(b, { extra: { writeCreateState: async (_p, value) => { if (value.todoWritten) throw new Error('disk full'); } } });
  assert.equal(result.action, 'incomplete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.match(result.blockers.join('\n'), /Create checkpoint could not record the Todo write on Project item ITEM: disk full/);
  assert.equal(result.initialStatusApplied, true);
  assert.ok(result.applied.includes('status:Todo'));
});

test('addRequestedAt is persisted before the add mutation', async () => {
  const b = board({ builtinAt: 1000 });
  const seen = [];
  await todoRun(b, { extra: { writeCreateState: async (_p, value) => { seen.push({ ...value, addsSoFar: b.adds }); } } });
  const requested = seen.find((value) => value.addRequestedAt);
  assert.equal(requested.addsSoFar, 0);
  assert.equal(seen.find((value) => value.addedItemId).addsSoFar, 1);
});

test('kill between the add and the id checkpoint: resume adopts the single item as ours and overrides it', async () => {
  const b = board({ added: true, status: 'Backlog', updatedAt: new Date(T0).toISOString() });
  const checkpoints = [];
  const result = await todoRun(b, { checkpoints, state: { ...TODO_STATE, addRequestedAt: new Date(T0).toISOString() } });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.equal(checkpoints[0].addedItemId, 'ITEM');
  assert.equal(b.adds, 0);
});

test('kill between the add and the id checkpoint, item not yet on the Issue side at plan time: it is adopted, not re-added', async () => {
  const b = board({ added: true, status: 'Backlog', updatedAt: new Date(T0).toISOString(), issueLagReads: 1 });
  const result = await todoRun(b, { state: { ...TODO_STATE, addRequestedAt: new Date(T0).toISOString() } });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.ok(result.applied.includes('project-membership:already-present'));
  assert.equal(b.adds, 0);
});

test('an item briefly missing from the Issue side during the Status wait is tolerated', async () => {
  const b = board({ builtinAt: 6000 });
  const real = b.overrides.readIssueProjectItems;
  let reads = 0;
  const result = await todoRun(b, { extra: { readIssueProjectItems: async () => {
    const rows = await real();
    return b.addedAt !== null && ++reads === 3 ? [] : rows;
  } } });
  assert.equal(result.action, 'complete');
  assert.deepEqual(b.writes, [{ itemId: 'ITEM', value: 'Todo' }]);
  assert.ok(result.applied.includes('status:Todo:override-built-in-backlog'));
});

test('an item still missing at the end of the Status wait is pending, not a hard failure', async () => {
  const b = board();
  const real = b.overrides.readIssueProjectItems;
  let reads = 0;
  const result = await todoRun(b, { extra: { readIssueProjectItems: async () => {
    const rows = await real();
    return b.addedAt !== null && ++reads >= 2 ? [] : rows;
  } } });
  assert.equal(result.action, 'pending-readback');
  assert.deepEqual(b.writes, []);
});

test('a public run writes the outcome and the number of blockers for a private repository', async () => {
  const outputs = async (target, env) => {
    const saved = process.exitCode;
    let text;
    const result = await run(['plan', 'reconcile', target, '--type', 'Task', '--priority', 'P2', '--owner', 'syllik', '--output', 'plan.json'], env, {
      config, client: {}, readGlobalContext: async () => { throw new Error('quoted answer'); }, writeFile: async (path, value) => { text = value; } });
    process.exitCode = saved;
    assert.match(result.blockers.join(), /quoted answer/, 'the caller still gets the whole result');
    return text;
  };
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github' };
  const shown = JSON.parse(await outputs('ChipIn-one/chipin-frontend#1', env));
  assert.deepEqual([shown.action, shown.blockerCount, shown.blockers, shown.receipt], ['incomplete', 1, undefined, undefined]);
  assert.doesNotMatch(await outputs('ChipIn-one/.github#1', env), /quoted answer/, 'an error text is withheld for a public repository too');
  assert.deepEqual(publicIntakeResult({ blockers: ['own words'] }, 'ChipIn-one/.github', { env }), { blockers: ['own words'] });
  assert.match(await outputs('ChipIn-one/chipin-frontend#1', {}), /quoted answer/);
});
