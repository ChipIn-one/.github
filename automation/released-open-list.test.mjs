import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { completionFailures, completionOptionsFromEnv, formatCompletionSummary, runCompletion } from "./completion.mjs";
import { loadRegistry } from "./registry.mjs";
import {
  RELEASED_OPEN_LIST_LABEL, RELEASED_OPEN_LIST_MARKER, RELEASED_OPEN_LIST_TITLE, TEMPORARY_REFUSALS, inertTitle, publicErrorText,
  renderReleasedOpenList, selectReleasedOpenIssues, writeReleasedOpenList,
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
  repository: { nameWithOwner: FE }, headRepository: { nameWithOwner: FE }, mergeCommit: { oid: sha }, body: "",
});
const sub = (number, state = "open", stateReason = null) => ({
  repository_url: "https://api.github.com/repos/" + FE, number, state, state_reason: stateReason,
});

/**
 * Fake frontend. `issues`: { number: { title, state, prs, subs, blockers, status, type, body, labels, viewer } }. Every write is applied
 * to it, so a second run sees the result of the first.
 */
function frontend(issues, { deployments = true, failWrite = () => false, failRead = () => false } = {}) {
  const log = [];
  const all = new Map(Object.entries(issues).map(([number, issue]) => [Number(number), {
    state: "open", title: "Issue title", prs: [], subs: [], blockers: [], labels: [], body: "", viewer: true, ...issue,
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
      if (name === "query CompletionReleasedOpenListIdentity") {
        const issue = all.get(variables.number);
        return { repository: { issue: {
          ...node([variables.number, issue]), issueType: issue.type ? { name: issue.type } : null, projectItems: { totalCount: issue.status ? 1 : 0 },
        } } };
      }
      if (name === "query CompletionClosedReleasedOpenLists") {
        return { repository: { issues: { nodes: inState("closed").filter(([, issue]) => issue.labels.includes(variables.label)).map(node) } } };
      }
      throw new Error("unexpected GraphQL: " + name);
    },
    listAll: async (path) => {
      if (failRead(path)) throw new Error("GET " + path + " -> 502: x");
      const issue = all.get(Number(/\/issues\/(\d+)\//u.exec(path)[1]));
      return path.endsWith("/sub_issues") ? issue.subs : issue.blockers;
    },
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
        all.set(LIST, { state: "open", prs: [], subs: [], blockers: [], viewer: true, ...body });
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
const ROW = (number) => "- **[Issue " + number + "](https://redirect.github.com/x)** `old title`\n  - Why it is open: old reason.\n  - Next step: old step.";
const listWith = (...numbers) => oldList({ body: RELEASED_OPEN_LIST_MARKER + "\nold\n\n" + numbers.map(ROW).join("\n") + "\n" });
const oldList = (overrides = {}) => ({ title: RELEASED_OPEN_LIST_TITLE, body: RELEASED_OPEN_LIST_MARKER + "\nold", labels: [RELEASED_OPEN_LIST_LABEL], ...overrides });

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
  assert.deepEqual(receipt.releasedOpenList, { enabled: true, action: "created", issue: LIST, listed: [1, 2, 3, 6], unjudged: [], failed: null });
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

test("an Issue whose last released PR has the partial line is listed with that reason (#473)", async () => {
  const client = frontend({ 1: { title: "part done", prs: [{ ...pr(101), body: "Issue scope: partial" }] } });
  const receipt = await run(client);
  assert.deepEqual(receipt.releasedOpenList.listed, [1]);
  assert.match(client.all.get(LIST).body, /`part done`\n {2}- Why it is open: .*only a part.*`Issue scope: partial`.*\n {2}- Next step: \S/u);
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

test("only an Issue by the token's account with the marker as its first line and the exact title is the list; two of them fail", async () => {
  const client = frontend({
    1: { status: "Awaiting release" },
    2: { title: RELEASED_OPEN_LIST_TITLE, body: RELEASED_OPEN_LIST_MARKER, viewer: false },
    3: { title: RELEASED_OPEN_LIST_TITLE, body: "quoted:\n" + RELEASED_OPEN_LIST_MARKER },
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

test("without a valid receipt PR evidence is not judged: existing rows stay, a Status row is still written, the run is green", async () => {
  const client = frontend({ 1: { prs: [pr(101)], subs: [sub(4)] }, 2: { prs: [pr(102)], subs: [sub(4)] }, 3: { title: "by status", status: "Awaiting release" }, 4: {}, [LIST]: listWith(1) }, { deployments: false });
  const receipt = await run(client);
  assert.deepEqual([receipt.releasedOpenList.listed, receipt.releasedOpenList.unjudged], [[1, 3], [1, 2]]);
  assert.ok(client.all.get(LIST).body.includes(ROW(1)));
  assert.deepEqual(completionFailures(receipt), []);
});

test("a sub-issue or blocker closed later in the same run is not reported as open", async () => {
  for (const relation of ["subs", "blockers"]) {
    const client = frontend({ 1: { title: "first", prs: [pr(101)], [relation]: [sub(11)] }, 11: { prs: [pr(111)] } });
    const receipt = await run(client);
    assert.deepEqual(receipt.results.map((result) => result.decision.code),
      [relation === "subs" ? "required-sub-issue-incomplete" : "blocked-by-open-issue", "closed-completed"]);
    assert.deepEqual([receipt.releasedOpenList.action, receipt.releasedOpenList.unjudged], ["none", []], relation);

    // another one is still open: the row names only that one
    const partly = frontend({ 1: { prs: [pr(101)], [relation]: [sub(11), sub(12)] }, 11: { prs: [pr(111)] }, 12: {} });
    assert.deepEqual((await run(partly)).releasedOpenList.listed, [1], relation);
    assert.match(partly.all.get(LIST).body, /Issue 12/u);
    assert.doesNotMatch(partly.all.get(LIST).body, /Issue 11/u);
  }
});

test("an Issue that could not be judged keeps its row word for word and does not hold another row", async () => {
  const failRead = (path) => path.endsWith("/issues/1/sub_issues") || path.endsWith("/issues/4/sub_issues");
  const client = frontend({
    1: { title: "renamed meanwhile", status: "Awaiting release" }, 2: { title: "settled", status: "Awaiting release" },
    3: { title: "no longer released", status: "Todo" }, 4: { title: "no signal" }, [LIST]: listWith(1, 3),
  }, { failRead });
  const receipt = await run(client);
  assert.deepEqual(receipt.releasedOpenList, { enabled: true, action: "updated", issue: LIST, listed: [1, 2], unjudged: [1, 4], failed: null });
  const { body } = client.all.get(LIST);
  assert.ok(body.includes("\n" + ROW(1) + "\n"), "kept word for word");
  assert.match(body, /`settled`/u);
  assert.doesNotMatch(body, /Issue 3|Issue 4|renamed/u);
  assert.match(formatCompletionSummary(receipt), /2 Issue\(s\) could not be judged in this run, their rows are unchanged/u);
  client.log.length = 0;
  assert.equal((await run(client)).releasedOpenList.action, "unchanged");
  assert.deepEqual(client.writes(), []);
});

test("a code that can be permanent gets a stable row with a release signal; stale-snapshot and an untrusted receipt never add one", async () => {
  const client = frontend({ 1: { title: "hidden sub-issue", status: "Awaiting release" } }, { failRead: (path) => path.endsWith("/issues/1/sub_issues") });
  assert.equal((await run(client)).releasedOpenList.action, "created");
  assert.match(client.all.get(LIST).body, /`hidden sub-issue`\n {2}- Why it is open: It could not be checked \(required-relationships-unreadable\): .*\n {2}- Next step: \S/u);
  assert.equal((await run(client)).releasedOpenList.action, "unchanged");

  const select = (code, sha, existing) => selectReleasedOpenIssues({ graphql: async () => ({}) }, {
    repository: FE,
    results: [{
      issue: { number: 1, title: "t", linkedPullRequests: [{ number: 1, repository: FE, mergedAt: "2026-10-01T10:00:00Z", mergeCommitSha: sha }] },
      decision: { action: "leave-open", code },
    }],
    facts: new Map(),
    existing,
    isInProduction: async (merge) => merge === RELEASED,
  }).then(({ rows, unjudged }) => [rows.map((row) => row.text ?? row.code), unjudged]);
  for (const code of TEMPORARY_REFUSALS) {
    const canBePermanent = !["stale-snapshot", "production-evidence-untrusted"].includes(code);
    assert.deepEqual(await select(code, RELEASED), [canBePermanent ? [code] : [], [1]], code);
    assert.deepEqual(await select(code, PENDING), [[], [1]], code + " without a signal");
    assert.deepEqual(await select(code, RELEASED, new Map([[1, "old row"]])), [["old row"], [1]], code + " with a row");
  }
  assert.deepEqual(await select("brand-new-code", RELEASED), [["brand-new-code"], []], "an unclassified code is a real refusal");
  assert.deepEqual(await select("brand-new-code", PENDING, new Map([[1, "old row"]])), [[], []]);
});

test("an Issue that only carries the marker is evaluated as work and never written; no second list is made beside it", async () => {
  const work = { title: "work", body: RELEASED_OPEN_LIST_MARKER + "\n## Problem\nx" };
  const client = frontend({ 1: { status: "Awaiting release" }, 5: { ...work, prs: [pr(105)] }, 6: work });
  const receipt = await run(client);
  assert.deepEqual(receipt.results.map((result) => result.decision.code), ["missing-development", "closed-completed", "missing-development"]);
  assert.match(receipt.releasedOpenList.failed, /#5, #6 carry the list marker under another title/u);
  assert.equal(completionFailures(receipt).length, 1);
  assert.deepEqual(client.writes(), ["PATCH /repos/" + FE + "/issues/5"], "only the close");
  assert.equal(client.all.get(6).body, work.body);
  assert.equal((await run(frontend({ 6: work }))).releasedOpenList.action, "none", "nothing to list: no failure");
});

test("a list Issue with a linked PR, an Issue Type or a Project item is not written, and the run is red", async () => {
  for (const [label, extra] of Object.entries({ "linked pull request": { prs: [pr(101)] }, "Issue Type": { type: "Task" }, "in a Project": { status: "Todo" } })) {
    for (const state of ["open", "closed"]) {
      const client = frontend({ 1: { status: "Awaiting release" }, [LIST]: oldList({ ...extra, state }) });
      const receipt = await run(client);
      assert.match(receipt.releasedOpenList.failed, new RegExp("Issue #900 is not written as the list: .*" + label, "u"), state);
      assert.equal(completionFailures(receipt).length, 1);
      assert.deepEqual(client.writes(), [], label + " " + state);
    }
    const empty = frontend({ 1: { status: "Todo" }, [LIST]: oldList(extra) });
    assert.match((await run(empty)).releasedOpenList.failed, new RegExp(label, "u"));
    assert.deepEqual(empty.writes(), [], "not closed either");
  }
});

test("a linked PR that does not count does not stop the write of the list", async () => {
  const other = { ...pr(102), state: "OPEN", mergedAt: null, author: { __typename: "User", login: "external-user" }, headRepository: { nameWithOwner: "external-user/copy" } };
  const client = frontend({ 1: { status: "Awaiting release" }, [LIST]: oldList({ prs: [other] }) });
  assert.equal((await run(client)).releasedOpenList.failed, null);
  assert.deepEqual(client.writes(), [PATCH_LIST]);
  const both = frontend({ 1: { status: "Awaiting release" }, [LIST]: oldList({ prs: [other, pr(101)] }) });
  assert.match((await run(both)).releasedOpenList.failed, /linked pull request/u);
  assert.deepEqual(both.writes(), []);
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
  assert.match(await read("../.github/workflows/frontend-production-completion.yml"), /^ {4}timeout-minutes: 20$/mu);
  assert.doesNotMatch(await read("../.github/workflows/integration-completion.yml"), /RELEASED_OPEN_LIST/u);
  assert.doesNotMatch(await read("./completion-action/action.yml"), /RELEASED_OPEN_LIST/u);
});

test("the list identity query reads every field the linked pull request rule needs", async () => {
  let query;
  const client = { graphql: async (text) => {
    query = text;
    return {};
  } };
  await assert.rejects(writeReleasedOpenList(client, { repository: FE, rows: [], openLists: [{ number: LIST, titled: true, body: "", labels: [] }] }), /unreadable/u);
  assert.match(query, /query CompletionReleasedOpenListIdentity/u);
  const list = query.slice(query.indexOf("closedByPullRequestsReferences"));
  for (const field of ["author { __typename login }", "mergedAt", " repository { nameWithOwner }", "headRepository { nameWithOwner }"]) {
    assert.ok(list.includes(field), field);
  }
});
