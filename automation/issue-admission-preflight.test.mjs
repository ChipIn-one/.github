import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runPreflight, parsePreflightArgs } from './issue-admission-preflight.mjs';
import { verifyAdmissionEvidence } from './issue-admission-evidence.mjs';
import { GitHubClient } from './github-metadata.mjs';
const issue = 'ChipIn-one/chipin-frontend#153';
const revision = 'b'.repeat(64);
const receipt = { contractVersion: 'chipin-issue-admission/v1', status: 'INTAKE_COMPLETE',
  issue, revision, checkedAt: new Date().toISOString(), blockers: [],
  project: { number: 5, itemId: 'ITEM', membershipCount: 1, status: 'Todo' } };
const configBytes = Buffer.from(JSON.stringify({ organization: 'ChipIn-one', project: { number: 5 } }));
test('missing shell token routes readAdmission through existing gh client', async () => {
  let used;
  const result = await runPreflight(['--issue', issue], {}, {
    loadConfig: async () => configBytes, makeGhClient: () => ({ existingGh: true }),
    reader: async params => { used = params; return { blockers: [], receipt }; },
  });
  assert.equal(result, receipt);
  assert.deepEqual(used.client, { existingGh: true });
  assert.equal(used.repository, 'ChipIn-one/chipin-frontend');
  assert.equal(used.number, 153);
});
test('producer mode requires trusted GitHub Actions context, no fallback', async () => {
  await assert.rejects(runPreflight(['--issue', issue, '--producer', 'actions', '--request-id', 'some-long-request-key'],
    { GITHUB_ACTIONS: 'true' }, { loadConfig: async () => configBytes }), { code: 'AUTH_UNAVAILABLE' });
});
test('trusted workflow forwards the KB owner from dispatch payload to canonical preflight', async () => {
  const workflow = await readFile(new URL('../.github/workflows/issue-admission-preflight.yml', import.meta.url), 'utf8');
  assert.match(workflow, /OWNER: \$\{\{ github\.event\.client_payload\.owner \}\}/);
  assert.match(workflow, /args\+=\(--owner "\$OWNER"\)/);
  assert.match(workflow, /github\.triggering_actor == vars\.CHIPIN_TRUSTED_PREFLIGHT_ACTOR/);
});
test('KB requires a validated selected owner; explicit FE/BE owner policy remains canonical', () => {
  assert.throws(() => parsePreflightArgs(['--issue', 'ChipIn-one/chipin-knowledge-base#35']), {code:'INVALID_REQUEST'});
  for (const owner of ['bad name', 'bad/owner', '--bad', 'a'.repeat(39)]) {
    assert.throws(() => parsePreflightArgs(['--issue', 'ChipIn-one/chipin-knowledge-base#35', '--owner', owner]), {code:'INVALID_REQUEST'});
  }
  assert.equal(parsePreflightArgs(['--issue', 'ChipIn-one/chipin-knowledge-base#35', '--owner', 'syllik']).owner, 'syllik');
});
test('producer requires a trusted rerun actor independently of the original actor', async () => {
  const env = {GITHUB_ACTIONS:'true', GITHUB_EVENT_NAME:'repository_dispatch', GITHUB_REPOSITORY:'ChipIn-one/.github',
    GITHUB_REF:'refs/heads/master', GITHUB_SHA:'a'.repeat(40), GITHUB_TOKEN:'approved',
    GITHUB_RUN_ID:'1234', GITHUB_RUN_ATTEMPT:'2', GITHUB_ACTOR:'syllik',
    GITHUB_TRIGGERING_ACTOR:'untrusted', CHIPIN_TRUSTED_PREFLIGHT_ACTOR:'syllik'};
  await assert.rejects(runPreflight(['--issue', issue, '--producer', 'actions', '--request-id', 'some-long-request-key'], env,
    {loadConfig: async () => configBytes, makeTokenClient: () => ({})}), {code:'UNTRUSTED_PRODUCER_RUNTIME'});
});
test('KB owner explicit passed to canonical reader', async () => {
  let selectedOwner;
  await runPreflight(['--issue', 'ChipIn-one/chipin-knowledge-base#35', '--owner', 'syllik'], {}, {
    loadConfig: async () => configBytes, makeGhClient: () => ({}),
    reader: async p => { selectedOwner = p.selectedOwner; return { blockers: [], receipt }; },
  });
  assert.equal(selectedOwner, 'syllik');
});
test('exact Issue identity and stale expectedRevision parse fail closed', () => {
  assert.equal(parsePreflightArgs(['--issue', 'ChipIn-one/.github#119']).repository, 'ChipIn-one/.github');
  for (const outside of ['ChipIn-one/chipin-notifications#1', 'ChipIn-one/slack-rofls#1', 'ChipIn-one/chipin-backend-python#1', 'other/repo#1', 'ChipIn-one/.GitHub#119', 'ChipIn-one/Chipin-Frontend#1']) {
    assert.throws(() => parsePreflightArgs(['--issue', outside]), { code: 'INVALID_REQUEST' });
  }
  assert.throws(() => parsePreflightArgs(['--issue', issue, '--expected-revision', 'sha-not-hash']), { code: 'INVALID_REQUEST' });
});
test('real token-backed GitHubClient transient failure drives bounded canonical retry', async () => {
  let attempts = 0;
  const value = await runPreflight(['--issue', issue], {GITHUB_TOKEN:'approved'}, {
    loadConfig:async()=>configBytes,
    retryOptions:{pause:async()=>{}},
    makeTokenClient:token=>new GitHubClient(token, async () => {
      attempts++;
      if (attempts === 1) return {ok:false,status:503,text:async()=>'SENSITIVE_RESPONSE_BODY'};
      return {ok:true,status:200,json:async()=>({})};
    }, {attempts:1}),
    reader:async ({client}) => {
      try { await client.request('/repos/ChipIn-one/chipin-frontend/issues/153'); }
      catch (e) {
        assert.equal(e.code, 'TRANSPORT_ERROR');
        return {blockers:[`Native Issue unreadable: ${e.message}`,
          'Unreadable or mismatched native Issue identity.'],receipt:{...receipt,status:'BLOCKED'}};
      }
      return {blockers:[],receipt};
    },
  });
  assert.equal(value,receipt);
  assert.equal(attempts,2);
});
test('the default token client does not multiply the preflight retry: three requests, not nine', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new TypeError('fetch failed'); });
  await assert.rejects(runPreflight(['--issue', issue], {GITHUB_TOKEN:'approved'}, {
    loadConfig:async()=>configBytes, retryOptions:{pause:async()=>{}},
    reader:async ({client}) => {
      try { await client.request('/repos/ChipIn-one/chipin-frontend/issues/153'); }
      catch (e) { return {blockers:[`Native Issue unreadable: ${e.message}`],receipt:{...receipt,status:'BLOCKED'}}; }
    },
  }), {code:'RETRY_EXHAUSTED'});
  assert.equal(requests, 3);
});
test('transport failure accompanied by derived metadata blockers retries and recovers', async () => {
  let count = 0;
  const value = await runPreflight(['--issue', issue], {}, {
    loadConfig: async () => configBytes, makeGhClient: () => ({}),
    retryOptions: {pause: async () => {}},
    reader: async () => {
      count++;
      return count === 1 ? {blockers: ['Project #5 unreadable: TRANSPORT_ERROR',
        'Project #5 membership count 0, expected one.', 'Project #5 Status missing or unsupported.'],
        receipt:{...receipt,status:'BLOCKED'}} : {blockers:[],receipt};
    },
  });
  assert.equal(count, 2);
  assert.equal(value, receipt);
});
test('permanent read failure alongside transient one is not retried', async () => {
  let count = 0;
  await assert.rejects(runPreflight(['--issue', issue], {}, {
    loadConfig: async () => configBytes, makeGhClient: () => ({}),
    retryOptions: {pause: async () => {}},
    reader: async () => {count++; return {blockers: ['Native Issue unreadable: PERMISSION_DENIED',
      'Project #5 unreadable: TRANSPORT_ERROR', 'Unreadable or mismatched native Issue identity.'],
      receipt:{...receipt,status:'BLOCKED'}};},
  }), {code:'ADMISSION_BLOCKED'});
  assert.equal(count, 1);
});
test('genuine invalid metadata is blocked without mutation or retry', async () => {
  let count = 0;
  await assert.rejects(runPreflight(['--issue', issue], {}, {
    loadConfig: async () => configBytes, makeGhClient: () => ({}),
    reader: async () => { count++; return { blockers: ['Required native assignee is missing'],
      receipt: { ...receipt, status: 'BLOCKED' } }; },
  }), { code: 'ADMISSION_BLOCKED' });
  assert.equal(count, 1);
});

// --- output rule of the envelope and of stdout -------------------------------------------------------------
const extra = { issueUrl: 'sentinel-url', issueUpdatedAt: 'sentinel-updated', issueType: 'sentinel-type', fields: { Priority: 'sentinel-priority', Severity: 'sentinel-severity' },
  assignees: ['sentinel-assignee'], requiredAssignee: 'sentinel-required', milestone: 'sentinel-milestone', other: 'sentinel-other' };
const requestId = 'some-long-request-key';
const producer = { producer: 'syllik', sourceSha: 'c'.repeat(40), readerBlobSha: 'd'.repeat(40), configSha256: 'e'.repeat(64), runId: 12, runAttempt: 1 };
async function produce(target, env, { over = {}, args = ['--producer', 'actions', '--request-id', requestId, '--output', 'e.json'] } = {}) {
  let saved = null;
  const full = { ...receipt, ...extra, issue: target, checkedAt: new Date().toISOString(), project: { ...receipt.project, other: 'sentinel-project' }, ...over };
  await runPreflight(['--issue', target, ...args], { GITHUB_TOKEN: 'approved', ...env }, {
    loadConfig: async () => configBytes, makeTokenClient: () => ({}), producerContext: () => producer,
    reader: async () => ({ blockers: [], receipt: full }), saveOutput: async (path, text) => { saved = text; },
  });
  return { text: saved, full };
}
const verify = (envelope, expectedIssue, expectedRevision = revision) => verifyAdmissionEvidence({
  envelope, expectedIssue, expectedRevision, expectedRequestId: requestId, expectedProducer: 'syllik',
  expectedSourceSha: producer.sourceSha, expectedReaderBlobSha: producer.readerBlobSha, expectedConfigSha256: producer.configSha256,
  run: { id: 12, run_attempt: 1, repository: { full_name: 'ChipIn-one/.github' }, path: '.github/workflows/issue-admission-preflight.yml', event: 'repository_dispatch',
    head_branch: 'master', head_sha: producer.sourceSha, status: 'completed', conclusion: 'success', actor: { login: 'syllik' }, triggering_actor: { login: 'syllik' } },
  artifact: { id: 7, workflow_run: { id: 12 }, name: `chipin-admission-12-1-${requestId}`, expired: false, digest: `sha256:${'f'.repeat(64)}` },
  archiveSha256: 'f'.repeat(64), recordConsumed: async () => true });
const PUBLIC_RUN = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github' };

test('envelope of a public run about a non-public repository holds the verified fields only, and the consumer verifies it', async () => {
  for (const GITHUB_REPOSITORY of ['ChipIn-one/.github', 'ChipIn-one/unknown']) {
    const { text, full } = await produce(issue, { ...PUBLIC_RUN, GITHUB_REPOSITORY });
    assert.doesNotMatch(text, /sentinel/);
    const envelope = JSON.parse(text);
    assert.deepEqual(envelope.receipt, { contractVersion: full.contractVersion, status: 'INTAKE_COMPLETE', issue, revision, checkedAt: full.checkedAt, blockers: [], project: receipt.project });
    assert.equal((await verify(envelope, issue)).revision, revision);
    await assert.rejects(verify(envelope, issue, '0'.repeat(64)), { code: 'UNTRUSTED_EVIDENCE' });
    envelope.receipt.project.status = 'Backlog';
    await assert.rejects(verify(envelope, issue), { code: 'UNTRUSTED_EVIDENCE' }, 'the digest covers what is left');
  }
});
test('envelope of a public repository or of a private run stays whole; an unknown repository gives none', async () => {
  const own = 'ChipIn-one/.github#153';
  for (const [target, env] of [[own, PUBLIC_RUN], [issue, { ...PUBLIC_RUN, GITHUB_REPOSITORY: 'ChipIn-one/chipin-frontend' }]]) {
    const { text, full } = await produce(target, env);
    assert.deepEqual(JSON.parse(text).receipt, full);
    assert.equal((await verify(JSON.parse(text), target)).revision, revision);
  }
  await assert.rejects(produce('ChipIn-one/unknown#153', PUBLIC_RUN), { code: 'INVALID_REQUEST' });
});
test('envelope of a public repository whose receipt refers to a non-public one holds the verified fields only', async () => {
  const own = 'ChipIn-one/.github#153';
  const { text } = await produce(own, PUBLIC_RUN, { over: { milestone: 'after ChipIn-one/chipin-backend#77' } });
  assert.doesNotMatch(text, /chipin-backend|sentinel/);
  assert.equal((await verify(JSON.parse(text), own)).revision, revision);
});
test('stdout: nothing with a producer, else the receipt under the same rule', async t => {
  const printed = async (env, args) => {
    let out = '';
    const write = t.mock.method(process.stdout, 'write', text => { out += text; return true; });
    try { await produce(issue, env, { args }); } finally { write.mock.restore(); }
    return out;
  };
  assert.equal(await printed(PUBLIC_RUN), '');
  const shown = await printed(PUBLIC_RUN, []);
  assert.doesNotMatch(shown, /sentinel/);
  assert.match(shown, /INTAKE_COMPLETE/);
  assert.match(await printed({}, []), /sentinel-milestone/);
});
