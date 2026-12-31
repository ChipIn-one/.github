import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  contractProjection,
  evaluateIssueForCompletion,
  isSameScopeText,
  normalizeCheckboxes,
  resolveScopeFreshnessFloor,
} from "./frontend-production-completion-policy.mjs";
import {
  closeIssueAsCompleted,
  compareContainsCommit,
  normalizeTimeline,
  readIssueBodyRevisions,
  readOpenFrontendIssues,
  readProductionReleases,
  readRequiredRelationships,
  readScopeHistory,
  reconcileOpenDoneProjectStatus,
  runCompletionSweep,
} from "./frontend-production-completion.mjs";

const repository = "ChipIn-one/chipin-frontend";

function linkedPr({
  number = 10,
  mergedAt = "2026-10-01T10:00:00Z",
  mergeCommitSha = "1111111111111111111111111111111111111111",
  baseRefName = "dev",
  headRefName = "feat/issue-1-work",
  headRepository = repository,
  prRepository = repository,
  body = "",
} = {}) {
  return {
    number,
    state: "MERGED",
    mergedAt,
    mergeCommitSha,
    baseRefName,
    headRefName,
    headRepository,
    repository: prRepository,
    body,
  };
}

function issue({
  number = 1,
  state = "OPEN",
  updatedAt = "2026-10-07T10:00:00Z",
  lastEditedAt = null,
  reopenedAt = null,
  linkedBranchCount = 0,
  linkedPullRequests = [linkedPr()],
  linkedPullRequestTotalCount = linkedPullRequests.length,
  requiredRelationshipsReadable = true,
  blockedBy = [],
  subIssues = [],
  milestone = null,
  scopeHistory,
} = {}) {
  const value = {
    number,
    state,
    updatedAt,
    lastEditedAt,
    reopenedAt,
    linkedBranchCount,
    linkedPullRequests,
    linkedPullRequestTotalCount,
    requiredRelationshipsReadable,
    blockedBy,
    subIssues,
    milestone,
  };
  if (scopeHistory !== undefined) value.scopeHistory = scopeHistory;
  return value;
}

function scopeHistory({
  readable = true,
  closedAt = [],
  reopenedAt = [],
  renamedAt = [],
  bodyRevisions = [],
  detail,
} = {}) {
  return readable
    ? { readable, closedAt, reopenedAt, renamedAt, bodyRevisions }
    : { readable, detail: detail ?? "test: unreadable" };
}

const BODY_V1 = "## Acceptance\n\n- [ ] first\n- [ ] second\n";
const BODY_V1_TICKED = "## Acceptance\n\n- [x] first\n- [X] second\n";
const BODY_V2 = "## Acceptance\n\n- [x] first\n- [x] second\n- [ ] third\n";

function release({
  number = 20,
  mergedAt = "2026-10-02T10:00:00Z",
  headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
} = {}) {
  return { number, mergedAt, headSha };
}

test("keeps a dev-only implementation Issue open", async () => {
  const decision = await evaluateIssueForCompletion(issue(), {
    repository,
    releases: [],
    containsCommit: async () => false,
  });

  assert.equal(decision.action, "leave-open");
  assert.equal(decision.code, "awaiting-production");
});

test("Issue scope: partial on the last linked PR keeps a released Issue open until a later PR without it (#473)", async () => {
  const options = { repository, releases: [release()], containsCommit: async () => true };
  const partial = linkedPr({ body: "Issue scope: partial" });
  const open = await evaluateIssueForCompletion(issue({ linkedPullRequests: [partial] }), options);
  assert.equal(open.code, "issue-scope-partial");
  assert.match(open.detail, /#10/u);
  const later = linkedPr({ number: 11, mergedAt: "2026-10-01T12:00:00Z" });
  const closed = await evaluateIssueForCompletion(issue({ linkedPullRequests: [partial, later] }), options);
  assert.equal(closed.action, "close-completed");
});

test("closes only after implementation is contained by a merged dev-to-main release", async () => {
  const decision = await evaluateIssueForCompletion(issue(), {
    repository,
    releases: [release()],
    containsCommit: async (commitSha, releaseHeadSha) => (
      commitSha === "1111111111111111111111111111111111111111"
      && releaseHeadSha === "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    ),
  });

  assert.equal(decision.action, "close-completed");
  assert.match(decision.detail, /release PR #20/u);
});

test("multiple linked implementation PRs stay open until every change reaches production", async () => {
  const first = linkedPr({
    number: 10,
    mergeCommitSha: "1111111111111111111111111111111111111111",
  });
  const second = linkedPr({
    number: 11,
    mergedAt: "2026-10-03T10:00:00Z",
    mergeCommitSha: "2222222222222222222222222222222222222222",
  });
  const target = issue({ linkedPullRequests: [first, second] });
  const releases = [
    release({ number: 20, headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    release({
      number: 21,
      mergedAt: "2026-10-04T10:00:00Z",
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }),
  ];

  const blocked = await evaluateIssueForCompletion(target, {
    repository,
    releases,
    containsCommit: async (commitSha, releaseHeadSha) => (
      commitSha === first.mergeCommitSha
      && releaseHeadSha === "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    ),
  });
  assert.equal(blocked.code, "awaiting-production");

  const complete = await evaluateIssueForCompletion(target, {
    repository,
    releases,
    containsCommit: async (commitSha, releaseHeadSha) => (
      (commitSha === first.mergeCommitSha
        && releaseHeadSha === "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      || (commitSha === second.mergeCommitSha
        && releaseHeadSha === "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    ),
  });
  assert.equal(complete.action, "close-completed");
});

test("missing or ambiguous Development evidence blocks completion", async () => {
  const missing = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [],
    linkedPullRequestTotalCount: 0,
  }), { repository, releases: [], containsCommit: async () => false });
  assert.equal(missing.code, "missing-development");
  assert.match(missing.detail, /Development/u);

  const incomplete = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [linkedPr()],
    linkedPullRequestTotalCount: 2,
  }), { repository, releases: [], containsCommit: async () => false });
  assert.equal(incomplete.code, "ambiguous-development");

  const pendingBranch = await evaluateIssueForCompletion(issue({
    linkedBranchCount: 1,
    linkedPullRequests: [],
    linkedPullRequestTotalCount: 0,
  }), { repository, releases: [], containsCommit: async () => false });
  assert.equal(pendingBranch.code, "development-branch-pending");

  const crossRepository = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [linkedPr({ prRepository: "ChipIn-one/chipin-backend" })],
  }), { repository, releases: [release()], containsCommit: async () => true });
  assert.equal(crossRepository.code, "ambiguous-development");
});

test("required native relationships fail closed while unfinished or unreadable", async () => {
  const unreadable = await evaluateIssueForCompletion(issue({
    requiredRelationshipsReadable: false,
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(unreadable.code, "required-relationships-unreadable");

  const openSubIssue = await evaluateIssueForCompletion(issue({
    subIssues: [{ repository, number: 99, state: "open", stateReason: null }],
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(openSubIssue.code, "required-sub-issue-incomplete");
  assert.match(openSubIssue.detail, /#99/u);

  const cancelledSubIssue = await evaluateIssueForCompletion(issue({
    subIssues: [{ repository, number: 98, state: "closed", stateReason: "not_planned" }],
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(cancelledSubIssue.code, "required-sub-issue-incomplete");
  assert.match(cancelledSubIssue.detail, /closed\/not_planned/u);

  const missingReasonSubIssue = await evaluateIssueForCompletion(issue({
    subIssues: [{ repository, number: 97, state: "closed", stateReason: null }],
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(missingReasonSubIssue.code, "required-sub-issue-incomplete");

  const openBlocker = await evaluateIssueForCompletion(issue({
    blockedBy: [{ repository, number: 77, state: "open" }],
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(openBlocker.code, "blocked-by-open-issue");
  assert.match(openBlocker.detail, /#77/u);

  const finishedRelationships = await evaluateIssueForCompletion(issue({
    subIssues: [{ repository, number: 99, state: "closed", stateReason: "completed" }],
    blockedBy: [{ repository, number: 77, state: "closed" }],
  }), {
    repository,
    releases: [release()],
    containsCommit: async () => true,
  });
  assert.equal(finishedRelationships.action, "close-completed");
});

test("reopened or edited scope requires fresh implementation evidence", async () => {
  const oldPr = linkedPr({
    number: 10,
    mergedAt: "2026-10-01T10:00:00Z",
    mergeCommitSha: "1111111111111111111111111111111111111111",
  });
  const reopened = issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    linkedPullRequests: [oldPr],
  });

  const stale = await evaluateIssueForCompletion(reopened, {
    repository,
    releases: [release({
      number: 20,
      mergedAt: "2026-10-02T10:00:00Z",
    })],
    containsCommit: async () => true,
  });
  assert.equal(stale.code, "scope-changed-after-implementation");

  const newPr = linkedPr({
    number: 12,
    mergedAt: "2026-10-06T10:00:00Z",
    mergeCommitSha: "3333333333333333333333333333333333333333",
  });
  const refreshed = await evaluateIssueForCompletion(issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    lastEditedAt: "2026-10-05T11:00:00Z",
    linkedPullRequests: [oldPr, newPr],
  }), {
    repository,
    releases: [release({
      number: 22,
      mergedAt: "2026-10-06T12:00:00Z",
      headSha: "cccccccccccccccccccccccccccccccccccccccc",
    })],
    containsCommit: async () => true,
  });
  assert.equal(refreshed.action, "close-completed");
});

test("milestone presence does not gate production completion", async () => {
  for (const milestone of [null, { title: "POST RELEASE 1.1" }]) {
    const decision = await evaluateIssueForCompletion(issue({ milestone }), {
      repository,
      releases: [release()],
      containsCommit: async () => true,
    });
    assert.equal(decision.action, "close-completed");
  }
});

test("canonical linked dev-to-main PR is itself production evidence", async () => {
  const releasePr = linkedPr({
    number: 30,
    baseRefName: "main",
    headRefName: "dev",
    headRepository: repository,
  });
  const decision = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [releasePr],
  }), { repository, releases: [], containsCommit: async () => false });

  assert.equal(decision.action, "close-completed");
});

test("manual closure and stale snapshots are never overwritten or reopened", async () => {
  const closedCalls = [];
  const closedClient = {
    request: async (path, options = {}) => {
      closedCalls.push({ path, options });
      return { state: "closed", state_reason: "not_planned" };
    },
  };
  const alreadyClosed = await closeIssueAsCompleted(closedClient, issue(), repository);
  assert.equal(alreadyClosed.mutated, false);
  assert.equal(alreadyClosed.code, "already-closed");
  assert.equal(closedCalls.length, 1);

  const staleCalls = [];
  const staleClient = {
    request: async (path, options = {}) => {
      staleCalls.push({ path, options });
      return { state: "open", updated_at: "2026-10-07T11:00:00Z" };
    },
  };
  const stale = await closeIssueAsCompleted(staleClient, issue(), repository);
  assert.equal(stale.mutated, false);
  assert.equal(stale.code, "stale-snapshot");
  assert.equal(staleCalls.length, 1);
});

test("completion write is idempotent and uses only closed/completed", async () => {
  const calls = [];
  const client = {
    request: async (path, options = {}) => {
      calls.push({ path, options });
      if (options.method === "PATCH") {
        return { state: "closed", state_reason: "completed" };
      }
      return { state: "open", updated_at: "2026-10-07T10:00:00Z" };
    },
  };

  const result = await closeIssueAsCompleted(client, issue(), repository);
  assert.equal(result.mutated, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].options.body, {
    state: "closed",
    state_reason: "completed",
  });
});

test("required relationship reads normalize native sub-issues and blockers", async () => {
  const client = {
    listAll: async (path) => {
      if (path.endsWith("/dependencies/blocked_by")) {
        return [{
          number: 7,
          state: "open",
          state_reason: null,
          repository_url: "https://api.github.com/repos/ChipIn-one/chipin-frontend",
        }];
      }
      if (path.endsWith("/sub_issues")) {
        return [{
          number: 8,
          state: "closed",
          state_reason: "completed",
          repository_url: "https://api.github.com/repos/ChipIn-one/chipin-frontend",
        }];
      }
      throw new Error("unexpected relationship path");
    },
  };

  const relationships = await readRequiredRelationships(client, repository, 1);
  assert.equal(relationships.requiredRelationshipsReadable, true);
  assert.deepEqual(relationships.blockedBy, [{
    repository,
    number: 7,
    state: "open",
    stateReason: null,
  }]);
  assert.deepEqual(relationships.subIssues, [{
    repository,
    number: 8,
    state: "closed",
    stateReason: "completed",
  }]);
});

test("reopened open Issue cannot remain in derived Done", async () => {
  let status = "Done";
  const calls = [];
  const client = {
    request: async (path) => {
      calls.push({ kind: "request", path });
      return { state: "open" };
    },
    graphql: async (query, variables) => {
      if (query.includes("query FrontendCompletionProjectItem")) {
        calls.push({ kind: "read-status", variables });
        return {
          node: {
            id: "PVTI_issue_1",
            fieldValueByName: status ? { name: status } : null,
          },
        };
      }
      if (query.includes("mutation SetFrontendCompletionStatus")) {
        calls.push({ kind: "set-status", variables });
        assert.equal(variables.optionId, "option-in-progress");
        status = "In Progress";
        return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_issue_1" } } };
      }
      throw new Error("unexpected GraphQL operation");
    },
  };
  const project = {
    id: "PVT_project_5",
    fields: [{
      id: "PVTF_status",
      name: "Status",
      isIssueField: false,
      options: [
        { id: "option-in-progress", name: "In Progress" },
        { id: "option-done", name: "Done" },
      ],
    }],
    items: [{ id: "PVTI_issue_1", repository, number: 1, status: "Done" }],
  };

  const result = await reconcileOpenDoneProjectStatus(client, issue({ reopenedAt: "2026-10-05T10:00:00Z" }), project);
  assert.equal(result.mutated, true);
  assert.equal(result.code, "project-status-reactivated");
  assert.equal(status, "In Progress");
  assert.equal(calls.filter((call) => call.kind === "set-status").length, 1);
});

test("project normalization never turns a closed not-planned Issue into Done", async () => {
  let mutationCount = 0;
  const client = {
    request: async () => ({ state: "closed", state_reason: "not_planned" }),
    graphql: async (query) => {
      if (query.includes("query FrontendCompletionProjectItem")) {
        return { node: { id: "PVTI_issue_1", fieldValueByName: { name: "Done" } } };
      }
      mutationCount += 1;
      throw new Error("status mutation must not run for a closed Issue");
    },
  };
  const project = {
    id: "PVT_project_5",
    fields: [{
      id: "PVTF_status",
      name: "Status",
      isIssueField: false,
      options: [{ id: "option-in-progress", name: "In Progress" }],
    }],
    items: [{ id: "PVTI_issue_1", repository, number: 1, status: "Done" }],
  };

  const result = await reconcileOpenDoneProjectStatus(client, issue(), project);
  assert.equal(result.mutated, false);
  assert.equal(result.code, "issue-no-longer-open");
  assert.equal(mutationCount, 0);
});

test("privileged completion workflow runs only from trusted master events and cannot dispatch branch code", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/frontend-production-completion.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /^  push:$/m);
  assert.match(workflow, /^    branches:\n      - master$/m);
  assert.match(workflow, /^  schedule:$/m);
  // repository_dispatch always runs the default branch; only the frontend Production hint type (.github#228)
  assert.match(workflow, /^  repository_dispatch:\n    types: \[frontend-production-deployed\]$/m);
  assert.doesNotMatch(workflow, /client_payload/u);
  assert.doesNotMatch(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /CHIPIN_ISSUE_WRITE_TOKEN/u);
});

test("repository-local completion skips Project access and still closes production-complete Issues", async () => {
  let patched = false;
  const mergeCommitSha = "1111111111111111111111111111111111111111";
  const releaseHeadSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const client = {
    graphql: async (query) => {
      if (!query.includes("query FrontendCompletionCandidates")) {
        throw new Error("Project GraphQL must not run in repository-local mode");
      }
      return {
        repository: {
          issues: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              number: 1,
              title: "Production-complete",
              url: "https://github.com/ChipIn-one/chipin-frontend/issues/1",
              state: "OPEN",
              updatedAt: "2026-10-07T10:00:00Z",
              lastEditedAt: null,
              linkedBranches: { totalCount: 0 },
              timelineItems: { totalCount: 0, nodes: [] },
              closedByPullRequestsReferences: {
                totalCount: 1,
                nodes: [{
                  number: 10,
                  url: "https://github.com/ChipIn-one/chipin-frontend/pull/10",
                  state: "MERGED",
                  mergedAt: "2026-10-01T10:00:00Z",
                  baseRefName: "dev",
                  headRefName: "feat/issue-1-work",
                  headRefOid: "2222222222222222222222222222222222222222",
                  repository: { nameWithOwner: repository },
                  headRepository: { nameWithOwner: repository },
                  mergeCommit: { oid: mergeCommitSha }, body: "",
                }],
              },
            }],
          },
        },
      };
    },
    listAll: async (path) => {
      if (path.includes("/pulls?state=closed&base=main")) {
        return [{
          number: 20,
          merged_at: "2026-10-02T10:00:00Z",
          base: { ref: "main" },
          head: { ref: "dev", sha: releaseHeadSha, repo: { full_name: repository } },
          html_url: "https://github.com/ChipIn-one/chipin-frontend/pull/20",
        }];
      }
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("Unexpected list path: " + path);
    },
    request: async (path, options = {}) => {
      if (path.includes("/compare/")) {
        return { status: "ahead", merge_base_commit: { sha: mergeCommitSha } };
      }
      if (path.endsWith("/issues/1") && (options.method ?? "GET") === "GET") {
        return { state: "open", updated_at: "2026-10-07T10:00:00Z" };
      }
      if (path.endsWith("/issues/1") && options.method === "PATCH") {
        patched = true;
        assert.deepEqual(options.body, { state: "closed", state_reason: "completed" });
        return { state: "closed", state_reason: "completed" };
      }
      throw new Error("Unexpected request path: " + path);
    },
  };

  const results = await runCompletionSweep(client, repository, { reconcileProjectStatus: false });

  assert.equal(patched, true);
  assert.equal(results.length, 1);
  assert.equal(results[0].decision.code, "closed-completed");
});

test("repository-local composite action uses only the caller repository token and disables Project reconciliation", async () => {
  const action = await readFile(
    new URL("./frontend-production-completion-action/action.yml", import.meta.url),
    "utf8",
  );
  assert.match(action, /CHIPIN_FRONTEND_COMPLETION_PROJECT_RECONCILE: "0"/u);
  assert.match(action, /GITHUB_REPOSITORY/u);
  assert.match(action, /ChipIn-one\/chipin-frontend/u);
  assert.match(action, /frontend-production-completion\.mjs/u);
});

test("production release discovery ignores non-canonical main merges", async () => {
  const client = {
    listAll: async () => [
      {
        number: 20,
        merged_at: "2026-10-02T10:00:00Z",
        base: { ref: "main" },
        head: {
          ref: "dev",
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          repo: { full_name: repository },
        },
        html_url: "https://github.com/ChipIn-one/chipin-frontend/pull/20",
      },
      {
        number: 21,
        merged_at: "2026-10-03T10:00:00Z",
        base: { ref: "main" },
        head: {
          ref: "hotfix",
          sha: "cccccccccccccccccccccccccccccccccccccccc",
          repo: { full_name: repository },
        },
      },
      {
        number: 22,
        merged_at: "2026-10-04T10:00:00Z",
        base: { ref: "main" },
        head: {
          ref: "dev",
          sha: "dddddddddddddddddddddddddddddddddddddddd",
          repo: { full_name: "fork/chipin-frontend" },
        },
      },
    ],
  };

  const releases = await readProductionReleases(client, repository);
  assert.deepEqual(releases.map((item) => item.number), [20]);
});

test("commit containment accepts only an ancestor comparison", async () => {
  const commit = "1111111111111111111111111111111111111111";
  const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const acceptedClient = {
    request: async () => ({
      status: "ahead",
      merge_base_commit: { sha: commit },
    }),
  };
  assert.equal(await compareContainsCommit(acceptedClient, repository, commit, head), true);

  const rejectedClient = {
    request: async () => ({
      status: "diverged",
      merge_base_commit: { sha: "2222222222222222222222222222222222222222" },
    }),
  };
  assert.equal(await compareContainsCommit(rejectedClient, repository, commit, head), false);
});

test("checkbox normalization ignores only list checkbox toggles", () => {
  assert.equal(normalizeCheckboxes("- [x] a\n* [X] b\n+ [ ] c\n1. [x] d\n  - [x] e"), "- [ ] a\n* [ ] b\n+ [ ] c\n1. [ ] d\n  - [ ] e");
  assert.equal(normalizeCheckboxes("text [x] inline"), "text [x] inline");
  assert.equal(normalizeCheckboxes(BODY_V1), normalizeCheckboxes(BODY_V1_TICKED));
  assert.notEqual(normalizeCheckboxes(BODY_V1), normalizeCheckboxes(BODY_V2));
});

test("FE#464 sequence: an early manual close after the merge, reopened before the release, completes", async () => {
  // PR #465 merged to dev 2026-10-20T17:04:51Z; closed by hand 17:05:25Z; reopened 2026-10-21T08:06:53Z;
  // release PR #474 merged to main 08:14:29Z.
  const implementation = linkedPr({ number: 465, mergedAt: "2026-10-20T17:04:51Z" });
  const target = issue({
    number: 464,
    lastEditedAt: null,
    reopenedAt: "2026-10-21T08:06:53Z",
    linkedPullRequests: [implementation],
    scopeHistory: scopeHistory({
      closedAt: ["2026-10-20T17:05:25Z"],
      reopenedAt: ["2026-10-21T08:06:53Z"],
    }),
  });
  const options = {
    repository,
    releases: [release({ number: 474, mergedAt: "2026-10-21T08:14:29Z" })],
    containsCommit: async () => true,
  };

  const decision = await evaluateIssueForCompletion(target, options);
  assert.equal(decision.action, "close-completed");
  assert.match(decision.detail, /release PR #474/u);

  const legacy = await evaluateIssueForCompletion(issue({
    number: 464,
    reopenedAt: "2026-10-21T08:06:53Z",
    linkedPullRequests: [implementation],
  }), options);
  assert.equal(legacy.code, "scope-changed-after-implementation");
});

test("a reopen whose preceding close was before the merge, or with a merge in between, still blocks", async () => {
  const options = {
    repository,
    releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })],
    containsCommit: async () => true,
  };

  const closedBeforeMerge = await evaluateIssueForCompletion(issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    linkedPullRequests: [linkedPr({ mergedAt: "2026-10-01T10:00:00Z" })],
    scopeHistory: scopeHistory({ closedAt: ["2026-09-30T10:00:00Z"], reopenedAt: ["2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(closedBeforeMerge.code, "scope-changed-after-implementation");
  assert.match(closedBeforeMerge.detail, /reopened at 2026-10-05T10:00:00Z/u);

  const mergeBetweenCloseAndReopen = await evaluateIssueForCompletion(issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    linkedPullRequests: [
      linkedPr({ number: 10, mergedAt: "2026-10-01T10:00:00Z" }),
      linkedPr({ number: 11, mergedAt: "2026-10-03T10:00:00Z", mergeCommitSha: "2222222222222222222222222222222222222222" }),
    ],
    scopeHistory: scopeHistory({ closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(mergeBetweenCloseAndReopen.code, "scope-changed-after-implementation");

  const reopenWithoutClose = await evaluateIssueForCompletion(issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    linkedPullRequests: [linkedPr({ mergedAt: "2026-10-01T10:00:00Z" })],
    scopeHistory: scopeHistory({ reopenedAt: ["2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(reopenWithoutClose.code, "scope-changed-after-implementation");

  const freshAfterReopen = await evaluateIssueForCompletion(issue({
    reopenedAt: "2026-10-05T10:00:00Z",
    linkedPullRequests: [
      linkedPr({ number: 10, mergedAt: "2026-10-01T10:00:00Z" }),
      linkedPr({ number: 12, mergedAt: "2026-10-05T12:00:00Z", mergeCommitSha: "3333333333333333333333333333333333333333" }),
    ],
    scopeHistory: scopeHistory({ closedAt: ["2026-09-30T10:00:00Z"], reopenedAt: ["2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(freshAfterReopen.action, "close-completed");
});

test("checkbox-only edits are ignored; text edits and title changes after the merge block", async () => {
  const options = {
    repository,
    releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })],
    containsCommit: async () => true,
  };
  const merged = [linkedPr({ mergedAt: "2026-10-01T10:00:00Z" })];
  const original = { editedAt: "2026-09-20T10:00:00Z", body: BODY_V1 };

  const ticked = await evaluateIssueForCompletion(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ bodyRevisions: [{ editedAt: "2026-10-03T10:00:00Z", body: BODY_V1_TICKED }, original] }),
  }), options);
  assert.equal(ticked.action, "close-completed");

  const textChanged = await evaluateIssueForCompletion(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ bodyRevisions: [original, { editedAt: "2026-10-03T10:00:00Z", body: BODY_V2 }] }),
  }), options);
  assert.equal(textChanged.code, "scope-changed-after-implementation");
  assert.match(textChanged.detail, /text edited at 2026-10-03T10:00:00Z/u);

  // every post-merge change is listed, in order
  const several = await evaluateIssueForCompletion(issue({
    lastEditedAt: "2026-10-04T10:00:00Z",
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({
      renamedAt: ["2026-10-02T10:00:00Z"],
      bodyRevisions: [original, { editedAt: "2026-10-03T10:00:00Z", body: BODY_V2 }, { editedAt: "2026-10-04T10:00:00Z", body: BODY_V2 + "more\n" }],
    }),
  }), options);
  assert.match(several.detail, /title changed at 2026-10-02T10:00:00Z, text edited at 2026-10-03T10:00:00Z, text edited at 2026-10-04T10:00:00Z/u);

  const textChangedBeforeMerge = await evaluateIssueForCompletion(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ bodyRevisions: [
      original,
      { editedAt: "2026-09-25T10:00:00Z", body: BODY_V2 },
      { editedAt: "2026-10-03T10:00:00Z", body: BODY_V2.replace("- [ ] third", "- [x] third") },
    ] }),
  }), options);
  assert.equal(textChangedBeforeMerge.action, "close-completed");

  const renamed = await evaluateIssueForCompletion(issue({
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ renamedAt: ["2026-10-04T10:00:00Z"] }),
  }), options);
  assert.equal(renamed.code, "scope-changed-after-implementation");
  assert.match(renamed.detail, /title changed at 2026-10-04T10:00:00Z/u);

  const untouched = await evaluateIssueForCompletion(issue({
    linkedPullRequests: merged,
    scopeHistory: scopeHistory(),
  }), options);
  assert.equal(untouched.action, "close-completed");
});

test("unreadable timeline or edit history fails closed", () => {
  const merges = ["2026-10-01T10:00:00Z"];

  assert.equal(resolveScopeFreshnessFloor(issue({ scopeHistory: scopeHistory({ readable: false }) }), merges).blocker.code,
    "scope-history-unreadable");
  assert.equal(resolveScopeFreshnessFloor(issue({ scopeHistory: null }), merges).blocker.code, "scope-history-unreadable");

  const tooFewRevisions = resolveScopeFreshnessFloor(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: scopeHistory({ bodyRevisions: [{ editedAt: "2026-10-03T10:00:00Z", body: BODY_V1 }] }),
  }), merges);
  assert.equal(tooFewRevisions.blocker.code, "scope-history-unreadable");
  assert.match(tooFewRevisions.blocker.detail, /fewer than two/u);

  const mismatch = resolveScopeFreshnessFloor(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: scopeHistory({ bodyRevisions: [
      { editedAt: "2026-09-20T10:00:00Z", body: BODY_V1 },
      { editedAt: "2026-10-02T10:00:00Z", body: BODY_V1_TICKED },
    ] }),
  }), merges);
  assert.equal(mismatch.blocker.code, "scope-history-unreadable");
  assert.match(mismatch.blocker.detail, /does not match lastEditedAt/u);

  const missingBody = resolveScopeFreshnessFloor(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: scopeHistory({ bodyRevisions: [
      { editedAt: "2026-09-20T10:00:00Z", body: null },
      { editedAt: "2026-10-03T10:00:00Z", body: BODY_V1 },
    ] }),
  }), merges);
  assert.equal(missingBody.blocker.code, "scope-history-unreadable");

  const legacy = resolveScopeFreshnessFloor(issue({ lastEditedAt: "2026-10-03T10:00:00Z" }), merges);
  assert.equal(legacy.blocker, null);
  assert.equal(legacy.floor, "2026-10-03T10:00:00Z");
});

test("scope history is read lazily and only for Issues whose implementation evidence is otherwise complete", async () => {
  let reads = 0;
  const readScopeHistoryStub = async () => {
    reads += 1;
    return scopeHistory();
  };
  const options = {
    repository,
    releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })],
    containsCommit: async () => true,
    readScopeHistory: readScopeHistoryStub,
  };

  const awaiting = await evaluateIssueForCompletion(issue({ linkedPullRequests: [linkedPr()] }), {
    ...options,
    containsCommit: async () => false,
  });
  assert.equal(awaiting.code, "awaiting-production");
  assert.equal(reads, 0);

  const missing = await evaluateIssueForCompletion(issue({ linkedPullRequests: [], linkedPullRequestTotalCount: 0 }), options);
  assert.equal(missing.code, "missing-development");
  assert.equal(reads, 0);

  const complete = await evaluateIssueForCompletion(issue({ reopenedAt: "2026-10-05T10:00:00Z" }), options);
  assert.equal(complete.action, "close-completed");
  assert.equal(reads, 1);

  const unreadable = await evaluateIssueForCompletion(issue(), {
    ...options,
    readScopeHistory: async () => scopeHistory({ readable: false, detail: "timeline incomplete" }),
  });
  assert.equal(unreadable.code, "scope-history-unreadable");
  assert.match(unreadable.detail, /timeline incomplete/u);
});

test("body revision reads paginate, reject deleted revisions and detect concurrent edits", async () => {
  const pages = [
    {
      totalCount: 3,
      pageInfo: { hasNextPage: true, endCursor: "c1" },
      nodes: [{ editedAt: "2026-10-03T10:00:00Z", deletedAt: null, diff: BODY_V2 }, { editedAt: "2026-09-25T10:00:00Z", deletedAt: null, diff: BODY_V1_TICKED }],
    },
    {
      totalCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ editedAt: "2026-09-20T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
    },
  ];
  const cursors = [];
  const client = {
    graphql: async (query, variables) => {
      assert.match(query, /query FrontendCompletionBodyRevisions/u);
      cursors.push(variables.after);
      return { repository: { issue: { number: 1, lastEditedAt: "2026-10-03T10:00:00Z", createdAt: "2026-09-20T10:00:00Z", includesCreatedEdit: true, userContentEdits: pages.shift() } } };
    },
  };
  const result = await readIssueBodyRevisions(client, repository, 1);
  assert.deepEqual(cursors, [null, "c1"]);
  assert.equal(result.lastEditedAt, "2026-10-03T10:00:00Z");
  assert.deepEqual(result.revisions.map((revision) => revision.editedAt), [
    "2026-10-03T10:00:00Z", "2026-09-25T10:00:00Z", "2026-09-20T10:00:00Z",
  ]);

  const deletedClient = {
    graphql: async () => ({ repository: { issue: { number: 1, lastEditedAt: "2026-10-03T10:00:00Z", includesCreatedEdit: true, userContentEdits: {
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ editedAt: "2026-10-03T10:00:00Z", deletedAt: "2026-10-04T10:00:00Z", diff: null }, { editedAt: "2026-09-20T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
    } } } }),
  };
  await assert.rejects(readIssueBodyRevisions(deletedClient, repository, 1), /deleted or unreadable body revision/u);

  const incompleteClient = {
    graphql: async () => ({ repository: { issue: { number: 1, lastEditedAt: "2026-10-03T10:00:00Z", includesCreatedEdit: true, userContentEdits: {
      totalCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ editedAt: "2026-10-03T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
    } } } }),
  };
  await assert.rejects(readIssueBodyRevisions(incompleteClient, repository, 1), /incomplete: read 1 of 3/u);

  const concurrentClient = {
    graphql: async () => ({ repository: { issue: { number: 1, lastEditedAt: "2026-10-05T10:00:00Z", includesCreatedEdit: true, userContentEdits: {
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ editedAt: "2026-10-05T10:00:00Z", deletedAt: null, diff: BODY_V2 }, { editedAt: "2026-09-20T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
    } } } }),
  };
  const concurrent = await readScopeHistory(concurrentClient, repository, {
    number: 1,
    lastEditedAt: "2026-10-03T10:00:00Z",
    timeline: { readable: true, closedAt: [], reopenedAt: [], renamedAt: [] },
  });
  assert.equal(concurrent.readable, false);
  assert.match(concurrent.detail, /edited while the sweep ran/u);

  const unedited = await readScopeHistory({ graphql: async () => { throw new Error("must not query"); } }, repository, {
    number: 1,
    lastEditedAt: null,
    timeline: { readable: true, closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-03T10:00:00Z"], renamedAt: [] },
  });
  assert.deepEqual(unedited, {
    readable: true,
    closedAt: ["2026-10-02T10:00:00Z"],
    reopenedAt: ["2026-10-03T10:00:00Z"],
    renamedAt: [],
    bodyRevisions: [],
  });

  const unreadableTimeline = await readScopeHistory({}, repository, {
    number: 1,
    lastEditedAt: null,
    timeline: { readable: false, detail: "Issue timeline is incomplete: read 100 of 120 closed/reopened/renamed events." },
  });
  assert.equal(unreadableTimeline.readable, false);
  assert.match(unreadableTimeline.detail, /read 100 of 120/u);
});

test("the sweep replays FE#464 end to end and leaves an Issue with a truncated timeline open", async () => {
  const mergeCommitSha = "1111111111111111111111111111111111111111";
  const releaseHeadSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const patched = [];
  const linked = {
    totalCount: 1,
    nodes: [{
      number: 465,
      state: "MERGED",
      mergedAt: "2026-10-20T17:04:51Z",
      baseRefName: "dev",
      headRefName: "chore/issue-464",
      headRefOid: "2222222222222222222222222222222222222222",
      repository: { nameWithOwner: repository },
      headRepository: { nameWithOwner: repository },
      mergeCommit: { oid: mergeCommitSha }, body: "",
    }],
  };
  const client = {
    graphql: async (query) => {
      if (query.includes("query FrontendCompletionCandidates")) {
        return { repository: { issues: {
          totalCount: 2,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 464, title: "FE#464", url: "https://github.com/ChipIn-one/chipin-frontend/issues/464", state: "OPEN",
              createdAt: "2026-10-20T14:03:58Z", updatedAt: "2026-10-21T08:06:53Z", lastEditedAt: "2026-10-20T14:04:16Z",
              linkedBranches: { totalCount: 0 },
              timelineItems: { totalCount: 3, nodes: [
                { __typename: "RenamedTitleEvent", createdAt: "2026-10-20T14:04:16Z" },
                { __typename: "ClosedEvent", createdAt: "2026-10-20T17:05:25Z" },
                { __typename: "ReopenedEvent", createdAt: "2026-10-21T08:06:53Z" },
              ] },
              closedByPullRequestsReferences: linked,
            },
            {
              number: 2, title: "truncated", url: "https://github.com/ChipIn-one/chipin-frontend/issues/2", state: "OPEN",
              createdAt: "2026-10-20T14:03:58Z", updatedAt: "2026-10-21T08:06:53Z", lastEditedAt: null,
              linkedBranches: { totalCount: 0 },
              timelineItems: { totalCount: 101, nodes: [{ __typename: "ReopenedEvent", createdAt: "2026-10-21T08:06:53Z" }] },
              closedByPullRequestsReferences: linked,
            },
          ],
        } } };
      }
      if (query.includes("query FrontendCompletionBodyRevisions")) {
        return { repository: { issue: { number: 464, lastEditedAt: "2026-10-20T14:04:16Z", createdAt: "2026-10-20T14:03:58Z", includesCreatedEdit: true, userContentEdits: {
          totalCount: 2,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { editedAt: "2026-10-20T14:04:16Z", deletedAt: null, diff: BODY_V2 },
            { editedAt: "2026-10-20T14:03:58Z", deletedAt: null, diff: BODY_V1 },
          ],
        } } } };
      }
      throw new Error("unexpected GraphQL operation");
    },
    listAll: async (path) => {
      if (path.includes("/pulls?state=closed&base=main")) {
        return [{
          number: 474,
          merged_at: "2026-10-21T08:14:29Z",
          base: { ref: "main" },
          head: { ref: "dev", sha: releaseHeadSha, repo: { full_name: repository } },
        }];
      }
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("Unexpected list path: " + path);
    },
    request: async (path, options = {}) => {
      if (path.includes("/compare/")) return { status: "ahead", merge_base_commit: { sha: mergeCommitSha } };
      if ((options.method ?? "GET") === "GET") return { state: "open", updated_at: "2026-10-21T08:06:53Z" };
      if (options.method === "PATCH") {
        patched.push(path);
        return { state: "closed", state_reason: "completed" };
      }
      throw new Error("Unexpected request path: " + path);
    },
  };

  const results = await runCompletionSweep(client, repository, { reconcileProjectStatus: false });
  assert.deepEqual(results.map((result) => [result.issue.number, result.decision.code]), [
    [464, "closed-completed"],
    [2, "scope-history-unreadable"],
  ]);
  assert.match(results[1].decision.detail, /read 1 of 101/u);
  assert.deepEqual(patched, ["/repos/ChipIn-one/chipin-frontend/issues/464"]);
});

test("a history without the original body revision, invalid timestamps or a non-object callback result fail closed", async () => {
  const merges = ["2026-10-01T10:00:00Z"];
  const noOriginal = resolveScopeFreshnessFloor(issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: scopeHistory({ bodyRevisions: [
      { editedAt: "2026-10-02T10:00:00Z", body: "- [ ] a\n- [ ] NEW SCOPE" },
      { editedAt: "2026-10-03T10:00:00Z", body: "- [x] a\n- [ ] NEW SCOPE" },
    ] }),
  }), merges);
  assert.equal(noOriginal.blocker, null, "without createdAt the earliest revision cannot be checked and legacy comparison applies");
  const withCreatedAt = resolveScopeFreshnessFloor({ ...issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: scopeHistory({ bodyRevisions: [
      { editedAt: "2026-10-02T10:00:00Z", body: "- [ ] a\n- [ ] NEW SCOPE" },
      { editedAt: "2026-10-03T10:00:00Z", body: "- [x] a\n- [ ] NEW SCOPE" },
    ] }),
  }), createdAt: "2026-09-20T10:00:00Z" }, merges);
  assert.equal(withCreatedAt.blocker.code, "scope-history-unreadable");
  assert.match(withCreatedAt.blocker.detail, /not the original body/u);

  assert.equal(resolveScopeFreshnessFloor(issue({ scopeHistory: scopeHistory({ reopenedAt: ["garbage"] }) }), merges).blocker.code, "scope-history-unreadable");
  assert.equal(resolveScopeFreshnessFloor(issue({ scopeHistory: scopeHistory({ closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-05T10:00:00Z"] }) }), ["not-a-date"]).blocker.code, "scope-history-unreadable");

  const undefinedCallback = await evaluateIssueForCompletion(issue(), {
    repository,
    releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })],
    containsCommit: async () => true,
    readScopeHistory: async () => undefined,
  });
  assert.equal(undefinedCallback.code, "scope-history-unreadable");

  const noCreatedEdit = {
    graphql: async () => ({ repository: { issue: { number: 1, lastEditedAt: "2026-10-03T10:00:00Z", includesCreatedEdit: false, userContentEdits: {
      totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ editedAt: "2026-10-03T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
    } } } }),
  };
  await assert.rejects(readIssueBodyRevisions(noCreatedEdit, repository, 1), /does not include the original revision/u);
  assert.equal(normalizeCheckboxes("- [x] a\r\n"), "- [ ] a\n");
});

test("timeline normalization fails closed on malformed connections", () => {
  assert.equal(normalizeTimeline(undefined).readable, false);
  assert.equal(normalizeTimeline({ nodes: [] }).readable, false, "missing totalCount");
  assert.equal(normalizeTimeline({ totalCount: "1", nodes: [] }).readable, false, "non-integer totalCount");
  assert.match(normalizeTimeline({ totalCount: 2, nodes: [{ __typename: "ClosedEvent", createdAt: "2026-10-02T10:00:00Z" }] }).detail, /read 1 of 2/u);
  assert.match(normalizeTimeline({ totalCount: 1, nodes: [{ __typename: "ReopenedEvent", createdAt: "yesterday" }] }).detail, /no readable timestamp/u);
  assert.match(normalizeTimeline({ totalCount: 1, nodes: [{ __typename: "ClosedEvent" }] }).detail, /no readable timestamp/u);
  const ok = normalizeTimeline({ totalCount: 3, nodes: [
    null,
    { __typename: "ClosedEvent", createdAt: "2026-10-02T10:00:00Z" },
    { __typename: "ReopenedEvent", createdAt: "2026-10-03T10:00:00Z" },
    { __typename: "RenamedTitleEvent", createdAt: "2026-10-04T10:00:00Z" },
  ] });
  assert.deepEqual(ok, { readable: true, closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-03T10:00:00Z"], renamedAt: ["2026-10-04T10:00:00Z"] });
});

test("multiple close/reopen pairs and equal-second boundaries", async () => {
  const options = { repository, releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })], containsCommit: async () => true };
  const merged = [linkedPr({ mergedAt: "2026-10-01T10:00:00Z" })];

  // close/reopen twice after the merge: both pairs are early manual closes -> completes
  const twice = await evaluateIssueForCompletion(issue({
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ closedAt: ["2026-10-02T10:00:00Z", "2026-10-04T10:00:00Z"], reopenedAt: ["2026-10-03T10:00:00Z", "2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(twice.action, "close-completed");

  // first pair before the merge (blocks), second after: the first reopen still counts
  const mixed = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [linkedPr({ mergedAt: "2026-10-03T12:00:00Z" })],
    scopeHistory: scopeHistory({ closedAt: ["2026-09-30T10:00:00Z", "2026-10-04T10:00:00Z"], reopenedAt: ["2026-10-03T13:00:00Z", "2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(mixed.code, "scope-changed-after-implementation");

  // a close in the same second as the merge (closing-keyword shape) counts as after the merge
  const sameSecondClose = await evaluateIssueForCompletion(issue({
    linkedPullRequests: merged,
    scopeHistory: scopeHistory({ closedAt: ["2026-10-01T10:00:00Z"], reopenedAt: ["2026-10-02T10:00:00Z"] }),
  }), options);
  assert.equal(sameSecondClose.action, "close-completed");

  // a merge in the same second as the reopen does not refresh evidence
  const sameSecondReopen = await evaluateIssueForCompletion(issue({
    linkedPullRequests: [linkedPr({ mergedAt: "2026-10-05T10:00:00Z" })],
    scopeHistory: scopeHistory({ reopenedAt: ["2026-10-05T10:00:00Z"] }),
  }), options);
  assert.equal(sameSecondReopen.code, "scope-changed-after-implementation");
});

test("body revision reads reject a missing Issue or a mismatched number", async () => {
  await assert.rejects(readIssueBodyRevisions({ graphql: async () => ({ repository: { issue: null } }) }, repository, 1), /unreadable/u);
  await assert.rejects(readIssueBodyRevisions({ graphql: async () => ({ repository: { issue: { number: 2, includesCreatedEdit: true, userContentEdits: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } } }) }, repository, 1), /unreadable/u);
});

test("the sweep leaves an Issue open whose text was edited after the merge, through the real history read", async () => {
  const mergeCommitSha = "1111111111111111111111111111111111111111";
  const releaseHeadSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const client = {
    graphql: async (query) => {
      if (query.includes("query FrontendCompletionCandidates")) {
        return { repository: { issues: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
          number: 7, title: "edited", url: "u", state: "OPEN", createdAt: "2026-09-20T10:00:00Z", updatedAt: "2026-10-03T10:00:00Z", lastEditedAt: "2026-10-03T10:00:00Z",
          linkedBranches: { totalCount: 0 },
          timelineItems: { totalCount: 0, nodes: [] },
          closedByPullRequestsReferences: { totalCount: 1, nodes: [{
            number: 10, state: "MERGED", mergedAt: "2026-10-01T10:00:00Z", baseRefName: "dev", headRefName: "feat/issue-7", headRefOid: "2222222222222222222222222222222222222222",
            repository: { nameWithOwner: repository }, headRepository: { nameWithOwner: repository }, mergeCommit: { oid: mergeCommitSha }, body: "",
          }] },
        }] } } };
      }
      return { repository: { issue: { number: 7, createdAt: "2026-09-20T10:00:00Z", lastEditedAt: "2026-10-03T10:00:00Z", includesCreatedEdit: true, userContentEdits: {
        totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ editedAt: "2026-10-03T10:00:00Z", deletedAt: null, diff: BODY_V2 }, { editedAt: "2026-09-20T10:00:00Z", deletedAt: null, diff: BODY_V1 }],
      } } } };
    },
    listAll: async (path) => {
      if (path.includes("/pulls?state=closed&base=main")) return [{ number: 20, merged_at: "2026-10-02T10:00:00Z", base: { ref: "main" }, head: { ref: "dev", sha: releaseHeadSha, repo: { full_name: repository } } }];
      return [];
    },
    request: async (path, options = {}) => {
      if (path.includes("/compare/")) return { status: "ahead", merge_base_commit: { sha: mergeCommitSha } };
      if (options.method === "PATCH") throw new Error("must not close");
      return { state: "open", updated_at: "2026-10-03T10:00:00Z" };
    },
  };
  const results = await runCompletionSweep(client, repository, { reconcileProjectStatus: false });
  assert.deepEqual(results.map((result) => result.decision.code), ["scope-changed-after-implementation"]);
  assert.match(results[0].decision.detail, /text edited at 2026-10-03T10:00:00Z/u);
});

test("production-merge shares the #223 projection: relationship-only revisions are the same scope", () => {
  const before = "## Outcome\n\n- [ ] a\n\n## Dependencies\n\nParent: ChipIn-one/chipin-frontend#496\n\n## References\n";
  const after = before.replace("#496\n", "#496\nRelates to: ChipIn-one/.github#217\n");
  assert.equal(isSameScopeText(before, after), true);
  assert.equal(isSameScopeText(after, before), true);
  assert.equal(isSameScopeText(before, after.replace("- [ ] a", "- [x] a")), true);
  assert.equal(isSameScopeText(before, after.replace("- [ ] a", "- [ ] b")), false);
  assert.equal(isSameScopeText(before, before.replace("## References\n", "## References\nRelates to: ChipIn-one/.github#217\n")), false);
  // creating the Dependencies section changes the heading lines too -> counts (fail closed)
  assert.equal(isSameScopeText("x\n", "x\n\n## Dependencies\n\nRelates to: ChipIn-one/.github#217\n"), false);
  assert.equal(isSameScopeText("## Dependencies\n## Dependencies\n", "## Dependencies\nParent: ChipIn-one/.github#1\n## Dependencies\n"), false);
});

// .github#350: scope freshness compares only the contract sections (Problem, Outcome, Acceptance).
const CONTRACT_BODY = "## Problem\r\n\r\nThe shell has no desktop layout.\r\n\r\n## Outcome\r\n\r\nA three-pane desktop shell.\r\n\r\n"
  + "## Acceptance\r\n\r\n- [ ] Canvas mockup approved.\r\n- [ ] Shell renders three panes at 1280.\r\n\r\n"
  + "## Dependencies\r\n\r\nParent: ChipIn-one/chipin-frontend#1357\r\n\r\n"
  + "## References\r\n\r\n- Plan note.\r\nDesign: https://claude.ai/artifact/old#artboard-d1235-Home · shell/desktop-three-pane\r\n";
const DESIGN_REWRITTEN = CONTRACT_BODY.replace("artifact/old#artboard-d1235-Home", "artifact/new#artboard-d1235-Home");

test("contractProjection returns Problem, Outcome and Acceptance only, CRLF and checkboxes normalized (#350)", () => {
  assert.equal(contractProjection(CONTRACT_BODY), JSON.stringify([
    "The shell has no desktop layout.", "A three-pane desktop shell.",
    "- [ ] Canvas mockup approved.\n- [ ] Shell renders three panes at 1280.",
  ]));
  assert.equal(contractProjection(CONTRACT_BODY.replace("- [ ] Canvas", "- [x] Canvas")), contractProjection(CONTRACT_BODY));
  assert.equal(contractProjection(DESIGN_REWRITTEN), contractProjection(CONTRACT_BODY));
  // same heading recognition as validateBody: `###` and any case
  assert.equal(contractProjection(CONTRACT_BODY.replace("## Problem", "### problem")), contractProjection(CONTRACT_BODY));
  // only a recognized section heading ends a section (as in validateBody): any other heading stays inside
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] a\n## Design\nDesign: x\n"),
    JSON.stringify(["p", "o", "- [ ] a\n## Design\nDesign: x"]));
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n#### Detail\nmore\n## Acceptance\n- [ ] a\n```\n## not a heading\n```\n- [ ] b\n"),
    JSON.stringify(["p", "o\n#### Detail\nmore", "- [ ] a\n```\n## not a heading\n```\n- [ ] b"]));
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n## Checklist\n- [ ] a\n## References\nr\n"),
    JSON.stringify(["p", "o", "## Checklist\n- [ ] a"]));
  // ambiguous structure -> null
  assert.equal(contractProjection(CONTRACT_BODY.replace("## Outcome", "## Result")), null, "missing Outcome");
  assert.equal(contractProjection(CONTRACT_BODY + "\r\n## Acceptance\r\n\r\n- [ ] extra\r\n"), null, "duplicated Acceptance");
  assert.equal(contractProjection("## Outcome\no\n## Problem\np\n## Acceptance\n- [ ] a\n"), null, "reordered");
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n```\n## Acceptance\n```\n## Acceptance\n- [ ] a\n"), null,
    "a recognized heading inside a fence makes the contract ambiguous");
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] a\n~~~\n## Dependencies\n~~~\n- [ ] b\n"), null,
    "fenced Dependencies inside Acceptance is ambiguous");
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] x A\r## References\n"),
    contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] x A\n## References\n"), "lone CR is a line break");
  assert.equal(contractProjection("## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] x A\u2028## References\n"),
    null, "LS or PS makes the contract ambiguous");
  assert.equal(contractProjection(""), null);
  assert.equal(contractProjection(undefined), null);
});

test("isSameScopeText: only contract edits count; ambiguous contracts fail closed (#350)", () => {
  // no edit at all
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY), true);
  // Design line rewrite in References (the chipin-frontend#1359 canvas migration)
  assert.equal(isSameScopeText(CONTRACT_BODY, DESIGN_REWRITTEN), true);
  // References edit, and a new References section
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("- Plan note.", "- Plan note, revised.\r\n- Run 49688914859.")), true);
  const noReferences = CONTRACT_BODY.slice(0, CONTRACT_BODY.indexOf("## References"));
  assert.equal(isSameScopeText(noReferences, CONTRACT_BODY), true);
  // Dependencies edits: declaration mirror, free text, creating the section (#223 cases are now a consequence)
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("#1357\r\n", "#1357\r\nRelates to: ChipIn-one/.github#350\r\n")), true);
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("#1357\r\n", "#1357\r\nPart of the shell epic.\r\n\r\n")), true);
  const noDependencies = CONTRACT_BODY.replace("## Dependencies\r\n\r\nParent: ChipIn-one/chipin-frontend#1357\r\n\r\n", "");
  assert.equal(isSameScopeText(noDependencies, CONTRACT_BODY), true);
  // preamble text above Problem is outside the contract
  assert.equal(isSameScopeText(CONTRACT_BODY, "Imported from the plan.\r\n\r\n" + CONTRACT_BODY), true);
  // checkbox toggle
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("- [ ] Shell", "- [X] Shell")), true);
  // a new Acceptance item, an Outcome wording change, a Problem change, whitespace inside a section
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("1280.\r\n", "1280.\r\n- [ ] Sidebar collapses.\r\n")), false);
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("A three-pane desktop shell.", "A two-pane desktop shell.")), false);
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("no desktop layout", "no tablet layout")), false);
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("approved.\r\n", "approved.\r\n\r\n")), false);
  // a Design line moved into Acceptance is contract text
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("1280.\r\n", "1280.\r\nDesign: https://claude.ai/artifact/new\r\n")), false);
  // a new `##` heading inside Acceptance is contract text -> changed
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("- [ ] Shell", "## Notes\r\n- [ ] Shell")), false);
  // unknown headings inside the contract range stay contract text (37 open FE Issues use them)
  const scoped = CONTRACT_BODY.replace("## Acceptance", "## Scope\r\n\r\nDesktop only.\r\n\r\n## Acceptance")
    .replace("## Dependencies", "## Spec\r\n\r\nThree panes, 320/flex/360.\r\n\r\n## Dependencies");
  assert.equal(isSameScopeText(scoped, scoped.replace("Desktop only.", "Desktop and tablet.")), false, "## Scope between Outcome and Acceptance");
  assert.equal(isSameScopeText(scoped, scoped.replace("320/flex/360", "280/flex/320")), false, "## Spec after Acceptance");
  assert.equal(isSameScopeText(scoped, scoped.replace("artifact/old", "artifact/new")), true, "Design line under References still ignored");
  const checklist = "## Problem\np\n## Outcome\no\n## Acceptance\n## Checklist\n- [ ] a\n## References\nr\n";
  assert.equal(isSameScopeText(checklist, checklist.replace("- [ ] a", "- [ ] a\n- [ ] b")), false, "## Checklist under Acceptance");
  assert.equal(isSameScopeText(checklist, checklist.replace("- [ ] a", "- [x] a")), true);
  const fenced = "## Problem\np\n## Outcome\no\n## Acceptance\n```\n## Dependencies\n```\n- [ ] Avatar placeholder is grey.\n";
  assert.equal(isSameScopeText(fenced, fenced.replace("is grey.", "removed entirely.")), false, "edit after a fenced Dependencies heading");
  // fences as CommonMark reads them (.github#352 R3): a heading inside a real fence is never a section end
  const head = "## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] a\n";
  const tail = "- [ ] Avatar placeholder is grey.\n## References\nr\n";
  for (const [label, fenced] of [
    ["``` not closed by ~~~", "```\n~~~\n## Dependencies\n```\n"],
    ["balanced ~~~ pair inside ```", "```\n~~~\nx\n~~~\n## Dependencies\n```\n"],
    ["````md holding a ``` pair", "````md\n```\n## Dependencies\n```\n````\n"],
    ["```js line inside an open ``` block", "```\n```js\n## Dependencies\n```\n"],
    ["inline ```code``` before a real fence", "```code```\n```\n## Dependencies\n```\n"],
  ]) {
    const body = head + fenced + tail;
    assert.equal(contractProjection(body), null, label);
    assert.equal(isSameScopeText(body, body.replace("is grey.", "removed entirely.")), false, label);
  }
  // deep R4: closers or openers CommonMark reads differently, HTML blocks and non-space gaps also fail closed
  for (const [label, fenced] of [
    ["indented closer", "```\n    ```\n## Dependencies\n```\n"],
    ["tab closer", "```\n\t```\n## Dependencies\n```\n"],
    ["indented code, not a fence", "\n    ```\nx\n```\n## Dependencies\n```\n"],
    ["list-item fence", "  ````\nx\n```\n## Dependencies\n```\n"],
    ["HTML comment", "<!--\n## Dependencies\n-->\n"],
    ["pre block", "<pre>\n## Dependencies\n</pre>\n"],
    ["NBSP heading", "## \u00a0Dependencies\n"],
    ["div block", "<div>\n## Dependencies\n\n"],
    ["details block", "<details>\n## Dependencies\n\n"],
    ["img line", "\n<img alt=\"x\" src=\"y\" />\n## Dependencies\n\n"],
    ["close tag", "</span>\n## Dependencies\n\n"],
    ["processing instruction", "<?x\n## Dependencies\n\n"],
    ["declaration", "<!DOCTYPE html>\n## Dependencies\n\n"],
    ["CDATA", "<![CDATA[\n## Dependencies\n\n"],
  ]) {
    const body = head + fenced + tail;
    assert.equal(contractProjection(body), null, label);
    assert.equal(isSameScopeText(body, body.replace("is grey.", "removed entirely.")), false, label);
  }
  const placeholder = head + "- [ ] Design line `Design: <link>` is kept; date <date> too.\n" + tail;
  assert.notEqual(contractProjection(placeholder), null, "a <placeholder> inside a line is no HTML block");
  for (const quoted of ["> ```\n## Dependencies\n", "- <div>\n## Dependencies\n\n", "1. ~~~\n## Dependencies\n"]) {
    assert.equal(contractProjection(head + quoted + tail), null, `container prefix: ${JSON.stringify(quoted)}`);
  }
  const autolink = head + "See <https://example.com/x>.\n" + tail;
  assert.notEqual(contractProjection(autolink), null, "an autolink is not an HTML block");
  const fenceInReferences = head + tail + "```md\nquoted\n```\n";
  assert.equal(isSameScopeText(fenceInReferences, fenceInReferences.replace("r\n", "Design: x\n")), true,
    "a fence after the last recognized heading keeps the contract");
  const loneCr = "## Problem\np\n## Outcome\no\n## Acceptance\n- [ ] x A\r## References\nr\n";
  assert.equal(isSameScopeText(loneCr, loneCr.replace("x A", "x B")), false, "edit before a lone CR heading");
  // missing or duplicated contract heading in either revision: a Design-line rewrite fails closed
  const missing = CONTRACT_BODY.replace("## Problem\r\n", "");
  assert.equal(isSameScopeText(missing, missing.replace("artifact/old", "artifact/new")), false);
  assert.equal(isSameScopeText(CONTRACT_BODY, DESIGN_REWRITTEN.replace("## Problem\r\n", "")), false);
  const duplicated = CONTRACT_BODY + "\r\n## Outcome\r\n\r\nSecond outcome.\r\n";
  assert.equal(isSameScopeText(duplicated, duplicated.replace("artifact/old", "artifact/new")), false);
  assert.equal(isSameScopeText(CONTRACT_BODY, CONTRACT_BODY.replace("## Problem", "## Outcome")), false);
  // ...but the pre-#350 rules still apply to such bodies: checkbox toggles and #223 declaration lines
  assert.equal(isSameScopeText(missing, missing.replace("- [ ] Shell", "- [x] Shell")), true);
  assert.equal(isSameScopeText(missing, missing.replace("#1357\r\n", "#1357\r\nRelates to: ChipIn-one/.github#350\r\n")), true);
});

test("production-merge: a Design-line rewrite after the merge does not block, an Acceptance item does (#350)", async () => {
  const options = {
    repository,
    releases: [release({ number: 20, mergedAt: "2026-10-06T10:00:00Z" })],
    containsCommit: async () => true,
  };
  const edited = (after) => issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    linkedPullRequests: [linkedPr({ mergedAt: "2026-10-01T10:00:00Z" })],
    scopeHistory: scopeHistory({ bodyRevisions: [
      { editedAt: "2026-09-20T10:00:00Z", body: CONTRACT_BODY },
      { editedAt: "2026-10-03T10:00:00Z", body: after },
    ] }),
  });
  assert.equal((await evaluateIssueForCompletion(edited(DESIGN_REWRITTEN), options)).action, "close-completed");
  const item = await evaluateIssueForCompletion(edited(DESIGN_REWRITTEN.replace("1280.\r\n", "1280.\r\n- [ ] More.\r\n")), options);
  assert.equal(item.code, "scope-changed-after-implementation");
  assert.match(item.detail, /text edited at 2026-10-03T10:00:00Z/u);
});

test("the open-Issue query reads every field the linked pull request rule needs", async () => {
  let query;
  await readOpenFrontendIssues({ graphql: async (text) => {
    query = text;
    return { repository: { issues: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  } }, repository);
  const list = query.slice(query.indexOf("closedByPullRequestsReferences"));
  for (const field of ["headRefOid body", "author { __typename login }", "mergedAt", " repository { nameWithOwner }", "headRepository { nameWithOwner }"]) {
    assert.ok(list.includes(field), field);
  }
});
