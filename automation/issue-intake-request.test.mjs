import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_PENDING_MS,
  PENDING_RETRY_GAP_MS,
  TRUSTED_ACTORS,
  buildIntakeArgs,
  drainQueue,
  intakeStatus,
  main,
  parseQueueComment,
  parseRequestBody,
  parseResultComment,
  pendingQueueItems,
  publicDrainSummary,
  renderQueueComment,
  renderReceiptComment,
  validateQueuedRequest,
  validateRequestEvent,
} from './issue-intake-request.mjs';
import { assertFreshReceipt } from './issue-admission.mjs';
import { buildReconcilePlan, run as runIntake, verifyFinalState } from './issue-intake.mjs';
import { AGENT_ACCOUNT, knownAccounts } from './known-accounts.mjs';

const OWNER_USER = { login: 'syllik', type: 'User' };
const BOT_USER = { login: 'github-actions[bot]', type: 'Bot' };

const config = {
  organization: 'ChipIn-one',
  project: {
    number: 5,
    statusField: 'Status',
    statusValues: ['Backlog', 'Todo', 'In Progress'],
  },
  issueFields: {
    Priority: { id: 1, options: ['P0', 'P1', 'P2', 'P3'] },
    Severity: { id: 2, options: ['Critical', 'Major', 'Minor'] },
  },
  issueTypes: { Task: 10, Feature: 11, Bug: 12 },
};

function body(request) {
  return [
    '<!-- chipin-issue-intake-request:v1',
    JSON.stringify(request),
    '-->',
  ].join('\n');
}

function event(overrides = {}) {
  const request = overrides.request ?? {
    target: 'ChipIn-one/chipin-frontend#308',
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
  };
  return {
    repository: { full_name: overrides.repository ?? 'ChipIn-one/.github' },
    issue: {
      number: 100,
      html_url: 'https://github.com/ChipIn-one/.github/issues/100',
      user: { login: overrides.actor ?? 'syllik' },
      title: overrides.title ?? '[issue-intake] ChipIn-one/chipin-frontend#308',
      body: overrides.body ?? body(request),
    },
    sender: { login: overrides.sender ?? overrides.actor ?? 'syllik' },
  };
}

test('parses one exact hidden JSON request marker', () => {
  assert.deepEqual(parseRequestBody(body({
    target: 'ChipIn-one/chipin-backend#146',
    issueType: 'Feature',
    priority: 'P2',
  })), {
    target: 'ChipIn-one/chipin-backend#146',
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
  });
});

test('rejects duplicate markers, retired releaseScope, and unsupported payload keys', () => {
  assert.throws(
    () => parseRequestBody(body({
      target: 'ChipIn-one/chipin-frontend#308',
      issueType: 'Feature',
      priority: 'P2',
    }) + '\n' + body({
      target: 'ChipIn-one/chipin-frontend#308',
      issueType: 'Feature',
      priority: 'P2',
    })),
    /exactly one/,
  );
  assert.throws(
    () => parseRequestBody(body({
      target: 'ChipIn-one/chipin-frontend#308',
      issueType: 'Feature',
      priority: 'P2',
      releaseScope: 'POST-PROD',
    })),
    /Unsupported intake request keys: releaseScope/,
  );
  assert.throws(
    () => parseRequestBody(body({
      target: 'ChipIn-one/chipin-frontend#308',
      issueType: 'Feature',
      priority: 'P2',
      command: 'rm -rf /',
    })),
    /Unsupported intake request keys/,
  );
});

test('trusted exact request validates without guessing classification', () => {
  const result = validateRequestEvent({ event: event(), config });
  assert.equal(result.valid, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.actor, 'syllik');
  assert.equal(result.request.target, 'ChipIn-one/chipin-frontend#308');
  assert.equal(result.request.severity, 'none');
  assert.equal(Object.hasOwn(result.request, 'releaseScope'), false);
});

test('untrusted author fails closed', () => {
  const result = validateRequestEvent({
    event: event({ actor: 'external-user' }),
    config,
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /not trusted/);
});

test('an unknown request author is refused when the trigger actor is trusted', () => {
  const result = validateRequestEvent({ event: event({ actor: 'external-user', sender: 'syllik' }), config });
  assert.equal(result.valid, false);
  assert.deepEqual(result.blockers, ['Request author external-user is not trusted for canonical intake.']);
});

test('untrusted edit/reopen trigger actor fails closed even when original author is trusted', () => {
  const result = validateRequestEvent({
    event: event({ actor: 'syllik', sender: 'external-collaborator' }),
    config,
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /trigger actor external-collaborator is not trusted/);
});

test('bridge and manual finalizer share one serialized canonical-write drain after durable enqueue', async () => {
  const [bridge, manual] = await Promise.all([
    readFile(new URL('../.github/workflows/issue-intake-connector-bridge.yml', import.meta.url), 'utf8'),
    readFile(new URL('../.github/workflows/issue-metadata-finalize.yml', import.meta.url), 'utf8'),
  ]);
  for (const workflow of [bridge, manual]) {
    assert.match(workflow, /group: canonical-issue-intake-writes/);
    assert.match(workflow, /issue-intake-request\.mjs drain/);
  }
  assert.match(bridge, /Persist durable queue record/);
  assert.doesNotMatch(bridge, /issue-intake-request\.mjs apply/);
  assert.match(manual, /Create durable control issue/);
  assert.doesNotMatch(manual, /issue-intake\.mjs apply reconcile/);
});

test('legacy queued v1 request with retired releaseScope fails closed', () => {
  const result = validateQueuedRequest(config, {
    schemaVersion: 1,
    requestIssue: 100,
    requestIssueUrl: 'https://github.com/ChipIn-one/.github/issues/100',
    actor: 'syllik',
    triggerActor: 'syllik',
    target: 'ChipIn-one/chipin-frontend#308',
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
    releaseScope: 'POST-PROD',
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /Unsupported queued intake request keys: releaseScope/);
  assert.equal(Object.hasOwn(result.request, 'releaseScope'), false);
});

test('durable queue preserves every pending snapshot even when multiple requests target the same issue', () => {
  const issue = { number: 100, user: OWNER_USER };
  const queuedA = {
    schemaVersion: 1,
    requestIssue: 100,
    target: 'ChipIn-one/chipin-frontend#308',
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
  };
  const queuedB = { ...queuedA, priority: 'P1' };
  const comments = [
    { id: 10, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queuedA) },
    { id: 11, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queuedB) },
    {
      id: 12,
      user: { login: 'github-actions[bot]' },
      body: renderReceiptComment({ status: 'complete', blockers: [], request: queuedA, intake: null }, 10),
    },
  ];
  assert.deepEqual(
    pendingQueueItems(issue, comments).map((entry) => entry.id),
    [11],
  );
});

test('unsupported target repository fails before canonical intake', () => {
  const request = {
    target: 'other-org/other-repo#1',
    issueType: 'Task',
    priority: 'P3',
    severity: 'none',
  };
  const result = validateRequestEvent({
    event: event({
      request,
      title: '[issue-intake] other-org/other-repo#1',
    }),
    config,
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /outside canonical ChipIn intake scope/);
});

test('title must exactly identify the same target as the payload', () => {
  const result = validateRequestEvent({
    event: event({ title: '[issue-intake] ChipIn-one/chipin-frontend#999' }),
    config,
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /must exactly match/);
});

test('Bug request requires explicit Severity through canonical classifier', () => {
  const request = {
    target: 'ChipIn-one/chipin-backend#146',
    issueType: 'Bug',
    priority: 'P1',
    severity: 'none',
  };
  const result = validateRequestEvent({
    event: event({
      request,
      title: '[issue-intake] ChipIn-one/chipin-backend#146',
    }),
    config,
  });
  assert.equal(result.valid, false);
  assert.match(result.blockers.join('\n'), /Severity is required for Bug/);
});

test('builds canonical reconcile argv without shell interpolation', () => {
  assert.deepEqual(buildIntakeArgs({
    target: 'ChipIn-one/chipin-frontend#308',
    issueType: 'Feature',
    priority: 'P2',
    severity: 'none',
  }, '/tmp/intake.json'), [
    'apply',
    'reconcile',
    'ChipIn-one/chipin-frontend#308',
    '--type',
    'Feature',
    '--priority',
    'P2',
    '--severity',
    'none',
    '--activate',
    'issue-intake-v1',
    '--output',
    '/tmp/intake.json',
  ]);
});

test('rendered success comment contains canonical read-back', () => {
  const comment = renderReceiptComment({
    status: 'complete',
    blockers: [],
    request: {
      target: 'ChipIn-one/.github#308',
      issueType: 'Feature',
      priority: 'P2',
      severity: 'none',
    },
    intake: {
      applied: ['issue-metadata', 'project-membership', 'status:Backlog'],
      receipt: {
        issueType: 'Feature',
        fields: {
          Priority: 'P2',
          Severity: null,
        },
        milestone: 'POST RELEASE 1.1',
        project: { membershipCount: 1, status: 'Backlog' },
      },
    },
  });
  assert.match(comment, /Outcome: \*\*COMPLETE\*\*/);
  assert.match(comment, /Milestone `POST RELEASE 1\.1`/);
  assert.match(comment, /Project #5: membership `1`, Status `Backlog`/);
  assert.match(comment, /issue-metadata/);
});

test('KB owner travels through validated bridge queue into canonical writer', () => {
  const request = {
    target: 'ChipIn-one/chipin-knowledge-base#33',
    issueType: 'Task',
    priority: 'P2',
    severity: 'none',
    owner: 'syllik',
  };
  const parsed = parseRequestBody(body(request));
  assert.equal(parsed.owner, 'syllik');
  const validated = validateQueuedRequest(config, {
    ...request,
    schemaVersion: 1,
    requestIssue: 100,
    requestIssueUrl: 'https://github.com/ChipIn-one/.github/issues/100',
    actor: 'syllik',
    triggerActor: 'syllik',
  });
  assert.equal(validated.valid, true);
  assert.equal(validated.request.owner, 'syllik');
  const args = buildIntakeArgs(validated.request, 'receipt.json');
  assert.equal(args[args.indexOf('--owner') + 1], 'syllik');
  const noOwner = validateQueuedRequest(config, { ...request, owner: undefined });
  assert.equal(noOwner.valid, false);
  assert.match(noOwner.blockers.join('\n'), /explicitly selected/);
  const wrongFixedOwner = validateQueuedRequest(config, { ...request, target: 'ChipIn-one/chipin-backend#168' });
  assert.match(wrongFixedOwner.blockers.join('\n'), /Owner policy conflict/);
});

test('a pending read-back is a distinct retryable bridge status, not a blocker', () => {
  const target = 'ChipIn-one/chipin-frontend#466';
  const pending = { issue: target, action: 'pending-readback', blockers: [], receipt: null, pending: { code: 'PROJECT_MEMBERSHIP_READBACK_PENDING', detail: 'listing lag' } };
  let blockers = [];
  assert.equal(intakeStatus(pending, target, blockers), 'pending');
  assert.deepEqual(blockers, []);

  blockers = [];
  assert.equal(intakeStatus({ ...pending, issue: 'ChipIn-one/chipin-frontend#1' }, target, blockers), 'blocked');
  assert.equal(blockers.length, 1);

  blockers = [];
  assert.equal(intakeStatus({ issue: target, action: 'complete', receipt: { status: 'INTAKE_COMPLETE' } }, target, blockers), 'complete');
  blockers = [];
  assert.equal(intakeStatus({ issue: target, action: 'incomplete', blockers: ['x'] }, target, ['x']), 'blocked');

  const comment = renderReceiptComment({
    status: 'pending',
    blockers: [],
    request: { target, issueType: 'Task', priority: 'P2', severity: 'none' },
    intake: { applied: ['issue-metadata', 'project-membership'], receipt: null },
    pending: pending.pending,
  }, 42);
  assert.match(comment, /Outcome: \*\*PENDING\*\*/);
  assert.match(comment, /PROJECT_MEMBERSHIP_READBACK_PENDING/);
  assert.match(comment, /next drain retries it automatically/);
  assert.doesNotMatch(comment, /edit\/reopen this request to retry/);
  assert.match(comment, /"status":"pending"/);

  const queued = { schemaVersion: 1, requestIssue: 100, target, issueType: 'Task', priority: 'P2', severity: 'none' };
  const comments = [
    { id: 10, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queued) },
    { id: 11, user: { login: 'github-actions[bot]' }, body: comment.replace('"queueCommentId":42', '"queueCommentId":10') },
  ];
  assert.deepEqual(pendingQueueItems({ number: 100, user: OWNER_USER }, comments).map((entry) => [entry.id, entry.pendingRetries]), [[10, 1]]);
  const blockedComments = [
    comments[0],
    { id: 12, user: { login: 'github-actions[bot]' }, body: renderReceiptComment({ status: 'blocked', blockers: ['x'], request: queued, intake: null }, 10) },
  ];
  assert.deepEqual(pendingQueueItems({ number: 100, user: OWNER_USER }, blockedComments), []);
});

test('drain keeps a pending control Issue open, closes the others, and reports outcome pending without attention', async () => {
  const target = 'ChipIn-one/chipin-frontend#466';
  const queuedPending = { schemaVersion: 1, requestIssue: 140, target, issueType: 'Task', priority: 'P2', severity: 'none' };
  const queuedDone = { ...queuedPending, requestIssue: 141, target: 'ChipIn-one/chipin-frontend#467' };
  const calls = [];
  const queueClient = {
    listAll: async (path) => {
      calls.push(path);
      if (path.startsWith('/repos/ChipIn-one/.github/issues?')) {
        return [
          { number: 140, title: '[issue-intake] ' + target, html_url: 'u140', user: OWNER_USER },
          { number: 141, title: '[issue-intake] ChipIn-one/chipin-frontend#467', html_url: 'u141', user: BOT_USER },
          { number: 142, title: 'unrelated', html_url: 'u142' },
        ];
      }
      if (path.endsWith('/issues/140/comments')) return [{ id: 10, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queuedPending) }];
      if (path.endsWith('/issues/141/comments')) return [{ id: 20, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queuedDone) }];
      throw new Error('unexpected ' + path);
    },
    request: async (path, options) => { calls.push(path + ' ' + options.method + ' ' + JSON.stringify(options.body)); return {}; },
  };
  const intakeRunner = async (argv) => {
    const issue = argv[2];
    if (issue === target) return { issue, action: 'pending-readback', blockers: [], receipt: null, applied: ['project-membership'], pending: { code: 'PROJECT_MEMBERSHIP_READBACK_PENDING', detail: 'lag' } };
    return { issue, action: 'complete', blockers: [], applied: [], receipt: { status: 'INTAKE_COMPLETE', fields: {}, project: { membershipCount: 1, status: 'Backlog' } } };
  };

  const summary = await drainQueue({ config, queueClient, writeToken: 'w', intakeRunner, state: 'open' });
  assert.equal(summary.outcome, 'pending');
  assert.deepEqual(summary.entries.map((entry) => [entry.requestIssue, entry.status]), [[140, 'pending'], [141, 'complete']]);
  assert.ok(calls[0].includes('state=open'));
  assert.ok(!calls.some((call) => call.startsWith('/repos/ChipIn-one/.github/issues/140 PATCH')), 'pending Issue must stay open');
  assert.ok(calls.some((call) => call.startsWith('/repos/ChipIn-one/.github/issues/141 PATCH')), 'completed Issue is closed');
  const pendingComment = calls.find((call) => call.startsWith('/repos/ChipIn-one/.github/issues/140/comments POST'));
  assert.match(pendingComment, /PENDING/);

  await assert.rejects(drainQueue({ config, queueClient, writeToken: 'w', intakeRunner, state: 'closed' }), /Drain state must be all or open/);
});

test('scheduled retry drain exists, is serialized with the writers and scans open control Issues only', async () => {
  const workflow = await readFile(new URL('../.github/workflows/issue-intake-drain-retry.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^  schedule:$/m);
  assert.match(workflow, /group: canonical-issue-intake-writes/);
  assert.match(workflow, /issue-intake-request\.mjs drain/);
  assert.match(workflow, /--state open/);
  assert.doesNotMatch(workflow, /issue-intake\.mjs apply/);
});

test('a request still pending after MAX_PENDING_MS is reported BLOCKED and its control Issue closed', async () => {
  const target = 'ChipIn-one/chipin-frontend#466';
  const queued = { schemaVersion: 1, requestIssue: 140, target, issueType: 'Task', priority: 'P2', severity: 'none' };
  const pendingReceipt = { status: 'pending', blockers: [], request: queued, intake: { applied: [], receipt: null }, pending: { code: 'PROJECT_MEMBERSHIP_READBACK_PENDING', detail: 'lag' } };
  const NOW = Date.parse('2026-12-24T12:00:00Z');
  const HOUR = 3_600_000;
  assert.equal(MAX_PENDING_MS, 3 * HOUR);
  const ago = (ms) => new Date(NOW - ms).toISOString();
  // `ages`: one PENDING result per entry, by its age in ms (or a raw created_at)
  const comments = (ages) => [
    { id: 10, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queued) },
    ...ages.map((age, index) => ({ id: 11 + index, created_at: typeof age === 'number' ? ago(age) : age, user: { login: 'github-actions[bot]' }, body: renderReceiptComment(pendingReceipt, 10) })),
  ];
  const makeClient = (ages) => {
    const calls = [];
    return { calls, client: {
      listAll: async (path) => {
        if (path.startsWith('/repos/ChipIn-one/.github/issues?')) return [{ number: 140, title: '[issue-intake] ' + target, html_url: 'u', user: OWNER_USER }];
        if (path.endsWith('/issues/140/comments')) return comments(ages);
        throw new Error('unexpected ' + path);
      },
      request: async (path, options) => { calls.push(path + ' ' + options.method + ' ' + JSON.stringify(options.body)); return {}; },
    } };
  };
  const stillPending = async (argv) => ({ issue: argv[2], action: 'pending-readback', blockers: [], receipt: null, applied: [], pending: { code: 'PROJECT_MEMBERSHIP_READBACK_PENDING', detail: 'lag' } });

  let attempts = 0;
  const drain = (client) => drainQueue({ config, queueClient: client, writeToken: 'w', intakeRunner: (argv) => { attempts += 1; return stillPending(argv); }, state: 'open', now: () => NOW });

  // no result yet, or many retries in a short time: the number of runs does not matter
  for (const ages of [[], [3 * HOUR - 1], Array.from({ length: 12 }, (_, index) => (index + 5) * 60_000)]) {
    const early = makeClient(ages);
    assert.equal((await drain(early.client)).outcome, 'pending', JSON.stringify(ages));
    assert.ok(!early.calls.some((call) => call.includes('/issues/140 PATCH')), 'still retrying: Issue stays open');
  }
  // a fresh PENDING result is not repeated: no intake run, no comment, the Issue stays open
  const GAP = PENDING_RETRY_GAP_MS;
  assert.equal(GAP, 5 * 60_000);
  for (const [ages, tried] of [[[GAP - 1], 0], [[2 * HOUR, 0], 0], [[GAP], 1], [[GAP * 2], 1], [[GAP - 1, 3 * HOUR - 1], 0], [[GAP - 1, 3 * HOUR], 1]]) {
    attempts = 0;
    const { client, calls } = makeClient(ages);
    const summary = await drain(client);
    assert.equal(attempts, tried, JSON.stringify(ages));
    if (tried === 0) assert.deepEqual([summary.outcome, summary.entries.map((entry) => entry.status), calls], ['pending', ['pending'], []]);
  }
  // the first result counts, not the newest; one that has no readable date does not switch the limit off
  for (const ages of [[3 * HOUR], [8 * HOUR, 60_000], [undefined]]) {
    const late = makeClient(ages);
    const summary = await drain(late.client);
    assert.equal(summary.outcome, 'attention-required', JSON.stringify(ages));
    assert.match(summary.entries[0].blockers.join(' '), new RegExp(`still pending after ${ages.length} PENDING results over more than 3 hours`));
    assert.ok(late.calls.some((call) => call.includes('/issues/140 PATCH')), 'blocked: Issue is closed');
    assert.match(late.calls.find((call) => call.includes('/comments POST')), /BLOCKED/);
    assert.match(late.calls.find((call) => call.includes('/comments POST')), new RegExp('- `Read-back still pending after ' + ages.length + ' PENDING results over more than 3 hours: details withheld'));
  }

  // a run that completes after earlier PENDING results closes the Issue normally
  const completes = makeClient([8 * HOUR, HOUR]);
  const summaryComplete = await drainQueue({ config, queueClient: completes.client, writeToken: 'w', state: 'open',
    intakeRunner: async (argv) => ({ issue: argv[2], action: 'complete', blockers: [], applied: [], receipt: { status: 'INTAKE_COMPLETE', fields: {}, project: { membershipCount: 1, status: 'Backlog' } } }) });
  assert.equal(summaryComplete.outcome, 'complete');
  assert.ok(completes.calls.some((call) => call.includes('/issues/140 PATCH')));
});

// --- control Issue author and quoted text -------------------------------------------------------------
const TARGET = 'ChipIn-one/chipin-frontend#466';
const PUBLIC_TARGET = 'ChipIn-one/.github#466';
const QUEUED = { schemaVersion: 1, requestIssue: 140, actor: 'syllik', triggerActor: 'syllik', target: TARGET, issueType: 'Task', priority: 'P2', severity: 'none' };
const QUEUE_COMMENTS = [{ id: 10, user: BOT_USER, body: renderQueueComment(QUEUED) }];
// other people, another app, an account without a kind, a deleted account
const OTHER_AUTHORS = [
  { login: 'external-user', type: 'User' }, { login: 'olegbal', type: 'User' }, { login: 'github-actions', type: 'User' },
  { login: 'github-actions[bot]', type: 'User' }, { login: 'github-actions', __typename: 'User' }, { login: 'other-app[bot]', type: 'Bot' },
  { login: 'syllik' }, null, undefined,
];

test('a queued request counts only on a control Issue of a trusted requester', () => {
  for (const user of [OWNER_USER, BOT_USER, { login: 'github-actions', __typename: 'Bot' }]) {
    assert.equal(pendingQueueItems({ number: 140, user }, QUEUE_COMMENTS).length, 1);
  }
  for (const user of OTHER_AUTHORS) assert.deepEqual(pendingQueueItems({ number: 140, user }, QUEUE_COMMENTS), []);
  assert.deepEqual([...TRUSTED_ACTORS].sort(), ['deep-dark-billy[bot]', 'github-actions[bot]', 'syllik']);
});

test('the login of the agents\' App counts only with its id, as the author and as the sender', () => {
  const user = { ...AGENT_ACCOUNT, type: 'Bot' };
  const request = event();
  const check = (author, sender) => validateRequestEvent({ config, event: { ...request, issue: { ...request.issue, user: author }, sender } }).valid;
  assert.equal(pendingQueueItems({ number: 140, user }, QUEUE_COMMENTS).length, 1);
  assert.equal(check(user, user), true);
  for (const other of [{ login: user.login, type: 'Bot' }, { ...user, id: 1 }, { ...user, id: String(user.id) }]) {
    assert.deepEqual(pendingQueueItems({ number: 140, user: other }, QUEUE_COMMENTS), []);
    assert.equal(check(other, user), false);
    assert.equal(check(user, other), false);
  }
});

test('queue and result comments count only from the queue comment author', () => {
  const issue = { number: 140, user: OWNER_USER };
  const user = { login: 'external-user', type: 'User' };
  assert.deepEqual(pendingQueueItems(issue, [{ ...QUEUE_COMMENTS[0], user }]), [], 'a queue comment');
  const result = renderReceiptComment({ status: 'complete', blockers: [], request: QUEUED, intake: null }, 10);
  assert.deepEqual(pendingQueueItems(issue, [...QUEUE_COMMENTS, { id: 11, user: BOT_USER, body: result }]), []);
  assert.deepEqual(pendingQueueItems(issue, [...QUEUE_COMMENTS, { id: 11, user, body: result }]).map(entry => entry.id), [10], 'a result comment');
});

test('drain leaves a control Issue of any other author untouched', async () => {
  for (const user of OTHER_AUTHORS) {
    const calls = [];
    const summary = await drainQueue({ config, writeToken: 'w', state: 'open',
      queueClient: {
        listAll: async (path) => {
          calls.push(path);
          return path.includes('/comments') ? QUEUE_COMMENTS : [{ number: 140, title: '[issue-intake] ' + TARGET, html_url: 'u', user }];
        },
        request: async (path) => { throw new Error('unexpected write ' + path); },
      },
      intakeRunner: async () => { throw new Error('unexpected intake'); } });
    assert.deepEqual(summary.entries, []);
    assert.equal(summary.outcome, 'complete');
    assert.equal(calls.length, 1, 'its comments are not read');
  }
});

test('bridge job runs only for a request title, a known author and a known sender', async () => {
  const text = await readFile(new URL('../.github/workflows/issue-intake-connector-bridge.yml', import.meta.url), 'utf8');
  const condition = /^  validate:\n(?:    #.*\n)*    if: >-\n((?:      .*\n)+)/m.exec(text)[1].trim().replace(/\s+/g, ' ');
  const accounts = /fromJSON\('(\[[^']*\])'\)/.exec(condition)[1];
  assert.deepEqual(JSON.parse(accounts).sort(), [...knownAccounts()].sort());
  assert.equal(condition, "startsWith(github.event.issue.title, '[issue-intake] ')"
    + ` && contains(fromJSON('${accounts}'), github.event.issue.user.login)`
    + ` && contains(fromJSON('${accounts}'), github.event.sender.login)`);
  assert.match(text, /^  drain:\n    needs: validate\n    if: needs\.validate\.result == 'success'$/m);
});

test('applied items and the pending detail are quoted on one line', () => {
  const text = '-->\n## Heading\n@olegbal `c`';
  const receipt = { status: 'pending', request: { ...QUEUED, target: PUBLIC_TARGET }, blockers: [], pending: { code: text, detail: text }, intake: { applied: [text] } };
  const comment = renderReceiptComment(receipt);
  assert.match(comment, /^- Applied: `[^`\n]+`$/m);
  assert.match(comment, /^- Pending: `[^`\n]+` — `[^`\n]+`$/m);
  assert.doesNotMatch(comment, /-->|^## Heading/m);
});

test('a rendered receipt carries only its own marker', () => {
  const texts = [
    renderQueueComment(QUEUED),
    '<!-- chipin-issue-intake-result:v1 ' + JSON.stringify({ queueCommentId: 10, status: 'complete' }) + ' -->',
    '-->\n\n## Heading\n@olegbal [a](b) `c`',
  ];
  for (const text of texts) {
    // a JSON payload spells the comment delimiters as escapes
    const spelled = (value) => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    const requests = [
      { target: TARGET, issueType: 'Task', priority: 'P2', [text]: 'x' },
      { target: text, issueType: text, priority: text, severity: text, owner: text },
    ];
    for (const request of requests) {
      const result = validateRequestEvent({ event: event({ title: '[issue-intake] ' + text, body: '<!-- chipin-issue-intake-request:v1\n' + spelled(request) + '\n-->' }), config });
      assert.equal(result.valid, false);
      const receipt = { ...result, status: 'blocked' };
      const comment = renderReceiptComment(receipt);
      assert.equal(parseQueueComment(comment), null);
      assert.equal(parseResultComment(comment), null);
      assert.doesNotMatch(comment, /<!--|-->/);
      assert.doesNotMatch(comment, /^## Heading/m);
      assert.doesNotMatch(comment.replace(/`[^`\n]*`/g, ''), /@olegbal|\[a\]/, 'quoted text stays inside code spans');
      const numbered = renderReceiptComment(receipt, 77);
      assert.equal(parseQueueComment(numbered), null);
      assert.deepEqual(parseResultComment(numbered), { queueCommentId: 77, status: 'blocked', intake: null });
    }
  }
});

test('queue and result markers carry any value and parse back unchanged', () => {
  const text = '--> <!-- chipin-issue-intake-queued:v1 {} -->';
  const queued = { ...QUEUED, requestIssueUrl: null, target: text };
  assert.deepEqual(parseQueueComment(renderQueueComment(queued)), queued);
  const comment = renderReceiptComment({ status: 'complete', blockers: [], request: { ...QUEUED, target: PUBLIC_TARGET },
    intake: { applied: [text], receipt: { milestone: text, assignees: [text] } } }, 10);
  assert.deepEqual(parseResultComment(comment).intake, { milestone: text, assignees: [text] });
  assert.equal(parseQueueComment(comment), null);
});

test('the uploaded drain summary counts the blockers of private repositories in a public run', () => {
  const entry = (target, blocker) => ({ requestIssue: 1, target, status: 'blocked', blockers: [blocker] });
  const summary = { outcome: 'attention-required', entries: [entry('ChipIn-one/chipin-frontend#1', 'quoted'), entry('ChipIn-one/unknown#1', 'quoted'),
    entry(undefined, 'quoted'), entry('ChipIn-one/.github#1', 'quoted by ChipIn-one/chipin-backend#2'), entry('ChipIn-one/.github#1', 'own words')] };
  const shown = publicDrainSummary(summary, { env: { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github' } });
  assert.deepEqual(shown.entries.map(e => e.blockers ?? e.blockerCount), [1, 1, 1, 1, ['own words']]);
  assert.equal(shown.outcome, 'attention-required');
  assert.deepEqual(publicDrainSummary(summary, { env: {} }), summary);
});

test('CLI drain: the summary file of a public run is filtered', async () => {
  const target = 'ChipIn-one/chipin-frontend#466';
  const queued = { schemaVersion: 1, requestIssue: 140, target, issueType: 'Task', priority: 'P2', severity: 'none' };
  const queueClient = {
    listAll: async path => (path.endsWith('/comments') ? [{ id: 10, user: { login: 'github-actions[bot]' }, body: renderQueueComment(queued) }]
      : [{ number: 140, title: '[issue-intake] ' + target, html_url: 'u', user: OWNER_USER }]),
    request: async () => ({}),
  };
  const directory = await mkdtemp(join(tmpdir(), 'drain-'));
  const output = join(directory, 'summary.json');
  const saved = process.exitCode;
  try {
    await main(['drain', '--summary-output', output], { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github', CHIPIN_CANONICAL_WRITE_TOKEN: 'w' },
      { queueClient, intakeRunner: async () => { throw new Error('quoted answer'); } });
    const text = await readFile(output, 'utf8');
    assert.doesNotMatch(text, /quoted answer/);
    assert.deepEqual(JSON.parse(text).entries.map(e => [e.target, e.status, e.blockerCount]), [[target, 'blocked', 1]]);
  } finally { process.exitCode = saved; await rm(directory, { recursive: true, force: true }); }
});

// --- output rule of the result comment ----------------------------------------------------------------
const PRIVATE_TARGETS = [TARGET, 'ChipIn-one/unknown#466'];
const ADMISSION = { contractVersion: 'chipin-issue-admission/v1', status: 'INTAKE_COMPLETE', revision: 'a'.repeat(64), checkedAt: '2026-01-02T03:04:05.000Z' };
const fullReceipt = (target) => ({
  ...ADMISSION, issue: target, issueUrl: 'sentinel-url', issueUpdatedAt: 'sentinel-updated', issueType: 'sentinel-type',
  fields: { Priority: 'sentinel-priority', Severity: 'sentinel-severity' }, assignees: ['sentinel-assignee'], requiredAssignee: 'sentinel-required',
  project: { number: 5, itemId: 'sentinel-item', membershipCount: 'sentinel-count', status: 'sentinel-status' }, milestone: 'sentinel-milestone',
  relationships: { blockedBy: ['sentinel-blocked-by'], blocking: ['sentinel-blocking'], parent: 'sentinel-parent', subIssues: ['sentinel-child'] }, blockers: [],
});
const resultOf = (target, over = {}) => ({ status: 'complete', request: { ...QUEUED, target }, blockers: [],
  intake: { applied: ['sentinel-applied'], initialStatusNote: 'sentinel-note', receipt: fullReceipt(target) }, ...over });

test('result comment: a completed intake of a non-public target holds the request and the admission payload only', () => {
  for (const target of PRIVATE_TARGETS) {
    const comment = renderReceiptComment(resultOf(target), 10);
    assert.doesNotMatch(comment, /sentinel/);
    for (const kept of ['**COMPLETE**', `Target: \`${target}\``, 'Requested: `Task` / `P2` / severity `none`',
      `Admission: \`INTAKE_COMPLETE\`, revision \`${ADMISSION.revision}\`, read-back \`${ADMISSION.checkedAt}\``]) assert.ok(comment.includes(kept), kept);
    const { intake, ...rest } = parseResultComment(comment);
    assert.deepEqual(rest, { queueCommentId: 10, status: 'complete' });
    assert.deepEqual(intake, { ...ADMISSION, issue: target });
    assert.equal(assertFreshReceipt(intake, { issue: target, revision: ADMISSION.revision, now: Date.parse(ADMISSION.checkedAt) }), true);
  }
});

test('result comment: a public target keeps the full read-back, and its marker follows the rule', () => {
  const comment = renderReceiptComment(resultOf(PUBLIC_TARGET), 10);
  for (const value of ['type', 'priority', 'severity', 'milestone', 'count', 'status', 'assignee', 'required', 'applied']) assert.ok(comment.includes('`sentinel-' + value), value);
  assert.deepEqual(parseResultComment(comment).intake, fullReceipt(PUBLIC_TARGET));
  const linked = resultOf(PUBLIC_TARGET);
  linked.intake.receipt.relationships.blockedBy = [{ repository: 'ChipIn-one/chipin-backend', number: 77 }];
  const filtered = renderReceiptComment(linked, 10);
  assert.doesNotMatch(filtered, /chipin-backend/);
  assert.deepEqual(parseResultComment(filtered).intake, { ...ADMISSION, issue: PUBLIC_TARGET });
});

test('result comment: a pending intake of a non-public target names only the known code', () => {
  const pending = { code: 'PROJECT_STATUS_READBACK_PENDING', detail: 'sentinel-detail' };
  for (const target of PRIVATE_TARGETS) {
    const comment = renderReceiptComment(resultOf(target, { status: 'pending', pending }), 10);
    assert.doesNotMatch(comment, /sentinel/);
    assert.match(comment, /^- Pending: `PROJECT_STATUS_READBACK_PENDING`$/m);
    assert.doesNotMatch(renderReceiptComment(resultOf(target, { status: 'pending', pending: { ...pending, code: 'sentinel-code' } })), /sentinel/);
  }
  assert.match(renderReceiptComment(resultOf(PUBLIC_TARGET, { status: 'pending', pending })), /Pending: `PROJECT_STATUS_READBACK_PENDING` — `sentinel-detail`/);
});

test('result comment: blockers of a non-public target keep the stable part, the rest is counted', () => {
  const blockers = ['Issue body needs substantive ## outcome.', 'Priority already has human value sentinel-a; refusing to overwrite it with P2.',
    'Issue read failed: GET /x -> 403: sentinel-b', 'sentinel-c', 'sentinel-d', 'sentinel-e -> 404: x'];
  for (const target of PRIVATE_TARGETS) {
    const comment = renderReceiptComment(resultOf(target, { status: 'blocked', blockers }), 10);
    assert.doesNotMatch(comment, /sentinel/);
    assert.deepEqual(comment.split('Blockers:\n')[1].split('\n\n')[0].split('\n'), [
      '- `Issue body needs substantive ## outcome.`', '- `Priority already has human value: details withheld (public run)`',
      '- `Issue read failed: details withheld (public run), HTTP 403`', '- `details withheld (public run): 2`', '- `details withheld (public run), HTTP 404: 1`']);
    assert.equal(parseResultComment(comment).intake, null);
  }
  const shown = renderReceiptComment(resultOf(PUBLIC_TARGET, { status: 'blocked', blockers: ['sentinel-c', 'waits for ChipIn-one/chipin-backend#77', 'sentinel-e -> 404: x'] }));
  assert.match(shown, /- `sentinel-c`/);
  assert.doesNotMatch(shown, /Details:/);
  assert.doesNotMatch(shown, /#77|sentinel-e/);
});

test('result comment: a request that fails validation says what to fix', () => {
  const blocked = (target, over = {}) => {
    const { blockers, request } = validateQueuedRequest(config, { ...QUEUED, target, ...over });
    return renderReceiptComment({ status: 'blocked', blockers, request, intake: null }, 10);
  };
  assert.match(blocked(TARGET, { issueType: 'Bug' }), /- `Severity is required for Bug issues\.`/);
  assert.doesNotMatch(blocked(TARGET, { issueType: 'Bug' }), /Details:/);
  assert.match(blocked('ChipIn-one/chipin-knowledge-base#466'), /- `the target repository requires an explicitly selected --owner/);
  assert.match(blocked('ChipIn-one/unknown#466'), /outside canonical ChipIn intake scope: the target repository\./);
  for (const [target, longer] of [[PUBLIC_TARGET, `${PUBLIC_TARGET.split('#')[0]}-sentinel`], [TARGET, `${TARGET.split('#')[0]}.sentinel`], [TARGET, `${TARGET}77`]]) {
    const text = renderReceiptComment(resultOf(target, { status: 'blocked', intake: null, blockers: [`waits for ${longer} here`] }), 10);
    assert.doesNotMatch(text, /waits for/, `${longer} is another name`);
  }
  const failed = renderReceiptComment(resultOf(TARGET, { status: 'blocked', intake: null, blockers: ['Canonical intake execution failed: sentinel-answer'] }), 10);
  assert.doesNotMatch(failed, /sentinel/);
  assert.match(failed, /- `Canonical intake execution failed: details withheld \(public run\)`/);
});

test('result comment: drain posts the filtered comment, also in a local run', async () => {
  const bodies = [];
  const queueClient = {
    listAll: async path => (path.endsWith('/comments') ? QUEUE_COMMENTS : [{ number: 140, title: '[issue-intake] ' + TARGET, html_url: 'u', user: OWNER_USER }]),
    request: async (path, { method, body }) => { if (method === 'POST') bodies.push(body.body); return {}; },
  };
  const result = resultOf(TARGET).intake;
  const summary = await drainQueue({ config, queueClient, writeToken: 'w', intakeRunner: async () => ({ ...result, issue: TARGET, action: 'complete', blockers: [] }) });
  assert.equal(summary.outcome, 'complete');
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies[0], /sentinel/);
  // a comment written with the full receipt still parses and still ends its request
  const full = '<!-- chipin-issue-intake-result:v1\n' + JSON.stringify({ queueCommentId: 10, status: 'complete', intake: fullReceipt(TARGET) }) + '\n-->';
  assert.deepEqual(parseResultComment(full).intake, fullReceipt(TARGET));
  for (const body of [full, bodies[0]]) assert.deepEqual(pendingQueueItems({ number: 140, user: OWNER_USER }, [...QUEUE_COMMENTS, { id: 11, user: BOT_USER, body }]), []);
});

// The blockers below come from the intake itself, so a renamed one, or an entry missing in STABLE_BLOCKER, fails here.
const WITHHELD_TAIL = ': details withheld (public run)';
const DETAILS = /^Details: run the `plan reconcile` command of `automation\/issue-intake\.md` locally with read access to the target\.$/m;
const blockedComment = (blockers) => renderReceiptComment(resultOf(TARGET, { status: 'blocked', blockers }), 10);
const intakeConfig = { ...config, project: { ...config.project, statusValues: [...config.project.statusValues, 'Done'] } };
const GOOD_BODY = '## Problem\nSomething concrete is wrong today.\n\n## Outcome\nSomething concrete works after it.\n\n## Acceptance\n- [ ] One result that can be checked.\n';
const native = (issue = {}, fields = ['P2']) => ({
  issue: { number: 466, repository_url: 'https://api.github.com/repos/ChipIn-one/chipin-frontend', node_id: 'N', updated_at: '2026-01-02T03:04:05Z', title: 'A title that is long enough',
    body: GOOD_BODY, state: 'open', state_reason: null, assignees: [{ login: 'syllik' }], type: { name: 'Task' }, ...issue },
  issueFieldValues: fields.map((value, index) => ({ issue_field_id: index + 1, value })), blockedBy: [], blocking: [], parent: null, subIssues: [], relationsReadable: true,
});
const item = (over = {}) => ({ id: 'I', repository: 'ChipIn-one/chipin-frontend', number: 466, archived: false, status: 'Backlog', ...over });
const intakeProject = { id: 'P', items: [], fields: [
  ...['Priority', 'Severity'].map((name, index) => ({ name, isIssueField: true, issueField: { fullDatabaseId: String(index + 1), name } })),
  { id: 'S', name: 'Status', isIssueField: false, options: intakeConfig.project.statusValues.map(name => ({ id: name, name })) }] };

test('result comment: real blockers of the plan and of the final read-back keep their stable part', () => {
  const state = (over) => ({ config: intakeConfig, repository: 'ChipIn-one/chipin-frontend', number: 466, project: intakeProject,
    classification: { issueType: 'Task', priority: 'P2', severity: null }, snapshot: native(), issueItems: [item()], ...over });
  const plan = (over) => buildReconcilePlan(state(over)).blockers;
  const final = (over) => verifyFinalState(state(over)).blockers;
  const bug = { issueType: 'Bug', priority: 'P1', severity: 'Major' };
  const sections = '## Problem\nx\n\n## Problem\nx\n\n## Outcome\nx\n\n## Outcome\nx\n\n## Acceptance\nWords without any list, long enough.\n\n## Acceptance\nWords without any list, long enough.\n\n## Dependencies\n\n## Dependencies\n\n## References\n\n## References\n';
  const cases = [
    [plan({ snapshot: native({ title: 'x', body: 'x' }) }), ['Durable Issue title is missing or placeholder.', 'Durable Issue body is missing or too short.', 'Issue body needs substantive ## acceptance.']],
    [plan({ snapshot: native({ body: sections }) }), [...['problem', 'outcome', 'acceptance', 'dependencies', 'references'].map(name => `Repeated Issue section: ${name}.`),
      'Issue body needs substantive ## problem.', 'Issue body needs substantive ## outcome.', 'Acceptance must contain verifiable checklist/list items.']],
    [plan({ classification: bug, snapshot: native({}, ['P3', 'Minor']) }), ['Issue Type', 'Priority', 'Severity'].map(name => `${name} already has human value${WITHHELD_TAIL}`)],
    [plan({ snapshot: native({ number: 1, state: 'closed', state_reason: 'not_planned' }) }),
      ['identity is missing, mismatched or PR-shaped', 'is not open or closed/completed'].map(text => `Native Issue ${text}${WITHHELD_TAIL}`)],
    [plan({ issueItems: [item(), item({ id: 'J' })] }), [`Project #5 has duplicate membership${WITHHELD_TAIL}`]],
    [plan({ issueItems: [item({ archived: true })] }), [`Project #5 item of the target is archived${WITHHELD_TAIL}`]],
    [plan({ issueItems: [item({ status: 'Done' })] }), [`Project Status Done is derived from Issue closed/completed${WITHHELD_TAIL}`]],
    [final({ issueItems: [item({ status: 'Done' })] }), [`Read-back Project Status Done is derived from Issue closed/completed${WITHHELD_TAIL}`]],
    [final({ snapshot: native({ state: 'closed', state_reason: 'not_planned', assignees: [] }) }),
      [`Native Issue must be open for task admission${WITHHELD_TAIL}`, `Required native assignee${WITHHELD_TAIL}`]],
    [final({ classification: bug, issueItems: [] }),
      ['Issue Type', 'Priority', 'Severity', 'Project membership count', 'Project Status'].map(name => `Read-back ${name}${WITHHELD_TAIL}`)],
  ];
  for (const [blockers, expected] of cases) {
    const comment = blockedComment(blockers);
    const lines = comment.split('\n');
    for (const line of expected) assert.ok(lines.includes('- `' + line + '`'), line + '\n' + comment);
    assert.doesNotMatch(comment, /human value (?:P3|Minor|Task)|none live|observed Issue|2 items/);
    if (expected.some(line => line.endsWith(WITHHELD_TAIL))) assert.match(comment, DETAILS);
  }
  assert.doesNotMatch(blockedComment(['Issue body needs substantive ## outcome.']), /Details:/, 'nothing is cut');
});

test('result comment: real failures of an intake run keep their stable part', async () => {
  const fail = async () => { throw new Error('sentinel-answer'); };
  // the read with this number gives another answer
  const nth = (number, changed, usual) => { let reads = 0; return async () => ((reads += 1) === number ? changed() : usual); };
  const attempt = async (over) => {
    const saved = process.exitCode;
    try {
      return (await runIntake(buildIntakeArgs(QUEUED, 'out.json'), { CHIPIN_ISSUE_WRITE: '1' }, { config: intakeConfig, client: {}, writeFile: async () => {}, sleep: async () => {},
        readGlobalContext: async () => ({ project: intakeProject, blockers: [] }), readProjectSnapshot: async () => intakeProject,
        readIssueSnapshot: async () => native(), readIssueProjectItems: async () => [item()], ...over })).blockers;
    } finally { process.exitCode = saved; }
  };
  assert.deepEqual(await attempt({}), []);
  for (const [stable, over] of [
    ['Global schema/project read failed', { readGlobalContext: fail }],
    ['Issue read failed', { readIssueSnapshot: fail }],
    ['Issue metadata write failed', { readIssueSnapshot: async () => native({ type: null }), writeIssueMetadata: fail }],
    ['Native assignee write failed', { readIssueSnapshot: async () => native({ assignees: [] }), addAssignee: fail }],
    ['Issue metadata read-back failed', { readIssueSnapshot: nth(2, fail, native()) }],
    ['Project reconciliation failed', { readProjectSnapshot: fail }],
    ['Final read-back failed', { readIssueSnapshot: nth(3, fail, native()) }],
    ['STALE', { readIssueSnapshot: nth(4, () => native({ updated_at: '2026-01-02T04:04:05Z' }), native()) }],
  ]) {
    const comment = blockedComment(await attempt(over));
    assert.ok(comment.split('\n').includes('- `' + stable + WITHHELD_TAIL + '`'), stable + '\n' + comment);
    assert.doesNotMatch(comment, /sentinel/);
    assert.match(comment, DETAILS);
  }
});

test('result comment: an unexpected intake action is named only when it is one of our own', () => {
  const comment = (action) => {
    const blockers = [];
    assert.equal(intakeStatus({ action }, TARGET, blockers), 'blocked');
    return blockedComment(blockers);
  };
  for (const action of ['incomplete', 'write', 'noop', 'ready-to-create', 'pending-readback', 'complete', undefined]) {
    assert.ok(comment(action).includes('- `Canonical intake returned action ' + (action ?? 'unreadable') + ', expected complete.`'), action);
  }
  assert.doesNotMatch(comment('sentinel-action'), /sentinel/);
  assert.match(comment('sentinel-action'), DETAILS);
});

test('CLI apply and render: a failed bridge apply keeps its stable part', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-'));
  const [receipt, output] = ['receipt.json', 'comment.md'].map(name => join(directory, name));
  const saved = process.exitCode;
  try {
    await writeFile(receipt, JSON.stringify({ request: QUEUED, blockers: [], intake: null }));
    await main(['apply', '--request', join(directory, 'missing.json'), '--bridge-output', receipt, '--intake-output', join(directory, 'intake.json')]);
    await main(['render', '--receipt', receipt, '--output', output]);
    assert.ok((await readFile(output, 'utf8')).split('\n').includes('- `Bridge apply failed' + WITHHELD_TAIL + '`'));
  } finally { process.exitCode = saved; await rm(directory, { recursive: true, force: true }); }
});
