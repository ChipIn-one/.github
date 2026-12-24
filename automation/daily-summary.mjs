// Daily summary of the open work of every active repository for Slack #day-summary (.github#439, look: #445, #448).
//
//   GITHUB_TOKEN=... node automation/daily-summary.mjs --output <file>
//
// Reads GitHub only and writes the message (JSON with `text` and `blocks`) to a file; .github/workflows/daily-summary.yml
// posts it. The script keeps no state between runs. It is all or nothing: a failed or incomplete read ends with exit
// code 1 and no file.
// The run is public and most repositories are private, so the log holds totals only, never the message, a title,
// an Issue number or an API answer.
import { writeFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { GitHubClient } from './github-metadata.mjs';
import { OwnError, visibleErrorText } from './public-output.mjs';
import { loadRegistry } from './registry.mjs';
import { escapeMrkdwn } from './slack-notify.mjs';

const SHARED = 'ChipIn-one/.github';
// the order of the message; any other repository follows by its short name, without an emoji
const HEADINGS = {
  'ChipIn-one/chipin-frontend': ['Frontend', '🎨'],
  'ChipIn-one/chipin-backend': ['Backend', '⚙️'],
  'ChipIn-one/chipin-ios': ['iOS', '🍏'],
  'ChipIn-one/chipin-android': ['Android', '🤖'],
  'ChipIn-one/chipin-knowledge-base': ['Knowledge base', '📚'],
  'ChipIn-one/.github': ['.github', '🛠️'],
};
const TYPE_ORDER = ['Bug', 'Feature', 'Task']; // then any other type and none
const SEVERITY_ORDER = ['Critical', 'Major', 'Minor']; // then none
const WAITING = ['Todo', 'Backlog'];
const MAX_P1 = 3;
const MAX_STUCK = 5;
const MAX_TITLE = 70;
const DAY_MS = 86_400_000;
const STUCK_MS = 7 * DAY_MS;
const SUMMARY_PRIORITIES = ['P0', 'P1', 'P2'];
/** Slack refuses a longer section or header text and a message with more blocks, so the build fails first with a clear reason. */
export const MAX_BLOCK_LENGTH = 3_000;
export const MAX_HEADER_LENGTH = 150;
export const MAX_BLOCKS = 50;

const shortName = repository => repository.split('/')[1];
const heading = repository => HEADINGS[repository]?.[0] ?? shortName(repository);

/** Repositories of the summary, in registry order. `admission: off` marks a repository that takes no work. */
export const summaryRepositories = (registry = loadRegistry()) => registry.repositories
  .filter(profile => profile.capabilities.admission !== 'off').map(profile => profile.repository);

// --- reading

const QUERIES = {
  // cursor pages in creation order: an Issue opened or closed during the read cannot hide another one
  OpenIssues: `query OpenIssues($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
    issues(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{
      number title createdAt issueType{name} subIssuesSummary{total}
      issueFieldValues(first:10){totalCount nodes{... on IssueFieldSingleSelectValue{name field{... on IssueFieldSingleSelect{name}}}}}
      projectItems(first:10){totalCount nodes{isArchived project{number} fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}}`,
  OpenPullRequests: `query OpenPullRequests($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{number createdAt}}}}`,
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

/** A creation date in milliseconds. */
function created(value, incomplete) {
  const time = Date.parse(value ?? '');
  if (!Number.isFinite(time)) throw incomplete();
  return time;
}

function issueRow(node, repository, registry) {
  const incomplete = () => new OwnError(`${heading(repository)}: an open Issue is incomplete`);
  if (typeof node.title !== 'string' || !Number.isInteger(node.subIssuesSummary?.total)) throw incomplete();
  const values = nested(node.issueFieldValues, incomplete);
  const field = name => values.find(value => value.field?.name === name)?.name ?? null;
  const items = nested(node.projectItems, incomplete);
  if (items.some(item => !Number.isInteger(item.project?.number))) throw incomplete();
  const item = items.find(({ project, isArchived }) => project.number === registry.project.number && !isArchived);
  const status = item?.fieldValueByName?.name ?? null;
  // a renamed option would silently empty a line
  if (status !== null && !registry.project.statuses.includes(status)) throw new OwnError(`${heading(repository)}: an open Issue has a Status that workflow-registry.yaml does not name`);
  return { number: node.number, title: node.title, createdAt: created(node.createdAt, incomplete), type: node.issueType?.name ?? null, priority: field('Priority'), severity: field('Severity'), status, epic: node.subIssuesSummary.total > 0 };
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
      openPullRequests: (await readList(client, repository, 'OpenPullRequests'))
        .map(({ number, createdAt }) => ({ number, createdAt: created(createdAt, () => new OwnError(`${heading(repository)}: an open pull request has no date`)) })),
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
const byAge = (a, b) => a.createdAt - b.createdAt || a.number - b.number;
const byUrgency = (a, b) => rank(TYPE_ORDER, a.type) - rank(TYPE_ORDER, b.type)
  || (a.type === 'Bug' ? rank(SEVERITY_ORDER, a.severity) - rank(SEVERITY_ORDER, b.severity) : 0) || byAge(a, b);
const P1_EMOJI = { Bug: ':gachi-bass:', Feature: '✨' }; // 🔧 for a Task and any other type

/** A title is external text: one line without markup, at most 70 code points, where Slack finds no mention, emoji or URL. */
function titleText(title) {
  const clean = title.replace(/[\p{Cc}\s]+/gu, ' ').replace(/[\p{Cf}\p{Cs}]/gu, '') // Cf: bidirectional and zero-width, Cs: lone surrogates
    .replace(/[*~`]/g, '').replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '') // `_` inside a name is not a marker
    .replace(/ +/g, ' ').trim()
    .replace(/^(?:>+ ?|[-+•◦–—] |\d+[.)] )+/u, '').trim();
  const points = [...clean];
  const short = points.length > MAX_TITLE ? `${points.slice(0, MAX_TITLE - 1).join('').trimEnd()}…` : clean;
  // a zero-width space ends what Slack would turn into a mention, channel, emoji or link; the text looks the same
  return escapeMrkdwn(short.replace(/[@#:.](?=\S)/gu, '$&\u200B')) || '(no title)';
}

// --- links

const PROJECT_URL = 'https://github.com/orgs/ChipIn-one/projects/5/views/1'; // the view "All", which has no filter of its own
const link = (url, text) => `<${escapeMrkdwn(url)}|${text}>`;
const searchUrl = (repository, query) => `https://github.com/${repository}/pulls?q=${encodeURIComponent(query)}`;
// search does not know the Status, a Project filter does
const projectUrl = (repository, filter) => `${PROJECT_URL}?filterQuery=${encodeURIComponent(`repo:${repository} is:issue is:open ${filter}`)}`;
const NOT_STARTED = `status:${WAITING.join(',')} no:sub-issues-progress`;
/** GitHub dates have whole seconds, so `>=` and `<` give the same result for the next whole second. */
const timestamp = time => new Date(Math.ceil(time / 1_000) * 1_000).toISOString().replace('.000Z', 'Z');

/** The lines of one repository, or nothing. */
function repositoryLines({ repository, issues, openPullRequests, merged }, now) {
  const reference = (number, path = 'issues') => link(`https://github.com/${repository}/${path}/${number}`, `#${number}`);
  const count = (emoji, rows, text, url) => (rows > 0 ? [`${emoji} ${link(url, `${rows} ${text}`)}`] : []);
  const filtered = (emoji, rows, text, filter) => count(emoji, rows.length, text, projectUrl(repository, filter));
  const titled = (emoji, issue) => `${emoji} ${reference(issue.number)} ${titleText(issue.title)}`;

  const waiting = issues.filter(({ status, epic }) => WAITING.includes(status) && !epic);
  const priority = name => waiting.filter(issue => issue.priority === name).sort(byUrgency);
  const withStatus = status => issues.filter(issue => issue.status === status);
  const p1 = priority('P1');
  const minor = waiting.filter(({ type, severity }) => type === 'Bug' && severity === 'Minor');

  const stuck = openPullRequests.filter(({ createdAt }) => createdAt < now - STUCK_MS).sort(byAge);
  const stuckUrl = searchUrl(repository, `is:pr is:open created:<${timestamp(now - STUCK_MS)}`);
  const stuckNumbers = stuck.slice(0, MAX_STUCK).map(({ number }) => reference(number, 'pull'));
  if (stuck.length > MAX_STUCK) stuckNumbers.push(link(stuckUrl, `+${stuck.length - MAX_STUCK}`));

  const pullRequests = [
    ...count(':dumaju:', openPullRequests.length, openPullRequests.length === 1 ? 'PR' : 'PRs', searchUrl(repository, 'is:pr is:open')),
    ...count(':rage-face:', stuck.length, 'stuck over a week', stuckUrl).map(text => `${text}: ${stuckNumbers.join(' ')}`),
  ];
  const counts = [
    ...filtered(':idinahuipon:', priority('P2'), 'P2', `priority:P2 ${NOT_STARTED}`),
    ...filtered('🚧', withStatus('In Progress'), 'in progress', 'status:"In Progress"'),
    ...filtered(':trol-facel:', withStatus('Awaiting release'), 'awaiting release', 'status:"Awaiting release"'),
    ...count(':amaze-gachi:', merged, 'merged', searchUrl(repository, `is:pr is:merged merged:>=${timestamp(now - DAY_MS)}`)),
    ...filtered(':vsem-pohui:', minor, minor.length === 1 ? 'minor bug' : 'minor bugs', `type:Bug severity:Minor ${NOT_STARTED}`),
  ];
  return [
    ...priority('P0').map(issue => titled(':alert:', issue)),
    ...p1.slice(0, MAX_P1).map(issue => titled(P1_EMOJI[issue.type] ?? '🔧', issue)),
    ...filtered('➕', p1.slice(MAX_P1), 'more P1', `priority:P1 ${NOT_STARTED}`),
    ...[pullRequests, counts].filter(parts => parts.length).map(parts => parts.join(' · ')),
  ];
}

// Slack trims ordinary whitespace at the end of a section; a line with a zero-width space stays and adds room above the divider
const BLANK_LINE = '\n\u200B';

/** Joins the lines of one repository to section texts within the limit. A line is never split. */
function sectionTexts(lines) {
  const texts = [];
  for (const line of lines) {
    if (line.length > MAX_BLOCK_LENGTH) throw new OwnError(`a line of the message is longer than Slack accepts (${line.length} characters)`);
    const joined = texts.length ? `${texts.at(-1)}\n${line}` : line;
    if (texts.length && joined.length <= MAX_BLOCK_LENGTH) texts[texts.length - 1] = joined;
    else texts.push(line);
  }
  return texts;
}

function headerBlock(text) {
  if (text.length > MAX_HEADER_LENGTH) throw new OwnError(`a header of the message is longer than Slack accepts (${text.length} characters)`);
  return { type: 'header', text: { type: 'plain_text', text, emoji: true } };
}
// expand: Slack shows the whole section and does not fold it behind "see more"
const sectionBlock = text => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text } });

/** A divider, the name and the lines of one repository. A blank line that does not fit is dropped: it must not be a section of its own. */
function repositoryBlocks({ repository, lines }, last) {
  const texts = sectionTexts(lines);
  if (!last && texts.at(-1).length + BLANK_LINE.length <= MAX_BLOCK_LENGTH) texts[texts.length - 1] += BLANK_LINE;
  const emoji = HEADINGS[repository]?.[1];
  return [{ type: 'divider' }, headerBlock(`${emoji ? `${emoji} ` : ''}${heading(repository)}`), ...texts.map(sectionBlock)];
}

/** When the read started. Slack shows it in the time zone of the reader; the text after `|` is the fallback. */
function snapshotTime(now) {
  const format = options => new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'Asia/Ho_Chi_Minh' }).format(now); // +07
  const date = format({ day: 'numeric', month: 'long', year: 'numeric' });
  const time = format({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `<!date^${Math.floor(now / 1_000)}^As of {date} at {time}|As of ${date}, ${time} (+07)>`;
}

/** The Slack message for the result of readSummary: `blocks` is the message, `text` the short text of a notification. */
export function buildMessage(summary, now = Date.now()) {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'Asia/Ho_Chi_Minh' }).format(now); // +07
  const title = `Open work, ${date}`;
  const order = Object.keys(HEADINGS);
  const sorted = summary.toSorted((a, b) => rank(order, a.repository) - rank(order, b.repository) || (shortName(a.repository) < shortName(b.repository) ? -1 : 1));
  const shown = sorted.map(entry => ({ repository: entry.repository, lines: repositoryLines(entry, now) })).filter(({ lines }) => lines.length);
  const blocks = [
    headerBlock(`🗓️ ${title}`),
    sectionBlock(snapshotTime(now)),
    ...(shown.length ? shown.flatMap((entry, at) => repositoryBlocks(entry, at === shown.length - 1)) : [sectionBlock('No open work.')]),
  ];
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
