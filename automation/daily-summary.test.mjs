import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_BLOCKS, MAX_BLOCK_LENGTH, MAX_HEADER_LENGTH, buildMessage, main, readSummary, summaryRepositories } from './daily-summary.mjs';
import { loadRegistry } from './registry.mjs';

const NOW = Date.parse('2026-12-25T03:07:00Z');
const FE = 'ChipIn-one/chipin-frontend';
const BE = 'ChipIn-one/chipin-backend';
const KB = 'ChipIn-one/chipin-knowledge-base';
const registry = loadRegistry();
const DAY = 86_400_000;
const hoursAgo = hours => new Date(NOW - hours * 3_600_000).toISOString();

// Rows as readSummary returns them.
const issue = (number, more = {}) => ({ number, title: `Title ${number}`, createdAt: NOW - DAY, type: 'Task', priority: 'P0', severity: null, status: 'Todo', epic: false, ...more });
const pr = (number, days) => ({ number, createdAt: NOW - days * DAY });
const repo = (repository, more = {}) => ({ repository, issues: [], openPullRequests: [], merged: 0, ...more });
const numbers = line => [...line.matchAll(/\|#(\d+)>/g)].map(([, number]) => Number(number));
/** The repositories of the message: the header text and the section texts of each. */
const parts = summary => {
  const found = [];
  for (const { type, text } of buildMessage(summary, NOW).blocks.slice(2)) { // after the title and the time
    if (type === 'header') found.push({ name: text.text, sections: [] });
    if (type === 'section') found.at(-1).sections.push(text.text);
  }
  return found;
};
/** The lines of one repository below its header. */
const linesOf = issues => parts([repo(FE, { issues })])[0].sections.join('\n').split('\n');
/** What the reader sees: a link is its text. */
const plain = text => text.replace(/<[^|>]*\|([^>]*)>/g, '$1');

// GraphQL nodes as GitHub returns them; a value of another field kind is an empty object.
const node = (number, { type = 'Task', priority = 'P0', severity = null, status = 'Todo', subIssues = 0, project = 5, archived = false, title = `Title ${number}`, createdAt = hoursAgo(24) } = {}) => {
  const values = [{}, ...Object.entries({ Priority: priority, Severity: severity }).filter(([, name]) => name).map(([field, name]) => ({ name, field: { name: field } }))];
  const items = project ? [{ isArchived: archived, project: { number: project }, fieldValueByName: status && { name: status } }] : [];
  return {
    number, title, createdAt, issueType: type && { name: type }, subIssuesSummary: { total: subIssues },
    issueFieldValues: { totalCount: values.length, nodes: values }, projectItems: { totalCount: items.length, nodes: items },
  };
};
const openPr = number => ({ number, createdAt: hoursAgo(24) });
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

const BLANK = '\n\u200B'; // the blank line that ends every repository but the last
const DIVIDER = { type: 'divider' };
const header = text => ({ type: 'header', text: { type: 'plain_text', text, emoji: true } });
const section = (...lines) => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text: lines.join('\n') } });
const TITLE = header('🗓️ Open work, 25 December');
const AS_OF = section('<!date^1798168020^As of {date} at {time}|As of 25 December 2026, 10:07 (+07)>');
const PROJECT = 'https://github.com/orgs/ChipIn-one/projects/5/views/1?filterQuery=';
const project = (repository, filter, text) => `<${PROJECT}${encodeURIComponent(`repo:${repository} is:issue is:open ${filter}`)}|${text}>`;
const pulls = (repository, query, text) => `<https://github.com/${repository}/pulls?q=${encodeURIComponent(query)}|${text}>`;
const WAITING = 'status:Todo,Backlog no:sub-issues-progress';

test('the exact message: titled lines, the other P1, pull requests and counts, every number a link', () => {
  const bug = (number, more) => issue(number, { priority: 'P1', type: 'Bug', severity: 'Major', ...more });
  const message = buildMessage([
    repo(FE, { issues: [issue(9, { priority: 'P3' }), issue(10, { priority: null, status: null })] }), // nothing to show
    repo(BE, {
      issues: [
        issue(301, { type: 'Bug', severity: 'Critical' }), bug(371), bug(356), bug(357), bug(372), bug(373),
        issue(400, { priority: 'P2', type: 'Bug', severity: 'Minor' }), issue(401, { priority: 'P2' }), issue(402, { priority: 'P3', type: 'Bug', severity: 'Minor' }),
        issue(403, { status: 'In Progress' }), issue(404, { status: 'Awaiting release' }),
      ],
      openPullRequests: [pr(380, 1), pr(349, 8), pr(296, 30), pr(337, 9)], merged: 28,
    }),
    repo(KB, { merged: 1 }),
  ], NOW);
  const url = `https://github.com/${BE}`;
  const old = 'is:pr is:open created:<2026-12-18T03:07:00Z';
  const merged = 'is:pr is:merged merged:>=2026-12-24T03:07:00Z';
  assert.deepEqual(message, { text: 'Open work, 25 December', blocks: [TITLE, AS_OF, DIVIDER, header('⚙️ Backend'), section(
    `:alert: <${url}/issues/301|#301> Title 301`,
    `:gachi-bass: <${url}/issues/356|#356> Title 356`,
    `:gachi-bass: <${url}/issues/357|#357> Title 357`,
    `:gachi-bass: <${url}/issues/371|#371> Title 371`,
    `➕ ${project(BE, `priority:P1 ${WAITING}`, '2 more P1')}`,
    `:dumaju: ${pulls(BE, 'is:pr is:open', '4 PRs')} · :rage-face: ${pulls(BE, old, '3 stuck over a week')}: <${url}/pull/296|#296> <${url}/pull/337|#337> <${url}/pull/349|#349>`,
    [
      `:idinahuipon: ${project(BE, `priority:P2 ${WAITING}`, '2 P2')}`,
      `🚧 ${project(BE, 'status:"In Progress"', '1 in progress')}`,
      `:trol-facel: ${project(BE, 'status:"Awaiting release"', '1 awaiting release')}`,
      `:amaze-gachi: ${pulls(BE, merged, '28 merged')}`,
      `:vsem-pohui: ${project(BE, `type:Bug severity:Minor ${WAITING}`, '2 minor bugs')}`,
    ].join(' · '),
    '\u200B',
  ), DIVIDER, header('📚 Knowledge base'), section(`:amaze-gachi: ${pulls(KB, merged, '1 merged')}`)] });
  assert.deepEqual(buildMessage([repo(FE)], NOW).blocks, [TITLE, AS_OF, section('No open work.')]);
  assert.match(buildMessage([], Date.parse('2026-12-24T17:00:00Z')).text, /25 December/, 'the date is the one in +07');
});

test('the time under the title: whole seconds, and a fallback in +07 with a 24-hour clock', () => {
  const asOf = time => buildMessage([], Date.parse(time)).blocks[1].text.text;
  assert.equal(asOf('2026-12-24T16:59:59.999Z'), '<!date^1798131599^As of {date} at {time}|As of 24 December 2026, 23:59 (+07)>');
  assert.equal(asOf('2026-12-24T17:00:00Z'), '<!date^1798131600^As of {date} at {time}|As of 25 December 2026, 00:00 (+07)>');
  assert.equal(asOf('2026-12-31T18:05:00Z'), '<!date^1798740300^As of {date} at {time}|As of 1 January 2027, 01:05 (+07)>');
});

test('repositories: the order and emoji of the message, then any other by its short name', () => {
  const order = ['ChipIn-one/z-new', 'ChipIn-one/a-new', ...summaryRepositories(registry)];
  assert.deepEqual(parts(order.map(repository => repo(repository, { merged: 1 }))).map(({ name }) => name),
    ['🎨 Frontend', '⚙️ Backend', '🍏 iOS', '🤖 Android', '📚 Knowledge base', '🛠️ .github', 'a-new', 'z-new']);
});

test('order: Bug by severity, Feature, Task, any other type; the older first', () => {
  const bug = (number, severity, more) => issue(number, { type: 'Bug', severity, ...more });
  const rows = [
    issue(1, { type: null }), issue(2), issue(3, { type: 'Feature' }), bug(4, null), bug(5, 'Minor'), bug(6, 'Major'),
    bug(7, 'Critical'), bug(8, 'Critical', { createdAt: NOW - 1_000 * DAY }), issue(9, { createdAt: NOW - 1_000 * DAY }), issue(10, { type: 'Feature', severity: 'Critical' }),
  ];
  assert.deepEqual(linesOf(rows).slice(0, 10).flatMap(numbers), [8, 7, 6, 5, 4, 3, 10, 9, 2, 1]);
});

test('every P0 has a line, P1 at most three; an emoji per type', () => {
  const many = (count, more) => Array.from({ length: count }, (_, i) => issue(i + 1, more));
  assert.deepEqual(linesOf(many(12)).map(plain), many(12).map(({ number }) => `:alert: #${number} Title ${number}`), 'P0 without P1');
  assert.deepEqual(linesOf(many(3, { priority: 'P1' })).map(plain), ['🔧 #1 Title 1', '🔧 #2 Title 2', '🔧 #3 Title 3']);
  assert.deepEqual(linesOf(many(4, { priority: 'P1' })).map(plain).slice(2), ['🔧 #3 Title 3', '➕ 1 more P1']);
  const types = ['Bug', 'Feature', 'Task', 'Epic', null];
  const emoji = types.map(type => linesOf([issue(1, { priority: 'P1', type })])[0].split(' ')[0]);
  assert.deepEqual(emoji, [':gachi-bass:', '✨', '🔧', '🔧', '🔧']);
  assert.deepEqual(linesOf([issue(1), issue(2), issue(3, { priority: 'P1' })]).map(plain), [':alert: #1 Title 1', ':alert: #2 Title 2', '🔧 #3 Title 3']);
});

test('titles, P2 and minor bugs hold only Todo and Backlog without parents; the status counts hold every Issue', () => {
  const minor = { type: 'Bug', severity: 'Minor', priority: 'P3' };
  const lines = linesOf([
    issue(1), issue(2, { status: 'Backlog' }), issue(3, { status: null }), issue(4, { status: 'Done' }), issue(5, { epic: true }), issue(6, { priority: null }),
    issue(7, { status: 'In Progress', epic: true }), issue(8, { status: 'In Progress', priority: null }), issue(9, { status: 'Awaiting release', epic: true, type: null }),
    issue(10, minor), issue(11, { ...minor, status: 'In Progress' }), issue(12, { ...minor, epic: true }), issue(13, { ...minor, type: 'Task' }), issue(14, { priority: 'P2', epic: true }),
  ]);
  assert.deepEqual(lines.map(plain), [':alert: #1 Title 1', ':alert: #2 Title 2', '🚧 3 in progress · :trol-facel: 1 awaiting release · :vsem-pohui: 1 minor bug']);
});

test('pull requests: singular, older than exactly 7 days, oldest first, five numbers then a linked rest', () => {
  const line = openPullRequests => parts([repo(FE, { openPullRequests })])[0].sections[0];
  assert.equal(plain(line([pr(1, 7)])), ':dumaju: 1 PR', 'exactly 7 days is not older');
  assert.equal(plain(line([{ number: 1, createdAt: NOW - 7 * DAY - 1 }])), ':dumaju: 1 PR · :rage-face: 1 stuck over a week: #1');
  const many = count => Array.from({ length: count }, (_, i) => pr(i + 1, 10 + i));
  assert.equal(plain(line(many(5))), ':dumaju: 5 PRs · :rage-face: 5 stuck over a week: #5 #4 #3 #2 #1');
  const seven = line(many(7));
  assert.equal(plain(seven), ':dumaju: 7 PRs · :rage-face: 7 stuck over a week: #7 #6 #5 #4 #3 +2');
  assert.ok(seven.endsWith(` ${pulls(FE, 'is:pr is:open created:<2026-12-18T03:07:00Z', '+2')}`));
});

test('links: queries are encoded, whole seconds, and the Project is the one of the registry', () => {
  assert.ok(PROJECT.includes(`/ChipIn-one/projects/${registry.project.number}/`));
  const issues = [issue(1), issue(2, { priority: 'P2' }), ...[3, 4, 5, 6].map(n => issue(n, { priority: 'P1' })), issue(7, { status: 'In Progress' }), issue(8, { status: 'Awaiting release' }), issue(9, { type: 'Bug', severity: 'Minor' })];
  const text = buildMessage([repo(FE, { issues, merged: 2, openPullRequests: [pr(1, 9)] })], NOW + 1).blocks.toSpliced(1, 1).map(block => block.text?.text).join('\n');
  const links = [...text.matchAll(/<([^>]*)>/g)].map(([, link]) => link.split('|'));
  assert.equal(links.length, 14);
  for (const link of links) {
    assert.equal(link.length, 2);
    assert.match(link[0], /^https:\/\/github\.com\/[\w.\-/%?=!*'()]+$/);
  }
  const queries = links.map(([url]) => new URL(url).searchParams.get('q')).filter(Boolean);
  assert.deepEqual(queries, ['is:pr is:open', 'is:pr is:open created:<2026-12-18T03:07:01Z', 'is:pr is:merged merged:>=2026-12-24T03:07:01Z']);
  // no digit outside a link, but for the names P0 to P2 and the date
  assert.doesNotMatch(text.replace(/<[^>]*>( Title \d+)?/g, '').replace('25 December', ''), /\d/);
});

test('a title is one short line without markup, mentions, emoji codes or links', () => {
  const titleOf = title => linesOf([issue(1, { title })])[0].replace(/^:alert: <[^>]*> /, '');
  const Z = '\u200B';
  const cases = {
    'Plain title: works, 50% & more': 'Plain title: works, 50% &amp; more',
    '  a\n\nb\t c\u0000d\u2028e  ': 'a b c d e',
    'a\u202Eb\u2066c\u200Fd\u200Be\uFEFF': 'abcde',
    'x\uD83D y': 'x y',
    '*bold* _it_ ~old~ `code` ```x``` __y__': 'bold it old code x y',
    'keep snake_case_name and `daily_summary_`': 'keep snake_case_name and daily_summary',
    '> quoted': 'quoted',
    '>>> - nested': 'nested',
    '- item': 'item',
    '* item': 'item',
    '• item': 'item',
    '1. item': 'item',
    '-5 is a number': '-5 is a number',
    'hi @name and @\u200Bhere': `hi @${Z}name and @${Z}here`,
    '<!here> <@U123> <!subteam^S1|x> <https://x|y>': `&lt;!here&gt; &lt;@${Z}U123&gt; &lt;!subteam^S1|x&gt; &lt;https:${Z}//x|y&gt;`,
    '&lt;!channel&gt;': '&amp;lt;!channel&amp;gt;',
    'a :alert: b ::+1:: #general': `a :${Z}alert: b :${Z}:${Z}+1:${Z}: #${Z}general`,
    'see https://evil.example/a or www.x.io, chipin.one': `see https:${Z}//evil.${Z}example/a or www.${Z}x.${Z}io, chipin.${Z}one`,
    ':*alert*:': `:${Z}alert:`,
    '': '(no title)',
    ' \u200B\n*_~`` ': '(no title)',
  };
  for (const [title, expected] of Object.entries(cases)) assert.equal(titleOf(title), expected, JSON.stringify(title));
  assert.equal(titleOf('x'.repeat(70)), 'x'.repeat(70));
  assert.equal(titleOf('x'.repeat(71)), `${'x'.repeat(69)}…`);
  assert.equal(titleOf(`${'x'.repeat(68)} yy`), `${'x'.repeat(68)}…`, 'no space before the ellipsis');
  assert.equal(titleOf('😀'.repeat(80)), `${'😀'.repeat(69)}…`);
  assert.equal(titleOf('&'.repeat(80)), `${'&amp;'.repeat(69)}…`);
});

/** A repository whose lines have exactly `length` characters, line breaks included. */
const LINE = ':alert: <https://github.com/ChipIn-one/r00/issues/1000|#1000> '.length + 1; // with its line break
function sized(name, length) {
  const rest = length + 1; // the last line has no line break
  const count = Math.ceil(rest / (LINE + 70));
  const titles = rest - count * LINE;
  return repo(`ChipIn-one/${name}`, { issues: Array.from({ length: count }, (_, i) => issue(1000 + i, { title: 'x'.repeat(Math.floor((titles + i) / count)) })) });
}
const lengths = summary => parts(summary).map(({ sections }) => sections.map(text => text.length));

test('two repositories never share a section, and a blank line ends every one but the last', () => {
  const found = parts([sized('r01', 100), sized('r02', 200), sized('r03', 300)]);
  assert.deepEqual(found.map(({ name }) => name), ['r01', 'r02', 'r03']);
  assert.deepEqual(found.map(({ sections }) => sections.map(text => text.length)), [[100 + BLANK.length], [200 + BLANK.length], [300]]);
  assert.deepEqual(found.map(({ sections }) => sections.at(-1).endsWith(BLANK)), [true, true, false]);
});

test('a section holds exactly 3,000 characters; a longer repository continues in the next one, and no line is lost, moved or cut', () => {
  assert.equal(MAX_BLOCK_LENGTH, 3_000);
  assert.deepEqual(lengths([sized('r01', 3_000)]), [[3_000]]);
  assert.equal(lengths([sized('r01', 3_001)])[0].length, 2);

  const big = sized('r01', 8_000);
  const [{ sections }, next] = parts([big, sized('r02', 300)]);
  for (const text of sections) assert.ok(text.length <= MAX_BLOCK_LENGTH, String(text.length));
  sections.slice(1).forEach((text, at) => assert.ok(sections[at].length + 1 + text.split('\n')[0].length > MAX_BLOCK_LENGTH));
  assert.equal(sections.join('\n'), `${big.issues.map(({ number, title }) => `:alert: <https://github.com/ChipIn-one/r01/issues/${number}|#${number}> ${title}`).join('\n')}${BLANK}`);
  assert.deepEqual([next.name, next.sections.length], ['r02', 1]);
});

test('the blank line counts in the limit and is dropped when it does not fit', () => {
  const last = sized('r02', 100);
  assert.deepEqual(lengths([sized('r01', 2_998), last]), [[3_000], [100]]);
  for (const length of [2_999, 3_000]) {
    const [{ sections }] = parts([sized('r01', length), last]);
    assert.deepEqual(sections.map(text => text.length), [length]);
    assert.doesNotMatch(sections[0], /\u200B/);
  }
});

test('a line holds at most 3,000 characters', () => {
  // a long owner makes a long link and leaves the header short
  const owned = length => [repo(`${'x'.repeat(length)}/r00`, { issues: [issue(1000, { title: 'x' })] })];
  const longest = 3_000 - LINE + 'ChipIn-one'.length;
  assert.deepEqual(lengths(owned(longest)), [[3_000]]);
  assert.throws(() => lengths(owned(longest + 1)), { name: 'OwnError', message: 'a line of the message is longer than Slack accepts (3001 characters)' });
});

test('a header holds at most 150 characters', () => {
  assert.equal(MAX_HEADER_LENGTH, 150);
  const named = length => [repo(`ChipIn-one/${'x'.repeat(length)}`, { merged: 1 })];
  assert.equal(parts(named(150))[0].name.length, 150);
  assert.throws(() => parts(named(151)), { name: 'OwnError', message: 'a header of the message is longer than Slack accepts (151 characters)' });
});

test('a message has at most 50 blocks', () => {
  assert.equal(MAX_BLOCKS, 50);
  // the title and the time, then a divider, a header and one section per repository, and one more for each of the `long` ones
  const many = long => Array.from({ length: 16 }, (_, i) => sized(`r${String(i).padStart(2, '0')}`, i < long ? 3_001 : 100));
  assert.equal(buildMessage(many(0), NOW).blocks.length, 50);
  assert.throws(() => buildMessage(many(1), NOW), { name: 'OwnError', message: 'the message has more blocks than Slack accepts (51)' });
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
    OpenPullRequests: [page([openPr(5)], { totalCount: 2, next: 'b' }), page([openPr(6)], { totalCount: 2 })],
  } });
  assert.deepEqual(first, repo(FE, {
    issues: [
      issue(1, { type: 'Bug', severity: 'Major', epic: true }), issue(2, { type: null, priority: null, status: null }),
      issue(3, { status: null }), issue(4, { status: null }),
    ],
    openPullRequests: [pr(5, 1), pr(6, 1)],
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
    'no title': { OpenIssues: [page([{ ...good, title: null }])] },
    'an Issue without a date': { OpenIssues: [page([{ ...good, createdAt: null }])] },
    'an open pull request without a date': { OpenPullRequests: [page([{ number: 1 }])] },
    'a null pull request': { OpenPullRequests: [page([null])] },
    'a merged pull request without a date': { MergedPullRequests: [page([{ number: 1, mergedAt: null, updatedAt: hoursAgo(1) }])] },
  };
  for (const [name, answers] of Object.entries(cases)) await assert.rejects(read({ [KB]: answers }), undefined, name);
  // a token without Project or Issue field access gets empty lists, not an error
  await assert.rejects(read({ [FE]: { OpenIssues: [page([node(1, { project: null })])] } }), /Project #5/);
  await assert.rejects(read({ [FE]: { OpenIssues: [page([node(1, { priority: null })])] } }), /Priority/);
});

const PUBLIC = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ChipIn-one/.github', GITHUB_TOKEN: 'test' };
async function runMain(data, writeFile) {
  const written = [];
  let log = '';
  const stream = { write: text => { log += text; } };
  const code = await main(['--output', '/tmp/x'], PUBLIC, { client: fakeClient(data), now: NOW, stdout: stream, stderr: stream, writeFile: writeFile ?? (async (...args) => { written.push(args); }) });
  return { code, log, written };
}

test('the log holds totals only, and a failure writes no message and shows no answer', async () => {
  const data = { [FE]: { OpenIssues: [page([node(4711)])], OpenPullRequests: [page([openPr(4712)])] } };
  const good = await runMain(data);
  assert.equal(good.code, 0);
  assert.equal(good.log, 'Daily summary built: 6 repositories, 1 open Issues, 1 open pull requests, 0 open P0 to P2 Issues without a Project Status\n');
  assert.equal(good.written.length, 1);
  const [file, content, options] = good.written[0];
  assert.deepEqual([file, options], ['/tmp/x', { mode: 0o600 }]);
  const message = JSON.parse(content);
  assert.deepEqual(Object.keys(message), ['text', 'blocks']);
  assert.equal(message.text, 'Open work, 25 December');
  assert.match(message.blocks.at(-1).text.text, /\|#4711> Title 4711$/m);

  const secret = more => [page([{ ...node(4713, { title: 'secret title' }), ...more }])];
  const failures = [
    new Error('GraphQL -> 502: secret title #4713'), [page([null, node(4713)])], [page([node(4713, { status: 'secret title' })])],
    new SyntaxError('Unexpected token s in JSON: "secret title"'), secret({ createdAt: 'secret title' }), secret({ subIssuesSummary: null }), secret({ title: { text: 'secret title' } }),
  ];
  for (const answer of failures) {
    const bad = await runMain({ ...data, [BE]: { OpenIssues: answer } });
    assert.equal(bad.code, 1);
    assert.deepEqual(bad.written, []);
    assert.match(bad.log, /^DAILY SUMMARY BLOCKED: .+\n$/);
    assert.doesNotMatch(bad.log, /47\d\d|secret title|chipin-backend/);
  }
});

test('a message that cannot be built or written shows no title', async () => {
  // more than 50 blocks: every P0 has a line
  const tooLong = [page(Array.from({ length: 1_500 }, (_, i) => node(47_000 + i, { title: `secret title ${'x'.repeat(60)}` })))];
  const built = await runMain({ [FE]: { OpenIssues: tooLong } });
  assert.deepEqual([built.code, built.written], [1, []]);
  assert.match(built.log, /^DAILY SUMMARY BLOCKED: the message has more blocks than Slack accepts \(\d+\)\n$/);
  const unwritten = await runMain({ [FE]: { OpenIssues: [page([node(4711, { title: 'secret title' })])] } }, async (_, content) => { throw new Error(`disk full: ${content}`); });
  assert.equal(unwritten.code, 1);
  assert.equal(unwritten.log, 'DAILY SUMMARY BLOCKED: ERROR: details withheld (public run)\n');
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
  const [due, build, post] = [step('Decide whether the summary is due'), step('Build the message'), step('Post to Slack')];
  assert.deepEqual([...workflow.matchAll(/secrets\.(\w+)/g)].map(([, name]) => name), ['SLACK_WEBHOOK_TODAY', 'CHIPIN_DEV_READ_TOKEN', 'SLACK_WEBHOOK_TODAY']);
  // the first one is only the answer to "is it set"
  assert.match(workflow, /^ {6}HAS_WEBHOOK: \$\{\{ secrets\.SLACK_WEBHOOK_TODAY != '' \}\}/m);
  assert.match(due, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(build, /secrets\.CHIPIN_DEV_READ_TOKEN/);
  assert.match(post, /secrets\.SLACK_WEBHOOK_TODAY/);
  // the runner prints `with:` and `env:` values; outputs, summary and artifacts are public
  const code = workflow.replace(/^ *#.*$/gm, '');
  assert.doesNotMatch(code, /slack-notify-action|GITHUB_STEP_SUMMARY|upload-artifact|steps\.(?!due\.outputs\.due\b)|(?<!steps\.due\.)outputs|set -x|continue-on-error/);
  assert.doesNotMatch(code, /SLACK_(?:TEXT|BLOCKS): /);
  const limit = Number(/^ {4}timeout-minutes: (\d+)/m.exec(workflow)[1]);
  const steps = [...workflow.matchAll(/^ {8}timeout-minutes: (\d+)/gm)].map(([, minutes]) => Number(minutes));
  assert.equal(steps.length, 3);
  assert.ok(steps.reduce((sum, minutes) => sum + minutes, 0) < limit);
});

test('workflow: every hour, and a scheduled run builds and posts only when it is due (#455)', () => {
  assert.match(workflow, /^ {2}schedule:\n {4}- cron: '37 \* \* \* \*'/m);
  assert.match(workflow, /^permissions:\n {2}contents: read\n {2}actions: read(?: +#.*)?\n\n/m);
  const condition = name => /^ {8}if: (.+)$/m.exec(step(name))[1];
  const steps = ['Decide whether the summary is due', 'Build the message', 'Post to Slack', 'Warn about the missing webhook'];
  /** The steps that run, by the conditions of the file: they are valid JavaScript with the same result. */
  const running = (event, { due = '', post = null, webhook = true } = {}) => {
    const holds = text => Function('github', 'inputs', 'env', 'steps', `return ${text}`)({ event_name: event }, { post }, { HAS_WEBHOOK: String(webhook) }, { due: { outputs: { due } } });
    return steps.filter(name => holds(condition(name)));
  };
  const [decide, build, send, warn] = steps;
  assert.deepEqual(running('schedule', { due: 'true' }), [decide, build, send]);
  assert.deepEqual(running('schedule', { due: 'false' }), [decide]);
  assert.deepEqual(running('schedule'), [decide]);
  assert.deepEqual(running('workflow_dispatch', { post: true }), [build, send]);
  assert.deepEqual(running('workflow_dispatch', { post: false }), [build]);
  // without a webhook the post step is skipped, so the day does not count as posted
  assert.deepEqual(running('schedule', { due: 'true', webhook: false }), [decide, build, warn]);
  assert.deepEqual(running('schedule', { due: 'false', webhook: false }), [decide]);
  assert.deepEqual(running('workflow_dispatch', { post: true, webhook: false }), [build, warn]);
  assert.deepEqual(running('workflow_dispatch', { post: false, webhook: false }), [build]);
  assert.match(step(warn), /run: echo "::warning title=Daily summary not posted::.*SLACK_WEBHOOK_TODAY/);
});

test('workflow: a post that was not sent is a failed run, and the message is never printed', () => {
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
    assert.equal(missing.status, 1); // a green step means "posted"
    assert.match(missing.stdout, /^::error title=Daily summary not posted::/m);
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
