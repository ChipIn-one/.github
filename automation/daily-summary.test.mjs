import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_BLOCKS, MAX_BLOCK_LENGTH, buildMessage, main, readSummary, summaryRepositories } from './daily-summary.mjs';
import { loadRegistry } from './registry.mjs';

const NOW = Date.parse('2026-12-25T03:07:00Z');
const FE = 'ChipIn-one/chipin-frontend';
const BE = 'ChipIn-one/chipin-backend';
const KB = 'ChipIn-one/chipin-knowledge-base';
const registry = loadRegistry();
const hoursAgo = hours => new Date(NOW - hours * 3_600_000).toISOString();

// Rows as readSummary returns them.
const issue = (number, more = {}) => ({ number, type: 'Task', priority: 'P0', severity: null, status: 'Todo', epic: false, ...more });
const repo = (repository, more = {}) => ({ repository, issues: [], openPullRequests: [], merged: 0, ...more });
const numbers = line => [...line.matchAll(/\|#(\d+)>/g)].map(([, number]) => Number(number));
/** The text of every block of the message. */
const texts = summary => buildMessage(summary, NOW).blocks.map(({ text }) => text.text);
/** The lines of one repository below its heading. */
const linesOf = issues => texts([repo(FE, { issues })]).join('\n\n').split('\n').slice(3);
const labels = lines => lines.map(line => /^\*(.+?):\*/.exec(line)[1]);

// GraphQL nodes as GitHub returns them; a value of another field kind is an empty object.
const node = (number, { type = 'Task', priority = 'P0', severity = null, status = 'Todo', subIssues = 0, project = 5, archived = false } = {}) => {
  const values = [{}, ...Object.entries({ Priority: priority, Severity: severity }).filter(([, name]) => name).map(([field, name]) => ({ name, field: { name: field } }))];
  const items = project ? [{ isArchived: archived, project: { number: project }, fieldValueByName: status && { name: status } }] : [];
  return {
    number, issueType: type && { name: type }, subIssuesSummary: { total: subIssues },
    issueFieldValues: { totalCount: values.length, nodes: values }, projectItems: { totalCount: items.length, nodes: items },
  };
};
const page = (nodes, { totalCount = nodes.length, next = null } = {}) => ({ totalCount, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes });

/** Answers by query name, repository and cursor: { [repository]: { OpenIssues: [page, ...], ... } }. */
function fakeClient(data) {
  const calls = [];
  return {
    calls,
    async graphql(query, { owner, name, after }) {
      const kind = /^query (\w+)/.exec(query)[1];
      calls.push(`${name} ${kind} ${after}`);
      const pages = data[`${owner}/${name}`]?.[kind] ?? [page([])];
      if (pages instanceof Error) throw pages;
      const answer = after === null ? pages[0] : pages[pages.findIndex(p => p.pageInfo.endCursor === after) + 1];
      return { repository: answer && { [kind === 'OpenIssues' ? 'issues' : 'pullRequests']: answer } };
    },
  };
}
const read = data => readSummary({ client: fakeClient(data), registry, now: NOW });

test('one section per repository in registry order, each number a link, empty lines and repositories left out', () => {
  const message = buildMessage([
    repo(FE, {
      issues: [issue(1, { type: 'Bug', severity: 'Major' }), issue(2, { priority: 'P1' }), issue(3, { priority: 'P2' }), issue(4, { status: 'In Progress' }), issue(5, { status: 'Awaiting release' }), issue(6, { priority: 'P3' })],
      openPullRequests: [8, 7], merged: 3,
    }),
    repo(BE, { issues: [issue(9, { priority: 'P3' })] }),
    repo(KB, { merged: 1 }),
    repo('ChipIn-one/.github', { openPullRequests: [10] }),
  ], NOW);
  const url = 'https://github.com/ChipIn-one/chipin-frontend';
  const sections = [[
    ':spiral_calendar_pad: *Open work, 25 December*',
  ], [
    '*Frontend*',
    `*P0 Bug (1):* <${url}/issues/1|#1>`,
    `*P1 Task (1):* <${url}/issues/2|#2>`,
    `*P2 (1):* <${url}/issues/3|#3>`,
    `*In progress (1):* <${url}/issues/4|#4>`,
    `*Open PRs (2):* <${url}/pull/7|#7> <${url}/pull/8|#8>`,
    `*Awaiting release (1):* <${url}/issues/5|#5>`,
    '*Merged 24h:* 3',
  ], [
    '*Knowledge base*',
    '*Merged 24h:* 1',
  ], [
    '*.github*',
    '*Open PRs (1):* <https://github.com/ChipIn-one/.github/pull/10|#10>',
  ]];
  assert.deepEqual(message, {
    text: 'Open work, 25 December',
    blocks: sections.map(lines => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text: lines.join('\n') } })),
  });
  assert.deepEqual(texts([repo(FE)]), [':spiral_calendar_pad: *Open work, 25 December*', 'No open work.']);
  assert.match(buildMessage([], Date.parse('2026-12-24T17:00:00Z')).text, /25 December/, 'the date is the one in +07');
});

test('P0 and P1 have one line per type, P2 one line for all types', () => {
  const types = ['Task', null, 'Zeta', 'Feature', 'Epic', 'Bug'];
  const issues = ['P2', 'P1', 'P0'].flatMap((priority, at) => types.map((type, index) => issue(10 * at + index + 1, { priority, type })));
  const each = ['Bug (1)', 'Feature (1)', 'Task (1)', 'Epic (1)', 'No type (1)', 'Zeta (1)'];
  assert.deepEqual(labels(linesOf(issues)), [...each.map(l => `P0 ${l}`), ...each.map(l => `P1 ${l}`), 'P2 (6)']);
});

test('order: bugs first by severity, then by number', () => {
  const bug = (number, severity) => issue(number, { type: 'Bug', severity });
  const bugs = [bug(1, null), bug(2, 'Minor'), bug(9, 'Critical'), bug(3, 'Critical'), bug(4, 'Major')];
  assert.deepEqual(numbers(linesOf(bugs)[0]), [3, 9, 4, 2, 1]);
  assert.deepEqual(numbers(linesOf([issue(12), issue(5), issue(100)])[0]), [5, 12, 100]);
  assert.deepEqual(numbers(linesOf([issue(1), issue(2, { type: 'Feature' }), bug(8, null), bug(9, 'Major')].map(i => ({ ...i, priority: 'P2' })))[0]), [9, 8, 1, 2]);
});

test('limits: 10 numbers, 5 for P2, then +N more', () => {
  const many = (count, more) => Array.from({ length: count }, (_, i) => issue(i + 1, more));
  for (const [more, limit] of [[{}, 10], [{ priority: 'P1' }, 10], [{ priority: 'P2' }, 5], [{ status: 'In Progress' }, 10], [{ status: 'Awaiting release' }, 10]]) {
    const [exact] = linesOf(many(limit, more));
    assert.equal(numbers(exact).length, limit);
    assert.doesNotMatch(exact, /more/);
    const [over] = linesOf(many(limit + 2, more));
    assert.equal(numbers(over).length, limit);
    assert.match(over, new RegExp(`\\(${limit + 2}\\):.* \\+2 more$`));
  }
  const [, text] = texts([repo(FE, { openPullRequests: many(13).map(i => i.number) })]);
  assert.match(text, /\*Open PRs \(13\):\*.* \+3 more$/);
});

test('P0 to P2 hold only Todo and Backlog without parents; the status lines hold every Issue with the status', () => {
  const lines = linesOf([
    issue(1), issue(2, { status: 'Backlog' }), issue(3, { status: null }), issue(4, { status: 'Done' }), issue(5, { epic: true }), issue(6, { priority: null }),
    issue(7, { status: 'In Progress', epic: true }), issue(8, { status: 'In Progress', priority: null }), issue(9, { status: 'Awaiting release', epic: true, type: null }),
  ]);
  assert.deepEqual(lines.map(line => [/^\*(.+?):\*/.exec(line)[1], numbers(line)]), [['P0 Task (2)', [1, 2]], ['In progress (2)', [7, 8]], ['Awaiting release (1)', [9]]]);
});

test('external values are escaped and an unknown repository keeps its name', () => {
  const [, text] = texts([repo('ChipIn-one/new-repo', { issues: [issue(1, { type: '<!channel> & *x*' })] })]);
  assert.match(text, /^\*new-repo\*\n\*P0 &lt;!channel&gt; &amp; x \(1\):\* </);
});

test('a long repository continues in the next section: no line lost, moved or cut', () => {
  const types = Array.from({ length: 12 }, (_, i) => `Type ${String(i).padStart(2, '0')}`);
  const issues = types.flatMap((type, at) => Array.from({ length: 10 }, (_, i) => issue(1000 + at * 10 + i, { type })));
  const [, ...sections] = texts([repo(FE, { issues }), repo(KB, { merged: 1 })]);
  assert.equal(sections.pop(), '*Knowledge base*\n*Merged 24h:* 1', 'the next repository starts its own section');
  assert.ok(sections.length > 1);
  for (const section of sections) assert.ok(section.length <= MAX_BLOCK_LENGTH, String(section.length));
  const [title, ...lines] = sections.join('\n').split('\n');
  assert.equal(title, '*Frontend*');
  assert.deepEqual(labels(lines), types.map(type => `P0 ${type} (10)`));
  assert.deepEqual(lines.flatMap(numbers), issues.map(({ number }) => number));
  // a section is closed only when the next line does not fit
  sections.slice(1).forEach((section, at) => assert.ok(sections[at].length + 1 + section.split('\n')[0].length > MAX_BLOCK_LENGTH));
});

test('a section and a line hold exactly 3,000 characters; a longer line is refused', () => {
  assert.equal(MAX_BLOCK_LENGTH, 3_000);
  const typed = length => [repo(FE, { issues: [issue(1, { type: 'x'.repeat(length) })] })];
  const rest = texts(typed(1))[1].length - 1; // the section without the type name
  assert.deepEqual(texts(typed(3_000 - rest)).slice(1).map(text => text.length), [3_000]);
  const title = '*Frontend*'.length;
  assert.deepEqual(texts(typed(3_000 - rest + 1)).slice(1).map(text => text.length), [title, 3_000 - title], 'one character more moves the line');
  const longest = 3_000 - (rest - title - 1);
  assert.deepEqual(texts(typed(longest)).slice(1).map(text => text.length), [title, 3_000]);
  assert.throws(() => texts(typed(longest + 1)), { name: 'OwnError', message: 'a line of the message is longer than Slack accepts (3001 characters)' });
});

test('a message has at most 50 blocks', () => {
  assert.equal(MAX_BLOCKS, 50);
  const many = count => Array.from({ length: count }, (_, i) => repo(`ChipIn-one/r${i}`, { merged: 1 }));
  assert.equal(texts(many(49)).length, 50);
  assert.throws(() => texts(many(50)), { name: 'OwnError', message: 'the message has more blocks than Slack accepts (51)' });
});

test('repositories come from the registry, without one that has admission off', () => {
  assert.deepEqual(summaryRepositories(registry), [FE, BE, 'ChipIn-one/chipin-android', 'ChipIn-one/chipin-ios', KB, 'ChipIn-one/.github']);
  const off = { repository: 'ChipIn-one/example-off', capabilities: { admission: 'off' } };
  assert.deepEqual(summaryRepositories({ repositories: [...registry.repositories, off] }), summaryRepositories(registry));
});

test('reads every page and only the fields of Project #5', async () => {
  const [first] = await read({ [FE]: {
    OpenIssues: [
      page([node(1, { type: 'Bug', severity: 'Major', subIssues: 2 }), node(2, { type: null, priority: null, status: null })], { totalCount: 4, next: 'a' }),
      page([node(3, { project: 4 }), node(4, { archived: true })], { totalCount: 4 }),
    ],
    OpenPullRequests: [page([{ number: 5 }], { totalCount: 2, next: 'b' }), page([{ number: 6 }], { totalCount: 2 })],
  } });
  assert.deepEqual(first, repo(FE, {
    issues: [
      issue(1, { type: 'Bug', severity: 'Major', epic: true }), issue(2, { type: null, priority: null, status: null }),
      issue(3, { status: null }), issue(4, { status: null }),
    ],
    openPullRequests: [5, 6],
  }));
});

test('merged pull requests: counts the last 24 hours and stops at the first older update', async () => {
  const pr = (number, merged, updated = merged) => ({ number, mergedAt: hoursAgo(merged), updatedAt: hoursAgo(updated) });
  const client = fakeClient({ [FE]: { MergedPullRequests: [
    page([pr(1, 1), pr(2, 90, 2)], { totalCount: 900, next: 'a' }),
    page([pr(3, 23.9), pr(4, 24.1), pr(5, 100)], { totalCount: 900, next: 'b' }),
    page([pr(6, 200)], { totalCount: 900 }),
  ] } });
  const [first] = await readSummary({ client, registry, now: NOW });
  assert.equal(first.merged, 2);
  assert.deepEqual(client.calls.filter(call => call.includes('Merged') && call.startsWith('chipin-frontend')), ['chipin-frontend MergedPullRequests null', 'chipin-frontend MergedPullRequests a']);
});

test('anything missing or partial fails the whole read', async () => {
  const good = node(1);
  const cases = {
    'a failed request': { OpenIssues: new Error('GraphQL -> 502: x') },
    'no repository': { OpenIssues: [undefined] },
    'a null Issue': { OpenIssues: [page([good, null])] },
    'no node list': { OpenIssues: [{ ...page([]), nodes: null }] },
    'fewer Issues than the total': { OpenIssues: [page([good], { totalCount: 2 })] },
    'a next page without a cursor': { OpenIssues: [{ ...page([good]), pageInfo: { hasNextPage: true, endCursor: null } }] },
    'no page info': { OpenIssues: [{ ...page([good]), pageInfo: null }] },
    'no sub-issue summary': { OpenIssues: [page([{ ...good, subIssuesSummary: null }])] },
    'no field values': { OpenIssues: [page([{ ...good, issueFieldValues: null }])] },
    'a null field value': { OpenIssues: [page([{ ...good, issueFieldValues: { totalCount: 1, nodes: [null] } }])] },
    'more field values than read': { OpenIssues: [page([{ ...good, issueFieldValues: { ...good.issueFieldValues, totalCount: 11 } }])] },
    'a null Project item': { OpenIssues: [page([{ ...good, projectItems: { totalCount: 1, nodes: [null] } }])] },
    'an unreadable Project': { OpenIssues: [page([{ ...good, projectItems: { totalCount: 1, nodes: [{ isArchived: false, project: null, fieldValueByName: null }] } }])] },
    'an unknown Status': { OpenIssues: [page([node(1, { status: 'Renamed' })])] },
    'a null pull request': { OpenPullRequests: [page([null])] },
    'a merged pull request without a date': { MergedPullRequests: [page([{ number: 1, mergedAt: null, updatedAt: hoursAgo(1) }])] },
  };
  for (const [name, answers] of Object.entries(cases)) await assert.rejects(read({ [KB]: answers }), undefined, name);
  // a token without Project or Issue field access gets empty lists, not an error
  await assert.rejects(read({ [FE]: { OpenIssues: [page([node(1, { project: null })])] } }), /Project #5/);
  await assert.rejects(read({ [FE]: { OpenIssues: [page([node(1, { priority: null })])] } }), /Priority/);
});

const PUBLIC = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github', GITHUB_TOKEN: 'test' };
async function runMain(data) {
  const written = [];
  let log = '';
  const stream = { write: text => { log += text; } };
  const code = await main(['--output', '/tmp/x'], PUBLIC, { client: fakeClient(data), now: NOW, stdout: stream, stderr: stream, writeFile: async (...args) => { written.push(args); } });
  return { code, log, written };
}

test('the log holds totals only, and a failure writes no message and shows no answer', async () => {
  const data = { [FE]: { OpenIssues: [page([node(4711)])], OpenPullRequests: [page([{ number: 4712 }])] } };
  const good = await runMain(data);
  assert.equal(good.code, 0);
  assert.equal(good.log, 'Daily summary built: 6 repositories, 1 open Issues, 1 open pull requests, 0 open P0 to P2 Issues without a Project Status\n');
  assert.equal(good.written.length, 1);
  const [file, content, options] = good.written[0];
  assert.deepEqual([file, options], ['/tmp/x', { mode: 0o600 }]);
  const message = JSON.parse(content);
  assert.deepEqual(Object.keys(message), ['text', 'blocks']);
  assert.equal(message.text, 'Open work, 25 December');
  assert.match(message.blocks[1].text.text, /\|#4711>/);

  const failures = [new Error('GraphQL -> 502: secret title #4713'), [page([null, node(4713)])], [page([node(4713, { status: 'secret title' })])]];
  for (const answer of failures) {
    const bad = await runMain({ ...data, [BE]: { OpenIssues: answer } });
    assert.equal(bad.code, 1);
    assert.deepEqual(bad.written, []);
    assert.match(bad.log, /^DAILY SUMMARY BLOCKED: .+\n$/);
    assert.doesNotMatch(bad.log, /47\d\d|secret title|chipin-backend/);
  }
});

test('the log counts the open P0 to P2 Issues without a Project Status, and the message does not show them', async () => {
  const without = (number, more) => node(number, { status: null, ...more });
  const { code, log, written } = await runMain({
    [FE]: { OpenIssues: [page([node(1), without(4711), without(4712, { priority: 'P1' }), without(4713, { priority: 'P3' }), without(4714, { priority: null })])] },
    [BE]: { OpenIssues: [page([without(4715, { priority: 'P2', project: null })])] },
  });
  assert.equal(code, 0);
  assert.equal(log, 'Daily summary built: 6 repositories, 6 open Issues, 0 open pull requests, 3 open P0 to P2 Issues without a Project Status\n');
  assert.doesNotMatch(written[0][1], /47\d\d/);
});

const workflow = readFileSync(new URL('../.github/workflows/daily-summary.yml', import.meta.url), 'utf8');
const step = name => {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.ok(start > 0, name);
  const end = workflow.indexOf('\n      - name: ', start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
};
const script = text => text.slice(text.indexOf('        run: |\n') + '        run: |\n'.length).replace(/^ {10}/gm, '');

test('workflow: the message leaves the build step only as a file, and each secret is in one step', () => {
  const [build, post] = [step('Build the message'), step('Post to Slack')];
  assert.deepEqual([...workflow.matchAll(/secrets\.(\w+)/g)].map(([, name]) => name), ['CHIPIN_DEV_READ_TOKEN', 'SLACK_WEBHOOK_TODAY']);
  assert.match(build, /secrets\.CHIPIN_DEV_READ_TOKEN/);
  assert.match(post, /secrets\.SLACK_WEBHOOK_TODAY/);
  assert.match(post, /^ {8}if: github\.event_name == 'schedule' \|\| inputs\.post == true$/m);
  // the runner prints `with:` and `env:` values; outputs, summary and artifacts are public
  const code = workflow.replace(/^ *#.*$/gm, '');
  assert.doesNotMatch(code, /slack-notify-action|GITHUB_STEP_SUMMARY|upload-artifact|steps\.|outputs|set -x|continue-on-error/);
  assert.doesNotMatch(code, /SLACK_(?:TEXT|BLOCKS): /);
  const limit = Number(/^ {4}timeout-minutes: (\d+)/m.exec(workflow)[1]);
  const steps = [...workflow.matchAll(/^ {8}timeout-minutes: (\d+)/gm)].map(([, minutes]) => Number(minutes));
  assert.equal(steps.length, 2);
  assert.ok(steps[0] + steps[1] < limit);
});

test('workflow: a missing webhook is a warning, a failed post is a failed run, and the message is never printed', () => {
  const temp = mkdtempSync(join(tmpdir(), 'chipin-439-'));
  try {
    const file = join(temp, 'daily-summary.json');
    const message = { text: 'Open "work" \'4711\'', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'private "#4711" it\'s\n<https://x|#1> `id` $HOME \\n' } }] };
    writeFileSync(file, JSON.stringify(message));
    // the real CLI with a stub for fetch: it stores the request and answers with $STATUS
    writeFileSync(join(temp, 'fetch.mjs'), `import { writeFileSync } from 'node:fs';
globalThis.fetch = async (url, { body }) => { writeFileSync(process.env.SENT, body); return { status: Number(process.env.STATUS), text: async () => 'answer' }; };`);
    const run = (webhook, status = 200) => {
      const sent = join(temp, `sent-${status}`);
      const result = spawnSync('bash', ['-c', script(step('Post to Slack'))], { encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, RUNNER_TEMP: temp, SLACK_WEBHOOK_URL: webhook, NODE_OPTIONS: `--import=${join(temp, 'fetch.mjs')}`, SENT: sent, STATUS: String(status), GITHUB_OUTPUT: join(temp, 'step-output') } });
      assert.doesNotMatch(result.stdout + result.stderr, /4711/);
      return result;
    };
    const hook = 'https://hooks.slack.com/services/T/B/x';
    const missing = run('');
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /^::warning title=Daily summary not posted::.*SLACK_WEBHOOK_TODAY/m);
    const good = run(hook);
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(temp, 'sent-200'), 'utf8')), message);
    assert.doesNotMatch(good.stdout, /::(?:warning|error)/);
    const bad = run(hook, 500);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /^::error title=/m);
    assert.equal(run('https://example.com/x').status, 1);
    // run() checks that the content is not printed
    rmSync(join(temp, 'sent-200'));
    for (const content of ['private #4711', '{"text":"private #4711","blocks":[{', '"private #4711"', '{"text":"private #4711"}', '{"text":"private #4711","blocks":[]}', '{"blocks":["private #4711"]}', '', null]) {
      if (content === null) rmSync(file);
      else writeFileSync(file, content);
      const unreadable = run(hook);
      assert.equal(unreadable.status, 1, String(content));
      assert.match(unreadable.stdout, /^::error title=Daily summary not posted::The message file cannot be read\.$/m);
      assert.equal(existsSync(join(temp, 'sent-200')), false);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
