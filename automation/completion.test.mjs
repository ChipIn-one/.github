import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AWAITING_RELEASE_STATUS,
  CompletionBlocked,
  completionOutput,
  completionSkipNotice,
  RECEIPT_MAX_PAGES,
  RECEIPT_PAGE_SIZE,
  RECEIPT_STATUS_PAGE_SIZE,
  JOB_LOG_MAX_CHARS,
  createLatestReceiptResolver,
  createReceiptResolver,
  deploymentReceiptAwaitingVerifier,
  EARLY_CLOSE_COMMENT_MARKER,
  evaluateAwaitingReleaseCandidate,
  evaluateIssueForDeploymentReceiptCompletion,
  evaluateIssueForIntegrationCompletion,
  formatCompletionSummary,
  main,
  projectStatusCoordinates,
  readBranchHead,
  readCommentAuthor,
  completionOptionsFromEnv,
  readDeclaredTargetStates,
  readIssueRecord,
  productionEnvironments,
  readProductionDeployments,
  reconcileAwaitingRelease,
  renderEarlyCloseComment,
  runCompletion,
  runIntegrationCompletionSweep,
  setAwaitingReleaseStatus,
  validateProductionReceipt,
  verifyWorkflowRunReceipt,
} from "./completion.mjs";
import { GitHubClient } from "./github-metadata.mjs";
import { AUTOMATIC_COMPLETION_STRATEGIES, loadRegistry, validateRegistry } from "./registry.mjs";

const ORG = "ChipIn-one/.github";
const KB = "ChipIn-one/chipin-knowledge-base";
const FE = "ChipIn-one/chipin-frontend";
const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MERGE = "1111111111111111111111111111111111111111";

// The live frontend record is canonical master + deployment-receipt (.github#216) with the engine on since
// .github#217 (capabilities.completion automatic, completionRunner org-sweep). The dev/main record before the cutover
// stays the rollback target of chipin-frontend#497, so the production-merge path keeps its tests on that record.
const legacyFrontendRegistry = (registry = loadRegistry()) => ({
  ...registry,
  repositories: registry.repositories.map((profile) => {
    if (profile.repository !== FE) return profile;
    const { productionEvidence, ...rest } = profile;
    return {
      ...rest,
      branches: { default: "main", integration: "dev", promotion: "main" },
      completion: "production-merge",
      release: { strategy: "semver-by-impact", trigger: "promotion-merge", tagPrefix: "v" },
      capabilities: { ...profile.capabilities, completion: "automatic" },
    };
  }),
});

function linkedPr({
  number = 10,
  mergedAt = "2026-10-01T10:00:00Z",
  mergeCommitSha = MERGE,
  baseRefName = "master",
  headRefName = "feat/issue-1-work",
  repository = ORG,
  headRepository = ORG,
  body = "",
} = {}) {
  return { number, state: "MERGED", mergedAt, mergeCommitSha, baseRefName, headRefName, repository, headRepository, body };
}

function issue({
  number = 1,
  state = "OPEN",
  updatedAt = "2026-10-07T10:00:00Z",
  createdAt = "2026-09-01T10:00:00Z",
  lastEditedAt = null,
  linkedBranchCount = 0,
  linkedPullRequests = [linkedPr()],
  linkedPullRequestTotalCount = linkedPullRequests.length,
  requiredRelationshipsReadable = true,
  blockedBy = [],
  subIssues = [],
  scopeHistory,
  body,
  declaredTargetStates,
} = {}) {
  const value = {
    number, state, updatedAt, createdAt, lastEditedAt, reopenedAt: null,
    timeline: { readable: true, closedAt: [], reopenedAt: [], renamedAt: [] },
    linkedBranchCount, linkedPullRequests, linkedPullRequestTotalCount,
    requiredRelationshipsReadable, blockedBy, subIssues,
  };
  if (scopeHistory !== undefined) value.scopeHistory = scopeHistory;
  if (body !== undefined) value.body = body;
  if (declaredTargetStates !== undefined) value.declaredTargetStates = declaredTargetStates;
  return value;
}

const contains = (expected = true) => async () => expected;
const context = (overrides = {}) => ({
  repository: ORG,
  integrationBranch: "master",
  integrationHeadSha: HEAD,
  containsCommit: contains(),
  readScopeHistory: async () => ({ readable: true, closedAt: [], reopenedAt: [], renamedAt: [], bodyRevisions: [] }),
  ...overrides,
});

test("integration-merge: a same-repository PR merged into the integration branch and still on its head closes the Issue", async () => {
  const decision = await evaluateIssueForIntegrationCompletion(issue(), context());
  assert.equal(decision.action, "close-completed");
  assert.equal(decision.code, "integration-complete");
  assert.match(decision.detail, /PR #10 merged into master \(1111111\)/u);
});

test("integration-merge: the fail-closed gates leave the Issue open", async () => {
  const cases = [
    [issue({ state: "CLOSED" }), "already-closed"],
    [issue({ blockedBy: [{ repository: ORG, number: 9, state: "open" }] }), "blocked-by-open-issue"],
    [issue({ subIssues: [{ repository: ORG, number: 9, state: "open", stateReason: null }] }), "required-sub-issue-incomplete"],
    [issue({ requiredRelationshipsReadable: false }), "required-relationships-unreadable"],
    [issue({ linkedBranchCount: 1 }), "development-branch-pending"],
    [issue({ linkedPullRequests: [], linkedPullRequestTotalCount: 0 }), "missing-development"],
    [issue({ linkedPullRequests: [linkedPr()], linkedPullRequestTotalCount: 2 }), "ambiguous-development"],
    [issue({ linkedPullRequests: [linkedPr(), linkedPr()] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [linkedPr({ repository: FE, headRepository: FE })] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [linkedPr({ headRepository: "evil/fork" })] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [linkedPr({ mergedAt: null, mergeCommitSha: null })] }), "implementation-not-merged"],
    [issue({ linkedPullRequests: [linkedPr({ mergeCommitSha: "abc" })] }), "implementation-not-merged"],
    [issue({ linkedPullRequests: [linkedPr({ baseRefName: "feature/other" })] }), "ambiguous-development"],
  ];
  for (const [candidate, code] of cases) {
    const decision = await evaluateIssueForIntegrationCompletion(candidate, context());
    assert.equal(decision.action, "leave-open", code);
    assert.equal(decision.code, code);
  }
});

test("Issue scope: partial: the last merged linked PR decides, and an unreadable body keeps the Issue open (#473)", async () => {
  const partial = "Task identity: ChipIn-one/.github#1\r\n  Issue scope: partial  \r\n\r\n## Summary\r\n";
  const at = (number, day, body) => linkedPr({ number, mergedAt: "2026-10-0" + day + "T10:00:00Z", body });
  const cases = [
    ["one partial PR", [at(10, 1, partial)], "issue-scope-partial"],
    ["a later PR without the line", [at(11, 2, ""), at(10, 1, partial)], "integration-complete"],
    ["a later partial PR", [at(11, 2, partial), at(10, 1, "")], "issue-scope-partial"],
    ["merged in the same second", [at(10, 1, partial), at(11, 1, "")], "issue-scope-partial"],
    ["a word in the text is not the line", [at(10, 1, "The Issue scope: partial")], "integration-complete"],
    ["a malformed line is not ignored", [at(10, 1, "Issue scope: partial, the rest later")], "issue-scope-partial"],
    ["an unreadable body", [at(10, 1, null)], "issue-scope-unreadable"],
    ["an unreadable body of an earlier PR", [at(10, 1, null), at(11, 2, "")], "integration-complete"],
    ["a later PR that is not merged", [at(10, 1, partial), linkedPr({ number: 11, mergedAt: null, mergeCommitSha: null })], "issue-scope-partial"],
  ];
  for (const [name, linkedPullRequests, code] of cases) {
    const decision = await evaluateIssueForIntegrationCompletion(issue({ linkedPullRequests }), context());
    assert.equal(decision.code, code, name);
  }
});

test("integration-merge: a merge commit no longer reachable from the branch head fails closed", async () => {
  const decision = await evaluateIssueForIntegrationCompletion(issue(), context({ containsCommit: contains(false) }));
  assert.equal(decision.code, "integration-history-diverged");
  assert.match(decision.detail, /not contained in the current master head aaaaaaa/u);
});

test("integration-merge: a PR into the promotion branch of another layout is not accepted (only the integration branch counts)", async () => {
  const decision = await evaluateIssueForIntegrationCompletion(
    issue({ linkedPullRequests: [linkedPr({ baseRefName: "main", repository: KB, headRepository: KB })] }),
    context({ repository: KB, integrationBranch: "master" }),
  );
  assert.equal(decision.code, "ambiguous-development");
  assert.match(decision.detail, /expected the integration branch master/u);
});

test("integration-merge: scope changes after the last merge block, the #178 refinements apply unchanged", async () => {
  // text edit after the merge -> scope changed
  const edited = issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: {
      readable: true, closedAt: [], reopenedAt: [], renamedAt: [],
      bodyRevisions: [
        { editedAt: "2026-09-01T10:00:00Z", body: "## Problem\nold" },
        { editedAt: "2026-10-03T10:00:00Z", body: "## Problem\nnew scope" },
      ],
    },
  });
  const changed = await evaluateIssueForIntegrationCompletion(edited, context());
  assert.equal(changed.code, "scope-changed-after-implementation");
  assert.match(changed.detail, /text edited at 2026-10-03T10:00:00Z/u);

  // checkbox-only edit after the merge -> still complete
  const ticked = issue({
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: {
      readable: true, closedAt: [], reopenedAt: [], renamedAt: [],
      bodyRevisions: [
        { editedAt: "2026-09-01T10:00:00Z", body: "- [ ] done" },
        { editedAt: "2026-10-03T10:00:00Z", body: "- [x] done" },
      ],
    },
  });
  assert.equal((await evaluateIssueForIntegrationCompletion(ticked, context())).action, "close-completed");

  // close after the merge (GitHub's native auto-close or the engine), then a human reopen -> for
  // integration-merge every reopen after the last merge counts (the #178 exemption is frontend-only)
  const reopened = issue({
    scopeHistory: { readable: true, closedAt: ["2026-10-01T10:00:02Z"], reopenedAt: ["2026-10-04T10:00:00Z"], renamedAt: [], bodyRevisions: [] },
  });
  const reopenedDecision = await evaluateIssueForIntegrationCompletion(reopened, context());
  assert.equal(reopenedDecision.code, "scope-changed-after-implementation");
  assert.match(reopenedDecision.detail, /reopened at 2026-10-04T10:00:00Z/u);
  // a reopen before the last merge is refreshed by that merge
  const reopenedBefore = issue({
    scopeHistory: { readable: true, closedAt: ["2026-09-20T10:00:00Z"], reopenedAt: ["2026-09-25T10:00:00Z"], renamedAt: [], bodyRevisions: [] },
  });
  assert.equal((await evaluateIssueForIntegrationCompletion(reopenedBefore, context())).action, "close-completed");

  // title rename after the merge -> scope changed
  const renamed = issue({
    scopeHistory: { readable: true, closedAt: [], reopenedAt: [], renamedAt: ["2026-10-04T10:00:00Z"], bodyRevisions: [] },
  });
  assert.equal((await evaluateIssueForIntegrationCompletion(renamed, context())).code, "scope-changed-after-implementation");

  // unreadable history -> fail closed
  const unreadable = await evaluateIssueForIntegrationCompletion(issue(), context({
    readScopeHistory: async () => ({ readable: false, detail: "timeline truncated" }),
  }));
  assert.equal(unreadable.code, "scope-history-unreadable");
});

// .github#217 shape: the intake `--relates-to` mirror appended a declaration after the PR merged (.github#223)
const REL_BODY = "## Outcome\n\n- [ ] Ship it.\n\n## Dependencies\n\nParent: ChipIn-one/chipin-frontend#497\n"
  + "Blocked by: ChipIn-one/.github#216\n\n## References\n\n- Plan.\n";
const REL_BODY_MIRRORED = REL_BODY.replace("Blocked by: ChipIn-one/.github#216\n",
  "Blocked by: ChipIn-one/.github#216\nRelates to: ChipIn-one/.github#221\n");
const relationshipEdit = (before, after, extra = {}) => ({
  lastEditedAt: "2026-10-03T10:00:00Z",
  scopeHistory: {
    readable: true, closedAt: [], reopenedAt: [], renamedAt: [],
    bodyRevisions: [
      { editedAt: "2026-09-01T10:00:00Z", body: before },
      { editedAt: "2026-10-03T10:00:00Z", body: after },
    ],
    ...extra,
  },
});

test("integration-merge: relationship declaration edits in ## Dependencies are not a scope change (#223)", async () => {
  // added mirror line -> still complete
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(REL_BODY, REL_BODY_MIRRORED)), context())).action,
    "close-completed");
  // removed mirror line -> still complete
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(REL_BODY_MIRRORED, REL_BODY)), context())).action,
    "close-completed");
  // mirror line plus any other text change -> scope changed
  const mixed = await evaluateIssueForIntegrationCompletion(
    issue(relationshipEdit(REL_BODY, REL_BODY_MIRRORED.replace("Ship it.", "Ship it and more."))), context());
  assert.equal(mixed.code, "scope-changed-after-implementation");
  assert.match(mixed.detail, /text edited at 2026-10-03T10:00:00Z/u);
  // mirror line plus an extra blank line -> scope changed (only the declaration lines themselves are ignored)
  assert.equal((await evaluateIssueForIntegrationCompletion(
    issue(relationshipEdit(REL_BODY, REL_BODY_MIRRORED.replace("#221\n", "#221\n\n"))), context())).code,
  "scope-changed-after-implementation");
  // a relation-looking line outside ## Dependencies -> scope changed
  assert.equal((await evaluateIssueForIntegrationCompletion(
    issue(relationshipEdit(REL_BODY, REL_BODY.replace("- Plan.\n", "- Plan.\nRelates to: ChipIn-one/.github#221\n"))), context())).code,
  "scope-changed-after-implementation");
  // a malformed declaration (not exactly owner/repo#number) is text, not relationship data -> scope changed
  assert.equal((await evaluateIssueForIntegrationCompletion(
    issue(relationshipEdit(REL_BODY, REL_BODY.replace("#216\n", "#216\nRelates to: see #221\n"))), context())).code,
  "scope-changed-after-implementation");
  // a second ## Dependencies section makes the projection ambiguous -> fail closed
  assert.equal((await evaluateIssueForIntegrationCompletion(
    issue(relationshipEdit(REL_BODY + "\n## Dependencies\n", REL_BODY_MIRRORED + "\n## Dependencies\n")), context())).code,
  "scope-changed-after-implementation");
  // a relationship-only edit plus a reopen after the merge -> the reopen still blocks
  const reopened = await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(REL_BODY, REL_BODY_MIRRORED, {
    closedAt: ["2026-10-01T10:00:02Z"], reopenedAt: ["2026-10-04T10:00:00Z"],
  })), context());
  assert.equal(reopened.code, "scope-changed-after-implementation");
  assert.match(reopened.detail, /reopened at 2026-10-04T10:00:00Z/u);
  assert.doesNotMatch(reopened.detail, /text edited/u);
  // title rename stays a scope change
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(REL_BODY, REL_BODY_MIRRORED, {
    renamedAt: ["2026-10-04T10:00:00Z"],
  })), context())).code, "scope-changed-after-implementation");
});

test("deployment-receipt: a relationship-only body revision does not block, a mixed one does (#223)", async () => {
  const receiptContext = context({ repository: FE, findReceipt: async () => null });
  const pr = linkedPr({ repository: FE, headRepository: FE });
  const mirrored = await evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], ...relationshipEdit(REL_BODY, REL_BODY_MIRRORED) }), receiptContext);
  assert.equal(mirrored.code, "awaiting-production", "scope gate passed; only the missing receipt keeps it open");
  const mixed = await evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], ...relationshipEdit(REL_BODY, REL_BODY_MIRRORED.replace("Ship it.", "Ship more.")) }), receiptContext);
  assert.equal(mixed.code, "scope-changed-after-implementation");
});

test("declared Blocked by without a native edge keeps the Issue open (relationship-not-reconciled, #223)", async () => {
  const declared = "## Dependencies\n\nBlocked by: ChipIn-one/.github#300\n";
  // integration-merge: declared after the merge, reconciler not yet run -> open
  const pending = await evaluateIssueForIntegrationCompletion(issue({ body: declared }), context());
  assert.equal(pending.code, "relationship-not-reconciled");
  assert.match(pending.detail, /ChipIn-one\/\.github#300/u);
  // unknown target state counts as open; a closed target would not block even with the edge
  assert.equal((await evaluateIssueForIntegrationCompletion(issue({ body: declared, declaredTargetStates: { "ChipIn-one/.github#300": "open" } }), context())).code,
    "relationship-not-reconciled");
  assert.equal((await evaluateIssueForIntegrationCompletion(issue({ body: declared, declaredTargetStates: { "ChipIn-one/.github#300": "closed" } }), context())).action,
    "close-completed");
  // once the native edge exists the existing blocker gate decides
  assert.equal((await evaluateIssueForIntegrationCompletion(issue({ body: declared, blockedBy: [{ repository: ORG, number: 300, state: "open" }] }), context())).code,
    "blocked-by-open-issue");
  assert.equal((await evaluateIssueForIntegrationCompletion(issue({ body: declared, blockedBy: [{ repository: ORG, number: 300, state: "closed" }] }), context())).action,
    "close-completed");
  // other declaration kinds and no body (legacy callers) do not trigger the gate
  assert.equal((await evaluateIssueForIntegrationCompletion(issue({ body: "## Dependencies\n\nRelates to: ChipIn-one/.github#300\nBlocks: ChipIn-one/.github#301\n" }), context())).action,
    "close-completed");
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(), context())).action, "close-completed");

  // deployment-receipt: same gate before any receipt is consulted
  let receiptReads = 0;
  const receiptContext = context({ repository: FE, findReceipt: async () => { receiptReads += 1; return null; } });
  const pr = linkedPr({ repository: FE, headRepository: FE });
  const fe = "## Dependencies\n\nBlocked by: ChipIn-one/chipin-frontend#900\n";
  assert.equal((await evaluateIssueForDeploymentReceiptCompletion(issue({ linkedPullRequests: [pr], body: fe }), receiptContext)).code,
    "relationship-not-reconciled");
  assert.equal(receiptReads, 0);
  assert.equal((await evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], body: fe, blockedBy: [{ repository: FE, number: 900, state: "open" }] }), receiptContext)).code,
  "blocked-by-open-issue");
});

test("readIssueRecord and readDeclaredTargetStates feed the declared-blocker gate (reads only missing targets)", async () => {
  const reads = [];
  const client = { request: async (path) => {
    reads.push(path);
    if (path.endsWith("/issues/1")) return { sub_issues_summary: { total: 0 }, body: null };
    if (path.endsWith("/issues/300")) return { state: "closed" };
    if (path.endsWith("/issues/301")) return { state: "open" };
    throw new Error("404");
  } };
  assert.deepEqual(await readIssueRecord(client, ORG, 1), { subIssueTotal: 0, body: "" });
  await assert.rejects(() => readIssueRecord({ request: async () => ({ sub_issues_summary: { total: 0 }, body: 7 }) }, ORG, 1),
    (error) => error.code === "UNREADABLE_ISSUE_BODY");
  reads.length = 0;
  const body = "## Dependencies\n\nBlocked by: ChipIn-one/.github#300\nBlocked by: ChipIn-one/.github#301\n"
    + "Blocked by: ChipIn-one/.github#302\nBlocked by: ChipIn-one/.github#303\n";
  const states = await readDeclaredTargetStates(client, { body, blockedBy: [{ repository: ORG, number: 303, state: "open" }] });
  assert.deepEqual(states, { "ChipIn-one/.github#300": "closed", "ChipIn-one/.github#301": "open" });
  assert.equal(reads.length, 3, "#303 has a native edge and is not read; #302 is unreadable and stays unknown");
});

test("integration-merge: the evaluator refuses incomplete context instead of guessing", async () => {
  await assert.rejects(() => evaluateIssueForIntegrationCompletion(issue(), context({ integrationHeadSha: "abc" })), /40-character SHA/u);
  await assert.rejects(() => evaluateIssueForIntegrationCompletion(issue(), context({ containsCommit: null })), /containsCommit/u);
  await assert.rejects(() => evaluateIssueForIntegrationCompletion(issue(), context({ integrationBranch: "" })), /integrationBranch/u);
});

test("readBranchHead fails closed on an unreadable head", async () => {
  assert.equal(await readBranchHead({ request: async () => ({ sha: HEAD }) }, ORG, "master"), HEAD);
  // the branch ref is named explicitly: a tag with the branch's name never answers (chipin-backend#184)
  const refs = { "/repos/ChipIn-one/chipin-backend/commits/develop": { sha: MERGE }, "/repos/ChipIn-one/chipin-backend/commits/heads/develop": { sha: HEAD } };
  const asked = [];
  assert.equal(await readBranchHead({ request: async (path) => { asked.push(path); return refs[path]; } }, "ChipIn-one/chipin-backend", "develop"), HEAD);
  assert.deepEqual(asked, ["/repos/ChipIn-one/chipin-backend/commits/heads/develop"]);
  assert.equal(await readBranchHead({ request: async (path) => (path === "/repos/ChipIn-one/.github/commits/heads/release/v1%231" ? { sha: HEAD } : null) },
    ORG, "release/v1#1"), HEAD, "each path segment is encoded, the slash is kept");
  await assert.rejects(() => readBranchHead({ request: async () => ({ sha: "nope" }) }, ORG, "master"),
    (error) => error instanceof CompletionBlocked && error.code === "UNREADABLE_BRANCH_HEAD");
  await assert.rejects(() => readBranchHead({ request: async () => ({}) }, "bad", "master"),
    (error) => error.code === "INVALID_REPOSITORY");
});

function candidateNode(overrides = {}) {
  return {
    number: 1,
    title: "Org task",
    url: "https://github.com/ChipIn-one/.github/issues/1",
    state: "OPEN",
    createdAt: "2026-09-01T10:00:00Z",
    updatedAt: "2026-10-07T10:00:00Z",
    lastEditedAt: null,
    linkedBranches: { totalCount: 0 },
    timelineItems: { totalCount: 0, nodes: [] },
    closedByPullRequestsReferences: {
      totalCount: 1,
      nodes: [{
        number: 10,
        url: "https://github.com/ChipIn-one/.github/pull/10",
        state: "MERGED",
        mergedAt: "2026-10-01T10:00:00Z",
        baseRefName: "master",
        headRefName: "feat/issue-1-work",
        headRefOid: "2222222222222222222222222222222222222222",
        repository: { nameWithOwner: ORG },
        headRepository: { nameWithOwner: ORG },
        mergeCommit: { oid: MERGE },
        body: "",
      }],
    },
    ...overrides,
  };
}

function fakeClient({
  nodes = [candidateNode()],
  compareStatus = "ahead",
  compareError = null,
  issueUpdatedAt = "2026-10-07T10:00:00Z",
  subIssueTotal = 0,
  log = [],
} = {}) {
  return {
    log,
    graphql: async (query) => {
      if (!query.includes("query FrontendCompletionCandidates")) {
        throw new Error("unexpected GraphQL in repository-local mode: " + query.split("\n")[0]);
      }
      return { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
    },
    listAll: async (path) => {
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("unexpected list path: " + path);
    },
    request: async (path, options = {}) => {
      log.push((options.method ?? "GET") + " " + path);
      if (path.endsWith("/commits/heads/master")) return { sha: HEAD };
      if (path.includes("/compare/")) {
        if (compareError) throw new Error(compareError);
        return { status: compareStatus, merge_base_commit: { sha: MERGE } };
      }
      if (/\/issues\/\d+$/u.test(path) && (options.method ?? "GET") === "GET") {
        const issue = { state: "open", updated_at: issueUpdatedAt };
        if (subIssueTotal !== null) issue.sub_issues_summary = { total: subIssueTotal, completed: 0, percent_completed: 0 };
        return issue;
      }
      if (/\/issues\/\d+$/u.test(path) && options.method === "PATCH") {
        assert.deepEqual(options.body, { state: "closed", state_reason: "completed" });
        return { state: "closed", state_reason: "completed" };
      }
      throw new Error("unexpected request: " + path);
    },
  };
}

const orgProfile = () => loadRegistry().repositories.find((profile) => profile.repository === ORG);

test("integration sweep closes a complete .github Issue through the shared stale-snapshot mutation", async () => {
  const client = fakeClient();
  const results = await runIntegrationCompletionSweep(client, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(results.length, 1);
  assert.equal(results[0].decision.action, "closed");
  assert.equal(results[0].decision.code, "closed-completed");
  assert.ok(client.log.some((entry) => entry.startsWith("PATCH ") && entry.endsWith("/issues/1")));
  // the integration head was read once, from the registry branch
  assert.equal(client.log.filter((entry) => entry === "GET /repos/ChipIn-one/.github/commits/heads/master").length, 1);
});

test("integration sweep leaves the Issue open when it changed after evaluation (stale snapshot)", async () => {
  const client = fakeClient({ issueUpdatedAt: "2026-10-07T10:00:01Z" });
  const results = await runIntegrationCompletionSweep(client, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(results[0].decision.action, "leave-open");
  assert.equal(results[0].decision.code, "stale-snapshot");
  assert.ok(!client.log.some((entry) => entry.startsWith("PATCH ")));
});

test("integration sweep never writes for an Issue without Development evidence or with a diverged history", async () => {
  const missing = fakeClient({ nodes: [candidateNode({ closedByPullRequestsReferences: { totalCount: 0, nodes: [] } })] });
  const [none] = await runIntegrationCompletionSweep(missing, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(none.decision.code, "missing-development");
  assert.ok(!missing.log.some((entry) => entry.startsWith("PATCH ")));

  const diverged = fakeClient({ compareStatus: "diverged" });
  const [open] = await runIntegrationCompletionSweep(diverged, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(open.decision.code, "integration-history-diverged");
  assert.ok(!diverged.log.some((entry) => entry.startsWith("PATCH ")));
});

test("integration sweep fails closed when the token cannot see every sub-issue, and skips an Issue whose compare fails", async () => {
  const hidden = fakeClient({ subIssueTotal: 1 });
  const [hiddenResult] = await runIntegrationCompletionSweep(hidden, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(hiddenResult.decision.code, "required-relationships-unreadable");
  assert.match(hiddenResult.decision.detail, /only 0 of 1 sub-issue\(s\) are visible/u);
  assert.ok(!hidden.log.some((entry) => entry.startsWith("PATCH ")));

  const noSummary = fakeClient({ subIssueTotal: null });
  const [noSummaryResult] = await runIntegrationCompletionSweep(noSummary, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(noSummaryResult.decision.code, "required-relationships-unreadable");
  assert.match(noSummaryResult.decision.detail, /sub_issues_summary/u);

  const broken = fakeClient({
    nodes: [candidateNode(), candidateNode({ number: 2, url: "https://github.com/ChipIn-one/.github/issues/2" })],
    compareError: "HTTP 404 compare",
  });
  const results = await runIntegrationCompletionSweep(broken, orgProfile(), { reconcileProjectStatus: false });
  assert.equal(results.length, 2, "one failing compare does not abort the sweep");
  assert.deepEqual(results.map((result) => result.decision.code), ["integration-evidence-unreadable", "integration-evidence-unreadable"]);
  assert.ok(!broken.log.some((entry) => entry.startsWith("PATCH ")));
});

test("integration sweep requires the Project config when reconciliation is on and fails closed on an unreadable head", async () => {
  await assert.rejects(() => runIntegrationCompletionSweep(fakeClient(), orgProfile(), { reconcileProjectStatus: true }), /projectConfig/u);
  const client = fakeClient();
  client.request = async (path) => (path.endsWith("/commits/heads/master") ? { sha: null } : { state: "open" });
  await assert.rejects(() => runIntegrationCompletionSweep(client, orgProfile(), { reconcileProjectStatus: false }),
    (error) => error.code === "UNREADABLE_BRANCH_HEAD");
});

test("runCompletion picks the strategy from the registry and refuses manual or unimplemented records", async () => {
  const receipt = await runCompletion(fakeClient(), { repository: ORG, reconcileProjectStatus: false });
  assert.equal(receipt.contract, "chipin-completion/v1");
  assert.equal(receipt.strategy, "integration-merge");
  assert.equal(receipt.branch, "master");
  assert.equal(receipt.projectNumber, 5);
  assert.equal(receipt.results[0].decision.code, "closed-completed");

  // the live backend record is automatic since chipin-backend#184; a manual backend record (fixture) is refused
  const manualBackend = await backendManualRegistry();
  await assert.rejects(() => runCompletion(fakeClient(), {
    repository: "ChipIn-one/chipin-backend", registry: manualBackend, reconcileProjectStatus: false,
  }), (error) => error instanceof CompletionBlocked && error.code === "COMPLETION_NOT_AUTOMATIC");
  await assert.rejects(() => runCompletion(fakeClient(), { repository: "ChipIn-one/unknown", reconcileProjectStatus: false }),
    (error) => error.code === "UNKNOWN_REPOSITORY");
  await assert.rejects(() => runCompletion(fakeClient(), { repository: "ChipIn-one/chipin-notifications", reconcileProjectStatus: false }),
    (error) => error.code === "UNKNOWN_REPOSITORY", "archived, not in the registry (.github#442)");

  // the registry itself refuses `automatic` with a strategy the engine does not implement, so the engine's
  // own STRATEGY_NOT_IMPLEMENTED guard is reached only through a registry that bypassed validation
  const registry = loadRegistry();
  const forged = {
    ...registry,
    repositories: registry.repositories.map((profile) => (profile.repository === ORG
      ? { ...profile, completion: "manual" }
      : profile)),
  };
  await assert.rejects(() => runCompletion(fakeClient(), { repository: ORG, registry: forged, reconcileProjectStatus: false }),
    (error) => error.code === "STRATEGY_NOT_IMPLEMENTED");
  assert.deepEqual([...AUTOMATIC_COMPLETION_STRATEGIES], ["production-merge", "integration-merge", "deployment-receipt"]);
});

test("runCompletion: production-merge delegates to the frontend module and refuses another branch layout", async () => {
  // the frontend sweep reads releases from /pulls?...base=main; a client that answers it with no releases
  // yields `awaiting-production` for a dev-merged PR, which proves the delegation path without a fake release
  const feNode = candidateNode({
    url: "https://github.com/ChipIn-one/chipin-frontend/issues/1",
    closedByPullRequestsReferences: {
      totalCount: 1,
      nodes: [{
        number: 10, url: "https://github.com/ChipIn-one/chipin-frontend/pull/10", state: "MERGED",
        mergedAt: "2026-10-01T10:00:00Z", baseRefName: "dev", headRefName: "feat/x", headRefOid: "2222222222222222222222222222222222222222",
        repository: { nameWithOwner: FE }, headRepository: { nameWithOwner: FE }, mergeCommit: { oid: MERGE }, body: "",
      }],
    },
  });
  const client = fakeClient({ nodes: [feNode] });
  client.listAll = async (path) => {
    if (path.includes("/pulls?state=closed&base=main")) return [];
    if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
    throw new Error("unexpected list path: " + path);
  };
  const receipt = await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), reconcileProjectStatus: false });
  assert.equal(receipt.strategy, "production-merge");
  assert.equal(receipt.branch, "main");
  assert.equal(receipt.results[0].decision.code, "awaiting-production");
  assert.ok(!client.log.some((entry) => entry.startsWith("PATCH ")));
  assert.ok(!client.log.some((entry) => entry.includes("/commits/")), "production-merge must not read an integration head");

  const registry = legacyFrontendRegistry();
  const forged = {
    ...registry,
    repositories: registry.repositories.map((profile) => (profile.repository === FE
      ? { ...profile, branches: { default: "main", integration: "develop", promotion: "main" } }
      : profile)),
  };
  await assert.rejects(() => runCompletion(client, { repository: FE, registry: forged, reconcileProjectStatus: false }),
    (error) => error.code === "STRATEGY_BRANCH_MISMATCH");
});

test("summary names repository and strategy and escapes the diagnostic", () => {
  const summary = formatCompletionSummary({
    repository: ORG, strategy: "integration-merge", projectNumber: 5, projectReconciliation: false,
    results: [
      { issue: { number: 1, url: "https://github.com/ChipIn-one/.github/issues/1" }, decision: { code: "closed-completed", detail: "a | b\nc" } },
      { issue: { number: 2 }, decision: { code: "missing-development", detail: "x" } },
    ],
  });
  assert.match(summary, /^# Completion ChipIn-one\/\.github \(integration-merge\)/u);
  assert.match(summary, /Closed as completed: 1/u);
  assert.match(summary, /Left open: 1/u);
  assert.match(summary, /Project #5 reconciliation: off/u);
  assert.match(summary, /\| \[#1\]\(https:\/\/github\.com\/ChipIn-one\/\.github\/issues\/1\) \| closed-completed \| a \\\| b c \|/u);
  assert.match(summary, /\| #2 \| missing-development \| x \|/u);
});

test("a public run prints counts for a private repository and withholds mixed diagnostics of a public one", () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: ORG };
  const receipt = (repository) => ({
    repository, strategy: "deployment-receipt", projectNumber: 5, projectReconciliation: true,
    awaitingRelease: { enabled: true, updated: [71], skipped: 0, failed: [72] },
    earlyCloseComments: { enabled: true, created: [], updated: [], unchanged: 0, failed: [{ number: 73, detail: "quoted answer of " + FE }],
      skipped: "unreadable: quoted answer of " + FE },
    releasedOpenList: { enabled: true, action: "updated", issue: 74, listed: [75], unjudged: [], failed: "quoted answer of " + FE },
    productionEvidence: { environment: "Production", creator: "x", deploymentsRead: 3, checked: [{ valid: true, deploymentId: 76, sha: "abcdef0123", statusId: 77 },
      { valid: false, reason: "unreadable: quoted answer of " + FE }] },
    results: [
      { issue: { number: 78, url: "https://github.com/" + repository + "/issues/78" }, decision: { code: "open-blockers", detail: "Blocked by " + FE + "#79" } },
      { issue: { number: 80 }, decision: { code: "missing-development", detail: "own words" } },
    ],
  });
  const lines = (output) => [output.summary, ...output.failures, ...output.warnings].join("\n");

  for (const repository of [FE, "ChipIn-one/unknown"]) {
    const text = lines(completionOutput(receipt(repository), { env }));
    assert.doesNotMatch(text, /7\d|80|abcdef|quoted|own words/u, repository);
    assert.match(text, /\| open-blockers \| 1 \|/u);
    assert.match(text, /Awaiting release write failed for 1 Issue\(s\) of/u);
    assert.match(text, /::warning title=Early close comment failed::1 Issue\(s\) of/u);
    assert.match(text, /Released but still open list failed/u);
  }
  const mixedOutput = completionOutput(receipt(ORG), { env });
  assert.doesNotMatch(JSON.stringify(mixedOutput.receipt), /quoted/u);
  const mixed = lines(mixedOutput);
  assert.doesNotMatch(mixed, /#79|quoted/u);
  assert.match(mixed, /\| open-blockers \| details withheld \(public run\) \|/u);
  assert.match(mixed, /\| #80 \| missing-development \| own words \|/u);

  const inside = completionOutput(receipt(FE), { env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: FE } });
  assert.equal(inside.summary, formatCompletionSummary(receipt(FE)));
  assert.match(lines(inside), /Blocked by ChipIn-one\/chipin-frontend#79/u);
});

// The CLI with everything it publishes: stdout, stderr, the step summary and `--output`.
async function runCli(env, overrides, repository) {
  const directory = await mkdtemp(join(tmpdir(), "completion-"));
  const saved = process.exitCode;
  const out = { stdout: "", stderr: "" };
  const sink = (name) => ({ write: (text) => { out[name] += text; } });
  try {
    await main(["--repository", repository, "--output", join(directory, "receipt.json")], {
      CHIPIN_COMPLETION_WRITE: "1", CHIPIN_CANONICAL_WRITE_TOKEN: "x", CHIPIN_COMPLETION_PROJECT_RECONCILE: "0",
      GITHUB_STEP_SUMMARY: join(directory, "summary.md"), ...env,
    }, { ...overrides, stdout: sink("stdout"), stderr: sink("stderr") });
    out.exitCode = process.exitCode;
    out.summary = await readFile(join(directory, "summary.md"), "utf8");
    out.receipt = await readFile(join(directory, "receipt.json"), "utf8");
  } finally {
    process.exitCode = saved;
    await rm(directory, { recursive: true, force: true });
  }
  return out;
}

test("CLI: stdout, stderr, the step summary and --output of a public run hold counts for a private repository", async () => {
  const run = async () => ({
    contract: "c", repository: FE, strategy: "deployment-receipt", projectNumber: 5, projectReconciliation: true,
    awaitingRelease: { enabled: true, updated: [], skipped: 0, failed: [72] },
    earlyCloseComments: { enabled: true, created: [], updated: [], unchanged: 0, failed: [{ number: 73, detail: "quoted" }] },
    releasedOpenList: { enabled: true, listed: [74], unjudged: [], failed: "quoted" },
    results: [{ issue: { number: 78 }, decision: { code: "open-blockers", detail: "quoted" } }],
  });
  const shown = await runCli({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: ORG }, { run }, FE);
  for (const name of ["stdout", "stderr", "summary", "receipt"]) assert.doesNotMatch(shown[name], /#?7[2348]|quoted/u, name);
  assert.ok(shown.stdout.startsWith(shown.summary));
  assert.match(shown.summary, /\| open-blockers \| 1 \|/u);
  assert.match(shown.stderr, /failed for 1 Issue\(s\)[^]*list failed for/u);
  assert.match(shown.stdout, /::warning title=Early close comment failed::1 Issue/u);
  assert.deepEqual(JSON.parse(shown.receipt).counts, { "open-blockers": 1 });
  assert.equal(shown.exitCode, 1);

  const inside = await runCli({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: FE }, { run }, FE);
  assert.match(inside.stderr, /#72[^]*quoted/u);
  assert.match(inside.summary, /\| #78 \| open-blockers \| quoted \|/u);
  assert.equal(JSON.parse(inside.receipt).results.length, 1);
});

test("CLI: a real sweep of the public repository prints its rows and withholds error texts", async () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: ORG };
  const closed = await runCli(env, { client: fakeClient() }, ORG);
  assert.match(closed.summary, /Closed as completed: 1/u);
  assert.match(closed.summary, /\| closed-completed \| .*master/u);
  const failing = await runCli(env, { client: fakeClient({ compareError: "GraphQL -> 502: quoted private title" }) }, ORG);
  assert.match(failing.summary, /details withheld \(public run\), HTTP 502/u);
  for (const text of [failing.stdout, failing.summary, failing.receipt]) assert.doesNotMatch(text, /quoted private title/u);
});

test("registry: .github and the knowledge base are automatic integration-merge, backend is automatic deployment-receipt", () => {
  const registry = loadRegistry();
  for (const repository of [ORG, KB]) {
    const profile = registry.repositories.find((candidate) => candidate.repository === repository);
    assert.equal(profile.completion, "integration-merge", repository);
    assert.equal(profile.capabilities.completion, "automatic", repository);
  }
  const backend = registry.repositories.find((candidate) => candidate.repository === "ChipIn-one/chipin-backend");
  assert.equal(backend.completion, "deployment-receipt");
  assert.equal(backend.capabilities.completion, "automatic");
  assert.throws(() => validateRegistry({
    ...registry,
    repositories: registry.repositories.map((profile) => (profile.repository === ORG
      ? { ...profile, completion: "manual", release: { strategy: "none" }, branches: { default: "master", integration: "master" }, requiredChecks: [] }
      : { ...profile, release: profile.release.strategy === "none" ? { strategy: "none" } : profile.release, branches: Object.fromEntries(Object.entries(profile.branches).filter(([, v]) => v !== null)) })),
  }), /contradicts completion "manual"/u);
});

test("org workflow for .github runs only from trusted master pushes and the schedule, with the org write token", async () => {
  const workflow = await readFile(new URL("../.github/workflows/integration-completion.yml", import.meta.url), "utf8");
  assert.match(workflow, /^  push:$/mu);
  assert.match(workflow, /^    branches:\n      - master$/mu);
  assert.match(workflow, /^  schedule:$/mu);
  assert.doesNotMatch(workflow, /workflow_dispatch:/u);
  // the PAT does the reads and writes (private cross-repository relationships, Project #5 repair)
  assert.match(workflow, /^permissions:\n  contents: read\n\n/mu);
  assert.match(workflow, /CHIPIN_CANONICAL_WRITE_TOKEN: \$\{\{ secrets\.CHIPIN_ISSUE_WRITE_TOKEN \}\}/u);
  assert.doesNotMatch(workflow, /github\.token/u);
  assert.match(workflow, /CHIPIN_COMPLETION_WRITE: "1"/u);
  assert.doesNotMatch(workflow, /CHIPIN_COMPLETION_PROJECT_RECONCILE/u);
  assert.match(workflow, /node automation\/completion\.mjs --repository "\$GITHUB_REPOSITORY"/u);
  assert.match(workflow, /cancel-in-progress: false/u);
});

test("composite action and knowledge-base caller template run the engine with the caller token only", async () => {
  const action = await readFile(new URL("./completion-action/action.yml", import.meta.url), "utf8");
  assert.match(action, /CHIPIN_COMPLETION_WRITE: "1"/u);
  assert.match(action, /CHIPIN_COMPLETION_PROJECT_RECONCILE: "0"/u);
  assert.match(action, /CHIPIN_CANONICAL_WRITE_TOKEN: \$\{\{ inputs\.token \}\}/u);
  assert.match(action, /completion\.mjs" --repository "\$COMPLETION_REPOSITORY"/u);
  assert.doesNotMatch(action, /frontend-production-completion\.mjs/u);

  const template = await readFile(new URL("../templates/caller-completion-integration.yml", import.meta.url), "utf8");
  assert.match(template, /^on:\n  push:\n    branches: \[master\]/mu);
  assert.match(template, /ChipIn-one\/\.github\/automation\/completion-action@<sha>/u);
  assert.match(template, /issues: write/u);
  assert.match(template, /token: \$\{\{ github\.token \}\}/u);
  assert.match(template, /cancel-in-progress: false/u);
  assert.doesNotMatch(template, /workflow_dispatch/u);
});

// ---- Awaiting release writer (.github#180) ----

const STATUS_OPTIONS = ["Backlog", "Todo", "In Progress", "Awaiting release", "Done"];
const statusOptionId = (name) => "OPT_" + name.replaceAll(" ", "_");
const statusField = (options = STATUS_OPTIONS) => ({
  __typename: "ProjectV2SingleSelectField",
  id: "FIELD_STATUS",
  name: "Status",
  dataType: "SINGLE_SELECT",
  isIssueField: false,
  options: options.map((name) => ({ id: statusOptionId(name), name })),
});

function feCandidateNode({ number = 1, updatedAt = "2026-10-07T10:00:00Z" } = {}) {
  return candidateNode({
    number,
    updatedAt,
    url: "https://github.com/ChipIn-one/chipin-frontend/issues/" + number,
    closedByPullRequestsReferences: {
      totalCount: 1,
      nodes: [{
        number: 100 + number, url: "https://github.com/ChipIn-one/chipin-frontend/pull/" + (100 + number), state: "MERGED",
        mergedAt: "2026-10-01T10:00:00Z", baseRefName: "dev", headRefName: "feat/x-" + number,
        headRefOid: "2222222222222222222222222222222222222222",
        repository: { nameWithOwner: FE }, headRepository: { nameWithOwner: FE }, mergeCommit: { oid: MERGE }, body: "",
      }],
    },
  });
}

/**
 * Fake GitHub with Project #5: `statuses` maps Project item id -> Status, `items` lists memberships.
 * Each Issue N of `repository` gets item `ITEM_N` unless `items` is given.
 */
function projectClient({
  repository = FE,
  nodes = [feCandidateNode()],
  statuses = { ITEM_1: "Todo" },
  items,
  fields = [statusField()],
  issueState = "open",
  issueUpdatedAt = "2026-10-07T10:00:00Z",
  readBackOverride = null,
} = {}) {
  const log = [];
  const state = { ...statuses };
  const memberships = items ?? nodes.map((node) => ({ id: "ITEM_" + node.number, repository, number: node.number }));
  const optionName = (optionId) => STATUS_OPTIONS.find((name) => statusOptionId(name) === optionId) ?? null;
  const readStatus = (itemId) => (readBackOverride && log.some((entry) => entry.startsWith("mutation"))
    ? readBackOverride
    : state[itemId] ?? null);
  return {
    log,
    state,
    graphql: async (query, variables = {}) => {
      const name = query.trim().split(/[\s(]/u).slice(0, 2).join(" ");
      log.push(name);
      if (name === "query FrontendCompletionCandidates") {
        return { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
      }
      if (name === "query MetadataProject") {
        return {
          organization: {
            projectV2: {
              id: "PROJECT_5",
              fields: { totalCount: fields.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: fields },
              items: {
                totalCount: memberships.length,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: memberships.map((item) => ({
                  id: item.id,
                  content: { __typename: "Issue", number: item.number, repository: { nameWithOwner: item.repository } },
                  fieldValueByName: state[item.id] ? { __typename: "ProjectV2ItemFieldSingleSelectValue", name: state[item.id] } : null,
                })),
              },
            },
          },
        };
      }
      if (name === "query FrontendCompletionProjectItem" || name === "query CompletionProjectItemStatus") {
        const status = readStatus(variables.itemId);
        return { node: { __typename: "ProjectV2Item", id: variables.itemId, fieldValueByName: status ? { name: status } : null } };
      }
      if (name === "mutation SetCompletionAwaitingRelease" || name === "mutation SetFrontendCompletionStatus") {
        assert.equal(variables.projectId, "PROJECT_5");
        assert.equal(variables.fieldId, "FIELD_STATUS");
        state[variables.itemId] = optionName(variables.optionId);
        return { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } };
      }
      throw new Error("unexpected GraphQL: " + name);
    },
    listAll: async (path) => {
      if (path.includes("/pulls?state=closed&base=main")) return [];
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("unexpected list path: " + path);
    },
    request: async (path, options = {}) => {
      log.push((options.method ?? "GET") + " " + path);
      if (path.endsWith("/commits/heads/master")) return { sha: HEAD };
      if (path.includes("/compare/")) return { status: "ahead", merge_base_commit: { sha: MERGE } };
      if (/\/issues\/\d+$/u.test(path) && (options.method ?? "GET") === "GET") {
        return { state: issueState, updated_at: issueUpdatedAt, sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 } };
      }
      if (/\/issues\/\d+$/u.test(path) && options.method === "PATCH") return { state: "closed", state_reason: "completed" };
      throw new Error("unexpected request: " + path);
    },
  };
}

const mutations = (client) => client.log.filter((entry) => entry.startsWith("mutation") || entry.startsWith("PATCH "));
const feIssue = (overrides = {}) => ({ number: 1, updatedAt: "2026-10-07T10:00:00Z", ...overrides });
// a normalized frontend sweep candidate with full evidence: one same-repository PR merged into dev
const READABLE_HISTORY = Object.freeze({ readable: true, closedAt: [], reopenedAt: [], renamedAt: [], bodyRevisions: [] });
const fePr = (overrides = {}) => linkedPr({
  number: 101, baseRefName: "dev", headRefName: "feat/x-1", repository: FE, headRepository: FE, ...overrides,
});
const feCandidate = (overrides = {}) => issue({ linkedPullRequests: [fePr()], scopeHistory: READABLE_HISTORY, ...overrides });
const FE_PROJECT_CONFIG = { organization: "ChipIn-one", project: { number: 5, statusField: "Status" } };

test("awaiting release: production-merge sweep moves Todo and In Progress to Awaiting release and reads it back", async () => {
  for (const from of ["Todo", "In Progress"]) {
    const client = projectClient({ statuses: { ITEM_1: from } });
    const receipt = await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
    assert.equal(receipt.results[0].decision.code, "awaiting-production", from);
    assert.equal(client.state.ITEM_1, AWAITING_RELEASE_STATUS, from);
    assert.deepEqual(receipt.awaitingRelease, { enabled: true, updated: [1], skipped: 0, failed: [] });
    assert.match(receipt.results[0].decision.detail, new RegExp("Awaiting release: awaiting-release-set\\. Project Status " + from + " -> Awaiting release\\.", "u"));
    assert.deepEqual(mutations(client), ["mutation SetCompletionAwaitingRelease"], "only the Status write, never a close");
    // read-back after the write
    const writeAt = client.log.indexOf("mutation SetCompletionAwaitingRelease");
    assert.equal(client.log.slice(writeAt + 1).filter((entry) => entry === "query CompletionProjectItemStatus").length, 1);
    assert.match(formatCompletionSummary(receipt), /Awaiting release: on \(set 1, unchanged 0, failed 0\)/u);
  }
});

test("awaiting release: production-merge never moves an Issue whose last linked PR has the partial line (#473)", async () => {
  const node = feCandidateNode();
  node.closedByPullRequestsReferences.nodes[0].body = "Issue scope: partial";
  const client = projectClient({ nodes: [node], statuses: { ITEM_1: "Todo" } });
  const receipt = await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.equal(receipt.results[0].decision.code, "issue-scope-partial");
  assert.equal(client.state.ITEM_1, "Todo");
  assert.deepEqual(mutations(client), []);
});

test("awaiting release: a rerun on Awaiting release is a no-op without a mutation", async () => {
  const client = projectClient({ statuses: { ITEM_1: "Todo" } });
  await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  const before = mutations(client).length;
  const receipt = await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.equal(mutations(client).length, before);
  assert.deepEqual(receipt.awaitingRelease, { enabled: true, updated: [], skipped: 1, failed: [] });
  assert.match(receipt.results[0].decision.detail, /awaiting-release-current/u);
});

test("awaiting release: Done, Backlog, unknown and empty Status are left untouched", async () => {
  const project = { id: "PROJECT_5", fields: [statusField()], items: [{ id: "ITEM_1", repository: FE, number: 1 }] };
  for (const [status, code] of [
    ["Done", "awaiting-release-skipped:Done"],
    ["Backlog", "awaiting-release-skipped:Backlog"],
    ["DEV", "awaiting-release-skipped:DEV"],
    [null, "awaiting-release-skipped:none"],
  ]) {
    const client = projectClient({ statuses: status ? { ITEM_1: status } : {} });
    const outcome = await setAwaitingReleaseStatus(client, feIssue(), project, FE);
    assert.equal(outcome.mutated, false, String(status));
    assert.equal(outcome.code, code);
    assert.deepEqual(mutations(client), []);
    assert.ok(!client.log.some((entry) => entry.startsWith("GET ")), "no Issue re-read when nothing is written");
  }

  // sweep level: Backlog stays Backlog
  const backlog = projectClient({ statuses: { ITEM_1: "Backlog" } });
  const receipt = await runCompletion(backlog, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.equal(backlog.state.ITEM_1, "Backlog");
  assert.deepEqual(mutations(backlog), []);
  assert.deepEqual(receipt.awaitingRelease, { enabled: true, updated: [], skipped: 1, failed: [] });
});

test("awaiting release: an open Issue showing derived Done is first repaired by the frontend sweep, then moved on", async () => {
  // the unchanged frontend module repairs open + Done -> In Progress inside its sweep; the writer then reads
  // the fresh item Status (In Progress) and sets Awaiting release
  const client = projectClient({ statuses: { ITEM_1: "Done" } });
  const receipt = await runCompletion(client, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.deepEqual(mutations(client), ["mutation SetFrontendCompletionStatus", "mutation SetCompletionAwaitingRelease"]);
  assert.equal(client.state.ITEM_1, AWAITING_RELEASE_STATUS);
  assert.deepEqual(receipt.awaitingRelease.updated, [1]);
});

test("awaiting release: missing or ambiguous Project membership is noted without a mutation", async () => {
  const client = projectClient();
  const missing = await setAwaitingReleaseStatus(client, feIssue(), { id: "PROJECT_5", fields: [statusField()], items: [] }, FE);
  assert.equal(missing.code, "project-membership-missing");
  const otherRepository = await setAwaitingReleaseStatus(client, feIssue(),
    { id: "PROJECT_5", fields: [statusField()], items: [{ id: "ITEM_X", repository: ORG, number: 1 }] }, FE);
  assert.equal(otherRepository.code, "project-membership-missing");
  const ambiguous = await setAwaitingReleaseStatus(client, feIssue(), {
    id: "PROJECT_5", fields: [statusField()],
    items: [{ id: "ITEM_1", repository: FE, number: 1 }, { id: "ITEM_2", repository: FE, number: 1 }],
  }, FE);
  assert.equal(ambiguous.code, "project-membership-ambiguous");
  assert.deepEqual(client.log, [], "nothing is read or written for a missing or ambiguous membership");

  // Project #5 is never empty; an empty zero-count items page is re-read as phantom (#221).
  const sweep = projectClient({ items: [{ id: "ITEM_X", repository: ORG, number: 1 }] });
  const receipt = await runCompletion(sweep, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.match(receipt.results[0].decision.detail, /project-membership-missing/u);
  assert.deepEqual(mutations(sweep), []);
});

test("awaiting release: a stale or closed Issue is skipped without a mutation", async () => {
  const project = { id: "PROJECT_5", fields: [statusField()], items: [{ id: "ITEM_1", repository: FE, number: 1 }] };
  const stale = projectClient({ issueUpdatedAt: "2026-10-07T10:00:01Z" });
  const staleOutcome = await setAwaitingReleaseStatus(stale, feIssue(), project, FE);
  assert.equal(staleOutcome.code, "stale-snapshot");
  assert.deepEqual(mutations(stale), []);

  const closed = projectClient({ issueState: "closed" });
  const closedOutcome = await setAwaitingReleaseStatus(closed, feIssue(), project, FE);
  assert.equal(closedOutcome.code, "issue-no-longer-open");
  assert.deepEqual(mutations(closed), []);

  const noSnapshotTime = projectClient();
  assert.equal((await setAwaitingReleaseStatus(noSnapshotTime, feIssue({ updatedAt: null }), project, FE)).code, "stale-snapshot");
  assert.deepEqual(mutations(noSnapshotTime), []);
});

test("awaiting release: a read-back mismatch or a missing option fails closed", async () => {
  const project = { id: "PROJECT_5", fields: [statusField()], items: [{ id: "ITEM_1", repository: FE, number: 1 }] };
  const mismatch = projectClient({ readBackOverride: "In Progress" });
  await assert.rejects(() => setAwaitingReleaseStatus(mismatch, feIssue(), project, FE),
    (error) => error instanceof CompletionBlocked && error.code === "PROJECT_STATUS_WRITE" && /did not read back as Awaiting release/u.test(error.message));

  const noOption = projectClient();
  await assert.rejects(() => setAwaitingReleaseStatus(noOption, feIssue(),
    { ...project, fields: [statusField(["Backlog", "Todo", "In Progress", "Done"])] }, FE),
  (error) => error.code === "PROJECT_STATUS_OPTION");
  assert.deepEqual(mutations(noOption), []);

  assert.throws(() => projectStatusCoordinates({ id: "P", fields: [statusField(), statusField()] }, AWAITING_RELEASE_STATUS),
    (error) => error.code === "PROJECT_STATUS_FIELD");
  assert.throws(() => projectStatusCoordinates({ id: "P", fields: [{ ...statusField(), isIssueField: true }] }, AWAITING_RELEASE_STATUS),
    /project-local/u);
  assert.deepEqual(projectStatusCoordinates({ id: "P", fields: [statusField()] }, AWAITING_RELEASE_STATUS),
    { projectId: "P", fieldId: "FIELD_STATUS", optionId: "OPT_Awaiting_release" });
});

test("awaiting release: only awaiting-production results are touched, and the snapshot is read once per run", async () => {
  const client = projectClient({
    nodes: [feCandidateNode({ number: 1 }), feCandidateNode({ number: 2 })],
    statuses: { ITEM_1: "Todo", ITEM_2: "In Progress" },
  });
  const results = [
    { issue: feCandidate({ number: 1 }), decision: { action: "leave-open", code: "awaiting-production", detail: "a." } },
    { issue: feIssue({ number: 2 }), decision: { action: "leave-open", code: "missing-development", detail: "b." } },
    { issue: feIssue({ number: 3 }), decision: { action: "closed", code: "closed-completed", detail: "c." } },
  ];
  const reconciled = await reconcileAwaitingRelease(client, results, {
    repository: FE, projectConfig: { organization: "ChipIn-one", project: { number: 5, statusField: "Status" } },
  });
  assert.deepEqual(reconciled.awaitingRelease, { enabled: true, updated: [1], skipped: 0, failed: [] });
  assert.equal(client.state.ITEM_2, "In Progress", "another decision code never changes Status");
  assert.equal(reconciled.results[1], results[1]);
  assert.equal(reconciled.results[2], results[2]);
  assert.equal(client.log.filter((entry) => entry === "query MetadataProject").length, 1);

  const none = projectClient();
  const untouched = await reconcileAwaitingRelease(none, results.slice(1), {
    repository: FE, projectConfig: { organization: "ChipIn-one", project: { number: 5, statusField: "Status" } },
  });
  assert.deepEqual(untouched.awaitingRelease, { enabled: true, updated: [], skipped: 0, failed: [] });
  assert.deepEqual(none.log, [], "no Project read without a candidate");
});

test("awaiting release: every linked PR is re-verified, in any order (a later open PR blocks the write)", async () => {
  const merged = fePr();
  const open = fePr({ number: 102, mergedAt: null, mergeCommitSha: null });
  for (const linkedPullRequests of [[merged, open], [open, merged]]) {
    const verdict = await evaluateAwaitingReleaseCandidate(feCandidate({ linkedPullRequests }), { repository: FE });
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.code, "implementation-not-merged");

    const client = projectClient();
    const reconciled = await reconcileAwaitingRelease(client, [
      { issue: feCandidate({ linkedPullRequests }), decision: { action: "leave-open", code: "awaiting-production", detail: "a." } },
    ], { repository: FE, projectConfig: FE_PROJECT_CONFIG });
    assert.match(reconciled.results[0].decision.detail, /Awaiting release: awaiting-release-skipped:implementation-not-merged\./u);
    assert.deepEqual(reconciled.awaitingRelease, { enabled: true, updated: [], skipped: 1, failed: [] });
    assert.deepEqual(client.log, [], "no Project read or write for an ineligible candidate");
  }
});

test("awaiting release: another repository, a fork head, a non-canonical main PR, a linked branch or incomplete linkage are skipped", async () => {
  const cases = [
    [feCandidate({ linkedPullRequests: [fePr(), fePr({ number: 5, repository: ORG, headRepository: ORG })] }), "ambiguous-development"],
    [feCandidate({ linkedPullRequests: [fePr({ headRepository: "someone/chipin-frontend" })] }), "ambiguous-development"],
    [feCandidate({ linkedPullRequests: [fePr({ baseRefName: "main", headRefName: "feat/x" })] }), "ambiguous-production"],
    [feCandidate({ linkedPullRequests: [fePr({ baseRefName: "release" })] }), "ambiguous-development"],
    [feCandidate({ linkedPullRequests: [fePr(), fePr()] }), "ambiguous-development"],
    [feCandidate({ linkedPullRequests: [fePr({ mergeCommitSha: "abc" })] }), "implementation-not-merged"],
    [feCandidate({ linkedBranchCount: 1 }), "development-branch-pending"],
    [feCandidate({ linkedPullRequestTotalCount: 2 }), "ambiguous-development"],
    [feCandidate({ linkedPullRequests: [], linkedPullRequestTotalCount: 0 }), "missing-development"],
    [feCandidate({ state: "CLOSED" }), "already-closed"],
  ];
  for (const [candidate, code] of cases) {
    const verdict = await evaluateAwaitingReleaseCandidate(candidate, { repository: FE });
    assert.equal(verdict.eligible, false, code);
    assert.equal(verdict.code, code);
  }
  // the canonical same-repository dev -> main release PR is valid evidence
  const release = fePr({ number: 103, baseRefName: "main", headRefName: "dev" });
  assert.deepEqual(await evaluateAwaitingReleaseCandidate(feCandidate({ linkedPullRequests: [fePr(), release] }), { repository: FE }),
    { eligible: true });
});

test("awaiting release: scope freshness (#178) is re-checked before the write", async () => {
  // merged 2026-10-01; closed before the merge and reopened after it: a real scope change
  const reopened = feCandidate({
    scopeHistory: { ...READABLE_HISTORY, closedAt: ["2026-09-30T10:00:00Z"], reopenedAt: ["2026-10-02T10:00:00Z"] },
  });
  const reopenedVerdict = await evaluateAwaitingReleaseCandidate(reopened, { repository: FE });
  assert.equal(reopenedVerdict.code, "scope-changed-after-implementation");

  // checkbox-only body edit after the merge: still eligible
  const revisions = (after) => [
    { editedAt: "2026-09-01T10:00:00Z", body: "Scope\n- [ ] one\n- [ ] two" },
    { editedAt: "2026-10-03T10:00:00Z", body: after },
  ];
  const checkbox = feCandidate({ lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: { ...READABLE_HISTORY, bodyRevisions: revisions("Scope\n- [x] one\n- [X] two") } });
  assert.deepEqual(await evaluateAwaitingReleaseCandidate(checkbox, { repository: FE }), { eligible: true });
  const textEdit = feCandidate({ lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: { ...READABLE_HISTORY, bodyRevisions: revisions("Scope\n- [ ] one\n- [ ] two\n- [ ] three") } });
  assert.equal((await evaluateAwaitingReleaseCandidate(textEdit, { repository: FE })).code, "scope-changed-after-implementation");

  // history read through the callback when the sweep result carries none; unreadable or throwing fails closed
  const withoutHistory = feCandidate({ scopeHistory: undefined });
  delete withoutHistory.scopeHistory;
  let reads = 0;
  assert.deepEqual(await evaluateAwaitingReleaseCandidate(withoutHistory, {
    repository: FE, readScopeHistory: async () => { reads += 1; return READABLE_HISTORY; },
  }), { eligible: true });
  assert.equal(reads, 1);
  const unreadable = await evaluateAwaitingReleaseCandidate(withoutHistory, {
    repository: FE, readScopeHistory: async () => ({ readable: false, detail: "timeline unreadable" }),
  });
  assert.equal(unreadable.code, "scope-history-unreadable");
  const throwing = await evaluateAwaitingReleaseCandidate(withoutHistory, {
    repository: FE, readScopeHistory: async () => { throw new Error("boom"); },
  });
  assert.equal(throwing.code, "scope-history-unreadable");

  const client = projectClient();
  const reconciled = await reconcileAwaitingRelease(client, [
    { issue: withoutHistory, decision: { action: "leave-open", code: "awaiting-production", detail: "a." } },
  ], { repository: FE, projectConfig: FE_PROJECT_CONFIG, readScopeHistory: async () => ({ readable: false, detail: "x" }) });
  assert.match(reconciled.results[0].decision.detail, /awaiting-release-skipped:scope-history-unreadable/u);
  assert.deepEqual(client.log, []);
});

test("awaiting release: a failed write on one Issue is recorded and the run continues; missing option stops before any write", async () => {
  const client = projectClient({
    nodes: [feCandidateNode({ number: 1 }), feCandidateNode({ number: 2 })],
    statuses: { ITEM_1: "Todo", ITEM_2: "Todo" },
  });
  const graphql = client.graphql;
  client.graphql = async (query, variables = {}) => {
    const data = await graphql(query, variables);
    if (query.includes("CompletionProjectItemStatus") && variables.itemId === "ITEM_1"
      && client.log.includes("mutation SetCompletionAwaitingRelease")) {
      return { node: { ...data.node, fieldValueByName: { name: "In Progress" } } };
    }
    return data;
  };
  const results = [1, 2].map((number) => ({
    issue: feCandidate({ number }), decision: { action: "leave-open", code: "awaiting-production", detail: "a." },
  }));
  const reconciled = await reconcileAwaitingRelease(client, results, { repository: FE, projectConfig: FE_PROJECT_CONFIG });
  assert.deepEqual(reconciled.awaitingRelease, { enabled: true, updated: [2], skipped: 0, failed: [1] });
  assert.match(reconciled.results[0].decision.detail, /Awaiting release: awaiting-release-failed: Project Status of Issue #1 did not read back/u);
  assert.match(reconciled.results[1].decision.detail, /awaiting-release-set/u);
  assert.equal(client.state.ITEM_2, AWAITING_RELEASE_STATUS);
  assert.match(formatCompletionSummary({ repository: FE, strategy: "production-merge", projectNumber: 5,
    projectReconciliation: true, awaitingRelease: reconciled.awaitingRelease, results: reconciled.results }),
  /Awaiting release: on \(set 1, unchanged 0, failed 1\)/u);

  const noOption = projectClient({ fields: [statusField(["Backlog", "Todo", "In Progress", "Done"])] });
  await assert.rejects(() => reconcileAwaitingRelease(noOption, results, { repository: FE, projectConfig: FE_PROJECT_CONFIG }),
    (error) => error instanceof CompletionBlocked && error.code === "PROJECT_STATUS_OPTION");
  assert.deepEqual(mutations(noOption), []);
  assert.ok(!noOption.log.includes("query CompletionProjectItemStatus"), "coordinates are resolved before any item read");
});

test("awaiting release: off by default and with Project reconciliation off; no Project reads beyond the existing ones", async () => {
  const off = projectClient();
  const receipt = await runCompletion(off, { repository: FE, registry: legacyFrontendRegistry() });
  assert.deepEqual(receipt.awaitingRelease, { enabled: false, updated: [], skipped: 0, failed: [] });
  assert.equal(off.log.filter((entry) => entry === "query MetadataProject").length, 1, "only the frontend sweep's own snapshot");
  assert.ok(!off.log.includes("query CompletionProjectItemStatus"));
  assert.equal(off.state.ITEM_1, "Todo");
  assert.match(formatCompletionSummary(receipt), /Awaiting release: off/u);

  const on = projectClient();
  await runCompletion(on, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true });
  assert.equal(on.log.filter((entry) => entry === "query MetadataProject").length, 2, "one extra snapshot for the writer");

  // a repository-local run (no Project access) must not silently drop the flag: fail closed before any read
  const local = projectClient();
  await assert.rejects(() => runCompletion(local, { repository: FE, registry: legacyFrontendRegistry(), awaitingRelease: true, reconcileProjectStatus: false }),
    (error) => error instanceof CompletionBlocked && error.code === "AWAITING_RELEASE_NEEDS_PROJECT");
  assert.ok(!local.log.some((entry) => entry.includes("Project") || entry.startsWith("mutation")));
});

test("awaiting release: integration-merge never runs the writer (the merge is terminal)", async () => {
  const unmerged = candidateNode({
    closedByPullRequestsReferences: {
      totalCount: 1,
      nodes: [{ ...candidateNode().closedByPullRequestsReferences.nodes[0], state: "OPEN", mergedAt: null, mergeCommit: null }],
    },
  });
  const client = projectClient({ repository: ORG, nodes: [unmerged, candidateNode({ number: 2 })], statuses: { ITEM_1: "In Progress", ITEM_2: "Todo" } });
  const receipt = await runCompletion(client, { repository: ORG, awaitingRelease: true });
  assert.equal(receipt.strategy, "integration-merge");
  assert.deepEqual(receipt.awaitingRelease, { enabled: false, updated: [], skipped: 0, failed: [] });
  assert.deepEqual(receipt.results.map((result) => result.decision.code), ["implementation-not-merged", "closed-completed"]);
  assert.ok(!client.log.includes("query CompletionProjectItemStatus"));
  assert.ok(!client.log.includes("mutation SetCompletionAwaitingRelease"));
  assert.deepEqual(client.state, { ITEM_1: "In Progress", ITEM_2: "Todo" });
});

test("org workflow for the frontend runs the shared engine with Awaiting release on, from master pushes, the Production dispatch and the schedule only", async () => {
  const workflow = await readFile(new URL("../.github/workflows/frontend-production-completion.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\n  push:\n    branches:\n      - master\n  repository_dispatch:\n    types: \[frontend-production-deployed\]\n  schedule:\n    - cron: [^\n]*\n\n/mu);
  assert.doesNotMatch(workflow, /workflow_dispatch:/u);
  // the dispatch payload is only a hint (.github#228): never read, the engine re-reads the Production receipt
  assert.doesNotMatch(workflow, /client_payload|github\.event\./u);
  assert.match(workflow, /persist-credentials: false/u);
  assert.doesNotMatch(workflow, /^\s+ref:/mu, "checkout stays on the trusted default-branch commit of the event");
  assert.match(workflow, /^permissions:\n  contents: read\n\n/mu);
  assert.match(workflow, /CHIPIN_CANONICAL_WRITE_TOKEN: \$\{\{ secrets\.CHIPIN_ISSUE_WRITE_TOKEN \}\}/u);
  assert.doesNotMatch(workflow, /github\.token/u);
  assert.match(workflow, /CHIPIN_COMPLETION_WRITE: "1"/u);
  assert.match(workflow, /CHIPIN_COMPLETION_AWAITING_RELEASE: "1"/u);
  // kept from .github#216: harmless while the frontend record is automatic (.github#217), a green no-op if it is
  // switched back to manual
  assert.match(workflow, /CHIPIN_COMPLETION_SKIP_MANUAL: "1"/u);
  assert.doesNotMatch(workflow, /CHIPIN_COMPLETION_PROJECT_RECONCILE/u, "Project reconciliation stays on");
  assert.match(workflow, /run: node automation\/completion\.mjs --repository ChipIn-one\/chipin-frontend$/mu);
  assert.doesNotMatch(workflow, /frontend-production-completion\.mjs/u);
  assert.match(workflow, /cancel-in-progress: false/u);

  // the .github workflow never turns the writer on
  const integration = await readFile(new URL("../.github/workflows/integration-completion.yml", import.meta.url), "utf8");
  assert.doesNotMatch(integration, /CHIPIN_COMPLETION_AWAITING_RELEASE/u);
  // .github itself must never be skipped silently: its record is automatic and a manual one stays a red run
  assert.doesNotMatch(integration, /CHIPIN_COMPLETION_SKIP_MANUAL/u);
  // the composite action turns the writer on only behind its explicit `awaiting-release: "true"` input (.github#212)
  const action = await readFile(new URL("./completion-action/action.yml", import.meta.url), "utf8");
  assert.doesNotMatch(action, /^\s+CHIPIN_COMPLETION_AWAITING_RELEASE:/mu, "never in the step env");
  assert.match(action, /^ {2}awaiting-release:\n(?: {4}.*\n)*? {4}default: "false"$/mu);
});

test("composite action: awaiting-release defaults to false and only true/false are accepted", async () => {
  const action = await readFile(new URL("./completion-action/action.yml", import.meta.url), "utf8");
  assert.match(action, /COMPLETION_AWAITING_RELEASE: \$\{\{ inputs\.awaiting-release \}\}/u);
  assert.match(action, /^ {10}false\) ;;$/mu);
  assert.match(action, / {12}export CHIPIN_COMPLETION_PROJECT_RECONCILE=1\n {12}export CHIPIN_COMPLETION_AWAITING_RELEASE=1\n/u);
  assert.match(action, /awaiting-release must be/u);
  assert.match(action, /exit 1/u);
});

test("deployment-receipt caller template: deployment_status (success, Production), push to the integration branch, dispatch", async () => {
  const template = await readFile(new URL("../templates/caller-completion-deployment-receipt.yml", import.meta.url), "utf8");
  assert.match(template, /^on:\n  deployment_status:\n  push:\n    branches: \[master\][^\n]*\n  workflow_dispatch:\n/mu);
  assert.match(template, /github\.event\.deployment_status\.state == 'success'/u);
  assert.match(template, /github\.event\.deployment\.environment == 'Production'/u);
  assert.match(template, /github\.event_name != 'deployment_status' \|\|/u);
  assert.match(template, /^permissions:\n {2}contents: read {16}# GITHUB_TOKEN is not used/mu);
  assert.doesNotMatch(template, /^ {2}(issues|deployments|pull-requests): /mu, "the PAT carries the access");
  assert.match(template, /ChipIn-one\/\.github\/automation\/completion-action@<sha>/u);
  assert.match(template, /awaiting-release: "true"/u);
  assert.match(template, /cancel-in-progress: false/u);
  assert.doesNotMatch(template, /\bjob\./u, "job context is never used in the template");
});

// ---- deployment-receipt (.github#212) ----

const RECEIPT_SHA = "cccccccccccccccccccccccccccccccccccccccc";
const OLD_RECEIPT_SHA = "dddddddddddddddddddddddddddddddddddddddd";
const MERGE_2 = "3333333333333333333333333333333333333333";

// exact environment names of a platform receipt without verifier (.github#287: a platform may name the environment
// per project with an EN DASH, U+2013, and spaces around it). Neutral since .github#348: the frontend's Vercel entry
// (`Production`, `Production – chipin-frontend` by vercel[bot]) left the live record on 2026-12-16.
const PLATFORM_PRODUCTION = "Production \u2013 app";
const SITE_PRODUCTION = "Production \u2013 site";
const PLATFORM_ENVIRONMENTS = ["Production", PLATFORM_PRODUCTION];
// the Workers app receipt environment of chipin-frontend's release-after-promote.yml (.github#337), U+2013 as well
const WORKERS_APP = "Workers Production \u2013 chipin-app";
const WORKERS_EVIDENCE = Object.freeze({
  environment: WORKERS_APP, creator: "github-actions[bot]", task: "deploy:workers-production", verifier: "workflow-run",
  workflow: ".github/workflows/release-after-promote.yml", branch: "master", job: "receipt", payload: "workers-app",
});

// the live frontend record with the engine on (.github#217)
const ENGINE_ON = /^      completion: automatic {5}# automatic \| manual; engine on since #217 \(Promote evidence checked in cutover step 7\)$/mu;
// the per-environment productionEvidence block of the live frontend record (.github#337), with its comment lines
const FE_EVIDENCE_BLOCK = /^(?:    #[^\n]*\n)*    productionEvidence:\n(?:      - [^\n]*\n)+/mu;
// The frontend record with one productionEvidence mapping without verifier (a platform receipt; the frontend shape
// before .github#337, Vercel until 2026-12-16). The mapping form stays supported (any valid receipt that contains the
// merge counts, createReceiptResolver), so the mapping-form tests below run on it; the live per-environment record
// (Workers only since .github#348) and the generic multi-entry list have their own tests (".github#337").
async function receiptRegistry() {
  const live = await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8");
  assert.match(live, ENGINE_ON, "the live frontend record has the engine on");
  assert.match(live, FE_EVIDENCE_BLOCK, "the live frontend record has per-environment evidence");
  return loadRegistry({ text: live.replace(FE_EVIDENCE_BLOCK,
    '    productionEvidence: { environment: [Production, "Production \u2013 app"], creator: "platform[bot]" }\n') });
}
// the live frontend record, per-environment evidence (.github#337): the Workers app receipt only since .github#348
async function liveRegistry() {
  return loadRegistry({ text: await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8") });
}
// the generic multi-entry list (.github#337): a platform entry without verifier next to the live Workers entry, the
// shape the frontend record had until 2026-12-16 (Vercel and Workers); still supported for any record
const PLATFORM_EVIDENCE = Object.freeze({ environment: PLATFORM_ENVIRONMENTS, creator: "platform[bot]" });
async function twoKindRegistry() {
  const live = await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8");
  assert.match(live, FE_EVIDENCE_BLOCK, "the live frontend record has per-environment evidence");
  return loadRegistry({ text: live.replace(/^    productionEvidence:\n/mu,
    '    productionEvidence:\n      - { environment: [Production, "Production \u2013 app"], creator: "platform[bot]" }\n') });
}
// the frontend record switched back off (the .github#216 state, rollback of .github#217): org-sweep needs automatic,
// so the runner returns to its default
async function engineOffRegistry() {
  const live = await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8");
  return loadRegistry({ text: live.replace(ENGINE_ON, "      completion: manual").replace(/^    completionRunner: org-sweep[^\n]*\n/mu, "") });
}

function deployment({ id = 900, sha = RECEIPT_SHA, environment = "Production", creator = "platform[bot]", createdAt = "2026-10-08T10:00:00Z" } = {}) {
  return { id, sha, ref: sha, environment, creator: { login: creator }, created_at: createdAt };
}
function deploymentStatus({ id = 9000, state = "success", creator = "platform[bot]", createdAt = "2026-10-08T10:01:00Z", environment = "Production" } = {}) {
  return { id, state, creator: { login: creator }, created_at: createdAt, environment };
}

function receiptPrNode(number, mergeCommit = MERGE, overrides = {}) {
  return {
    number, url: "https://github.com/ChipIn-one/chipin-frontend/pull/" + number, state: "MERGED",
    mergedAt: "2026-10-01T10:00:00Z", baseRefName: "master", headRefName: "feat/x-" + number,
    headRefOid: "2222222222222222222222222222222222222222",
    repository: { nameWithOwner: FE }, headRepository: { nameWithOwner: FE }, mergeCommit: { oid: mergeCommit }, body: "",
    ...overrides,
  };
}
function receiptNode({ number = 1, pullRequests = [receiptPrNode(101)], updatedAt = "2026-10-07T10:00:00Z" } = {}) {
  return candidateNode({
    number, updatedAt,
    url: "https://github.com/ChipIn-one/chipin-frontend/issues/" + number,
    closedByPullRequestsReferences: { totalCount: pullRequests.length, nodes: pullRequests },
  });
}

/**
 * Fake frontend with Deployments on top of projectClient. `ancestry` lists "base...head" pairs where base is an
 * ancestor of head (compare answers `ahead`); everything else is `diverged`. `deploymentStatuses` maps deployment id ->
 * statuses list (or an Error to throw); `deploymentPages` overrides the list answers per page.
 */
function receiptClient({
  nodes = [receiptNode()],
  deployments = [deployment()],
  deploymentStatuses = { 900: [deploymentStatus()] },
  ancestry = [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
  deploymentsError = null,
  deploymentPages = null,
  deploymentsByEnvironment = null,
  compareErrors = {},
  ...projectOptions
} = {}) {
  const client = projectClient({ nodes, ...projectOptions });
  const base = client.request;
  client.request = async (path, options = {}) => {
    const deploymentsMatch = /\/repos\/ChipIn-one\/chipin-frontend\/deployments\?environment=([^&]+)&per_page=(\d+)&page=(\d+)$/u.exec(path);
    if (deploymentsMatch) {
      client.log.push("GET " + path);
      // the live record lists both exact names (.github#287); each is read on its own
      const name = decodeURIComponent(deploymentsMatch[1]);
      assert.ok(PLATFORM_ENVIRONMENTS.includes(name), "unexpected environment " + name);
      if (deploymentsError) throw new Error(deploymentsError);
      const [perPage, page] = [Number(deploymentsMatch[2]), Number(deploymentsMatch[3])];
      if (deploymentsByEnvironment) return (deploymentsByEnvironment[name] ?? []).slice((page - 1) * perPage, page * perPage);
      if (name !== "Production") return [];
      if (deploymentPages) return deploymentPages[page - 1] ?? [];
      return deployments.slice((page - 1) * perPage, page * perPage);
    }
    const statusMatch = /\/deployments\/(\d+)\/statuses\?per_page=100$/u.exec(path);
    if (statusMatch) {
      client.log.push("GET " + path);
      const answer = deploymentStatuses[statusMatch[1]];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error("GET " + path + " -> 404: Not Found");
      return answer;
    }
    const compareMatch = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/u.exec(path);
    if (compareMatch) {
      client.log.push("GET " + path);
      const key = compareMatch[1] + "..." + compareMatch[2];
      if (compareErrors[key]) throw new Error(compareErrors[key]);
      return ancestry.includes(key)
        ? { status: "ahead", merge_base_commit: { sha: compareMatch[1] } }
        : { status: "diverged", merge_base_commit: { sha: "ffffffffffffffffffffffffffffffffffffffff" } };
    }
    return base(path, options);
  };
  return client;
}

const receiptRun = async (client, options = {}) => runCompletion(client, {
  repository: FE, registry: await receiptRegistry(), reconcileProjectStatus: false, ...options,
});

test("deployment-receipt: the cutover registry record validates and runs the new strategy on master", async () => {
  const registry = await receiptRegistry();
  const profile = registry.repositories.find((candidate) => candidate.repository === FE);
  assert.equal(profile.completion, "deployment-receipt");
  assert.equal(profile.capabilities.completion, "automatic");
  // .github#287: the old `Production` and the per-project `Production – app` (U+2013), never the site's
  assert.deepEqual(profile.productionEvidence, { environment: PLATFORM_ENVIRONMENTS, creator: "platform[bot]" });
  // .github#337/#348: the live record is a list of one entry, the Workers app receipt; no Vercel entry, no creator list
  const live = (await liveRegistry()).repositories.find((candidate) => candidate.repository === FE);
  assert.deepEqual(live.productionEvidence, [WORKERS_EVIDENCE]);
  assert.ok(!JSON.stringify(live.productionEvidence).includes("vercel"), "no Vercel receipt counts for the frontend");
  // the generic list form keeps a platform entry next to it
  const twoKind = (await twoKindRegistry()).repositories.find((candidate) => candidate.repository === FE);
  assert.deepEqual(twoKind.productionEvidence, [PLATFORM_EVIDENCE, WORKERS_EVIDENCE]);
  assert.ok(twoKind.productionEvidence.every((kind) => typeof kind.creator === "string"));
  // .github#217: no FE caller, the org sweep is the only runner
  assert.equal(profile.completionRunner, "org-sweep");
  assert.deepEqual(profile.branches, { default: "master", integration: "master", promotion: null });
  // the engine-off record (.github#216, rollback of #217) keeps strategy and evidence
  const off = (await engineOffRegistry()).repositories.find((candidate) => candidate.repository === FE);
  assert.equal(off.completion, "deployment-receipt");
  assert.deepEqual(off.productionEvidence, live.productionEvidence);
  assert.equal(off.capabilities.completion, "manual");
  assert.equal(off.completionRunner, "repository");
});

test("frontend engine off (.github#216 state): a direct run refuses, the org sweep skips as a green no-op before any read", async () => {
  const client = receiptClient();
  const offRegistry = await engineOffRegistry();
  await assert.rejects(() => runCompletion(client, { repository: FE, registry: offRegistry, awaitingRelease: true }),
    (error) => error instanceof CompletionBlocked && error.code === "COMPLETION_NOT_AUTOMATIC");
  assert.deepEqual(client.log, []);

  // the org workflow's options (CHIPIN_COMPLETION_SKIP_MANUAL=1, Awaiting release on, Project reconciliation on)
  const receipt = await runCompletion(client, { repository: FE, registry: offRegistry, awaitingRelease: true, skipWhenManual: true });
  assert.deepEqual(client.log, [], "no Issue, Project, Deployment or branch read");
  assert.deepEqual(mutations(client), []);
  assert.equal(receipt.skipped.code, "COMPLETION_NOT_AUTOMATIC");
  assert.equal(receipt.strategy, "deployment-receipt");
  assert.equal(receipt.branch, "master");
  assert.deepEqual(receipt.results, []);
  assert.deepEqual(receipt.awaitingRelease, { enabled: false, updated: [], skipped: 0, failed: [] });
  assert.match(formatCompletionSummary(receipt),
    /^# Completion ChipIn-one\/chipin-frontend \(deployment-receipt\)\n\n- Skipped: COMPLETION_NOT_AUTOMATIC .*capabilities\.completion "manual"/u);

  assert.equal(completionSkipNotice(receipt),
    "::notice title=Completion skipped::completion skipped for ChipIn-one/chipin-frontend: capabilities.completion is manual"
    + " in workflow-registry.yaml (no Issue closed, no Project #5 Status written)");

  // skipWhenManual never skips an automatic record: with the live record (engine on, .github#217) the same run sweeps
  const on = receiptClient();
  const swept = await runCompletion(on, { repository: FE, registry: await receiptRegistry(), reconcileProjectStatus: false, skipWhenManual: true });
  assert.equal(swept.skipped, undefined);
  assert.equal(completionSkipNotice(swept), null, "no notice for a run that swept");
  assert.equal(swept.results[0].decision.code, "closed-completed");
  // nor does it turn another refusal into a skip
  const forged = { ...loadRegistry(), repositories: loadRegistry().repositories.map((profile) => (profile.repository === ORG
    ? { ...profile, completion: "manual" } : profile)) };
  await assert.rejects(() => runCompletion(fakeClient(), { repository: ORG, registry: forged, reconcileProjectStatus: false, skipWhenManual: true }),
    (error) => error.code === "STRATEGY_NOT_IMPLEMENTED");
});

test("deployment-receipt: a merge commit contained in a valid production receipt closes the Issue with explicit evidence", async () => {
  const client = receiptClient();
  const receipt = await receiptRun(client);
  assert.equal(receipt.strategy, "deployment-receipt");
  assert.equal(receipt.branch, "master");
  const [result] = receipt.results;
  assert.equal(result.decision.action, "closed");
  assert.equal(result.decision.code, "closed-completed");
  assert.match(result.decision.detail,
    /PR #101 \(1111111\) is in production receipt deployment 900 \(Production, platform\[bot\], sha ccccccc, status 9000 success at 2026-10-08T10:01:00Z\)\. Closed as completed\./u);
  assert.deepEqual(result.decision.evidence, {
    pullRequests: [{
      number: 101, mergeCommitSha: MERGE,
      receipt: {
        deploymentId: 900, sha: RECEIPT_SHA, environment: "Production", creator: "platform[bot]", createdAt: "2026-10-08T10:00:00Z",
        statusId: 9000, statusState: "success", statusCreatedAt: "2026-10-08T10:01:00Z",
      },
    }],
  });
  assert.equal(mutations(client).filter((entry) => entry.startsWith("PATCH ")).length, 1);
  // the run receipt names the registry list as declared (.github#287); both names were read
  assert.deepEqual(receipt.productionEvidence.environment, PLATFORM_ENVIRONMENTS);
  assert.equal(receipt.productionEvidence.deploymentsRead, 1);
  assert.equal(receipt.productionEvidence.truncated, false);
  assert.deepEqual(receipt.productionEvidence.checked.map((row) => [row.deploymentId, row.valid, row.reason]), [[900, true, null]]);
  assert.match(formatCompletionSummary(receipt), /- Production evidence: Production or Production \u2013 app by platform\[bot\]; 1 deployment\(s\) read, 1 checked, valid receipts: 900 \(ccccccc, status 9000\)/u);
  // compare direction: receipt on the branch is RECEIPT...HEAD, merge in the receipt is MERGE...RECEIPT
  assert.ok(client.log.includes("GET /repos/ChipIn-one/chipin-frontend/compare/" + RECEIPT_SHA + "..." + HEAD));
  assert.ok(client.log.includes("GET /repos/ChipIn-one/chipin-frontend/compare/" + MERGE + "..." + RECEIPT_SHA));
});

test("deployment-receipt: the merge commit equal to the receipt SHA needs no compare", async () => {
  const client = receiptClient({ deployments: [deployment({ sha: MERGE })], ancestry: [MERGE + "..." + HEAD] });
  const [result] = (await receiptRun(client)).results;
  assert.equal(result.decision.code, "closed-completed");
  assert.ok(!client.log.some((entry) => entry.includes("/compare/" + MERGE + "..." + MERGE)));
});

test("deployment-receipt: merged but not in any valid receipt is awaiting-production, never a close", async () => {
  for (const [label, options] of [
    ["no deployments", { deployments: [] }],
    ["receipt older than the merge", { ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD] }],
    ["only invalid receipts", { deployments: [deployment({ creator: "someone" }), deployment({ id: 901, environment: "Preview" })] }],
  ]) {
    const client = receiptClient(options);
    const receipt = await receiptRun(client);
    const [result] = receipt.results;
    assert.equal(result.decision.action, "leave-open", label);
    assert.equal(result.decision.code, "awaiting-production", label);
    assert.match(result.decision.detail, /Merged into master but not yet in a valid production receipt: PR #101 \(1111111\)\./u);
    assert.deepEqual(result.decision.evidence, { pullRequests: [{ number: 101, mergeCommitSha: MERGE, receipt: null }] });
    assert.deepEqual(mutations(client), [], label);
  }
});

test("deployment-receipt: every linked PR needs a receipt; receipts are checked newest first and cached", async () => {
  const twoPrs = receiptNode({ pullRequests: [receiptPrNode(101, MERGE), receiptPrNode(102, MERGE_2)] });
  // MERGE is in the newest receipt, MERGE_2 nowhere -> awaiting
  const partial = receiptClient({
    nodes: [twoPrs],
    ancestry: [MERGE + "..." + HEAD, MERGE_2 + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
  });
  const [awaiting] = (await receiptRun(partial)).results;
  assert.equal(awaiting.decision.code, "awaiting-production");
  assert.match(awaiting.decision.detail, /PR #102 \(3333333\)\.$/u);
  assert.equal(awaiting.decision.evidence.pullRequests[0].receipt.deploymentId, 900);
  assert.equal(awaiting.decision.evidence.pullRequests[1].receipt, null);

  // MERGE in the newest receipt, MERGE_2 only in an older one (both on master) -> close; three Issues share the cache
  const older = deployment({ id: 800, sha: OLD_RECEIPT_SHA, createdAt: "2026-10-05T10:00:00Z" });
  const client = receiptClient({
    nodes: [twoPrs, receiptNode({ number: 2, pullRequests: [receiptPrNode(103, MERGE)] }), receiptNode({ number: 3, pullRequests: [receiptPrNode(104, MERGE)] })],
    deployments: [older, deployment()], // listed out of order: the engine sorts newest first
    deploymentStatuses: { 900: [deploymentStatus()], 800: [deploymentStatus({ id: 8000, createdAt: "2026-10-05T10:01:00Z" })] },
    ancestry: [MERGE + "..." + HEAD, MERGE_2 + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD,
      MERGE + "..." + RECEIPT_SHA, MERGE_2 + "..." + OLD_RECEIPT_SHA],
  });
  const receipt = await receiptRun(client);
  assert.deepEqual(receipt.results.map((result) => result.decision.code), ["closed-completed", "closed-completed", "closed-completed"]);
  assert.deepEqual(receipt.results[0].decision.evidence.pullRequests.map((entry) => entry.receipt.deploymentId), [900, 800]);
  for (const id of [900, 800]) {
    assert.equal(client.log.filter((entry) => entry.includes("/deployments/" + id + "/statuses")).length, 1, "statuses of " + id + " read once");
  }
  assert.equal(client.log.filter((entry) => entry.endsWith("/compare/" + MERGE + "..." + RECEIPT_SHA)).length, 1, "compare cached");
  assert.deepEqual(receipt.productionEvidence.checked.map((row) => row.deploymentId), [900, 800]);

  // when the newest receipt contains everything, older receipts are never read
  const newestOnly = receiptClient({
    deployments: [deployment(), older],
    deploymentStatuses: { 900: [deploymentStatus()], 800: [deploymentStatus({ id: 8000 })] },
  });
  await receiptRun(newestOnly);
  assert.ok(!newestOnly.log.some((entry) => entry.includes("/deployments/800/statuses")));
});

test("deployment-receipt: receipt validity (environment, creator, newest status success, status creator, SHA on the branch)", async () => {
  const head = HEAD;
  const onBranch = async (base, target) => base === RECEIPT_SHA && target === head;
  const check = (deploymentRecord, statuses, containsCommit = onBranch) => validateProductionReceipt(deploymentRecord, {
    environment: "Production", creator: "platform[bot]", integrationHeadSha: head,
    readStatuses: async () => { if (statuses instanceof Error) throw statuses; return statuses; },
    containsCommit,
  });
  const cases = [
    [deployment({ environment: "Preview" }), [deploymentStatus()], "environment-mismatch"],
    [deployment({ environment: "production" }), [deploymentStatus()], "environment-mismatch"],
    [deployment({ creator: "github-actions[bot]" }), [deploymentStatus()], "creator-mismatch"],
    [deployment({ sha: "abc" }), [deploymentStatus()], "sha-unreadable"],
    [{ ...deployment(), id: "900" }, [deploymentStatus()], "deployment-id-unreadable"],
    [deployment(), [], "no-status"],
    [deployment(), [deploymentStatus({ id: 1, state: "success", createdAt: "2026-10-08T10:00:00Z" }),
      deploymentStatus({ id: 2, state: "inactive", createdAt: "2026-10-09T10:00:00Z" })], "newest-status-inactive"],
    [deployment(), [deploymentStatus({ state: "in_progress" })], "newest-status-in_progress"],
    [deployment(), [deploymentStatus({ state: "failure" })], "newest-status-failure"],
    [deployment(), [deploymentStatus({ creator: "syllik" })], "status-creator-mismatch"],
    [deployment(), [deploymentStatus({ environment: "Preview" })], "status-environment-mismatch"],
    [deployment(), new Error("GET /repos/x/deployments/900/statuses -> 404: Not Found"), "deployment-not-found"],
    [deployment({ sha: OLD_RECEIPT_SHA }), [deploymentStatus()], "not-on-integration-branch"],
  ];
  for (const [record, statuses, reason] of cases) {
    const verdict = await check(record, statuses);
    assert.equal(verdict.valid, false, reason);
    assert.equal(verdict.reason, reason);
  }
  const notFound = await check(deployment(), [deploymentStatus()], async () => { throw new Error("GET /compare -> 404: No commit found"); });
  assert.equal(notFound.reason, "sha-not-found");
  // the newest status wins even when an older success is listed first; equal timestamps fall back to the id
  const newest = await check(deployment(), [
    deploymentStatus({ id: 5, state: "failure", createdAt: "2026-10-08T09:00:00Z" }),
    deploymentStatus({ id: 7, state: "success", createdAt: "2026-10-08T10:00:00Z" }),
    deploymentStatus({ id: 6, state: "pending", createdAt: "2026-10-08T10:00:00Z" }),
  ]);
  assert.equal(newest.valid, true);
  assert.equal(newest.receipt.statusId, 7);
  // a full statuses page cannot prove the newest status: invalid, never read further or assumed
  const fullPage = Array.from({ length: RECEIPT_STATUS_PAGE_SIZE }, (_, index) => deploymentStatus({ id: index + 1 }));
  assert.equal((await check(deployment(), fullPage)).reason, "statuses-truncated");
  assert.equal((await check(deployment(), fullPage.slice(1))).valid, true, "one below the page size is complete");
  // other read errors are not a verdict: they propagate so the Issue fails closed
  await assert.rejects(() => check(deployment(), new Error("GET statuses -> 502: Bad Gateway")), /502/u);
  await assert.rejects(() => check(deployment(), [deploymentStatus()], async () => { throw new Error("compare -> 500"); }), /500/u);
  await assert.rejects(() => check(deployment(), { not: "a list" }), /not a list/u);
});

test("#287 deployment-receipt: a receipt under `Production – app` closes; both names are read, URL-encoded", async () => {
  const client = receiptClient({
    deploymentsByEnvironment: { [PLATFORM_PRODUCTION]: [deployment({ environment: PLATFORM_PRODUCTION })] },
    deploymentStatuses: { 900: [deploymentStatus({ environment: PLATFORM_PRODUCTION })] },
  });
  const receipt = await receiptRun(client);
  const [result] = receipt.results;
  assert.equal(result.decision.code, "closed-completed");
  assert.equal(result.decision.evidence.pullRequests[0].receipt.environment, PLATFORM_PRODUCTION);
  assert.match(result.decision.detail, /production receipt deployment 900 \(Production – app, platform\[bot\]/u);
  const reads = client.log.filter((entry) => entry.includes("/deployments?environment="));
  assert.deepEqual(reads, [
    "GET /repos/ChipIn-one/chipin-frontend/deployments?environment=Production&per_page=50&page=1",
    "GET /repos/ChipIn-one/chipin-frontend/deployments?environment=Production%20%E2%80%93%20app&per_page=50&page=1",
  ]);
  assert.equal(receipt.productionEvidence.matchingDeployments, 1);
  // the old `Production` name still closes (the generic receipt tests run on it), and the newest of both windows wins
  const both = receiptClient({
    deploymentsByEnvironment: {
      Production: [deployment({ id: 800, sha: OLD_RECEIPT_SHA, createdAt: "2026-10-05T10:00:00Z" })],
      [PLATFORM_PRODUCTION]: [deployment({ environment: PLATFORM_PRODUCTION })],
    },
    deploymentStatuses: { 900: [deploymentStatus()], 800: [deploymentStatus({ id: 8000 })] },
    ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
  });
  const merged = await receiptRun(both);
  assert.equal(merged.results[0].decision.code, "closed-completed");
  assert.deepEqual(merged.productionEvidence.checked.map((row) => [row.deploymentId, row.environment, row.valid]), [[900, PLATFORM_PRODUCTION, true]],
    "the newest receipt (from the second window) is checked first and suffices");
  assert.ok(!both.log.some((entry) => entry.includes("/deployments/800/statuses")));
});

test("#287 deployment-receipt: a `Production – site` receipt never closes, even as the newest or only one with the SHA", async () => {
  // GitHub answers the per-name query with the site's record (or both windows carry it): the exact filter drops it
  for (const [label, byEnvironment] of [
    ["only receipt", { [PLATFORM_PRODUCTION]: [deployment({ environment: SITE_PRODUCTION })] }],
    ["newest receipt, older FE one is not on the merge", {
      Production: [deployment({ id: 800, sha: OLD_RECEIPT_SHA, createdAt: "2026-10-05T10:00:00Z" })],
      [PLATFORM_PRODUCTION]: [deployment({ id: 950, environment: SITE_PRODUCTION, createdAt: "2026-10-09T10:00:00Z" })],
    }],
  ]) {
    const client = receiptClient({
      deploymentsByEnvironment: byEnvironment,
      deploymentStatuses: {
        950: [deploymentStatus({ environment: SITE_PRODUCTION })], 900: [deploymentStatus({ environment: SITE_PRODUCTION })],
        800: [deploymentStatus({ id: 8000 })],
      },
      ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
    });
    const receipt = await receiptRun(client);
    assert.equal(receipt.results[0].decision.code, "awaiting-production", label);
    assert.deepEqual(mutations(client), [], label);
    assert.ok(!receipt.productionEvidence.checked.some((row) => row.environment === SITE_PRODUCTION), label);
    assert.ok(!client.log.some((entry) => /\/deployments\/(900|950)\/statuses/u.test(entry)), label + ": the site record is never validated");
  }
});

test("#287 deployment-receipt: names match exactly (dash, case and spaces are never normalized)", async () => {
  const lookalikes = [
    "Production - app", // hyphen-minus
    "Production \u2014 app", // em dash (U+2014)
    "Production \u2212 app", // minus sign (U+2212)
    "production \u2013 app",
    "PRODUCTION \u2013 APP",
    "Production\u2013app",
    "Production \u2013app",
    "Production  \u2013 app",
    "Production \u2013 app ",
    " Production \u2013 app",
    "Production\u00a0\u2013 app", // no-break space (U+00A0) instead of a space
    "Production \u2013 app-preview",
    "Production \u2013 chipin",
    "Production \u2013 site",
    "production",
    "Production ",
  ];
  const check = (environment, statusEnvironment = environment) => validateProductionReceipt(deployment({ environment }), {
    environment: PLATFORM_ENVIRONMENTS, creator: "platform[bot]", integrationHeadSha: HEAD,
    readStatuses: async () => [deploymentStatus({ environment: statusEnvironment })],
    containsCommit: async (base, target) => base === RECEIPT_SHA && target === HEAD,
  });
  for (const name of lookalikes) assert.equal((await check(name)).reason, "environment-mismatch", JSON.stringify(name));
  for (const name of PLATFORM_ENVIRONMENTS) assert.equal((await check(name)).valid, true, name);
  // a status that names an environment must name one of the listed names too
  assert.equal((await check(PLATFORM_PRODUCTION, SITE_PRODUCTION)).reason, "status-environment-mismatch");
  assert.equal((await check(PLATFORM_PRODUCTION, "Production - app")).reason, "status-environment-mismatch");
  // an invalid list matches nothing (fail closed)
  for (const environment of [[], ["Production", "Production"], ["Production", 7], [" Production"], undefined]) {
    const verdict = await validateProductionReceipt(deployment(), {
      environment, creator: "platform[bot]", integrationHeadSha: HEAD,
      readStatuses: async () => [deploymentStatus()], containsCommit: async () => true,
    });
    assert.equal(verdict.reason, "environment-mismatch", JSON.stringify(environment));
  }
  assert.deepEqual(productionEnvironments("Production"), ["Production"]);
  assert.deepEqual(productionEnvironments(PLATFORM_ENVIRONMENTS), PLATFORM_ENVIRONMENTS);
  for (const bad of ["", " x", [], ["a", "a"], ["a", null], null, 7]) assert.deepEqual(productionEnvironments(bad), [], JSON.stringify(bad));

  // end to end: every lookalike receipt keeps the Issue open
  const client = receiptClient({
    deploymentsByEnvironment: { [PLATFORM_PRODUCTION]: lookalikes.map((environment, index) => deployment({ id: 1000 + index, environment })) },
    deploymentStatuses: Object.fromEntries(lookalikes.map((environment, index) => [1000 + index, [deploymentStatus({ environment })]])),
  });
  const receipt = await receiptRun(client);
  assert.equal(receipt.results[0].decision.code, "awaiting-production");
  assert.equal(receipt.productionEvidence.matchingDeployments, 0);
  assert.deepEqual(mutations(client), []);
});

test("#287 readProductionDeployments: one window per name, merged newest first (created_at, then id), deduplicated, truncation combined", async () => {
  const windows = {
    Production: [
      [{ id: 3, created_at: "2026-10-03T00:00:00Z" }, { id: 1, created_at: "2026-10-01T00:00:00Z" }],
      [{ id: 0, created_at: "2026-09-30T00:00:00Z" }],
    ],
    [PLATFORM_PRODUCTION]: [[{ id: 5, created_at: "2026-10-05T00:00:00Z" }, { id: 4, created_at: "2026-10-03T00:00:00Z" }], [{ id: 3, created_at: "2026-10-03T00:00:00Z" }, { id: 2, created_at: "2026-10-02T00:00:00Z" }]],
  };
  const paths = [];
  const client = {
    request: async (path) => {
      paths.push(path);
      const match = /deployments\?environment=([^&]+)&per_page=2&page=(\d+)$/u.exec(path);
      return windows[decodeURIComponent(match[1])][Number(match[2]) - 1] ?? [];
    },
  };
  const result = await readProductionDeployments(client, FE, { environment: PLATFORM_ENVIRONMENTS, pageSize: 2, maxPages: 2 });
  assert.deepEqual(result.deployments.map((entry) => entry.id), [5, 4, 3, 2, 1, 0], "equal created_at falls back to the higher id");
  assert.equal(result.read, 7, "every record read is counted, duplicates included");
  assert.equal(result.truncated, true, "the second window was full");
  assert.deepEqual(paths.map((path) => path.replace(/^.*environment=/u, "")), [
    "Production&per_page=2&page=1", "Production&per_page=2&page=2",
    "Production%20%E2%80%93%20app&per_page=2&page=1", "Production%20%E2%80%93%20app&per_page=2&page=2",
  ]);
  // no window full -> not truncated; a single string reads one window as before
  windows[PLATFORM_PRODUCTION] = [[{ id: 5, created_at: "2026-10-05T00:00:00Z" }]];
  windows.Production = [[{ id: 3, created_at: "2026-10-03T00:00:00Z" }, { id: 2, created_at: "2026-10-02T00:00:00Z" }],
    [{ id: 1, created_at: "2026-10-01T00:00:00Z" }, { id: 0, created_at: "2026-09-30T00:00:00Z" }]];
  assert.equal((await readProductionDeployments(client, FE, { environment: PLATFORM_ENVIRONMENTS, pageSize: 2, maxPages: 2 })).truncated, true,
    "the first window alone is full");
  windows.Production = [[{ id: 1, created_at: "2026-10-01T00:00:00Z" }]];
  const small = await readProductionDeployments(client, FE, { environment: PLATFORM_ENVIRONMENTS, pageSize: 2, maxPages: 2 });
  assert.deepEqual([small.deployments.map((entry) => entry.id), small.read, small.truncated], [[5, 1], 2, false]);
  paths.length = 0;
  await readProductionDeployments(client, FE, { environment: "Production", pageSize: 2, maxPages: 2 });
  assert.equal(paths.length, 1);
  // an invalid list is refused before any read; an unreadable second window stops the whole read
  for (const environment of [[], ["Production", "Production"], ["Production", ""], [" Production"]]) {
    await assert.rejects(() => readProductionDeployments(client, FE, { environment }), /environment is required/u);
  }
  const notList = { request: async (path) => (path.includes("%E2%80%93") ? { message: "weird" } : []) };
  await assert.rejects(() => readProductionDeployments(notList, FE, { environment: PLATFORM_ENVIRONMENTS }),
    (error) => error.code === "PRODUCTION_EVIDENCE_UNREADABLE" && error.message.includes('for environment "Production \u2013 app" is not a list'));
  const broken = { request: async (path) => { if (path.includes("%E2%80%93")) throw new Error("GET x -> 502"); return []; } };
  await assert.rejects(() => readProductionDeployments(broken, FE, { environment: PLATFORM_ENVIRONMENTS }),
    (error) => error.code === "PRODUCTION_EVIDENCE_UNREADABLE");
});

test("deployment-receipt: read errors fail closed (run blocked before any write, or the one Issue left open)", async () => {
  const listError = receiptClient({ deploymentsError: "GET deployments -> 500: boom" });
  await assert.rejects(() => receiptRun(listError),
    (error) => error instanceof CompletionBlocked && error.code === "PRODUCTION_EVIDENCE_UNREADABLE");
  assert.deepEqual(mutations(listError), []);
  assert.ok(!listError.log.some((entry) => entry.startsWith("query FrontendCompletionCandidates")), "nothing evaluated");

  const notList = receiptClient({ deploymentPages: [{ message: "weird" }] });
  await assert.rejects(() => receiptRun(notList), (error) => error.code === "PRODUCTION_EVIDENCE_UNREADABLE");

  const statusError = receiptClient({ deploymentStatuses: { 900: new Error("GET statuses -> 502: Bad Gateway") } });
  const receipt = await receiptRun(statusError);
  assert.equal(receipt.results[0].decision.code, "production-evidence-unreadable");
  assert.match(receipt.results[0].decision.detail, /502/u);
  assert.deepEqual(mutations(statusError), []);
  assert.match(receipt.productionEvidence.checked[0].reason, /^unreadable: .*502/u);

  const compareError = receiptClient({ compareErrors: { [MERGE + "..." + RECEIPT_SHA]: "compare -> 500: boom" } });
  const [compareResult] = (await receiptRun(compareError)).results;
  assert.equal(compareResult.decision.code, "production-evidence-unreadable");
  assert.deepEqual(mutations(compareError), []);

  // an unreadable error is not awaiting-production: the writer never runs for it
  const project = receiptClient({ deploymentStatuses: { 900: new Error("GET statuses -> 502") } });
  const withWriter = await runCompletion(project, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
  assert.equal(withWriter.results[0].decision.code, "production-evidence-unreadable");
  assert.deepEqual(withWriter.awaitingRelease, { enabled: true, updated: [], skipped: 0, failed: [] });
  assert.equal(project.state.ITEM_1, "Todo");
});

test("deployment-receipt: Deployments are read with bounded pagination, newest first", async () => {
  const page = (ids) => ids.map((id) => deployment({ id, createdAt: new Date(Date.UTC(2026, 9, 1, 0, id)).toISOString() }));
  const client = { log: [], request: async (path) => {
    client.log.push(path);
    const pageNumber = Number(/page=(\d+)$/u.exec(path)[1]);
    return [page([1, 2]), page([3, 4]), page([5, 6])][pageNumber - 1];
  } };
  const full = await readProductionDeployments(client, FE, { environment: "Production", pageSize: 2, maxPages: 2 });
  assert.equal(full.read, 4);
  assert.equal(full.truncated, true, "the window is full, older records exist");
  assert.deepEqual(full.deployments.map((entry) => entry.id), [4, 3, 2, 1]);
  assert.equal(client.log.length, 2, "never more than maxPages requests");
  assert.match(client.log[0], /\/repos\/ChipIn-one\/chipin-frontend\/deployments\?environment=Production&per_page=2&page=1$/u);

  const short = await readProductionDeployments({ request: async (path) => (path.endsWith("page=1") ? page([1]) : assert.fail("no page 2")) },
    FE, { environment: "Production", pageSize: 2, maxPages: 3 });
  assert.deepEqual([short.read, short.truncated], [1, false]);
  // per cut-off environment name, the oldest created_at read (.github#334); none when nothing was cut off
  assert.deepEqual(full.truncatedOldest, [new Date(Date.UTC(2026, 9, 1, 0, 1)).toISOString()]);
  assert.deepEqual(short.truncatedOldest, []);
  assert.equal(RECEIPT_PAGE_SIZE * RECEIPT_MAX_PAGES, 100);
  await assert.rejects(() => readProductionDeployments(client, FE, {}), /environment is required/u);
});

test("findEarliestReceipt: oldest containing Deployment by created_at, bounded by mergedAt, cached per merge, window completeness (.github#334)", async () => {
  const [A, B, C] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const [M1, M2] = ["1".repeat(40), "2".repeat(40)];
  // contained: M1 in A, B and C; M2 only in C
  const containment = new Set([M1 + "..." + A, M1 + "..." + B, M1 + "..." + C, M2 + "..." + C]);
  let compares = 0;
  let statusReads = [];
  const make = (options = {}) => createReceiptResolver({
    deployments: [
      deployment({ id: 3, sha: C, createdAt: "2026-10-20T10:00:00Z" }),
      deployment({ id: 2, sha: B, createdAt: "2026-10-08T10:00:00Z" }),
      deployment({ id: 1, sha: A, createdAt: "2026-09-25T10:00:00Z" }),
    ],
    environment: "Production", creator: "platform[bot]", integrationHeadSha: HEAD,
    readStatuses: async (id) => {
      statusReads.push(id);
      // out of order: the older Deployment 2 got a second success status after Deployment 3 was created
      return {
        3: [deploymentStatus({ id: 30, createdAt: "2026-10-20T10:01:00Z" })],
        2: [deploymentStatus({ id: 22, createdAt: "2026-10-25T10:00:00Z" }), deploymentStatus({ id: 21, createdAt: "2026-10-08T10:01:00Z" })],
        1: [deploymentStatus({ id: 10, createdAt: "2026-09-25T10:01:00Z" })],
      }[id];
    },
    containsCommit: async (base, head) => {
      if (head === HEAD) return true;
      compares += 1;
      return containment.has(base + "..." + head);
    },
    ...options,
  });

  // M1 merged 2026-10-01: Deployment 1 (2026-09-25) is before the merge, never validated or compared;
  // production time is Deployment 2's created_at, not its later second success status
  const resolver = make();
  const m1 = await resolver.findEarliestReceipt(M1, "2026-10-01T10:00:00Z");
  assert.equal(m1.complete, true);
  assert.equal(m1.receipt.deploymentId, 2);
  assert.equal(m1.receipt.createdAt, "2026-10-08T10:00:00Z");
  assert.equal(m1.receipt.statusCreatedAt, "2026-10-25T10:00:00Z", "the newest status is not production time");
  assert.ok(!statusReads.includes(1), "a Deployment created before the merge is not validated");
  assert.equal(compares, 2);
  // cached per merge: no new compare
  assert.equal(await resolver.findEarliestReceipt(M1, "2026-10-01T10:00:00Z"), m1);
  assert.equal(compares, 2);
  // another merge has its own entry
  const m2 = await resolver.findEarliestReceipt(M2, "2026-10-15T10:00:00Z");
  assert.equal(m2.receipt.deploymentId, 3);
  assert.equal(compares, 3, "only Deployment 3 is created after the second merge");
  // without a readable mergedAt nothing is skipped
  compares = 0;
  statusReads = [];
  const unbounded = await make().findEarliestReceipt(M1, null);
  assert.equal(unbounded.receipt.deploymentId, 1);
  assert.equal(unbounded.complete, true);

  // a cut-off window is complete only when, for every cut-off name, the oldest Deployment read is before the merge
  assert.equal((await make({ truncated: true, truncatedOldest: ["2026-09-25T10:00:00Z"] })
    .findEarliestReceipt(M1, "2026-10-01T10:00:00Z")).complete, true);
  assert.equal((await make({ truncated: true, truncatedOldest: ["2026-09-25T10:00:00Z", "2026-10-02T10:00:00Z"] })
    .findEarliestReceipt(M1, "2026-10-01T10:00:00Z")).complete, false);
  assert.equal((await make({ truncated: true, truncatedOldest: [null] })
    .findEarliestReceipt(M1, "2026-10-01T10:00:00Z")).complete, false);
  assert.equal((await make({ truncated: true }).findEarliestReceipt(M1, "2026-10-01T10:00:00Z")).complete, false);
  assert.equal((await make({ truncated: true, truncatedOldest: ["2026-09-25T10:00:00Z"] }).findEarliestReceipt(M1, null)).complete, false);
});

test("deployment-receipt: several PRs with different earliest receipts; production time is the latest of them (.github#334)", async () => {
  const [A, B] = ["a".repeat(40), "b".repeat(40)];
  const containment = new Set([MERGE + "..." + A, MERGE + "..." + B, MERGE_2 + "..." + B]);
  const containsCommit = async (base, head) => head === HEAD || base === head || containment.has(base + "..." + head);
  const resolver = () => createReceiptResolver({
    deployments: [deployment({ id: 2, sha: B, createdAt: "2026-10-12T10:00:00Z" }), deployment({ id: 1, sha: A, createdAt: "2026-10-08T10:00:00Z" })],
    environment: "Production", creator: "platform[bot]", integrationHeadSha: HEAD,
    readStatuses: async (id) => [deploymentStatus({ id: id * 10, createdAt: id === 2 ? "2026-10-12T10:01:00Z" : "2026-10-08T10:01:00Z" })],
    containsCommit,
  });
  const evaluate = (closedAt, reopenedAt) => {
    const active = resolver();
    return evaluateIssueForDeploymentReceiptCompletion(issue({
      linkedPullRequests: [
        linkedPr({ number: 10, repository: FE, headRepository: FE }),
        linkedPr({ number: 11, mergedAt: "2026-10-09T10:00:00Z", mergeCommitSha: MERGE_2, repository: FE, headRepository: FE }),
      ],
      scopeHistory: { readable: true, closedAt: [closedAt], reopenedAt: [reopenedAt], renamedAt: [], bodyRevisions: [] },
    }), context({ repository: FE, containsCommit, findReceipt: active.findReceipt, findEarliestReceipt: active.findEarliestReceipt }));
  };
  // PR #10 first in production 2026-10-08, PR #11 only 2026-10-12: a close on 2026-10-10 is before production of all
  assert.equal((await evaluate("2026-10-10T10:00:00Z", "2026-10-11T10:00:00Z")).code, "production-receipt-complete");
  // a close after the later receipt counts
  const late = await evaluate("2026-10-12T11:00:00Z", "2026-10-13T10:00:00Z");
  assert.equal(late.code, "scope-changed-after-implementation");
  assert.match(late.detail, /production \(2026-10-12T10:00:00Z\)/u);
});

test("deployment-receipt: the shared integration-merge gates run first and are unchanged", async () => {
  let receiptReads = 0;
  const findReceipt = async () => { receiptReads += 1; return null; };
  const receiptContext = (overrides = {}) => context({ repository: FE, findReceipt, ...overrides });
  const pr = (overrides = {}) => linkedPr({ repository: FE, headRepository: FE, ...overrides });
  const cases = [
    [issue({ state: "CLOSED", linkedPullRequests: [pr()] }), "already-closed"],
    [issue({ linkedPullRequests: [pr()], blockedBy: [{ repository: FE, number: 9, state: "open" }] }), "blocked-by-open-issue"],
    [issue({ linkedPullRequests: [pr()], subIssues: [{ repository: FE, number: 9, state: "open", stateReason: null }] }), "required-sub-issue-incomplete"],
    [issue({ linkedPullRequests: [pr()], linkedBranchCount: 1 }), "development-branch-pending"],
    [issue({ linkedPullRequests: [], linkedPullRequestTotalCount: 0 }), "missing-development"],
    [issue({ linkedPullRequests: [pr()], linkedPullRequestTotalCount: 2 }), "ambiguous-development"],
    [issue({ linkedPullRequests: [pr({ headRepository: "evil/fork" })] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [pr({ baseRefName: "dev" })] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [pr({ mergedAt: null, mergeCommitSha: null })] }), "implementation-not-merged"],
    // a close before the merge, reopened after it (.github#334: a close after the merge is covered below)
    [issue({ linkedPullRequests: [pr()], scopeHistory: { readable: true, closedAt: ["2026-09-30T10:00:00Z"], reopenedAt: ["2026-10-04T10:00:00Z"], renamedAt: [], bodyRevisions: [] } }),
      "scope-changed-after-implementation"],
  ];
  for (const [candidate, code] of cases) {
    const decision = await evaluateIssueForDeploymentReceiptCompletion(candidate, receiptContext());
    assert.equal(decision.code, code);
    assert.equal(decision.evidence, undefined, code);
  }
  const diverged = await evaluateIssueForDeploymentReceiptCompletion(issue({ linkedPullRequests: [pr()] }), receiptContext({ containsCommit: contains(false) }));
  assert.equal(diverged.code, "integration-history-diverged");
  assert.equal(receiptReads, 0, "no receipt is consulted before every shared gate passed");
  await assert.rejects(() => evaluateIssueForDeploymentReceiptCompletion(issue(), context({ repository: FE })), /findReceipt/u);
});

test("deployment-receipt: a reopen undoing a close after every merge is ignored only when that close came before production (.github#334)", async () => {
  const receiptAt = (statusCreatedAt, deploymentId = 900, sha = RECEIPT_SHA) => ({
    deploymentId, sha, environment: "Production", creator: "platform[bot]", createdAt: statusCreatedAt,
    statusId: deploymentId * 10, statusState: "success", statusCreatedAt,
  });
  // newest receipt (a later Promote) is what findReceipt returns; production time comes from the earliest one
  const newest = receiptAt("2026-10-20T10:00:00Z", 901, OLD_RECEIPT_SHA);
  const earliestAt = "2026-10-08T10:01:00Z";
  let earliestReads = 0;
  const receiptContext = (overrides = {}) => context({
    repository: FE,
    findReceipt: async () => newest,
    findEarliestReceipt: async () => { earliestReads += 1; return { receipt: receiptAt(earliestAt), complete: true }; },
    ...overrides,
  });
  const pr = linkedPr({ repository: FE, headRepository: FE });
  const history = (overrides) => ({ readable: true, closedAt: [], reopenedAt: [], renamedAt: [], bodyRevisions: [], ...overrides });
  const evaluate = (scopeHistory, overrides) => evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], scopeHistory }), receiptContext(overrides));

  // merged 2026-10-01T10:00:00Z, closed by hand after the merge and before production, reopened (release QA) -> closes,
  // although the newest receipt (2026-10-20) is newer than the reopen: the earliest receipt decides
  const humanEarly = history({ closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-09T10:00:00Z"] });
  const completed = await evaluate(humanEarly);
  assert.equal(completed.action, "close-completed");
  assert.equal(completed.code, "production-receipt-complete");
  assert.match(completed.detail, /PR #10 \(1111111\) is in production receipt deployment 901/u);
  assert.equal(earliestReads, 1);
  // the same Issue under integration-merge still blocks: every reopen after the last merge counts there
  const strict = await evaluateIssueForIntegrationCompletion(issue({ linkedPullRequests: [pr], scopeHistory: humanEarly }), context({ repository: FE }));
  assert.equal(strict.code, "scope-changed-after-implementation");
  assert.match(strict.detail, /reopened at 2026-10-09T10:00:00Z/u);

  // keyword close at the merge (same second), reopened -> treated like a human early close: closes
  assert.equal((await evaluate(history({ closedAt: ["2026-10-01T10:00:00Z"], reopenedAt: ["2026-10-02T09:00:00Z"] }))).code,
    "production-receipt-complete");

  // engine-style close after the receipt, then a reopen ("not done") -> counts
  const engineClose = await evaluate(history({ closedAt: ["2026-10-08T11:00:00Z"], reopenedAt: ["2026-10-09T09:00:00Z"] }));
  assert.equal(engineClose.code, "scope-changed-after-implementation");
  assert.match(engineClose.detail, /reopened at 2026-10-09T09:00:00Z after a close at 2026-10-08T11:00:00Z; the close they undo came at or after production \(2026-10-08T10:01:00Z\)/u);
  assert.equal(engineClose.evidence, undefined);
  // a close exactly at production time counts too
  assert.equal((await evaluate(history({ closedAt: [earliestAt], reopenedAt: ["2026-10-09T09:00:00Z"] }))).code,
    "scope-changed-after-implementation");
  // an early close, reopen, then an engine close and a second reopen -> the second reopen counts
  assert.equal((await evaluate(history({
    closedAt: ["2026-10-02T10:00:00Z", "2026-10-08T11:00:00Z"], reopenedAt: ["2026-10-03T10:00:00Z", "2026-10-09T09:00:00Z"],
  }))).code, "scope-changed-after-implementation");

  // production time unknown -> counts: no findEarliestReceipt (workflow-run), a cut-off window, no containing receipt
  for (const overrides of [
    { findEarliestReceipt: undefined },
    { findEarliestReceipt: async () => ({ receipt: receiptAt(earliestAt), complete: false }) },
    { findEarliestReceipt: async () => ({ receipt: null, complete: true }) },
  ]) {
    const unknown = await evaluate(humanEarly, overrides);
    assert.equal(unknown.code, "scope-changed-after-implementation");
    assert.match(unknown.detail, /reopened at 2026-10-09T10:00:00Z after a close at 2026-10-02T10:00:00Z; the time the merges reached production is unknown/u);
  }

  // no ignored reopen -> the earliest receipt is never looked up
  earliestReads = 0;
  assert.equal((await evaluate(history({}))).code, "production-receipt-complete");
  assert.equal(earliestReads, 0);

  // a close before the merge, reopened after it (a merge between close and reopen) -> counts without any receipt lookup
  const closedBeforeMerge = await evaluate(history({ closedAt: ["2026-09-30T10:00:00Z"], reopenedAt: ["2026-10-04T10:00:00Z"] }));
  assert.equal(closedBeforeMerge.code, "scope-changed-after-implementation");
  assert.match(closedBeforeMerge.detail, /reopened at 2026-10-04T10:00:00Z/u);
  assert.equal(earliestReads, 0);
  // two PRs: closed after the first merge, the second merged before the reopen -> counts
  const twoPrs = await evaluateIssueForDeploymentReceiptCompletion(issue({
    linkedPullRequests: [pr, linkedPr({ number: 11, mergedAt: "2026-10-03T10:00:00Z", mergeCommitSha: MERGE_2, repository: FE, headRepository: FE })],
    scopeHistory: history({ closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-04T10:00:00Z"] }),
  }), receiptContext());
  assert.equal(twoPrs.code, "scope-changed-after-implementation");

  // a title rename after the merge still blocks, even next to an ignored reopen
  const renamed = await evaluate(history({ closedAt: ["2026-10-02T10:00:00Z"], reopenedAt: ["2026-10-04T10:00:00Z"], renamedAt: ["2026-10-05T10:00:00Z"] }));
  assert.equal(renamed.code, "scope-changed-after-implementation");
  assert.match(renamed.detail, /title changed at 2026-10-05T10:00:00Z/u);
  assert.doesNotMatch(renamed.detail, /reopened at/u);

  // a real body text edit after the merge still blocks
  const edited = await evaluateIssueForDeploymentReceiptCompletion(issue({
    linkedPullRequests: [pr],
    lastEditedAt: "2026-10-03T10:00:00Z",
    scopeHistory: history({
      bodyRevisions: [
        { editedAt: "2026-09-01T10:00:00Z", body: "## Problem\nold" },
        { editedAt: "2026-10-03T10:00:00Z", body: "## Problem\nnew scope" },
      ],
    }),
  }), receiptContext());
  assert.equal(edited.code, "scope-changed-after-implementation");
  assert.match(edited.detail, /text edited at 2026-10-03T10:00:00Z/u);
});

const reopenTimeline = (closedAt, reopenedAt) => ({
  totalCount: 2,
  nodes: [{ __typename: "ClosedEvent", createdAt: closedAt }, { __typename: "ReopenedEvent", createdAt: reopenedAt }],
});

test("deployment-receipt sweep: the earliest valid receipt containing the merge is production time, not the newest (.github#334)", async () => {
  const NEW_SHA = "5555555555555555555555555555555555555555";
  const twoReceipts = (closedAt, reopenedAt, options = {}) => receiptClient({
    nodes: [{ ...receiptNode(), timelineItems: reopenTimeline(closedAt, reopenedAt) }],
    // newest first: a later Promote (901, status 2026-10-20) and the first receipt with the merge (900, status 2026-10-08T10:01)
    deployments: [deployment({ id: 901, sha: NEW_SHA, createdAt: "2026-10-20T10:00:00Z" }), deployment()],
    deploymentStatuses: {
      901: [deploymentStatus({ id: 9010, createdAt: "2026-10-20T10:01:00Z" })],
      900: [deploymentStatus()],
    },
    ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, NEW_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA, MERGE + "..." + NEW_SHA],
    ...options,
  });
  // human close after the merge, before the first receipt; reopened after the later Promote -> closes
  const early = twoReceipts("2026-10-05T10:00:00Z", "2026-10-21T10:00:00Z");
  const [earlyResult] = (await receiptRun(early)).results;
  assert.equal(earlyResult.decision.code, "closed-completed");
  assert.match(earlyResult.decision.detail, /production receipt deployment 901/u);
  // engine-style close after the first receipt (before the later Promote), then a reopen -> stays open
  const engine = twoReceipts("2026-10-08T11:00:00Z", "2026-10-21T10:00:00Z");
  const [engineResult] = (await receiptRun(engine)).results;
  assert.equal(engineResult.decision.code, "scope-changed-after-implementation");
  // production time is the Deployment created_at of the earliest containing receipt (900), not a status time
  assert.match(engineResult.decision.detail, /production \(2026-10-08T10:00:00Z\)/u);
  assert.equal(mutations(engine).filter((entry) => entry.startsWith("PATCH ")).length, 0);
  // the Deployment window was cut off -> production time unknown -> stays open
  const cut = twoReceipts("2026-10-05T10:00:00Z", "2026-10-21T10:00:00Z", {
    deploymentPages: Array.from({ length: RECEIPT_MAX_PAGES }, (_, index) => (index === 0
      ? [deployment({ id: 901, sha: NEW_SHA, createdAt: "2026-10-20T10:00:00Z" }), deployment()]
        .concat(Array.from({ length: RECEIPT_PAGE_SIZE - 2 }, (_, n) => deployment({ id: 2000 + n, environment: "Preview" })))
      : Array.from({ length: RECEIPT_PAGE_SIZE }, (_, n) => deployment({ id: 3000 + index * 100 + n, environment: "Preview" })))),
  });
  const cutReceipt = await receiptRun(cut);
  assert.equal(cutReceipt.productionEvidence.truncated, true);
  assert.equal(cutReceipt.results[0].decision.code, "scope-changed-after-implementation");
  assert.match(cutReceipt.results[0].decision.detail, /production is unknown/u);
});

test("deployment-receipt: stale snapshot and Status are never inputs of the close", async () => {
  const stale = receiptClient({ issueUpdatedAt: "2026-10-07T10:00:01Z" });
  const [staleResult] = (await receiptRun(stale)).results;
  assert.equal(staleResult.decision.code, "stale-snapshot");
  assert.deepEqual(mutations(stale), []);

  // Backlog (or any Status) does not block the close; the open + Done repair stays the only Status write besides the writer
  const backlog = receiptClient({ deploymentStatuses: { 900: [deploymentStatus()] } });
  backlog.state.ITEM_1 = "Backlog";
  const receipt = await runCompletion(backlog, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
  assert.equal(receipt.results[0].decision.code, "closed-completed");
  assert.equal(backlog.state.ITEM_1, "Backlog");
  assert.ok(!backlog.log.includes("mutation SetCompletionAwaitingRelease"));

  const closed = receiptClient({ issueState: "closed" });
  const [closedResult] = (await receiptRun(closed)).results;
  assert.equal(closedResult.decision.code, "already-closed");
  assert.deepEqual(mutations(closed), [], "never reopens, never patches a closed Issue");
});

test("deployment-receipt: awaiting-production feeds the Awaiting release writer (Todo / In Progress only)", async () => {
  for (const from of ["Todo", "In Progress"]) {
    const client = receiptClient({ deployments: [], statuses: { ITEM_1: from } });
    const receipt = await runCompletion(client, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
    assert.equal(receipt.results[0].decision.code, "awaiting-production");
    assert.equal(client.state.ITEM_1, AWAITING_RELEASE_STATUS, from);
    assert.deepEqual(receipt.awaitingRelease, { enabled: true, updated: [1], skipped: 0, failed: [] });
    assert.match(receipt.results[0].decision.detail, new RegExp("Awaiting release: awaiting-release-set\\. Project Status " + from + " -> Awaiting release\\.", "u"));
    assert.deepEqual(mutations(client), ["mutation SetCompletionAwaitingRelease"]);
    assert.deepEqual(receipt.results[0].decision.evidence.pullRequests[0].receipt, null, "evidence survives the writer");
  }
  for (const status of ["Backlog", "Awaiting release"]) {
    const client = receiptClient({ deployments: [], statuses: { ITEM_1: status } });
    const receipt = await runCompletion(client, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
    assert.deepEqual(mutations(client), [], status);
    assert.equal(client.state.ITEM_1, status);
    assert.equal(receipt.awaitingRelease.updated.length, 0, status);
  }
  // an open Issue still showing derived Done: the existing repair (Done -> In Progress) runs first, then the writer
  const done = receiptClient({ deployments: [], statuses: { ITEM_1: "Done" } });
  await runCompletion(done, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
  assert.deepEqual(mutations(done), ["mutation SetFrontendCompletionStatus", "mutation SetCompletionAwaitingRelease"]);
  assert.equal(done.state.ITEM_1, AWAITING_RELEASE_STATUS);
  // writer off by default; a repository-local run cannot turn it on
  const off = receiptClient({ deployments: [], statuses: { ITEM_1: "Todo" } });
  const offReceipt = await runCompletion(off, { repository: FE, registry: await receiptRegistry() });
  assert.equal(offReceipt.awaitingRelease.enabled, false);
  assert.equal(off.state.ITEM_1, "Todo");
  await assert.rejects(() => receiptRun(receiptClient({ deployments: [] }), { awaitingRelease: true }),
    (error) => error.code === "AWAITING_RELEASE_NEEDS_PROJECT");
});

test("deployment-receipt: a partial last PR keeps the Issue open and its Status; a later full PR in production closes it (#473)", async () => {
  const partial = receiptPrNode(101, MERGE, { body: "Issue scope: partial" });
  for (const deployments of [[], [deployment()]]) {
    const client = receiptClient({ nodes: [receiptNode({ pullRequests: [partial] })], deployments, statuses: { ITEM_1: "In Progress" } });
    const receipt = await runCompletion(client, { repository: FE, registry: await receiptRegistry(), awaitingRelease: true });
    assert.equal(receipt.results[0].decision.code, "issue-scope-partial");
    assert.deepEqual(mutations(client), []);
  }
  const later = receiptPrNode(102, MERGE_2, { mergedAt: "2026-10-03T10:00:00Z" });
  const nodes = [receiptNode({ pullRequests: [partial, later] })];
  const onMaster = [MERGE + "..." + HEAD, MERGE_2 + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA];
  const waiting = await receiptRun(receiptClient({ nodes, ancestry: onMaster }));
  assert.equal(waiting.results[0].decision.code, "awaiting-production");
  const released = await receiptRun(receiptClient({ nodes, ancestry: [...onMaster, MERGE_2 + "..." + RECEIPT_SHA] }));
  assert.equal(released.results[0].decision.code, "closed-completed");
});

test("deployment-receipt: the Awaiting release verifier re-asserts the master layout", async () => {
  const verify = deploymentReceiptAwaitingVerifier("master");
  const pr = (overrides = {}) => linkedPr({ repository: FE, headRepository: FE, ...overrides });
  assert.deepEqual(await verify(issue({ linkedPullRequests: [pr()] }), { repository: FE }), { eligible: true });
  for (const [candidate, code] of [
    [issue({ state: "CLOSED", linkedPullRequests: [pr()] }), "already-closed"],
    [issue({ linkedPullRequests: [pr()], linkedPullRequestTotalCount: 2 }), "ambiguous-development"],
    [issue({ linkedPullRequests: [], linkedPullRequestTotalCount: 0 }), "ambiguous-development"],
    [issue({ linkedPullRequests: [pr()], linkedBranchCount: 1 }), "development-branch-pending"],
    [issue({ linkedPullRequests: [pr({ headRepository: "evil/fork" })] }), "ambiguous-development"],
    [issue({ linkedPullRequests: [pr({ mergedAt: null })] }), "implementation-not-merged"],
    [issue({ linkedPullRequests: [pr({ baseRefName: "dev" })] }), "ambiguous-development"],
  ]) {
    const verdict = await verify(candidate, { repository: FE });
    assert.equal(verdict.eligible, false, code);
    assert.equal(verdict.code, code);
  }
});

test("deployment-receipt: a record without productionEvidence is refused before any read", async () => {
  const registry = await receiptRegistry();
  const forged = {
    ...registry,
    repositories: registry.repositories.map((profile) => {
      if (profile.repository !== FE) return profile;
      const { productionEvidence, ...rest } = profile;
      return rest;
    }),
  };
  const client = receiptClient();
  await assert.rejects(() => runCompletion(client, { repository: FE, registry: forged, reconcileProjectStatus: false }),
    (error) => error instanceof CompletionBlocked && error.code === "PRODUCTION_EVIDENCE_UNDECLARED");
  assert.deepEqual(client.log, []);
  assert.equal(createReceiptResolver.length, 1);
  assert.throws(() => createReceiptResolver({ deployments: [], readStatuses: null, containsCommit: null }), /callbacks are required/u);
});

// ---- deployment-receipt with verifier workflow-run (chipin-backend#184) ----

const BE = "ChipIn-one/chipin-backend";
const BE_RUN = 5000;
// the develop commit the Deploy Production run was dispatched on (its head_sha)
const RUN_HEAD = "4444444444444444444444444444444444444444";
const BE_RUN_URL = (id) => "https://github.com/ChipIn-one/chipin-backend/actions/runs/" + id;
const BE_EVIDENCE_LINE = "    productionEvidence: { environment: production-receipt, creator: \"github-actions[bot]\", task: \"deploy:image-receipt\","
  + " verifier: workflow-run, workflow: .github/workflows/deploy-production.yml, branch: develop, job: record-receipt }\n";

// The live backend record is switched (chipin-backend#184): completion deployment-receipt with the workflow-run verifier.
const BE_STRATEGY_LINE = /^    completion: deployment-receipt +# #156;[^\n]*\n/mu;
const BE_CAPABILITY = /(prMetadata: required, relationships: required, )completion: automatic(, dependabot: required, agentRouting: required \})/u;
async function backendReceiptRegistry() {
  const live = await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8");
  assert.match(live, BE_STRATEGY_LINE, "the live backend record is completion: deployment-receipt");
  assert.ok(live.includes(BE_EVIDENCE_LINE), "the live backend record declares the workflow-run productionEvidence");
  assert.match(live, BE_CAPABILITY);
  // productionEvidence replaced release.productionSource (conformance, .github#254): only one is allowed
  assert.doesNotMatch(live, /^      productionSource: /mu);
  return loadRegistry({ text: live });
}

// Fixture: the backend record as it was before the switch (completion manual, release.productionSource), so the
// refusal of a manual record stays covered after the live switch.
async function backendManualRegistry() {
  const live = await readFile(new URL("../workflow-registry.yaml", import.meta.url), "utf8");
  assert.match(live, BE_STRATEGY_LINE);
  assert.ok(live.includes(BE_EVIDENCE_LINE));
  assert.match(live, BE_CAPABILITY);
  const tagPrefix = /^      tagPrefix: v +# production SHA for conformance[^\n]*\n/mu;
  assert.match(live, tagPrefix);
  return loadRegistry({
    text: live.replace(BE_STRATEGY_LINE, "    completion: manual\n").replace(BE_EVIDENCE_LINE, "")
      .replace(BE_CAPABILITY, "$1completion: manual$2")
      .replace(tagPrefix, "      tagPrefix: v\n      productionSource: { environment: production-receipt, creator: \"github-actions[bot]\", task: \"deploy:image-receipt\" }\n"),
  });
}

function beDeployment({
  id = 700, sha = RECEIPT_SHA, runId = BE_RUN, createdAt = "2026-10-08T10:05:00Z", task = "deploy:image-receipt",
  environment = "production-receipt", creator = "github-actions[bot]", payload,
} = {}) {
  return {
    id, sha, ref: sha, task, environment, creator: { login: creator }, created_at: createdAt,
    payload: payload ?? { image: "olegbal/chipin-backend:" + sha, run_id: runId },
  };
}
function beStatus({ id = 7000, runId = BE_RUN, createdAt = "2026-10-08T10:05:01Z", logUrl, ...rest } = {}) {
  return {
    id, state: "success", creator: { login: "github-actions[bot]" }, created_at: createdAt, environment: "production-receipt",
    log_url: logUrl ?? BE_RUN_URL(runId), ...rest,
  };
}
function beRun({ id = BE_RUN, ...overrides } = {}) {
  return {
    id, path: ".github/workflows/deploy-production.yml", event: "workflow_dispatch", head_branch: "develop",
    status: "completed", conclusion: "success", head_sha: RUN_HEAD, run_number: id - 4900, run_attempt: 1,
    created_at: "2026-10-08T10:00:00Z", run_started_at: "2026-10-08T10:00:00Z", updated_at: "2026-10-08T10:06:00Z",
    html_url: BE_RUN_URL(id), repository: { full_name: BE }, head_repository: { full_name: BE }, ...overrides,
  };
}
function beJobs({ runId = BE_RUN, receiptJob = {} } = {}) {
  const jobs = [
    { id: runId * 10 + 1, name: "deploy / deploy", conclusion: "success", started_at: "2026-10-08T10:00:10Z",
      completed_at: "2026-10-08T10:04:40Z" },
    { id: runId * 10 + 2, name: "record-receipt", conclusion: "success", started_at: "2026-10-08T10:04:50Z",
      completed_at: "2026-10-08T10:05:10Z", ...receiptJob },
  ];
  return { total_count: jobs.length, jobs };
}
const receiptNotice = (deploymentId, sha) => "Production receipt: deployment " + deploymentId + " for " + sha;
// The github-script source echoed by the runner: continuation lines carry no timestamp and never count as notices.
const ECHOED_RECEIPT_SCRIPT = [
  "2026-10-08T10:05:00.1000000Z ##[group]Run actions/github-script@v7",
  "2026-10-08T10:05:00.1000001Z with:",
  "2026-10-08T10:05:00.1000002Z   script: const deployment = await github.rest.repos.createDeployment({",
  "  environment: 'production-receipt',",
  "});",
  "core.notice(`Production receipt: deployment ${deployment.id} for ${sha}`);",
  "await core.summary.addRaw(`Production receipt: deployment ${deployment.id}, image sha ${sha}`).write();",
  "",
  "2026-10-08T10:05:00.1000003Z ##[endgroup]",
];
/** A record-receipt-like job log: BOM, setup lines, the echoed script, then one timestamped `##[notice]` per message. */
function jobLog(messages = [], { eol = "\n", bom = true } = {}) {
  const lines = [
    "2026-10-08T10:04:51.0000000Z Current runner version: '2.329.0'",
    "2026-10-08T10:04:51.0000001Z ##[group]Operating System",
    "2026-10-08T10:04:51.0000002Z Ubuntu",
    "2026-10-08T10:04:51.0000003Z ##[endgroup]",
    ...ECHOED_RECEIPT_SCRIPT,
    ...messages.map((message, index) => "2026-10-08T10:05:02.319415" + index + "Z ##[notice]" + message),
    "2026-10-08T10:05:03.0000000Z Cleaning up orphan processes",
  ];
  return (bom ? "\uFEFF" : "") + lines.join(eol) + eol;
}

function bePrNode(number, mergeCommit = MERGE) {
  return {
    number, url: "https://github.com/" + BE + "/pull/" + number, state: "MERGED",
    mergedAt: "2026-10-01T10:00:00Z", baseRefName: "develop", headRefName: "feat/x-" + number,
    headRefOid: "2222222222222222222222222222222222222222",
    repository: { nameWithOwner: BE }, headRepository: { nameWithOwner: BE }, mergeCommit: { oid: mergeCommit }, body: "",
  };
}
function beNode({ number = 1, pullRequests = [bePrNode(101)] } = {}) {
  return candidateNode({
    number, url: "https://github.com/" + BE + "/issues/" + number,
    closedByPullRequestsReferences: { totalCount: pullRequests.length, nodes: pullRequests },
  });
}

/**
 * Fake chipin-backend: develop head HEAD; `ancestry` lists "base...head" pairs answered `ahead`. `statuses`, `runs`,
 * `jobs` and `jobLogs` map ids to answers (missing = 404, an Error is thrown); a job log given as a list of notice
 * messages is rendered with jobLog, a string is served as is.
 */
function beClient({
  nodes = [beNode()],
  deployments = [beDeployment()],
  statuses = { 700: [beStatus()] },
  runs = { [BE_RUN]: beRun() },
  jobs = { [BE_RUN]: beJobs() },
  jobLogs = { [BE_RUN * 10 + 1]: [], [BE_RUN * 10 + 2]: [receiptNotice(700, RECEIPT_SHA)] },
  ancestry = [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, RUN_HEAD + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
  compareErrors = {},
  newestRuns,
} = {}) {
  const log = [];
  // default: every run of the fixture (any branch, event, status), newest first (what GitHub lists for the workflow)
  const listedRuns = newestRuns ?? Object.values(runs)
    .filter((run) => !(run instanceof Error) && run.path === ".github/workflows/deploy-production.yml")
    .sort((left, right) => right.run_number - left.run_number);
  const answer = (table, key, path) => {
    const value = table[key];
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error("GET " + path + " -> 404: Not Found");
    return value;
  };
  return {
    log,
    graphql: async (query) => {
      if (!query.includes("query FrontendCompletionCandidates")) throw new Error("unexpected GraphQL: " + query.split("\n")[0]);
      return { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
    },
    listAll: async (path) => {
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("unexpected list path: " + path);
    },
    requestText: async (path) => {
      log.push("GET " + path);
      assert.ok(path.startsWith("/repos/" + BE + "/"), "only the backend repository is read: " + path);
      const match = /\/actions\/jobs\/(\d+)\/logs$/u.exec(path);
      if (!match) throw new Error("unexpected text request: " + path);
      const value = answer(jobLogs, match[1], path);
      return Array.isArray(value) ? jobLog(value) : value;
    },
    request: async (path, options = {}) => {
      log.push((options.method ?? "GET") + " " + path);
      assert.ok(path.startsWith("/repos/" + BE + "/"), "only the backend repository is read: " + path);
      if (path.endsWith("/commits/heads/develop")) return { sha: HEAD };
      let match = /\/deployments\?environment=([^&]+)&per_page=(\d+)&page=(\d+)$/u.exec(path);
      if (match) {
        assert.equal(decodeURIComponent(match[1]), "production-receipt");
        return deployments.slice((Number(match[3]) - 1) * Number(match[2]), Number(match[3]) * Number(match[2]));
      }
      if ((match = /\/deployments\/(\d+)\/statuses\?per_page=100$/u.exec(path))) return answer(statuses, match[1], path);
      if ((match = /\/actions\/runs\/(\d+)$/u.exec(path))) return answer(runs, match[1], path);
      if (path.endsWith("/actions/workflows/deploy-production.yml/runs?per_page=100")) {
        if (listedRuns instanceof Error) throw listedRuns;
        return { total_count: listedRuns.length, workflow_runs: listedRuns };
      }
      if ((match = /\/actions\/runs\/(\d+)\/jobs\?filter=all&per_page=100$/u.exec(path))) return answer(jobs, match[1], path);
      if ((match = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/u.exec(path))) {
        if (compareErrors[match[1] + "..." + match[2]]) throw new Error(compareErrors[match[1] + "..." + match[2]]);
        return ancestry.includes(match[1] + "..." + match[2])
          ? { status: "ahead", merge_base_commit: { sha: match[1] } }
          : { status: "diverged", merge_base_commit: { sha: "ffffffffffffffffffffffffffffffffffffffff" } };
      }
      if (/\/issues\/\d+$/u.test(path) && (options.method ?? "GET") === "GET") {
        return { state: "open", updated_at: "2026-10-07T10:00:00Z", sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 } };
      }
      if (/\/issues\/\d+$/u.test(path) && options.method === "PATCH") {
        assert.deepEqual(options.body, { state: "closed", state_reason: "completed" });
        return { state: "closed", state_reason: "completed" };
      }
      throw new Error("unexpected request: " + path);
    },
  };
}
const beRunCompletion = async (client) => runCompletion(client, {
  repository: BE, registry: await backendReceiptRegistry(), reconcileProjectStatus: false,
});
const closes = (client) => client.log.filter((entry) => entry.startsWith("PATCH "));

test("backend workflow-run: a reopen after a post-merge close always counts (only the newest receipt is trusted, .github#334)", async () => {
  const client = beClient({ nodes: [{ ...beNode(), timelineItems: reopenTimeline("2026-10-02T10:00:00Z", "2026-10-09T10:00:00Z") }] });
  const [result] = (await beRunCompletion(client)).results;
  assert.equal(result.decision.code, "scope-changed-after-implementation");
  assert.match(result.decision.detail, /the time the merges reached production is unknown/u);
  assert.equal(closes(client).length, 0);
});

test("backend: the live record is switched and validates with the workflow-run verifier; the manual record is refused", async () => {
  const live = loadRegistry().repositories.find((profile) => profile.repository === BE);
  assert.equal(live.completion, "deployment-receipt");
  assert.equal(live.capabilities.completion, "automatic");
  assert.equal(Object.hasOwn(live.release, "productionSource"), false);
  const manual = (await backendManualRegistry()).repositories.find((profile) => profile.repository === BE);
  assert.equal(manual.completion, "manual");
  assert.equal(manual.capabilities.completion, "manual");
  assert.equal(Object.hasOwn(manual, "productionEvidence"), false);
  const manualRegistry = await backendManualRegistry();
  await assert.rejects(() => runCompletion(beClient(), { repository: BE, registry: manualRegistry, reconcileProjectStatus: false }),
    (error) => error instanceof CompletionBlocked && error.code === "COMPLETION_NOT_AUTOMATIC");
  const switched = (await backendReceiptRegistry()).repositories.find((profile) => profile.repository === BE);
  assert.deepEqual(switched, live);
  assert.equal(switched.completion, "deployment-receipt");
  assert.deepEqual(switched.productionEvidence, {
    environment: "production-receipt", creator: "github-actions[bot]", task: "deploy:image-receipt", verifier: "workflow-run",
    workflow: ".github/workflows/deploy-production.yml", branch: "develop", job: "record-receipt",
  });
});

test("backend: a receipt proven by its Deploy Production run closes the Issue with explicit evidence", async () => {
  const client = beClient();
  const receipt = await beRunCompletion(client);
  const [result] = receipt.results;
  assert.equal(result.decision.action, "closed");
  assert.equal(result.decision.code, "closed-completed");
  assert.match(result.decision.detail, /PR #101 \(1111111\) is in production receipt deployment 700 \(production-receipt, github-actions\[bot\], sha ccccccc, status 7000 success/u);
  assert.deepEqual(result.decision.evidence.pullRequests[0].receipt, {
    deploymentId: 700, sha: RECEIPT_SHA, environment: "production-receipt", creator: "github-actions[bot]",
    createdAt: "2026-10-08T10:05:00Z", statusId: 7000, statusState: "success", statusCreatedAt: "2026-10-08T10:05:01Z",
    runId: String(BE_RUN), jobId: BE_RUN * 10 + 2,
  });
  assert.equal(closes(client).length, 1);
  assert.equal(receipt.productionEvidence.verifier, "workflow-run");
  assert.equal(receipt.productionEvidence.job, "record-receipt");
  assert.deepEqual(receipt.productionEvidence.checked.map((row) => [row.deploymentId, row.valid, row.reason]), [[700, true, null]]);
  assert.match(formatCompletionSummary(receipt),
    /valid receipts: 700 \(ccccccc, status 7000\); verifier workflow-run \(\.github\/workflows\/deploy-production\.yml on develop, job record-receipt\), only the latest receipt counts/u);
  for (const read of ["/actions/runs/5000", "/actions/runs/5000/jobs?filter=all&per_page=100", "/actions/jobs/50002/logs"]) {
    assert.ok(client.log.includes("GET /repos/" + BE + read), read);
  }
  // a payload run_id given as a decimal string (API echo of a string payload field) is accepted as well
  const stringRunId = beClient({ deployments: [beDeployment({ payload: { run_id: String(BE_RUN) } })] });
  assert.equal((await beRunCompletion(stringRunId)).results[0].decision.code, "closed-completed");
});

const untrusted = async (label, options, reason) => {
  const client = beClient(options);
  const receipt = await beRunCompletion(client);
  const [result] = receipt.results;
  assert.equal(result.decision.action, "leave-open", label);
  assert.equal(result.decision.code, "production-evidence-untrusted", label);
  assert.match(result.decision.detail, new RegExp("is not trusted: " + reason + "\\. Older receipts are not used\\.", "u"), label);
  assert.deepEqual(closes(client), [], label);
  return { client, receipt };
};

test("backend: a forged receipt (branch workflow, wrong path, event, conclusion, repository, missing run) never closes", async () => {
  for (const [label, run, reason] of [
    ["workflow from a feature branch", beRun({ head_branch: "feat/forge" }), "run-branch-mismatch"],
    ["another workflow file", beRun({ path: ".github/workflows/forge.yml" }), "run-workflow-mismatch"],
    ["dynamic path", beRun({ path: "dynamic/pages/pages-build-deployment" }), "run-workflow-mismatch"],
    ["push event", beRun({ event: "push" }), "run-event-mismatch"],
    ["pull_request event", beRun({ event: "pull_request" }), "run-event-mismatch"],
    ["failed run", beRun({ conclusion: "failure" }), "run-conclusion-failure"],
    ["cancelled run", beRun({ conclusion: "cancelled" }), "run-conclusion-cancelled"],
    ["run still in progress", beRun({ status: "in_progress", conclusion: null }), "run-conclusion-in_progress"],
    ["run of another repository", beRun({ repository: { full_name: "ChipIn-one/chipin-frontend" } }), "run-repository-mismatch"],
    ["fork head", beRun({ head_repository: { full_name: "evil/chipin-backend" } }), "run-repository-mismatch"],
    ["run id answered for another run", beRun({ id: 4999 }), "run-id-mismatch"],
    ["receipt created before the run", beRun({ created_at: "2026-10-08T10:05:30Z" }), "outside-run-window"],
    ["receipt created after the run", beRun({ updated_at: "2026-10-08T10:04:00Z" }), "outside-run-window"],
  ]) {
    await untrusted(label, { runs: { [BE_RUN]: run } }, reason);
  }
  await untrusted("run gone", { runs: {} }, "run-not-found");
  await untrusted("no run_id", { deployments: [beDeployment({ payload: { image: "x" } })] }, "run-id-unreadable");
  await untrusted("run_id not an integer", { deployments: [beDeployment({ runId: "5000; rm" })] }, "run-id-unreadable");
  await untrusted("string payload", { deployments: [beDeployment({ payload: "run 5000" })] }, "run-id-unreadable");
});

test("backend: a run on a tag named develop (head_branch develop, head_sha off develop) never closes", async () => {
  const offDevelop = [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA];
  const { client } = await untrusted("tag named develop", { ancestry: offDevelop }, "run-head-not-on-integration-branch");
  assert.ok(client.log.includes("GET /repos/" + BE + "/compare/" + RUN_HEAD + "..." + HEAD), "head_sha is compared with the develop head");
  assert.ok(!client.log.some((entry) => entry.includes("/jobs?")), "no job read for a run off develop");
  await untrusted("head commit gone", { compareErrors: { [RUN_HEAD + "..." + HEAD]: "GET /compare -> 404: No commit found" } },
    "run-head-not-on-integration-branch");
  await untrusted("no head_sha", { runs: { [BE_RUN]: beRun({ head_sha: "develop" }) } }, "run-head-unreadable");
  // any other compare error is unreadable, not untrusted
  const flaky = beClient({ compareErrors: { [RUN_HEAD + "..." + HEAD]: "GET /compare -> 502: Bad Gateway" } });
  assert.equal((await beRunCompletion(flaky)).results[0].decision.code, "production-evidence-unreadable");
  assert.deepEqual(closes(flaky), []);
});

test("backend: the develop head is read as refs/heads/develop, so a tag named develop cannot move it", async () => {
  // a tag `develop` at MERGE (which contains the attacker's run head RUN_HEAD) would answer the short ref /commits/develop;
  // the real develop head HEAD does not contain RUN_HEAD, so the run is rejected
  const client = beClient({ ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA, RUN_HEAD + "..." + MERGE] });
  const base = client.request;
  client.request = async (path, options) => (path.endsWith("/commits/develop") ? { sha: MERGE } : base(path, options));
  const { results } = await beRunCompletion(client);
  assert.equal(results[0].decision.code, "production-evidence-untrusted");
  assert.match(results[0].decision.detail, /run-head-not-on-integration-branch/u);
  assert.ok(client.log.includes("GET /repos/" + BE + "/commits/heads/develop"));
  assert.ok(!client.log.includes("GET /repos/" + BE + "/commits/develop"));
});

test("backend: the cited run must be the newest successful deploy (deleted newer receipt, re-run of an old receipt job)", async () => {
  // R1 (5000) deployed RECEIPT_SHA, R2 (5001) rolled back to OLD_RECEIPT_SHA; a writer marked R2's receipt inactive and
  // deleted it, so R1's receipt 700 is the newest left in the window
  const r2 = beRun({ id: 5001, head_sha: RUN_HEAD, created_at: "2026-10-09T10:00:00Z", updated_at: "2026-10-09T10:06:00Z" });
  const { client } = await untrusted("rollback receipt deleted", { runs: { [BE_RUN]: beRun(), 5001: r2 } }, "run-not-newest-deploy");
  assert.ok(client.log.some((entry) => entry.includes("/actions/workflows/deploy-production.yml/runs?")));
  assert.ok(!client.log.some((entry) => entry.includes("/jobs?")), "no job read for an outdated run");

  // a re-run of R1's record-receipt after R2 writes a fresh receipt 703 citing R1 (R1's first receipt was deleted)
  const rerun = beDeployment({ id: 703, createdAt: "2026-10-10T09:00:00Z" });
  await untrusted("re-run of an old receipt job", {
    deployments: [rerun],
    statuses: { 703: [beStatus({ id: 7030, createdAt: "2026-10-10T09:00:01Z" })] },
    runs: { [BE_RUN]: beRun({ updated_at: "2026-10-10T09:01:00Z" }), 5001: r2 },
  }, "run-not-newest-deploy");

  // any newer dispatch run counts, whatever its status, even one listed without a receipt (fail closed)
  await untrusted("newer run without receipt", { newestRuns: [beRun({ id: 5009 }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer failed run (deployed, record-receipt failed)",
    { newestRuns: [beRun({ id: 5009, conclusion: "failure" }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer run whose latest attempt was cancelled",
    { newestRuns: [beRun({ id: 5009, conclusion: "cancelled", run_attempt: 2 }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer run in progress",
    { newestRuns: [beRun({ id: 5009, status: "in_progress", conclusion: null }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer run on another branch",
    { newestRuns: [beRun({ id: 5009, head_branch: "feat/x" }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer push-event run", { newestRuns: [beRun({ id: 5009, event: "push" }), beRun()] }, "run-not-newest-deploy");
  await untrusted("newer queued run", { newestRuns: [beRun({ id: 5009, status: "queued", conclusion: null })] }, "run-not-newest-deploy");
  // the cited run itself, older runs and an empty list are fine
  assert.equal((await beRunCompletion(beClient({ newestRuns: [beRun(), beRun({ id: 4990 })] }))).results[0].decision.code, "closed-completed");
  assert.equal((await beRunCompletion(beClient({ newestRuns: [] }))).results[0].decision.code, "closed-completed");
  await untrusted("no run_number", { runs: { [BE_RUN]: beRun({ run_number: null }) } }, "run-number-unreadable");
  // an unreadable list is unreadable, not untrusted
  for (const newestRuns of [new Error("GET runs -> 403: Resource not accessible"), new Error("GET runs -> 404: Not Found"), [{ run_number: "x" }],
    [beRun(), beRun({ id: 4990, run_attempt: null })], [beRun(), beRun({ id: 4990, run_attempt: 0 })],
    [beRun(), beRun({ id: 4990, run_attempt: "2" })], [beRun({ id: 5009, run_attempt: null }), beRun()]]) {
    const flaky = beClient({ newestRuns });
    assert.equal((await beRunCompletion(flaky)).results[0].decision.code, "production-evidence-unreadable");
    assert.deepEqual(closes(flaky), []);
  }
  // a response that is not a run list is unreadable as well
  for (const body of [{}, { workflow_runs: null }, { workflow_runs: {} }, null]) {
    const flaky = beClient();
    const base = flaky.request;
    flaky.request = async (path, options) => (path.includes("/actions/workflows/") ? body : base(path, options));
    assert.equal((await beRunCompletion(flaky)).results[0].decision.code, "production-evidence-unreadable");
    assert.deepEqual(closes(flaky), []);
  }
});

test("backend: a re-run of an older deploy run after the cited run keeps Issues open (rerun-after-receipt)", async () => {
  // cited run 5000 is created at 10:00:00 and writes receipt 700 at 10:05:00; run 4990 is older (lower run_number)
  const older = (overrides) => beRun({ id: 4990, created_at: "2026-10-01T10:00:00Z", ...overrides });
  const code = async (newestRuns) => (await beRunCompletion(beClient({ newestRuns }))).results[0].decision.code;
  // re-run of the older run after the receipt (it may have redeployed an older image, run_number unchanged)
  await untrusted("older run re-run after the receipt", { newestRuns: [beRun(), older({
    run_attempt: 2, run_started_at: "2026-10-09T10:00:00Z", updated_at: "2026-10-09T10:06:00Z" })] }, "rerun-after-receipt");
  // a re-run that ended between the cited run's start and its receipt (overlap without a concurrency group)
  await untrusted("older run re-run overlapping the cited run", { newestRuns: [beRun(), older({
    run_attempt: 3, conclusion: "failure", run_started_at: "2026-10-08T09:59:00Z", updated_at: "2026-10-08T10:04:00Z" })] },
  "rerun-after-receipt");
  // any other run not completed, re-run or first attempt (queued, in progress), fails closed
  for (const attempt of [1, 2]) {
    await untrusted("older run still in progress (attempt " + attempt + ")", { newestRuns: [beRun(), older({
      run_attempt: attempt, status: "in_progress", conclusion: null, updated_at: "2026-10-01T10:04:30Z" })] }, "rerun-after-receipt");
  }
  // an unreadable updated_at of a re-run fails closed
  for (const updated_at of [null, "soon"]) {
    await untrusted("older re-run with unreadable updated_at", { newestRuns: [beRun(), older({ run_attempt: 2, updated_at })] }, "rerun-after-receipt");
  }
  // one blocking re-run among several fine ones blocks
  await untrusted("one bad re-run of several", { newestRuns: [beRun(),
    older({ run_attempt: 2, updated_at: "2026-10-05T10:06:00Z" }),
    beRun({ id: 4980, run_attempt: 2, updated_at: "2026-10-08T10:01:00Z" })] }, "rerun-after-receipt");
  // a re-run completed before the cited run was created is fine, also exactly at that time
  assert.equal(await code([beRun(), older({ run_attempt: 2, run_started_at: "2026-10-05T10:00:00Z", updated_at: "2026-10-05T10:06:00Z" })]),
    "closed-completed");
  assert.equal(await code([beRun(), older({ run_attempt: 2, updated_at: "2026-10-08T10:00:00Z" })]), "closed-completed");
  // a completed first attempt of an older run is not a re-run, whatever its times (concurrency queues the next dispatch)
  assert.equal(await code([beRun(), older({ updated_at: "2026-10-08T10:01:00Z" })]), "closed-completed");
  // the cited run itself is not affected by this rule (its own re-runs are judged by the run window, the job evidence
  // and run-id-cited-twice)
  const citedRerun = beRun({ run_attempt: 2 });
  assert.equal((await beRunCompletion(beClient({ runs: { [BE_RUN]: citedRerun }, newestRuns: [citedRerun] }))).results[0].decision.code,
    "closed-completed");
  // a newer run is judged first: run-not-newest-deploy, whatever its run_attempt
  await untrusted("newer re-run", { newestRuns: [beRun({ id: 5009, run_attempt: 2 }), beRun()] }, "run-not-newest-deploy");
});

test("backend: an injected receipt notice next to the legitimate one makes the receipt ambiguous", async () => {
  await untrusted("legitimate + injected", {
    jobLogs: { [BE_RUN * 10 + 1]: [], [BE_RUN * 10 + 2]: [receiptNotice(700, RECEIPT_SHA), receiptNotice(700, RECEIPT_SHA)] },
  }, "receipt-job-output-ambiguous");
  await untrusted("legitimate + injected for another receipt", {
    jobLogs: { [BE_RUN * 10 + 1]: [], [BE_RUN * 10 + 2]: [receiptNotice(700, RECEIPT_SHA), receiptNotice(999, OLD_RECEIPT_SHA)] },
  }, "receipt-job-output-ambiguous");
});

test("backend: a full page of jobs cannot prove the receipt job (run-jobs-truncated)", async () => {
  const full = beJobs();
  const filler = Array.from({ length: 98 }, (_, index) => ({ ...full.jobs[0], id: 90000 + index, name: "matrix " + index }));
  await untrusted("100 jobs on the page", {
    jobs: { [BE_RUN]: { total_count: 100, jobs: [...filler, ...full.jobs] } },
  }, "run-jobs-truncated");
});

test("#287 backend: a verifier record with an environment list is refused before any read", async () => {
  const registry = await backendReceiptRegistry();
  for (const environment of [["production-receipt"], ["production-receipt", "Production"]]) {
    const forged = {
      ...registry,
      repositories: registry.repositories.map((profile) => (profile.repository === BE
        ? { ...profile, productionEvidence: { ...profile.productionEvidence, environment } } : profile)),
    };
    const client = beClient();
    await assert.rejects(() => runCompletion(client, { repository: BE, registry: forged, reconcileProjectStatus: false }),
      (error) => error instanceof CompletionBlocked && error.code === "PRODUCTION_EVIDENCE_UNDECLARED"
        && /verifier workflow-run needs a single productionEvidence\.environment name, not a list/u.test(error.message), JSON.stringify(environment));
    assert.deepEqual(client.log, []);
  }
});

test("backend: a verifier record without its workflow-run keys is refused before any read", async () => {
  const registry = await backendReceiptRegistry();
  for (const drop of ["task", "workflow", "branch", "job"]) {
    const forged = {
      ...registry,
      repositories: registry.repositories.map((profile) => {
        if (profile.repository !== BE) return profile;
        const { [drop]: _dropped, ...evidence } = profile.productionEvidence;
        return { ...profile, productionEvidence: evidence };
      }),
    };
    const client = beClient();
    await assert.rejects(() => runCompletion(client, { repository: BE, registry: forged, reconcileProjectStatus: false }),
      (error) => error instanceof CompletionBlocked && error.code === "PRODUCTION_EVIDENCE_UNDECLARED", drop);
    assert.deepEqual(client.log, [], drop);
  }
  const wrongVerifier = {
    ...registry,
    repositories: registry.repositories.map((profile) => (profile.repository === BE
      ? { ...profile, productionEvidence: { ...profile.productionEvidence, verifier: "signature" } } : profile)),
  };
  await assert.rejects(() => runCompletion(beClient(), { repository: BE, registry: wrongVerifier, reconcileProjectStatus: false }),
    (error) => error.code === "PRODUCTION_EVIDENCE_UNDECLARED");
});

test("backend: a run_id cited by more than one receipt rejects all of them", async () => {
  const twin = beDeployment({ id: 701, createdAt: "2026-10-08T10:05:05Z" });
  const { client } = await untrusted("cited twice", {
    deployments: [beDeployment(), twin],
    statuses: { 700: [beStatus()], 701: [beStatus({ id: 7001, createdAt: "2026-10-08T10:05:06Z" })] },
  }, "run-id-cited-twice");
  assert.ok(!client.log.some((entry) => entry.includes("/actions/runs/")), "no run read for a twice-cited run_id");
  assert.ok(!client.log.some((entry) => entry.includes("/deployments/700/statuses")), "the older twin is never used");
});

test("backend: the record-receipt job evidence must name exactly this deployment and SHA", async () => {
  const notices = (list) => ({ jobLogs: { [BE_RUN * 10 + 1]: [], [BE_RUN * 10 + 2]: list } });
  await untrusted("other deployment id", notices([receiptNotice(699, RECEIPT_SHA)]), "receipt-job-output-mismatch");
  await untrusted("other sha", notices([receiptNotice(700, OLD_RECEIPT_SHA)]), "receipt-job-output-mismatch");
  await untrusted("malformed notice", notices(["Production receipt: deployment 700 for ccc"]), "receipt-job-output-mismatch");
  await untrusted("no notice", notices(["Node.js 20 actions are deprecated"]), "receipt-job-output-missing");
  await untrusted("two notices", notices([receiptNotice(700, RECEIPT_SHA), receiptNotice(702, RECEIPT_SHA)]), "receipt-job-output-ambiguous");
  await untrusted("notice in another job does not count", {
    jobLogs: { [BE_RUN * 10 + 1]: [receiptNotice(700, RECEIPT_SHA)], [BE_RUN * 10 + 2]: [] },
  }, "receipt-job-output-missing");
  await untrusted("no record-receipt job", { jobs: { [BE_RUN]: { total_count: 1, jobs: [beJobs().jobs[0]] } } }, "receipt-job-missing");
  await untrusted("record-receipt failed", { jobs: { [BE_RUN]: beJobs({ receiptJob: { conclusion: "failure" } }) } }, "receipt-job-missing");
  await untrusted("jobs beyond the page", { jobs: { [BE_RUN]: { ...beJobs(), total_count: 120 } } }, "run-jobs-truncated");
  await untrusted("receipt outside the job window", {
    jobs: { [BE_RUN]: beJobs({ receiptJob: { started_at: "2026-10-08T10:05:20Z", completed_at: "2026-10-08T10:05:40Z" } }) },
  }, "outside-job-window");
  for (const id of [null, 0, -1, "50002", 1.5]) {
    await untrusted("job id " + JSON.stringify(id), { jobs: { [BE_RUN]: beJobs({ receiptJob: { id } }) } }, "receipt-job-unreadable");
  }
  await untrusted("status log_url of another run", { statuses: { 700: [beStatus({ logUrl: BE_RUN_URL(4242) })] } }, "status-log-url-mismatch");
  // record-level checks still apply before the run is read
  await untrusted("newest status inactive", {
    statuses: { 700: [beStatus(), beStatus({ id: 7009, state: "inactive", createdAt: "2026-10-09T10:00:00Z" })] },
  }, "newest-status-inactive");
  await untrusted("sha not on develop", { ancestry: [MERGE + "..." + HEAD, RUN_HEAD + "..." + HEAD, MERGE + "..." + RECEIPT_SHA] }, "not-on-integration-branch");
});

test("backend: the receipt notice is read from the record-receipt job log, timestamped notice lines only", async () => {
  const logs = (receiptLog) => ({ jobLogs: { [BE_RUN * 10 + 1]: [], [BE_RUN * 10 + 2]: receiptLog } });
  // the real format is LF with a BOM and 7 fraction digits (bomLf below); CRLF without a BOM is the variant here.
  // The echoed script lines next to the notice do not add a second notice.
  const crlf = beClient(logs(jobLog([receiptNotice(700, RECEIPT_SHA)], { eol: "\r\n", bom: false })));
  assert.equal((await beRunCompletion(crlf)).results[0].decision.code, "closed-completed");
  assert.ok(crlf.log.includes("GET /repos/" + BE + "/actions/jobs/50002/logs"));
  assert.ok(!crlf.log.some((entry) => entry.includes("/actions/jobs/50001/")), "only the record-receipt job log is read");
  const bomLf = beClient(logs(jobLog([receiptNotice(700, RECEIPT_SHA)])));
  assert.equal((await beRunCompletion(bomLf)).results[0].decision.code, "closed-completed");
  // a bare BOM line at the very start still parses as a notice line
  const firstLine = "\uFEFF2026-11-21T22:35:02.3194159Z ##[notice]" + receiptNotice(700, RECEIPT_SHA) + "\r\n";
  assert.equal((await beRunCompletion(beClient(logs(firstLine)))).results[0].decision.code, "closed-completed");

  await untrusted("echoed script lines alone", logs(jobLog([])), "receipt-job-output-missing");
  await untrusted("notice line without a timestamp", logs(jobLog([]) + "##[notice]" + receiptNotice(700, RECEIPT_SHA) + "\n"),
    "receipt-job-output-missing");
  await untrusted("notice text in a plain log line", logs(jobLog([]) + "2026-10-08T10:05:02.0000000Z " + receiptNotice(700, RECEIPT_SHA) + "\n"),
    "receipt-job-output-missing");
  await untrusted("timestamped untrusted notice next to the receipt",
    logs(jobLog([receiptNotice(700, RECEIPT_SHA)]) + "2026-10-08T10:05:04.0000000Z ##[notice]" + receiptNotice(700, RECEIPT_SHA) + "\n"),
    "receipt-job-output-ambiguous");
  const notice = (text) => "2026-10-08T10:05:04.0000000Z ##[notice]" + text + "\n";
  await untrusted("second notice with a lone CR inside",
    logs(jobLog([receiptNotice(700, RECEIPT_SHA)]) + notice("Production receipt: deployment 700\rfor " + RECEIPT_SHA)),
    "receipt-job-output-ambiguous");
  await untrusted("second notice with U+2028 inside",
    logs(jobLog([receiptNotice(700, RECEIPT_SHA)]) + notice("Production receipt:\u2028deployment 700 for " + RECEIPT_SHA)),
    "receipt-job-output-ambiguous");
  await untrusted("lone notice with U+2029 inside", logs(jobLog([]) + notice("Production receipt: deployment 700 for " + RECEIPT_SHA + "\u2029")),
    "receipt-job-output-mismatch");
  // workflow commands echoed verbatim and other annotation levels are not notices
  for (const line of ["::notice::" + receiptNotice(700, RECEIPT_SHA), "##[warning]" + receiptNotice(700, RECEIPT_SHA),
    "##[error]" + receiptNotice(700, RECEIPT_SHA)]) {
    await untrusted("not a notice: " + line.slice(0, 12), logs(jobLog([]) + "2026-10-08T10:05:04.0000000Z " + line + "\n"),
      "receipt-job-output-missing");
    const besides = beClient(logs(jobLog([receiptNotice(700, RECEIPT_SHA)]) + "2026-10-08T10:05:04.0000000Z " + line + "\n"));
    assert.equal((await beRunCompletion(besides)).results[0].decision.code, "closed-completed", line);
  }
  await untrusted("reader refuses the log as too large",
    logs(Object.assign(new Error("GET x: answer exceeds 5000000 characters"), { code: "RESPONSE_TOO_LARGE" })), "receipt-job-log-too-large");
  await untrusted("log gone (404)", { jobLogs: { [BE_RUN * 10 + 1]: [] } }, "receipt-job-log-missing");
  await untrusted("log expired (410)", logs(new Error("GET /repos/" + BE + "/actions/jobs/50002/logs -> 410: Gone")), "receipt-job-log-missing");
  await untrusted("oversize log", logs("x".repeat(JOB_LOG_MAX_CHARS + 1)), "receipt-job-log-too-large");
  const atLimit = jobLog([receiptNotice(700, RECEIPT_SHA)]);
  const padded = atLimit + "y".repeat(JOB_LOG_MAX_CHARS - atLimit.length);
  assert.equal(padded.length, JOB_LOG_MAX_CHARS);
  assert.equal((await beRunCompletion(beClient(logs(padded)))).results[0].decision.code, "closed-completed");

  // any other log read error leaves only that Issue open as unreadable, never closed
  const broken = beClient(logs(new Error("GET /repos/" + BE + "/actions/jobs/50002/logs -> 500: boom")));
  const [result] = (await beRunCompletion(broken)).results;
  assert.equal(result.decision.code, "production-evidence-unreadable");
  assert.deepEqual(closes(broken), []);
  const notText = beClient(logs({ not: "text" }));
  assert.equal((await beRunCompletion(notText)).results[0].decision.code, "production-evidence-unreadable");
});

test("backend: the receipt notice must be unique across all successful attempts of the record-receipt job", async () => {
  const [deployJob, receiptJob] = beJobs().jobs;
  const reRun = { ...receiptJob, id: BE_RUN * 10 + 3 };
  const twoAttempts = { [BE_RUN]: { total_count: 3, jobs: [deployJob, receiptJob, reRun] } };
  const once = beClient({ jobs: twoAttempts, jobLogs: { [BE_RUN * 10 + 2]: [], [BE_RUN * 10 + 3]: [receiptNotice(700, RECEIPT_SHA)] } });
  const [result] = (await beRunCompletion(once)).results;
  assert.equal(result.decision.code, "closed-completed");
  assert.equal(result.decision.evidence.pullRequests[0].receipt.jobId, BE_RUN * 10 + 3);
  await untrusted("notice in two attempts", {
    jobs: twoAttempts,
    jobLogs: { [BE_RUN * 10 + 2]: [receiptNotice(700, RECEIPT_SHA)], [BE_RUN * 10 + 3]: [receiptNotice(700, RECEIPT_SHA)] },
  }, "receipt-job-output-ambiguous");
  await untrusted("log of one attempt gone", {
    jobs: twoAttempts, jobLogs: { [BE_RUN * 10 + 3]: [receiptNotice(700, RECEIPT_SHA)] },
  }, "receipt-job-log-missing");
});

test("GitHubClient.requestText returns the text answer and throws with the status like request", async () => {
  const urls = [];
  const client = new GitHubClient("t", async (url, init) => {
    urls.push([url, init.method, init.headers.Authorization]);
    if (url.endsWith("/missing")) return new Response("Not Found", { status: 404 });
    return new Response("\uFEFF2026-11-21T22:35:02.3194159Z ##[notice]hello\r\n", { status: 200, headers: { "Content-Type": "text/plain" } });
  });
  // Response.text() decodes UTF-8 and drops a leading BOM; the verifier strips one again in case a reader keeps it
  assert.equal(await client.requestText("/repos/R/x/actions/jobs/1/logs"), "2026-11-21T22:35:02.3194159Z ##[notice]hello\r\n");
  await assert.rejects(client.requestText("/repos/R/x/missing"), (error) => error.message === "GET /repos/R/x/missing -> 404: Not Found");

  // maxChars: a Content-Length above the cap is refused before the body is read; the decoded length is checked too
  let bodyRead = false;
  const declared = new GitHubClient("t", async () => ({
    ok: true, status: 200, headers: new Headers({ "Content-Length": "11" }),
    body: { cancel: async () => {} }, text: async () => { bodyRead = true; return "x".repeat(11); },
  }));
  await assert.rejects(declared.requestText("/big", { maxChars: 10 }), (error) => error.code === "RESPONSE_TOO_LARGE");
  assert.equal(bodyRead, false, "body not read when Content-Length exceeds the cap");
  const undeclared = new GitHubClient("t", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(11))); controller.close(); },
  }), { status: 200 }));
  await assert.rejects(undeclared.requestText("/big", { maxChars: 10 }), (error) => error.code === "RESPONSE_TOO_LARGE");
  const atCap = new GitHubClient("t", async () => new Response("x".repeat(10), { status: 200 }));
  assert.equal(await atCap.requestText("/ok", { maxChars: 10 }), "x".repeat(10));
  assert.deepEqual(urls, [
    ["https://api.github.com/repos/R/x/actions/jobs/1/logs", "GET", "Bearer t"],
    ["https://api.github.com/repos/R/x/missing", "GET", "Bearer t"],
  ]);
});

test("backend: only the latest receipt counts; a rollback to an older SHA keeps newer work open", async () => {
  // run 5001 rolled production back to OLD_RECEIPT_SHA after run 5000 had deployed RECEIPT_SHA (which contains MERGE)
  const rollback = beDeployment({ id: 710, sha: OLD_RECEIPT_SHA, runId: 5001, createdAt: "2026-10-09T10:05:00Z" });
  const client = beClient({
    deployments: [beDeployment(), rollback],
    statuses: { 700: [beStatus({ state: "inactive", createdAt: "2026-10-09T10:05:02Z" })], 710: [beStatus({ id: 7100, runId: 5001, createdAt: "2026-10-09T10:05:01Z" })] },
    runs: { [BE_RUN]: beRun(), 5001: beRun({ id: 5001, created_at: "2026-10-09T10:00:00Z", updated_at: "2026-10-09T10:06:00Z" }) },
    jobs: { [BE_RUN]: beJobs(), 5001: beJobs({ runId: 5001, receiptJob: { started_at: "2026-10-09T10:04:50Z", completed_at: "2026-10-09T10:05:10Z" } }) },
    jobLogs: { 50011: [], 50012: [receiptNotice(710, OLD_RECEIPT_SHA)] },
  });
  const receipt = await beRunCompletion(client);
  const [result] = receipt.results;
  assert.equal(result.decision.code, "awaiting-production");
  assert.deepEqual(result.decision.evidence.pullRequests, [{ number: 101, mergeCommitSha: MERGE, receipt: null }]);
  assert.deepEqual(closes(client), []);
  assert.ok(!client.log.some((entry) => entry.includes("/deployments/700/")), "the older receipt is never consulted");
  assert.deepEqual(receipt.productionEvidence.checked.map((row) => [row.deploymentId, row.valid]), [[710, true]]);

  // even if the older receipt still showed success, a newer valid receipt decides
  const stillSuccess = beClient({
    deployments: [beDeployment(), rollback],
    statuses: { 700: [beStatus()], 710: [beStatus({ id: 7100, runId: 5001, createdAt: "2026-10-09T10:05:01Z" })] },
    runs: { [BE_RUN]: beRun(), 5001: beRun({ id: 5001, created_at: "2026-10-09T10:00:00Z", updated_at: "2026-10-09T10:06:00Z" }) },
    jobs: { 5001: beJobs({ runId: 5001, receiptJob: { started_at: "2026-10-09T10:04:50Z", completed_at: "2026-10-09T10:05:10Z" } }) },
    jobLogs: { 50011: [], 50012: [receiptNotice(710, OLD_RECEIPT_SHA)] },
  });
  assert.equal((await beRunCompletion(stillSuccess)).results[0].decision.code, "awaiting-production");
});

test("backend: an untrusted newer receipt is never skipped in favour of an older valid one (fail closed)", async () => {
  const forged = beDeployment({ id: 720, sha: RECEIPT_SHA, runId: 6000, createdAt: "2026-10-09T12:00:00Z" });
  const { client } = await untrusted("forged newest", {
    deployments: [beDeployment(), forged],
    statuses: { 700: [beStatus()], 720: [beStatus({ id: 7200, runId: 6000, createdAt: "2026-10-09T12:00:01Z" })] },
    runs: { [BE_RUN]: beRun(), 6000: beRun({ id: 6000, head_branch: "feat/forge", created_at: "2026-10-09T11:59:00Z", updated_at: "2026-10-09T12:01:00Z" }) },
  }, "run-branch-mismatch");
  assert.ok(!client.log.some((entry) => entry.includes("/deployments/700/")), "the older valid receipt is not used");

  // a deployment of another task is not a receipt at all and does not hide the newest receipt
  const otherTask = beDeployment({ id: 730, task: "deploy", createdAt: "2026-10-10T10:00:00Z" });
  const filtered = beClient({ deployments: [otherTask, beDeployment()] });
  assert.equal((await beRunCompletion(filtered)).results[0].decision.code, "closed-completed");
  // no receipt at all: awaiting production, as for the frontend
  const none = beClient({ deployments: [] });
  assert.equal((await beRunCompletion(none)).results[0].decision.code, "awaiting-production");
});

test("backend: an unreadable run read leaves only that Issue open as production-evidence-unreadable", async () => {
  const client = beClient({ runs: { [BE_RUN]: new Error("GET /actions/runs/5000 -> 502: Bad Gateway") } });
  const [result] = (await beRunCompletion(client)).results;
  assert.equal(result.decision.code, "production-evidence-unreadable");
  assert.deepEqual(closes(client), []);
});

test("backend: verifyWorkflowRunReceipt never trusts a record without the registry task", async () => {
  const verdict = await verifyWorkflowRunReceipt(beDeployment({ task: "deploy" }), { receipt: { deploymentId: 700, sha: RECEIPT_SHA } }, {
    repository: BE,
    evidence: { task: "deploy:image-receipt", workflow: ".github/workflows/deploy-production.yml", branch: "develop", job: "record-receipt" },
    citations: new Map(),
    readRun: () => assert.fail("no run read"),
    readRunJobs: () => assert.fail("no jobs read"),
    readJobLog: () => assert.fail("no job log read"),
  });
  assert.deepEqual([verdict.valid, verdict.reason], [false, "task-mismatch"]);
});

test("frontend deployment-receipt is unchanged by the workflow-run verifier: no run reads, same evidence shape", async () => {
  const client = receiptClient();
  const receipt = await receiptRun(client);
  assert.equal(receipt.results[0].decision.code, "closed-completed");
  assert.ok(!client.log.some((entry) => /\/actions\//u.test(entry)), "no workflow run, job or job log read");
  assert.deepEqual(Object.keys(receipt.productionEvidence), ["environment", "creator", "deploymentsRead", "matchingDeployments", "truncated", "checked"]);
  assert.deepEqual(Object.keys(receipt.results[0].decision.evidence.pullRequests[0].receipt),
    ["deploymentId", "sha", "environment", "creator", "createdAt", "statusId", "statusState", "statusCreatedAt"]);
  assert.doesNotMatch(formatCompletionSummary(receipt), /verifier|latest receipt/u);
  // the frontend still accepts an older valid receipt that contains the merge (a platform keeps several Production records)
  const older = deployment({ id: 800, sha: OLD_RECEIPT_SHA, createdAt: "2026-10-05T10:00:00Z" });
  const both = receiptClient({
    deployments: [deployment(), older],
    deploymentStatuses: { 900: [deploymentStatus()], 800: [deploymentStatus({ id: 8000, createdAt: "2026-10-05T10:01:00Z" })] },
    ancestry: [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, MERGE + "..." + OLD_RECEIPT_SHA],
  });
  assert.equal((await receiptRun(both)).results[0].decision.code, "closed-completed");
});

// ---- early close comment (.github#263) ----

const MERGE_3 = "4444444444444444444444444444444444444444";
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

function closedNode(number, { merges = [MERGE_2], closedBy = "syllik", repository = FE, base = "master", closedAt = daysAgo(2) } = {}) {
  return {
    number, closedAt, stateReason: "COMPLETED",
    timelineItems: { nodes: [{ actor: { login: closedBy }, closer: null }] },
    closedByPullRequestsReferences: {
      totalCount: merges.length,
      nodes: merges.map((oid, index) => ({
        number: 200 + index, mergedAt: daysAgo(5), baseRefName: base,
        repository: { nameWithOwner: repository }, headRepository: { nameWithOwner: repository }, mergeCommit: { oid },
      })),
    },
  };
}

/**
 * Wraps a fake engine client with the early close reads and writes: the closed-Issue scan (`closed` nodes or an
 * Error), GET /user (`user`, or an Error), and Issue comments kept in `comments` (number -> list) so reruns see them.
 * `failPost` lists Issue numbers whose comment POST fails.
 */
function withEarlyClose(client, { closed = [], user = "syllik", comments = {}, failPost = [] } = {}) {
  const store = Object.fromEntries(Object.entries(comments).map(([number, list]) => [number, list.map((entry) => ({ ...entry }))]));
  let nextId = 5000;
  const graphql = client.graphql;
  const listAll = client.listAll;
  const request = client.request;
  client.comments = store;
  client.graphql = async (query, variables = {}) => {
    if (query.includes("filterBy:{since:$s}")) {
      client.log.push("query ClosedScan");
      if (closed instanceof Error) throw closed;
      return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: closed } } };
    }
    return graphql(query, variables);
  };
  client.listAll = async (path) => {
    const match = /\/issues\/(\d+)\/comments$/u.exec(path);
    if (match) {
      client.log.push("LIST " + path);
      return (store[match[1]] ?? []).map((entry) => ({ ...entry }));
    }
    return listAll(path);
  };
  client.request = async (path, options = {}) => {
    if (path === "/user") {
      client.log.push("GET /user");
      if (user instanceof Error) throw user;
      return { login: user };
    }
    const create = /\/issues\/(\d+)\/comments$/u.exec(path);
    if (create && options.method === "POST") {
      client.log.push("POST " + path);
      if (failPost.includes(Number(create[1]))) throw new Error("POST " + path + " -> 502: Bad Gateway");
      const entry = { id: nextId++, user: { login: user }, body: options.body.body };
      (store[create[1]] ??= []).push(entry);
      return entry;
    }
    const edit = /\/issues\/comments\/(\d+)$/u.exec(path);
    if (edit && options.method === "PATCH") {
      client.log.push("PATCH " + path);
      const entry = Object.values(store).flat().find((candidate) => candidate.id === Number(edit[1]));
      entry.body = options.body.body;
      return entry;
    }
    return request(path, options);
  };
  return client;
}

const commentWrites = (client) => client.log.filter((entry) => /^(POST|PATCH) .*comments/u.test(entry));
const earlyRun = async (client, options = {}) => runCompletion(client, {
  repository: FE, registry: await receiptRegistry(), reconcileProjectStatus: false, earlyCloseComment: true, ...options,
});

test("early close: one comment on an Issue closed before its merge reached production; a rerun writes nothing", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  const receipt = await earlyRun(client);
  assert.deepEqual(receipt.earlyCloseComments, {
    enabled: true, created: [7], updated: [], unchanged: 0, failed: [], truncated: false, skipped: null,
  });
  assert.equal(commentWrites(client).length, 1);
  const [comment] = client.comments[7];
  const feProfile = (await receiptRegistry()).repositories.find((candidate) => candidate.repository === FE);
  assert.equal(comment.body, renderEarlyCloseComment(feProfile, { pending: [{ number: 200, mergeCommitSha: MERGE_2 }] },
    "a valid Production or Production – app receipt by platform[bot]"));
  assert.ok(comment.body.startsWith(EARLY_CLOSE_COMMENT_MARKER + "\n"));
  assert.match(comment.body, /linked PR\(s\) #200 \(3333333\) merged into `master` are not yet in production \(a valid Production/u);
  assert.match(comment.body, /Reopen it if it should stay open until production\. The completion engine then closes it after the release: a reopen that undoes this close is not a scope change, unless another linked PR merged in between; a title change or an edit of Problem, Outcome or Acceptance is\. If the work is not done, edit Problem, Outcome or Acceptance or link a new branch or PR to keep it open\./u);
  assert.doesNotMatch(comment.body, /a production deployment was made between the merge and this close/u, "mapping form: no list-form clause");
  assert.doesNotMatch(comment.body, /fresh linked PR/u);
  // the backend's workflow-run verifier trusts only the newest receipt: production time is unknown, a reopen counts (.github#334)
  const beProfile = (await backendReceiptRegistry()).repositories.find((candidate) => candidate.repository === BE);
  const beBody = renderEarlyCloseComment(beProfile, { pending: [{ number: 200, mergeCommitSha: MERGE_2 }] }, "the latest valid receipt");
  assert.match(beBody, /Reopen it only if the work is not done\. A reopen after the merge is a scope change for the completion engine of this repository, so the reopened Issue then needs a fresh linked PR\./u);
  assert.doesNotMatch(beBody, /closes it after the release/u);
  assert.match(comment.body, /docs\/workflow\/completion\.md/u);
  assert.match(formatCompletionSummary(receipt), /- Early close comments: on \(created 1, updated 0, unchanged 0, failed 0\)/u);
  // the Issue itself is never touched: no Issue PATCH, no reopen
  assert.ok(!client.log.some((entry) => /^PATCH .*\/issues\/\d+$/u.test(entry)));

  const rerun = await earlyRun(client);
  assert.equal(commentWrites(client).length, 1, "same facts: no second write");
  assert.equal(rerun.earlyCloseComments.unchanged, 1);
  assert.deepEqual(rerun.earlyCloseComments.created, []);
  assert.equal(client.comments[7].length, 1);
});

test("early close: changed facts update the same comment in place", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  await earlyRun(client);
  const id = client.comments[7][0].id;
  const changed = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7, { merges: [MERGE_2, MERGE_3] })], comments: client.comments });
  const receipt = await earlyRun(changed);
  assert.deepEqual(receipt.earlyCloseComments.updated, [7]);
  assert.deepEqual(commentWrites(changed), ["PATCH /repos/ChipIn-one/chipin-frontend/issues/comments/" + id]);
  assert.equal(changed.comments[7].length, 1);
  assert.match(changed.comments[7][0].body, /#200 \(3333333\), #201 \(4444444\)/u);
});

test("early close: comments of others carrying the marker are never touched", async () => {
  const foreign = { id: 77, user: { login: "someone" }, body: EARLY_CLOSE_COMMENT_MARKER + "\nquoted by a human" };
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)], comments: { 7: [foreign] } });
  const receipt = await earlyRun(client);
  assert.deepEqual(receipt.earlyCloseComments.created, [7]);
  assert.deepEqual(commentWrites(client), ["POST /repos/ChipIn-one/chipin-frontend/issues/7/comments"]);
  assert.equal(client.comments[7][0].body, foreign.body, "the foreign comment is unchanged");
  assert.equal(client.comments[7].length, 2);
});

test("early close: the engine author is the PAT owner, or github-actions[bot] only for the Actions token's 403", async () => {
  assert.equal(await readCommentAuthor({ request: async () => ({ login: "syllik" }) }), "syllik");
  assert.equal(await readCommentAuthor({ request: async () => { throw new Error("GET /user -> 403: Resource not accessible by integration"); } }),
    "github-actions[bot]");
  await assert.rejects(() => readCommentAuthor({ request: async () => { throw new Error("GET /user -> 502"); } }), /502/u);
  await assert.rejects(() => readCommentAuthor({ request: async () => { throw new Error("GET /user -> 403: API rate limit exceeded"); } }), /rate limit/u);
  // an unreadable author writes nothing
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)], user: new Error("GET /user -> 502") });
  const receipt = await earlyRun(client);
  assert.deepEqual(commentWrites(client), []);
  assert.match(receipt.earlyCloseComments.skipped, /^comment author unreadable: GET \/user -> 502/u);

  // a PAT answering another 403 (SAML) is never mistaken for github-actions[bot]: no duplicate of the owner's comment
  const previous = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  await earlyRun(previous);
  assert.equal(previous.comments[7][0].user.login, "syllik");
  const saml = withEarlyClose(receiptClient({ nodes: [] }), {
    closed: [closedNode(7, { merges: [MERGE_2, MERGE_3] })], comments: previous.comments,
    user: new Error("GET /user -> 403: Resource protected by organization SAML enforcement"),
  });
  const samlReceipt = await earlyRun(saml);
  assert.deepEqual(commentWrites(saml), []);
  assert.equal(saml.comments[7].length, 1);
  assert.match(samlReceipt.earlyCloseComments.skipped, /^comment author unreadable: .*403: Resource protected by organization SAML/u);

  // the Actions token: its 403 maps to github-actions[bot], which then owns its comment
  const actions = withEarlyClose(receiptClient({ nodes: [] }), {
    closed: [closedNode(7)], user: new Error("GET /user -> 403: Resource not accessible by integration"),
  });
  actions.request = ((request) => async (path, options = {}) => {
    const answer = await request(path, options);
    if (options.method === "POST") answer.user = { login: "github-actions[bot]" };
    return answer;
  })(actions.request);
  const actionsReceipt = await earlyRun(actions);
  assert.deepEqual(actionsReceipt.earlyCloseComments.created, [7]);
  assert.equal(actions.comments[7][0].user.login, "github-actions[bot]");
});

test("early close: unverifiable or unreadable evidence and an unreadable scan write nothing and are recorded", async () => {
  // no valid receipt in the window: unverifiable, never "nothing reached production"
  const invalid = withEarlyClose(receiptClient({ nodes: [], deploymentStatuses: { 900: [deploymentStatus({ state: "failure" })] } }),
    { closed: [closedNode(7)] });
  const unverifiable = await earlyRun(invalid);
  assert.deepEqual(commentWrites(invalid), []);
  assert.ok(!invalid.log.includes("GET /user"));
  assert.match(unverifiable.earlyCloseComments.skipped, /^unverifiable production evidence: no valid Production or Production – app receipt/u);
  assert.match(formatCompletionSummary(unverifiable), /Early close comments: on \(created 0, .*\); nothing written: unverifiable/u);

  const compare = withEarlyClose(receiptClient({ nodes: [], compareErrors: { [MERGE_2 + "..." + RECEIPT_SHA]: "GET compare -> 502" } }),
    { closed: [closedNode(7)] });
  const unreadable = await earlyRun(compare);
  assert.deepEqual(commentWrites(compare), []);
  assert.match(unreadable.earlyCloseComments.skipped, /^unreadable: GET compare -> 502/u);

  const scan = withEarlyClose(receiptClient({ nodes: [] }), { closed: new Error("GraphQL -> 502") });
  const unreadableScan = await earlyRun(scan);
  assert.deepEqual(commentWrites(scan), []);
  assert.match(unreadableScan.earlyCloseComments.skipped, /^unreadable: GraphQL -> 502/u);
  // the completion sweep itself still ran
  assert.deepEqual(unreadableScan.results, []);
});

test("early close: a merge already in production, an engine close, a keyword close or an old close gets no comment", async () => {
  const keyword = closedNode(11);
  keyword.timelineItems.nodes[0].closer = { __typename: "PullRequest", number: 200 };
  const client = withEarlyClose(receiptClient({ nodes: [] }), {
    closed: [
      closedNode(7, { merges: [MERGE] }),
      closedNode(8, { closedBy: "github-actions" }),
      closedNode(9, { closedBy: "github-actions[bot]" }),
      closedNode(10, { closedAt: daysAgo(40) }),
      keyword,
    ],
  });
  const receipt = await earlyRun(client);
  assert.deepEqual(commentWrites(client), []);
  assert.ok(!client.log.some((entry) => /issues\/(8|9|10|11)\/comments/u.test(entry)), "no comment read for skipped closes");
  assert.deepEqual(receipt.earlyCloseComments, {
    enabled: true, created: [], updated: [], unchanged: 0, failed: [], truncated: false, skipped: null,
  });

  // only engine and keyword closes: nothing to write, so the author is not even read
  const none = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(8, { closedBy: "github-actions" }), keyword] });
  await earlyRun(none);
  assert.ok(!none.log.includes("GET /user"), "no author read when nothing can be written");
});

test("early close: once the merge reaches production the comment is updated in place to the short body", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  await earlyRun(client);
  const id = client.comments[7][0].id;
  const shipped = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7, { merges: [MERGE] })], comments: client.comments });
  const receipt = await earlyRun(shipped);
  assert.deepEqual(receipt.earlyCloseComments.updated, [7]);
  assert.deepEqual(commentWrites(shipped), ["PATCH /repos/ChipIn-one/chipin-frontend/issues/comments/" + id]);
  const body = shipped.comments[7][0].body;
  assert.ok(body.startsWith(EARLY_CLOSE_COMMENT_MARKER + "\n**Now in production.**"));
  assert.match(body, /the linked PR\(s\) #200 \(1111111\) merged into `master` are now in production \(a valid Production/u);
  assert.match(body, /Nothing else is needed\./u);
  assert.match(body, /It does not reopen or edit the Issue\./u);
  // a rerun with the same facts writes nothing
  const again = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7, { merges: [MERGE] })], comments: shipped.comments });
  const rerun = await earlyRun(again);
  assert.deepEqual(commentWrites(again), []);
  assert.equal(rerun.earlyCloseComments.unchanged, 1);
  // an Issue in production without an engine comment gets none
  const fresh = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7, { merges: [MERGE] })] });
  const freshReceipt = await earlyRun(fresh);
  assert.deepEqual(commentWrites(fresh), []);
  assert.deepEqual(freshReceipt.earlyCloseComments.created, []);
});

test("early close: an evidence read that fails on the second Issue writes nothing for either", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [], compareErrors: { [MERGE_3 + "..." + RECEIPT_SHA]: "GET compare -> 502" } }),
    { closed: [closedNode(7), closedNode(8, { merges: [MERGE_3] })] });
  const receipt = await earlyRun(client);
  assert.deepEqual(commentWrites(client), []);
  assert.ok(!client.log.some((entry) => entry.startsWith("LIST ")), "no comment read before every evidence read finished");
  assert.match(receipt.earlyCloseComments.skipped, /^unreadable: GET compare -> 502/u);
  assert.deepEqual(receipt.earlyCloseComments.created, []);
});

test("early close: more than one own comment, or an unreadable comment list, is a failed item and the run continues", async () => {
  const own = (id) => ({ id, user: { login: "syllik" }, body: EARLY_CLOSE_COMMENT_MARKER + "\nold " + id });
  const client = withEarlyClose(receiptClient({ nodes: [] }), {
    closed: [closedNode(7), closedNode(8), closedNode(9)], comments: { 7: [own(1), own(2)] },
  });
  const listAll = client.listAll;
  client.listAll = async (path) => {
    if (path.endsWith("/issues/8/comments")) throw new Error("GET " + path + " -> 502: Bad Gateway");
    return listAll(path);
  };
  const receipt = await earlyRun(client);
  assert.deepEqual(receipt.earlyCloseComments.failed.map((entry) => entry.number), [7, 8]);
  assert.match(receipt.earlyCloseComments.failed[0].detail, /2 engine comments carry the early close marker/u);
  assert.match(receipt.earlyCloseComments.failed[1].detail, /502/u);
  assert.deepEqual(receipt.earlyCloseComments.created, [9]);
  assert.deepEqual(commentWrites(client), ["POST /repos/ChipIn-one/chipin-frontend/issues/9/comments"]);
  assert.deepEqual(client.comments[7].map((entry) => entry.body), [own(1).body, own(2).body]);
});

test("early close: a failed comment write is recorded and the run continues", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7), closedNode(8)], failPost: [7] });
  const receipt = await earlyRun(client);
  assert.deepEqual(receipt.earlyCloseComments.created, [8]);
  assert.equal(receipt.earlyCloseComments.failed.length, 1);
  assert.equal(receipt.earlyCloseComments.failed[0].number, 7);
  assert.match(receipt.earlyCloseComments.failed[0].detail, /502/u);
  assert.match(formatCompletionSummary(receipt), /failed 1\).*; #7 failed: POST .* 502/u);
});

test("early close: a full scan window is processed as read and flagged", async () => {
  const client = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  const graphql = client.graphql;
  client.graphql = async (query, variables) => {
    const data = await graphql(query, variables);
    if (query.includes("filterBy:{since:$s}")) data.repository.issues.pageInfo = { hasNextPage: true, endCursor: "c" + (variables.a ?? "0") };
    return data;
  };
  const receipt = await earlyRun(client);
  assert.equal(receipt.earlyCloseComments.truncated, true);
  assert.deepEqual(receipt.earlyCloseComments.created, [7]);
  assert.match(formatCompletionSummary(receipt), /scan window full/u);
});

test("early close: production-merge uses the release PR rule; integration-merge never runs it; off by default", async () => {
  const fe = withEarlyClose(projectClient({ nodes: [] }), { closed: [closedNode(7, { base: "dev" })] });
  const receipt = await runCompletion(fe, {
    repository: FE, registry: legacyFrontendRegistry(), reconcileProjectStatus: false, earlyCloseComment: true,
  });
  assert.deepEqual(receipt.earlyCloseComments.created, [7]);
  assert.match(fe.comments[7][0].body, /merged into `dev` are not yet in production \(a merged dev -> main release PR\)/u);

  // integration-merge: no closed-Issue scan, no comment (fakeClient throws on any unexpected GraphQL)
  const org = withEarlyClose(fakeClient(), { closed: [closedNode(7, { repository: ORG })] });
  const integration = await runCompletion(org, { repository: ORG, reconcileProjectStatus: false, earlyCloseComment: true });
  assert.equal(integration.earlyCloseComments.enabled, false);
  assert.ok(!org.log.includes("query ClosedScan"));
  assert.deepEqual(commentWrites(org), []);
  assert.match(formatCompletionSummary(integration), /- Early close comments: off/u);

  // without the option the engine never scans closed Issues
  const off = withEarlyClose(receiptClient({ nodes: [] }), { closed: [closedNode(7)] });
  const offReceipt = await receiptRun(off);
  assert.equal(offReceipt.earlyCloseComments.enabled, false);
  assert.ok(!off.log.includes("query ClosedScan"));
});

test("early close: the CLI turns the comment on by default and the composite action passes the input", async () => {
  assert.deepEqual(completionOptionsFromEnv({}), {
    reconcileProjectStatus: true, awaitingRelease: false, earlyCloseComment: true, skipWhenManual: false,
  });
  assert.equal(completionOptionsFromEnv({ CHIPIN_COMPLETION_EARLY_CLOSE_COMMENT: "0" }).earlyCloseComment, false);
  assert.equal(completionOptionsFromEnv({ CHIPIN_COMPLETION_EARLY_CLOSE_COMMENT: "1" }).earlyCloseComment, true);
  assert.deepEqual(completionOptionsFromEnv({
    CHIPIN_COMPLETION_PROJECT_RECONCILE: "0", CHIPIN_COMPLETION_AWAITING_RELEASE: "1", CHIPIN_COMPLETION_SKIP_MANUAL: "1",
  }), { reconcileProjectStatus: false, awaitingRelease: true, earlyCloseComment: true, skipWhenManual: true });
  const action = await readFile(new URL("./completion-action/action.yml", import.meta.url), "utf8");
  assert.match(action, /early-close-comment:\n(?:.*\n)*? {4}default: "true"/u);
  assert.match(action, /false\) export CHIPIN_COMPLETION_EARLY_CLOSE_COMMENT=0 ;;/u);
});

// ---- per-environment evidence: Workers production receipts (.github#337, chipin-frontend#1215 PR G) ----

const WK_RUN = 7000;
const WK_RUN_URL = (id) => "https://github.com/ChipIn-one/chipin-frontend/actions/runs/" + id;
const WK_WORKFLOW = ".github/workflows/release-after-promote.yml";
const WORKERS_SITE = "Workers Production \u2013 chipin-site";
const WORKERS_WWW = "Workers Production \u2013 chipin-www";
const SITE_SHA = "6666666666666666666666666666666666666666";
const UUID = (digit) => digit.repeat(8) + "-" + digit.repeat(4) + "-" + digit.repeat(4) + "-" + digit.repeat(4) + "-" + digit.repeat(12);

/** The app receipt payload of scripts/workers-receipt.mjs (chipin-frontend#1325): run_id a string, www index null. */
function workersPayload({ runId = WK_RUN, sha = RECEIPT_SHA, targets = "app+site", kind = "release", tag = "v1.2.3" } = {}) {
  const worker = (digit, workerSha, index) => ({
    version_id: UUID(digit), tag, sha: workerSha, release_run_id: "6000", cloudflare_deployment_id: UUID(String(Number(digit) + 1)), index_sha256: index,
  });
  return {
    run_id: String(runId), path: WK_WORKFLOW, kind, targets, tag, sha,
    workers: { "chipin-app": worker("1", sha, "a".repeat(64)), "chipin-site": worker("3", SITE_SHA, "b".repeat(64)), "chipin-www": worker("5", SITE_SHA, null) },
    reanchored: {},
  };
}
function wkDeployment({
  id = 800, sha = RECEIPT_SHA, runId = WK_RUN, createdAt = "2026-10-09T10:05:00Z", environment = WORKERS_APP,
  creator = "github-actions[bot]", task = "deploy:workers-production", payload,
} = {}) {
  return { id, sha, ref: sha, task, environment, creator: { login: creator }, created_at: createdAt, payload: payload === undefined ? workersPayload({ runId, sha }) : payload };
}
function wkStatus({ id = 8000, runId = WK_RUN, createdAt = "2026-10-09T10:05:01Z", state = "success", creator = "github-actions[bot]", logUrl } = {}) {
  return { id, state, creator: { login: creator }, created_at: createdAt, environment: WORKERS_APP, log_url: logUrl ?? WK_RUN_URL(runId) };
}
function wkRun({ id = WK_RUN, ...overrides } = {}) {
  return {
    id, path: WK_WORKFLOW, event: "workflow_dispatch", head_branch: "master", status: "completed", conclusion: "success",
    head_sha: RUN_HEAD, run_number: id - 6900, run_attempt: 1,
    created_at: "2026-10-09T10:00:00Z", run_started_at: "2026-10-09T10:00:00Z", updated_at: "2026-10-09T10:06:00Z",
    html_url: WK_RUN_URL(id), repository: { full_name: FE }, head_repository: { full_name: FE }, ...overrides,
  };
}
// release-after-promote.yml has exactly one job, `receipt` (chipin-frontend#1325)
function wkJobs({ runId = WK_RUN, receiptJob = {} } = {}) {
  const jobs = [{ id: runId * 10 + 1, name: "receipt", conclusion: "success", started_at: "2026-10-09T10:00:10Z", completed_at: "2026-10-09T10:05:30Z", ...receiptJob }];
  return { total_count: jobs.length, jobs };
}
const platformReceipt = (options = {}) => deployment({ environment: PLATFORM_PRODUCTION, ...options });
const platformStatus = (options = {}) => deploymentStatus({ environment: PLATFORM_PRODUCTION, ...options });

/**
 * Fake chipin-frontend for the live per-environment record: Deployments per environment name (only the registry names
 * may be read), statuses, release-after-promote runs, jobs and job logs (missing = 404). `ancestry` as in beClient.
 */
function workersClient({
  nodes = [receiptNode()],
  deployments = { [WORKERS_APP]: [wkDeployment()] },
  statuses = { 800: [wkStatus()] },
  runs = { [WK_RUN]: wkRun() },
  jobs = { [WK_RUN]: wkJobs() },
  jobLogs = { [WK_RUN * 10 + 1]: [receiptNotice(800, RECEIPT_SHA)] },
  ancestry = [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, RUN_HEAD + "..." + HEAD, MERGE + "..." + RECEIPT_SHA],
  newestRuns,
  compareErrors = {},
} = {}) {
  const log = [];
  const listedRuns = newestRuns ?? Object.values(runs).filter((run) => !(run instanceof Error) && run.path === WK_WORKFLOW)
    .sort((left, right) => right.run_number - left.run_number);
  const answer = (table, key, path) => {
    const value = table[key];
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error("GET " + path + " -> 404: Not Found");
    return value;
  };
  return {
    log,
    graphql: async (query) => {
      if (!query.includes("query FrontendCompletionCandidates")) throw new Error("unexpected GraphQL: " + query.split("\n")[0]);
      return { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
    },
    listAll: async (path) => {
      if (path.endsWith("/dependencies/blocked_by") || path.endsWith("/sub_issues")) return [];
      throw new Error("unexpected list path: " + path);
    },
    requestText: async (path) => {
      log.push("GET " + path);
      const match = /^\/repos\/ChipIn-one\/chipin-frontend\/actions\/jobs\/(\d+)\/logs$/u.exec(path);
      if (!match) throw new Error("unexpected text request: " + path);
      const value = answer(jobLogs, match[1], path);
      return Array.isArray(value) ? jobLog(value) : value;
    },
    request: async (path, options = {}) => {
      log.push((options.method ?? "GET") + " " + path);
      assert.ok(path.startsWith("/repos/" + FE + "/"), "only the frontend repository is read: " + path);
      if (path.endsWith("/commits/heads/master")) return { sha: HEAD };
      let match = /\/deployments\?environment=([^&]+)&per_page=(\d+)&page=(\d+)$/u.exec(path);
      if (match) {
        const name = decodeURIComponent(match[1]);
        // the site and www receipts are informational: their environments are never read
        assert.ok([...PLATFORM_ENVIRONMENTS, WORKERS_APP].includes(name), "unexpected environment " + name);
        return (deployments[name] ?? []).slice((Number(match[3]) - 1) * Number(match[2]), Number(match[3]) * Number(match[2]));
      }
      if ((match = /\/deployments\/(\d+)\/statuses\?per_page=100$/u.exec(path))) return answer(statuses, match[1], path);
      if ((match = /\/actions\/runs\/(\d+)$/u.exec(path))) return answer(runs, match[1], path);
      if (path.endsWith("/actions/workflows/release-after-promote.yml/runs?per_page=100")) {
        return { total_count: listedRuns.length, workflow_runs: listedRuns };
      }
      if ((match = /\/actions\/runs\/(\d+)\/jobs\?filter=all&per_page=100$/u.exec(path))) return answer(jobs, match[1], path);
      if ((match = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/u.exec(path))) {
        const error = compareErrors[match[1] + "..." + match[2]];
        if (error) throw new Error(error);
        return ancestry.includes(match[1] + "..." + match[2])
          ? { status: "ahead", merge_base_commit: { sha: match[1] } }
          : { status: "diverged", merge_base_commit: { sha: "ffffffffffffffffffffffffffffffffffffffff" } };
      }
      if (/\/issues\/\d+$/u.test(path) && (options.method ?? "GET") === "GET") {
        return { state: "open", updated_at: "2026-10-07T10:00:00Z", sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 } };
      }
      if (/\/issues\/\d+$/u.test(path) && options.method === "PATCH") {
        assert.deepEqual(options.body, { state: "closed", state_reason: "completed" });
        return { state: "closed", state_reason: "completed" };
      }
      throw new Error("unexpected request: " + path);
    },
  };
}
// the live record (Workers only, .github#348) by default; `registry: await twoKindRegistry()` for the generic list
const workersRun = async (client, registry) => runCompletion(client, { repository: FE, registry: registry ?? await liveRegistry(), reconcileProjectStatus: false });
const workersDecision = async ({ registry, ...options } = {}) => {
  const client = workersClient(options);
  const receipt = await workersRun(client, registry);
  return { client, receipt, decision: receipt.results[0].decision };
};
const workersUntrusted = async (label, options, reason) => {
  const { client, decision } = await workersDecision(options);
  assert.equal(decision.code, "production-evidence-untrusted", label);
  assert.match(decision.detail, new RegExp("is not trusted: " + reason + "\\. Older receipts are not used\\.", "u"), label);
  assert.deepEqual(closes(client), [], label);
  return { client, decision };
};

test(".github#337: a Workers app receipt proven by its release-after-promote.yml run closes the Issue", async () => {
  const { client, receipt, decision } = await workersDecision();
  assert.equal(decision.code, "closed-completed");
  assert.match(decision.detail, /PR #101 \(1111111\) is in production receipt deployment 800 \(Workers Production \u2013 chipin-app, github-actions\[bot\], sha ccccccc, status 8000 success/u);
  assert.deepEqual(decision.evidence.pullRequests[0].receipt, {
    deploymentId: 800, sha: RECEIPT_SHA, environment: WORKERS_APP, creator: "github-actions[bot]", createdAt: "2026-10-09T10:05:00Z",
    statusId: 8000, statusState: "success", statusCreatedAt: "2026-10-09T10:05:01Z", runId: String(WK_RUN), jobId: WK_RUN * 10 + 1,
  });
  assert.equal(closes(client).length, 1);
  // the live record (.github#348) reads only the Workers app environment (U+2013 URL-encoded), never the old Vercel
  // names; the run, the newest runs, the jobs and the job log too
  for (const read of [
    "/deployments?environment=Workers%20Production%20%E2%80%93%20chipin-app&per_page=50&page=1",
    "/actions/runs/7000", "/actions/workflows/release-after-promote.yml/runs?per_page=100", "/actions/runs/7000/jobs?filter=all&per_page=100",
    "/actions/jobs/70001/logs",
  ]) assert.ok(client.log.includes("GET /repos/" + FE + read), read);
  assert.deepEqual(client.log.filter((entry) => entry.includes("/deployments?environment=")),
    ["GET /repos/" + FE + "/deployments?environment=Workers%20Production%20%E2%80%93%20chipin-app&per_page=50&page=1"]);
  assert.deepEqual(receipt.productionEvidence.kinds, [WORKERS_EVIDENCE]);
  assert.equal(Object.hasOwn(receipt.productionEvidence, "creator"), false, "no creator (list) for the record");
  assert.match(formatCompletionSummary(receipt), new RegExp("- Production evidence: "
    + "Workers Production \u2013 chipin-app by github-actions\\[bot\\] \\(verifier workflow-run: \\.github/workflows/release-after-promote\\.yml on master, job receipt\\); "
    + "1 deployment\\(s\\) read, 1 checked, valid receipts: 800 \\(ccccccc, status 8000\\); only the newest receipt across them counts", "u"));
  // the generic list (.github#337) reads every name of every entry on its own and names both kinds in the summary
  const two = await workersDecision({ registry: await twoKindRegistry() });
  assert.equal(two.decision.code, "closed-completed");
  for (const read of [
    "/deployments?environment=Production&per_page=50&page=1",
    "/deployments?environment=Production%20%E2%80%93%20app&per_page=50&page=1",
    "/deployments?environment=Workers%20Production%20%E2%80%93%20chipin-app&per_page=50&page=1",
  ]) assert.ok(two.client.log.includes("GET /repos/" + FE + read), read);
  assert.deepEqual(two.receipt.productionEvidence.kinds, [PLATFORM_EVIDENCE, WORKERS_EVIDENCE]);
  assert.match(formatCompletionSummary(two.receipt), new RegExp("- Production evidence: Production or Production \u2013 app by platform\\[bot\\] or "
    + "Workers Production \u2013 chipin-app by github-actions\\[bot\\] \\(verifier workflow-run: \\.github/workflows/release-after-promote\\.yml on master, job receipt\\); "
    + "1 deployment\\(s\\) read, 1 checked, valid receipts: 800 \\(ccccccc, status 8000\\); only the newest receipt across them counts", "u"));
});

test(".github#337: both kinds; a platform[bot] receipt that is the newest across both environments closes without any run read", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  const { client, decision } = await workersDecision({
    registry: two,
    deployments: {
      [PLATFORM_PRODUCTION]: [platformReceipt({ createdAt: "2026-10-10T10:00:00Z" })],
      [WORKERS_APP]: [wkDeployment({ sha: OLD_RECEIPT_SHA })],
    },
    statuses: { 900: [platformStatus({ createdAt: "2026-10-10T10:01:00Z" })], 800: [wkStatus()] },
  });
  assert.equal(decision.code, "closed-completed");
  assert.match(decision.detail, /production receipt deployment 900 \(Production \u2013 app, platform\[bot\]/u);
  assert.ok(!client.log.some((entry) => entry.includes("/actions/")), "a platform receipt is not proven against a run");
  assert.ok(!client.log.some((entry) => entry.includes("/deployments/800/")), "the older Workers receipt is never read");
});

test(".github#337: the newest receipt across both environments counts, never an older one of the other kind", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // a Workers release newer than the platform receipt that contains the merge, for an older SHA (rollback): not in production
  const rollback = await workersDecision({
    registry: two,
    deployments: {
      [PLATFORM_PRODUCTION]: [platformReceipt({ createdAt: "2026-10-08T10:00:00Z" })],
      [WORKERS_APP]: [wkDeployment({ sha: OLD_RECEIPT_SHA })],
    },
    statuses: { 900: [platformStatus()], 800: [wkStatus()] },
    jobLogs: { [WK_RUN * 10 + 1]: [receiptNotice(800, OLD_RECEIPT_SHA)] },
  });
  assert.equal(rollback.decision.code, "awaiting-production");
  assert.ok(!rollback.client.log.some((entry) => entry.includes("/deployments/900/")), "the older platform receipt is not evidence");
  // and the other way: a newer platform receipt for an older SHA
  const back = await workersDecision({
    registry: two,
    deployments: {
      [PLATFORM_PRODUCTION]: [platformReceipt({ sha: OLD_RECEIPT_SHA, createdAt: "2026-10-10T10:00:00Z" })],
      [WORKERS_APP]: [wkDeployment()],
    },
    statuses: { 900: [platformStatus({ createdAt: "2026-10-10T10:01:00Z" })], 800: [wkStatus()] },
  });
  assert.equal(back.decision.code, "awaiting-production");
  assert.ok(!back.client.log.some((entry) => entry.includes("/actions/")));
});

test(".github#337: a forged newer Deployment in a platform environment stalls completion, no fallback to the valid Workers receipt", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  const valid = { [WORKERS_APP]: [wkDeployment()] };
  const forged = (creator, statusOptions = {}) => ({
    registry: two,
    deployments: { ...valid, [PLATFORM_PRODUCTION]: [platformReceipt({ id: 950, creator, createdAt: "2026-10-10T10:00:00Z" })] },
    statuses: { 800: [wkStatus()], 950: [platformStatus({ id: 9500, creator, createdAt: "2026-10-10T10:00:01Z", ...statusOptions })] },
  });
  // posted by a branch workflow with deployments: write (github-actions[bot]), with a success status and on the branch
  const { client } = await workersUntrusted("github-actions[bot] in the platform environment", forged("github-actions[bot]"), "creator-mismatch");
  assert.ok(!client.log.some((entry) => entry.includes("/deployments/800/")), "the older Workers receipt is never read");
  // also in the old `Production` name, and by any other login
  await workersUntrusted("old Production name", {
    registry: two,
    deployments: { ...valid, Production: [deployment({ id: 950, creator: "github-actions[bot]", createdAt: "2026-10-10T10:00:00Z" })] },
    statuses: { 800: [wkStatus()], 950: [deploymentStatus({ creator: "github-actions[bot]" })] },
  }, "creator-mismatch");
  await workersUntrusted("a person's token", forged("someone"), "creator-mismatch");
  // a newer platform deploy that is still running or failed is not a receipt either (fail closed until a newer valid one)
  await workersUntrusted("platform in progress", forged("platform[bot]", { state: "in_progress" }), "newest-status-in_progress");
  // the live record (.github#348) names no Vercel environment: a Deployment there is never read and stalls nothing
  for (const [name, creator] of [[PLATFORM_PRODUCTION, "github-actions[bot]"], ["Production", "vercel[bot]"], ["Production \u2013 chipin-frontend", "vercel[bot]"]]) {
    const live = await workersDecision({
      deployments: { ...valid, [name]: [deployment({ id: 950, environment: name, creator, createdAt: "2026-10-10T10:00:00Z" })] },
      statuses: { 800: [wkStatus()], 950: [deploymentStatus({ environment: name, creator })] },
    });
    assert.equal(live.decision.code, "closed-completed", name);
    assert.ok(!live.client.log.some((entry) => entry.includes("/deployments/950/")), name);
  }
  // a forged newer Deployment in the Workers environment (another creator, or another task) is the newest and stalls too
  await workersUntrusted("Workers by a person", {
    deployments: { [WORKERS_APP]: [wkDeployment({ id: 801, creator: "someone", createdAt: "2026-10-10T10:00:00Z" }), wkDeployment()] },
    statuses: { 800: [wkStatus()], 801: [wkStatus({ id: 8010, creator: "someone" })] },
  }, "creator-mismatch");
  await workersUntrusted("Workers with another task", {
    deployments: { [WORKERS_APP]: [wkDeployment({ id: 801, task: "deploy", createdAt: "2026-10-10T10:00:00Z" }), wkDeployment()] },
    statuses: { 800: [wkStatus()], 801: [wkStatus({ id: 8010 })] },
  }, "task-mismatch");
});

test(".github#337: forged Workers payloads never close (run_id a string, app SHA, www index_sha256 null)", async () => {
  const base = workersPayload();
  const app = base.workers["chipin-app"];
  const www = base.workers["chipin-www"];
  for (const [label, payload, reason] of [
    ["run_id as a number", { ...base, run_id: WK_RUN }, "payload-run-id-not-a-string"],
    ["run_id not decimal", { ...base, run_id: "7000x" }, "payload-run-id-not-a-string"],
    ["no payload", null, "payload-keys-mismatch"],
    ["payload as a string", JSON.stringify(base), "payload-keys-mismatch"],
    ["extra key", { ...base, image: "x" }, "payload-keys-mismatch"],
    ["missing reanchored", (({ reanchored: _r, ...rest }) => rest)(base), "payload-keys-mismatch"],
    ["reanchored not a mapping", { ...base, reanchored: [] }, "payload-keys-mismatch"],
    ["another workflow path", { ...base, path: ".github/workflows/forge.yml" }, "payload-path-mismatch"],
    ["payload sha is not the Deployment sha", { ...base, sha: OLD_RECEIPT_SHA, tag: base.tag, workers: { ...base.workers, "chipin-app": { ...app, sha: OLD_RECEIPT_SHA } } }, "payload-sha-mismatch"],
    ["the site's SHA as the app SHA", { ...base, workers: { ...base.workers, "chipin-app": { ...app, sha: SITE_SHA } } }, "payload-app-sha-mismatch"],
    ["the app's tag differs", { ...base, workers: { ...base.workers, "chipin-app": { ...app, tag: "v9.9.9" } } }, "payload-app-sha-mismatch"],
    ["unknown kind", { ...base, kind: "hotfix" }, "payload-kind-unknown"],
    ["unknown targets", { ...base, targets: "www" }, "payload-targets-unknown"],
    ["a Worker missing", { ...base, workers: { "chipin-app": app, "chipin-site": base.workers["chipin-site"] } }, "payload-workers-mismatch"],
    ["another Worker", { ...base, workers: { ...base.workers, "chipin-api": app } }, "payload-workers-mismatch"],
    ["a Worker entry with an extra key", { ...base, workers: { ...base.workers, "chipin-site": { ...base.workers["chipin-site"], note: 1 } } }, "payload-workers-mismatch"],
    ["a Worker sha unreadable", { ...base, workers: { ...base.workers, "chipin-www": { ...www, sha: "main" } } }, "payload-workers-mismatch"],
    ["www index_sha256 not null", { ...base, workers: { ...base.workers, "chipin-www": { ...www, index_sha256: "c".repeat(64) } } }, "payload-index-mismatch"],
    ["app index_sha256 null", { ...base, workers: { ...base.workers, "chipin-app": { ...app, index_sha256: null } } }, "payload-index-mismatch"],
  ]) {
    const { client } = await workersUntrusted(label, { deployments: { [WORKERS_APP]: [wkDeployment({ payload })] } }, reason);
    assert.ok(!client.log.some((entry) => entry.includes("/actions/")), label + ": rejected before any run read");
  }
  // verifyWorkflowRunReceipt applies the rule only with a registry payload rule; an unknown rule never passes
  const verdict = { valid: true, receipt: { deploymentId: 800, sha: RECEIPT_SHA }, newestStatus: wkStatus() };
  const unknown = await verifyWorkflowRunReceipt(wkDeployment(), verdict, { evidence: { ...WORKERS_EVIDENCE, payload: "other" }, citations: new Map() });
  assert.deepEqual([unknown.valid, unknown.reason], [false, "payload-rule-unknown"]);
});

test(".github#337: a Workers run on a tag named master (head_branch master, head_sha off master) never closes", async () => {
  // the valid case: head_sha RUN_HEAD is on the master head HEAD, compared before any job read
  const { client: valid, decision } = await workersDecision();
  assert.equal(decision.code, "closed-completed");
  assert.ok(valid.log.includes("GET /repos/" + FE + "/compare/" + RUN_HEAD + "..." + HEAD), "head_sha is compared with the master head");
  assert.ok(valid.log.includes("GET /repos/" + FE + "/commits/heads/master"), "the master head is read as refs/heads/master");
  const offMaster = [MERGE + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, MERGE + "..." + RECEIPT_SHA];
  const { client } = await workersUntrusted("tag named master", { ancestry: offMaster }, "run-head-not-on-integration-branch");
  assert.ok(!client.log.some((entry) => entry.includes("/jobs?")), "no job read for a run off master");
  await workersUntrusted("head commit gone", { compareErrors: { [RUN_HEAD + "..." + HEAD]: "GET /compare -> 404: No commit found" } },
    "run-head-not-on-integration-branch");
  await workersUntrusted("no head_sha", { runs: { [WK_RUN]: wkRun({ head_sha: "master" }) } }, "run-head-unreadable");
  // any other compare error fails closed: the Issue stays open as unreadable
  const { client: flaky, decision: unreadable } = await workersDecision({ compareErrors: { [RUN_HEAD + "..." + HEAD]: "GET /compare -> 502: Bad Gateway" } });
  assert.equal(unreadable.code, "production-evidence-unreadable");
  assert.deepEqual(closes(flaky), []);
});

test(".github#337: Workers receipts are accepted only through verifyWorkflowRunReceipt (path, event, branch, job, notice, log_url)", async () => {
  const runCase = (run) => ({ runs: { [WK_RUN]: wkRun(run) } });
  for (const [label, options, reason] of [
    ["a branch workflow", runCase({ head_branch: "feat/forge" }), "run-branch-mismatch"],
    ["another workflow file", runCase({ path: ".github/workflows/release.yml" }), "run-workflow-mismatch"],
    ["push event", runCase({ event: "push" }), "run-event-mismatch"],
    ["run of another repository", runCase({ head_repository: { full_name: "someone/chipin-frontend" } }), "run-repository-mismatch"],
    ["run missing", { runs: {} }, "run-not-found"],
    ["another job name", { jobs: { [WK_RUN]: wkJobs({ receiptJob: { name: "verify" } }) } }, "receipt-job-missing"],
    ["no receipt notice", { jobLogs: { [WK_RUN * 10 + 1]: [] } }, "receipt-job-output-missing"],
    ["the informational notice only", { jobLogs: { [WK_RUN * 10 + 1]: ["Workers receipt: deployment 801 for " + SITE_SHA + " (chipin-site, informational)"] } }, "receipt-job-output-missing"],
    ["two receipt notices", { jobLogs: { [WK_RUN * 10 + 1]: [receiptNotice(800, RECEIPT_SHA), receiptNotice(800, RECEIPT_SHA)] } }, "receipt-job-output-ambiguous"],
    ["notice of another deployment", { jobLogs: { [WK_RUN * 10 + 1]: [receiptNotice(799, RECEIPT_SHA)] } }, "receipt-job-output-mismatch"],
    ["log_url is not the run URL", { statuses: { 800: [wkStatus({ logUrl: WK_RUN_URL(WK_RUN) + "/job/1" })] } }, "status-log-url-mismatch"],
    ["created outside the job", { jobs: { [WK_RUN]: wkJobs({ receiptJob: { completed_at: "2026-10-09T10:04:00Z" } }) } }, "outside-job-window"],
    ["status by another creator", { statuses: { 800: [wkStatus({ creator: "someone" })] } }, "status-creator-mismatch"],
  ]) await workersUntrusted(label, options, reason);
});

test(".github#337: an inactive status ends production (kind=rollback)", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // the newest Workers receipt marked inactive: Issues wait (live record: Workers only; generic list: even though an
  // older platform receipt contains the merge, there is no fallback to it)
  const inactive = {
    deployments: { [PLATFORM_PRODUCTION]: [platformReceipt()], [WORKERS_APP]: [wkDeployment()] },
    statuses: { 900: [platformStatus()], 800: [wkStatus({ id: 8001, state: "inactive", createdAt: "2026-10-12T10:00:00Z" }), wkStatus()] },
  };
  await workersUntrusted("newest Workers receipt inactive", inactive, "newest-status-inactive");
  await workersUntrusted("newest Workers receipt inactive (two kinds)", { registry: two, ...inactive }, "newest-status-inactive");
  // the next platform deploy writes a newer platform[bot] receipt: that one counts
  const { decision } = await workersDecision({
    registry: two,
    ...inactive,
    deployments: { ...inactive.deployments, [PLATFORM_PRODUCTION]: [platformReceipt({ id: 901, createdAt: "2026-10-13T10:00:00Z" }), platformReceipt()] },
    statuses: { ...inactive.statuses, 901: [platformStatus({ id: 9010, createdAt: "2026-10-13T10:01:00Z" })] },
  });
  assert.equal(decision.code, "closed-completed");
  assert.match(decision.detail, /production receipt deployment 901 /u);
});

test(".github#337 S1: a site-only run writes a fresh app receipt (app SHA carried forward); site and www receipts are ignored", async () => {
  const siteRun = 7001;
  const app = wkDeployment({ id: 810, runId: siteRun, createdAt: "2026-10-10T10:05:00Z", payload: workersPayload({ runId: siteRun, targets: "site" }) });
  // informational receipts of the same run, written before the app receipt (producer order, chipin-frontend#1325,
  // spec §6.2), in their own environments (and listed by mistake under the app environment's answer: matched by exact
  // name, never counted)
  const site = wkDeployment({ id: 808, runId: siteRun, sha: SITE_SHA, environment: WORKERS_SITE, createdAt: "2026-10-10T10:04:57Z", payload: { run_id: String(siteRun), worker: "chipin-site" } });
  const www = wkDeployment({ id: 809, runId: siteRun, sha: SITE_SHA, environment: WORKERS_WWW, createdAt: "2026-10-10T10:04:58Z", payload: { run_id: String(siteRun), worker: "chipin-www" } });
  const { client, decision } = await workersDecision({
    deployments: { [WORKERS_APP]: [app, www, site, wkDeployment()], [WORKERS_SITE]: [site], [WORKERS_WWW]: [www] },
    statuses: { 800: [wkStatus()], 810: [wkStatus({ id: 8100, runId: siteRun, createdAt: "2026-10-10T10:05:01Z" })] },
    runs: { [WK_RUN]: wkRun(), [siteRun]: wkRun({ id: siteRun, created_at: "2026-10-10T10:00:00Z", run_started_at: "2026-10-10T10:00:00Z", updated_at: "2026-10-10T10:06:00Z" }) },
    jobs: { [siteRun]: wkJobs({ runId: siteRun, receiptJob: { started_at: "2026-10-10T10:00:10Z", completed_at: "2026-10-10T10:05:30Z" } }) },
    jobLogs: { [siteRun * 10 + 1]: ["Workers receipt: deployment 808 for " + SITE_SHA + " (chipin-site, informational)",
      "Workers receipt: deployment 809 for " + SITE_SHA + " (chipin-www, informational)", receiptNotice(810, RECEIPT_SHA)] },
  });
  assert.equal(decision.code, "closed-completed");
  assert.equal(decision.evidence.pullRequests[0].receipt.deploymentId, 810);
  assert.ok(!client.log.some((entry) => /deployments\/(808|809)\//u.test(entry)), "site and www receipts are never validated");
  assert.ok(!client.log.some((entry) => entry.includes("chipin-site&") || entry.includes("chipin-www&")), "their environments are never read");
});

test(".github#337 S1: a failed or running newer release-after-promote run, and a re-run, keep Issues open", async () => {
  // a newer run that failed (verify failure, no receipt) or is still running: the receipt run is not the newest
  for (const [label, newer] of [
    ["failed newer run", wkRun({ id: 7001, conclusion: "failure", created_at: "2026-10-10T10:00:00Z", updated_at: "2026-10-10T10:02:00Z" })],
    ["cancelled newer run", wkRun({ id: 7001, conclusion: "cancelled", created_at: "2026-10-10T10:00:00Z", updated_at: "2026-10-10T10:02:00Z" })],
    ["running newer run", wkRun({ id: 7001, status: "in_progress", conclusion: null, created_at: "2026-10-10T10:00:00Z", updated_at: "2026-10-10T10:02:00Z" })],
    ["newer run on a branch", wkRun({ id: 7001, head_branch: "feat/forge", created_at: "2026-10-10T10:00:00Z" })],
  ]) await workersUntrusted(label, { runs: { [WK_RUN]: wkRun(), 7001: newer } }, "run-not-newest-deploy");
  // a re-run of the receipt run: attempt 2 refuses to write and fails, so the run's conclusion is no longer success
  await workersUntrusted("re-run of the receipt run", { runs: { [WK_RUN]: wkRun({ run_attempt: 2, conclusion: "failure", updated_at: "2026-10-09T11:00:00Z" }) } },
    "run-conclusion-failure");
  // a re-run of an older run after the receipt run was created (same run_number as before, so not "newer")
  await workersUntrusted("re-run of an older run", {
    runs: { [WK_RUN]: wkRun(), 6990: wkRun({ id: 6990, run_attempt: 2, conclusion: "failure", created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-09T10:30:00Z" }) },
  }, "rerun-after-receipt");
  // a second receipt that cites the same run voids both (counted within the Workers environment only)
  await workersUntrusted("run cited twice", {
    deployments: { [WORKERS_APP]: [wkDeployment({ id: 801, createdAt: "2026-10-09T10:05:10Z" }), wkDeployment()] },
    statuses: { 800: [wkStatus()], 801: [wkStatus({ id: 8010 })] },
  }, "run-id-cited-twice");
});

// .github#334 kept for the per-environment record (owner decision on #338): production time is bounded below by the
// created_at of the first Deployment of any kind created after the latest linked merge
const reopenNode = (closedAt, reopenedAt, extra = []) => ({
  ...receiptNode(),
  timelineItems: {
    totalCount: 2 + extra.length,
    nodes: [{ __typename: "ClosedEvent", createdAt: closedAt }, { __typename: "ReopenedEvent", createdAt: reopenedAt }, ...extra],
  },
});

test(".github#337/#334: an early close then reopen is ignored when the close came before the first post-merge Deployment", async () => {
  // merge 10-01, human close 10-02, reopened 10-11; the first Deployment after the merge is the Workers receipt (10-09)
  const { client, decision } = await workersDecision({ nodes: [reopenNode("2026-10-02T10:00:00Z", "2026-10-11T10:00:00Z")] });
  assert.equal(decision.code, "closed-completed");
  assert.match(decision.detail, /production receipt deployment 800 /u);
  assert.equal(closes(client).length, 1);
  // the early close comment and the conformance remedy say so again for the list form
  const live = (await liveRegistry()).repositories.find((profile) => profile.repository === FE);
  const comment = renderEarlyCloseComment(live, { pending: [{ number: 200, mergeCommitSha: MERGE_2 }] }, "x");
  assert.match(comment, /Reopen it if it should stay open until production\. The completion engine then closes it after the release: a reopen that undoes this close is not a scope change, unless another linked PR merged in between or a production deployment was made between the merge and this close \(then a reopen needs a fresh linked PR\); a title change or an edit of Problem, Outcome or Acceptance is\./u);
  assert.doesNotMatch(comment, /Reopen it only if the work is not done/u);
});

test(".github#337/#334: a close at or after the first post-merge Deployment counts the reopen (Workers first)", async () => {
  for (const closedAt of ["2026-10-09T10:05:00Z", "2026-10-09T10:06:00Z", "2026-10-10T10:00:00Z"]) {
    const { client, decision } = await workersDecision({ nodes: [reopenNode(closedAt, "2026-10-11T10:00:00Z")] });
    assert.equal(decision.code, "scope-changed-after-implementation", closedAt);
    assert.match(decision.detail, new RegExp("after a close at " + closedAt + "; the close they undo came at or after the first Deployment after the merge \\(2026-10-09T10:05:00Z\\)", "u"), closedAt);
    assert.equal(closes(client).length, 0, closedAt);
  }
  // one second before the Workers Deployment: ignored
  const { decision } = await workersDecision({ nodes: [reopenNode("2026-10-09T10:04:59Z", "2026-10-11T10:00:00Z")] });
  assert.equal(decision.code, "closed-completed");
});

test(".github#337/#334: platform first, Workers newest; Workers first, platform newest: the first post-merge Deployment bounds it", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // a platform receipt (10-04) is the first post-merge Deployment, the Workers receipt (10-09) is the newest and is validated
  const platformFirst = (closedAt) => workersDecision({
    registry: two,
    nodes: [reopenNode(closedAt, "2026-10-11T10:00:00Z")],
    deployments: { [PLATFORM_PRODUCTION]: [platformReceipt({ id: 901, createdAt: "2026-10-04T10:00:00Z" })], [WORKERS_APP]: [wkDeployment()] },
  });
  const counted = await platformFirst("2026-10-05T10:00:00Z");
  assert.equal(counted.decision.code, "scope-changed-after-implementation");
  assert.match(counted.decision.detail, /at or after the first Deployment after the merge \(2026-10-04T10:00:00Z\)/u);
  assert.ok(!counted.client.log.some((entry) => entry.includes("/deployments/901/statuses")), "the bound needs no status read");
  const ignored = await platformFirst("2026-10-03T10:00:00Z");
  assert.equal(ignored.decision.code, "closed-completed");
  assert.match(ignored.decision.detail, /production receipt deployment 800 /u);

  // Workers receipt (10-09) first, a later valid platform receipt (10-12) is the newest receipt
  const workersFirst = (closedAt) => workersDecision({
    registry: two,
    nodes: [reopenNode(closedAt, "2026-10-13T10:00:00Z")],
    deployments: { [PLATFORM_PRODUCTION]: [platformReceipt({ id: 902, createdAt: "2026-10-12T10:00:00Z" })], [WORKERS_APP]: [wkDeployment()] },
    statuses: { 800: [wkStatus()], 902: [platformStatus({ id: 9020, createdAt: "2026-10-12T10:01:00Z" })] },
  });
  const afterWorkers = await workersFirst("2026-10-10T10:00:00Z");
  assert.equal(afterWorkers.decision.code, "scope-changed-after-implementation");
  assert.match(afterWorkers.decision.detail, /at or after the first Deployment after the merge \(2026-10-09T10:05:00Z\)/u);
  const beforeWorkers = await workersFirst("2026-10-08T10:00:00Z");
  assert.equal(beforeWorkers.decision.code, "closed-completed");
  assert.match(beforeWorkers.decision.detail, /production receipt deployment 902 /u);
});

test(".github#337/#334: several PRs: the bound is the first Deployment after the latest merge, not the first one", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // PR A merges 10-01, a platform Deployment 10-02, PR B merges 10-03, human close 10-04, the Workers receipt 10-09:
  // the bound is 10-09 (after PR B), so the reopen is ignored
  const twoPrs = (closedAt) => workersDecision({
    registry: two,
    nodes: [{
      ...reopenNode(closedAt, "2026-10-11T10:00:00Z"),
      closedByPullRequestsReferences: { totalCount: 2, nodes: [receiptPrNode(101), receiptPrNode(102, MERGE_2, { mergedAt: "2026-10-03T10:00:00Z" })] },
    }],
    deployments: { [PLATFORM_PRODUCTION]: [platformReceipt({ id: 906, createdAt: "2026-10-02T10:00:00Z" })], [WORKERS_APP]: [wkDeployment()] },
    ancestry: [MERGE + "..." + HEAD, MERGE_2 + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, RUN_HEAD + "..." + HEAD,
      MERGE + "..." + RECEIPT_SHA, MERGE_2 + "..." + RECEIPT_SHA],
  });
  const ignored = await twoPrs("2026-10-04T10:00:00Z");
  assert.equal(ignored.decision.code, "closed-completed");
  assert.equal(closes(ignored.client).length, 1);
  // a close at the Workers receipt time counts (bound 10-09, not 10-02)
  const counted = await twoPrs("2026-10-09T10:05:00Z");
  assert.equal(counted.decision.code, "scope-changed-after-implementation");
  assert.match(counted.decision.detail, /at or after the first Deployment after the merge \(2026-10-09T10:05:00Z\)/u);
});

test(".github#337/#334: a forged early Deployment by another login only moves the bound earlier (fail closed)", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // a write user creates a Deployment in a platform environment (10-04) before the close (10-05): the reopen now counts
  for (const forged of [
    { [PLATFORM_PRODUCTION]: [platformReceipt({ id: 903, creator: "mallory", createdAt: "2026-10-04T10:00:00Z" })] },
    { Production: [deployment({ id: 904, creator: "github-actions[bot]", sha: OLD_RECEIPT_SHA, createdAt: "2026-10-04T10:00:00Z" })] },
  ]) {
    const { client, decision } = await workersDecision({
    registry: two,
      nodes: [reopenNode("2026-10-05T10:00:00Z", "2026-10-11T10:00:00Z")],
      deployments: { [WORKERS_APP]: [wkDeployment()], ...forged },
    });
    assert.equal(decision.code, "scope-changed-after-implementation");
    assert.match(decision.detail, /at or after the first Deployment after the merge \(2026-10-04T10:00:00Z\)/u);
    assert.equal(closes(client).length, 0);
  }
  // the same Issue without the forgery is closed (the bound is the Workers receipt)
  const { decision } = await workersDecision({ registry: two, nodes: [reopenNode("2026-10-05T10:00:00Z", "2026-10-11T10:00:00Z")] });
  assert.equal(decision.code, "closed-completed");
  // the live record (.github#348): only the Workers environment bounds it; a Deployment in an old Vercel name is not
  // read, a forged one in the Workers environment still moves the bound earlier
  const liveOld = await workersDecision({
    nodes: [reopenNode("2026-10-05T10:00:00Z", "2026-10-11T10:00:00Z")],
    deployments: { [WORKERS_APP]: [wkDeployment()], Production: [deployment({ id: 904, creator: "vercel[bot]", createdAt: "2026-10-04T10:00:00Z" })] },
  });
  assert.equal(liveOld.decision.code, "closed-completed");
  const liveForged = await workersDecision({
    nodes: [reopenNode("2026-10-05T10:00:00Z", "2026-10-11T10:00:00Z")],
    deployments: { [WORKERS_APP]: [wkDeployment(), wkDeployment({ id: 799, runId: 6990, creator: "mallory", sha: OLD_RECEIPT_SHA, createdAt: "2026-10-04T10:00:00Z" })] },
  });
  assert.equal(liveForged.decision.code, "scope-changed-after-implementation");
  assert.match(liveForged.decision.detail, /at or after the first Deployment after the merge \(2026-10-04T10:00:00Z\)/u);
  // a Deployment created before the merge is no bound
  const before = await workersDecision({
    registry: two,
    nodes: [reopenNode("2026-10-05T10:00:00Z", "2026-10-11T10:00:00Z")],
    deployments: { [WORKERS_APP]: [wkDeployment()], [PLATFORM_PRODUCTION]: [platformReceipt({ id: 905, creator: "mallory", createdAt: "2026-09-30T10:00:00Z" })] },
  });
  assert.equal(before.decision.code, "closed-completed");
});

test(".github#337/#334: a cut-off Deployment window, a merge in between, a rename or a text edit count the reopen", async () => {
  const two = await twoKindRegistry(); // the generic list: a platform entry next to the Workers entry
  // truncated, but the oldest Deployment read in the cut-off environment predates the merge: every Deployment after the
  // merge was read, so the bound is known (the .github#334 truncatedOldest rule) and the early close is ignored
  const full = Array.from({ length: RECEIPT_PAGE_SIZE * RECEIPT_MAX_PAGES }, (_, n) => platformReceipt({ id: 5000 + n, createdAt: "2026-09-01T10:00:00Z" }));
  const cutOld = await workersDecision({
    registry: two,
    nodes: [reopenNode("2026-10-02T10:00:00Z", "2026-10-11T10:00:00Z")],
    deployments: { [WORKERS_APP]: [wkDeployment()], [PLATFORM_PRODUCTION]: full },
  });
  assert.equal(cutOld.receipt.productionEvidence.truncated, true);
  assert.equal(cutOld.decision.code, "closed-completed");
  // truncated and the oldest Deployment read is after the merge: older ones beyond the window may be after it too,
  // so the bound is unknown and the reopen counts
  const fullAfterMerge = full.map((entry) => ({ ...entry, created_at: "2026-10-03T10:00:00Z" }));
  const cut = await workersDecision({
    registry: two,
    nodes: [reopenNode("2026-10-01T12:00:00Z", "2026-10-11T10:00:00Z")],
    deployments: { [WORKERS_APP]: [wkDeployment()], [PLATFORM_PRODUCTION]: fullAfterMerge },
  });
  assert.equal(cut.receipt.productionEvidence.truncated, true);
  assert.equal(cut.decision.code, "scope-changed-after-implementation");
  assert.match(cut.decision.detail, /the time the merges reached production is unknown/u);
  // the same window without the reopen still closes (newest receipt valid)
  const cutNoReopen = await workersDecision({ registry: two, deployments: { [WORKERS_APP]: [wkDeployment()], [PLATFORM_PRODUCTION]: fullAfterMerge } });
  assert.equal(cutNoReopen.decision.code, "closed-completed");

  // a linked PR merged between the close and the reopen: counts (the #178 floor), no bound needed
  const twoPrs = await workersDecision({
    registry: two,
    nodes: [{
      ...reopenNode("2026-10-02T10:00:00Z", "2026-10-05T10:00:00Z"),
      closedByPullRequestsReferences: { totalCount: 2, nodes: [receiptPrNode(101), receiptPrNode(102, MERGE_2, { mergedAt: "2026-10-04T10:00:00Z" })] },
    }],
    ancestry: [MERGE + "..." + HEAD, MERGE_2 + "..." + HEAD, RECEIPT_SHA + "..." + HEAD, OLD_RECEIPT_SHA + "..." + HEAD, RUN_HEAD + "..." + HEAD,
      MERGE + "..." + RECEIPT_SHA, MERGE_2 + "..." + RECEIPT_SHA],
  });
  assert.equal(twoPrs.decision.code, "scope-changed-after-implementation");
  assert.match(twoPrs.decision.detail, /reopened at 2026-10-05T10:00:00Z/u);
  assert.equal(closes(twoPrs.client).length, 0);

  // a title rename after the merge counts, next to an otherwise ignored reopen
  const renamed = await workersDecision({
    registry: two,
    nodes: [reopenNode("2026-10-02T10:00:00Z", "2026-10-03T10:00:00Z", [{ __typename: "RenamedTitleEvent", createdAt: "2026-10-04T10:00:00Z" }])],
  });
  assert.equal(renamed.decision.code, "scope-changed-after-implementation");
  assert.match(renamed.decision.detail, /title changed at 2026-10-04T10:00:00Z/u);
});

test(".github#337/#334: the list-form bound (createLatestReceiptResolver) fails closed on unreadable times", async () => {
  const deployments = [
    { id: 3, environment: WORKERS_APP, created_at: "2026-10-09T10:00:00Z" },
    { id: 2, environment: PLATFORM_PRODUCTION, created_at: "2026-10-04T10:00:00Z" },
    { id: 1, environment: "Production", created_at: "2026-09-30T10:00:00Z" },
  ];
  const make = (options) => createLatestReceiptResolver({ deployments, validate: async () => ({ valid: false }), containsCommit: async () => true, ...options });
  assert.equal(make({}).findEarliestReceipt, undefined, "no bound without boundByFirstDeployment (the workflow-run mapping record)");
  const bound = make({ boundByFirstDeployment: true });
  assert.deepEqual(await bound.findEarliestReceipt(MERGE, "2026-10-01T10:00:00Z"),
    { receipt: { deploymentId: 2, environment: PLATFORM_PRODUCTION, createdAt: "2026-10-04T10:00:00Z" }, complete: true, firstDeployment: true });
  // a Deployment created in the merge second counts as after the merge
  assert.equal((await bound.findEarliestReceipt(MERGE, "2026-10-04T10:00:00Z")).receipt.deploymentId, 2);
  assert.deepEqual(await bound.findEarliestReceipt(MERGE, "2026-10-10T10:00:00Z"), { receipt: null, complete: true, firstDeployment: true });
  assert.deepEqual(await bound.findEarliestReceipt(MERGE, null), { receipt: null, complete: false, firstDeployment: true });
  // cut off: complete only when every cut-off name's oldest Deployment read predates the merge
  for (const [truncatedOldest, complete] of [
    [[], false], [["2026-09-30T10:00:00Z"], true], [["2026-09-30T10:00:00Z", "2026-10-02T10:00:00Z"], false],
    [["2026-10-01T10:00:00Z"], false], [[null], false],
  ]) {
    const answer = await make({ boundByFirstDeployment: true, truncated: true, truncatedOldest }).findEarliestReceipt(MERGE, "2026-10-01T10:00:00Z");
    assert.equal(answer.complete, complete, JSON.stringify(truncatedOldest));
    assert.equal(answer.receipt?.deploymentId ?? null, complete ? 2 : null, JSON.stringify(truncatedOldest));
  }
  const unreadable = createLatestReceiptResolver({
    deployments: [{ id: 4, created_at: "soon" }, ...deployments], validate: async () => ({ valid: false }), containsCommit: async () => true, boundByFirstDeployment: true,
  });
  assert.deepEqual(await unreadable.findEarliestReceipt(MERGE, "2026-10-01T10:00:00Z"), { receipt: null, complete: false, firstDeployment: true });
});

test(".github#337: a per-environment record the engine cannot apply is refused before any read", async () => {
  const registry = await liveRegistry();
  const withEvidence = (productionEvidence) => ({
    ...registry,
    repositories: registry.repositories.map((profile) => (profile.repository === FE ? { ...profile, productionEvidence } : profile)),
  });
  const platform = { environment: PLATFORM_ENVIRONMENTS, creator: "platform[bot]" };
  const { verifier: _v, task: _t, workflow: _w, branch: _b, job: _j, payload: _p, ...bare } = WORKERS_EVIDENCE;
  for (const [label, evidence, message] of [
    ["github-actions[bot] without the verifier", [platform, bare], /github-actions\[bot\] needs verifier workflow-run/u],
    ["github-actions[bot] without the verifier, mapping form", bare, /github-actions\[bot\] needs verifier workflow-run/u],
    ["a name in two entries", [platform, { ...WORKERS_EVIDENCE, environment: PLATFORM_PRODUCTION }], /more than one productionEvidence entry/u],
    ["verifier without its keys", [platform, { ...WORKERS_EVIDENCE, job: undefined }], /without verifier workflow-run/u],
    ["verifier branch is not the integration branch", [platform, { ...WORKERS_EVIDENCE, branch: "release" }], /branch release is not the integration branch master/u],
    ["an empty list", [], /without productionEvidence/u],
  ]) {
    const client = workersClient();
    await assert.rejects(() => runCompletion(client, { repository: FE, registry: withEvidence(evidence), reconcileProjectStatus: false }),
      (error) => error instanceof CompletionBlocked && error.code === "PRODUCTION_EVIDENCE_UNDECLARED" && message.test(error.message), label);
    assert.ok(!client.log.some((entry) => entry.includes("/deployments")), label);
  }
});

// .github#350: every engine path judges scope by the contract sections only (shared isSameScopeText).
const CONTRACT = "## Problem\n\nNo desktop shell.\n\n## Outcome\n\nA three-pane shell.\n\n## Acceptance\n\n- [ ] Panes render.\n\n"
  + "## Dependencies\n\nParent: ChipIn-one/chipin-frontend#1357\n\n## References\n\nDesign: https://claude.ai/artifact/old#d1235\n";
const DESIGN_MOVED = CONTRACT.replace("artifact/old", "artifact/new");
const OUTCOME_CHANGED = DESIGN_MOVED.replace("A three-pane shell.", "A two-pane shell.");

test("integration-merge and deployment-receipt: text outside Problem/Outcome/Acceptance is not a scope change (#350)", async () => {
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(CONTRACT, DESIGN_MOVED)), context())).action,
    "close-completed");
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(CONTRACT, OUTCOME_CHANGED)), context())).code,
    "scope-changed-after-implementation");
  // a missing contract heading fails closed
  assert.equal((await evaluateIssueForIntegrationCompletion(issue(relationshipEdit(CONTRACT.replace("## Outcome\n", ""),
    DESIGN_MOVED.replace("## Outcome\n", ""))), context())).code, "scope-changed-after-implementation");

  const receiptContext = context({ repository: FE, findReceipt: async () => null });
  const pr = linkedPr({ repository: FE, headRepository: FE });
  assert.equal((await evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], ...relationshipEdit(CONTRACT, DESIGN_MOVED) }), receiptContext)).code, "awaiting-production");
  assert.equal((await evaluateIssueForDeploymentReceiptCompletion(
    issue({ linkedPullRequests: [pr], ...relationshipEdit(CONTRACT, OUTCOME_CHANGED) }), receiptContext)).code,
  "scope-changed-after-implementation");
});

test("awaiting release: a Design-line rewrite keeps the candidate eligible, a contract edit does not (#350)", async () => {
  const candidate = (after) => feCandidate({ lastEditedAt: "2026-10-03T10:00:00Z", scopeHistory: { ...READABLE_HISTORY, bodyRevisions: [
    { editedAt: "2026-09-01T10:00:00Z", body: CONTRACT },
    { editedAt: "2026-10-03T10:00:00Z", body: after },
  ] } });
  assert.deepEqual(await evaluateAwaitingReleaseCandidate(candidate(DESIGN_MOVED), { repository: FE }), { eligible: true });
  assert.equal((await evaluateAwaitingReleaseCandidate(candidate(OUTCOME_CHANGED), { repository: FE })).code,
    "scope-changed-after-implementation");
});

// --- which linked pull requests count (.github#457) ---------------------------------------------------
const LINKED_RELEASE = {
  number: 20, merged_at: "2026-10-02T10:00:00Z", base: { ref: "main" }, html_url: "https://github.com/ChipIn-one/chipin-frontend/pull/20",
  head: { ref: "dev", sha: RECEIPT_SHA, repo: { full_name: FE } },
};
// one Issue per strategy that closes with its own merged PR
const LINKED_STRATEGIES = {
  "integration-merge": { repository: ORG, node: () => candidateNode(), client: (nodes) => fakeClient({ nodes }), registry: async () => loadRegistry() },
  "deployment-receipt": { repository: FE, node: () => receiptNode(), client: (nodes) => receiptClient({ nodes }), registry: receiptRegistry },
  "production-merge": {
    repository: FE, node: () => feCandidateNode(), registry: async () => legacyFrontendRegistry(),
    client: (nodes) => {
      const client = projectClient({ nodes });
      const { listAll } = client;
      client.listAll = async (path) => (path.includes("/pulls?state=closed&base=main") ? [LINKED_RELEASE] : listAll(path));
      return client;
    },
  },
};

for (const [strategy, setup] of Object.entries(LINKED_STRATEGIES)) {
  test(strategy + ": only the linked pull requests that count decide", async () => {
    const { repository } = setup;
    const decide = async (extra, { hidden = 0, own = true } = {}) => {
      const node = setup.node();
      const connection = node.closedByPullRequestsReferences;
      const nodes = [...(own ? connection.nodes : []), ...extra];
      const client = setup.client([{ ...node, closedByPullRequestsReferences: { totalCount: nodes.length + hidden, nodes } }]);
      const receipt = await runCompletion(client, { repository, registry: await setup.registry(), reconcileProjectStatus: false });
      assert.equal(receipt.strategy, strategy);
      const { decision } = receipt.results[0];
      assert.equal(mutations(client).length, decision.action === "closed" ? 1 : 0);
      return decision;
    };
    const other = (fields = {}) => ({
      number: 77, url: "https://github.com/" + repository + "/pull/77", state: "OPEN", baseRefName: "master", headRefName: "topic",
      headRefOid: "3".repeat(40), mergeCommit: null, mergedAt: null, author: { __typename: "User", login: "external-user" },
      repository: { nameWithOwner: repository }, headRepository: { nameWithOwner: "external-user/copy" }, ...fields,
    });
    const elsewhere = { repository: { nameWithOwner: "external-user/copy" } };
    const sameRepository = { headRepository: { nameWithOwner: repository } };

    assert.equal((await decide([])).action, "closed", "the fixture closes");
    for (const [label, extra] of Object.entries({
      open: other(), closed: other({ state: "CLOSED" }), "deleted author and head": other({ author: null, headRepository: null }),
      "another repository": other(elsewhere), "merged in another repository": other({ ...elsewhere, state: "MERGED", mergedAt: "2026-10-01T10:00:00Z" }),
    })) assert.equal((await decide([extra])).action, "closed", label);

    const { author, ...noAuthor } = other();
    const { headRepository, ...noHead } = other();
    for (const [label, extra] of Object.entries({
      "merged here": other({ state: "MERGED", mergedAt: "2026-10-01T10:00:00Z", mergeCommit: { oid: MERGE } }),
      "known author": other({ author: { __typename: "User", login: "syllik" } }),
      Dependabot: other({ ...sameRepository, author: { __typename: "Bot", login: "dependabot" } }),
      "same repository": other(sameRepository),
      "no author field": noAuthor,
      "no head repository field": noHead,
    })) {
      const decision = await decide([extra]);
      assert.equal(decision.action, "leave-open", label);
      assert.match(decision.detail, /#77/u, label);
    }

    const incomplete = await decide([other(), other({ number: 78 })], { hidden: 1 });
    assert.equal(incomplete.code, "ambiguous-development");
    assert.match(incomplete.detail, /read 1 of 2 linked PR/u);
    assert.equal((await decide([null])).code, "ambiguous-development", "a row without data is not left out");
    assert.equal((await decide([other()], { own: false })).code, "missing-development");
  });
}
