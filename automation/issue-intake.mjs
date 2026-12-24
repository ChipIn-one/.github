#!/usr/bin/env node
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GitHubClient,
  partitionIssueProjectItems,
  readIssueProjectItems,
  readIssueSnapshot,
  readProjectSchema,
  verifyOrgSchema,
  verifyProjectSnapshot,
} from './github-metadata.mjs';
import { createHash } from 'node:crypto';
import { isAdmissionRepository, requiredOwner, validateBody, verifyAdmission, ADMISSION_CONTRACT } from './issue-admission.mjs';
import { WITHHELD, mayPublish, visibleErrorText } from './public-output.mjs';
import { GitHubNativeStore, appendDeclarations, declare, parseIssueRef as parseRelationshipRef, renderDeclaration } from './relationships.mjs';

const APPLY_ACTIVATION = 'issue-intake-v1';
const APPLY_ENV = 'CHIPIN_ISSUE_WRITE';
const INITIAL_STATUS = 'Backlog';
// `apply create --status` (#218): new work lands in Backlog for triage; Todo is only for an Issue inside a
// scope the owner already approved (for example a sub-task of an approved plan). Reconcile, the finalizer
// and the connector bridge keep Backlog. Every other value is rejected; the Status is written only on an
// item that has none, so an existing human-set Status is never overwritten. One exception (.github#236):
// for Todo, the Backlog that the Project #5 built-in `Item added to project` workflow sets on an item THIS
// create added is overridden once, after a bounded wait (see the Todo override block in run()).
export const INITIAL_STATUS_VALUES = Object.freeze(['Backlog', 'Todo']);
// The membership wait is governed by the time budget; the read cap only bounds a pathological
// zero-latency loop (120 reads x 2 s delay > 4 min, so the budget always ends first in practice).
const MEMBERSHIP_READ_ATTEMPTS = 120;
const MEMBERSHIP_READ_BUDGET_MS = 240000;
// Todo override (#236): how long to wait for the built-in Backlog and the pause before the final settle re-read.
const TODO_OVERRIDE_WAIT_BUDGET_MS = 30000;
const TODO_SETTLE_DELAY_MS = 3000;
export const PENDING_READBACK_CODE = 'PROJECT_MEMBERSHIP_READBACK_PENDING';
export const PENDING_STATUS_READBACK_CODE = 'PROJECT_STATUS_READBACK_PENDING';
// Intake scope is the admission scope of the registry (#183): FE, BE, KB and .github today.
export function isSupportedIntakeRepository(repository) {
  return isAdmissionRepository(repository);
}
const ADD_ITEM = [
  'mutation AddIssue($projectId: ID!, $contentId: ID!) {',
  '  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }',
  '}',
].join('\n');
const SET_STATUS = [
  'mutation SetIssueStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {',
  '  updateProjectV2ItemFieldValue(input: {',
  '    projectId: $projectId, itemId: $itemId, fieldId: $fieldId,',
  '    value: { singleSelectOptionId: $optionId }',
  '  }) { projectV2Item { id } }',
  '}',
].join('\n');

function key(repository, number) { return repository + '#' + number; }

export function parseIssueRef(value) {
  const match = /^([^\s#/]+\/[^\s#/]+)#([1-9]\d*)$/.exec(value || '');
  if (!match) throw new Error('Invalid issue identity: ' + value);
  return { repository: match[1], number: Number(match[2]) };
}

function severity(value) {
  return value == null || value === '' || String(value).toLowerCase() === 'none' ? null : value;
}

export function validateClassification(config, input = {}) {
  const classification = {
    issueType: input.issueType || null,
    priority: input.priority || null,
    severity: severity(input.severity),
  };
  const blockers = [];
  if (!classification.issueType) blockers.push('Issue Type is required.');
  else if (!Object.hasOwn(config.issueTypes || {}, classification.issueType)) blockers.push('Unsupported Issue Type: ' + classification.issueType + '.');
  const priorities = config.issueFields?.Priority?.options || [];
  if (!classification.priority) blockers.push('Priority is required.');
  else if (!priorities.includes(classification.priority)) blockers.push('Unsupported Priority: ' + classification.priority + '.');
  const severities = config.issueFields?.Severity?.options || [];
  if (classification.severity !== null && !severities.includes(classification.severity)) blockers.push('Unsupported Severity: ' + classification.severity + '.');
  if (classification.issueType === 'Bug' && classification.severity === null) blockers.push('Severity is required for Bug issues.');
  return { classification, blockers };
}

export function assertWriteActivation({ mode, activate, env = process.env }) {
  if (mode === 'apply' && (activate !== APPLY_ACTIVATION || env[APPLY_ENV] !== '1')) {
    throw new Error('Issue writes are disabled. Use --activate ' + APPLY_ACTIVATION + ' and ' + APPLY_ENV + '=1 after operator approval.');
  }
}

export function observedMetadata(config, snapshot) {
  const byId = new Map();
  for (const raw of snapshot?.issueFieldValues || []) {
    const id = Number(raw?.issue_field_id);
    if (!Number.isInteger(id)) continue;
    const values = byId.get(id) || [];
    values.push(raw?.single_select_option?.name ?? raw?.value ?? null);
    byId.set(id, values);
  }
  const fields = {};
  const blockers = [];
  for (const [name, field] of Object.entries(config.issueFields || {})) {
    const values = byId.get(field.id) || [];
    if (values.length > 1) blockers.push(name + ' is ambiguous (' + values.length + ' values).');
    fields[name] = values.length === 1 ? values[0] : null;
  }
  return { issueType: snapshot?.issue?.type?.name || null, fields, blockers };
}

/**
 * Project #5 membership of one Issue from its Issue-side items (readIssueProjectItems), the membership and
 * Status authority since .github#326/#328: the organization items listing was observed to omit every item
 * added for hours. Returns the live (non-archived) and archived items of exactly this Issue; throws when the
 * rows are unreadable (non-array, or an item without a boolean archived state).
 */
export function issueMembership(issueItems, repository, number) {
  const { live, archived } = partitionIssueProjectItems(issueItems);
  const ofIssue = (item) => item?.repository === repository && item?.number === number;
  return { live: live.filter(ofIssue), archived: archived.filter(ofIssue) };
}

// An Issue whose only Project #5 items are archived is never re-added: a second item would leave a hidden
// duplicate next to the archived one. The owner unarchives (or deletes) it by hand.
function archivedOnlyReason(config, repository, number, count) {
  return 'Project #' + config.project.number + ' item of ' + key(repository, number) + ' is archived (' + count
    + ' archived, none live); unarchive it manually in Project #' + config.project.number + ' and retry. Intake does not add a second item.';
}

function projectStatusConsistencyBlockers(config, snapshot, status, prefix = '') {
  if (!status) return [];
  if (!config.project.statusValues.includes(status)) {
    return [prefix + 'Project Status ' + status + ' is retired or unsupported; expected one of: ' + config.project.statusValues.join(', ') + '.'];
  }
  if (status !== 'Done') return [];
  const state = snapshot?.issue?.state ?? null;
  const reason = snapshot?.issue?.state_reason ?? null;
  if (state === 'closed' && reason === 'completed') return [];
  return [prefix + 'Project Status Done is derived from Issue closed/completed; observed Issue state=' + (state || 'unreadable') + ', state_reason=' + (reason || 'unreadable') + '.'];
}

export function buildReconcilePlan({ config, repository, number, classification, snapshot, project, issueItems = null, issueItemsError = null, selectedOwner = null, initialStatus = INITIAL_STATUS }) {
  const operations = [];
  const blockers = [];
  // GitHub /issues/{number} also returns PR-shaped resources. Verify exact
  // native Issue identity BEFORE planning any metadata, owner or Project writes.
  const native = snapshot?.issue;
  const validIdentity = native?.number === number &&
    native?.repository_url === 'https://api.github.com/repos/' + repository &&
    typeof native?.node_id === 'string' && native.node_id.length > 0 &&
    !native.pull_request;
  if (!validIdentity) blockers.push('Native Issue identity is missing, mismatched or PR-shaped; refusing all intake mutations.');
  // Closed/completed is a separate terminal reconciliation path, never admission.
  const state = native?.state;
  const reason = native?.state_reason;
  const validState = state === 'open' || (state === 'closed' && reason === 'completed');
  if (!validState) blockers.push('Native Issue is not open or closed/completed; refusing all intake mutations.');
  const writable = validIdentity && validState;
  if (!isSupportedIntakeRepository(repository)) blockers.push('Repository is outside ChipIn intake scope: ' + repository + '.');
  const observed = observedMetadata(config, snapshot);
  blockers.push(...observed.blockers);
  blockers.push(...validateBody(snapshot?.issue?.title, snapshot?.issue?.body));
  let required = null;
  try { required = requiredOwner(repository, selectedOwner); }
  catch (error) { blockers.push(error.message); }
  if (!Array.isArray(snapshot?.issue?.assignees)) blockers.push('Native Issue assignees are unreadable.');
  else if (writable && required && !snapshot.issue.assignees.some(user => user?.login === required)) {
    operations.push({ kind: 'addAssignee', login: required });
  }
  const desired = {
    Priority: classification.priority,
    ...(classification.severity === null ? {} : { Severity: classification.severity }),
  };
  for (const [name, value] of Object.entries(desired)) {
    const current = observed.fields[name] ?? null;
    if (current === null && writable) operations.push({ kind: 'setIssueField', field: name, fieldId: config.issueFields[name].id, value });
    else if (current !== value) blockers.push(name + ' already has human value ' + current + '; refusing to overwrite it with ' + value + '.');
  }
  if (observed.issueType === null && writable) operations.push({ kind: 'setIssueType', value: classification.issueType });
  else if (observed.issueType !== classification.issueType) blockers.push('Issue Type already has human value ' + observed.issueType + '; refusing to overwrite it with ' + classification.issueType + '.');
  // Membership and Status from the Issue side (`issueItems`), never from `project.items` (.github#328).
  let memberships = [];
  let archivedCount = 0;
  let membershipReadable = true;
  try {
    const membership = issueMembership(issueItems, repository, number);
    memberships = membership.live;
    archivedCount = membership.archived.length;
  } catch (error) {
    membershipReadable = false;
    // A failed Issue-side read (`issueItemsError`) is reported once, with its own cause.
    blockers.push(issueItemsError
      ? 'Project #' + config.project.number + ' Issue-side items unreadable: ' + issueItemsError + '; refusing Project writes.'
      : 'Project #' + config.project.number + ' membership is unreadable: ' + error.message + '; refusing Project writes.');
  }
  if (!membershipReadable) { /* blocked above */ } else if (memberships.length === 0) {
    if (archivedCount) blockers.push(archivedOnlyReason(config, repository, number, archivedCount));
    else if (writable) operations.push({ kind: 'addProjectMembership' });
  } else if (memberships.length > 1) blockers.push('Project #' + config.project.number + ' has duplicate membership (' + memberships.length + ' items); manual reconciliation is required.');
  else if (!memberships[0].status && writable) operations.push({ kind: 'initializeStatus', itemId: memberships[0].id, value: initialStatus });
  else blockers.push(...projectStatusConsistencyBlockers(config, snapshot, memberships[0].status));
  return {
    issue: key(repository, number),
    issueUrl: snapshot?.issue?.html_url || snapshot?.issue?.url || null,
    desired: classification,
    observed: {
      issueType: observed.issueType,
      fields: observed.fields,
      membershipCount: memberships.length,
      status: memberships.length === 1 ? memberships[0].status || null : null,
      assignees: snapshot?.issue?.assignees?.map(user => user.login) ?? null,
      requiredAssignee: required,
    },
    operations,
    blockers,
    action: blockers.length ? 'incomplete' : operations.length ? 'write' : 'noop',
  };
}

async function readOrganizationSchema(client, config) {
  const [fields, types] = await Promise.all([
    client.listAll('/orgs/' + config.organization + '/issue-fields'),
    client.request('/orgs/' + config.organization + '/issue-types'),
  ]);
  return { fields, types };
}

export async function readGlobalContext(client, config, overrides = {}) {
  const schema = await (overrides.readOrganizationSchema || readOrganizationSchema)(client, config);
  const project = await (overrides.readProjectSnapshot || readProjectSchema)(client, config);
  return {
    project,
    blockers: [
      ...verifyOrgSchema(config, schema.fields, schema.types),
      ...verifyProjectSnapshot(config, project),
    ],
  };
}

export async function writeIssueMetadata(client, repository, number, operations) {
  const [owner, repo] = repository.split('/');
  const root = '/repos/' + owner + '/' + repo + '/issues/' + number;
  const fields = operations.filter((op) => op.kind === 'setIssueField');
  if (fields.length) await client.request(root + '/issue-field-values', {
    method: 'POST',
    body: { issue_field_values: fields.map((op) => ({ field_id: op.fieldId, value: op.value })) },
  });
  const type = operations.find((op) => op.kind === 'setIssueType');
  if (type) await client.request(root, { method: 'PATCH', body: { type: type.value } });
}

export async function addRequiredAssignee(client, repository, number, login) {
  // Additive only; GitHub silently ignores unassignable users, so final read-back is mandatory.
  return client.request('/repos/' + repository + '/issues/' + number + '/assignees', {
    method: 'POST', body: { assignees: [login] },
  });
}

export async function addProjectMembership(client, project, snapshot) {
  if (!project?.id || !snapshot?.issue?.node_id) throw new Error('Project or issue node id is unreadable.');
  const data = await client.graphql(ADD_ITEM, { projectId: project.id, contentId: snapshot.issue.node_id });
  const id = data?.addProjectV2ItemById?.item?.id || null;
  if (!id) throw new Error('Project add mutation did not return an item id.');
  return id;
}

function statusCoordinates(config, project, status = INITIAL_STATUS) {
  const blockers = [];
  const fields = (project?.fields || []).filter((field) => field?.name === config.project.statusField);
  if (fields.length !== 1) return { blockers: ['Project Status field is missing or ambiguous (' + fields.length + ' matches).'] };
  const field = fields[0];
  if (field.isIssueField === true) blockers.push('Project Status must remain project-local.');
  if (!INITIAL_STATUS_VALUES.includes(status)) blockers.push('Initial Status ' + status + ' is not one of ' + INITIAL_STATUS_VALUES.join(', ') + '.');
  const options = (field.options || []).filter((option) => option?.name === status);
  if (options.length !== 1) blockers.push(status + ' Status option is missing or ambiguous (' + options.length + ' matches).');
  if (!project?.id) blockers.push('Project node id is unreadable.');
  if (!field?.id) blockers.push('Project Status field node id is unreadable.');
  if (!options[0]?.id) blockers.push(status + ' Status option id is unreadable.');
  return { blockers, projectId: project?.id || null, fieldId: field?.id || null, optionId: options[0]?.id || null };
}

export async function initializeProjectStatus(client, config, project, itemId, status = INITIAL_STATUS) {
  const coordinates = statusCoordinates(config, project, status);
  if (coordinates.blockers.length) throw new Error(coordinates.blockers.join(' '));
  if (!itemId) throw new Error('Project item id is unreadable.');
  const data = await client.graphql(SET_STATUS, {
    projectId: coordinates.projectId,
    itemId,
    fieldId: coordinates.fieldId,
    optionId: coordinates.optionId,
  });
  if (data?.updateProjectV2ItemFieldValue?.projectV2Item?.id !== itemId) throw new Error('Status mutation did not return the expected item id.');
}

export function verifyFinalState({ config, repository, number, classification, snapshot, project, issueItems = null, selectedOwner = null }) {
  const observed = observedMetadata(config, snapshot);
  // This is a canonical writer read-back, not permission to execute a closed task.
  // Only the read-only admission preflight uses the default open-Issue requirement.
  // Membership and Status come from the Issue-side items (`issueItems`), as in admission (.github#328).
  const admission = verifyAdmission({ config, repository, number, selectedOwner, snapshot, project, issueItems, membershipSource: 'issue', allowTerminalReconciliation: true });
  const blockers = [...admission.blockers];
  if (observed.issueType !== classification.issueType) blockers.push('Read-back Issue Type is ' + (observed.issueType || 'missing') + ', expected ' + classification.issueType + '.');
  const expected = {
    Priority: classification.priority,
    ...(classification.severity === null ? {} : { Severity: classification.severity }),
  };
  for (const [name, value] of Object.entries(expected)) {
    if (observed.fields[name] !== value) blockers.push('Read-back ' + name + ' is ' + (observed.fields[name] || 'missing') + ', expected ' + value + '.');
  }
  // Unreadable Issue-side items count as no membership here; verifyAdmission above already blocks on them.
  let memberships = [];
  try { memberships = issueMembership(issueItems, repository, number).live; } catch { /* blocked by admission */ }
  if (memberships.length !== 1) blockers.push('Read-back Project membership count is ' + memberships.length + ', expected exactly 1.');
  const status = memberships.length === 1 ? memberships[0].status || null : null;
  if (!status) blockers.push('Read-back Project Status is missing.');
  else blockers.push(...projectStatusConsistencyBlockers(config, snapshot, status, 'Read-back '));
  return {
    blockers,
    receipt: {
      ...admission.receipt,
      // Terminal reconciliation is observable but never an execution/admission receipt.
      // Keep a separate contract AND status so bridge/assertFreshReceipt cannot mistake
      // a closed/completed Done mirror for an open task's INTAKE_COMPLETE.
      contractVersion: snapshot?.issue?.state === 'closed' && snapshot?.issue?.state_reason === 'completed'
        ? 'chipin-terminal-reconciliation/v1' : admission.receipt.contractVersion,
      status: blockers.length ? 'BLOCKED'
        : snapshot?.issue?.state === 'closed' && snapshot?.issue?.state_reason === 'completed'
          ? 'TERMINAL_RECONCILED' : 'INTAKE_COMPLETE',
      blockers: [...blockers],
      issueUrl: snapshot?.issue?.html_url || snapshot?.issue?.url || null,
      issueType: observed.issueType,
      fields: observed.fields,
      project: { number: config.project.number, itemId: memberships.length === 1 ? memberships[0].id : null, membershipCount: memberships.length, status },
      milestone: snapshot?.issue?.milestone?.title ?? null,
      relationships: {
        blockedBy: snapshot?.blockedBy || [],
        blocking: snapshot?.blocking || [],
        parent: snapshot?.parent || null,
        subIssues: snapshot?.subIssues || [],
      },
    },
  };
}

async function readJson(path) { return JSON.parse(await readFile(resolve(path), 'utf8')); }

async function readCreateState(path) {
  try { return await readJson(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function atomicWriteJson(path, value) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.tmp-' + process.pid;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(temporary, target);
}

export async function reserveCreateState(path, value) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  let handle = null;
  try {
    handle = await open(target, 'wx');
    await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8');
    await handle.sync();
  } finally {
    await handle?.close();
  }
}

export async function createIssue(client, config, repository, classification, { title, body, selectedOwner = null }) {
  const [owner, repo] = repository.split('/');
  const assignee = requiredOwner(repository, selectedOwner);
  const values = [
    { field_id: config.issueFields.Priority.id, value: classification.priority },
    ...(classification.severity === null ? [] : [{ field_id: config.issueFields.Severity.id, value: classification.severity }]),
  ];
  return client.request('/repos/' + owner + '/' + repo + '/issues', {
    method: 'POST',
    body: { title, body, assignees: [assignee], type: classification.issueType, issue_field_values: values },
  });
}

function parseArgs(argv) {
  const args = {
    mode: null, operation: null, target: null, issueType: null, priority: null,
    severity: null, title: null, body: null, bodyFile: null, owner: null,
    state: null, output: null, activate: null, config: 'automation/metadata-migration.config.json',
    relationships: [], status: null,
  };
  const values = [...argv];
  args.mode = values.shift(); args.operation = values.shift(); args.target = values.shift();
  if (!['plan', 'apply'].includes(args.mode)) throw new Error('First argument must be plan or apply.');
  if (!['reconcile', 'create'].includes(args.operation)) throw new Error('Second argument must be reconcile or create.');
  if (!args.target) throw new Error('Issue identity or repository target is required.');
  const map = {
    '--type': 'issueType', '--priority': 'priority',
    '--severity': 'severity', '--title': 'title', '--body': 'body', '--body-file': 'bodyFile', '--owner': 'owner',
    '--state': 'state', '--output': 'output', '--activate': 'activate', '--config': 'config',
    '--status': 'status',
  };
  const relationshipFlags = { '--blocked-by': 'blocked_by', '--blocks': 'blocks', '--relates-to': 'relates_to', '--parent': 'parent' };
  for (let i = 0; i < values.length; i += 1) {
    if (relationshipFlags[values[i]]) {
      args.relationships.push({ kind: relationshipFlags[values[i]], target: values[++i] });
      continue;
    }
    const name = map[values[i]];
    if (!name) throw new Error('Unknown argument: ' + values[i]);
    args[name] = values[++i];
  }
  if (args.relationships.length && args.operation !== 'create') {
    throw new Error('Relationship flags are supported only with create; use relationships.mjs declare for an existing Issue.');
  }
  for (const { target } of args.relationships) parseRelationshipRef(target);
  if (args.status !== null && args.operation !== 'create') {
    throw new Error('--status is supported only with create; reconcile keeps an existing Status and initialises ' + INITIAL_STATUS + ' only when it is absent.');
  }
  if (args.status !== null && !INITIAL_STATUS_VALUES.includes(args.status)) {
    throw new Error('Unsupported --status ' + JSON.stringify(args.status) + '; expected one of: ' + INITIAL_STATUS_VALUES.join(', ') + '.');
  }
  args.initialStatus = args.status ?? INITIAL_STATUS;
  if (args.operation === 'create' && args.mode === 'apply' && !args.state) throw new Error('Create apply requires --state for retry-safe issue identity persistence.');
  if (args.operation === 'create' && args.mode === 'apply' && args.output && resolve(args.state) === resolve(args.output)) {
    throw new Error('Create apply requires --state and --output to resolve to different paths.');
  }
  return args;
}

// In a public run the output for a private repository holds the outcome and the number of blockers.
export function publicIntakeResult(result, repository, options) {
  if (mayPublish(repository, result, options)) return result;
  const { schemaVersion, contractVersion, mode, operation, generatedAt, issue, action, blockers } = result;
  return { schemaVersion, contractVersion, mode, operation, generatedAt, issue, action, blockerCount: blockers.length, note: WITHHELD };
}

async function emit(full, args, persist, env) {
  const { output } = args;
  const result = publicIntakeResult(full, args.target.split('#')[0], { env });
  const value = JSON.stringify(result, null, 2) + '\n';
  if (output) await persist(resolve(output), value, 'utf8');
  else process.stdout.write(value);
}

function sameClassification(a, b) {
  return JSON.stringify(a || null) === JSON.stringify(b || null);
}

export async function run(argv = process.argv.slice(2), env = process.env, overrides = {}) {
  const args = parseArgs(argv);
  assertWriteActivation({ mode: args.mode, activate: args.activate, env });
  const persist = overrides.writeFile || writeFile;
  const config = overrides.config || await readJson(args.config);
  const client = overrides.client || new GitHubClient(env.GITHUB_TOKEN);
  const checked = validateClassification(config, args);
  const result = {
    schemaVersion: 2, contractVersion: ADMISSION_CONTRACT, mode: args.mode, operation: args.operation,
    generatedAt: new Date().toISOString(), desired: checked.classification,
    issue: null, action: 'incomplete', blockers: [...checked.blockers], applied: [], receipt: null,
    initialStatus: args.initialStatus, initialStatusApplied: false,
  };

  try { requiredOwner(args.operation === 'create' ? args.target : parseIssueRef(args.target).repository, args.owner); }
  catch (error) { result.blockers.push(error.message); }

  let global = null;
  if (!result.blockers.length) {
    try {
      global = await (overrides.readGlobalContext || readGlobalContext)(client, config, overrides);
      result.blockers.push(...global.blockers);
    } catch (error) { result.blockers.push('Global schema/project read failed: ' + error.message); }
  }

  let target = null;
  // Create checkpoint (--state) content, kept so the added Project item id can be persisted later (#236).
  let checkpoint = null;
  const writeState = overrides.writeCreateState || atomicWriteJson;
  if (!result.blockers.length && args.operation === 'reconcile') target = parseIssueRef(args.target);

  if (!result.blockers.length && args.operation === 'create') {
    if (!isSupportedIntakeRepository(args.target)) result.blockers.push('Repository is outside ChipIn intake scope: ' + args.target + '.');
    if (!args.title) result.blockers.push('Create requires --title.');
    let suppliedBody = args.body || '';
    try { if (args.bodyFile) suppliedBody = await (overrides.readFile || readFile)(resolve(args.bodyFile), 'utf8'); }
    catch (error) { result.blockers.push('Issue body read failed: ' + error.message); }
    // Declared relationships become `## Dependencies` lines in the created body; native edges follow after creation.
    if (!result.blockers.length && args.relationships.length) {
      try {
        suppliedBody = appendDeclarations(suppliedBody, args.relationships.map(({ kind, target }) => renderDeclaration(kind, parseRelationshipRef(target).canonical)));
      } catch (error) { result.blockers.push('Relationship declarations rejected: ' + error.message); }
    }
    result.blockers.push(...validateBody(args.title, suppliedBody));
    if (args.mode === 'plan') {
      result.action = result.blockers.length ? 'incomplete' : 'ready-to-create';
      await emit(result, args, persist, env);
      if (result.blockers.length) process.exitCode = 2;
      return result;
    }
    if (!result.blockers.length) {
      try {
        const state = await (overrides.readCreateState || readCreateState)(args.state);
        if (state?.issueRef) {
          target = parseIssueRef(state.issueRef);
          if (target.repository !== args.target) throw new Error('State issue ' + state.issueRef + ' does not belong to ' + args.target + '.');
          if (state.classification && !sameClassification(state.classification, checked.classification)) throw new Error('State classification differs from this retry.');
          if (state.title && state.title !== args.title) throw new Error('State title differs from this retry.');
          if (state.owner && state.owner !== requiredOwner(args.target, args.owner)) throw new Error('State owner differs from this retry.');
          if (state.bodySha256 && state.bodySha256 !== createHash('sha256').update(suppliedBody).digest('hex')) throw new Error('State body differs from this retry.');
          // A checkpoint written before #218 has no initialStatus: it was a Backlog create.
          if ((state.initialStatus ?? INITIAL_STATUS) !== args.initialStatus) throw new Error('State initial Status differs from this retry.');
          checkpoint = state;
          result.applied.push('resume-existing-issue');
        } else if (state) {
          throw new Error('Create checkpoint exists without issue identity; creation outcome is uncertain. Recover the issue manually before retrying to avoid a duplicate.');
        } else {
          const body = suppliedBody;
          const owner = requiredOwner(args.target, args.owner);
          const bodySha256 = createHash('sha256').update(body).digest('hex');
          const reserveState = overrides.reserveCreateState || reserveCreateState;
          await reserveState(args.state, {
            schemaVersion: 1,
            repository: args.target,
            classification: checked.classification,
            title: args.title, owner, bodySha256, initialStatus: args.initialStatus,
            phase: 'reserved-before-create',
            reservedAt: new Date().toISOString(),
          });
          result.applied.push('create-checkpoint-reserved');

          const created = await (overrides.createIssue || createIssue)(client, config, args.target, checked.classification, { title: args.title, body, selectedOwner: args.owner });
          if (!Number.isInteger(created?.number)) throw new Error('Create API did not return an issue number.');
          target = { repository: args.target, number: created.number };
          checkpoint = {
            schemaVersion: 1, repository: args.target, issueRef: key(args.target, created.number),
            issueUrl: created.html_url || created.url || null, classification: checked.classification,
            title: args.title, owner, bodySha256, initialStatus: args.initialStatus, createdAt: new Date().toISOString(),
          };
          await writeState(args.state, checkpoint);
          result.applied.push('issue-created-and-identity-persisted');
        }
      } catch (error) { result.blockers.push('Create/resume failed: ' + error.message); }
    }
  }

  if (!result.blockers.length && target) {
    result.issue = key(target.repository, target.number);
    const readIssue = overrides.readIssueSnapshot || readIssueSnapshot;
    const readProject = overrides.readProjectSnapshot || readProjectSchema;
    const readIssueItems = overrides.readIssueProjectItems || readIssueProjectItems;
    // Project #5 membership and Status authority (.github#328): the Issue's own projectItems. The schema-only
    // Project read (readProject) supplies the Project identity, field schema and mutation coordinates.
    const readIssueRows = () => readIssueItems(client, target.repository, target.number, config.project.number, config.organization);
    try {
      let snapshot = await readIssue(client, target.repository, target.number);
      let project = global.project;
      let issueItems = null;
      let issueItemsError = null;
      try { issueItems = await readIssueRows(); }
      catch (error) { issueItemsError = error.message || String(error); }
      let statusWritten = false; // this run wrote the initial Status (checked again at the final read-back)
      const plan = buildReconcilePlan({ config, repository: target.repository, number: target.number, classification: checked.classification, snapshot, project, issueItems, issueItemsError, selectedOwner: args.owner, initialStatus: args.initialStatus });
      result.plan = plan;
      result.blockers.push(...plan.blockers);
      if (!result.blockers.length && args.mode === 'plan') result.action = plan.action;
      if (!result.blockers.length && args.mode === 'apply') {
        const metadata = plan.operations.filter((op) => op.kind === 'setIssueField' || op.kind === 'setIssueType');
        const assign = plan.operations.find(op => op.kind === 'addAssignee');
        if (metadata.length) {
          try { await (overrides.writeIssueMetadata || writeIssueMetadata)(client, target.repository, target.number, metadata); result.applied.push('issue-metadata'); }
          catch (error) { result.blockers.push('Issue metadata write failed: ' + error.message); }
        }
        if (!result.blockers.length && assign) {
          try {
            await (overrides.addAssignee || addRequiredAssignee)(client, target.repository, target.number, assign.login);
            result.applied.push('native-assignee:' + assign.login);
          } catch (error) { result.blockers.push('Native assignee write failed: ' + error.message); }
        }
        if (!result.blockers.length) {
          try {
            snapshot = await readIssue(client, target.repository, target.number);
            const check = buildReconcilePlan({ config, repository: target.repository, number: target.number, classification: checked.classification, snapshot, project, issueItems, issueItemsError, selectedOwner: args.owner, initialStatus: args.initialStatus });
            const remaining = check.operations.filter((op) => op.kind === 'setIssueField' || op.kind === 'setIssueType');
            if (remaining.length || check.operations.some(op => op.kind === 'addAssignee') || check.blockers.length) result.blockers.push('Issue metadata/assignee read-back did not confirm canonical state: ' + check.blockers.join(' '));
          } catch (error) { result.blockers.push('Issue metadata read-back failed: ' + error.message); }
        }
        if (!result.blockers.length) {
          try {
            project = await readProject(client, config);
            const projectBlockers = verifyProjectSnapshot(config, project);
            if (projectBlockers.length) throw new Error(projectBlockers.join(' '));
            // Every membership/Status read below is Issue-side and counts only non-archived items.
            const readMembership = async () => issueMembership(await readIssueRows(), target.repository, target.number);
            const initial = await readMembership();
            let memberships = initial.live;
            if (memberships.length > 1) throw new Error('Project #' + config.project.number + ' has duplicate membership (' + memberships.length + ' items on the Issue).');
            if (!memberships.length && initial.archived.length) throw new Error(archivedOnlyReason(config, target.repository, target.number, initial.archived.length));

            const membershipAttempts = overrides.projectMembershipReadAttempts ?? MEMBERSHIP_READ_ATTEMPTS;
            const membershipBudgetMs = overrides.projectMembershipReadBudgetMs ?? MEMBERSHIP_READ_BUDGET_MS;
            const statusAttempts = overrides.projectStatusReadAttempts ?? 6;
            const delayMs = overrides.projectMembershipReadDelayMs ?? 2000;
            const sleep = overrides.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
            const now = overrides.now || (() => Date.now());
            let statusInitialized = false;
            // Todo override (#236). The item id this create added comes from the checkpoint (a resume) or the add
            // below; an older checkpoint has none, so such an item is never treated as ours and never overridden.
            let ourItemId = args.operation === 'create' ? checkpoint?.addedItemId || null : null;
            // Adopt the single item found after an add that was requested (addRequestedAt persisted before the
            // mutation) but whose id was never recorded, for example after a process kill between the two.
            const adoptRequestedAdd = async (itemId) => {
              if (args.operation !== 'create' || ourItemId || !checkpoint?.addRequestedAt || !itemId) return;
              try { await persistCheckpoint({ addedItemId: itemId }); }
              catch (error) { throw new Error('Create checkpoint could not record the added Project item ' + itemId + ': ' + error.message); }
              ourItemId = itemId;
            };
            // The one Todo write (override or direct): flags first so the receipt is accurate, then the checkpoint.
            const writeTodo = async (itemId, appliedEntry) => {
              await (overrides.initializeProjectStatus || initializeProjectStatus)(client, config, project, itemId, 'Todo');
              result.applied.push(appliedEntry);
              statusInitialized = true;
              statusWritten = true;
              try { await persistCheckpoint({ todoWritten: true }); }
              catch (error) { throw new Error('Create checkpoint could not record the Todo write on Project item ' + itemId + ': ' + error.message); }
            };
            const persistCheckpoint = async (fields) => {
              if (args.operation !== 'create' || !checkpoint) return;
              checkpoint = { ...checkpoint, ...fields };
              await writeState(args.state, checkpoint);
            };

            const pendingReturn = async (code, detail) => {
              // Retryable, not a blocker: the next drain re-runs the same idempotent reconcile.
              result.pending = { code, detail };
              result.action = 'pending-readback';
              await emit(result, args, persist, env);
              process.exitCode = 2;
              return result;
            };

            if (memberships.length) {
              result.applied.push('project-membership:already-present');
            } else {
              // No live item on the Issue side (archived-only was refused above): add one.
              if (args.operation === 'create') {
                // Persisted BEFORE the add: a kill between the add and the id checkpoint must not lose "we added it".
                try { await persistCheckpoint({ addRequestedAt: new Date(now()).toISOString() }); }
                catch (error) { throw new Error('Create checkpoint could not record the Project add request: ' + error.message); }
              }
              const knownItemId = (await (overrides.addProjectMembership || addProjectMembership)(client, project, snapshot)) || null;
              result.applied.push('project-membership');
              if (knownItemId && args.operation === 'create') {
                // Persisted before anything else so a resume can still tell this create added the item.
                try {
                  await persistCheckpoint({ addedItemId: knownItemId });
                } catch (error) { throw new Error('Create checkpoint could not record the added Project item ' + knownItemId + ': ' + error.message); }
                ourItemId = knownItemId;
              }
              // Status is initialised on the item id the add returned, before the Issue side shows it.
              // A Todo on an item this create added is written later, after the built-in Backlog was awaited.
              const deferTodo = args.initialStatus === 'Todo' && ourItemId && knownItemId === ourItemId;
              if (knownItemId && !deferTodo) {
                await (overrides.initializeProjectStatus || initializeProjectStatus)(client, config, project, knownItemId, args.initialStatus);
                result.applied.push('status:' + args.initialStatus);
                statusInitialized = true;
                statusWritten = true;
              }

              const startedAt = now();
              for (let attempt = 0; attempt < membershipAttempts; attempt += 1) {
                memberships = (await readMembership()).live;
                if (memberships.length !== 0) break;
                if (attempt + 1 >= membershipAttempts || now() - startedAt + delayMs > membershipBudgetMs) break;
                await sleep(delayMs);
              }

              if (!memberships.length) {
                // The add succeeded but the Issue side has not shown the item within the budget. The next
                // drain re-reads the Issue side first and never adds a second item once it is visible there.
                return pendingReturn(PENDING_READBACK_CODE,
                  'Project #' + config.project.number + ' membership for ' + key(target.repository, target.number)
                    + ' is not visible on the Issue side after ' + Math.round((now() - startedAt) / 1000)
                    + ' s. Retry the same intake later; nothing is re-added once the Issue shows the item.');
              }
            }

            if (memberships.length > 1) throw new Error('Project #' + config.project.number + ' has duplicate membership (' + memberships.length + ' items).');
            if (memberships.length === 1) await adoptRequestedAdd(memberships[0].id);
            const ours = args.initialStatus === 'Todo' && memberships.length === 1 && ourItemId !== null && memberships[0].id === ourItemId;
            const todoWrittenBefore = ours && checkpoint?.todoWritten === true;
            let overrideNote = null; // success note, set on the result only after the settle confirms Todo
            let todoSettle = todoWrittenBefore; // re-read once more after the pause before trusting a Todo we wrote
            if (ours && !todoWrittenBefore && !memberships[0].status) {
              // The built-in Backlog normally lands within seconds of the add: wait for any Status (bounded).
              const waitBudgetMs = overrides.todoOverrideWaitBudgetMs ?? TODO_OVERRIDE_WAIT_BUDGET_MS;
              const waitStartedAt = now();
              for (let waits = 0; !memberships[0]?.status && waits < MEMBERSHIP_READ_ATTEMPTS && now() - waitStartedAt + delayMs <= waitBudgetMs; waits += 1) {
                await sleep(delayMs);
                memberships = (await readMembership()).live;
                if (memberships.length > 1) throw new Error('Project membership changed while waiting for the built-in Status (' + memberships.length + ' items).');
                // An item briefly missing from the Issue side is tolerated: keep polling within the budget.
              }
              if (!memberships.length) {
                return pendingReturn(PENDING_READBACK_CODE,
                  'Project #' + config.project.number + ' item ' + ourItemId + ' for ' + key(target.repository, target.number)
                    + ' is missing from the Issue side after waiting for the built-in Status. Retry the same intake later; nothing is re-added once the Issue shows the item.');
              }
            }
            if (ours && !memberships[0].status && !statusInitialized && !todoWrittenBefore) {
              // Still empty after the wait: the built-in did not (yet) fire, so Todo is written directly.
              todoSettle = true;
              await writeTodo(memberships[0].id, 'status:Todo');
            } else if (ours && memberships[0].status === 'Backlog' && !statusWritten) {
              if (todoWrittenBefore) {
                result.initialStatusNote = 'Todo override blocked: the item is Backlog again after this intake wrote Todo; it is not overridden twice.';
                throw new Error('Project Status is Backlog after this intake already wrote Todo on item ' + ourItemId + '; the built-in workflow landed again and is not overridden twice. Set the Status manually.');
              }
              {
                // Stale guard: confirm on a fresh Issue-side read right before the one override write.
                const fresh = (await readMembership()).live;
                if (fresh.length !== 1) throw new Error('Project membership changed before the Backlog -> Todo override (' + fresh.length + ' items).');
                memberships = fresh;
                if (fresh[0].status === 'Backlog') {
                  todoSettle = true;
                  overrideNote = 'The Project #5 built-in workflow "Item added to project" set Backlog on the item this run added; it was overridden to the requested Todo (.github#236).';
                  await writeTodo(fresh[0].id, 'status:Todo:override-built-in-backlog');
                }
              }
            }
            if (memberships.length === 1 && !memberships[0].status && !statusInitialized && !ours) {
              await (overrides.initializeProjectStatus || initializeProjectStatus)(client, config, project, memberships[0].id, args.initialStatus);
              result.applied.push('status:' + args.initialStatus);
              statusInitialized = true;
              statusWritten = true;
            }

            if (statusInitialized) {
              for (let attempt = 0; attempt < statusAttempts; attempt += 1) {
                memberships = (await readMembership()).live;
                if (memberships.length > 1) break;
                // After an override the Issue side can still show the old Backlog: wait for the written value.
                if (memberships.length === 1 && memberships[0].status && (!todoSettle || memberships[0].status === 'Todo')) break;
                if (attempt + 1 < statusAttempts) await sleep(delayMs);
              }
            }
            if (todoSettle && memberships.length === 1 && memberships[0].status && memberships[0].status !== 'Todo' && statusWritten) {
              // The Issue side kept showing the old value for every read-back attempt after this run's write.
              result.initialStatusNote = 'Todo override blocked: this run wrote Todo but the read-back still shows ' + memberships[0].status + '; it is not overridden twice.';
              throw new Error('Project Status is ' + memberships[0].status + ' after the Todo write; the Todo was not confirmed and is not overridden twice.');
            }
            if (todoSettle && memberships.length === 1 && memberships[0].status === 'Todo') {
              // Final settle: the built-in may still land late, so pause and confirm Todo once more. No retry loop.
              await sleep(overrides.todoSettleDelayMs ?? TODO_SETTLE_DELAY_MS);
              memberships = (await readMembership()).live;
              if (memberships.length === 1 && memberships[0].status !== 'Todo' && (statusWritten || memberships[0].status === 'Backlog')) {
                result.initialStatusNote = 'Todo override blocked: the item is ' + (memberships[0].status || 'empty') + ' after this intake wrote Todo; it is not overridden twice.';
                throw new Error('Project Status is ' + (memberships[0].status || 'empty') + ' after the Todo write and settle re-read; the built-in workflow landed again and is not overridden twice.');
              }
              if (overrideNote && memberships.length === 1 && memberships[0].status === 'Todo') result.initialStatusNote = overrideNote;
            }

            if (memberships.length !== 1) throw new Error('Project membership read-back count is ' + memberships.length + ', expected exactly 1.');
            if (!memberships[0].status) {
              if (!statusInitialized && !todoWrittenBefore) throw new Error('Project Status read-back is missing after mutation.');
              return pendingReturn(PENDING_STATUS_READBACK_CODE,
                'Project #' + config.project.number + ' Status ' + args.initialStatus + ' is set on item ' + memberships[0].id
                  + ' but the Issue side does not show it yet. Retry the same intake later; Status is initialised only when still absent.');
            }
          } catch (error) { result.blockers.push('Project reconciliation failed: ' + error.message); }
        }
        if (!result.blockers.length) {
          try {
            snapshot = await readIssue(client, target.repository, target.number);
            const finalItems = await readIssueRows();
            const first = verifyFinalState({
              config, repository: target.repository, number: target.number,
              classification: checked.classification, snapshot, project, issueItems: finalItems, selectedOwner: args.owner,
            });
            result.receipt = first.receipt;
            result.blockers.push(...first.blockers);
            if (!result.blockers.length) {
              // A Project read performed before the final Issue fetch can become stale.
              // Re-read every authority (Issue, Project, Issue-side items) and require one unchanged combined revision.
              // Never expose an INTAKE_COMPLETE writer receipt on divergent read-back.
              const [latestIssue, latestProject, latestItems] = await Promise.all([
                readIssue(client, target.repository, target.number),
                readProject(client, config),
                readIssueRows(),
              ]);
              const confirmed = verifyFinalState({
                config, repository: target.repository, number: target.number,
                classification: checked.classification, snapshot: latestIssue,
                project: latestProject, issueItems: latestItems, selectedOwner: args.owner,
              });
              const blockers = [
                ...verifyProjectSnapshot(config, latestProject),
                ...confirmed.blockers,
              ];
              if (confirmed.receipt.revision !== first.receipt.revision) {
                blockers.push('STALE: native Issue/metadata/Project changed during final intake read-back.');
              }
              // The Status this run wrote must read back as written; a Status found already set is preserved as-is.
              if (statusWritten && confirmed.receipt.project?.status !== args.initialStatus) {
                blockers.push('Read-back Project Status is ' + (confirmed.receipt.project?.status || 'missing') + ', expected the initial ' + args.initialStatus + ' written by this run.');
              }
              result.blockers.push(...blockers);
              result.receipt = {
                ...confirmed.receipt,
                status: blockers.length ? 'BLOCKED' : confirmed.receipt.status,
                blockers,
              };
            }
          } catch (error) {
            result.blockers.push('Final read-back failed: ' + error.message);
            if (result.receipt) {
              result.receipt = { ...result.receipt, status: 'BLOCKED', blockers: [...result.blockers] };
            }
          }
        }
        if (!result.blockers.length && args.relationships.length) {
          try {
            const store = overrides.relationshipStore || new GitHubNativeStore(client);
            result.relationships = await declare({ store, issue: key(target.repository, target.number), additions: args.relationships, apply: true });
            result.blockers.push(...result.relationships.blockers.map((blocker) => 'Relationships: ' + blocker));
            if (!result.relationships.blockers.length) result.applied.push('native-relationships');
          } catch (error) { result.blockers.push('Relationships failed: ' + error.message); }
        }
        // Receipt-level answer to "did this run set the initial Status?" (.github#218).
        result.initialStatusApplied = statusWritten;
        const observedStatus = result.receipt?.project?.status ?? null;
        if (!statusWritten && !result.initialStatusNote && observedStatus && observedStatus !== args.initialStatus) {
          result.initialStatusNote = 'Requested initial Status ' + args.initialStatus + ' was not written: the item already had Status ' + observedStatus + ', which is preserved.';
        }
        if (statusWritten && !result.initialStatusNote && observedStatus !== args.initialStatus) {
          result.initialStatusNote = 'Requested initial Status ' + args.initialStatus + ' was written but the final read-back shows ' + (observedStatus || 'no Status') + '; the receipt is BLOCKED.';
        }
        result.action = result.blockers.length ? 'incomplete' : 'complete';
      }
    } catch (error) { result.blockers.push('Issue read failed: ' + error.message); }
  }

  await emit(result, args, persist, env);
  if (result.blockers.length || (args.mode === 'apply' && result.action !== 'complete')) process.exitCode = 2;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error) => { console.error(visibleErrorText(error, process.argv[4]?.split('#')[0])); process.exitCode = 1; });
}
