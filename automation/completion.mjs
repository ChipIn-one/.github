// Completion engine driven by the registry strategy (docs/workflow/completion.md, task .github#179).
//
// One entry point for every repository whose registry record says `capabilities.completion: automatic`;
// the record's top-level `completion` picks the strategy:
//   production-merge   — the frontend rule, delegated unchanged to frontend-production-completion.mjs
//                        (merge to the integration branch is not completion; a merged release PR
//                        integration -> promotion whose head contains the merge commit is);
//   integration-merge  — `.github` and the knowledge base: an Issue closes once every Development-linked
//                        PR is merged into the integration branch and that merge commit is still reachable
//                        from the branch head;
//   deployment-receipt — every integration-merge gate, plus (.github#212) every linked PR's merge commit is
//                        contained in a valid production receipt: a GitHub Deployment of the registry
//                        `productionEvidence` environment (one exact name or a list of exact names, .github#287)
//                        and creator whose newest status is `success` and whose SHA is on the integration branch.
//                        Merged but not yet received -> `awaiting-production`.
//                        With `productionEvidence.verifier: workflow-run` (chipin-backend#184) the receipt is
//                        written by our own workflow, so it is also proven against its workflow run, and only
//                        the latest receipt counts (what runs in production); an untrusted latest receipt leaves
//                        every candidate open (`production-evidence-untrusted`).
//                        Per-environment evidence (.github#337, chipin-frontend Workers receipts): `productionEvidence`
//                        is a list of entries, each with its own names, creator and optional verifier; only the newest
//                        Deployment across all their names counts, validated for the entry that names its environment
//                        (no fallback, any creator is a candidate, so a forged newer record stalls rather than hides).
// All strategies share the fail-closed gates: native Development link as identity, complete pagination,
// same-repository PRs only, no linked branches, no open blockers, no incomplete sub-issues, no scope change
// after the last merge (timeline + body-revision history, .github#178), stale-snapshot check before the
// only mutation (`state=closed`, `state_reason=completed`), never reopen, never set Project Status except
// the existing repair of an open Issue that still shows derived `Done`, and, for production-merge and
// deployment-receipt with `awaitingRelease` on (.github#180, #212), `Todo`/`In Progress` -> `Awaiting release`
// for Issues whose decision is `awaiting-production` and that pass the strategy's re-check
// (evaluateAwaitingReleaseCandidate / deploymentReceiptAwaitingVerifier; setAwaitingReleaseStatus). Status is
// never an input of the close decision.
// The one other write (.github#263, earlyCloseComment): for production-merge and deployment-receipt, one explanatory
// comment (marker EARLY_CLOSE_COMMENT_MARKER, upserted) on each Issue closed by hand while a linked merge is not yet
// in production (reconcileEarlyCloseComments); the Issue itself is never reopened or edited.
// With `releasedOpenList` on (.github#387; deployment-receipt with Project reconciliation), after the closing pass one
// list Issue of released but still open Issues is kept in the repository (released-open-list.mjs). That Issue itself is
// never evaluated, closed or moved as work.
import fs from "node:fs";
import process from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { GitHubClient, readProjectSnapshot } from "./github-metadata.mjs";
import { WITHHELD, isPublicRepository, isPublicRun, isPublishable, OwnError, visibleErrorText, withheldError } from "./public-output.mjs";
import { AUTOMATIC_COMPLETION_STRATEGIES, loadRegistry, requireRepositoryProfile } from "./registry.mjs";
import {
  closeIssueAsCompleted,
  compareContainsCommit,
  readOpenFrontendIssues as readOpenIssues,
  readProductionReleases,
  readRequiredRelationships,
  readScopeHistory,
  reconcileOpenDoneProjectStatus,
  runCompletionSweep as runProductionMergeSweep,
} from "./frontend-production-completion.mjs";
import {
  INTEGRATION_BRANCH as FRONTEND_INTEGRATION_BRANCH,
  PRODUCTION_BRANCH as FRONTEND_PRODUCTION_BRANCH,
  evaluateRequiredRelationships,
  resolveScopeFreshnessFloor,
  unreconciledDeclaredBlockers,
} from "./frontend-production-completion-policy.mjs";
import { LINKED_PULL_REQUEST_FIELDS, countedLinkedPullRequests } from "./known-accounts.mjs";
import { publicErrorText, readListRows, selectReleasedOpenIssues, writeReleasedOpenList } from "./released-open-list.mjs";

export const COMPLETION_CONTRACT = "chipin-completion/v1";
const SHA_PATTERN = /^[0-9a-f]{40}$/u;

export const AWAITING_RELEASE_STATUS = "Awaiting release";
// Only these Statuses move to Awaiting release; Done (derived mirror), Backlog and anything else stay as they are.
const AWAITING_RELEASE_SOURCES = Object.freeze(["Todo", "In Progress"]);

// Same shape as PROJECT_ITEM_STATUS_QUERY / SET_PROJECT_STATUS of frontend-production-completion.mjs, which
// does not export them (that module stays unchanged).
const PROJECT_ITEM_STATUS_QUERY = [
  "query CompletionProjectItemStatus($itemId: ID!) {",
  "  node(id: $itemId) {",
  "    __typename",
  "    ... on ProjectV2Item {",
  "      id",
  "      fieldValueByName(name: \"Status\") {",
  "        __typename",
  "        ... on ProjectV2ItemFieldSingleSelectValue { name }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const SET_PROJECT_STATUS = [
  "mutation SetCompletionAwaitingRelease($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {",
  "  updateProjectV2ItemFieldValue(input: {",
  "    projectId: $projectId, itemId: $itemId, fieldId: $fieldId,",
  "    value: { singleSelectOptionId: $optionId }",
  "  }) { projectV2Item { id } }",
  "}",
].join("\n");

export class CompletionBlocked extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "CompletionBlocked";
    this.code = code;
  }
}

function blocked(code, message, options) {
  return new CompletionBlocked(code, message, options);
}

function leaveOpen(code, detail) {
  return { action: "leave-open", code, detail };
}

function latestTimestamp(values) {
  const valid = values
    .filter((value) => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  return valid[0] ?? null;
}

function isAfter(left, right) {
  if (!left || !right) return false;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  return Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime > rightTime;
}

function splitRepository(repository) {
  const [owner, repo, extra] = String(repository ?? "").split("/");
  if (!owner || !repo || extra) throw blocked("INVALID_REPOSITORY", "Invalid repository identity: " + repository);
  return { owner, repo };
}

/**
 * integration-merge: decide one open Issue.
 *
 * `issue` is the normalized candidate (readOpenIssues + readRequiredRelationships). Every Development-linked
 * PR must be a same-repository PR merged into `integrationBranch` whose merge commit is contained in
 * `integrationHeadSha` (containsCommit); then the scope-freshness rule of .github#178 applies unchanged.
 */
export async function evaluateIssueForIntegrationCompletion(issue, {
  repository,
  integrationBranch,
  integrationHeadSha,
  containsCommit,
  readScopeHistory: readHistory,
  countEveryReopenAfterMerge = true,
} = {}) {
  if (typeof repository !== "string" || typeof integrationBranch !== "string" || !integrationBranch) {
    throw new Error("repository and integrationBranch are required");
  }
  if (!SHA_PATTERN.test(String(integrationHeadSha ?? ""))) {
    throw new Error("integrationHeadSha must be a full 40-character SHA");
  }
  if (typeof containsCommit !== "function") throw new Error("containsCommit callback is required");

  if (issue.state !== "OPEN") {
    return leaveOpen("already-closed", "Issue is already closed; automation never reopens it.");
  }

  const relationshipBlocker = evaluateRequiredRelationships(issue);
  if (relationshipBlocker) return relationshipBlocker;

  if (issue.linkedBranchCount > 0) {
    return leaveOpen(
      "development-branch-pending",
      "Development still contains " + issue.linkedBranchCount
        + " linked branch(es). Convert the required work to PR evidence before automatic completion.",
    );
  }

  if (issue.linkedPullRequestTotalCount === 0) {
    return leaveOpen(
      "missing-development",
      "No native Development-linked PR is present. Link the implementation PR in the Issue Development section; plain references are not completion evidence.",
    );
  }

  if (issue.linkedPullRequests.length !== issue.linkedPullRequestTotalCount) {
    return leaveOpen(
      "ambiguous-development",
      "Native Development linkage is incomplete: read " + issue.linkedPullRequests.length
        + " of " + issue.linkedPullRequestTotalCount + " linked PR(s).",
    );
  }

  const identities = new Set();
  const mergedAtValues = [];
  const receipts = [];

  for (const pullRequest of issue.linkedPullRequests) {
    const identity = (pullRequest.repository ?? "unknown") + "#" + pullRequest.number;
    if (identities.has(identity)) {
      return leaveOpen("ambiguous-development", "Duplicate Development PR identity: " + identity + ".");
    }
    identities.add(identity);

    if (pullRequest.repository !== repository) {
      return leaveOpen(
        "ambiguous-development",
        "Linked PR " + identity + " is outside " + repository + "; v1 will not guess cross-repository completion.",
      );
    }
    if (pullRequest.headRepository !== repository) {
      return leaveOpen(
        "ambiguous-development",
        "Linked PR #" + pullRequest.number + " comes from " + (pullRequest.headRepository ?? "an unknown repository")
          + ", not from " + repository + "; fork pull requests are not completion evidence.",
      );
    }

    if (!pullRequest.mergedAt || !pullRequest.mergeCommitSha) {
      return leaveOpen(
        "implementation-not-merged",
        "Linked PR #" + pullRequest.number + " is not merged with readable merge evidence.",
      );
    }

    if (pullRequest.baseRefName !== integrationBranch) {
      return leaveOpen(
        "ambiguous-development",
        "Linked PR #" + pullRequest.number + " targets unsupported base "
          + (pullRequest.baseRefName ?? "unknown") + "; expected the integration branch " + integrationBranch + ".",
      );
    }

    if (!SHA_PATTERN.test(String(pullRequest.mergeCommitSha))) {
      return leaveOpen(
        "implementation-not-merged",
        "Linked PR #" + pullRequest.number + " has an unreadable merge commit.",
      );
    }

    if (!(await containsCommit(pullRequest.mergeCommitSha, integrationHeadSha))) {
      return leaveOpen(
        "integration-history-diverged",
        "Linked PR #" + pullRequest.number + " merge commit " + pullRequest.mergeCommitSha.slice(0, 7)
          + " is not contained in the current " + integrationBranch + " head " + integrationHeadSha.slice(0, 7)
          + "; the branch history changed after the merge, a human decides.",
      );
    }

    mergedAtValues.push(pullRequest.mergedAt);
    receipts.push("PR #" + pullRequest.number + " merged into " + integrationBranch
      + " (" + pullRequest.mergeCommitSha.slice(0, 7) + ").");
  }

  if (issue.scopeHistory === undefined && typeof readHistory === "function") {
    const history = await readHistory(issue);
    issue = { ...issue, scopeHistory: history && typeof history === "object" ? history : null };
  }
  const freshness = resolveScopeFreshnessFloor(issue, mergedAtValues);
  if (freshness.blocker) return freshness.blocker;

  // The #178 refinement ignores a reopen that undoes an early manual close made after the merge, because
  // on the frontend the release (and the automatic close) comes later. With integration-merge the merge
  // itself is terminal evidence and the integration branch is the default branch, so GitHub's native
  // auto-close (or the engine) closes right after the merge; a human reopen after that means "not done":
  // every reopen after the last merge counts, and the Issue stays open until a fresh linked PR merges.
  // deployment-receipt passes countEveryReopenAfterMerge: false (.github#334): its completion waits for a
  // production receipt, so the #178 refinement in resolveScopeFreshnessFloor decides alone.
  const lastMergedAt = latestTimestamp(mergedAtValues);
  const lateReopens = (countEveryReopenAfterMerge ? (issue.scopeHistory?.reopenedAt ?? []) : [])
    .filter((reopenedAt) => isAfter(reopenedAt, lastMergedAt))
    .map((reopenedAt) => ({ at: reopenedAt, kind: "reopened" }));
  // Without the strict rule the caller still has to judge each reopen the #178 rule ignored: the close it undoes
  // came after every merge, but was that close before production? (.github#334; deployment-receipt decides.)
  const ignoredReopens = countEveryReopenAfterMerge ? [] : ignoredLateReopens(issue.scopeHistory, lastMergedAt);
  const reasons = [...(freshness.reasons ?? []), ...lateReopens]
    .filter((reason) => lastMergedAt === null || isAfter(reason.at, lastMergedAt));
  const hasFreshImplementationEvidence = reasons.length === 0
    && (freshness.floor === null || mergedAtValues.some((mergedAt) => isAfter(mergedAt, freshness.floor)));
  if (!hasFreshImplementationEvidence) {
    const described = [...new Map(reasons.map((reason) => [reason.kind + reason.at, reason])).values()]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((reason) => reason.kind + " at " + reason.at);
    return leaveOpen(
      "scope-changed-after-implementation",
      "The Issue was edited or reopened after all currently linked implementation PRs merged"
        + (described.length > 0 ? " (" + described.join(", ") + ")" : "")
        + ". Link and merge fresh required implementation evidence before automatic completion.",
    );
  }

  const decision = { action: "close-completed", code: "integration-complete", detail: receipts.join(" ") };
  return countEveryReopenAfterMerge ? decision : { ...decision, ignoredReopens };
}

/**
 * Reopens after the last merge that the #178 rule of resolveScopeFreshnessFloor ignored (a preceding close and no
 * merge between that close and the reopen), each with the close it undoes: `[{ reopenedAt, closedAt }]`.
 */
function ignoredLateReopens(history, lastMergedAt) {
  if (!history || history.readable !== true || lastMergedAt === null) return [];
  const closes = (history.closedAt ?? []).filter((value) => typeof value === "string");
  return (history.reopenedAt ?? [])
    .filter((reopenedAt) => isAfter(reopenedAt, lastMergedAt))
    .map((reopenedAt) => ({
      reopenedAt,
      closedAt: closes.filter((closedAt) => !isAfter(closedAt, reopenedAt))
        .sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null,
    }))
    // the floor rule already counted a reopen without a preceding close or with a merge after that close
    .filter((entry) => entry.closedAt !== null && !isAfter(lastMergedAt, entry.closedAt));
}

/**
 * Fail closed when the token cannot see every sub-issue: the REST list only returns Issues the token may
 * read (private cross-repository sub-issues disappear), while `sub_issues_summary.total` counts them all.
 */
export async function readSubIssueTotal(client, repository, number) {
  return (await readIssueRecord(client, repository, number)).subIssueTotal;
}

// One REST read of the Issue: the sub-issue total (above) and the current body (the declared-blocker gate,
// .github#223). A body that is neither a string nor null is unreadable.
export async function readIssueRecord(client, repository, number) {
  const { owner, repo } = splitRepository(repository);
  const current = await client.request("/repos/" + owner + "/" + repo + "/issues/" + number);
  const total = current?.sub_issues_summary?.total;
  if (!Number.isInteger(total) || total < 0) {
    throw blocked("UNREADABLE_SUB_ISSUE_SUMMARY", "Issue #" + number + " has no readable sub_issues_summary.total");
  }
  const body = current?.body ?? "";
  if (typeof body !== "string") throw blocked("UNREADABLE_ISSUE_BODY", "Issue #" + number + " has no readable body");
  return { subIssueTotal: total, body };
}

// State of every declared `Blocked by:` target that has no native edge (normally none, so no extra read).
// An unreadable target stays absent from the map and therefore counts as open (fail closed).
export async function readDeclaredTargetStates(client, issue) {
  const states = {};
  for (const target of unreconciledDeclaredBlockers({ ...issue, declaredTargetStates: {} })) {
    const [targetRepository, number] = target.split("#");
    try {
      const { owner, repo } = splitRepository(targetRepository);
      const found = await client.request("/repos/" + owner + "/" + repo + "/issues/" + number);
      if (found?.state === "open" || found?.state === "closed") states[target] = found.state;
    } catch {
      // unreadable -> treated as open by the gate
    }
  }
  return states;
}

// `GET /commits/heads/<branch>` names the branch ref explicitly: the short form `/commits/<branch>` resolves an
// ambiguous name, so a tag named like the branch (e.g. `develop`) could answer with another commit (chipin-backend#184).
export async function readBranchHead(client, repository, branch) {
  const { owner, repo } = splitRepository(repository);
  const commit = await client.request("/repos/" + owner + "/" + repo + "/commits/heads/"
    + String(branch).split("/").map(encodeURIComponent).join("/"));
  if (!SHA_PATTERN.test(String(commit?.sha ?? ""))) {
    throw blocked("UNREADABLE_BRANCH_HEAD", "Head of " + repository + "@" + branch + " is unreadable");
  }
  return commit.sha;
}

export function projectStatusCoordinates(project, desiredStatus, statusField = "Status") {
  const fields = (project?.fields ?? []).filter((field) => field?.name === statusField);
  if (fields.length !== 1) {
    throw blocked("PROJECT_STATUS_FIELD", "Project Status field is missing or ambiguous (" + fields.length + " matches)");
  }
  const field = fields[0];
  if (field.isIssueField === true) throw blocked("PROJECT_STATUS_FIELD", "Project Status must remain project-local");
  const options = (field.options ?? []).filter((option) => option?.name === desiredStatus);
  if (options.length !== 1) {
    throw blocked("PROJECT_STATUS_OPTION", desiredStatus + " Status option is missing or ambiguous ("
      + options.length + " matches)");
  }
  if (!project?.id || !field?.id || !options[0]?.id) {
    throw blocked("PROJECT_STATUS_FIELD", "Project Status mutation coordinates are unreadable");
  }
  return { projectId: project.id, fieldId: field.id, optionId: options[0].id };
}

export async function readProjectItemStatus(client, itemId) {
  const data = await client.graphql(PROJECT_ITEM_STATUS_QUERY, { itemId });
  const item = data?.node;
  if (item?.id !== itemId) throw blocked("PROJECT_ITEM_UNREADABLE", "Project item status read did not return the expected item");
  return item.fieldValueByName?.name ?? null;
}

/**
 * Awaiting release writer (.github#180) for one open Issue whose production-merge or deployment-receipt decision
 * is `awaiting-production`: every linked PR merged into the integration branch, not all of them released yet.
 * Moves Project #5 Status `Todo` / `In Progress` -> `Awaiting release` and reads it back. `Awaiting release`
 * is a no-op; `Done`, `Backlog`, any other value or no Status is left untouched. The Issue is re-read right
 * before the write and the write is abandoned when it is no longer open or changed since the snapshot.
 * Never closes or reopens anything. Membership checks mirror reconcileOpenDoneProjectStatus.
 */
export async function setAwaitingReleaseStatus(client, issue, project, repository, { statusField = "Status" } = {}) {
  const memberships = (project?.items ?? []).filter((item) => (
    item?.repository === repository && item?.number === issue.number
  ));
  if (memberships.length === 0) {
    return { mutated: false, code: "project-membership-missing", detail: "Issue is not present in Project #5." };
  }
  if (memberships.length !== 1) {
    return {
      mutated: false,
      code: "project-membership-ambiguous",
      detail: "Project #5 has " + memberships.length + " items for this Issue; manual reconciliation is required.",
    };
  }
  const itemId = memberships[0].id;
  if (!itemId) {
    return { mutated: false, code: "project-item-unreadable", detail: "Project #5 item id is unreadable." };
  }

  const currentStatus = await readProjectItemStatus(client, itemId);
  if (currentStatus === AWAITING_RELEASE_STATUS) {
    return { mutated: false, code: "awaiting-release-current", detail: "Project Status is already " + AWAITING_RELEASE_STATUS + "." };
  }
  if (!AWAITING_RELEASE_SOURCES.includes(currentStatus)) {
    return {
      mutated: false,
      code: "awaiting-release-skipped:" + (currentStatus ?? "none"),
      detail: "Project Status " + (currentStatus === null ? "is empty" : currentStatus)
        + "; only Todo or In Progress move to " + AWAITING_RELEASE_STATUS + ".",
    };
  }

  const { owner, repo } = splitRepository(repository);
  const current = await client.request("/repos/" + owner + "/" + repo + "/issues/" + issue.number);
  if (current?.pull_request) throw blocked("NOT_AN_ISSUE", "Refusing to set Project Status of PR #" + issue.number + " as an Issue");
  if (current?.state !== "open") {
    return { mutated: false, code: "issue-no-longer-open", detail: "Issue is no longer open; Project Status left unchanged." };
  }
  if (!issue.updatedAt || current.updated_at !== issue.updatedAt) {
    return {
      mutated: false,
      code: "stale-snapshot",
      detail: "Issue changed after evaluation; Project Status left unchanged until the next run.",
    };
  }

  const coordinates = projectStatusCoordinates(project, AWAITING_RELEASE_STATUS, statusField);
  const data = await client.graphql(SET_PROJECT_STATUS, {
    projectId: coordinates.projectId,
    itemId,
    fieldId: coordinates.fieldId,
    optionId: coordinates.optionId,
  });
  if (data?.updateProjectV2ItemFieldValue?.projectV2Item?.id !== itemId) {
    throw blocked("PROJECT_STATUS_WRITE", "Project Status mutation did not return the expected item id");
  }
  const readBack = await readProjectItemStatus(client, itemId);
  if (readBack !== AWAITING_RELEASE_STATUS) {
    throw blocked("PROJECT_STATUS_WRITE", "Project Status of Issue #" + issue.number + " did not read back as "
      + AWAITING_RELEASE_STATUS + " (read " + (readBack ?? "none") + ")");
  }
  return {
    mutated: true,
    code: "awaiting-release-set",
    detail: "Project Status " + currentStatus + " -> " + AWAITING_RELEASE_STATUS + ".",
  };
}

function notEligible(code, detail) {
  return { eligible: false, code, detail };
}

/**
 * Re-verify one `awaiting-production` candidate before the Awaiting release write (.github#180).
 *
 * The frontend evaluator returns `awaiting-production` as soon as the first dev-merged PR without a release
 * is reached, so the remaining linked PRs (in GitHub order, unsorted) and the scope-freshness gate are not
 * proven by that code alone. This helper checks EVERY linked PR and the #178 scope-freshness rule itself.
 * The required-relationships gate (sub-issues, blockers) is not re-read here: the frontend sweep applies
 * evaluateRequiredRelationships before it can reach `awaiting-production`.
 */
export async function evaluateAwaitingReleaseCandidate(issue, { repository, readScopeHistory: readHistory } = {}) {
  if (typeof repository !== "string" || !repository) throw new Error("repository is required");
  if (issue?.state !== "OPEN") return notEligible("already-closed", "Issue is not open.");

  const total = issue.linkedPullRequestTotalCount;
  const pullRequests = Array.isArray(issue.linkedPullRequests) ? issue.linkedPullRequests : [];
  if (!Number.isInteger(total) || total <= 0) {
    return notEligible("missing-development", "No native Development-linked PR is present.");
  }
  if (pullRequests.length !== total) {
    return notEligible("ambiguous-development", "Native Development linkage is incomplete: read "
      + pullRequests.length + " of " + total + " linked PR(s).");
  }

  const identities = new Set();
  const mergedAtValues = [];
  for (const pullRequest of pullRequests) {
    const identity = (pullRequest?.repository ?? "unknown") + "#" + pullRequest?.number;
    if (identities.has(identity)) {
      return notEligible("ambiguous-development", "Duplicate Development PR identity: " + identity + ".");
    }
    identities.add(identity);
    if (pullRequest.repository !== repository) {
      return notEligible("ambiguous-development", "Linked PR " + identity + " is outside " + repository + ".");
    }
    if (pullRequest.headRepository !== repository) {
      return notEligible("ambiguous-development", "Linked PR #" + pullRequest.number + " comes from "
        + (pullRequest.headRepository ?? "an unknown repository") + "; fork pull requests are not evidence.");
    }
    if (!pullRequest.mergedAt || !Number.isFinite(Date.parse(pullRequest.mergedAt))
      || !SHA_PATTERN.test(String(pullRequest.mergeCommitSha ?? ""))) {
      return notEligible("implementation-not-merged",
        "Linked PR #" + pullRequest.number + " is not merged with readable merge evidence.");
    }
    if (pullRequest.baseRefName === FRONTEND_PRODUCTION_BRANCH) {
      // the canonical same-repository dev -> main release PR (headRepository checked above); such an Issue
      // would normally be production-complete, but it is valid evidence and does not block the Status
      if (pullRequest.headRefName !== FRONTEND_INTEGRATION_BRANCH) {
        return notEligible("ambiguous-production", "Linked PR #" + pullRequest.number
          + " targets " + FRONTEND_PRODUCTION_BRANCH + " but is not the canonical "
          + FRONTEND_INTEGRATION_BRANCH + " -> " + FRONTEND_PRODUCTION_BRANCH + " release PR.");
      }
    } else if (pullRequest.baseRefName !== FRONTEND_INTEGRATION_BRANCH) {
      return notEligible("ambiguous-development", "Linked PR #" + pullRequest.number + " targets unsupported base "
        + (pullRequest.baseRefName ?? "unknown") + ".");
    }
    mergedAtValues.push(pullRequest.mergedAt);
  }

  if (issue.linkedBranchCount !== 0) {
    return notEligible("development-branch-pending",
      "Development still contains " + (issue.linkedBranchCount ?? "an unknown number of") + " linked branch(es).");
  }

  let candidate = issue;
  if (candidate.scopeHistory === undefined && typeof readHistory === "function") {
    let history;
    try {
      history = await readHistory(candidate);
    } catch (error) {
      history = { readable: false, detail: error instanceof Error ? error.message : String(error) };
    }
    candidate = { ...candidate, scopeHistory: history && typeof history === "object" ? history : null };
  }
  const freshness = resolveScopeFreshnessFloor(candidate, mergedAtValues);
  if (freshness.blocker) return notEligible(freshness.blocker.code, freshness.blocker.detail);
  if (freshness.floor !== null && !mergedAtValues.some((mergedAt) => isAfter(mergedAt, freshness.floor))) {
    return notEligible("scope-changed-after-implementation",
      "The Issue was edited or reopened after all linked PRs merged (" + freshness.floor + ").");
  }
  return { eligible: true };
}

/**
 * Apply setAwaitingReleaseStatus to every `awaiting-production` result of a production-merge sweep that
 * passes evaluateAwaitingReleaseCandidate. The Project snapshot is read once, only when at least one
 * candidate is eligible, and the Status coordinates are resolved before any write (a missing field or
 * option stops the run). A failure of one Issue's write is recorded (`awaiting-release-failed`) and the run
 * continues. Returns the results with the outcome appended to `decision.detail` and the receipt block
 * `{ enabled, updated, skipped, failed }`. `verifyCandidate` defaults to the production-merge re-check
 * (evaluateAwaitingReleaseCandidate); deployment-receipt passes deploymentReceiptAwaitingVerifier(integrationBranch).
 */
export async function reconcileAwaitingRelease(client, results, {
  repository,
  projectConfig,
  readScopeHistory: readHistory = (issue) => readScopeHistory(client, repository, issue),
  verifyCandidate = evaluateAwaitingReleaseCandidate,
}) {
  if (!projectConfig) throw new Error("projectConfig is required for the Awaiting release writer");
  const summary = { enabled: true, updated: [], skipped: 0, failed: [] };
  if (!results.some((result) => result.decision?.code === "awaiting-production")) {
    return { results, awaitingRelease: summary };
  }

  const verdicts = new Map();
  for (const result of results) {
    if (result.decision?.code !== "awaiting-production") continue;
    verdicts.set(result, await verifyCandidate(result.issue, { repository, readScopeHistory: readHistory }));
  }

  let project = null;
  const statusField = projectConfig.project.statusField;
  if ([...verdicts.values()].some((verdict) => verdict.eligible)) {
    project = await readProjectSnapshot(client, projectConfig);
    projectStatusCoordinates(project, AWAITING_RELEASE_STATUS, statusField);
  }

  const appendDetail = (result, text) => ({
    ...result,
    decision: { ...result.decision, detail: result.decision.detail + " Awaiting release: " + text },
  });
  const updatedResults = [];
  for (const result of results) {
    const verdict = verdicts.get(result);
    if (!verdict) {
      updatedResults.push(result);
      continue;
    }
    if (!verdict.eligible) {
      summary.skipped += 1;
      updatedResults.push(appendDetail(result, "awaiting-release-skipped:" + verdict.code + ". " + verdict.detail));
      continue;
    }
    let outcome;
    try {
      outcome = await setAwaitingReleaseStatus(client, result.issue, project, repository, { statusField });
    } catch (error) {
      summary.failed.push(result.issue.number);
      updatedResults.push(appendDetail(result, "awaiting-release-failed: "
        + (error instanceof Error ? error.message : String(error))));
      continue;
    }
    if (outcome.mutated) summary.updated.push(result.issue.number);
    else summary.skipped += 1;
    updatedResults.push(appendDetail(result, outcome.code + ". " + outcome.detail));
  }
  return { results: updatedResults, awaitingRelease: summary };
}

/**
 * Shared sweep over every open Issue of `profile.repository` (integration-merge and deployment-receipt).
 * Mirrors runCompletionSweep of the frontend module: relationships are read before the decision and again
 * right before the close; the close is abandoned when the Issue changed since the snapshot. `evaluate`
 * decides one candidate with `{ integrationHeadSha, containsCommit }`; an exception it throws leaves only that
 * Issue open with `unreadableCode`. The released-but-open list Issue (.github#387) is taken out before any decision.
 * `observed` (optional, filled here, never read) gets `lists` (the open Issues with the list marker) and `facts` (Issue number ->
 * { status, subIssues, blockedBy }) for that list.
 */
async function runOpenIssueSweep(client, profile, {
  reconcileProjectStatus = true,
  projectConfig,
  evaluate,
  unreadableCode,
  unreadableDetail,
  observed = { lists: [], facts: new Map() },
} = {}) {
  const repository = profile.repository;
  const integrationBranch = profile.branches.integration;
  if (reconcileProjectStatus && !projectConfig) {
    throw new Error("projectConfig is required when Project reconciliation is enabled");
  }

  const [openIssues, integrationHeadSha, project] = await Promise.all([
    readOpenIssues(client, repository),
    readBranchHead(client, repository, integrationBranch),
    reconcileProjectStatus ? readProjectSnapshot(client, projectConfig) : Promise.resolve(null),
  ]);

  // only the exact list Issue is hidden; one that merely carries the marker is evaluated like any other
  const issues = openIssues.filter((issue) => !issue.releasedOpenList?.titled);
  observed.lists.push(...openIssues.map((issue) => issue.releasedOpenList).filter(Boolean));
  for (const item of project?.items ?? []) {
    if (item?.repository === repository) observed.facts.set(item.number, { status: item.status ?? null });
  }
  const observe = (issue, facts) => observed.facts.set(issue.number, { ...observed.facts.get(issue.number), ...facts });

  const reconcileProject = async (issue) => {
    if (!reconcileProjectStatus) {
      return {
        mutated: false,
        code: "project-reconciliation-disabled",
        detail: "Project reconciliation is disabled for repository-local execution.",
      };
    }
    const outcome = await reconcileOpenDoneProjectStatus(client, issue, project, repository);
    // the item's own read is fresher than the Project listing
    if (outcome.status !== undefined) observe(issue, { status: outcome.status });
    return outcome;
  };

  const ancestryCache = new Map();
  const containsCommit = async (commitSha, headSha) => {
    const key = commitSha + ":" + headSha;
    if (!ancestryCache.has(key)) ancestryCache.set(key, compareContainsCommit(client, repository, commitSha, headSha));
    return ancestryCache.get(key);
  };

  const results = [];
  for (const issue of issues) {
    let relationships;
    try {
      relationships = await readRequiredRelationships(client, repository, issue.number);
      const { subIssueTotal: total, body } = await readIssueRecord(client, repository, issue.number);
      if (relationships.subIssues.length !== total) {
        throw new Error("only " + relationships.subIssues.length + " of " + total
          + " sub-issue(s) are visible to this token (private or cross-repository sub-issues are hidden)");
      }
      relationships = { ...relationships, body };
      relationships.declaredTargetStates = await readDeclaredTargetStates(client, relationships);
      observe(issue, { subIssues: relationships.subIssues, blockedBy: relationships.blockedBy });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        issue,
        decision: leaveOpen("required-relationships-unreadable",
          "Required sub-issue/blocking relationships are unreadable: " + detail),
      });
      continue;
    }

    let decision;
    try {
      decision = await evaluate({ ...issue, ...relationships }, { integrationHeadSha, containsCommit });
    } catch (error) {
      // one unreadable compare (a merge commit gone after a force-push) must not abort the sweep
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        issue,
        decision: leaveOpen(unreadableCode, unreadableDetail + detail),
      });
      continue;
    }
    if (decision.action !== "close-completed") {
      const projectReconciliation = await reconcileProject(issue);
      results.push({
        issue,
        decision: projectReconciliation.mutated
          ? { ...decision, detail: decision.detail + " " + projectReconciliation.detail }
          : decision,
      });
      continue;
    }

    let finalRelationships;
    try {
      finalRelationships = await readRequiredRelationships(client, repository, issue.number);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        issue,
        decision: leaveOpen("required-relationships-unreadable",
          "Required relationships became unreadable before close: " + detail),
      });
      continue;
    }
    const finalRelationshipBlocker = evaluateRequiredRelationships({ ...issue, ...relationships, ...finalRelationships });
    if (finalRelationshipBlocker) {
      observe(issue, { subIssues: finalRelationships.subIssues, blockedBy: finalRelationships.blockedBy });
      results.push({ issue, decision: finalRelationshipBlocker });
      continue;
    }

    const mutation = await closeIssueAsCompleted(client, issue, repository);
    if (mutation.mutated) {
      results.push({
        issue,
        decision: {
          action: "closed",
          code: mutation.code,
          detail: decision.detail + " " + mutation.detail,
          ...(decision.evidence ? { evidence: decision.evidence } : {}),
        },
      });
      continue;
    }
    if (mutation.code === "already-closed") {
      results.push({ issue, decision: leaveOpen(mutation.code, mutation.detail) });
      continue;
    }
    const projectReconciliation = await reconcileProject(issue);
    results.push({
      issue,
      decision: leaveOpen(mutation.code,
        mutation.detail + (projectReconciliation.mutated ? " " + projectReconciliation.detail : "")),
    });
  }
  return results;
}

/**
 * integration-merge sweep over every open Issue of `profile.repository` (runOpenIssueSweep with the
 * integration-merge evaluator).
 */
export async function runIntegrationCompletionSweep(client, profile, {
  reconcileProjectStatus = true,
  projectConfig,
} = {}) {
  const repository = profile.repository;
  const integrationBranch = profile.branches.integration;
  return runOpenIssueSweep(client, profile, {
    reconcileProjectStatus,
    projectConfig,
    unreadableCode: "integration-evidence-unreadable",
    unreadableDetail: "Implementation evidence could not be read for this Issue; skipped until the next run: ",
    evaluate: (candidate, { integrationHeadSha, containsCommit }) => evaluateIssueForIntegrationCompletion(candidate, {
      repository,
      integrationBranch,
      integrationHeadSha,
      containsCommit,
      readScopeHistory: (scopeCandidate) => readScopeHistory(client, repository, scopeCandidate),
    }),
  });
}

// ---------------------------------------------------------------------------
// deployment-receipt (.github#212)
// ---------------------------------------------------------------------------

// Bounded read of the newest production Deployments: at most RECEIPT_PAGE_SIZE * RECEIPT_MAX_PAGES records.
// Older receipts beyond the window are not evidence (fewer receipts can only keep an Issue open).
export const RECEIPT_PAGE_SIZE = 50;
export const RECEIPT_MAX_PAGES = 2;
// One page of statuses per Deployment; a full page may hide newer statuses, so such a receipt is invalid.
export const RECEIPT_STATUS_PAGE_SIZE = 100;

// GitHubClient errors read "<METHOD> <path> -> <status>: <body>"
const isNotFound = (error) => /-> 404\b/u.test(error instanceof Error ? error.message : String(error));
const isGone = (error) => /-> 410\b/u.test(error instanceof Error ? error.message : String(error));
const newestFirst = (left, right) => (Date.parse(right.created_at ?? "") || 0) - (Date.parse(left.created_at ?? "") || 0)
  || (Number(right.id) || 0) - (Number(left.id) || 0);

/**
 * The exact environment names of `productionEvidence.environment` (.github#287): a non-empty string, or a non-empty
 * list of distinct non-empty strings, each without leading or trailing whitespace. Anything else is `[]`, which
 * matches no Deployment (fail closed). Callers compare with `names.includes(value)`: exact string equality, no prefix,
 * case or dash normalization (`Production – site` never matches `Production – app`).
 */
export function productionEnvironments(environment) {
  const valid = (name) => typeof name === "string" && name !== "" && name.trim() === name;
  if (typeof environment === "string") return valid(environment) ? [environment] : [];
  if (!Array.isArray(environment) || environment.length === 0 || !environment.every(valid)) return [];
  return new Set(environment).size === environment.length ? [...environment] : [];
}

const describeEnvironments = (environment) => productionEnvironments(environment).join(" or ");

/**
 * The entries of `productionEvidence` (.github#337): a list (per-environment evidence) as declared, a single mapping as
 * a list of one, anything else `[]`.
 */
export function productionEvidenceKinds(evidence) {
  if (Array.isArray(evidence)) return evidence;
  return evidence !== null && typeof evidence === "object" ? [evidence] : [];
}

/**
 * Whether only the newest receipt counts: per-environment evidence (.github#337, the newest across every entry) or a
 * mapping with the workflow-run verifier (chipin-backend#184). Otherwise any valid receipt that contains the merge counts.
 */
export function latestReceiptOnly(evidence) {
  return Array.isArray(evidence) || evidence?.verifier === "workflow-run";
}

/** The productionEvidence entry that names `environmentName` (exact string equality), or null. */
export function evidenceKindOf(evidence, environmentName) {
  return productionEvidenceKinds(evidence).find((kind) => productionEnvironments(kind?.environment).includes(environmentName)) ?? null;
}

/** `<names> by <creator>` per entry, joined with " or " (e.g. `Production or Production – app by platform[bot]`). */
export function describeProductionEvidence(evidence) {
  return productionEvidenceKinds(evidence).map((kind) => describeEnvironments(kind?.environment) + " by " + kind?.creator).join(" or ");
}

/**
 * Read the newest Deployments of `environment` (newest first, bounded pagination). `environment` is one exact name
 * or a list of exact names (.github#287): each name is read separately (`?environment=<name>`, its own window of at
 * most `pageSize * maxPages`), and the windows are merged newest first (created_at, then id) without duplicate ids.
 * Any read error or a page that is not a list stops the run (PRODUCTION_EVIDENCE_UNREADABLE) before anything is
 * evaluated or written. Returns `{ deployments, read, truncated }`; `read` counts every record read, `truncated` means
 * at least one window was full, so older records of that name may exist (they are not evidence).
 */
export async function readProductionDeployments(client, repository, {
  environment,
  pageSize = RECEIPT_PAGE_SIZE,
  maxPages = RECEIPT_MAX_PAGES,
} = {}) {
  const environments = productionEnvironments(environment);
  if (environments.length === 0) throw new Error("environment is required");
  const { owner, repo } = splitRepository(repository);
  const deployments = [];
  let read = 0;
  let truncated = false;
  // per cut-off environment name, the oldest created_at read (null when unreadable): a merge newer than it cannot be
  // in any Deployment beyond the window (.github#334)
  const truncatedOldest = [];
  for (const name of environments) {
    let full = true;
    let oldest;
    for (let page = 1; page <= maxPages; page += 1) {
      let batch;
      try {
        batch = await client.request("/repos/" + owner + "/" + repo + "/deployments?environment="
          + encodeURIComponent(name) + "&per_page=" + pageSize + "&page=" + page);
      } catch (error) {
        throw blocked("PRODUCTION_EVIDENCE_UNREADABLE", "Deployments of " + repository + " are unreadable: "
          + (error instanceof Error ? error.message : String(error)), { cause: error });
      }
      if (!Array.isArray(batch)) {
        throw blocked("PRODUCTION_EVIDENCE_UNREADABLE", "Deployments page " + page + " of " + repository
          + " for environment " + JSON.stringify(name) + " is not a list");
      }
      deployments.push(...batch);
      read += batch.length;
      for (const deployment of batch) {
        const at = deployment?.created_at;
        if (oldest === null) continue;
        if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) oldest = null;
        else if (oldest === undefined || Date.parse(at) < Date.parse(oldest)) oldest = at;
      }
      if (batch.length < pageSize) {
        full = false;
        break;
      }
    }
    truncated ||= full;
    if (full) truncatedOldest.push(oldest ?? null);
  }
  // one record per deployment id (the first one read); records without a readable id are kept and fail validation
  const seen = new Set();
  const unique = deployments.filter((deployment) => {
    const id = deployment?.id;
    if (!Number.isInteger(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { deployments: unique.sort(newestFirst), read, truncated, truncatedOldest };
}

/**
 * Validate one Deployment as a production receipt. Valid: `environment` is one of the registry
 * `productionEvidence.environment` names (exact string equality, productionEnvironments) and `creator.login` equals
 * its creator, a full SHA, the newest status is `success` written by the same creator (and, when the status names an
 * environment, one of those names), and the SHA is an ancestor of or equal to the integration head
 * (compare `sha...head` is `ahead`, or the SHAs are equal; containsCommit). A full page of statuses
 * (`statusPageSize`) is `statuses-truncated`: the newest status cannot be proven. A 404 (deployment or commit gone)
 * makes the receipt invalid; any other read error is thrown, so the Issue under evaluation fails closed.
 */
export async function validateProductionReceipt(deployment, {
  environment,
  creator,
  integrationHeadSha,
  readStatuses,
  containsCommit,
  statusPageSize = RECEIPT_STATUS_PAGE_SIZE,
}) {
  const record = {
    deploymentId: deployment?.id ?? null,
    sha: deployment?.sha ?? null,
    environment: deployment?.environment ?? null,
    creator: deployment?.creator?.login ?? null,
    createdAt: deployment?.created_at ?? null,
    statusId: null,
    statusState: null,
    statusCreatedAt: null,
  };
  const invalid = (reason) => ({ valid: false, reason, receipt: record });
  const environments = productionEnvironments(environment);
  if (!Number.isInteger(record.deploymentId)) return invalid("deployment-id-unreadable");
  if (!environments.includes(record.environment)) return invalid("environment-mismatch");
  if (record.creator !== creator) return invalid("creator-mismatch");
  if (!SHA_PATTERN.test(String(record.sha ?? ""))) return invalid("sha-unreadable");

  let statuses;
  try {
    statuses = await readStatuses(record.deploymentId);
  } catch (error) {
    if (isNotFound(error)) return invalid("deployment-not-found");
    throw error;
  }
  if (!Array.isArray(statuses)) throw new Error("Statuses of deployment " + record.deploymentId + " are not a list");
  // a full page means the newest status may be beyond what was read: never assume it, fail closed
  if (statuses.length >= statusPageSize) return invalid("statuses-truncated");
  const [newest] = [...statuses].sort(newestFirst);
  if (!newest) return invalid("no-status");
  record.statusId = newest.id ?? null;
  record.statusState = newest.state ?? null;
  record.statusCreatedAt = newest.created_at ?? null;
  if (newest.state !== "success") return invalid("newest-status-" + (newest.state ?? "unknown"));
  if (newest.creator?.login !== creator) return invalid("status-creator-mismatch");
  if (newest.environment != null && !environments.includes(newest.environment)) return invalid("status-environment-mismatch");

  let onBranch;
  try {
    onBranch = await containsCommit(record.sha, integrationHeadSha);
  } catch (error) {
    if (isNotFound(error)) return invalid("sha-not-found");
    throw error;
  }
  if (!onBranch) return invalid("not-on-integration-branch");
  return { valid: true, reason: null, receipt: record, newestStatus: newest };
}

/**
 * Lazily validates the Deployments (newest first, each at most once per run) and answers which valid receipt
 * contains a merge commit (compare `merge...receiptSha` is `ahead`, or the SHAs are equal). `checked()` lists
 * every Deployment validated so far with its verdict, for the run receipt.
 *
 * `findEarliestReceipt(mergeCommitSha, mergedAt)` (.github#334) answers when the merge first reached production: the
 * valid receipt with the oldest Deployment `created_at` that contains it. The Deployment time, not a status time, is
 * production time: it never moves later (a later success status on an older Deployment cannot shift it), and it errs
 * early, so a close between Deployment and status counts the reopen. Deployments created before `mergedAt` cannot
 * contain the merge and are neither validated nor compared. Answers `{ receipt, complete }`; `complete` is false when
 * a containing receipt has no readable created_at, or when the window was cut off (`truncated`) unless, for every
 * cut-off environment name, the oldest Deployment read (`truncatedOldest`) was created before the merge. Cached per
 * merge; the evaluator calls it only when a reopen would otherwise be ignored.
 */
export function createReceiptResolver({
  deployments, environment, creator, integrationHeadSha, readStatuses, containsCommit, truncated = false, truncatedOldest = [],
}) {
  if (!Array.isArray(deployments)) throw new Error("deployments are required");
  if (typeof readStatuses !== "function" || typeof containsCommit !== "function") {
    throw new Error("readStatuses and containsCommit callbacks are required");
  }
  const verdicts = new Map();
  const verdictOf = (deployment) => {
    if (!verdicts.has(deployment)) {
      verdicts.set(deployment, validateProductionReceipt(deployment, {
        environment, creator, integrationHeadSha, readStatuses, containsCommit,
      }));
    }
    return verdicts.get(deployment);
  };
  const earliest = new Map();
  return {
    async findReceipt(mergeCommitSha) {
      for (const deployment of deployments) {
        const verdict = await verdictOf(deployment);
        if (!verdict.valid) continue;
        if (await containsCommit(mergeCommitSha, verdict.receipt.sha)) return verdict.receipt;
      }
      return null;
    },
    async findEarliestReceipt(mergeCommitSha, mergedAt) {
      if (!earliest.has(mergeCommitSha)) {
        earliest.set(mergeCommitSha, (async () => {
          const mergedTime = Date.parse(mergedAt ?? "");
          const bounded = Number.isFinite(mergedTime);
          let found = null;
          let readable = true;
          for (const deployment of deployments) {
            const createdTime = Date.parse(deployment?.created_at ?? "");
            // created before the merge: it cannot contain the merge commit
            if (bounded && Number.isFinite(createdTime) && createdTime < mergedTime) continue;
            if (found !== null && Number.isFinite(createdTime) && !(createdTime < Date.parse(found.createdAt))) continue;
            const verdict = await verdictOf(deployment);
            if (!verdict.valid) continue;
            if (!(await containsCommit(mergeCommitSha, verdict.receipt.sha))) continue;
            if (!Number.isFinite(Date.parse(verdict.receipt.createdAt ?? ""))) {
              readable = false;
              continue;
            }
            if (found === null || Date.parse(verdict.receipt.createdAt) < Date.parse(found.createdAt)) found = verdict.receipt;
          }
          const windowComplete = truncated !== true || (bounded && truncatedOldest.length > 0
            && truncatedOldest.every((at) => Number.isFinite(Date.parse(at ?? "")) && Date.parse(at) < mergedTime));
          return { receipt: found, complete: readable && windowComplete };
        })());
      }
      return earliest.get(mergeCommitSha);
    },
    async checked() {
      const rows = [];
      for (const [, pending] of verdicts) {
        try {
          const verdict = await pending;
          rows.push({ ...verdict.receipt, valid: verdict.valid, reason: verdict.reason });
        } catch (error) {
          rows.push({ valid: false, reason: "unreadable: " + (error instanceof Error ? error.message : String(error)) });
        }
      }
      return rows;
    },
  };
}

// ---------------------------------------------------------------------------
// deployment-receipt with `productionEvidence.verifier: workflow-run` (chipin-backend#184)
// ---------------------------------------------------------------------------

// One page of jobs per run; a full page cannot prove what is beyond it.
export const RUN_JOBS_PAGE_SIZE = 100;
// Newest runs of the registry workflow (any branch, event or status) read to prove the cited run is the newest deploy.
export const NEWEST_DEPLOY_RUNS_PAGE_SIZE = 100;
// A receipt job log longer than this many characters (UTF-16 code units, String length) is not parsed; the
// record-receipt job writes a few kilobytes. The reader also refuses a Content-Length (bytes) above it unread.
export const JOB_LOG_MAX_CHARS = 5_000_000;
// The record-receipt job writes exactly this notice (core.notice). Job outputs and the step summary are not readable
// through the REST API; the job's own log is (GET .../actions/jobs/{job_id}/logs, Actions read). In the log the notice
// is a timestamped line `<ISO-8601>Z ##[notice]<message>`; the echoed github-script source has untimestamped
// continuation lines, which never count. Only the steps of that job write its log, but any step of the job could
// print a `##[notice]` line. The defence is that exactly one receipt notice may exist across all successful attempts
// of the job, so an extra notice makes the receipt ambiguous (invalid), never valid on its own.
// Only the prefix is matched: the message is the rest of the line, so a lone \r, U+2028 or U+2029 inside a notice
// line (which `.` would not cross) cannot hide it; such a message then fails RECEIPT_NOTICE.
const LOG_NOTICE_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ##\[notice\]/u;
const RECEIPT_NOTICE = /^Production receipt: deployment (\d+) for ([0-9a-f]{40})$/u;
const ANY_RECEIPT_NOTICE = /^Production receipt:/u;
const RUN_ID = /^[1-9]\d{0,19}$/u;

/** A run window check: `at` within [from, to], all readable timestamps. */
function withinWindow(at, from, to) {
  const [time, start, end] = [Date.parse(at ?? ""), Date.parse(from ?? ""), Date.parse(to ?? "")];
  return Number.isFinite(time) && Number.isFinite(start) && Number.isFinite(end) && start <= time && time <= end;
}

/** payload.run_id of a receipt as a decimal string, or null when it is missing or not a positive integer. */
export function receiptRunId(deployment) {
  const payload = deployment?.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const value = payload.run_id;
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && RUN_ID.test(value)) return value;
  return null;
}

// The Workers app receipt of chipin-frontend's release-after-promote.yml (registry `payload: workers-app`, .github#337;
// producer scripts/workers-receipt.mjs, reader tools/release-promote/receipts.mjs of chipin-frontend#1215).
const WORKERS_APP_PAYLOAD_KEYS = Object.freeze(["kind", "path", "reanchored", "run_id", "sha", "tag", "targets", "workers"]);
const WORKERS_APP_WORKER_KEYS = Object.freeze(["cloudflare_deployment_id", "index_sha256", "release_run_id", "sha", "tag", "version_id"]);
export const WORKERS_PRODUCTION_WORKERS = Object.freeze(["chipin-app", "chipin-site", "chipin-www"]);
const WORKERS_KINDS = Object.freeze(["release", "rollback", "cutover"]);
const WORKERS_TARGETS = Object.freeze(["app+site", "app", "site"]);
const INDEX_SHA256 = /^[0-9a-f]{64}$/u;
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sameKeys = (value, keys) => isPlainObject(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");

/**
 * The payload rule of a Workers app receipt (`Workers Production – chipin-app`), or null when it holds: exactly the
 * producer's keys; `run_id` a decimal string (never a number); `path` the registry workflow; `sha` the Deployment SHA
 * and the SHA of the `chipin-app` entry (the app SHA, never the site's), `tag` the app's tag; `kind` and `targets` known;
 * exactly the three Workers, each with a full SHA and `index_sha256` a SHA-256 for chipin-app and chipin-site and null
 * for chipin-www (no index.html); `reanchored` a mapping. The engine trusts only `sha` and `run_id`; the rest makes a
 * forged or foreign payload fail before any run read.
 */
export function workersAppPayloadProblem(deployment, evidence) {
  const payload = deployment?.payload;
  if (!sameKeys(payload, WORKERS_APP_PAYLOAD_KEYS)) return "payload-keys-mismatch";
  if (typeof payload.run_id !== "string" || !RUN_ID.test(payload.run_id)) return "payload-run-id-not-a-string";
  if (payload.path !== evidence.workflow) return "payload-path-mismatch";
  if (payload.sha !== deployment.sha) return "payload-sha-mismatch";
  if (!WORKERS_KINDS.includes(payload.kind)) return "payload-kind-unknown";
  if (!WORKERS_TARGETS.includes(payload.targets)) return "payload-targets-unknown";
  if (!sameKeys(payload.workers, WORKERS_PRODUCTION_WORKERS)) return "payload-workers-mismatch";
  for (const worker of WORKERS_PRODUCTION_WORKERS) {
    const entry = payload.workers[worker];
    if (!sameKeys(entry, WORKERS_APP_WORKER_KEYS) || !SHA_PATTERN.test(String(entry.sha ?? ""))) return "payload-workers-mismatch";
    const indexOk = worker === "chipin-www" ? entry.index_sha256 === null : INDEX_SHA256.test(String(entry.index_sha256 ?? ""));
    if (!indexOk) return "payload-index-mismatch";
  }
  if (payload.workers["chipin-app"].sha !== payload.sha || payload.workers["chipin-app"].tag !== payload.tag) return "payload-app-sha-mismatch";
  if (!isPlainObject(payload.reanchored)) return "payload-keys-mismatch";
  return null;
}

/**
 * Prove one receipt (already valid as a record: validateProductionReceipt) against the workflow run it cites. The
 * rules are those of chipin-backend's release-after-deploy guard plus the job evidence:
 * - `task` equals the registry task; with a registry `payload` rule (.github#337: `workers-app`) the payload passes it
 *   (workersAppPayloadProblem; an unknown rule never passes); payload.run_id is a positive integer cited by no other
 *   receipt in the window;
 * - the run is in this repository (head repository too), its `path` is the registry workflow, `event`
 *   `workflow_dispatch`, `head_branch` the registry branch, `status` completed with `conclusion` success, and its
 *   `head_sha` is contained in the integration head (a tag named like the branch gives the same `head_branch`);
 * - the Deployment was created inside the run window (run created_at .. updated_at);
 * - the run is the newest run of the registry workflow: no run of that workflow, on any branch, of any event,
 *   status or conclusion (queued, in progress, failed, cancelled included), has a higher run_number
 *   (readNewestDeployRuns). A newer run may have deployed even when it ended red (record-receipt failed, or a
 *   re-run was cancelled), and a deleted newer receipt or a re-run of an older run's receipt job would otherwise
 *   make an older deploy look current. Fail closed: any newer run, even one that wrote no receipt, makes the
 *   receipt invalid;
 * - every other listed run of that workflow is completed, and every other re-run (run_attempt > 1) completed before
 *   the cited run was created (`rerun-after-receipt`): a re-run keeps its run_number and may have redeployed an older
 *   image. Only the listed (newest NEWEST_DEPLOY_RUNS_PAGE_SIZE) runs are seen;
 * - the run's successful `job` jobs (all attempts, one page) carry, among all the notice lines of their job logs,
 *   exactly one receipt notice, and it names this deployment id and SHA (a job log that is gone, 404 or 410, makes
 *   the receipt invalid: `receipt-job-log-missing`); that job's window (started_at .. completed_at) contains the
 *   Deployment's created_at;
 * - the newest status's `log_url` is the run's html_url.
 * A 404 of the run makes the receipt invalid; any other read error is thrown (the Issue fails closed).
 */
export async function verifyWorkflowRunReceipt(deployment, verdict, {
  repository,
  evidence,
  citations,
  integrationHeadSha,
  containsCommit,
  readRun,
  readNewestDeployRuns,
  readRunJobs,
  readJobLog,
}) {
  const runId = receiptRunId(deployment);
  const record = { ...verdict.receipt, runId, jobId: null };
  const invalid = (reason) => ({ valid: false, reason, receipt: record });
  if (deployment?.task !== evidence.task) return invalid("task-mismatch");
  if (evidence.payload !== undefined) {
    const problem = evidence.payload === "workers-app" ? workersAppPayloadProblem(deployment, evidence) : "payload-rule-unknown";
    if (problem) return invalid(problem);
  }
  if (runId === null) return invalid("run-id-unreadable");
  if ((citations.get(runId) ?? 0) > 1) return invalid("run-id-cited-twice");

  let run;
  try {
    run = await readRun(runId);
  } catch (error) {
    if (isNotFound(error)) return invalid("run-not-found");
    throw error;
  }
  if (run === null || typeof run !== "object") throw new Error("Workflow run " + runId + " is unreadable");
  if (String(run.id) !== runId) return invalid("run-id-mismatch");
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) {
    return invalid("run-repository-mismatch");
  }
  if (run.path !== evidence.workflow) return invalid("run-workflow-mismatch");
  if (run.event !== "workflow_dispatch") return invalid("run-event-mismatch");
  if (run.head_branch !== evidence.branch) return invalid("run-branch-mismatch");
  if (run.status !== "completed" || run.conclusion !== "success") {
    return invalid("run-conclusion-" + (run.status !== "completed" ? (run.status ?? "unknown") : (run.conclusion ?? "unknown")));
  }
  if (!withinWindow(record.createdAt, run.created_at, run.updated_at)) return invalid("outside-run-window");
  // head_branch alone is not proof: a run dispatched on a tag named like the branch reports the tag name there
  if (!SHA_PATTERN.test(String(run.head_sha ?? ""))) return invalid("run-head-unreadable");
  let headOnBranch;
  try {
    headOnBranch = await containsCommit(run.head_sha, integrationHeadSha);
  } catch (error) {
    if (isNotFound(error)) return invalid("run-head-not-on-integration-branch");
    throw error;
  }
  if (!headOnBranch) return invalid("run-head-not-on-integration-branch");
  if (!Number.isSafeInteger(run.run_number) || run.run_number <= 0) return invalid("run-number-unreadable");
  const newest = await readNewestDeployRuns();
  if (!Array.isArray(newest?.workflow_runs)) throw new Error("Runs of " + evidence.workflow + " are not a list");
  if (newest.workflow_runs.some((other) => !Number.isSafeInteger(other?.run_number))) {
    throw new Error("Runs of " + evidence.workflow + " carry an unreadable run_number");
  }
  if (newest.workflow_runs.some((other) => !Number.isSafeInteger(other?.run_attempt) || other.run_attempt < 1)) {
    throw new Error("Runs of " + evidence.workflow + " carry an unreadable run_attempt");
  }
  if (newest.workflow_runs.some((other) => other.run_number > run.run_number)) return invalid("run-not-newest-deploy");
  // A re-run keeps its run_number, so the check above cannot see an older run re-run later: it may have redeployed an
  // older image (chipin-backend#184: the deploy workflow has no re-run guard). Fail closed on any other listed run
  // that is not completed, and on any other re-run (run_attempt > 1) that was still running when the cited run was
  // created or later. The re-run rule does not rely on the deploy workflow's concurrency group; the exemption of a
  // completed first attempt does (a newer dispatch waits behind it). Unreadable times fail closed.
  const citedCreated = Date.parse(run.created_at ?? "");
  const rerunAfterCited = (other) => {
    if (String(other.id) === runId) return false;
    if (other.status !== "completed") return true;
    if (other.run_attempt === 1) return false;
    const updated = Date.parse(other.updated_at ?? "");
    return !Number.isFinite(updated) || !Number.isFinite(citedCreated) || updated > citedCreated;
  };
  if (newest.workflow_runs.some(rerunAfterCited)) return invalid("rerun-after-receipt");

  const jobsPage = await readRunJobs(runId);
  const jobs = jobsPage?.jobs;
  if (!Array.isArray(jobs) || !Number.isInteger(jobsPage.total_count)) throw new Error("Jobs of run " + runId + " are not a list");
  if (jobsPage.total_count > jobs.length || jobs.length >= RUN_JOBS_PAGE_SIZE) return invalid("run-jobs-truncated");
  const receiptJobs = jobs.filter((job) => job?.name === evidence.job && job?.conclusion === "success");
  if (receiptJobs.length === 0) return invalid("receipt-job-missing");

  const notices = [];
  for (const job of receiptJobs) {
    if (!Number.isSafeInteger(job.id) || job.id <= 0) return invalid("receipt-job-unreadable");
    let log;
    try {
      log = await readJobLog(job.id);
    } catch (error) {
      if (isNotFound(error) || isGone(error)) return invalid("receipt-job-log-missing");
      if (error?.code === "RESPONSE_TOO_LARGE") return invalid("receipt-job-log-too-large");
      throw error;
    }
    if (typeof log !== "string") throw new Error("Log of job " + job.id + " is not text");
    if (log.length > JOB_LOG_MAX_CHARS) return invalid("receipt-job-log-too-large");
    for (const line of log.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
      const prefix = LOG_NOTICE_PREFIX.exec(line)?.[0];
      const message = prefix === undefined ? undefined : line.slice(prefix.length);
      if (message !== undefined && ANY_RECEIPT_NOTICE.test(message)) notices.push({ job, match: RECEIPT_NOTICE.exec(message) });
    }
  }
  if (notices.length === 0) return invalid("receipt-job-output-missing");
  if (notices.length > 1) return invalid("receipt-job-output-ambiguous");
  const [{ job, match }] = notices;
  if (!match || match[1] !== String(record.deploymentId) || match[2] !== record.sha) return invalid("receipt-job-output-mismatch");
  record.jobId = job.id ?? null;
  if (!withinWindow(record.createdAt, job.started_at, job.completed_at)) return invalid("outside-job-window");
  if (verdict.newestStatus?.log_url !== run.html_url || typeof run.html_url !== "string") return invalid("status-log-url-mismatch");
  return { valid: true, reason: null, receipt: record };
}

export class UntrustedProductionEvidence extends Error {
  constructor(message) {
    super(message);
    this.name = "UntrustedProductionEvidence";
  }
}

/**
 * Latest-receipt resolver (verifier `workflow-run`). What runs in production is the newest receipt by created_at
 * (then id); a rollback writes a newer receipt for an older SHA, so an older receipt is never used here (and the
 * newest-run check of verifyWorkflowRunReceipt rejects an older deploy that became newest by deletion). Only
 * the newest receipt is validated. When it is invalid the resolver does not fall back to an older one (that older
 * receipt could attest commits a rollback removed, or hide a forgery): every lookup throws
 * UntrustedProductionEvidence and the Issue stays open (`production-evidence-untrusted`) until a newer valid
 * receipt exists. No receipt at all answers null (`awaiting-production`).
 *
 * Per-environment evidence (the frontend list form, .github#337) passes `boundByFirstDeployment: true` and the
 * window's `truncated` flag; the resolver then also answers `findEarliestReceipt(mergeCommitSha, mergedAt)` for the
 * .github#334 reopen rule. Only the newest receipt is trusted, so the earliest valid receipt that contains the merge is
 * not known; a lower bound of the receipt time (the engine's notion of production, not the Cloudflare promote, which
 * comes minutes or more before the Workers receipt run) is: no receipt containing the merge was created before the
 * `created_at` of the first Deployment of any kind (any named environment, any creator, valid or not, including a
 * release of an older tag that does not contain the merge, or a forged one) created at or after the merge. `deployments` must then be every Deployment of the named environments read (no creator filter).
 * The bound is answered as `{ receipt: { deploymentId, environment, createdAt }, complete, firstDeployment: true }`
 * (that Deployment, not a validated receipt); `complete` is false when the window was cut off (`truncated`) unless,
 * for every cut-off environment name, the oldest Deployment read (`truncatedOldest`) predates the merge, when the merge time or a
 * Deployment's created_at is unreadable, and `receipt` is null when no Deployment was created after the merge: in
 * each case the reopen counts. A forged early Deployment (any login can create one) only moves the bound earlier,
 * so more reopens count (fail closed); the Deployment created_at is set by GitHub, not by its creator.
 */
export function createLatestReceiptResolver({
  deployments, validate, containsCommit, boundByFirstDeployment = false, truncated = false, truncatedOldest = [],
}) {
  if (!Array.isArray(deployments)) throw new Error("deployments are required");
  if (typeof validate !== "function" || typeof containsCommit !== "function") {
    throw new Error("validate and containsCommit callbacks are required");
  }
  const [latest] = deployments;
  let pending = null;
  const latestVerdict = () => (pending ??= validate(latest));
  // .github#334 lower bound for production time (list form only): the first Deployment created at or after the merge
  const firstDeploymentAfter = async (mergeCommitSha, mergedAt) => {
    const mergedTime = Date.parse(mergedAt ?? "");
    if (!Number.isFinite(mergedTime)) return { receipt: null, complete: false, firstDeployment: true };
    // a cut-off window is complete only when, for every cut-off environment name, the oldest Deployment read was created
    // before the merge: every Deployment after the merge was read (the .github#334 truncatedOldest rule)
    if (truncated === true && !(truncatedOldest.length > 0
      && truncatedOldest.every((at) => Number.isFinite(Date.parse(at ?? "")) && Date.parse(at) < mergedTime))) {
      return { receipt: null, complete: false, firstDeployment: true };
    }
    let first = null;
    for (const deployment of deployments) {
      const createdTime = Date.parse(deployment?.created_at ?? "");
      if (!Number.isFinite(createdTime)) return { receipt: null, complete: false, firstDeployment: true };
      // created before the merge: it cannot carry the merge commit
      if (createdTime < mergedTime) continue;
      if (first === null || createdTime < Date.parse(first.createdAt)) {
        first = { deploymentId: deployment?.id ?? null, environment: deployment?.environment ?? null, createdAt: deployment.created_at };
      }
    }
    return { receipt: first, complete: true, firstDeployment: true };
  };
  return {
    ...(boundByFirstDeployment ? { findEarliestReceipt: firstDeploymentAfter } : {}),
    async findReceipt(mergeCommitSha) {
      if (!latest) return null;
      const verdict = await latestVerdict();
      if (!verdict.valid) {
        throw new UntrustedProductionEvidence("The latest production receipt, deployment " + verdict.receipt.deploymentId
          + " (sha " + String(verdict.receipt.sha ?? "unknown").slice(0, 7) + ", run " + (verdict.receipt.runId ?? "unknown")
          + "), is not trusted: " + verdict.reason + ". Older receipts are not used.");
      }
      return (await containsCommit(mergeCommitSha, verdict.receipt.sha)) ? verdict.receipt : null;
    },
    async checked() {
      if (!pending) return [];
      try {
        const verdict = await pending;
        return [{ ...verdict.receipt, valid: verdict.valid, reason: verdict.reason }];
      } catch (error) {
        return [{ valid: false, reason: "unreadable: " + (error instanceof Error ? error.message : String(error)) }];
      }
    },
  };
}

const describeReceipt = (receipt) => "deployment " + receipt.deploymentId + " (" + receipt.environment + ", "
  + receipt.creator + ", sha " + receipt.sha.slice(0, 7) + ", status " + receipt.statusId + " success at "
  + receipt.statusCreatedAt + ")";

/**
 * deployment-receipt: decide one open Issue.
 *
 * Every gate of integration-merge runs first, unchanged (evaluateIssueForIntegrationCompletion: Development
 * link identity, complete linkage, same-repository PRs, no linked branches, blockers and sub-issues, merged
 * into the integration branch and still on its head, scope freshness), except that a reopen undoing a close
 * made after every merge is not counted there (.github#334). Then every linked PR's merge commit must be
 * contained in some valid production receipt (findReceipt). All contained -> such a reopen is ignored only when
 * the close it undoes came before production (judgeIgnoredReopens, findEarliestReceipt), otherwise
 * `scope-changed-after-implementation`; then `close-completed` (`production-receipt-complete`). Not all
 * contained -> `awaiting-production`. Both carry `evidence.pullRequests`.
 */
export async function evaluateIssueForDeploymentReceiptCompletion(issue, {
  repository,
  integrationBranch,
  integrationHeadSha,
  containsCommit,
  readScopeHistory: readHistory,
  findReceipt,
  findEarliestReceipt,
} = {}) {
  if (typeof findReceipt !== "function") throw new Error("findReceipt callback is required");
  const integration = await evaluateIssueForIntegrationCompletion(issue, {
    repository, integrationBranch, integrationHeadSha, containsCommit, readScopeHistory: readHistory,
    countEveryReopenAfterMerge: false,
  });
  if (integration.action !== "close-completed") return integration;

  const pullRequests = [];
  for (const pullRequest of issue.linkedPullRequests) {
    let receipt;
    try {
      receipt = await findReceipt(pullRequest.mergeCommitSha);
    } catch (error) {
      if (error instanceof UntrustedProductionEvidence) return leaveOpen("production-evidence-untrusted", error.message);
      throw error;
    }
    pullRequests.push({ number: pullRequest.number, mergeCommitSha: pullRequest.mergeCommitSha, receipt: receipt ?? null });
  }
  const evidence = { pullRequests };
  const pending = pullRequests.filter((entry) => entry.receipt === null);
  if (pending.length === 0) {
    let reopenBlocker;
    try {
      reopenBlocker = await judgeIgnoredReopens(integration.ignoredReopens ?? [], issue.linkedPullRequests, findEarliestReceipt);
    } catch (error) {
      if (error instanceof UntrustedProductionEvidence) return leaveOpen("production-evidence-untrusted", error.message);
      throw error;
    }
    if (reopenBlocker) return reopenBlocker;
    return {
      action: "close-completed",
      code: "production-receipt-complete",
      detail: pullRequests.map((entry) => "PR #" + entry.number + " (" + entry.mergeCommitSha.slice(0, 7)
        + ") is in production receipt " + describeReceipt(entry.receipt) + ".").join(" "),
      evidence,
    };
  }
  return {
    ...leaveOpen(
      "awaiting-production",
      "Merged into " + integrationBranch + " but not yet in a valid production receipt: "
        + pending.map((entry) => "PR #" + entry.number + " (" + entry.mergeCommitSha.slice(0, 7) + ")").join(", ") + ".",
    ),
    evidence,
  };
}

/**
 * .github#334: a reopen the #178 rule ignored (the close it undoes came after every merge) is ignored only when
 * that close came before production, i.e. strictly before the Deployment created_at of the earliest valid receipt
 * that contains every linked merge (per merge the earliest containing receipt; production time is the latest of
 * those). A close at or after that time (the engine's own close, or a human close after the release) means the
 * reopen says "not done": it counts. Production time unknown (no findEarliestReceipt, as for the workflow-run
 * verifier; a cut-off Deployment window; no containing receipt) fails closed: the reopen counts.
 * Returns a `scope-changed-after-implementation` decision or null. Called only when every merge has a receipt.
 */
async function judgeIgnoredReopens(ignoredReopens, linkedPullRequests, findEarliestReceipt) {
  if (ignoredReopens.length === 0) return null;
  let productionAt = null;
  // per-environment evidence answers a lower bound, the first Deployment after the merge, not a receipt (#337)
  let firstDeployment = false;
  if (typeof findEarliestReceipt === "function") {
    productionAt = "";
    for (const pullRequest of linkedPullRequests) {
      const earliest = await findEarliestReceipt(pullRequest.mergeCommitSha, pullRequest.mergedAt);
      if (earliest?.firstDeployment === true) firstDeployment = true;
      const at = earliest?.complete === true ? earliest.receipt?.createdAt : null;
      if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
        productionAt = null;
        break;
      }
      if (productionAt === "" || isAfter(at, productionAt)) productionAt = at;
    }
    if (productionAt === "") productionAt = null;
  }
  const counted = ignoredReopens.filter((entry) => productionAt === null || !isAfter(productionAt, entry.closedAt));
  if (counted.length === 0) return null;
  const why = productionAt === null
    ? "the time the merges reached production is unknown, so the close they undo may have come after production"
    : "the close they undo came at or after " + (firstDeployment ? "the first Deployment after the merge (" : "production (")
      + productionAt + ")";
  return leaveOpen(
    "scope-changed-after-implementation",
    "The Issue was edited or reopened after all currently linked implementation PRs merged ("
      + counted.map((entry) => "reopened at " + entry.reopenedAt + " after a close at " + entry.closedAt).join(", ")
      + "; " + why + "). Link and merge fresh required implementation evidence before automatic completion.",
  );
}

/**
 * Awaiting release re-check for a deployment-receipt `awaiting-production` result. The evaluator already ran
 * every gate over every linked PR (unlike the frontend evaluator, it never stops at the first PR), so this only
 * re-asserts the structure the writer relies on: open, complete same-repository linkage, every PR merged into
 * the integration branch with a readable merge commit, no linked branches.
 */
export function deploymentReceiptAwaitingVerifier(integrationBranch) {
  return async (issue, { repository } = {}) => {
    if (issue?.state !== "OPEN") return notEligible("already-closed", "Issue is not open.");
    const pullRequests = Array.isArray(issue.linkedPullRequests) ? issue.linkedPullRequests : [];
    if (!Number.isInteger(issue.linkedPullRequestTotalCount) || issue.linkedPullRequestTotalCount <= 0
      || pullRequests.length !== issue.linkedPullRequestTotalCount) {
      return notEligible("ambiguous-development", "Native Development linkage is missing or incomplete.");
    }
    if (issue.linkedBranchCount !== 0) {
      return notEligible("development-branch-pending", "Development still contains linked branch(es).");
    }
    for (const pullRequest of pullRequests) {
      if (pullRequest.repository !== repository || pullRequest.headRepository !== repository) {
        return notEligible("ambiguous-development", "Linked PR #" + pullRequest.number + " is not a same-repository PR.");
      }
      if (!pullRequest.mergedAt || !SHA_PATTERN.test(String(pullRequest.mergeCommitSha ?? ""))) {
        return notEligible("implementation-not-merged", "Linked PR #" + pullRequest.number + " is not merged with readable merge evidence.");
      }
      if (pullRequest.baseRefName !== integrationBranch) {
        return notEligible("ambiguous-development", "Linked PR #" + pullRequest.number + " targets "
          + (pullRequest.baseRefName ?? "unknown") + ", not " + integrationBranch + ".");
      }
    }
    return { eligible: true };
  };
}

/**
 * deployment-receipt sweep over every open Issue of `profile.repository`. The newest production Deployments
 * are read once (bounded; an unreadable list stops the run before any write); receipts are validated lazily and
 * cached; compare results are cached across Issues. A read error while evaluating one Issue leaves only that
 * Issue open (`production-evidence-unreadable`, never Awaiting release). Returns `{ results, productionEvidence }`.
 */
export async function runDeploymentReceiptCompletionSweep(client, profile, {
  reconcileProjectStatus = true,
  projectConfig,
  pageSize = RECEIPT_PAGE_SIZE,
  maxPages = RECEIPT_MAX_PAGES,
  observed,
} = {}) {
  const repository = profile.repository;
  const integrationBranch = profile.branches.integration;
  const perEnvironment = Array.isArray(profile.productionEvidence);
  const kinds = productionEvidenceKinds(profile.productionEvidence);
  const undeclared = (message) => blocked("PRODUCTION_EVIDENCE_UNDECLARED", profile.repository + message);
  if (kinds.length === 0) {
    throw undeclared(" has completion deployment-receipt without productionEvidence { environment, creator } in workflow-registry.yaml.");
  }
  for (const kind of kinds) {
    if (productionEnvironments(kind?.environment).length === 0 || typeof kind.creator !== "string" || !kind.creator) {
      throw undeclared(" has completion deployment-receipt without productionEvidence { environment, creator } in workflow-registry.yaml.");
    }
    const kindRun = kind.verifier !== undefined;
    if (kindRun && (kind.verifier !== "workflow-run" || !kind.task || !kind.workflow || !kind.branch || !kind.job)) {
      throw undeclared(" declares productionEvidence.verifier without verifier workflow-run { task, workflow, branch, job } in workflow-registry.yaml.");
    }
    // the run's head_sha is proven against the integration head (a tag named like the branch reports the same
    // head_branch), so the verifier branch must be the integration branch; any other branch fails closed
    if (kindRun && kind.branch !== integrationBranch) {
      throw undeclared(": verifier workflow-run branch " + kind.branch + " is not the integration branch " + integrationBranch
        + " (workflow-registry.yaml).");
    }
    // the workflow-run verifier counts only the latest receipt of one environment: a list is refused (.github#287)
    if (kindRun && typeof kind.environment !== "string") {
      throw undeclared(": verifier workflow-run needs a single productionEvidence.environment name, not a list (workflow-registry.yaml).");
    }
    // github-actions[bot] is accepted only through the workflow-run verifier, in the list and the mapping form
    // (.github#337): any branch workflow with `deployments: write` posts as that login
    if (!kindRun && kind.creator === "github-actions[bot]") {
      throw undeclared(": a productionEvidence entry by github-actions[bot] needs verifier workflow-run (workflow-registry.yaml).");
    }
  }
  if (perEnvironment && new Set(kinds.flatMap((kind) => productionEnvironments(kind.environment))).size
    !== kinds.reduce((count, kind) => count + productionEnvironments(kind.environment).length, 0)) {
    throw undeclared(": an environment name is named by more than one productionEvidence entry (workflow-registry.yaml).");
  }
  if (reconcileProjectStatus && !projectConfig) {
    throw new Error("projectConfig is required when Project reconciliation is enabled");
  }
  // a mapping: its names and creator, as before; per-environment evidence: every name of every entry
  const evidence = perEnvironment ? null : profile.productionEvidence;
  const environment = perEnvironment ? kinds.flatMap((kind) => productionEnvironments(kind.environment)) : evidence.environment;
  const creator = perEnvironment ? null : evidence.creator;
  const environments = productionEnvironments(environment);
  const workflowRun = !perEnvironment && evidence.verifier !== undefined;
  const latestOnly = latestReceiptOnly(profile.productionEvidence);
  const { owner, repo } = splitRepository(repository);
  const deploymentWindow = await readProductionDeployments(client, repository, { environment, pageSize, maxPages });
  // Per-environment evidence (.github#337): every Deployment of a named environment is a candidate, whoever created it
  // and whatever its task, so the newest one must be valid for its own entry; a forged newer Deployment (e.g. one by
  // github-actions[bot] in a platform environment) is never filtered out in favour of an older valid receipt.
  const candidates = deploymentWindow.deployments.filter((deployment) => (
    environments.includes(deployment?.environment)
    && (perEnvironment || (deployment?.creator?.login === creator && (!workflowRun || deployment?.task === evidence.task)))
  ));
  const readStatuses = (deploymentId) => client.request("/repos/" + owner + "/" + repo + "/deployments/"
    + deploymentId + "/statuses?per_page=" + RECEIPT_STATUS_PAGE_SIZE);
  // run_id citations over the whole window, per environment (the receipts of one verifier entry): a run cited by more
  // than one receipt proves none of them
  const citationsByEnvironment = new Map();
  for (const deployment of candidates) {
    const kind = perEnvironment ? evidenceKindOf(kinds, deployment.environment) : evidence;
    if (kind?.verifier === undefined) continue;
    const runId = receiptRunId(deployment);
    if (runId === null) continue;
    const citations = citationsByEnvironment.get(deployment.environment) ?? new Map();
    citations.set(runId, (citations.get(runId) ?? 0) + 1);
    citationsByEnvironment.set(deployment.environment, citations);
  }
  // one receipt checked against its own entry: the record rules (environment, creator, newest status success, SHA on the
  // branch), then, for a verifier entry, the run proof of verifyWorkflowRunReceipt
  const validateKind = async (deployment, integrationHeadSha, containsCommit) => {
    const kind = perEnvironment ? evidenceKindOf(kinds, deployment?.environment) : evidence;
    const kindRun = kind?.verifier !== undefined;
    const verdict = await validateProductionReceipt(deployment, {
      environment: kind?.environment ?? [], creator: kind?.creator, integrationHeadSha, readStatuses, containsCommit,
    });
    if (!kindRun) return verdict;
    if (!verdict.valid) return { ...verdict, receipt: { ...verdict.receipt, runId: receiptRunId(deployment), jobId: null } };
    return verifyWorkflowRunReceipt(deployment, verdict, {
      repository,
      evidence: kind,
      citations: citationsByEnvironment.get(deployment.environment) ?? new Map(),
      integrationHeadSha,
      containsCommit,
      readRun: (runId) => client.request("/repos/" + owner + "/" + repo + "/actions/runs/" + runId),
      readNewestDeployRuns: () => client.request("/repos/" + owner + "/" + repo + "/actions/workflows/"
        + encodeURIComponent(kind.workflow.split("/").pop()) + "/runs?per_page=" + NEWEST_DEPLOY_RUNS_PAGE_SIZE),
      readRunJobs: (runId) => client.request("/repos/" + owner + "/" + repo + "/actions/runs/" + runId
        + "/jobs?filter=all&per_page=" + RUN_JOBS_PAGE_SIZE),
      readJobLog: (jobId) => client.requestText("/repos/" + owner + "/" + repo + "/actions/jobs/" + jobId + "/logs",
        { maxChars: JOB_LOG_MAX_CHARS }),
    });
  };
  const createResolver = (integrationHeadSha, containsCommit) => (latestOnly
    ? createLatestReceiptResolver({
      deployments: candidates,
      containsCommit,
      validate: (deployment) => validateKind(deployment, integrationHeadSha, containsCommit),
      // per-environment evidence: candidates are every Deployment of the named environments (no creator filter), so
      // the first one after a merge bounds production time for the .github#334 reopen rule; the workflow-run mapping
      // record (backend) filters by creator and task, so it gets no bound and every such reopen counts
      boundByFirstDeployment: perEnvironment,
      truncated: deploymentWindow.truncated,
      truncatedOldest: deploymentWindow.truncatedOldest,
    })
    : createReceiptResolver({
      deployments: candidates, environment, creator, integrationHeadSha, readStatuses, containsCommit,
      truncated: deploymentWindow.truncated,
      truncatedOldest: deploymentWindow.truncatedOldest,
    }));

  let resolver = null;
  // Early close guard (.github#263): the same receipt rule decides whether a closed Issue's merge is in production.
  // The resolver of this sweep is reused (receipts already validated stay cached); without an evaluated Issue it is
  // created here against the current integration head.
  // a mapping: `<names> receipt by <creator>`; per-environment evidence: `receipt of <names> by <creator> or ...`
  const named = perEnvironment ? "receipt of " + describeProductionEvidence(kinds) : environments.join(" or ") + " receipt by " + creator;
  const productionContainment = async () => {
    if (!resolver) {
      const integrationHeadSha = await readBranchHead(client, repository, integrationBranch);
      resolver = createResolver(integrationHeadSha, (commitSha, headSha) => compareContainsCommit(client, repository, commitSha, headSha));
    }
    const active = resolver;
    return {
      label: (latestOnly ? "the latest valid " : "a valid ") + named,
      contains: async ({ mergeCommitSha }) => {
        let receipt;
        try {
          receipt = await active.findReceipt(mergeCommitSha);
        } catch (error) {
          if (error instanceof UntrustedProductionEvidence) throw unverifiableEvidence(error.message);
          throw error;
        }
        if (receipt) return true;
        if (!(await active.checked()).some((row) => row.valid)) {
          throw unverifiableEvidence("no valid " + named + " among the newest "
            + deploymentWindow.read + " deployment(s) of " + repository);
        }
        return false;
      },
    };
  };
  const results = await runOpenIssueSweep(client, profile, {
    reconcileProjectStatus,
    projectConfig,
    observed,
    unreadableCode: "production-evidence-unreadable",
    unreadableDetail: "Implementation or production evidence could not be read for this Issue; skipped until the next run: ",
    evaluate: (candidate, { integrationHeadSha, containsCommit }) => {
      resolver ??= createResolver(integrationHeadSha, containsCommit);
      return evaluateIssueForDeploymentReceiptCompletion(candidate, {
        repository,
        integrationBranch,
        integrationHeadSha,
        containsCommit,
        readScopeHistory: (scopeCandidate) => readScopeHistory(client, repository, scopeCandidate),
        findReceipt: resolver.findReceipt,
        // absent for the workflow-run mapping resolver (only the newest receipt is trusted): production time unknown;
        // for per-environment evidence the first Deployment after the merge bounds it (.github#334, #337)
        findEarliestReceipt: resolver.findEarliestReceipt,
      });
    },
  });
  return {
    results,
    productionContainment,
    productionEvidence: {
      ...(perEnvironment ? { kinds } : {
        environment,
        creator,
        ...(workflowRun ? {
          task: evidence.task, verifier: evidence.verifier, workflow: evidence.workflow, branch: evidence.branch, job: evidence.job,
        } : {}),
      }),
      deploymentsRead: deploymentWindow.read,
      matchingDeployments: candidates.length,
      truncated: deploymentWindow.truncated,
      checked: resolver ? await resolver.checked() : [],
    },
  };
}

// ---------------------------------------------------------------------------
// Early close guard (.github#181 detection, .github#263 comment)
// ---------------------------------------------------------------------------

// For the strategies whose completion waits for production (production-merge, deployment-receipt), an Issue closed
// as completed while a Development-linked PR is merged into the integration branch but its merge commit is not yet
// in production has switched the completion engine off for that Issue. The detection below is shared: conformance
// (automation/conformance.mjs) reports such Issues read-only, and the engine (reconcileEarlyCloseComments) writes
// one explanatory comment on each. Neither ever reopens or otherwise edits the Issue.
// Bound: Issues closed in the last CLOSED_BEFORE_PRODUCTION_DAYS days, read newest-updated first in at most
// CLOSED_SCAN_MAX_PAGES pages of CLOSED_SCAN_PAGE_SIZE (a fuller window is reported, never treated as clean).
export const CLOSED_BEFORE_PRODUCTION_STRATEGIES = Object.freeze(["production-merge", "deployment-receipt"]);
export const CLOSED_BEFORE_PRODUCTION_DAYS = 30;
export const CLOSED_SCAN_PAGE_SIZE = 50;
export const CLOSED_SCAN_MAX_PAGES = 4;
// Closes by these actors come from the completion engine (repository callers run as github-actions). The org sweep
// closes with CHIPIN_ISSUE_WRITE_TOKEN, a PAT that acts as its owner, so its closes cannot be told apart by actor;
// they need no exclusion: the engine closes only when a valid production receipt (or the promotion head) already
// contains every merge commit, so an engine close is never "not yet in production".
export const COMPLETION_ENGINE_ACTORS = Object.freeze(["github-actions", "github-actions[bot]"]);
// Error code of production evidence that cannot be judged (no valid receipt in the window, an untrusted latest
// receipt); together with a 403 it is "unverifiable", never "nothing reached production".
export const EVIDENCE_UNVERIFIABLE = "CLOSED_BEFORE_PRODUCTION_UNVERIFIABLE";

export const closedBeforeProductionApplies = (profile) => profile.kind !== "meta"
  && CLOSED_BEFORE_PRODUCTION_STRATEGIES.includes(profile.completion);

export const isUnverifiableEvidence = (error) => error?.code === EVIDENCE_UNVERIFIABLE
  || /\b403\b/u.test(String(error?.message ?? error));

function unverifiableEvidence(message) {
  return Object.assign(new Error(message), { code: EVIDENCE_UNVERIFIABLE });
}

/**
 * Pure filter over normalized closed Issues ({ number, closedAt, stateReason, closedBy, linkedPullRequests:
 * [{ number, repository, headRepository, mergedAt, baseRefName, mergeCommitSha }] }): completed closes in the window,
 * not by an engine actor, with at least one same-repository PR (base and head; fork PRs are skipped as the engine
 * does) merged into the integration branch. Returns the merged PRs to check.
 */
export function closedBeforeProductionCandidates(profile, issues, since) {
  const integration = profile.branches.integration;
  const rows = [];
  for (const issue of issues) {
    if (!issue.closedAt || issue.closedAt < since || issue.stateReason !== "COMPLETED") continue;
    if (COMPLETION_ENGINE_ACTORS.includes(issue.closedBy)) continue;
    // the linkage bound applies only to candidates: a partial PR list could hide a pending merge
    if (issue.linkageIncomplete) {
      throw new Error("Development-linked PRs of " + profile.repository + "#" + issue.number + " are incomplete");
    }
    const prs = (issue.linkedPullRequests ?? []).filter((pr) => pr.repository === profile.repository
      && pr.headRepository === profile.repository && pr.mergedAt
      && pr.baseRefName === integration && SHA_PATTERN.test(String(pr.mergeCommitSha ?? "")));
    const closedBy = (issue.closedBy ?? "unknown")
      + (issue.closedViaPullRequest ? " via the closing keyword of PR #" + issue.closedViaPullRequest : "");
    if (prs.length) {
      rows.push({ number: issue.number, closedAt: issue.closedAt, closedBy, closedViaPullRequest: issue.closedViaPullRequest ?? null, prs });
    }
  }
  return rows;
}

/**
 * Shared detection. `scan`: { since, issues, truncated }; `production`: async () => ({ label, contains: async
 * ({ mergeCommitSha, mergedAt }) => boolean } | { skipped }), called only when a candidate exists.
 * Returns null when the strategy has no production step, else
 * `{ truncated, candidates, early: [{ number, closedAt, closedBy, closedViaPullRequest, prs, pending }], inProduction,
 * label, unverifiable, skipped }` (`inProduction`: candidates whose every merge is already in production):
 * `unverifiable` (a 403 or an EVIDENCE_UNVERIFIABLE error) and `skipped` (a layout the engine does not implement)
 * carry the reason and leave `early` and `inProduction` empty. Any other read error propagates. Every evidence
 * read finishes before the caller writes anything.
 */
export async function findClosedBeforeProduction(profile, scan, production) {
  if (!closedBeforeProductionApplies(profile)) return null;
  const outcome = {
    truncated: Boolean(scan.truncated), candidates: 0, early: [], inProduction: [], label: null, unverifiable: null, skipped: null,
  };
  const candidates = closedBeforeProductionCandidates(profile, scan.issues, scan.since);
  outcome.candidates = candidates.length;
  if (!candidates.length) return outcome;
  const unverified = (error) => {
    if (!isUnverifiableEvidence(error)) throw error;
    return { ...outcome, early: [], inProduction: [], unverifiable: String(error?.message ?? error).slice(0, 200) };
  };
  let evidence;
  try {
    evidence = await production();
  } catch (error) {
    return unverified(error);
  }
  if (evidence.skipped) return { ...outcome, skipped: evidence.skipped };
  outcome.label = evidence.label;
  for (const row of candidates) {
    const pending = [];
    for (const pr of row.prs) {
      let contained;
      try {
        contained = await evidence.contains(pr);
      } catch (error) {
        return unverified(error);
      }
      if (!contained) pending.push(pr);
    }
    if (pending.length) outcome.early.push({ ...row, pending });
    else outcome.inProduction.push(row);
  }
  return outcome;
}

const RECENTLY_CLOSED_QUERY = "query($o:String!,$r:String!,$s:DateTime!,$n:Int!,$a:String){repository(owner:$o,name:$r){"
  + "issues(states:CLOSED,first:$n,after:$a,orderBy:{field:UPDATED_AT,direction:DESC},filterBy:{since:$s}){"
  + "pageInfo{hasNextPage endCursor} nodes{number closedAt stateReason "
  + "timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{login} closer{__typename ... on PullRequest{number}}}}} "
  + "closedByPullRequestsReferences(first:50,includeClosedPrs:true){totalCount nodes{number baseRefName mergeCommit{oid} "
  + LINKED_PULL_REQUEST_FIELDS + "}}}}}}";

/**
 * Issues of `repository` closed since `since`: filterBy.since keeps Issues updated since then, which includes every
 * Issue closed since then; newest-updated first, at most `maxPages` pages. Returns `{ issues, truncated }` with the
 * normalized shape closedBeforeProductionCandidates reads; an unreadable page throws.
 */
export async function readRecentlyClosedIssues(client, repository, since, {
  pageSize = CLOSED_SCAN_PAGE_SIZE,
  maxPages = CLOSED_SCAN_MAX_PAGES,
} = {}) {
  const { owner, repo } = splitRepository(repository);
  const issues = [];
  let after = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await client.graphql(RECENTLY_CLOSED_QUERY, { o: owner, r: repo, s: since, n: pageSize, a: after });
    const connection = data?.repository?.issues;
    if (!connection?.pageInfo || !Array.isArray(connection.nodes)) throw new Error("closed Issues of " + repository + " unreadable");
    for (const node of connection.nodes) {
      if (!Array.isArray(node.closedByPullRequestsReferences?.nodes)) {
        throw new Error("Development-linked PRs of " + repository + "#" + node.number + " are unreadable");
      }
      const linked = countedLinkedPullRequests(node.closedByPullRequestsReferences, repository);
      const read = linked.nodes.filter(Boolean);
      const closed = node.timelineItems?.nodes?.at(-1);
      const closer = closed?.closer;
      issues.push({
        number: node.number,
        closedAt: node.closedAt,
        stateReason: node.stateReason,
        closedBy: closed?.actor?.login ?? null,
        closedViaPullRequest: closer?.__typename === "PullRequest" ? closer.number : null,
        linkageIncomplete: linked.totalCount !== read.length,
        linkedPullRequests: read.map((pr) => ({
          number: pr.number,
          repository: pr.repository?.nameWithOwner ?? null,
          headRepository: pr.headRepository?.nameWithOwner ?? null,
          mergedAt: pr.mergedAt,
          baseRefName: pr.baseRefName,
          mergeCommitSha: pr.mergeCommit?.oid ?? null,
        })),
      });
    }
    if (!connection.pageInfo.hasNextPage) return { issues, truncated: false };
    if (!connection.pageInfo.endCursor) throw new Error("closed Issues of " + repository + ": pagination cursor is missing");
    after = connection.pageInfo.endCursor;
  }
  return { issues, truncated: true };
}

/**
 * production-merge evidence, the rule of the frontend engine (findProductionRelease of the policy): the head of a
 * merged integration -> promotion release PR, merged at or after the PR, contains the merge commit. The promotion
 * head itself is not evidence because release PRs may be squashed. Only dev/main is implemented, so another layout
 * answers `{ skipped }`.
 */
export async function readProductionMergeContainment(client, profile) {
  const repository = profile.repository;
  const { integration, promotion } = profile.branches;
  if (integration !== FRONTEND_INTEGRATION_BRANCH || promotion !== FRONTEND_PRODUCTION_BRANCH) {
    return {
      skipped: "production-merge is implemented for " + FRONTEND_INTEGRATION_BRANCH + " -> " + FRONTEND_PRODUCTION_BRANCH
        + "; " + repository + " declares " + integration + " -> " + (promotion ?? "none") + ".",
    };
  }
  const releases = await readProductionReleases(client, repository);
  return {
    label: "a merged " + integration + " -> " + promotion + " release PR",
    contains: async ({ mergeCommitSha, mergedAt }) => {
      for (const release of releases) {
        if (Date.parse(release.mergedAt) < Date.parse(mergedAt)) continue;
        if (await compareContainsCommit(client, repository, mergeCommitSha, release.headSha)) return true;
      }
      return false;
    },
  };
}

export const EARLY_CLOSE_COMMENT_MARKER = "<!-- chipin-completion:closed-before-production -->";
export const COMPLETION_DOCS_URL = "https://github.com/ChipIn-one/.github/blob/master/docs/workflow/completion.md";

/**
 * Body of the explanatory comment on one early-closed Issue. Only facts that identify the early close are in it
 * (pending PRs with short merge SHAs, integration branch, evidence label), so a rerun with the same facts renders the
 * same text and writes nothing.
 */
export function renderEarlyCloseComment(profile, row, label) {
  const prs = row.pending.map((pr) => "#" + pr.number + " (" + pr.mergeCommitSha.slice(0, 7) + ")").join(", ");
  return [
    EARLY_CLOSE_COMMENT_MARKER,
    "**Closed before production.** This Issue was closed as completed while the linked PR(s) " + prs
      + " merged into `" + profile.branches.integration + "` are not yet in production (" + label + ")."
      + " The completion engine does not track a closed Issue, so it no longer tracks this one.",
    "",
    "What to do:",
    "- Leave this Issue closed if the work is done. Nothing else is needed.",
    profile.productionEvidence?.verifier === "workflow-run"
      // only the newest receipt is trusted and no lower bound is read, so the engine cannot tell when the merge reached
      // production (.github#334); per-environment evidence bounds it by the first Deployment after the merge (#337)
      ? "- Reopen it only if the work is not done. A reopen after the merge is a scope change for the completion engine"
        + " of this repository, so the reopened Issue then needs a fresh linked PR."
      : "- Reopen it if it should stay open until production. The completion engine then closes it after the release:"
        + " a reopen that undoes this close is not a scope change, unless another linked PR merged in between"
        // per-environment evidence: the bound is the first Deployment after the merge, whatever it contains (#337)
        + (Array.isArray(profile.productionEvidence)
          ? " or a production deployment was made between the merge and this close (then a reopen needs a fresh linked PR)"
          : "")
        + "; a title change or an edit of Problem, Outcome or Acceptance is. If the work is not done, edit Problem, Outcome or Acceptance or link a new branch or PR"
        + " to keep it open.",
    "- Close Issues of " + profile.repository + " by hand only after production ([completion rules](" + COMPLETION_DOCS_URL + ")).",
    "",
    "Written by the completion engine. It updates this comment only if these facts change and never reopens or edits the Issue.",
  ].join("\n");
}

/**
 * Body that replaces the engine's comment once every linked merge of the Issue is in production (still in the scan
 * window). Same marker, so the next run finds and compares it.
 */
export function renderEarlyCloseResolvedComment(profile, row, label) {
  const prs = row.prs.map((pr) => "#" + pr.number + " (" + pr.mergeCommitSha.slice(0, 7) + ")").join(", ");
  return [
    EARLY_CLOSE_COMMENT_MARKER,
    "**Now in production.** This Issue was closed before production; the linked PR(s) " + prs + " merged into `"
      + profile.branches.integration + "` are now in production (" + label + "). Nothing else is needed.",
    "",
    "Written by the completion engine. It does not reopen or edit the Issue.",
  ].join("\n");
}

/**
 * The login the engine writes comments as: the token's user (an organization PAT acts as its owner), or
 * `github-actions[bot]` for the Actions GITHUB_TOKEN, which answers /user with 403 "Resource not accessible by
 * integration". Any other error, another 403 (rate limit, SAML) included, throws.
 */
export async function readCommentAuthor(client) {
  try {
    const user = await client.request("/user");
    if (typeof user?.login === "string" && user.login) return user.login;
    throw new Error("the authenticated user has no login");
  } catch (error) {
    if (/Resource not accessible by integration/u.test(String(error?.message ?? error))) return "github-actions[bot]";
    throw error;
  }
}

/**
 * Upsert the engine's comment on one Issue. Own = carries the marker and was written by `author`; comments of
 * anyone else are never touched, even with the same marker text. Same body -> no write. With `create: false` an
 * Issue without an own comment is left alone ("absent").
 */
export async function upsertEarlyCloseComment(client, repository, number, body, author, { create = true } = {}) {
  const { owner, repo } = splitRepository(repository);
  const root = "/repos/" + owner + "/" + repo + "/issues";
  const comments = await client.listAll(root + "/" + number + "/comments");
  const own = comments.filter((comment) => comment?.user?.login === author
    && String(comment?.body ?? "").includes(EARLY_CLOSE_COMMENT_MARKER));
  if (own.length > 1) {
    throw new Error(own.length + " engine comments carry the early close marker; reconcile them by hand");
  }
  if (own.length === 1) {
    if (own[0].body === body) return "unchanged";
    await client.request(root + "/comments/" + own[0].id, { method: "PATCH", body: { body } });
    return "updated";
  }
  if (!create) return "absent";
  await client.request(root + "/" + number + "/comments", { method: "POST", body: { body } });
  return "created";
}

const earlyCloseReceipt = (enabled) => ({
  enabled, created: [], updated: [], unchanged: 0, failed: [], truncated: false, skipped: null,
});

/**
 * Engine writer of the early close comment (.github#263). Scans the closes of the window, judges them with
 * `production` (the evidence of this run's strategy) and upserts one comment per early-closed Issue; closes through a
 * PR's closing keyword are skipped. A commented Issue whose merges reached production (still in the window) gets the
 * "now in production" body in place; no comment is created for it.
 * Fail safe: an unreadable scan or evidence read, unverifiable evidence or a skipped layout writes nothing and is
 * recorded in `skipped`; a full window is processed as read and flagged `truncated`; a failed comment read or
 * write on one Issue is recorded in `failed` ({ number, detail }) and the others continue. Never throws.
 * Returns `{ enabled, created, updated, unchanged, failed, truncated, skipped }`.
 */
export async function reconcileEarlyCloseComments(client, profile, {
  production,
  now = Date.now(),
  readCommentAuthor: readAuthor = () => readCommentAuthor(client),
  pageSize = CLOSED_SCAN_PAGE_SIZE,
  maxPages = CLOSED_SCAN_MAX_PAGES,
} = {}) {
  const receipt = earlyCloseReceipt(true);
  const since = new Date(now - CLOSED_BEFORE_PRODUCTION_DAYS * 86_400_000).toISOString();
  let found;
  try {
    const scan = { since, ...await readRecentlyClosedIssues(client, profile.repository, since, { pageSize, maxPages }) };
    receipt.truncated = scan.truncated;
    found = await findClosedBeforeProduction(profile, scan, production);
  } catch (error) {
    receipt.skipped = "unreadable: " + String(error instanceof Error ? error.message : error).slice(0, 200);
    return receipt;
  }
  if (!found) {
    receipt.skipped = "strategy " + profile.completion + " has no production step";
    return receipt;
  }
  if (found.unverifiable) {
    receipt.skipped = "unverifiable production evidence: " + found.unverifiable;
    return receipt;
  }
  if (found.skipped) {
    receipt.skipped = "not checked: " + found.skipped;
    return receipt;
  }
  // A close through a PR's closing keyword is the normal flow where the integration branch is the default branch
  // (FE master), not a hand close: no comment (the conformance note still lists it).
  const handClosed = (row) => !row.closedViaPullRequest;
  const writes = [
    ...found.early.filter(handClosed).map((row) => ({ row, body: renderEarlyCloseComment(profile, row, found.label), create: true })),
    // once the merge is in production, an existing comment is corrected in place; none is created
    ...found.inProduction.filter(handClosed)
      .map((row) => ({ row, body: renderEarlyCloseResolvedComment(profile, row, found.label), create: false })),
  ];
  if (!writes.length) return receipt;
  let author;
  try {
    author = await readAuthor();
  } catch (error) {
    receipt.skipped = "comment author unreadable: " + String(error instanceof Error ? error.message : error).slice(0, 200);
    return receipt;
  }
  for (const { row, body, create } of writes) {
    try {
      const outcome = await upsertEarlyCloseComment(client, profile.repository, row.number, body, author, { create });
      if (outcome === "created") receipt.created.push(row.number);
      else if (outcome === "updated") receipt.updated.push(row.number);
      else if (outcome === "unchanged") receipt.unchanged += 1;
    } catch (error) {
      receipt.failed.push({ number: row.number, detail: String(error instanceof Error ? error.message : error).slice(0, 200) });
    }
  }
  return receipt;
}

/**
 * Keep the released-but-open list (.github#387) after the closing pass, from its results and reads (`observed`).
 * An Issue that could not be judged in this run only keeps its own row (`unjudged`, selectReleasedOpenIssues). A failed
 * read of sub-issues or of the list, a refused or a failed write is `failed`, which makes the CLI exit 1. Never throws, so
 * the receipt of the closes is always kept.
 */
export async function reconcileReleasedOpenList(client, { repository, results, observed, production }) {
  const receipt = { enabled: true, action: null, issue: null, listed: [], unjudged: [], failed: null };
  let evidence = null;
  const isInProduction = async (mergeCommitSha) => {
    evidence ??= production();
    try {
      return await (await evidence).contains({ mergeCommitSha });
    } catch (error) {
      // a merge commit GitHub no longer has or cannot compare (history rewritten) is in no release
      if (isNotFound(error)) return false;
      throw error;
    }
  };
  try {
    const existing = readListRows(observed.lists.find((list) => list.titled)?.body);
    const { rows, unjudged } = await selectReleasedOpenIssues(client, {
      repository, results, facts: observed.facts, existing, isInProduction,
    });
    receipt.unjudged = unjudged;
    receipt.listed = rows.map((row) => row.number);
    Object.assign(receipt, await writeReleasedOpenList(client, { repository, rows, openLists: observed.lists }));
  } catch (error) {
    receipt.failed = publicErrorText(error);
  }
  return receipt;
}

/**
 * Run the strategy of one registry repository. Returns the receipt; throws CompletionBlocked when the
 * registry says the repository is not automatic or the strategy is not implemented.
 * `skipWhenManual` (org sweeps only, .github#216): a record with `capabilities.completion: manual` returns a
 * `skipped` receipt instead of throwing, before any GitHub read or write, so a scheduled sweep for a repository
 * whose engine is switched off is a green no-op; a repository-local caller keeps the refusal.
 */
export async function runCompletion(client, {
  repository,
  registry = loadRegistry(),
  reconcileProjectStatus = true,
  awaitingRelease = false,
  earlyCloseComment = false,
  releasedOpenList = false,
  skipWhenManual = false,
} = {}) {
  const profile = requireRepositoryProfile(repository, registry);
  if (skipWhenManual === true && profile.capabilities.completion === "manual") {
    return {
      contract: COMPLETION_CONTRACT,
      repository: profile.repository,
      strategy: profile.completion,
      branch: profile.branches.integration,
      projectNumber: registry.project.number,
      projectReconciliation: false,
      awaitingRelease: { enabled: false, updated: [], skipped: 0, failed: [] },
      earlyCloseComments: earlyCloseReceipt(false),
      skipped: {
        code: "COMPLETION_NOT_AUTOMATIC",
        detail: profile.repository + " has capabilities.completion \"manual\" in workflow-registry.yaml;"
          + " the engine did not run (no Issue closed, no Project #5 Status written).",
      },
      results: [],
    };
  }
  if (profile.capabilities.completion !== "automatic") {
    throw blocked("COMPLETION_NOT_AUTOMATIC", profile.repository + " has capabilities.completion \""
      + profile.capabilities.completion + "\" in workflow-registry.yaml; the completion engine must not run for it.");
  }
  const strategy = profile.completion;
  if (!AUTOMATIC_COMPLETION_STRATEGIES.includes(strategy)) {
    throw blocked("STRATEGY_NOT_IMPLEMENTED", "Completion strategy \"" + strategy + "\" of " + profile.repository
      + " is not implemented (implemented: " + AUTOMATIC_COMPLETION_STRATEGIES.join(", ") + ").");
  }

  const [organization] = profile.repository.split("/");
  const projectConfig = { organization, project: { number: registry.project.number, statusField: "Status" } };
  // Awaiting release is written only for production-merge and deployment-receipt (a later release step exists)
  // and only with Project reconciliation on; for integration-merge the merge is terminal and the writer never runs.
  if (awaitingRelease === true && !reconcileProjectStatus) {
    throw blocked("AWAITING_RELEASE_NEEDS_PROJECT", "awaitingRelease requires Project reconciliation (an org token that reads and writes Project #"
      + registry.project.number + "); a repository-local run cannot write Awaiting release.");
  }
  const awaitingReleaseEnabled = awaitingRelease === true
    && (strategy === "production-merge" || strategy === "deployment-receipt");
  let awaitingReleaseReceipt = { enabled: false, updated: [], skipped: 0, failed: [] };
  // The early close comment (.github#263) runs only where completion waits for production; the engine already
  // holds the Issue-write token it closes with. Off unless asked for (the CLI turns it on by default).
  const earlyCloseEnabled = earlyCloseComment === true && CLOSED_BEFORE_PRODUCTION_STRATEGIES.includes(strategy);
  let production = null;
  // The released-but-open list (.github#387) needs a production receipt and the Project Status; off unless asked for.
  const releasedOpenListEnabled = releasedOpenList === true && strategy === "deployment-receipt" && reconcileProjectStatus;
  const observed = { lists: [], facts: new Map() };

  let results;
  let productionEvidence = null;
  if (strategy === "production-merge") {
    // The frontend module is bound to dev/main; refuse any other layout instead of guessing.
    if (profile.branches.integration !== FRONTEND_INTEGRATION_BRANCH || profile.branches.promotion !== FRONTEND_PRODUCTION_BRANCH) {
      throw blocked("STRATEGY_BRANCH_MISMATCH", "production-merge is implemented for integration \""
        + FRONTEND_INTEGRATION_BRANCH + "\" and promotion \"" + FRONTEND_PRODUCTION_BRANCH + "\"; " + profile.repository
        + " declares " + profile.branches.integration + " / " + (profile.branches.promotion ?? "none") + ".");
    }
    results = await runProductionMergeSweep(client, profile.repository, { reconcileProjectStatus });
    production = () => readProductionMergeContainment(client, profile);
    if (awaitingReleaseEnabled) {
      const reconciled = await reconcileAwaitingRelease(client, results, { repository: profile.repository, projectConfig });
      results = reconciled.results;
      awaitingReleaseReceipt = reconciled.awaitingRelease;
    }
  } else if (strategy === "deployment-receipt") {
    const sweep = await runDeploymentReceiptCompletionSweep(client, profile, { reconcileProjectStatus, projectConfig, observed });
    results = sweep.results;
    productionEvidence = sweep.productionEvidence;
    production = sweep.productionContainment;
    if (awaitingReleaseEnabled) {
      const reconciled = await reconcileAwaitingRelease(client, results, {
        repository: profile.repository,
        projectConfig,
        verifyCandidate: deploymentReceiptAwaitingVerifier(profile.branches.integration),
      });
      results = reconciled.results;
      awaitingReleaseReceipt = reconciled.awaitingRelease;
    }
  } else {
    results = await runIntegrationCompletionSweep(client, profile, { reconcileProjectStatus, projectConfig });
  }
  const earlyCloseComments = earlyCloseEnabled
    ? await reconcileEarlyCloseComments(client, profile, { production })
    : earlyCloseReceipt(false);
  const releasedOpenListReceipt = releasedOpenListEnabled
    ? await reconcileReleasedOpenList(client, { repository: profile.repository, results, observed, production })
    : null;

  return {
    contract: COMPLETION_CONTRACT,
    repository: profile.repository,
    strategy,
    branch: strategy === "production-merge" ? profile.branches.promotion : profile.branches.integration,
    projectNumber: registry.project.number,
    projectReconciliation: reconcileProjectStatus,
    awaitingRelease: awaitingReleaseReceipt,
    earlyCloseComments,
    ...(releasedOpenListReceipt ? { releasedOpenList: releasedOpenListReceipt } : {}),
    // deployment-receipt only: which Deployments were read and validated (audit trail of the run)
    ...(productionEvidence ? { productionEvidence } : {}),
    results,
  };
}

// one per-environment entry (.github#337) of the summary: names, creator and its verifier
const describeKind = (kind) => describeEnvironments(kind.environment) + " by " + kind.creator
  + (kind.verifier ? " (verifier " + kind.verifier + ": " + kind.workflow + " on " + kind.branch + ", job " + kind.job + ")" : "");

function formatProductionEvidence(evidence) {
  const valid = (evidence.checked ?? []).filter((row) => row.valid);
  return "- Production evidence: "
    + (Array.isArray(evidence.kinds) ? evidence.kinds.map(describeKind).join(" or ") : describeEnvironments(evidence.environment) + " by " + evidence.creator)
    + "; "
    + evidence.deploymentsRead + " deployment(s) read" + (evidence.truncated ? " (window full, older ones ignored)" : "")
    + ", " + (evidence.checked ?? []).length + " checked, valid receipts: "
    + (valid.length > 0
      ? valid.map((row) => row.deploymentId + " (" + String(row.sha).slice(0, 7) + ", status " + row.statusId + ")").join(", ")
      : "none")
    + (Array.isArray(evidence.kinds) ? "; only the newest receipt across them counts" : "")
    + (evidence.verifier
      ? "; verifier " + evidence.verifier + " (" + evidence.workflow + " on " + evidence.branch + ", job " + evidence.job
        + "), only the latest receipt counts"
      : "");
}

function formatEarlyCloseComments(block) {
  if (!block?.enabled) return "- Early close comments: off";
  const failed = block.failed ?? [];
  return "- Early close comments: on (created " + block.created.length + ", updated " + block.updated.length
    + ", unchanged " + block.unchanged + ", failed " + failed.length + ")"
    + (block.truncated ? "; scan window full, only the newest " + CLOSED_SCAN_PAGE_SIZE * CLOSED_SCAN_MAX_PAGES
      + " updated Issues were checked" : "")
    + (block.skipped ? "; nothing written: " + block.skipped : "")
    + failed.map((entry) => "; #" + entry.number + " failed: " + entry.detail).join("");
}

// Numbers only, never titles.
function formatReleasedOpenList(block) {
  const outcome = block.failed ? "failed: " + block.failed
    : block.action + (block.issue ? " (Issue #" + block.issue + ")" : "") + ", " + block.listed.length + " Issue(s) listed";
  return "- Released but still open list: " + outcome
    + (block.unjudged.length > 0 ? "; " + block.unjudged.length + " Issue(s) could not be judged in this run, their rows are unchanged" : "");
}

// GitHub Actions annotation for a skipped run, so the green no-op is visible on the run page (null otherwise)
export function completionSkipNotice(receipt) {
  if (!receipt?.skipped) return null;
  return "::notice title=Completion skipped::completion skipped for " + receipt.repository
    + ": capabilities.completion is manual in workflow-registry.yaml (no Issue closed, no Project #5 Status written)";
}

export function formatCompletionSummary(receipt) {
  if (receipt.skipped) {
    return "# Completion " + receipt.repository + " (" + receipt.strategy + ")\n\n"
      + "- Skipped: " + receipt.skipped.code + " — " + receipt.skipped.detail + "\n";
  }
  const results = receipt.results ?? [];
  const closed = results.filter((result) => result.decision.code === "closed-completed").length;
  const lines = [
    "# Completion " + receipt.repository + " (" + receipt.strategy + ")",
    "",
    "- Evaluated open Issues: " + results.length,
    "- Closed as completed: " + closed,
    "- Left open: " + (results.length - closed),
    "- Project #" + receipt.projectNumber + " reconciliation: " + (receipt.projectReconciliation ? "on" : "off"),
    "- Awaiting release: " + (receipt.awaitingRelease?.enabled
      ? "on (set " + receipt.awaitingRelease.updated.length + ", unchanged " + receipt.awaitingRelease.skipped
        + ", failed " + (receipt.awaitingRelease.failed ?? []).length + ")"
      : "off"),
    formatEarlyCloseComments(receipt.earlyCloseComments),
    ...(receipt.releasedOpenList ? [formatReleasedOpenList(receipt.releasedOpenList)] : []),
    ...(receipt.productionEvidence ? [formatProductionEvidence(receipt.productionEvidence)] : []),
    "",
    "| Issue | Result | Diagnostic |",
    "| --- | --- | --- |",
  ];
  for (const result of results) {
    const label = result.issue.url
      ? "[#" + result.issue.number + "](" + result.issue.url + ")"
      : "#" + result.issue.number;
    lines.push("| " + label + " | " + result.decision.code + " | "
      + String(result.decision.detail ?? "").replaceAll("|", "\\|").replaceAll("\n", " ") + " |");
  }
  return lines.join("\n") + "\n";
}

const countBy = (values) => [...values.reduce((counts, value) => counts.set(value, (counts.get(value) ?? 0) + 1), new Map())];

// The summary of a private repository in a public run: counts per result code, no Issue numbers, links or diagnostics.
function formatCompletionCounts(receipt) {
  const results = receipt.results ?? [];
  const early = receipt.earlyCloseComments;
  const list = receipt.releasedOpenList;
  const evidence = receipt.productionEvidence;
  const awaiting = receipt.awaitingRelease;
  return [
    "# Completion " + receipt.repository + " (" + receipt.strategy + ")",
    "",
    "- Evaluated open Issues: " + results.length,
    "- Awaiting release: " + (awaiting?.enabled
      ? "set " + awaiting.updated.length + ", unchanged " + awaiting.skipped + ", failed " + (awaiting.failed ?? []).length : "off"),
    "- Early close comments: " + (early?.enabled
      ? "created " + early.created.length + ", updated " + early.updated.length + ", unchanged " + early.unchanged + ", failed " + (early.failed ?? []).length : "off"),
    ...(list ? ["- Released but still open list: " + (list.failed ? "failed" : list.listed.length + " Issue(s) listed") + ", " + list.unjudged.length + " not judged"] : []),
    ...(evidence ? ["- Production evidence: " + evidence.deploymentsRead + " deployment(s) read, " + (evidence.checked ?? []).length + " checked, "
      + (evidence.checked ?? []).filter((row) => row.valid).length + " valid"] : []),
    "",
    "| Result | Issues |",
    "| --- | --- |",
    ...countBy(results.map((result) => result.decision.code)).map(([code, count]) => "| " + code + " | " + count + " |"),
  ].join("\n") + "\n";
}

/**
 * What a run publishes: the summary, the failure lines (exit 1), the warnings and the receipt. A public run shows counts for a private
 * repository; for a public one it withholds error texts and each diagnostic that refers to a private repository. `receipt` is
 * what `--output` writes.
 */
export function completionOutput(receipt, { env = process.env, registry = loadRegistry() } = {}) {
  const early = receipt.earlyCloseComments?.failed ?? [];
  const warn = (text) => "::warning title=Early close comment failed::" + text;
  const publicRun = isPublicRun(env, registry);
  if (publicRun && !receipt.skipped && !isPublicRepository(receipt.repository, registry)) {
    const awaitingFailed = (receipt.awaitingRelease?.failed ?? []).length;
    return {
      summary: formatCompletionCounts(receipt),
      failures: [
        ...(awaitingFailed > 0 ? ["Awaiting release write failed for " + awaitingFailed + " Issue(s) of " + receipt.repository] : []),
        ...(receipt.releasedOpenList?.failed ? ["Released but still open list failed for " + receipt.repository] : []),
      ],
      warnings: early.length > 0 ? [warn(early.length + " Issue(s) of " + receipt.repository)] : [],
      receipt: {
        contract: receipt.contract, repository: receipt.repository, strategy: receipt.strategy,
        counts: Object.fromEntries(countBy((receipt.results ?? []).map((result) => result.decision.code))), note: WITHHELD,
      },
    };
  }
  const safe = (text) => (publicRun && !isPublishable(String(text ?? ""), registry) ? withheldError(text) : text);
  const safeError = (text) => (publicRun ? withheldError(text) : text);
  const shown = receipt.skipped ? receipt : {
    ...receipt,
    results: (receipt.results ?? []).map((result) => ({ ...result, decision: { ...result.decision, detail: safe(result.decision.detail) } })),
    ...(receipt.earlyCloseComments ? { earlyCloseComments: { ...receipt.earlyCloseComments,
      failed: early.map((entry) => ({ ...entry, detail: safeError(entry.detail) })),
      ...(receipt.earlyCloseComments.skipped ? { skipped: safe(receipt.earlyCloseComments.skipped) } : {}) } } : {}),
    ...(receipt.productionEvidence?.checked ? { productionEvidence: { ...receipt.productionEvidence,
      checked: receipt.productionEvidence.checked.map((row) => (row.reason ? { ...row, reason: safe(row.reason) } : row)) } } : {}),
    ...(receipt.releasedOpenList?.failed ? { releasedOpenList: { ...receipt.releasedOpenList, failed: safeError(receipt.releasedOpenList.failed) } } : {}),
  };
  return {
    receipt: shown,
    summary: formatCompletionSummary(shown),
    failures: completionFailures(shown),
    warnings: (shown.earlyCloseComments?.failed ?? []).map((entry) => warn("#" + entry.number + ": " + entry.detail.replaceAll("\n", " "))),
  };
}

function parseArgs(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) throw new Error("Unexpected argument: " + value);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw new Error("Missing value for " + value);
    args.set(value, next);
    index += 1;
  }
  return args;
}

/** runCompletion switches of the CLI, read from the environment. */
export function completionOptionsFromEnv(env) {
  return {
    reconcileProjectStatus: env.CHIPIN_COMPLETION_PROJECT_RECONCILE !== "0",
    awaitingRelease: env.CHIPIN_COMPLETION_AWAITING_RELEASE === "1",
    // on by default (.github#263); "0" turns the early close comment off. It runs only for production-merge and
    // deployment-receipt; integration-merge never reads closed Issues.
    earlyCloseComment: env.CHIPIN_COMPLETION_EARLY_CLOSE_COMMENT !== "0",
    // org sweeps set it: a registry record switched to `capabilities.completion: manual` is a green no-op there
    skipWhenManual: env.CHIPIN_COMPLETION_SKIP_MANUAL === "1",
    // the released-but-open list (.github#387): only the frontend org sweep sets it
    ...(env.CHIPIN_COMPLETION_RELEASED_OPEN_LIST === "1" ? { releasedOpenList: true } : {}),
  };
}

/** What makes a finished run red (exit 1): the closes are done, but a later write failed. */
export function completionFailures(receipt) {
  const failed = receipt.awaitingRelease?.failed ?? [];
  return [
    ...(failed.length > 0 ? ["Awaiting release write failed for Issue(s) " + failed.map((number) => "#" + number).join(", ")] : []),
    ...(receipt.releasedOpenList?.failed ? ["Released but still open list failed: " + receipt.releasedOpenList.failed] : []),
  ];
}

export async function main(argv = process.argv.slice(2), env = process.env, overrides = {}) {
  const { stdout = process.stdout, stderr = process.stderr } = overrides;
  if (env.CHIPIN_COMPLETION_WRITE !== "1") {
    throw new OwnError("CHIPIN_COMPLETION_WRITE=1 is required");
  }
  const token = env.CHIPIN_CANONICAL_WRITE_TOKEN;
  if (!token) throw new OwnError("CHIPIN_CANONICAL_WRITE_TOKEN is required");

  const args = parseArgs(argv);
  const repository = args.get("--repository") ?? env.GITHUB_REPOSITORY ?? null;
  if (!repository) throw new OwnError("--repository owner/name (or GITHUB_REPOSITORY) is required");

  const receipt = await (overrides.run ?? runCompletion)(overrides.client ?? new GitHubClient(token), { repository, ...completionOptionsFromEnv(env) });
  const { summary, failures, warnings, receipt: published } = completionOutput(receipt, { env });
  const notice = completionSkipNotice(receipt);
  if (notice) stdout.write(notice + "\n");
  stdout.write(summary);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary, "utf8");
  if (args.get("--output")) fs.writeFileSync(args.get("--output"), JSON.stringify(published, null, 2) + "\n", "utf8");
  for (const failure of failures) {
    stderr.write(failure + "\n");
    process.exitCode = 1;
  }
  // a failed early close comment never fails the run (the closes are done); it is annotated for the run page
  for (const warning of warnings) stdout.write(warning + "\n");
}

const isMainModule = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  main().catch((error) => {
    const index = process.argv.indexOf("--repository");
    process.stderr.write(visibleErrorText(error, index > 0 ? process.argv[index + 1] : process.env.GITHUB_REPOSITORY,
      { text: error instanceof Error ? error.stack ?? error.message : String(error) }) + "\n");
    process.exitCode = 1;
  });
}
