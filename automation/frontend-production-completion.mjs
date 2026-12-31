import fs from "node:fs";
import process from "node:process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { GitHubClient, readProjectSnapshot, rereadGrownList } from "./github-metadata.mjs";
import {
  FRONTEND_REPOSITORY,
  INTEGRATION_BRANCH,
  PRODUCTION_BRANCH,
  evaluateIssueForCompletion,
  evaluateRequiredRelationships,
} from "./frontend-production-completion-policy.mjs";
import { LINKED_PULL_REQUEST_FIELDS, countedLinkedPullRequests } from "./known-accounts.mjs";
import { releasedOpenListOf } from "./released-open-list.mjs";

const OPEN_ISSUES_QUERY = [
  "query FrontendCompletionCandidates($owner: String!, $repo: String!, $after: String) {",
  "  repository(owner: $owner, name: $repo) {",
  "    issues(first: 100, after: $after, states: [OPEN], orderBy: {field: UPDATED_AT, direction: ASC}) {",
  "      totalCount",
  "      pageInfo { hasNextPage endCursor }",
  "      nodes {",
  "        number title url state createdAt updatedAt lastEditedAt",
  "        body viewerDidAuthor labels(first: 100) { nodes { name } }",
  "        linkedBranches(first: 100) { totalCount }",
  "        timelineItems(last: 100, itemTypes: [CLOSED_EVENT, REOPENED_EVENT, RENAMED_TITLE_EVENT]) {",
  "          totalCount",
  "          nodes {",
  "            __typename",
  "            ... on ClosedEvent { createdAt }",
  "            ... on ReopenedEvent { createdAt }",
  "            ... on RenamedTitleEvent { createdAt }",
  "          }",
  "        }",
  "        closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {",
  "          totalCount",
  "          nodes {",
  "            number url state baseRefName headRefName headRefOid body",
  "            " + LINKED_PULL_REQUEST_FIELDS,
  "            mergeCommit { oid }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const BODY_REVISIONS_QUERY = [
  "query FrontendCompletionBodyRevisions($owner: String!, $repo: String!, $number: Int!, $after: String) {",
  "  repository(owner: $owner, name: $repo) {",
  "    issue(number: $number) {",
  "      number createdAt lastEditedAt includesCreatedEdit",
  "      userContentEdits(first: 100, after: $after) {",
  "        totalCount",
  "        pageInfo { hasNextPage endCursor }",
  "        nodes { editedAt deletedAt diff }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const PROJECT_CONFIG = {
  organization: "ChipIn-one",
  project: { number: 5, statusField: "Status" },
};
const REOPEN_FALLBACK_STATUS = "In Progress";

const PROJECT_ITEM_STATUS_QUERY = [
  "query FrontendCompletionProjectItem($itemId: ID!) {",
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
  "mutation SetFrontendCompletionStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {",
  "  updateProjectV2ItemFieldValue(input: {",
  "    projectId: $projectId, itemId: $itemId, fieldId: $fieldId,",
  "    value: { singleSelectOptionId: $optionId }",
  "  }) { projectV2Item { id } }",
  "}",
].join("\n");

function splitRepository(repository) {
  const [owner, repo, extra] = repository.split("/");
  if (!owner || !repo || extra) throw new Error("Invalid repository identity: " + repository);
  return { owner, repo };
}

function normalizePullRequest(node) {
  return {
    number: node.number,
    url: node.url ?? null,
    state: node.state ?? null,
    mergedAt: node.mergedAt ?? null,
    baseRefName: node.baseRefName ?? null,
    headRefName: node.headRefName ?? null,
    headRefOid: node.headRefOid ?? null,
    repository: node.repository?.nameWithOwner ?? null,
    headRepository: node.headRepository?.nameWithOwner ?? null,
    mergeCommitSha: node.mergeCommit?.oid ?? null,
    body: node.body ?? null,
  };
}

function normalizeRelatedIssue(item) {
  return {
    repository: item.repository_url?.split("/repos/")[1] ?? null,
    number: item.number ?? null,
    state: item.state ?? null,
    stateReason: item.state_reason ?? null,
  };
}

export async function readRequiredRelationships(client, repository, number) {
  const { owner, repo } = splitRepository(repository);
  const root = "/repos/" + owner + "/" + repo + "/issues/" + number;
  const [blockedBy, subIssues] = await Promise.all([
    client.listAll(root + "/dependencies/blocked_by"),
    client.listAll(root + "/sub_issues"),
  ]);

  return {
    requiredRelationshipsReadable: true,
    blockedBy: blockedBy.map(normalizeRelatedIssue),
    subIssues: subIssues.map(normalizeRelatedIssue),
  };
}

export function normalizeTimeline(connection) {
  const nodes = Array.isArray(connection?.nodes) ? connection.nodes.filter(Boolean) : null;
  if (!nodes || !Number.isInteger(connection?.totalCount)) {
    return { readable: false, detail: "Issue timeline (closed/reopened/renamed events) is unreadable." };
  }
  if (nodes.length !== connection.totalCount) {
    return {
      readable: false,
      detail: "Issue timeline is incomplete: read " + nodes.length + " of " + connection.totalCount
        + " closed/reopened/renamed events.",
    };
  }
  const byType = (typename) => nodes
    .filter((event) => event.__typename === typename)
    .map((event) => event.createdAt ?? null);
  const timeline = {
    closedAt: byType("ClosedEvent"),
    reopenedAt: byType("ReopenedEvent"),
    renamedAt: byType("RenamedTitleEvent"),
  };
  for (const values of Object.values(timeline)) {
    if (values.some((value) => typeof value !== "string" || !Number.isFinite(Date.parse(value)))) {
      return { readable: false, detail: "An Issue timeline event has no readable timestamp." };
    }
  }
  return { readable: true, ...timeline };
}

function normalizeIssue(node, repository) {
  const timeline = normalizeTimeline(node.timelineItems);
  const reopenedAt = timeline.readable ? (timeline.reopenedAt.slice().sort().at(-1) ?? null) : null;
  const linked = node.closedByPullRequestsReferences;
  const development = countedLinkedPullRequests(
    { totalCount: Number(linked?.totalCount ?? 0), nodes: linked?.nodes ?? [] },
    repository,
  );
  const releasedOpenList = releasedOpenListOf(node);

  return {
    number: node.number,
    title: node.title ?? "",
    url: node.url ?? null,
    state: node.state ?? null,
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? null,
    lastEditedAt: node.lastEditedAt ?? null,
    reopenedAt,
    timeline,
    linkedBranchCount: Number(node.linkedBranches?.totalCount ?? 0),
    linkedPullRequestTotalCount: development.totalCount,
    linkedPullRequests: development.nodes.filter(Boolean).map(normalizePullRequest),
    // the engine's own list Issue (.github#387); the body of any other Issue is not kept here
    ...(releasedOpenList ? { releasedOpenList } : {}),
  };
}

export async function readOpenFrontendIssues(client, repository = FRONTEND_REPOSITORY) {
  return rereadGrownList(() => readOpenFrontendIssuesOnce(client, repository));
}

async function readOpenFrontendIssuesOnce(client, repository) {
  const { owner, repo } = splitRepository(repository);
  const issues = [];
  let after = null;
  let totalCount = null;

  for (;;) {
    const data = await client.graphql(OPEN_ISSUES_QUERY, { owner, repo, after });
    const connection = data.repository?.issues;
    if (!connection?.pageInfo || !Array.isArray(connection.nodes)) {
      throw new Error("Frontend open-issue pagination is unreadable");
    }

    totalCount ??= connection.totalCount;
    issues.push(...connection.nodes.filter(Boolean).map((node) => normalizeIssue(node, repository)));

    if (!connection.pageInfo.hasNextPage) break;
    if (!connection.pageInfo.endCursor) {
      throw new Error("Frontend open-issue pagination cursor is missing");
    }
    after = connection.pageInfo.endCursor;
  }

  if (Number.isInteger(totalCount) && issues.length !== totalCount) {
    const error = new Error("Frontend open-issue pagination is incomplete: read "
      + issues.length + " of " + totalCount);
    if (issues.length > totalCount) error.code = "OPEN_ISSUES_GREW";
    throw error;
  }
  return issues;
}

export async function readIssueBodyRevisions(client, repository, number) {
  const { owner, repo } = splitRepository(repository);
  const revisions = [];
  let after = null;
  let totalCount = null;
  let lastEditedAt = null;
  let createdAt = null;

  for (;;) {
    const data = await client.graphql(BODY_REVISIONS_QUERY, { owner, repo, number, after });
    const issue = data?.repository?.issue;
    const connection = issue?.userContentEdits;
    if (issue?.number !== number || !connection?.pageInfo || !Array.isArray(connection.nodes)) {
      throw new Error("Issue #" + number + " edit history is unreadable");
    }
    // The original body must be part of the history, otherwise the first edit cannot be compared
    // against it and a scope change could be missed (fail closed instead).
    if (issue.includesCreatedEdit !== true) {
      throw new Error("Issue #" + number + " edit history does not include the original revision");
    }
    totalCount ??= connection.totalCount;
    lastEditedAt ??= issue.lastEditedAt ?? null;
    createdAt ??= issue.createdAt ?? null;
    for (const node of connection.nodes.filter(Boolean)) {
      if (node.deletedAt || typeof node.diff !== "string") {
        throw new Error("Issue #" + number + " has a deleted or unreadable body revision at "
          + (node.editedAt ?? "unknown"));
      }
      revisions.push({ editedAt: node.editedAt ?? null, body: node.diff });
    }
    if (!connection.pageInfo.hasNextPage) break;
    if (!connection.pageInfo.endCursor) {
      throw new Error("Issue #" + number + " edit history pagination cursor is missing");
    }
    after = connection.pageInfo.endCursor;
  }

  if (!Number.isInteger(totalCount) || revisions.length !== totalCount) {
    throw new Error("Issue #" + number + " edit history is incomplete: read "
      + revisions.length + " of " + (totalCount ?? "unknown"));
  }
  return { lastEditedAt, createdAt, revisions };
}

export async function readScopeHistory(client, repository, issue) {
  if (!issue.timeline || issue.timeline.readable !== true) {
    return { readable: false, detail: issue.timeline?.detail ?? "Issue timeline was not read." };
  }
  const history = {
    readable: true,
    closedAt: issue.timeline.closedAt,
    reopenedAt: issue.timeline.reopenedAt,
    renamedAt: issue.timeline.renamedAt,
    bodyRevisions: [],
  };
  if (!issue.lastEditedAt) return history;

  try {
    const { lastEditedAt, createdAt, revisions } = await readIssueBodyRevisions(client, repository, issue.number);
    if (issue.createdAt && createdAt !== issue.createdAt) {
      return { readable: false, detail: "Issue #" + issue.number + " createdAt differs between reads (" + issue.createdAt + " vs " + createdAt + ")." };
    }
    if (lastEditedAt !== issue.lastEditedAt) {
      return {
        readable: false,
        detail: "Issue #" + issue.number + " was edited while the sweep ran (lastEditedAt "
          + issue.lastEditedAt + " -> " + lastEditedAt + ").",
      };
    }
    return { ...history, bodyRevisions: revisions };
  } catch (error) {
    return { readable: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function readProductionReleases(client, repository = FRONTEND_REPOSITORY) {
  const { owner, repo } = splitRepository(repository);
  const pulls = await client.listAll("/repos/" + owner + "/" + repo
    + "/pulls?state=closed&base=" + PRODUCTION_BRANCH + "&sort=updated&direction=desc");

  return pulls
    .filter((pull) => pull.merged_at
      && pull.base?.ref === PRODUCTION_BRANCH
      && pull.head?.ref === INTEGRATION_BRANCH
      && pull.head?.repo?.full_name === repository
      && pull.head?.sha)
    .map((pull) => ({
      number: pull.number,
      url: pull.html_url ?? null,
      mergedAt: pull.merged_at,
      headSha: pull.head.sha,
    }))
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
}

function projectStatusCoordinates(project, desiredStatus) {
  const fields = (project?.fields ?? []).filter((field) => field?.name === PROJECT_CONFIG.project.statusField);
  if (fields.length !== 1) {
    throw new Error("Project Status field is missing or ambiguous (" + fields.length + " matches)");
  }
  const field = fields[0];
  if (field.isIssueField === true) throw new Error("Project Status must remain project-local");
  const options = (field.options ?? []).filter((option) => option?.name === desiredStatus);
  if (options.length !== 1) {
    throw new Error(desiredStatus + " Status option is missing or ambiguous (" + options.length + " matches)");
  }
  if (!project?.id || !field?.id || !options[0]?.id) {
    throw new Error("Project Status mutation coordinates are unreadable");
  }
  return {
    projectId: project.id,
    fieldId: field.id,
    optionId: options[0].id,
  };
}

async function readProjectItemStatus(client, itemId) {
  const data = await client.graphql(PROJECT_ITEM_STATUS_QUERY, { itemId });
  const item = data?.node;
  if (item?.id !== itemId) throw new Error("Project item status read did not return the expected item");
  return item.fieldValueByName?.name ?? null;
}

export async function reconcileOpenDoneProjectStatus(
  client,
  issue,
  project,
  repository = FRONTEND_REPOSITORY,
) {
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
  if (currentStatus !== "Done") {
    return { mutated: false, code: "project-status-valid", detail: "Project Status is not Done.", status: currentStatus };
  }

  const { owner, repo } = splitRepository(repository);
  const currentIssue = await client.request("/repos/" + owner + "/" + repo + "/issues/" + issue.number);
  if (currentIssue.pull_request) throw new Error("Refusing to reconcile PR #" + issue.number + " as an Issue");
  if (currentIssue.state !== "open") {
    return { mutated: false, code: "issue-no-longer-open", detail: "Issue is no longer open." };
  }

  const coordinates = projectStatusCoordinates(project, REOPEN_FALLBACK_STATUS);
  const data = await client.graphql(SET_PROJECT_STATUS, {
    projectId: coordinates.projectId,
    itemId,
    fieldId: coordinates.fieldId,
    optionId: coordinates.optionId,
  });
  if (data?.updateProjectV2ItemFieldValue?.projectV2Item?.id !== itemId) {
    throw new Error("Project Status mutation did not return the expected item id");
  }

  const readBack = await readProjectItemStatus(client, itemId);
  if (readBack !== REOPEN_FALLBACK_STATUS) {
    throw new Error("Project Status did not read back as " + REOPEN_FALLBACK_STATUS);
  }
  return {
    mutated: true,
    code: "project-status-reactivated",
    detail: "Open Issue had derived Done; normalized Project Status to " + REOPEN_FALLBACK_STATUS + ".",
  };
}

export async function compareContainsCommit(client, repository, commitSha, releaseHeadSha) {
  if (!/^[0-9a-f]{40}$/iu.test(commitSha) || !/^[0-9a-f]{40}$/iu.test(releaseHeadSha)) {
    throw new Error("Commit ancestry check requires full 40-character SHAs");
  }
  if (commitSha.toLowerCase() === releaseHeadSha.toLowerCase()) return true;

  const { owner, repo } = splitRepository(repository);
  const comparison = await client.request("/repos/" + owner + "/" + repo
    + "/compare/" + commitSha + "..." + releaseHeadSha);
  return comparison.status === "ahead"
    && comparison.merge_base_commit?.sha?.toLowerCase() === commitSha.toLowerCase();
}

export async function closeIssueAsCompleted(client, issue, repository = FRONTEND_REPOSITORY) {
  const { owner, repo } = splitRepository(repository);
  const root = "/repos/" + owner + "/" + repo + "/issues/" + issue.number;
  const current = await client.request(root);

  if (current.pull_request) throw new Error("Refusing to mutate PR #" + issue.number + " as an Issue");
  if (current.state !== "open") {
    return { mutated: false, code: "already-closed", detail: "Manual closure is preserved." };
  }
  if (issue.updatedAt && current.updated_at !== issue.updatedAt) {
    return {
      mutated: false,
      code: "stale-snapshot",
      detail: "Issue changed after evaluation; leave open for the next fail-closed rerun.",
    };
  }

  const updated = await client.request(root, {
    method: "PATCH",
    body: { state: "closed", state_reason: "completed" },
  });
  if (updated.state !== "closed" || updated.state_reason !== "completed") {
    throw new Error("Issue #" + issue.number + " did not read back as closed/completed");
  }
  return { mutated: true, code: "closed-completed", detail: "Closed as completed." };
}

export async function runCompletionSweep(
  client,
  repository = FRONTEND_REPOSITORY,
  { reconcileProjectStatus = true } = {},
) {
  const [issues, releases, project] = await Promise.all([
    readOpenFrontendIssues(client, repository),
    readProductionReleases(client, repository),
    reconcileProjectStatus ? readProjectSnapshot(client, PROJECT_CONFIG) : Promise.resolve(null),
  ]);
  const reconcileProject = async (issue) => {
    if (!reconcileProjectStatus) {
      return {
        mutated: false,
        code: "project-reconciliation-disabled",
        detail: "Project reconciliation is disabled for repository-local execution.",
      };
    }
    return reconcileOpenDoneProjectStatus(client, issue, project, repository);
  };

  const ancestryCache = new Map();
  const containsCommit = async (commitSha, releaseHeadSha) => {
    const key = commitSha + ":" + releaseHeadSha;
    if (!ancestryCache.has(key)) {
      ancestryCache.set(key, compareContainsCommit(client, repository, commitSha, releaseHeadSha));
    }
    return ancestryCache.get(key);
  };

  const results = [];
  for (const issue of issues) {
    let relationships;
    try {
      relationships = await readRequiredRelationships(client, repository, issue.number);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        issue,
        decision: {
          action: "leave-open",
          code: "required-relationships-unreadable",
          detail: "Required sub-issue/blocking relationships are unreadable: " + detail,
        },
      });
      continue;
    }

    const issueWithRelationships = { ...issue, ...relationships };
    const decision = await evaluateIssueForCompletion(issueWithRelationships, {
      repository,
      releases,
      containsCommit,
      readScopeHistory: (candidate) => readScopeHistory(client, repository, candidate),
    });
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
        decision: {
          action: "leave-open",
          code: "required-relationships-unreadable",
          detail: "Required relationships became unreadable before close: " + detail,
        },
      });
      continue;
    }
    const finalRelationshipBlocker = evaluateRequiredRelationships({
      ...issue,
      ...finalRelationships,
    });
    if (finalRelationshipBlocker) {
      results.push({ issue, decision: finalRelationshipBlocker });
      continue;
    }

    const mutation = await closeIssueAsCompleted(client, issue, repository);
    if (mutation.mutated || mutation.code === "already-closed") {
      results.push({
        issue,
        decision: mutation.mutated
          ? {
            action: "closed",
            code: mutation.code,
            detail: decision.detail + " " + mutation.detail,
          }
          : { action: "leave-open", code: mutation.code, detail: mutation.detail },
      });
      continue;
    }

    const projectReconciliation = await reconcileProject(issue);
    results.push({
      issue,
      decision: {
        action: "leave-open",
        code: mutation.code,
        detail: mutation.detail + (projectReconciliation.mutated ? " " + projectReconciliation.detail : ""),
      },
    });
  }
  return results;
}

export function formatSweepSummary(results) {
  const closed = results.filter((result) => result.decision.code === "closed-completed").length;
  const lines = [
    "# Frontend production completion",
    "",
    "- Evaluated open Issues: " + results.length,
    "- Closed as completed: " + closed,
    "- Left open: " + (results.length - closed),
    "",
    "| Issue | Result | Diagnostic |",
    "| --- | --- | --- |",
  ];
  for (const result of results) {
    const label = result.issue.url
      ? "[#" + result.issue.number + "](" + result.issue.url + ")"
      : "#" + result.issue.number;
    lines.push("| " + label + " | " + result.decision.code + " | "
      + result.decision.detail.replaceAll("|", "\\|").replaceAll("\n", " ") + " |");
  }
  return lines.join("\n") + "\n";
}

async function main() {
  if (process.env.CHIPIN_FRONTEND_COMPLETION_WRITE !== "1") {
    throw new Error("CHIPIN_FRONTEND_COMPLETION_WRITE=1 is required");
  }
  const token = process.env.CHIPIN_CANONICAL_WRITE_TOKEN;
  if (!token) throw new Error("CHIPIN_CANONICAL_WRITE_TOKEN is required");

  const reconcileProjectStatus = process.env.CHIPIN_FRONTEND_COMPLETION_PROJECT_RECONCILE !== "0";
  const results = await runCompletionSweep(
    new GitHubClient(token),
    FRONTEND_REPOSITORY,
    { reconcileProjectStatus },
  );
  const summary = formatSweepSummary(results);
  process.stdout.write(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, "utf8");
  }
}

const isMainModule = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  main().catch((error) => {
    process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + "\n");
    process.exitCode = 1;
  });
}
