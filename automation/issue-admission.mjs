#!/usr/bin/env node
// Canonical admission READER. All metadata writes remain in issue-intake.mjs.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubClient, readIssueProjectItems, readIssueSnapshot, readProjectSchema, verifyOrgSchema, verifyProjectSnapshot } from './github-metadata.mjs';
import { dependencyBlockers } from './relationships.mjs';
import { getRepositoryProfile, listRepositories } from './registry.mjs';

export const ADMISSION_CONTRACT = 'chipin-issue-admission/v1';
export const ADMISSION_MAX_AGE_MS = 120_000;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37})$/i;
const ISSUE_REF = /^(ChipIn-one\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/;

// Admission scope is the registry (#183): every repository whose `admission` capability is not
// `off`, with the required owner from its record (`owner: null` means an explicit --owner).
// `registry` defaults to the loaded workflow-registry.yaml; tests pass another one.
export function admissionProfile(repository, registry = undefined) {
  const profile = getRepositoryProfile(repository, registry);
  // Exact spelling only: the registry lookup is case-insensitive, but GitHub resolves mis-cased
  // repository names too, so a mis-cased target must be rejected before any write, as before.
  if (!profile || profile.repository !== repository || profile.capabilities.admission === 'off') return null;
  return profile;
}
export function isAdmissionRepository(repository) { return admissionProfile(repository) !== null; }
export function admissionRepositories() { return listRepositories({ capability: 'admission' }); }
export function requiresExplicitOwner(repository) { return admissionProfile(repository)?.owner === null; }
export function parseAdmissionIssue(value) {
  const match = ISSUE_REF.exec(String(value ?? ''));
  if (!match || !isAdmissionRepository(match[1])) return null;
  return { canonical: match[1] + '#' + match[2], repository: match[1], number: Number(match[2]) };
}
const PLACEHOLDER = /^(?:tbd|todo|n\/a|none|placeholder|coming soon|\.\.\.|-)\s*[.!]?$/i;

// The recognized Issue body section headings (`##` or `###`, case-insensitive; one line, not global: add `g` to
// scan). The contract sections are Problem, Outcome and Acceptance; validateBody requires them and the completion scope rule compares only them
// (`contractProjection` in frontend-production-completion-policy.mjs, .github#350).
export const ISSUE_SECTION_HEADING = /^#{2,3}\s+(Problem|Outcome|Acceptance|Dependencies|References)\s*$/im;
export const CONTRACT_SECTIONS = Object.freeze(['problem', 'outcome', 'acceptance']);

export function validateBody(title, body) {
  const blockers = [];
  if (typeof title !== 'string' || title.trim().length < 8 || PLACEHOLDER.test(title.trim())) blockers.push('Durable Issue title is missing or placeholder.');
  if (typeof body !== 'string' || body.trim().length < 70) blockers.push('Durable Issue body is missing or too short.');
  const sections = {};
  const matches = [...String(body ?? '').matchAll(new RegExp(ISSUE_SECTION_HEADING.source, 'gim'))];
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i];
    const name = current[1].toLowerCase();
    if (sections[name] !== undefined) blockers.push('Repeated Issue section: ' + name + '.');
    sections[name] = String(body).slice(current.index + current[0].length, matches[i + 1]?.index ?? String(body).length).trim();
  }
  for (const key of CONTRACT_SECTIONS) {
    if (!sections[key] || sections[key].length < 15 || PLACEHOLDER.test(sections[key])) blockers.push('Issue body needs substantive ## ' + key + '.');
  }
  if (sections.acceptance && !/^(?:\s*[-*]\s+(?:\[[ xX]\]\s*)?\S|\s*\d+[.)]\s+\S)/m.test(sections.acceptance)) {
    blockers.push('Acceptance must contain verifiable checklist/list items.');
  }
  return blockers;
}

export function requiredOwner(repository, selectedOwner = null) {
  const profile = admissionProfile(repository);
  if (!profile) throw new Error('Unsupported admission repository: ' + repository);
  const fixed = profile.owner;
  if (fixed && selectedOwner && selectedOwner !== fixed) throw new Error('Owner policy conflict: ' + repository + ' requires ' + fixed + '.');
  if (fixed) return fixed;
  if (!LOGIN.test(selectedOwner || '')) throw new Error(repository + ' requires an explicitly selected --owner GitHub login (registry owner is null).');
  return selectedOwner;
}

function observedFields(config, snapshot) {
  const blockers = [];
  const fields = {};
  for (const [name, field] of Object.entries(config.issueFields)) {
    const rows = (snapshot?.issueFieldValues ?? []).filter(row => Number(row?.issue_field_id) === field.id);
    fields[name] = rows.length === 1 ? rows[0]?.single_select_option?.name ?? rows[0]?.value ?? null : null;
    if (rows.length > 1) blockers.push('Ambiguous ' + name + ' Issue Field read-back.');
  }
  return { fields, blockers };
}

export function verifyAdmission({ config, repository, number, selectedOwner = null, snapshot, project, issueItems = null, membershipSource = 'issue', checkedAt = new Date().toISOString(), expectedRevision = null, allowTerminalReconciliation = false, enforceDependencies = false }) {
  const blockers = [];
  let owner = null;
  try { owner = requiredOwner(repository, selectedOwner); } catch (error) { blockers.push(error.message); }
  const issue = snapshot?.issue;
  if (!issue || issue.number !== number || issue.pull_request) blockers.push('Unreadable or mismatched native Issue identity.');
  // Native closure is terminal authority for admission. The canonical writer may
  // separately audit an already-completed Done mirror, never authorize new work.
  if (issue && issue.state !== 'open' &&
      !(allowTerminalReconciliation && issue.state === 'closed' && issue.state_reason === 'completed')) {
    blockers.push('Native Issue must be open for task admission (state ' + (issue.state ?? 'unreadable') + '/' + (issue.state_reason ?? 'unknown') + ').');
  }
  if (issue?.repository_url && !issue.repository_url.endsWith('/' + repository)) blockers.push('Native Issue repository identity mismatch.');
  if (!issue?.node_id || !issue?.updated_at) blockers.push('Issue node_id/updated_at unavailable for revision-bound admission.');
  blockers.push(...validateBody(issue?.title, issue?.body));
  if (snapshot?.relationsReadable !== true) blockers.push('Issue native relationships are unreadable.');
  // Execution gate only (readAdmission); intake completeness must not depend on an open blocker.
  if (enforceDependencies) blockers.push(...dependencyBlockers(snapshot, repository));
  const actualOwners = (issue?.assignees ?? []).map(user => user?.login).filter(Boolean);
  if (!Array.isArray(issue?.assignees)) blockers.push('Native assignees are unreadable.');
  if (owner && !actualOwners.includes(owner)) blockers.push('Required native assignee ' + owner + ' is missing.');
  const type = issue?.type?.name ?? null;
  if (!Object.hasOwn(config.issueTypes ?? {}, type)) blockers.push('Native Issue Type missing or unsupported: ' + (type || 'missing') + '.');
  const observed = observedFields(config, snapshot);
  blockers.push(...observed.blockers);
  for (const field of ['Priority', 'Severity']) {
    const value = observed.fields[field];
    if (field === 'Priority' || type === 'Bug' || value != null) {
      if (!config.issueFields[field]?.options.includes(value)) blockers.push('Native ' + field + ' missing or unsupported: ' + (value || 'missing') + '.');
    }
  }
  blockers.push(...verifyProjectSnapshot(config, project));
  // Membership and Status come from the Issue-side projectItems read (`issueItems`, .github#326):
  // the organization Project items listing can omit items added hours earlier while reporting
  // itself complete. Archived items never count. A missing or non-array `issueItems` fails closed
  // (count 0). The intake writer read-back (verifyFinalState) uses the same source (.github#328);
  // `project.items` is never counted, and any other `membershipSource` blocks.
  if (membershipSource !== 'issue') blockers.push('Unsupported Project #5 membership source.');
  const rows = membershipSource === 'issue' && Array.isArray(issueItems) ? issueItems : [];
  if (rows.some(row => typeof row?.archived !== 'boolean')) blockers.push('Project #5 Issue-side item archived state unreadable.');
  const items = rows.filter(row => row?.archived === false && row.repository === repository && row.number === number);
  if (items.length !== 1) blockers.push('Project #5 membership count ' + items.length + ', expected one.');
  const status = items.length === 1 ? items[0].status : null;
  if (!config.project.statusValues.includes(status)) blockers.push('Project #5 Status missing or unsupported.');
  if (status === 'Done' && !(issue?.state === 'closed' && issue?.state_reason === 'completed')) blockers.push('Done requires native closed/completed.');
  if (issue?.state === 'closed' && issue?.state_reason === 'completed' && status !== 'Done') blockers.push('Closed/completed Issue requires derived Project Done.');
  const revision = createHash('sha256').update(JSON.stringify({
    repository, number, title: issue?.title, body: issue?.body,
    updatedAt: issue?.updated_at, type, priority: observed.fields.Priority,
    severity: observed.fields.Severity, actualOwners: [...actualOwners].sort(),
    projectId: project?.id, itemId: items[0]?.id, status, milestone: issue?.milestone?.number ?? null,
    // Native relationships are part of the Issue revision even when updated_at is unchanged.
    relationsReadable: snapshot?.relationsReadable === true,
    blockedBy: [...(snapshot?.blockedBy ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    blocking: [...(snapshot?.blocking ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    parent: snapshot?.parent ?? null,
    subIssues: [...(snapshot?.subIssues ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  })).digest('hex');
  if (expectedRevision && revision !== expectedRevision) blockers.push('STALE: Issue/metadata/ownership/Project revision changed.');
  if (!Number.isFinite(Date.parse(checkedAt)) || Math.abs(Date.now() - Date.parse(checkedAt)) > ADMISSION_MAX_AGE_MS) blockers.push('STALE: admission read-back outside freshness window.');
  const receipt = {
    contractVersion: ADMISSION_CONTRACT,
    status: blockers.length ? 'BLOCKED' : 'INTAKE_COMPLETE',
    issue: repository + '#' + number,
    issueUrl: issue?.html_url ?? null,
    revision, issueUpdatedAt: issue?.updated_at ?? null, checkedAt,
    issueType: type, fields: observed.fields,
    assignees: actualOwners, requiredAssignee: owner,
    project: { number: config.project.number, itemId: items[0]?.id ?? null, membershipCount: items.length, status },
    milestone: issue?.milestone?.title ?? null, blockers,
  };
  return { blockers, receipt };
}

async function readOrgSchema(client, config) {
  const [fields, types] = await Promise.all([
    client.listAll('/orgs/' + config.organization + '/issue-fields'),
    client.request('/orgs/' + config.organization + '/issue-types'),
  ]);
  return verifyOrgSchema(config, fields, types);
}

export async function readAdmission({ client, config, repository, number, selectedOwner = null, expectedRevision = null, overrides = {} }) {
  const blockers = [];
  // Blocker Project Status is read from the canonical Project (.github#307); see dependencyBlockers().
  const blockerProject = { projectNumber: config.project.number, organization: config.organization };
  // Project #5 membership/Status authority (.github#326): the Issue's own projectItems, not the org listing.
  const readItems = async () => {
    const rows = await (overrides.readIssueProjectItems ?? readIssueProjectItems)(client, repository, number, config.project.number, config.organization);
    if (!Array.isArray(rows)) throw new Error('non-array result');
    return rows;
  };
  // The Project is read for its identity and field schema only (.github#381), never its items. The override
  // keeps its historical name: callers may pass a full readProjectSnapshot result, whose items are ignored.
  const readProject = () => (overrides.readProjectSnapshot ?? readProjectSchema)(client, config);
  let project, snapshot, issueItems = null;
  try { blockers.push(...await (overrides.readOrgSchema ?? readOrgSchema)(client, config)); }
  catch (error) { blockers.push('Organization schema unreadable: ' + error.message); }
  try { project = await readProject(); }
  catch (error) { blockers.push('Project #5 unreadable: ' + error.message); }
  try { issueItems = await readItems(); }
  catch (error) { blockers.push('Project #5 Issue-side items unreadable: ' + error.message); }
  try { snapshot = await (overrides.readIssueSnapshot ?? readIssueSnapshot)(client, repository, number, blockerProject); }
  catch (error) { blockers.push('Native Issue unreadable: ' + error.message); }
  const result = verifyAdmission({ config, repository, number, selectedOwner, snapshot, project, issueItems, expectedRevision, enforceDependencies: true });
  blockers.push(...result.blockers);
  if (!blockers.length) {
    try {
      // A second native Issue GET alone misses field, relationship and Project Status drift.
      // Re-read every authority (Issue, Project, Issue-side items) and compare the full exact-Issue revision.
      const [latest, latestProject, latestItems] = await Promise.all([
        (overrides.readIssueSnapshot ?? readIssueSnapshot)(client, repository, number, blockerProject),
        readProject(),
        readItems(),
      ]);
      const confirmed = verifyAdmission({
        config, repository, number, selectedOwner,
        snapshot: latest, project: latestProject, issueItems: latestItems, checkedAt: result.receipt.checkedAt,
        expectedRevision: result.receipt.revision,
        enforceDependencies: true,
      });
      if (confirmed.blockers.length) {
        blockers.push('STALE: canonical state changed during admission read-back: ' + confirmed.blockers.join('; '));
      }
    } catch (error) { blockers.push('Second canonical read-back failed: ' + error.message); }
  }
  return { ...result, blockers, receipt: { ...result.receipt, status: blockers.length ? 'BLOCKED' : 'INTAKE_COMPLETE', blockers } };
}

export function assertFreshReceipt(receipt, { issue, revision = null, now = Date.now() } = {}) {
  if (receipt?.contractVersion !== ADMISSION_CONTRACT || receipt?.status !== 'INTAKE_COMPLETE') throw new Error('INTAKE_COMPLETE admission receipt required; queued/legacy/blocked is not sufficient.');
  if (receipt.issue !== issue || (revision && receipt.revision !== revision)) throw new Error('Admission identity/revision mismatch.');
  if (!Number.isFinite(Date.parse(receipt.checkedAt)) || now - Date.parse(receipt.checkedAt) > ADMISSION_MAX_AGE_MS || now < Date.parse(receipt.checkedAt)) throw new Error('STALE admission receipt.');
  if (receipt.blockers?.length) throw new Error('Admission receipt has blockers.');
  return true;
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || !argv[i + 1]) throw new Error('Expected --issue, --owner (KB), --expected-revision, --output, --config.');
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = args(argv);
  const parsed = parseAdmissionIssue(opts.issue ?? '');
  if (!parsed) throw new Error('Exact --issue owner/repo#number in a registry repository with admission on is required.');
  const config = JSON.parse(await readFile(resolve(opts.config ?? 'automation/metadata-migration.config.json'), 'utf8'));
  const result = await readAdmission({
    client: new GitHubClient(env.GITHUB_TOKEN), config, repository: parsed.repository, number: parsed.number,
    selectedOwner: opts.owner ?? null, expectedRevision: opts['expected-revision'] ?? null,
  });
  if (opts.output) await writeFile(resolve(opts.output), JSON.stringify(result.receipt, null, 2) + '\n');
  else process.stdout.write(JSON.stringify(result.receipt, null, 2) + '\n');
  if (result.blockers.length) process.exitCode = 2;
  return result.receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
