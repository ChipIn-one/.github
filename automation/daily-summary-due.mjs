// Decides whether a scheduled run of the daily summary posts (.github#455).
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=... GITHUB_RUN_ID=... node automation/daily-summary-due.mjs
//
// The schedule tries every hour, because GitHub starts it hours late or not at all. So the decision uses the real time:
// before 10:00 (+07) nothing is due, and after it the summary is due until one was posted on this day (+07). The record is
// the step "Post to Slack" in the runs of this workflow: it counts when it succeeded, by schedule or by hand, whatever the
// result of its run. A skipped step (message only, not due, no webhook) and a failed one do not count, and neither does a
// scheduled post that ended between 00:00 and 10:00 (+07): it was the late summary of the day before.
//
// Writes `due=true|false` to $GITHUB_OUTPUT. A failed or incomplete read ends with exit code 1 and no output.
import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { GitHubClient } from './github-metadata.mjs';
import { OwnError, visibleErrorText } from './public-output.mjs';

export const POST_STEP = 'Post to Slack';
const WORKFLOW = 'daily-summary.yml';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const OFFSET_MS = 7 * HOUR_MS; // +07 has no summer time
const DUE_HOUR = 10;
// The list filters by creation, but a run can post later: started before midnight, or run again days after. So the list goes
// back this far, and the last update of a run decides whether its jobs are read.
const LOOKBACK_DAYS = 7;
const BRANCH = 'master'; // the schedule runs only here
const PAGE_SIZE = 100;
const MAX_PAGES = 10; // GitHub lists at most 1,000 runs for a filter

/** 00:00 (+07) of the day of `now`. */
export const dayStart = now => Math.floor((now + OFFSET_MS) / DAY_MS) * DAY_MS - OFFSET_MS;

function time(value, what) {
  const parsed = Date.parse(value ?? '');
  if (!Number.isFinite(parsed)) throw new OwnError(`${what} has no date`);
  return parsed;
}

/** The runs of the workflow that were created in the last days, any event and status, newest first. */
async function readRuns(client, repository, since) {
  const runs = new Map();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = await client.request(`/repos/${repository}/actions/workflows/${WORKFLOW}/runs?created=${encodeURIComponent(`>=${new Date(since).toISOString()}`)}&per_page=${PAGE_SIZE}&page=${page}`);
    if (!Array.isArray(answer?.workflow_runs) || !Number.isInteger(answer.total_count)) throw new OwnError('the list of runs is incomplete');
    total ??= answer.total_count;
    for (const run of answer.workflow_runs) {
      if (!Number.isInteger(run?.id) || typeof run.status !== 'string' || typeof run.event !== 'string' || !run.event) throw new OwnError('a run in the list is incomplete');
      runs.set(run.id, { id: run.id, event: run.event, branch: run.head_branch, completed: run.status === 'completed', updatedAt: time(run.updated_at, 'a run in the list') });
    }
    if (answer.workflow_runs.length < PAGE_SIZE) break;
  }
  // a run that starts during the read can repeat a row, but none may be missing
  if (runs.size < total) throw new OwnError('the list of runs is incomplete');
  return [...runs.values()];
}

/** Did any attempt of this run post the summary of the day that starts at `today`? */
async function hasPosted(client, repository, { id, event, branch }, today) {
  const since = event === 'schedule' ? today + DUE_HOUR * HOUR_MS : today;
  const answer = await client.request(`/repos/${repository}/actions/runs/${id}/jobs?filter=all&per_page=${PAGE_SIZE}`);
  if (!Array.isArray(answer?.jobs) || answer.total_count !== answer.jobs.length) throw new OwnError(`the jobs of run ${id} are incomplete`);
  let posted = false;
  for (const job of answer.jobs) {
    if (!Array.isArray(job?.steps) || typeof job.status !== 'string') throw new OwnError(`a job of run ${id} is incomplete`);
    const step = job.steps.find(entry => entry?.name === POST_STEP);
    if (!step) {
      // a job that waits, or that ended early, has no such step; the workflow of another branch may have none at all
      if (job.conclusion === 'success' && !(typeof branch === 'string' && branch !== BRANCH)) throw new OwnError(`run ${id} has no step "${POST_STEP}"`);
      continue;
    }
    // GitHub can keep such a record for good; a step that a failed job never reached is no post
    if (job.status === 'completed' && (step.status === 'in_progress' || (job.conclusion === 'success' && !step.conclusion))) {
      throw new OwnError(`run ${id} ended, but its step "${POST_STEP}" has no result. If this stays, start the workflow by hand with post on`);
    }
    // runs of this workflow never overlap, so GitHub does not show the end of that step yet
    if (step.status === 'in_progress') throw new OwnError(`the result of the step "${POST_STEP}" of run ${id} is not known yet`);
    if (step.conclusion === 'success' && time(step.completed_at, `the step "${POST_STEP}" of run ${id}`) >= since) posted = true;
  }
  return posted;
}

/** Whether to post now, and the reason for the log. Any failed or incomplete read throws. */
export async function decide({ client, repository, runId, now = Date.now() }) {
  const today = dayStart(now);
  if (now < today + DUE_HOUR * HOUR_MS) return { due: false, reason: `It is before ${DUE_HOUR}:00 (+07).` };
  const runs = await readRuns(client, repository, today - LOOKBACK_DAYS * DAY_MS);
  // This run is read as well, also when it is not in the list: an earlier attempt of it can have posted. The step of the
  // present attempt has no result yet, so it does not count.
  // It comes last and the others newest first, so a post by hand is found before an older record that cannot be read.
  const others = runs.filter(({ id, completed, updatedAt }) => id !== runId && (!completed || updatedAt >= today));
  for (const run of [...others, { id: runId, event: 'schedule', branch: BRANCH }]) {
    if (await hasPosted(client, repository, run, today)) return { due: false, reason: `Run ${run.id} already posted the summary of today (+07).` };
  }
  return { due: true, reason: 'No summary was posted today (+07).' };
}

/** Returns the exit code. */
export async function main(env = process.env, { client, now = Date.now(), stdout = process.stdout, append = appendFile } = {}) {
  try {
    const repository = env.GITHUB_REPOSITORY;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new OwnError('GITHUB_REPOSITORY is not set');
    if (!/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '')) throw new OwnError('GITHUB_RUN_ID is not set');
    if (!client && !env.GITHUB_TOKEN) throw new OwnError('GITHUB_TOKEN is not set');
    const { due, reason } = await decide({ client: client ?? new GitHubClient(env.GITHUB_TOKEN), repository, runId: Number(env.GITHUB_RUN_ID), now });
    if (env.GITHUB_OUTPUT) await append(env.GITHUB_OUTPUT, `due=${due}\n`);
    stdout.write(`::notice title=Daily summary ${due ? 'due' : 'not due'}::${reason}\n`);
    return 0;
  } catch (error) {
    const text = visibleErrorText(error, env.GITHUB_REPOSITORY, { env }).replace(/\s+/g, ' ');
    stdout.write(`::error title=Daily summary not posted::Cannot tell whether the summary of today was posted. ${text}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
