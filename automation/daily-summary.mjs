// Daily summary of the open work of every active repository for Slack #day-summary (.github#439).
//
//   GITHUB_TOKEN=... node automation/daily-summary.mjs --output <file>
//
// Reads GitHub only and writes the message (JSON with `text` and `blocks`) to a file; .github/workflows/daily-summary.yml
// posts it. The script keeps no state between runs. It is all or nothing: a failed or incomplete read ends with exit
// code 1 and no file.
// The run is public and most repositories are private, so the log holds totals only, never the message, an Issue number
// or an API answer.
import { writeFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { GitHubClient } from './github-metadata.mjs';
import { OwnError, visibleErrorText } from './public-output.mjs';
import { loadRegistry } from './registry.mjs';
import { escapeMrkdwn } from './slack-notify.mjs';

const SHARED = 'ChipIn-one/.github';
const HEADINGS = {
  'ChipIn-one/chipin-frontend': 'Frontend',
  'ChipIn-one/chipin-backend': 'Backend',
  'ChipIn-one/chipin-android': 'Android',
  'ChipIn-one/chipin-ios': 'iOS',
  'ChipIn-one/chipin-knowledge-base': 'Knowledge base',
  'ChipIn-one/.github': '.github',
};
const TYPE_ORDER = ['Bug', 'Feature', 'Task']; // then any other type by name
const NO_TYPE = 'No type';
const SEVERITY_ORDER = ['Critical', 'Major', 'Minor']; // then none
const WAITING = ['Todo', 'Backlog'];
const MAX_PER_LINE = 10;
const MAX_P2 = 5;
const DAY_MS = 86_400_000;
const SUMMARY_PRIORITIES = ['P0', 'P1', 'P2'];
/** Slack refuses a longer section text and a message with more blocks, so the build fails first with a clear reason. */
export const MAX_BLOCK_LENGTH = 3_000;
export const MAX_BLOCKS = 50;

const heading = repository => HEADINGS[repository] ?? repository.split('/')[1];

/** Repositories of the summary, in registry order. `admission: off` marks a repository that takes no work (archived). */
export const summaryRepositories = (registry = loadRegistry()) => registry.repositories
  .filter(profile => profile.capabilities.admission !== 'off').map(profile => profile.repository);

// --- reading

const QUERIES = {
  // cursor pages in creation order: an Issue opened or closed during the read cannot hide another one
  OpenIssues: `query OpenIssues($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
    issues(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{
      number issueType{name} subIssuesSummary{total}
      issueFieldValues(first:10){totalCount nodes{... on IssueFieldSingleSelectValue{name field{... on IssueFieldSingleSelect{name}}}}}
      projectItems(first:10){totalCount nodes{isArchived project{number} fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}}`,
  OpenPullRequests: `query OpenPullRequests($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{number}}}}`,
  MergedPullRequests: `query MergedPullRequests($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
    pullRequests(states:MERGED,first:50,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){totalCount pageInfo{hasNextPage endCursor} nodes{number mergedAt updatedAt}}}}`,
};

/** All nodes of a list, or those before the first one for which `past` is true. Throws when anything is missing. */
async function readList(client, repository, kind, past = () => false) {
  const incomplete = () => new OwnError(`${heading(repository)}: the answer to ${kind} is incomplete`);
  const [owner, name] = repository.split('/');
  const rows = [];
  for (let after = null; ;) {
    const data = await client.graphql(QUERIES[kind], { owner, name, after });
    const list = data?.repository?.[kind === 'OpenIssues' ? 'issues' : 'pullRequests'];
    if (!list?.pageInfo || !Array.isArray(list.nodes) || !Number.isInteger(list.totalCount)) throw incomplete();
    for (const node of list.nodes) {
      if (!Number.isInteger(node?.number)) throw incomplete();
      if (past(node)) return rows;
      rows.push(node);
    }
    if (!list.pageInfo.hasNextPage) {
      // the total of the last page, so an Issue closed during the read is not a gap
      if (rows.length < list.totalCount) throw incomplete();
      return rows;
    }
    if (!list.pageInfo.endCursor || list.pageInfo.endCursor === after) throw incomplete();
    after = list.pageInfo.endCursor;
  }
}

/** The nodes of a nested list that was read completely. */
function nested(list, incomplete) {
  if (!Array.isArray(list?.nodes) || list.nodes.some(node => !node) || list.totalCount !== list.nodes.length) throw incomplete();
  return list.nodes;
}

function issueRow(node, repository, registry) {
  const incomplete = () => new OwnError(`${heading(repository)}: an open Issue is incomplete`);
  if (!Number.isInteger(node.subIssuesSummary?.total)) throw incomplete();
  const values = nested(node.issueFieldValues, incomplete);
  const field = name => values.find(value => value.field?.name === name)?.name ?? null;
  const items = nested(node.projectItems, incomplete);
  if (items.some(item => !Number.isInteger(item.project?.number))) throw incomplete();
  const item = items.find(({ project, isArchived }) => project.number === registry.project.number && !isArchived);
  const status = item?.fieldValueByName?.name ?? null;
  // a renamed option would silently empty a line
  if (status !== null && !registry.project.statuses.includes(status)) throw new OwnError(`${heading(repository)}: an open Issue has a Status that workflow-registry.yaml does not name`);
  return { number: node.number, type: node.issueType?.name ?? null, priority: field('Priority'), severity: field('Severity'), status, epic: node.subIssuesSummary.total > 0 };
}

/**
 * Pull requests merged in the last 24 hours. The list is ordered by the last update, newest first. A merge is an update,
 * so `updatedAt` is never before `mergedAt`: from the first pull request last updated before the window on, none was
 * merged inside it, and the read stops there. An old one with a new comment comes first and is not counted.
 */
async function countMerged(client, repository, now) {
  const since = now - DAY_MS;
  const rows = await readList(client, repository, 'MergedPullRequests', ({ mergedAt, updatedAt }) => {
    if (!Number.isFinite(Date.parse(mergedAt ?? '')) || !Number.isFinite(Date.parse(updatedAt ?? ''))) throw new OwnError(`${heading(repository)}: a merged pull request has no date`);
    return Date.parse(updatedAt) < since;
  });
  return new Set(rows.filter(({ mergedAt }) => Date.parse(mergedAt) >= since).map(({ number }) => number)).size;
}

/** The open work of every repository of the summary. Any failed or incomplete read throws. */
export async function readSummary({ client, registry = loadRegistry(), now = Date.now() }) {
  const summary = [];
  for (const repository of summaryRepositories(registry)) {
    summary.push({
      repository,
      issues: (await readList(client, repository, 'OpenIssues')).map(node => issueRow(node, repository, registry)),
      openPullRequests: (await readList(client, repository, 'OpenPullRequests')).map(({ number }) => number),
      merged: await countMerged(client, repository, now),
    });
  }
  // Without access to the Project or to the Issue fields GitHub returns empty lists and no error.
  const issues = summary.flatMap(entry => entry.issues);
  if (issues.length && !issues.some(({ status }) => status)) throw new OwnError(`no open Issue has a Status in Project #${registry.project.number}: the token cannot read it`);
  if (issues.length && !issues.some(({ priority }) => priority)) throw new OwnError('no open Issue has a Priority: the token cannot read Issue fields');
  return summary;
}

// --- message

const rank = (order, value) => (order.includes(value) ? order.indexOf(value) : order.length);
// one plain word group: no line break and no mrkdwn marker that would end the bold label
const typeName = type => String(type ?? '').replace(/[\s*_~`]+/gu, ' ').trim() || NO_TYPE;
const byType = (a, b) => rank(TYPE_ORDER, a) - rank(TYPE_ORDER, b) || (a < b ? -1 : 1);
const urgency = issue => (issue.type === 'Bug' ? rank(SEVERITY_ORDER, issue.severity) : SEVERITY_ORDER.length + 1);
const byUrgency = (a, b) => urgency(a) - urgency(b) || a.number - b.number;

/** `*Label (n):* #1 #2 +N more` with linked numbers, or nothing. */
function line(label, numbers, repository, { limit = MAX_PER_LINE, path = 'issues' } = {}) {
  if (!numbers.length) return [];
  const shown = numbers.slice(0, limit).map(number => `<https://github.com/${escapeMrkdwn(repository)}/${path}/${number}|#${number}>`);
  if (numbers.length > limit) shown.push(`+${numbers.length - limit} more`);
  return [`*${escapeMrkdwn(label)} (${numbers.length}):* ${shown.join(' ')}`];
}

/** The lines of one repository with its heading, or nothing. */
function repositoryLines({ repository, issues, openPullRequests, merged }) {
  const issueLine = (label, rows, options) => line(label, [...rows].sort(byUrgency).map(({ number }) => number), repository, options);
  const waiting = priority => issues.filter(issue => issue.priority === priority && WAITING.includes(issue.status) && !issue.epic);
  const typeLines = priority => {
    const groups = Map.groupBy(waiting(priority), ({ type }) => typeName(type));
    return [...groups.keys()].sort(byType).flatMap(type => issueLine(`${priority} ${type}`, groups.get(type)));
  };
  const withStatus = status => issues.filter(issue => issue.status === status);
  const lines = [
    ...typeLines('P0'),
    ...typeLines('P1'),
    ...issueLine('P2', waiting('P2'), { limit: MAX_P2 }),
    ...issueLine('In progress', withStatus('In Progress')),
    ...line('Open PRs', [...openPullRequests].sort((a, b) => a - b), repository, { path: 'pull' }),
    ...issueLine('Awaiting release', withStatus('Awaiting release')),
    ...(merged > 0 ? [`*Merged 24h:* ${merged}`] : []),
  ];
  return lines.length ? [`*${escapeMrkdwn(heading(repository))}*`, ...lines] : [];
}

/** Joins lines to section texts within the limit; a line is never split. */
function sectionTexts(lines) {
  const texts = [];
  for (const next of lines) {
    if (next.length > MAX_BLOCK_LENGTH) throw new OwnError(`a line of the message is longer than Slack accepts (${next.length} characters)`);
    const joined = texts.length ? `${texts.at(-1)}\n${next}` : next;
    if (texts.length && joined.length <= MAX_BLOCK_LENGTH) texts[texts.length - 1] = joined;
    else texts.push(next);
  }
  return texts;
}

/** The Slack message for the result of readSummary: `blocks` is the message, `text` the short text of a notification. */
export function buildMessage(summary, now = Date.now()) {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'Asia/Ho_Chi_Minh' }).format(now); // +07
  const title = `Open work, ${date}`;
  const sections = summary.flatMap(entry => sectionTexts(repositoryLines(entry)));
  const blocks = [`:spiral_calendar_pad: *${title}*`, ...(sections.length ? sections : ['No open work.'])]
    // expand: Slack shows the whole section and does not fold it behind "see more"
    .map(text => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text } }));
  if (blocks.length > MAX_BLOCKS) throw new OwnError(`the message has more blocks than Slack accepts (${blocks.length})`);
  return { text: title, blocks };
}

/** Returns the exit code. */
export async function main(argv = process.argv.slice(2), env = process.env, { client, now = Date.now(), stdout = process.stdout, stderr = process.stderr, writeFile: write = writeFile } = {}) {
  try {
    if (argv.length !== 2 || argv[0] !== '--output' || !argv[1]) throw new OwnError('usage: daily-summary.mjs --output <file>');
    if (!client && !env.GITHUB_TOKEN) throw new OwnError('GITHUB_TOKEN is not set');
    const summary = await readSummary({ client: client ?? new GitHubClient(env.GITHUB_TOKEN), now });
    await write(argv[1], JSON.stringify(buildMessage(summary, now)), { mode: 0o600 });
    const total = key => summary.reduce((sum, entry) => sum + entry[key].length, 0);
    // the message leaves these out, so the log is the only place that shows them
    const noStatus = summary.flatMap(entry => entry.issues).filter(({ priority, status }) => SUMMARY_PRIORITIES.includes(priority) && !status).length;
    stdout.write(`Daily summary built: ${summary.length} repositories, ${total('issues')} open Issues, ${total('openPullRequests')} open pull requests, ${noStatus} open P0 to P2 Issues without a Project Status\n`);
    return 0;
  } catch (error) {
    stderr.write(`DAILY SUMMARY BLOCKED: ${visibleErrorText(error, SHARED, { env })}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
