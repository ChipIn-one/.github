import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { completionFailures, completionOptionsFromEnv, formatCompletionSummary, runCompletion } from "./completion.mjs";
import { loadRegistry } from "./registry.mjs";
import {
  RELEASED_OPEN_LIST_LABEL, RELEASED_OPEN_LIST_MARKER, TEMPORARY_REFUSALS, inertTitle, publicErrorText,
  renderReleasedOpenList, selectReleasedOpenIssues,
} from "./released-open-list.mjs";

const FE = "ChipIn-one/chipin-frontend";
const HEAD = "a".repeat(40);
const RECEIPT = "b".repeat(40);
const RELEASED = "1".repeat(40);
const PENDING = "2".repeat(40);
const LIST = 900;

// the frontend record with one plain receipt mapping: any valid receipt that contains the merge counts
const registry = (() => {
  const live = loadRegistry();
  return {
    ...live,
    repositories: live.repositories.map((profile) => (profile.repository === FE
      ? { ...profile, productionEvidence: { environment: "Production", creator: "platform[bot]" } } : profile)),
  };
})();

const pr = (number, sha = RELEASED) => ({
  number, state: "MERGED", mergedAt: "2026-10-01T10:00:00Z", baseRefName: "master", headRefName: "feat/" + number,
  repository: { nameWithOwner: FE }, headRepository: { nameWithOwner: FE }, mergeCommit: { oid: sha },
});
const sub = (number, state = "open", stateReason = null) => ({
  repository_url: "https://api.github.com/repos/" + FE, number, state, state_reason: stateReason,
});

/**
 * Fake frontend. `issues`: { number: { title, state, prs, subs, status, body, labels, viewer } }. Every write is applied
 * to it, so a second run sees the result of the first.
 */
function frontend(issues, { deployments = true, failWrite = () => false, failRead = () => false } = {}) {
  const log = [];
  const all = new Map(Object.entries(issues).map(([number, issue]) => [Number(number), {
    state: "open", title: "Issue title", prs: [], subs: [], labels: [], body: "", viewer: true, ...issue,
  }]));
  const linked = (issue) => ({ totalCount: issue.prs.length, nodes: issue.prs });
  const node = ([number, issue]) => ({
    number, title: issue.title, url: "https://github.com/" + FE + "/issues/" + number, state: issue.state.toUpperCase(),
    createdAt: "2026-09-01T10:00:00Z", updatedAt: "2026-10-07T10:00:00Z", lastEditedAt: null,
    body: issue.body, viewerDidAuthor: issue.viewer, labels: { nodes: issue.labels.map((name) => ({ name })) },
    linkedBranches: { totalCount: 0 }, timelineItems: { totalCount: 0, nodes: [] }, closedByPullRequestsReferences: linked(issue),
  });
  const inState = (state) => [...all].filter(([, issue]) => issue.state === state);
  const pageInfo = { hasNextPage: false, endCursor: null };
  return {
    log,
    all,
    writes: () => log.filter((entry) => /^(?:PATCH|POST|mutation)/u.test(entry)),
    graphql: async (query, variables) => {
      const name = /^\s*(\w+ \w+)/u.exec(query)[1];
      log.push(name);
      if (name === "query FrontendCompletionCandidates") {
        const nodes = inState("open").map(node);
        return { repository: { issues: { totalCount: nodes.length, pageInfo, nodes } } };
      }
      if (name === "query MetadataProject") {
        const items = inState("open").filter(([, issue]) => issue.status);
        return { organization: { projectV2: {
          id: "P",
          fields: { pageInfo, totalCount: 0, nodes: [] },
          // an empty Project is refused as a phantom page, so one item of another repository is always there
          items: { pageInfo, totalCount: items.length + 1, nodes: [
            { id: "OTHER", content: { __typename: "Issue", number: 1, repository: { nameWithOwner: "ChipIn-one/.github" } }, fieldValueByName: null },
            ...items.map(([number, issue]) => ({
              id: "ITEM_" + number, content: { __typename: "Issue", number, repository: { nameWithOwner: FE } },
              fieldValueByName: { __typename: "ProjectV2ItemFieldSingleSelectValue", name: issue.status },
            })),
          ] },
        } } };
      }
      if (name === "query FrontendCompletionProjectItem") {
        return { node: { id: variables.itemId, fieldValueByName: { name: all.get(Number(variables.itemId.slice(5))).status } } };
      }
      if (name === "query CompletionSubIssuePullRequests") {
        const aliases = query.matchAll(/(s\d+): repository\(owner: "ChipIn-one", name: "chipin-frontend"\) \{ issue\(number: (\d+)\)/gu);
        return Object.fromEntries([...aliases].map(([, alias, number]) => [
          alias, { issue: { closedByPullRequestsReferences: linked(all.get(Number(number))) } },
        ]));
      }
      if (name === "query CompletionClosedReleasedOpenLists") {
        return { repository: { issues: { nodes: inState("closed").filter(([, issue]) => issue.labels.includes(variables.label)).map(node) } } };
      }
      throw new Error("unexpected GraphQL: " + name);
    },
    listAll: async (path) => (failRead(path) ? Promise.reject(new Error("GET " + path + " -> 502: x")) : path.endsWith("/sub_issues") ? all.get(Number(/\/issues\/(\d+)\//u.exec(path)[1])).subs : []),
    request: async (path, { method = "GET", body } = {}) => {
      log.push(method + " " + path);
      if (method !== "GET" && failWrite(method)) throw new Error(method + " " + path + " -> 502: {\"message\":\"private answer\"}\nmore");
      if (method === "GET" && failRead(path)) throw new Error("GET " + path + " -> 502: x");
      if (path.endsWith("/commits/heads/master")) return { sha: HEAD };
      const platform = { creator: { login: "platform[bot]" }, environment: "Production", created_at: "2026-10-08T10:00:00Z" };
      if (path.includes("/deployments?")) return deployments ? [{ id: 1, sha: RECEIPT, ...platform }] : [];
      if (path.includes("/deployments/1/statuses")) return [{ id: 2, state: "success", ...platform }];
      const compare = /\/compare\/(\w+)\.\.\.(\w+)$/u.exec(path);
      if (compare) {
        const contained = compare[2] === HEAD || compare[1] === RELEASED;
        return { status: contained ? "ahead" : "diverged", merge_base_commit: { sha: compare[1] } };
      }
      if (method === "POST" && path.endsWith("/issues")) {
        all.set(LIST, { state: "open", prs: [], subs: [], viewer: true, ...body });
        return { number: LIST };
      }
      const issue = all.get(Number(/\/issues\/(\d+)$/u.exec(path)?.[1]));
      assert.ok(issue, "unexpected request: " + path);
      if (method === "PATCH") Object.assign(issue, body);
      return {
        state: issue.state, state_reason: issue.state_reason, updated_at: "2026-10-07T10:00:00Z", body: issue.body,
        sub_issues_summary: { total: issue.subs.length },
      };
    },
  };
}

const run = (client) => runCompletion(client, { repository: FE, registry, releasedOpenList: true });
const PATCH_LIST = "PATCH /repos/" + FE + "/issues/" + LIST;
const oldList = (overrides = {}) => ({ title: "list", body: RELEASED_OPEN_LIST_MARKER + "\nold", labels: [RELEASED_OPEN_LIST_LABEL], ...overrides });

test("listed: own linked PR released, Status Awaiting release, or a sub-issue's linked PR released", async () => {
  const client = frontend({
    1: { title: "own PR", prs: [pr(101)], subs: [sub(11), sub(12, "closed", "not_planned")] },
    2: { title: "by status", status: "Awaiting release" },
    3: { title: "by closed sub-issue", subs: [sub(12, "closed", "not_planned")] },
    4: { title: "nothing released", status: "Todo", subs: [sub(11)] },
    5: { title: "own PR not released", prs: [pr(105, PENDING)], subs: [sub(11)] },
    6: { title: "by open sub-issue", subs: [sub(1)] },
    11: { title: "sub-issue without PR" },
    12: { state: "closed", prs: [pr(112)] },
  });
  const receipt = await run(client);
  assert.deepEqual(receipt.releasedOpenList, { enabled: true, action: "created", issue: LIST, listed: [1, 2, 3, 6], skipped: null, failed: null });
  assert.equal(client.log.filter((entry) => entry === "query CompletionSubIssuePullRequests").length, 1, "one read for all sub-issues");
  assert.deepEqual(client.writes(), ["POST /repos/" + FE + "/issues"], "nothing is closed or moved");
  const { body, labels } = client.all.get(LIST);
  assert.deepEqual(labels, ["waits-owner"]);
  assert.ok(body.startsWith(RELEASED_OPEN_LIST_MARKER + "\n"));
  assert.match(body, /\*\*\[Issue 1\]\(https:\/\/redirect\.github\.com\/ChipIn-one\/chipin-frontend\/issues\/1\)\*\* `own PR`\n {2}- Why it is open: Open sub-issues: \[Issue 11\]\([^)]+\)\. Sub-issues closed, but not as completed: \[Issue 12\]/u);
  assert.match(body, /`by status`\n {2}- Why it is open: No pull request is linked.*\n {2}- Next step: Link the pull request/u);
  const summary = formatCompletionSummary(receipt);
  assert.match(summary, /Released but still open list: created \(Issue #900\), 4 Issue\(s\) listed/u);
  assert.doesNotMatch(summary, /own PR|by status/u, "no title in the public summary");
});

test("awaiting-production alone is never listed, whatever its Status", async () => {
  const client = frontend({ 1: { prs: [pr(101, PENDING)], status: "Awaiting release" }, 2: { prs: [pr(101), pr(102, PENDING)] } });
  const receipt = await run(client);
  assert.deepEqual(receipt.results.map((result) => result.decision.code), ["awaiting-production", "awaiting-production"]);
  assert.equal(receipt.releasedOpenList.action, "none");
  assert.deepEqual(client.writes(), []);
});

test("an unchanged list is not written; a changed one is rewritten in place", async () => {
  const client = frontend({ 1: { status: "Awaiting release" } });
  await run(client);
  client.all.get(LIST).body = client.all.get(LIST).body.replaceAll("\n", "\r\n");
  client.log.length = 0;
  const same = await run(client);
  assert.deepEqual([same.releasedOpenList.action, same.releasedOpenList.issue], ["unchanged", LIST]);
  assert.deepEqual(client.writes(), []);
  assert.deepEqual(same.results.map((result) => result.issue.number), [1], "the list Issue is not evaluated as work");

  client.all.get(1).title = "new title";
  client.all.get(LIST).labels = ["other"];
  assert.equal((await run(client)).releasedOpenList.action, "updated");
  assert.deepEqual(client.writes(), [PATCH_LIST]);
  assert.match(client.all.get(LIST).body, /`new title`/u);
  assert.deepEqual(client.all.get(LIST).labels, ["other", "waits-owner"]);
});

test("an empty list closes the Issue once; a later row reopens the same Issue", async () => {
  const client = frontend({ 1: { status: "Todo" }, [LIST]: oldList() });
  assert.equal((await run(client)).releasedOpenList.action, "closed");
  assert.deepEqual([client.all.get(LIST).state, client.all.get(LIST).state_reason], ["closed", "completed"]);
  client.log.length = 0;
  assert.equal((await run(client)).releasedOpenList.action, "none");
  assert.deepEqual(client.writes(), []);
  client.all.get(1).status = "Awaiting release";
  assert.equal((await run(client)).releasedOpenList.action, "reopened");
  assert.equal(client.all.get(LIST).state, "open");
  assert.deepEqual(client.writes(), [PATCH_LIST]);
});

test("only an Issue by the token's account with the marker as its first line is the list; two of them fail", async () => {
  const client = frontend({
    1: { status: "Awaiting release" },
    2: { body: RELEASED_OPEN_LIST_MARKER, viewer: false },
    3: { body: "quoted:\n" + RELEASED_OPEN_LIST_MARKER },
  });
  const receipt = await run(client);
  assert.deepEqual(receipt.results.map((result) => result.issue.number), [1, 2, 3], "ordinary Issues stay in the sweep");
  assert.equal(receipt.releasedOpenList.action, "created");

  const twice = frontend({ 1: { status: "Awaiting release" }, 8: oldList(), 9: oldList() });
  assert.match((await run(twice)).releasedOpenList.failed, /2 open Issues are the released-but-open list \(#8, #9\)/u);
  assert.deepEqual(twice.writes(), []);
});

test("the list Issue is never closed as work, even with a released linked PR and the list switched off", async () => {
  const client = frontend({ [LIST]: oldList({ prs: [pr(101)] }) });
  const receipt = await runCompletion(client, { repository: FE, registry });
  assert.deepEqual(receipt.results, []);
  assert.equal(receipt.releasedOpenList, undefined);
  assert.deepEqual(client.writes(), []);
});

test("a failed list write keeps the closes, makes the run red and does not print the answer", async () => {
  const client = frontend({ 1: { prs: [pr(101)] }, 2: { status: "Awaiting release" } }, { failWrite: (method) => method === "POST" });
  const receipt = await run(client);
  assert.equal(receipt.results[0].decision.code, "closed-completed");
  assert.equal(client.all.get(1).state, "closed");
  assert.equal(receipt.releasedOpenList.failed, "POST /repos/" + FE + "/issues -> 502");
  assert.deepEqual(completionFailures(receipt), ["Released but still open list failed: POST /repos/" + FE + "/issues -> 502"]);
  assert.doesNotMatch(formatCompletionSummary(receipt), /private answer/u);
  assert.equal(publicErrorText(new Error("GraphQL -> 502: private")), "GraphQL -> 502");
  assert.deepEqual(completionFailures(await run(frontend({ 2: { status: "Awaiting release" } }))), []);
});

test("without a valid receipt the list is left as it is and the run stays green", async () => {
  const client = frontend({ 1: { prs: [pr(101)], subs: [sub(2)] }, 2: {}, [LIST]: oldList() }, { deployments: false });
  const receipt = await run(client);
  assert.match(receipt.releasedOpenList.skipped, /no valid Production receipt/u);
  assert.deepEqual(client.writes(), []);
  assert.deepEqual(completionFailures(receipt), []);
});

test("a temporary refusal of an Issue that could belong keeps the list unchanged, without a red run", async () => {
  const cases = {
    "sub-issues unreadable, Status Awaiting release": [{ status: "Awaiting release" }, "/issues/1/sub_issues"],
    "sub-issues unreadable, nothing else known": [{ title: "new title" }, "/issues/1/sub_issues"],
    "compare unreadable": [{ prs: [pr(101)] }, "/compare/" + RELEASED + "..." + HEAD],
  };
  for (const [label, [issue, broken]] of Object.entries(cases)) {
    // Issue 2 is a new row of its own: it also waits for the next run
    const client = frontend({ 1: issue, 2: { status: "Awaiting release" }, [LIST]: oldList() }, { failRead: (path) => path.endsWith(broken) });
    const receipt = await run(client);
    assert.ok(TEMPORARY_REFUSALS.includes(receipt.results[0].decision.code), label);
    assert.equal(receipt.releasedOpenList.skipped, "1 Issue(s) could not be judged in this run; the list is left as it is", label);
    assert.deepEqual(client.writes(), [], label);
    assert.deepEqual(completionFailures(receipt), [], label);
  }
});

test("a temporary refusal of an Issue that cannot belong does not hold the list; an unclassified code is listed", async () => {
  const issue = (number, code, prs) => ({
    issue: { number, title: "t", linkedPullRequests: prs.map((sha) => ({ number: 1, repository: FE, mergedAt: "2026-10-01T10:00:00Z", mergeCommitSha: sha })) },
    decision: { action: "leave-open", code },
  });
  const select = (results) => selectReleasedOpenIssues({ graphql: async () => ({}) }, {
    repository: FE,
    results,
    facts: new Map(results.map((result) => [result.issue.number, { status: "Todo", subIssues: [], blockedBy: [] }])),
    isInProduction: async (sha) => sha === RELEASED,
  });
  const { rows, unsettled } = await select([issue(1, "brand-new-code", [RELEASED]), issue(2, "stale-snapshot", [PENDING])]);
  assert.deepEqual([rows.map((row) => row.number), unsettled], [[1], 0]);
  assert.match(renderReleasedOpenList(rows, FE), /The sweep refused to close it \(code brand-new-code\)\./u);
  for (const code of TEMPORARY_REFUSALS) {
    assert.deepEqual(await select([issue(1, code, [RELEASED])]), { rows: [], unsettled: 1 }, code);
  }
});

test("titles are inert and a long list fits an Issue body", () => {
  assert.equal(inertTitle("a `b` @user\n#12 <!-- release-qa -->"), "`a 'b' @user #12 <! -- release-qa -->`");
  assert.equal(inertTitle("\u202e "), "`(no title)`");
  assert.equal([...inertTitle("\u{1F600}".repeat(300))].length, 122);
  const rows = Array.from({ length: 900 }, (_, index) => ({ number: index + 1, title: "t".repeat(200), code: "missing-development", subIssues: [], blockedBy: [] }));
  const body = renderReleasedOpenList(rows, FE);
  assert.ok(body.length < 65_536);
  assert.match(body, /\d+ more Issues do not fit here\.\n$/u);
  assert.doesNotMatch(body.replaceAll(/`[^`]*`/gu, ""), /#\d|@|\/\/github\.com\/[^)]*\/issues\//u, "no reference or mention outside the titles");
});

test("only the frontend org sweep switches the list on", async () => {
  assert.equal(completionOptionsFromEnv({ CHIPIN_COMPLETION_RELEASED_OPEN_LIST: "1" }).releasedOpenList, true);
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  assert.match(await read("../.github/workflows/frontend-production-completion.yml"), /^ {10}CHIPIN_COMPLETION_RELEASED_OPEN_LIST: "1"$/mu);
  assert.doesNotMatch(await read("../.github/workflows/integration-completion.yml"), /RELEASED_OPEN_LIST/u);
  assert.doesNotMatch(await read("./completion-action/action.yml"), /RELEASED_OPEN_LIST/u);
});
