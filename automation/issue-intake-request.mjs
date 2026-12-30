#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PENDING_READBACK_CODE,
  PENDING_STATUS_READBACK_CODE,
  isSupportedIntakeRepository,
  parseIssueRef,
  run as runIntake,
  validateClassification,
} from './issue-intake.mjs';
import { assertFreshReceipt, requiredOwner } from './issue-admission.mjs';
import { GitHubClient } from './github-metadata.mjs';
import { inertJson, inertText } from './inert-text.mjs';
import { ACTIONS_BOT, AGENT_ACCOUNT, accountLogin } from './known-accounts.mjs';
import { OwnError, WITHHELD, isPublicRepository, isPublishable, mayPublish, visibleErrorText, withheldError } from './public-output.mjs';

const REQUEST_SCHEMA_VERSION = 1;
const BRIDGE_SCHEMA_VERSION = 1;
const REQUEST_TITLE_PREFIX = '[issue-intake]';
const REQUEST_MARKER = 'chipin-issue-intake-request:v1';
const QUEUE_MARKER = 'chipin-issue-intake-queued:v1';
const RESULT_MARKER = 'chipin-issue-intake-result:v1';
const QUEUE_COMMENT_AUTHOR = ACTIONS_BOT;
// A request whose read-back is still pending this long after its first PENDING result is reported BLOCKED, so a permanent
// divergence reaches a human. Time, not a number of retries: how often a retry runs is up to GitHub (.github#397).
export const MAX_PENDING_MS = 3 * 60 * 60_000;
// A queued drain does not repeat a request that another drain left PENDING less than this ago. Shorter than the wait of the
// follow-up drain (10 minutes, issue-intake-drain-retry.yml), so that one always tries again.
export const PENDING_RETRY_GAP_MS = 5 * 60_000;
// Narrower than the known accounts (known-accounts.mjs): only these may request an intake.
export const TRUSTED_ACTORS = new Set(['syllik', AGENT_ACCOUNT.login, QUEUE_COMMENT_AUTHOR]);
const isTrustedRequester = (login, user, trustedActors = TRUSTED_ACTORS) => trustedActors.has(login)
  && (login !== AGENT_ACCOUNT.login || user?.id === AGENT_ACCOUNT.id);
// The author of the control Issue as the API returns it.
const isTrustedControlIssue = (issue) => isTrustedRequester(accountLogin(issue?.user), issue?.user);
const ALLOWED_REQUEST_KEYS = new Set([
  'target',
  'issueType',
  'priority',
  'severity',
  'owner',
]);

const ALLOWED_QUEUED_KEYS = new Set([
  'schemaVersion',
  'requestIssue',
  'requestIssueUrl',
  'actor',
  'triggerActor',
  'target',
  'issueType',
  'priority',
  'severity',
  'owner',
]);

function normalizeSeverity(value) {
  if (value == null || value === '' || String(value).toLowerCase() === 'none') return 'none';
  return String(value);
}

function uniqueMarkerPayload(body) {
  const text = String(body ?? '');
  const startToken = `<!-- ${REQUEST_MARKER}`;
  const starts = [];
  let offset = 0;
  while (true) {
    const index = text.indexOf(startToken, offset);
    if (index === -1) break;
    starts.push(index);
    offset = index + startToken.length;
  }
  if (starts.length !== 1) {
    throw new Error(`Expected exactly one ${REQUEST_MARKER} marker, found ${starts.length}.`);
  }
  const start = starts[0] + startToken.length;
  const end = text.indexOf('-->', start);
  if (end === -1) throw new Error('Request marker is missing closing -->.');
  const raw = text.slice(start, end).trim();
  if (!raw) throw new Error('Request marker payload is empty.');
  return raw;
}

export function parseRequestBody(body) {
  let parsed;
  try {
    parsed = JSON.parse(uniqueMarkerPayload(body));
  } catch (error) {
    throw new Error(`Invalid intake request payload: ${error.message}`);
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('Intake request payload must be a JSON object.');
  }
  const keys = Object.keys(parsed);
  const unexpected = keys.filter((key) => !ALLOWED_REQUEST_KEYS.has(key));
  if (unexpected.length) {
    throw new Error(`Unsupported intake request keys: ${unexpected.join(', ')}.`);
  }
  for (const key of ['target', 'issueType', 'priority']) {
    if (typeof parsed[key] !== 'string' || !parsed[key].trim()) {
      throw new Error(`Intake request field ${key} must be a non-empty string.`);
    }
  }
  if (parsed.owner != null && (typeof parsed.owner !== 'string' || !parsed.owner.trim())) throw new Error('Request owner must be a GitHub login.');
  if (parsed.severity != null && typeof parsed.severity !== 'string') {
    throw new Error('Intake request field severity must be a string when present.');
  }
  return {
    target: parsed.target.trim(),
    issueType: parsed.issueType.trim(),
    priority: parsed.priority.trim(),
    severity: normalizeSeverity(parsed.severity),
    ...(parsed.owner ? { owner: parsed.owner.trim() } : {}),
  };
}


function markerJson(body, marker) {
  const text = String(body ?? '');
  const token = '<!-- ' + marker;
  const start = text.indexOf(token);
  if (start === -1 || text.indexOf(token, start + token.length) !== -1) return null;
  const end = text.indexOf('-->', start + token.length);
  if (end === -1) return null;
  const raw = text.slice(start + token.length, end).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function validateQueuedRequest(config, rawRequest) {
  const blockers = [];
  const unexpected = Object.keys(rawRequest ?? {}).filter((key) => !ALLOWED_QUEUED_KEYS.has(key));
  if (unexpected.length) {
    blockers.push(`Unsupported queued intake request keys: ${unexpected.join(', ')}.`);
  }
  const request = {
    target: typeof rawRequest?.target === 'string' ? rawRequest.target.trim() : '',
    issueType: typeof rawRequest?.issueType === 'string' ? rawRequest.issueType.trim() : '',
    priority: typeof rawRequest?.priority === 'string' ? rawRequest.priority.trim() : '',
    severity: normalizeSeverity(rawRequest?.severity),
    ...(rawRequest?.owner ? { owner: rawRequest.owner } : {}),
  };

  try {
    const target = parseIssueRef(request.target);
    if (!isSupportedIntakeRepository(target.repository)) {
      blockers.push('Target repository is outside canonical ChipIn intake scope: ' + target.repository + '.');
    }
    try { requiredOwner(target.repository, request.owner ?? null); }
    catch (error) { blockers.push(error.message); }
  } catch (error) {
    blockers.push(error.message);
  }

  const checked = validateClassification(config, request);
  blockers.push(...checked.blockers);
  return {
    valid: blockers.length === 0,
    blockers,
    request: {
      ...request,
      severity: checked.classification.severity ?? 'none',
    },
  };
}

export function renderQueueComment(request) {
  const payload = {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    requestIssue: request.requestIssue,
    requestIssueUrl: request.requestIssueUrl ?? null,
    actor: request.actor ?? null,
    triggerActor: request.triggerActor ?? null,
    target: request.target,
    issueType: request.issueType,
    priority: request.priority,
    severity: request.severity ?? 'none',
    ...(request.owner ? { owner: request.owner } : {}),
  };
  return [
    '<!-- ' + QUEUE_MARKER,
    inertJson(payload),
    '-->',
    '### Canonical issue intake',
    '',
    '- Outcome: **QUEUED**',
    '- Target: ' + inertText(payload.target),
    '',
    'This validated request is durably queued. Canonical writes are performed only by the shared serialized intake drain.',
    '',
  ].join('\n');
}

export function parseQueueComment(body) {
  const parsed = markerJson(body, QUEUE_MARKER);
  if (!parsed || parsed.schemaVersion !== REQUEST_SCHEMA_VERSION || !Number.isInteger(parsed.requestIssue)) return null;
  return parsed;
}

export function parseResultComment(body) {
  const parsed = markerJson(body, RESULT_MARKER);
  if (!parsed || !Number.isInteger(parsed.queueCommentId)) return null;
  return parsed;
}

export function pendingQueueItems(issue, comments) {
  if (!isTrustedControlIssue(issue)) return [];
  const resultIds = new Set();
  const pendingResults = new Map();
  const queued = [];
  for (const comment of comments ?? []) {
    if (comment?.user?.login !== QUEUE_COMMENT_AUTHOR) continue;
    const result = parseResultComment(comment.body);
    if (result && result.status !== 'pending') resultIds.add(result.queueCommentId);
    else if (result) {
      const seen = pendingResults.get(result.queueCommentId) ?? { retries: 0, since: Infinity, latest: 0 };
      // an unreadable date counts as long ago: the limit must hold
      const at = Date.parse(comment.created_at) || 0;
      pendingResults.set(result.queueCommentId, { retries: seen.retries + 1, since: Math.min(seen.since, at), latest: Math.max(seen.latest, at) });
    }
    const request = parseQueueComment(comment.body);
    if (request) queued.push({ id: comment.id, request });
  }
  return queued
    .filter((entry) => !resultIds.has(entry.id) && entry.request.requestIssue === issue?.number)
    .map((entry) => {
      const { retries = 0, since = null, latest = null } = pendingResults.get(entry.id) ?? {};
      return { ...entry, pendingRetries: retries, pendingSince: since, pendingLatest: latest };
    })
    .sort((a, b) => a.id - b.id);
}

export function validateRequestEvent({ event, config, trustedActors = TRUSTED_ACTORS }) {
  const blockers = [];
  const repository = event?.repository?.full_name ?? null;
  const issue = event?.issue ?? null;
  const actor = issue?.user?.login ?? null;
  const triggerActor = event?.sender?.login ?? null;
  const title = issue?.title ?? '';
  let request = null;

  if (repository !== 'ChipIn-one/.github') {
    blockers.push(`Request event repository is ${repository ?? 'unreadable'}, expected ChipIn-one/.github.`);
  }
  if (!actor || !isTrustedRequester(actor, issue.user, trustedActors)) {
    blockers.push(`Request author ${actor ?? 'unreadable'} is not trusted for canonical intake.`);
  }
  if (!triggerActor || !isTrustedRequester(triggerActor, event.sender, trustedActors)) {
    blockers.push(`Request trigger actor ${triggerActor ?? 'unreadable'} is not trusted for canonical intake.`);
  }
  if (!title.startsWith(`${REQUEST_TITLE_PREFIX} `)) {
    blockers.push(`Request title must start with "${REQUEST_TITLE_PREFIX} ".`);
  }

  try {
    request = parseRequestBody(issue?.body ?? '');
  } catch (error) {
    blockers.push(error.message);
  }

  if (request) {
    let target;
    try {
      target = parseIssueRef(request.target);
      if (!isSupportedIntakeRepository(target.repository)) {
        blockers.push(`Target repository is outside canonical ChipIn intake scope: ${target.repository}.`);
      }
      try { requiredOwner(target.repository, request.owner ?? null); }
      catch (error) { blockers.push(error.message); }
    } catch (error) {
      blockers.push(error.message);
    }

    const expectedTitle = `${REQUEST_TITLE_PREFIX} ${request.target}`;
    if (title !== expectedTitle) {
      blockers.push(`Request title must exactly match "${expectedTitle}".`);
    }

    const checked = validateClassification(config, request);
    blockers.push(...checked.blockers);
    request = {
      ...request,
      severity: checked.classification.severity ?? 'none',
    };
  }

  return {
    valid: blockers.length === 0,
    blockers,
    actor,
    triggerActor,
    requestIssue: issue?.number ?? null,
    requestIssueUrl: issue?.html_url ?? null,
    request,
  };
}

export function buildIntakeArgs(request, outputPath) {
  return [
    'apply',
    'reconcile',
    request.target,
    '--type',
    request.issueType,
    '--priority',
    request.priority,
    '--severity',
    request.severity ?? 'none',
    ...(request.owner ? ['--owner', request.owner] : []),
    '--activate',
    'issue-intake-v1',
    '--output',
    outputPath,
  ];
}

function bridgeReceiptBase(validation) {
  return {
    schemaVersion: BRIDGE_SCHEMA_VERSION,
    requestSchemaVersion: REQUEST_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    requestIssue: validation.requestIssue,
    requestIssueUrl: validation.requestIssueUrl,
    actor: validation.actor,
    triggerActor: validation.triggerActor,
    request: validation.request,
    status: validation.valid ? 'validated' : 'blocked',
    blockers: [...validation.blockers],
    intake: null,
  };
}

async function writeJson(path, value) {
  await writeFile(resolve(path), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function readJson(path) {
  return JSON.parse(await readFile(resolve(path), 'utf8'));
}

export async function validateCommand({
  eventPath,
  configPath,
  requestOutput,
  bridgeOutput,
  trustedActors = TRUSTED_ACTORS,
}) {
  const [event, config] = await Promise.all([readJson(eventPath), readJson(configPath)]);
  const validation = validateRequestEvent({ event, config, trustedActors });
  const receipt = bridgeReceiptBase(validation);
  await writeJson(bridgeOutput, receipt);
  if (validation.valid) await writeJson(requestOutput, {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    requestIssue: validation.requestIssue,
    requestIssueUrl: validation.requestIssueUrl,
    actor: validation.actor,
    triggerActor: validation.triggerActor,
    ...validation.request,
  });
  return receipt;
}

export async function applyCommand({
  requestPath,
  bridgeOutput,
  intakeOutput,
  env = process.env,
  intakeRunner = runIntake,
}) {
  const request = await readJson(requestPath);
  const prior = await readJson(bridgeOutput);
  const receipt = {
    ...prior,
    generatedAt: new Date().toISOString(),
    status: 'blocked',
    blockers: [],
  };

  if (request?.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    receipt.blockers.push(`Unsupported request schemaVersion ${request?.schemaVersion ?? 'missing'}.`);
    await writeJson(bridgeOutput, receipt);
    return receipt;
  }

  const beforeExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    const intake = await intakeRunner(buildIntakeArgs(request, intakeOutput), env);
    receipt.intake = intake;
    receipt.blockers.push(...(intake?.blockers ?? []));
    receipt.status = intakeStatus(intake, request.target, receipt.blockers);
    if (receipt.status === 'pending') receipt.pending = intake.pending;
  } catch (error) {
    receipt.blockers.push(`Canonical intake execution failed: ${error.message}`);
  } finally {
    process.exitCode = beforeExitCode;
  }

  await writeJson(bridgeOutput, receipt);
  return receipt;
}

/**
 * Map a canonical intake result to the bridge status: `complete` only on a fresh INTAKE_COMPLETE for the
 * exact target, `pending` when the writer reports a retryable read-back lag (`pending-readback`, no
 * blockers; the next drain re-runs the same idempotent reconcile), otherwise `blocked`.
 */
export function intakeStatus(intake, target, blockers) {
  if (intake?.action === 'complete' && intake?.receipt?.status === 'INTAKE_COMPLETE' && intake?.issue === target && blockers.length === 0) {
    return 'complete';
  }
  if (intake?.action === 'pending-readback' && intake?.issue === target && blockers.length === 0 && intake?.pending?.code) {
    return 'pending';
  }
  if (blockers.length === 0) {
    blockers.push('Canonical intake returned action ' + (intake?.action ?? 'unreadable') + ', expected complete.');
  }
  return 'blocked';
}

function field(receipt, name) {
  return receipt?.intake?.receipt?.fields?.[name] ?? null;
}

// The constant start of the intake blockers that tell a requester what to fix; what follows it may hold read-back values.
const STABLE_BLOCKER = new RegExp('^(?:' + [
  'Durable Issue (?:title is missing or placeholder|body is missing or too short)',
  'Repeated Issue section: (?:problem|outcome|acceptance|dependencies|references)',
  'Issue body needs substantive ## (?:problem|outcome|acceptance)',
  'Acceptance must contain verifiable checklist/list items',
  '(?:Issue Type|Priority|Severity) already has human value',
  'Native Issue (?:is not open or closed/completed|must be open for task admission|identity is missing, mismatched or PR-shaped)',
  'Required native assignee',
  'Project #5 has duplicate membership',
  'Project #5 item of the target is archived',
  '(?:Read-back )?Project Status Done is derived from Issue closed/completed',
  'Canonical intake returned action (?:incomplete|write|noop|ready-to-create|pending-readback|complete|unreadable), expected complete',
  'Read-back (?:Issue Type|Priority|Severity|Project membership count|Project Status)',
  'Read-back still pending after \\d+ PENDING results over more than \\d+ hours',
  'STALE',
  '(?:Canonical intake execution|Bridge apply|Issue read|Global schema/project read|Issue metadata write|Native assignee write'
    + '|Issue metadata read-back|Project reconciliation|Final read-back) failed',
].join('|') + ')\\b');

// The exact name inside a text, not the start of a longer one.
const named = (name, more) => new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!' + more + ')', 'g');

/** Blocker lines for a result comment, which is public whatever run writes it; `cut` when a text was withheld or shortened. */
function visibleBlockers(receipt, isPublic) {
  const target = /^[\w.-]+\/[\w.-]+(?=#\d+$)/.exec(receipt?.request?.target ?? '');
  const lines = [];
  const withheld = new Map();
  let cut = false;
  for (const blocker of receipt?.blockers ?? []) {
    const text = String(blocker);
    // The target is part of the request, which is public, so it may be left out of the rule. Without an intake result the
    // whole blocker is about the request.
    const neutral = target ? text.replace(named(target.input, '\\d'), 'the target').replace(named(target[0], '[\\w.-]*[\\w-]'), 'the target repository') : text;
    const shown = isPublic || !receipt.intake ? [text, neutral].find((value) => isPublishable(value)) : undefined;
    const stable = STABLE_BLOCKER.exec(neutral)?.[0];
    if (shown !== undefined || neutral === stable + '.') { lines.push(shown ?? neutral); continue; }
    cut = true;
    if (stable) lines.push(`${stable}: ${withheldError(text)}`);
    else withheld.set(withheldError(text), (withheld.get(withheldError(text)) ?? 0) + 1);
  }
  return { lines: [...lines, ...[...withheld].map(([text, count]) => `${text}: ${count}`)], cut };
}

// What a connector reads from the result of a completed intake (issue-intake.md, "Connector bridge").
const admissionOf = ({ contractVersion, status, issue, revision, checkedAt } = {}) => ({ contractVersion, status, issue, revision, checkedAt });

export function renderReceiptComment(receipt, queueCommentId = null) {
  const isPublic = isPublicRepository(String(receipt?.request?.target ?? '').split('#')[0]);
  const complete = receipt?.status === 'complete';
  const pending = receipt?.status === 'pending';
  const lines = [
    '### Canonical issue intake',
    '',
    `- Outcome: **${complete ? 'COMPLETE' : pending ? 'PENDING' : 'BLOCKED'}**`,
  ];
  if (receipt?.request?.target) lines.push(`- Target: ${inertText(receipt.request.target)}`);
  if (receipt?.request) {
    lines.push(
      `- Requested: ${inertText(receipt.request.issueType)} / ${inertText(receipt.request.priority)} / severity ${inertText(receipt.request.severity ?? 'none')}`,
    );
  }
  if (receipt?.intake?.receipt && isPublic) {
    lines.push(
      `- Read-back: Type ${inertText(receipt.intake.receipt.issueType ?? 'missing')}, Priority ${inertText(field(receipt, 'Priority') ?? 'missing')}, Severity ${inertText(field(receipt, 'Severity') ?? 'none')}, Milestone ${inertText(receipt.intake.receipt.milestone ?? 'none')}`,
      `- Project #5: membership ${inertText(receipt.intake.receipt.project?.membershipCount ?? 'unreadable')}, Status ${inertText(receipt.intake.receipt.project?.status ?? 'unreadable')}`,
      `- Native assignees: ${inertText((receipt.intake.receipt.assignees ?? []).join(', ') || 'unreadable')}, required ${inertText(receipt.intake.receipt.requiredAssignee ?? 'unreadable')}`,
    );
  }
  if (receipt?.intake?.receipt) {
    lines.push(
      `- Admission: ${inertText(receipt.intake.receipt.status ?? 'BLOCKED')}, revision ${inertText(receipt.intake.receipt.revision ?? 'unreadable')}, read-back ${inertText(receipt.intake.receipt.checkedAt ?? 'unreadable')}`,
    );
  }
  if (isPublic && receipt?.intake?.applied?.length) {
    lines.push(`- Applied: ${receipt.intake.applied.map((item) => inertText(item)).join(', ')}`);
  }
  if (pending && !isPublic && [PENDING_READBACK_CODE, PENDING_STATUS_READBACK_CODE].includes(receipt?.pending?.code)) {
    lines.push(`- Pending: ${inertText(receipt.pending.code)}`);
  }
  if (pending && isPublic && receipt?.pending?.detail) lines.push(`- Pending: ${inertText(receipt.pending.code)} — ${inertText(receipt.pending.detail)}`);
  if (receipt?.blockers?.length) {
    lines.push('', 'Blockers:');
    const visible = visibleBlockers(receipt, isPublic);
    for (const blocker of visible.lines) lines.push(`- ${inertText(blocker)}`);
    if (visible.cut && !isPublic) lines.push('', 'Details: run the `plan reconcile` command of `automation/issue-intake.md` locally with read access to the target.');
  }
  lines.push('', complete
    ? 'Raw connector issue creation has been completed through the canonical intake path.'
    : pending
      ? 'The writes succeeded but the Project read-back has not caught up yet. This request stays queued and the next drain retries it automatically (idempotent, nothing is re-added); no edit or reopen is needed.'
      : 'No successful canonical completion is claimed. Fix the request or blocker and edit/reopen this request to retry.');
  if (Number.isInteger(queueCommentId)) {
    lines.push(
      '',
      '<!-- ' + RESULT_MARKER,
      inertJson({ queueCommentId, status: complete ? 'complete' : pending ? 'pending' : 'blocked', intake: complete ? (isPublic && isPublishable(receipt.intake?.receipt) ? receipt.intake?.receipt : admissionOf(receipt.intake?.receipt)) : null }),
      '-->',
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function drainQueue({
  config,
  queueClient,
  writeToken,
  intakeRunner = runIntake,
  outputPrefix = 'issue-intake-drain',
  state = 'all',
  now = Date.now,
}) {
  if (!writeToken) throw new OwnError('CHIPIN_CANONICAL_WRITE_TOKEN is required for canonical queue drain.');
  if (state !== 'all' && state !== 'open') throw new Error('Drain state must be all or open.');
  const issues = await queueClient.listAll('/repos/ChipIn-one/.github/issues?state=' + state + '&sort=created&direction=asc');
  const summary = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    entries: [],
  };

  for (const issue of issues) {
    if (issue?.pull_request || !Number.isInteger(issue?.number) || !String(issue?.title ?? '').startsWith(REQUEST_TITLE_PREFIX + ' ')) continue;
    if (!isTrustedControlIssue(issue)) continue;
    const comments = await queueClient.listAll('/repos/ChipIn-one/.github/issues/' + issue.number + '/comments');
    const pending = pendingQueueItems(issue, comments);
    if (!pending.length) continue;

    for (const queued of pending) {
      const checked = validateQueuedRequest(config, queued.request);
      const overdue = () => queued.pendingSince !== null && now() - queued.pendingSince >= MAX_PENDING_MS;
      if (checked.valid && queued.pendingLatest !== null && now() - queued.pendingLatest < PENDING_RETRY_GAP_MS && !overdue()) {
        summary.entries.push({ requestIssue: issue.number, queueCommentId: queued.id, target: checked.request.target, status: 'pending', blockers: [] });
        continue;
      }
      const receipt = {
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        requestSchemaVersion: REQUEST_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        requestIssue: issue.number,
        requestIssueUrl: issue.html_url ?? null,
        actor: queued.request.actor ?? null,
        triggerActor: queued.request.triggerActor ?? null,
        request: checked.request,
        status: 'blocked',
        blockers: [...checked.blockers],
        intake: null,
      };

      if (checked.valid) {
        const beforeExitCode = process.exitCode;
        process.exitCode = undefined;
        try {
          const intakeOutput = outputPrefix + '-' + issue.number + '-' + queued.id + '.json';
          const intake = await intakeRunner(
            buildIntakeArgs(checked.request, intakeOutput),
            { ...process.env, GITHUB_TOKEN: writeToken, CHIPIN_ISSUE_WRITE: '1' },
          );
          receipt.intake = intake;
          receipt.blockers.push(...(intake?.blockers ?? []));
          receipt.status = intakeStatus(intake, checked.request.target, receipt.blockers);
          if (receipt.status === 'pending' && overdue()) {
            receipt.blockers.push('Read-back still pending after ' + queued.pendingRetries + ' PENDING results over more than ' + MAX_PENDING_MS / 3_600_000 + ' hours ('
              + (intake.pending?.code ?? 'unknown') + '); the Project #5 read-back (Issue side) never confirmed membership or Status. Check Project #5 by hand, then edit/reopen this request to retry.');
            receipt.status = 'blocked';
          } else if (receipt.status === 'pending') {
            receipt.pending = intake.pending;
          }
        } catch (error) {
          receipt.blockers.push('Canonical intake execution failed: ' + error.message);
        } finally {
          process.exitCode = beforeExitCode;
        }
      }

      await queueClient.request('/repos/ChipIn-one/.github/issues/' + issue.number + '/comments', {
        method: 'POST',
        body: { body: renderReceiptComment(receipt, queued.id) },
      });
      summary.entries.push({
        requestIssue: issue.number,
        queueCommentId: queued.id,
        target: checked.request.target,
        status: receipt.status,
        blockers: receipt.blockers,
      });
    }

    // A request with a pending read-back stays open so that the retry drain (open
    // control Issues only) finds it again; every other request is closed as before.
    const stillPending = summary.entries.some((entry) => entry.requestIssue === issue.number && entry.status === 'pending');
    if (!stillPending) {
      await queueClient.request('/repos/ChipIn-one/.github/issues/' + issue.number, {
        method: 'PATCH',
        body: { state: 'closed' },
      });
    }
  }

  summary.outcome = summary.entries.some((entry) => entry.status === 'blocked')
    ? 'attention-required'
    : summary.entries.some((entry) => entry.status === 'pending') ? 'pending' : 'complete';
  return summary;
}

// The uploaded summary: in a public run an entry for a private repository keeps its status and the number of blockers.
export function publicDrainSummary(summary, options) {
  return { ...summary, entries: summary.entries.map(({ blockers, ...entry }) => (
    mayPublish(String(entry.target ?? '').split('#')[0], blockers, options)
      ? { ...entry, blockers }
      : { ...entry, blockerCount: blockers.length, note: WITHHELD })) };
}

function parseCli(argv) {
  const args = { command: argv[0] ?? null };
  for (let i = 1; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[++i];
    if (!key?.startsWith('--') || value == null) throw new Error(`Invalid argument near ${key ?? '<end>'}.`);
    args[key.slice(2)] = value;
  }
  return args;
}

export async function main(argv = process.argv.slice(2), env = process.env, overrides = {}) {
  const args = parseCli(argv);
  if (args.command === 'validate') {
    const receipt = await validateCommand({
      eventPath: args.event,
      configPath: args.config ?? 'automation/metadata-migration.config.json',
      requestOutput: args['request-output'],
      bridgeOutput: args['bridge-output'],
    });
    if (receipt.status !== 'validated') process.exitCode = 2;
    return;
  }
  if (args.command === 'queue') {
    const request = await readJson(args.request);
    await writeFile(resolve(args.output), renderQueueComment(request), 'utf8');
    return;
  }
  if (args.command === 'drain') {
    const config = await readJson(args.config ?? 'automation/metadata-migration.config.json');
    const queueClient = overrides.queueClient ?? new GitHubClient(env.GITHUB_TOKEN);
    const summary = await drainQueue({
      config,
      queueClient,
      writeToken: env.CHIPIN_CANONICAL_WRITE_TOKEN,
      intakeRunner: overrides.intakeRunner,
      outputPrefix: args['output-prefix'] ?? 'issue-intake-drain',
      state: args.state ?? 'all',
    });
    if (args['summary-output']) await writeJson(args['summary-output'], publicDrainSummary(summary, { env }));
    // attention-required (a blocked request) exits 2; pending (read-back lag, retried by the next
    // drain) and complete exit 0 so a transient lag does not turn the run red.
    if (summary.outcome === 'attention-required') process.exitCode = 2;
    return;
  }
  if (args.command === 'apply') {
    let receipt;
    try {
      receipt = await applyCommand({
        requestPath: args.request,
        bridgeOutput: args['bridge-output'],
        intakeOutput: args['intake-output'],
      });
    } catch (error) {
      const prior = await readJson(args['bridge-output']).catch(() => ({
        schemaVersion: BRIDGE_SCHEMA_VERSION,
        blockers: [],
      }));
      receipt = {
        ...prior,
        generatedAt: new Date().toISOString(),
        status: 'blocked',
        blockers: [...(prior.blockers ?? []), `Bridge apply failed: ${error.message}`],
      };
      await writeJson(args['bridge-output'], receipt);
    }
    if (receipt.status !== 'complete') process.exitCode = 2;
    return;
  }
  if (args.command === 'render') {
    const receipt = await readJson(args.receipt);
    await writeFile(resolve(args.output), renderReceiptComment(receipt), 'utf8');
    return;
  }
  if (args.command === 'assert-success') {
    const receipt = await readJson(args.receipt);
    if (receipt.status !== 'complete') {
      throw new Error(`Canonical intake bridge status is ${receipt.status ?? 'unreadable'}.`);
    }
    assertFreshReceipt(receipt.intake?.receipt, { issue: receipt.request?.target });
    return;
  }
  throw new Error('Command must be validate, queue, drain, apply, render, or assert-success.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(visibleErrorText(error, 'ChipIn-one/.github'));
    process.exitCode = 1;
  });
}
