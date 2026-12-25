import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { POST_STEP, dayStart, decide, main } from './daily-summary-due.mjs';
import { GitHubClient } from './github-metadata.mjs';

const REPOSITORY = 'ChipIn-one/.github';
const ME = 900;
const NOON = Date.parse('2026-12-25T05:00:00Z'); // 12:00 (+07)
const TODAY = '2026-12-25T04:00:00Z';
const YESTERDAY = '2026-12-24T04:00:00Z';

const run = (id, more = {}) => ({ id, event: 'workflow_dispatch', head_branch: 'master', status: 'completed', updated_at: TODAY, ...more });
const job = (conclusion, at = TODAY, more = {}) => ({ status: 'completed', conclusion: 'success', steps: [
  { name: 'Build the message', status: 'completed', conclusion: 'success', completed_at: TODAY },
  { name: POST_STEP, status: 'completed', conclusion, completed_at: at },
], ...more });
/** The present attempt: its post step waits. */
const mine = { status: 'in_progress', conclusion: null, steps: [{ name: POST_STEP, status: 'queued', conclusion: null, completed_at: null }] };

/** `jobs`: { [run id]: [job, ...] or the whole answer or an Error }; `pages`: the run list, page by page. */
function fakeClient({ runs = [], pages, jobs = {} } = {}) {
  const calls = [];
  const answers = pages ?? [{ total_count: runs.length, workflow_runs: runs }];
  return { calls, async request(path) {
    calls.push(path);
    const id = /\/actions\/runs\/(\d+)\/jobs\?filter=all&per_page=100$/.exec(path)?.[1];
    const answer = id ? jobs[id] ?? (Number(id) === ME ? [mine] : []) : answers[Number(/&page=(\d+)$/.exec(path)[1]) - 1];
    if (answer instanceof Error) throw answer;
    return Array.isArray(answer) ? { total_count: answer.length, jobs: answer } : answer;
  } };
}
const due = async (options, now = NOON) => (await decide({ client: fakeClient(options), repository: REPOSITORY, runId: ME, now })).due;
async function runMain(client, { now = NOON, env = {} } = {}) {
  let log = '';
  let output = '';
  const code = await main({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPOSITORY, GITHUB_RUN_ID: String(ME), GITHUB_OUTPUT: 'file', ...env },
    { client, now, stdout: { write: text => { log += text; } }, append: async (file, text) => { assert.equal(file, 'file'); output += text; } });
  return { code, log, output };
}

test('the day starts at 00:00 (+07)', () => {
  const start = Date.parse('2026-12-24T17:00:00Z');
  for (const at of ['2026-12-24T17:00:00Z', '2026-12-25T03:00:00Z', '2026-12-25T16:59:59.999Z']) assert.equal(dayStart(Date.parse(at)), start, at);
  assert.equal(dayStart(start - 1), start - 86_400_000);
});

test('before 10:00 (+07) nothing is due and nothing is read; from 10:00 on it is', async () => {
  for (const [at, expected] of [['2026-12-24T17:00:00Z', false], ['2026-12-25T02:59:59.999Z', false], ['2026-12-25T03:00:00Z', true], ['2026-12-25T16:59:59Z', true]]) {
    const client = fakeClient();
    assert.equal((await decide({ client, repository: REPOSITORY, runId: ME, now: Date.parse(at) })).due, expected, at);
    assert.equal(client.calls.length > 0, expected, at);
  }
});

test('a successful post step of today counts, for every event, status and result of its run', async () => {
  for (const more of [{ event: 'schedule' }, { event: 'workflow_dispatch' }, { conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress' }, { status: 'queued', updated_at: YESTERDAY }]) {
    assert.equal(await due({ runs: [run(1, more)], jobs: { 1: [job('success')] } }), false, JSON.stringify(more));
  }
  // the job failed or still runs after the post
  for (const more of [{ conclusion: 'failure' }, { status: 'in_progress', conclusion: null }]) assert.equal(await due({ runs: [run(1)], jobs: { 1: [job('success', TODAY, more)] } }), false);
});

test('a skipped or failed post step does not count, and neither does a run without one', async () => {
  const failed = { conclusion: 'failure' };
  for (const jobs of [[job('skipped')], [job('failure', TODAY, failed)], [job('cancelled', TODAY, failed)], [job(null, null, failed)], [{ status: 'queued', conclusion: null, steps: [] }], [{ status: 'completed', conclusion: 'failure', steps: [] }], []]) {
    assert.equal(await due({ runs: [run(1)], jobs: { 1: jobs } }), true, JSON.stringify(jobs));
  }
  assert.equal(await due({ runs: [run(3), run(2), run(1)], jobs: { 3: [job('skipped')], 2: [job('failure', TODAY, failed)], 1: [job('success')] } }), false);
});

test('the end of the post step decides the day (+07), not the start of the run', async () => {
  const jobs = at => ({ runs: [run(1, { created_at: '2026-12-24T16:58:00Z' })], jobs: { 1: [job('success', at)] } });
  assert.equal(await due(jobs('2026-12-24T16:59:59Z')), true);
  assert.equal(await due(jobs('2026-12-24T17:00:00Z')), false);
});

test('a scheduled post counts from 10:00 (+07), any other post for the whole day', async () => {
  const jobs = { 1: [job('success', '2026-12-25T02:59:59Z')] };
  assert.equal(await due({ runs: [run(1, { event: 'schedule' })], jobs }), true);
  assert.equal(await due({ runs: [run(1, { event: 'workflow_dispatch' })], jobs }), false);
  assert.equal(await due({ runs: [run(1, { event: 'schedule' })], jobs: { 1: [job('success', '2026-12-25T03:00:00Z')] } }), false);
  // an earlier attempt of this run is a scheduled post, also when the run is not in the list
  assert.equal(await due({ jobs: { [ME]: [jobs[1][0], mine] } }), true);
});

test('a finished job whose post step has no result is an error that names the way out, and a post by hand ends it', async () => {
  const stuck = (step, more) => ({ status: 'completed', conclusion: 'success', steps: [{ name: POST_STEP, completed_at: null, ...step }], ...more });
  for (const record of [
    stuck({ status: 'in_progress', conclusion: null }), stuck({ status: 'queued', conclusion: null }), stuck({ status: 'completed', conclusion: null }),
    stuck({ status: 'in_progress', conclusion: null }, { conclusion: 'failure' }),
  ]) {
    const { code, log, output } = await runMain(fakeClient({ runs: [run(1)], jobs: { 1: [record] } }));
    assert.deepEqual([code, output], [1, ''], JSON.stringify(record));
    assert.match(log, /run 1 ended, but .* has no result\. If this stays, start the workflow by hand with post on$/m);
    assert.equal(await due({ runs: [run(2), run(1)], jobs: { 2: [job('success')], 1: [record] } }), false);
    assert.equal(await due({ runs: [run(ME), run(2)], jobs: { 2: [job('success')], [ME]: [record, mine] } }), false);
  }
  // a failed job never reached the step, and the job of this attempt still runs
  assert.equal(await due({ runs: [run(1)], jobs: { 1: [stuck({ status: 'queued', conclusion: null }, { conclusion: 'failure' })] } }), true);
  assert.equal(await due({ runs: [run(ME, { status: 'in_progress' })], jobs: { [ME]: [mine] } }), true);
});

test('a green run without the post step is ignored on another branch only', async () => {
  const jobs = { 1: [{ status: 'completed', conclusion: 'success', steps: [] }] };
  assert.equal(await due({ runs: [run(1, { head_branch: 'feature' })], jobs }), true);
  for (const head_branch of ['master', null, undefined]) await assert.rejects(due({ runs: [run(1, { head_branch })], jobs }), /has no step "Post to Slack"/);
  // a post from another branch is in the channel as well
  assert.equal(await due({ runs: [run(1, { head_branch: 'feature' })], jobs: { 1: [job('success')] } }), false);
});

test('all attempts count: of another run, of an old run that ran again today, and of this run', async () => {
  const again = [job('failure', TODAY, { conclusion: 'failure' }), job('success')];
  assert.equal(await due({ runs: [run(1)], jobs: { 1: again } }), false);
  assert.equal(await due({ runs: [run(1, { created_at: '2026-12-20T04:00:00Z' })], jobs: { 1: [job('success', '2026-12-20T04:00:00Z'), job('success')] } }), false);
  for (const runs of [[run(ME, { status: 'in_progress' })], []]) {
    assert.equal(await due({ runs, jobs: { [ME]: [job('success'), mine] } }), false);
    assert.equal(await due({ runs, jobs: { [ME]: [job('success', YESTERDAY), mine] } }), true);
    assert.equal(await due({ runs, jobs: { [ME]: [mine] } }), true);
  }
});

test('the list goes back 7 days, has every page, and only runs updated today are opened', async () => {
  const old = Array.from({ length: 100 }, (_, at) => run(100 + at, { updated_at: YESTERDAY }));
  const pages = [{ total_count: 101, workflow_runs: old }, { total_count: 101, workflow_runs: [run(1)] }];
  const client = fakeClient({ pages, jobs: { 1: [job('skipped')] } });
  assert.equal((await decide({ client, repository: REPOSITORY, runId: ME, now: NOON })).due, true);
  const list = '/repos/ChipIn-one/.github/actions/workflows/daily-summary.yml/runs?created=%3E%3D2026-12-17T17%3A00%3A00.000Z&per_page=100&page=';
  assert.deepEqual(client.calls, [`${list}1`, `${list}2`, '/repos/ChipIn-one/.github/actions/runs/1/jobs?filter=all&per_page=100', `/repos/ChipIn-one/.github/actions/runs/${ME}/jobs?filter=all&per_page=100`]);
});

test('an incomplete answer never means "not posted"', async () => {
  const broken = {
    'no list': { pages: [null] },
    'no total': { pages: [{ workflow_runs: [] }] },
    'missing runs': { pages: [{ total_count: 2, workflow_runs: [run(1)] }] },
    'run without id': { runs: [run(undefined)] },
    'run without status': { runs: [run(1, { status: undefined })] },
    'run without event': { runs: [run(1, { event: undefined })] },
    'run with an empty event': { runs: [run(1, { event: '' })] },
    'run without date': { runs: [run(1, { updated_at: null })] },
    'no jobs': { runs: [run(1)], jobs: { 1: { total_count: 0 } } },
    'missing jobs': { runs: [run(1)], jobs: { 1: { total_count: 2, jobs: [job('skipped')] } } },
    'job without steps': { runs: [run(1)], jobs: { 1: [{ status: 'completed', conclusion: 'success' }] } },
    'success without the post step': { runs: [run(1)], jobs: { 1: [{ status: 'completed', conclusion: 'success', steps: [] }] } },
    'job without status': { runs: [run(1)], jobs: { 1: [{ conclusion: null, steps: [] }] } },
    'post without a date': { runs: [run(1)], jobs: { 1: [job('success', null)] } },
    'post still running': { runs: [run(1)], jobs: { 1: [{ status: 'in_progress', conclusion: null, steps: [{ name: POST_STEP, status: 'in_progress', conclusion: null }] }] } },
    'own jobs unreadable': { jobs: { [ME]: new Error('x') } },
  };
  for (const [name, options] of Object.entries(broken)) {
    const { code, log, output } = await runMain(fakeClient(options));
    assert.deepEqual([code, output], [1, ''], name);
    assert.match(log, /^::error title=Daily summary not posted::Cannot tell whether the summary of today was posted\. [^\n]+\n$/, name);
    // our own reasons stay readable in a public run
    if (name !== 'own jobs unreadable') assert.doesNotMatch(log, /withheld/, name);
  }
});

test('HTTP errors, a timeout and text that is not JSON fail the step without the API answer', async () => {
  const wait = async () => {};
  for (const answer of [
    async () => new Response('{"message":"secret-answer"}', { status: 403 }),
    async () => new Response('secret-answer', { status: 404 }),
    async () => new Response('secret-answer', { status: 502 }),
    async () => new Response('<html>secret-answer', { status: 200 }),
    async () => { throw new DOMException('secret-answer', 'TimeoutError'); },
  ]) {
    const { code, log, output } = await runMain(new GitHubClient('token', answer, { wait }));
    assert.deepEqual([code, output], [1, '']);
    assert.match(log, /^::error title=Daily summary not posted::/);
    assert.doesNotMatch(log, /secret-answer/);
  }
});

test('main writes the decision and one notice', async () => {
  assert.deepEqual(await runMain(fakeClient()), { code: 0, output: 'due=true\n', log: '::notice title=Daily summary due::No summary was posted today (+07).\n' });
  assert.deepEqual(await runMain(fakeClient(), { now: Date.parse('2026-12-25T01:00:00Z') }), { code: 0, output: 'due=false\n', log: '::notice title=Daily summary not due::It is before 10:00 (+07).\n' });
  assert.deepEqual(await runMain(fakeClient({ runs: [run(1)], jobs: { 1: [job('success')] } })), { code: 0, output: 'due=false\n', log: '::notice title=Daily summary not due::Run 1 already posted the summary of today (+07).\n' });
  for (const env of [{ GITHUB_REPOSITORY: '' }, { GITHUB_RUN_ID: '' }]) assert.equal((await runMain(fakeClient(), { env })).code, 1);
  assert.match((await runMain(undefined)).log, /GITHUB_TOKEN is not set/);
});

test('the step and the file that the decision looks for exist', () => {
  const workflow = readFileSync(new URL('../.github/workflows/daily-summary.yml', import.meta.url), 'utf8');
  assert.equal(workflow.split(`      - name: ${POST_STEP}\n`).length, 2);
});
