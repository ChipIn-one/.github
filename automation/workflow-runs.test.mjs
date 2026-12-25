// How the workflows of this repository wait, follow each other and report a failure (.github#397).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workflowTriggers } from './conformance.mjs';
import { PENDING_RETRY_GAP_MS, TRUSTED_ACTORS } from './issue-intake-request.mjs';

const directory = new URL('../.github/workflows/', import.meta.url);
const workflows = readdirSync(directory).filter((file) => /\.ya?ml$/.test(file)).map((file) => {
  const text = readFileSync(new URL(file, directory), 'utf8');
  return { file, text, name: /^name: (.+)$/m.exec(text)?.[1], triggers: workflowTriggers(text) };
});
const byFile = (file) => workflows.find((workflow) => workflow.file === file);
/** Lines below the line `head` (a RegExp) that are indented deeper than it. */
function block(text, head) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => head.test(line));
  if (start === -1) return null;
  const indent = lines[start].search(/\S/);
  const length = lines.slice(start + 1).findIndex((line) => line.trim() && line.search(/\S/) <= indent);
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join('\n');
}
const jobs = (text) => [...block(text, /^jobs:$/).matchAll(/^ {2}([\w-]+):$/gm)].map(([, id]) => [id, block(text, new RegExp(`^  ${id}:$`))]);
/** The workflow names that start this workflow through workflow_run. */
const startedBy = ({ text }) => [...(block(block(text, /^on:$/) ?? '', /^ {2}workflow_run:$/) ?? '').matchAll(/^ {6}- (.+)$/gm)].map(([, name]) => name).filter((name) => name !== 'completed' && name !== 'master');
/** The whole condition of a job, on one line. */
function condition(job) {
  const inline = /^ {4}if: (?!>-)(.+)$/m.exec(job)?.[1];
  return inline ?? block(job, /^ {4}if: >-$/).split('\n').map((line) => line.trim()).join(' ').trim();
}
const job = (file, id) => Object.fromEntries(jobs(byFile(file).text))[id];
/** The part of a job (or workflow) below a key, without comments, e.g. its permissions. */
const under = (text, key) => (block(text, key) ?? '').split('\n').map((line) => line.replace(/ +#.*$/, '').trim()).filter(Boolean);
/** The shell text of the step with this id. */
function script(text, id) {
  const step = text.slice(text.indexOf(`        id: ${id}\n`));
  return block(step, /^ {8}run: \|$/).replace(/^ {10}/gm, '');
}

// Every concurrency group. `max`: a waiting run carries work that no other run does. `one`: the reason why a replaced
// waiting run loses nothing. A new or changed group needs a decision here.
const WRITERS = 'canonical-issue-intake-writes';
const GROUPS = {
  'automation-tests.yml': [['automation-tests-${{ github.event.pull_request.number || github.sha }}', 'one', 'newer commit of the same pull request; a push has its own group']],
  'conformance-audit.yml': [['chipin-conformance-audit', 'max']],
  'daily-summary.yml': [['chipin-daily-summary', 'max']],
  'docs-references.yml': [['docs-references-${{ github.event_name }}-${{ github.event.pull_request.number || github.sha }}', 'one', 'newer commit of the same pull request; a push has its own group, and a daily run compares the same names again']],
  'frontend-production-completion.yml': [['frontend-production-completion', 'one', 'full sweep']],
  'integration-completion.yml': [['integration-completion', 'one', 'full sweep']],
  'issue-admission-preflight.yml': [["${{ github.actor == 'github-actions[bot]' && format('chipin-human-admission-{0}-{1}-{2}', github.event.client_payload.orchestrator_run_id, github.event.client_payload.orchestrator_run_attempt, github.event.client_payload.request_id) || format('chipin-external-admission-{0}', github.run_id) }}", 'one', 'one group per request']],
  'issue-intake-connector-bridge.yml': [[WRITERS, 'max']],
  'issue-intake-drain-retry.yml': [['issue-intake-drain-retry-wait', 'one', 'the later run sees the same open control Issues'], [WRITERS, 'max']],
  'issue-metadata-finalize.yml': [[WRITERS, 'max']],
  'kb-docs-validation.yml': [['kb-docs-validation', 'max']],
  'native-development-link.yml': [['native-development-link-${{ github.repository }}-${{ github.event.pull_request.number || inputs.pull_request_number }}', 'one', 'newer state of the same pull request']],
  'relationships-reconcile.yml': [['chipin-relationships-settle', 'one', 'every scan covers all repositories'], ['chipin-relationships-reconcile', 'max']],
  'release-on-master.yml': [['release-${{ github.repository }}', 'one', 'the newer run releases everything since the previous tag']],
};

test('no waiting run with its own work is replaced: every concurrency group is decided', () => {
  const found = {};
  for (const { file, text } of workflows) {
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      if (!/^ *concurrency:/.test(line)) continue;
      assert.match(line, /^ *concurrency:$/, `${file}: write concurrency as a block`);
      const body = block(lines.slice(index).join('\n'), /concurrency:$/);
      const value = (key) => new RegExp(`^ *${key}: (.+?)(?: +#.*)?$`, 'm').exec(body)?.[1];
      const queue = value('queue') ?? 'single';
      assert.ok(['single', 'max'].includes(queue), `${file}: queue ${queue}`);
      // GitHub rejects the workflow file otherwise
      if (queue === 'max') assert.equal(value('cancel-in-progress'), 'false', `${file}: queue max needs cancel-in-progress false`);
      (found[file] ??= []).push([value('group'), queue === 'max' ? 'max' : 'one']);
    }
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(GROUPS).map(([file, groups]) => [file, groups.map(([group, queue]) => [group, queue])])));
  for (const [file, groups] of Object.entries(GROUPS)) for (const [group, queue, reason] of groups) {
    assert.ok(queue === 'max' || reason, `${file}: ${group} needs a reason`);
  }
});

const failures = byFile('master-failures.yml');
// Triggers whose failure nobody sees on a pull request. workflow_call belongs to the caller.
const REPORTED = ['push', 'schedule', 'workflow_dispatch', 'repository_dispatch', 'workflow_run', 'issues'];
const NOT_REPORTED = {
  'Master failures': 'it would report itself',
  'Trusted issue admission preflight': 'read-only; red means "not admitted" and the requester reads the result',
  'Human issue admission orchestrator': 'read-only; the person who started it by hand waits for the result',
};

test('a failure of every workflow that runs without a pull request reaches Slack or has a written exception', () => {
  const listed = startedBy(failures);
  const needed = workflows.filter(({ triggers }) => triggers.some((trigger) => trigger !== 'pull_request' && trigger !== 'workflow_call'));
  for (const { file, name, triggers } of needed) {
    assert.ok(name, `${file} has no name`);
    for (const trigger of triggers) assert.ok([...REPORTED, 'pull_request', 'workflow_call'].includes(trigger), `${file}: decide whether ${trigger} runs are reported`);
  }
  assert.deepEqual([...listed, ...Object.keys(NOT_REPORTED)].sort(), needed.map(({ name }) => name).sort());
  assert.equal(new Set(workflows.map(({ name }) => name)).size, workflows.length, 'names are unique');

  assert.equal(condition(job('master-failures.yml', 'notify')), "github.event.workflow_run.head_branch == 'master'"
    + ' && github.event.workflow_run.head_repository.full_name == github.repository'
    + ` && contains(fromJSON('${JSON.stringify(REPORTED)}'), github.event.workflow_run.event)`
    + ` && contains(fromJSON('["failure","timed_out","startup_failure"]'), github.event.workflow_run.conclusion)`);
  const trigger = block(block(failures.text, /^on:$/), /^ {2}workflow_run:$/);
  assert.deepEqual(under(trigger, /^ {4}types:$/), ['- completed']);
  assert.deepEqual(under(trigger, /^ {4}branches:$/), ['- master']);
});

test('the failure message holds the workflow name, event, conclusion, commit and links, and a missing webhook is a warning', () => {
  const { text } = failures;
  assert.match(text, /^permissions: \{\}$/m);
  assert.match(text, /^ {4}runs-on: ubuntu-24\.04$/m);
  assert.doesNotMatch(text, /self-hosted|CHIPIN_RUNS_ON|actions\/checkout|continue-on-error/);
  const env = block(text, /^ {8}env:$/);
  assert.deepEqual([...env.matchAll(/^ {10}(\w+): /gm)].map(([, name]) => name), ['WORKFLOW', 'EVENT', 'CONCLUSION', 'SHA', 'COMMIT_URL', 'RUN_URL']);
  assert.deepEqual([...new Set([...text.matchAll(/workflow_run\.([\w.]+) \}\}/g)].map(([, field]) => field))].sort(), ['conclusion', 'event', 'head_sha', 'html_url', 'name']);
  const uses = [...text.matchAll(/^ +(?:- )?uses: (\S+)/gm)].map(([, action]) => action);
  assert.equal(uses.length, 1);
  assert.match(uses[0], /^ChipIn-one\/\.github\/automation\/slack-notify-action@[0-9a-f]{40}$/);
  assert.match(text, /webhook-url: \$\{\{ secrets\.SLACK_WEBHOOK_CI \}\}/);
  assert.match(text, /if: steps\.slack\.outputs\.result == 'skipped'\n {8}run: echo "::warning title=/);

  const { output, status, stderr } = shell(script(text, 'message'), {}, {
    WORKFLOW: 'A <b> & c\nresult=x', EVENT: 'schedule', CONCLUSION: 'failure', SHA: '0123456789abcdef', COMMIT_URL: 'https://github.com/o/r/commit/0123', RUN_URL: 'https://github.com/o/r/actions/runs/1',
  });
  assert.equal(status, 0, stderr);
  assert.equal(output, 'text=:red_circle: .github: A &lt;b&gt; &amp; c result=x: failure (schedule) at <https://github.com/o/r/commit/0123|0123456> - <https://github.com/o/r/actions/runs/1|run>\n');
});

/** Runs a step with stub commands ({ name: shell text }); returns its result and $GITHUB_OUTPUT. */
function shell(text, stubs, env) {
  const home = mkdtempSync(join(tmpdir(), 'chipin-397-'));
  try {
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(home, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(home, name), 0o755);
    }
    const file = join(home, 'output');
    writeFileSync(file, '');
    const { status, stderr } = spawnSync('bash', ['-c', text], { encoding: 'utf8', timeout: 10_000, env: { PATH: `${home}:${process.env.PATH}`, HOME: home, LOG: join(home, 'log'), GITHUB_OUTPUT: file, ...env } });
    let log = '';
    try { log = readFileSync(join(home, 'log'), 'utf8'); } catch { /* no stub wrote */ }
    return { status, stderr, log, output: readFileSync(file, 'utf8') };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('a job that writes ends a hang as a failure, not as cancelled', () => {
  const writing = workflows.flatMap(({ file, text }) => jobs(text).filter(([, job]) => job.includes('secrets.CHIPIN_ISSUE_WRITE_TOKEN')).map(([id, job]) => [`${file} ${id}`, job]));
  assert.equal(writing.length, 7);
  for (const [where, job] of writing) {
    const limit = Number(/^ {4}timeout-minutes: (\d+)/m.exec(job)[1]);
    const steps = [...job.matchAll(/^ {8}timeout-minutes: (\d+)/gm)].map(([, minutes]) => Number(minutes));
    const long = job.split(/^ {6}- /m).filter((step) => /node automation\/[\w-]+\.mjs/.test(step));
    assert.equal(steps.length, long.length, `${where}: a step timeout for each script step`);
    assert.ok(steps.length > 0 && steps.reduce((sum, minutes) => sum + minutes, 0) < limit, `${where}: ${steps} of ${limit} minutes`);
  }
});

test('the write token is read only by jobs of the environment ci-master, which accepts only master', () => {
  for (const { file, text } of workflows) {
    const all = jobs(text);
    const reads = (part) => part.split('secrets.CHIPIN_ISSUE_WRITE_TOKEN').length - 1;
    // none outside a job: a value at the top of the workflow would not come from the environment
    assert.equal(reads(text), all.reduce((sum, [, body]) => sum + reads(body), 0), file);
    // no other spelling: brackets, lower case, all secrets at once
    const code = text.replace(/^\s*#.*$/gm, '');
    assert.equal(code.match(/chipin_issue_write_token/gi)?.length ?? 0, reads(code), file);
    assert.doesNotMatch(code, /secrets\s*(\[|\.\s*\*)|[(,]\s*secrets\s*[,)]|secrets:\s*inherit/i, file);
    for (const [id, body] of all) {
      // no deployment record for each run
      const expected = reads(body) > 0 ? ['name: ci-master', 'deployment: false'] : [];
      assert.deepEqual(under(body, /^ {4}environment:/), expected, `${file} ${id}`);
      assert.equal(/^ {4}environment:/m.test(body), expected.length > 0, `${file} ${id}`);
    }
  }
});

test('a job that sleeps has time to end', () => {
  const sleeping = workflows.flatMap(({ file, text }) => jobs(text).map(([id, body]) => [`${file} ${id}`, body])).filter(([, body]) => /\bsleep \d/.test(body));
  assert.deepEqual(sleeping.map(([where]) => where), ['issue-intake-drain-retry.yml wait', 'relationships-reconcile.yml settle']);
  for (const [where, body] of sleeping) {
    const seconds = Number(/\bsleep (\d+)$/m.exec(body)[1]);
    assert.equal(seconds, 600, where);
    assert.ok(seconds + 120 <= 60 * Number(/^ {4}timeout-minutes: (\d+)/m.exec(body)[1]), where);
    // the follow-up must not find the last PENDING result still fresh
    assert.ok(seconds * 1000 > PENDING_RETRY_GAP_MS, where);
  }
});

test('workflows that start each other cannot run in a circle', () => {
  const names = new Set(workflows.map(({ name }) => name));
  const next = new Map(workflows.map(({ name }) => [name, workflows.filter((other) => startedBy(other).includes(name)).map((other) => other.name)]));
  const depth = (name, path = []) => {
    assert.ok(!path.includes(name), `circle: ${[...path, name].join(' -> ')}`);
    return Math.max(0, ...next.get(name).map((follower) => 1 + depth(follower, [...path, name])));
  };
  for (const workflow of workflows) {
    assert.ok(depth(workflow.name) <= 3, `${workflow.name}: GitHub follows workflow_run three levels only`);
    for (const name of startedBy(workflow)) assert.ok(names.has(name), `${workflow.file}: no workflow is named ${name}`);
    // the only workflow that starts another one by hand is the orchestrator (one repository_dispatch)
    assert.doesNotMatch(workflow.text, /gh workflow run|gh run rerun|\/dispatches/, workflow.file);
  }
  const intake = ['Issue metadata finalizer', 'Connector issue intake bridge'];
  assert.deepEqual(startedBy(byFile('issue-intake-drain-retry.yml')), intake);
  assert.deepEqual(startedBy(byFile('relationships-reconcile.yml')), intake);
  // an Issue event would start a run for every body this workflow edits
  assert.deepEqual(byFile('relationships-reconcile.yml').triggers, ['schedule', 'workflow_run', 'workflow_dispatch']);
});

const SOURCE = "github.event_name == 'workflow_run' && github.event.workflow_run.head_repository.full_name == github.repository"
  + ` && contains(fromJSON('["workflow_dispatch","issues"]'), github.event.workflow_run.event)`;

test('the follow-up drain waits once and only for an open control Issue of a trusted author', () => {
  const file = 'issue-intake-drain-retry.yml';
  const [wait, drain] = [job(file, 'wait'), job(file, 'drain')];
  assert.equal(jobs(byFile(file).text).length, 2);
  assert.equal(condition(wait), `${SOURCE} && github.event.workflow_run.conclusion != 'skipped'`);
  assert.deepEqual(under(wait, /^ {4}permissions:$/), ['issues: read']);
  assert.deepEqual(under(wait, /^ {4}outputs:$/), ['open: ${{ steps.look.outputs.open }}']);
  assert.match(drain, /^ {4}needs: wait$/m);
  assert.equal(condition(drain), "${{ !cancelled() && (github.event_name != 'workflow_run' || (needs.wait.result == 'success' && needs.wait.outputs.open == 'true')) }}");

  // the stub answers like `gh api --jq`, with the real jq
  const gh = '[[ "$*" == *"repos/o/r/issues?state=open&"* ]] || exit 9\njq -r "${@: -1}" <<< "$ISSUES"';
  const run = (issues, stub = gh) => shell(script(wait, 'look'), { gh: stub, sleep: 'echo "sleep $*" >> "$LOG"' }, { GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', ISSUES: JSON.stringify(issues) });
  const issue = (login, more) => ({ number: 5, title: '[issue-intake] o/r#1', user: login && { login }, ...more });
  for (const login of TRUSTED_ACTORS) {
    const open = run([issue(login)]);
    assert.deepEqual([open.status, open.output, open.log], [0, 'open=true\n', 'sleep 600\n'], `${login} ${open.stderr}`);
  }
  // the same list as the drain uses
  const authors = JSON.parse(`[${/IN\(([^)]*)\)/.exec(wait)[1]}]`);
  assert.deepEqual(authors.sort(), [...TRUSTED_ACTORS].sort());
  const [login] = TRUSTED_ACTORS;
  const none = run([issue('external-user'), issue(null), issue(login, { title: 'issue-intake o/r#1' }), issue(login, { pull_request: {} })]);
  assert.deepEqual([none.status, none.output, none.log], [0, 'open=false\n', ''], none.stderr);
  const unreadable = run([], 'exit 1');
  assert.deepEqual([unreadable.status !== 0, unreadable.output], [true, '']);
});

test('relationships: at most one scan per wait after successful intake runs, with the write rule of the schedule', () => {
  const file = 'relationships-reconcile.yml';
  const [settle, reconcile] = [job(file, 'settle'), job(file, 'reconcile')];
  assert.equal(jobs(byFile(file).text).length, 2);
  assert.equal(condition(settle), `${SOURCE} && github.event.workflow_run.conclusion == 'success'`);
  assert.match(settle, /^ {4}permissions: \{\}$/m);
  assert.match(reconcile, /^ {4}needs: settle$/m);
  assert.equal(condition(reconcile), "${{ !cancelled() && (github.event_name != 'workflow_run' || needs.settle.result == 'success') }}");
  assert.ok(reconcile.includes("((github.event_name == 'schedule' || github.event_name == 'workflow_run') && vars.RELATIONSHIPS_RECONCILE_APPLY == 'true')"));
});
