// The "released but still open" list of the completion sweep (.github#387, docs/workflow/completion.md).
//
// One Issue in the swept repository, found by RELEASED_OPEN_LIST_MARKER as the first line of its body, its exact title and
// `viewerDidAuthor` (written by the account of this token). It lists the open Issues the sweep refused to close although
// their work is released, for a person to act on. It never decides, closes or moves another Issue: it runs after the
// closing pass on that pass's results. completion.mjs supplies the production evidence and the reads of the sweep.

import { LINKED_PULL_REQUEST_FIELDS, countedLinkedPullRequests } from "./known-accounts.mjs";

export const RELEASED_OPEN_LIST_MARKER = "<!-- chipin-completion:released-open-list -->";
export const RELEASED_OPEN_LIST_LABEL = "waits-owner";
export const RELEASED_OPEN_LIST_TITLE = "Released but still open: Issues the completion sweep did not close";

const DOCS_URL = "https://github.com/ChipIn-one/.github/blob/master/docs/workflow/completion.md#released-but-still-open-list";
const AWAITING_RELEASE = "Awaiting release";
// Not a refusal to act on: waiting for the release, or no longer open.
const NEVER_LISTED = new Set(["awaiting-production", "already-closed"]);
// "Could not tell in this run", not "not allowed": the row of such an Issue is not touched (selectReleasedOpenIssues).
// Every other code, also one nobody classified, is a real refusal.
export const TEMPORARY_REFUSALS = Object.freeze([
  "stale-snapshot",
  "required-relationships-unreadable",
  "scope-history-unreadable",
  "issue-scope-unreadable",
  "production-evidence-unreadable",
  "production-evidence-untrusted",
]);
const MAX_TITLE = 120;
const MAX_LINKED = 10;
// GitHub refuses a body over 65,536 characters
const MAX_BODY = 60_000;
const SUB_ISSUE_BATCH = 50;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

const CLOSED_LISTS_QUERY = [
  "query CompletionClosedReleasedOpenLists($owner: String!, $repo: String!, $label: String!) {",
  "  repository(owner: $owner, name: $repo) {",
  "    issues(first: 50, states: [CLOSED], labels: [$label], orderBy: {field: UPDATED_AT, direction: DESC}) {",
  "      nodes { number title body viewerDidAuthor labels(first: 100) { nodes { name } } }",
  "    }",
  "  }",
  "}",
].join("\n");

// Read right before a write, and only then: the shared open-Issue query also runs with repository tokens, which cannot
// read Projects.
const LIST_IDENTITY_QUERY = [
  "query CompletionReleasedOpenListIdentity($owner: String!, $repo: String!, $number: Int!) {",
  "  repository(owner: $owner, name: $repo) {",
  "    issue(number: $number) {",
  "      number title body viewerDidAuthor labels(first: 100) { nodes { name } }",
  "      issueType { name }",
  "      projectItems(first: 1, includeArchived: true) { totalCount }",
  "      closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {",
  "        totalCount nodes { number " + LINKED_PULL_REQUEST_FIELDS + " }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

/**
 * A GraphQL Issue node with the marker by this account: { number, body, labels, titled }, else null. Only a `titled` one is
 * the list; without the exact title it is an ordinary Issue for the sweep.
 */
export function releasedOpenListOf(node) {
  if (node?.viewerDidAuthor !== true) return null;
  const [firstLine] = String(node.body ?? "").split(/\r?\n/u);
  if (firstLine.trim() !== RELEASED_OPEN_LIST_MARKER) return null;
  return {
    number: node.number,
    body: node.body,
    titled: node.title === RELEASED_OPEN_LIST_TITLE,
    labels: (node.labels?.nodes ?? []).map((label) => label?.name).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

const issueKey = (item) => item.repository + "#" + item.number;
const isOpen = (item) => item.state === "open";
const isCompleted = (item) => item.state === "closed" && item.stateReason === "completed";

/** Linked PRs of sub-issues the sweep did not read (closed ones, other repositories): Map "owner/repo#N" -> PRs. */
async function readSubIssuePullRequests(client, subIssues) {
  const found = new Map();
  for (let start = 0; start < subIssues.length; start += SUB_ISSUE_BATCH) {
    const batch = subIssues.slice(start, start + SUB_ISSUE_BATCH);
    const fields = batch.map(({ repository, number }, index) => {
      const [owner, repo] = repository.split("/");
      return "s" + index + ": repository(owner: " + JSON.stringify(owner) + ", name: " + JSON.stringify(repo) + ") { issue(number: "
        + number + ") { closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {"
        + " nodes { number mergedAt repository { nameWithOwner } mergeCommit { oid } } } } }";
    });
    const data = await client.graphql("query CompletionSubIssuePullRequests {\n" + fields.join("\n") + "\n}", {});
    for (const [index, subIssue] of batch.entries()) {
      const nodes = data?.["s" + index]?.issue?.closedByPullRequestsReferences?.nodes;
      if (!Array.isArray(nodes)) throw new Error("linked PRs of a sub-issue are unreadable");
      found.set(issueKey(subIssue), nodes.filter(Boolean).map((node) => ({
        number: node.number,
        mergedAt: node.mergedAt ?? null,
        repository: node.repository?.nameWithOwner ?? null,
        mergeCommitSha: node.mergeCommit?.oid ?? null,
      })));
    }
  }
  return found;
}

/**
 * The rows of the list: { rows, unjudged }. `results` are the decisions of the closing pass, `facts` its reads per Issue
 * number ({ status, subIssues, blockedBy }), `existing` the rows of the open list (Issue number -> text, readListRows),
 * `isInProduction(mergeCommitSha)` the production evidence of this run.
 * Release signal: the Status is `Awaiting release`, a linked PR of the Issue is in production, or a linked PR of one of its
 * sub-issues is. An Issue refused for a real reason is listed when it has one. An Issue that could not be judged (a
 * temporary refusal, or a signal that could not be read) never affects another Issue: its existing row stays word for word;
 * without one it is listed only when it has a signal and its code can be permanent (UNCHECKED). `unjudged` has their numbers.
 */
export async function selectReleasedOpenIssues(client, { repository, results, facts, existing = new Map(), isInProduction }) {
  // true, false, or null when the evidence could not be read; only a PR of this repository can be in its receipt
  const anyInProduction = async (pullRequests) => {
    const merged = pullRequests
      .filter((pr) => pr.repository === repository && pr.mergedAt && SHA_PATTERN.test(String(pr.mergeCommitSha ?? "")))
      // the oldest merge is the likeliest to be released: usually one compare per Issue
      .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
    let unread = false;
    for (const pullRequest of merged) {
      try {
        if (await isInProduction(pullRequest.mergeCommitSha)) return true;
      } catch {
        unread = true;
      }
    }
    return unread ? null : false;
  };
  // An Issue is judged before a sub-issue or blocker that this same pass then closed: bring its facts up to date.
  const closedNow = new Set(results.filter(({ decision }) => decision.action === "closed").map(({ issue }) => repository + "#" + issue.number));
  const current = (items) => (items ?? []).map((item) => (closedNow.has(issueKey(item)) ? { ...item, state: "closed", stateReason: "completed" } : item));
  const refusalIsGone = (row) => (row.code === "required-sub-issue-incomplete" && row.subIssues.every(isCompleted))
    || (row.code === "blocked-by-open-issue" && !row.blockedBy.some(isOpen));

  const rows = [];
  const unjudged = [];
  const undecided = [];
  const settle = (row, signal) => {
    const temporary = TEMPORARY_REFUSALS.includes(row.code);
    if (!temporary && signal !== null) {
      if (signal) rows.push(row);
      return;
    }
    unjudged.push(row.number);
    if (existing.has(row.number)) rows.push({ number: row.number, text: existing.get(row.number) });
    else if (signal && Object.hasOwn(UNCHECKED, row.code)) rows.push(row);
  };
  for (const { issue, decision } of results) {
    if (decision.action !== "leave-open" || NEVER_LISTED.has(decision.code)) continue;
    const { status = null, subIssues, blockedBy } = facts.get(issue.number) ?? {};
    const row = {
      number: issue.number, title: issue.title, code: decision.code, subIssues: current(subIssues), blockedBy: current(blockedBy),
    };
    // the next run judges it again and closes it or finds the next reason
    if (refusalIsGone(row)) continue;
    const signal = status === AWAITING_RELEASE || await anyInProduction(issue.linkedPullRequests ?? []);
    if (signal !== true && row.subIssues.length > 0) undecided.push({ row, signal });
    else settle(row, signal);
  }

  const known = new Map(results.map(({ issue }) => [repository + "#" + issue.number, issue.linkedPullRequests ?? []]));
  const unread = new Map(undecided.flatMap(({ row }) => row.subIssues)
    .filter((item) => REPOSITORY_PATTERN.test(String(item.repository)) && Number.isInteger(item.number) && !known.has(issueKey(item)))
    .map((item) => [issueKey(item), item]));
  const read = await readSubIssuePullRequests(client, [...unread.values()]);
  for (const { row, signal } of undecided) {
    const pullRequests = row.subIssues.flatMap((item) => known.get(issueKey(item)) ?? read.get(issueKey(item)) ?? []);
    const subIssueSignal = await anyInProduction(pullRequests);
    settle(row, subIssueSignal || (signal === null ? null : subIssueSignal));
  }
  return { rows: rows.sort((a, b) => a.number - b.number), unjudged: unjudged.sort((a, b) => a - b) };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * An untrusted title as one inert line: inside a code span GitHub renders no Markdown, HTML, mention, reference or URL.
 * An HTML comment opener is broken up so that a marker reader of another tool never finds its marker in this body.
 */
export function inertTitle(title) {
  const line = String(title ?? "").replace(/[\p{C}\p{Z}\s]+/gu, " ").replaceAll("`", "'").replaceAll("<!--", "<! --").trim();
  const characters = [...line];
  const text = characters.length > MAX_TITLE ? characters.slice(0, MAX_TITLE - 1).join("") + "…" : line;
  return "`" + (text || "(no title)") + "`";
}

// redirect.github.com leads to the same page, but GitHub adds no "mentioned" event to the timeline of the linked
// Issue, as it does for a github.com link; the text has no `#N` for the same reason
function issueLink(repository, home, number) {
  const label = repository === home ? "Issue " + number : repository.split("/")[1] + " " + number;
  return "[" + label + "](https://redirect.github.com/" + repository + "/issues/" + number + ")";
}

function issueLinks(items, home) {
  const links = items.slice(0, MAX_LINKED).map((item) => (REPOSITORY_PATTERN.test(String(item.repository))
    ? issueLink(item.repository, home, item.number) : "an unreadable Issue"));
  return links.join(", ") + (items.length > MAX_LINKED ? " and " + (items.length - MAX_LINKED) + " more" : "");
}

const CLOSE_BY_HAND = "or, if the work is done, close this Issue by hand as completed.";
const REFUSALS = {
  "missing-development": [
    "No pull request is linked in the Development section of this Issue.",
    "Link the pull request that did the work, " + CLOSE_BY_HAND,
  ],
  "scope-changed-after-implementation": [
    "The title or the Problem, Outcome or Acceptance text changed, or the Issue was reopened, after the last linked pull request merged.",
    "Check that the released work covers the current text. If it does, close this Issue by hand as completed; if not, link and merge a new pull request.",
  ],
  "issue-scope-partial": [
    "The last merged linked pull request did only a part of this Issue (`Issue scope: partial` in its text).",
    "Link and merge the pull request that does the rest, " + CLOSE_BY_HAND,
  ],
  "relationship-not-reconciled": [
    "The Dependencies section names a blocking Issue that is not linked as a blocker on GitHub yet.",
    "Wait for the next relationships run (a few times a day); if this stays, fix or remove that line in the Dependencies section.",
  ],
  "development-branch-pending": [
    "The Development section still has a branch without a pull request.",
    "Open a pull request from that branch or unlink it.",
  ],
  "implementation-not-merged": [
    "One of the linked pull requests is not merged.",
    "Merge that pull request, or unlink it if this Issue does not need it.",
  ],
  "ambiguous-development": [
    "A linked pull request comes from another repository or a fork, targets another branch, or the links could not be read in full.",
    "Fix the links in the Development section, " + CLOSE_BY_HAND,
  ],
  "integration-history-diverged": [
    "The merge commit of a linked pull request is no longer in the main branch.",
    "Check whether the work is still in the code, then close this Issue by hand or link a new pull request.",
  ],
};

// Temporary codes that can also be permanent for one Issue: with a release signal they get a row of their own.
const UNCHECKED = {
  "required-relationships-unreadable": [
    "its sub-issues or blockers could not be read in full.",
    "Check whether it has a sub-issue or blocker in a repository the sweep cannot see. If its pull requests are in production and the work is done, close this Issue by hand as completed.",
  ],
  "scope-history-unreadable": [
    "its edit history could not be read in full, so a later change of the task cannot be ruled out.",
    "Check that the released work covers the current text. If it does, close this Issue by hand as completed.",
  ],
  "issue-scope-unreadable": [
    "the text of the last merged linked pull request could not be read.",
    "Check that the released work covers the whole Issue. If it does, close this Issue by hand as completed.",
  ],
  "production-evidence-unreadable": [
    "the merge or release data of a linked pull request could not be read.",
    "Check that the linked pull requests are in production. If they are, close this Issue by hand as completed.",
  ],
};

/** Plain words for one refusal: { why, next }. */
export function describeRefusal(row, repository) {
  if (Object.hasOwn(UNCHECKED, row.code)) {
    const [what, next] = UNCHECKED[row.code];
    return { why: "It could not be checked (" + row.code + "): " + what, next };
  }
  if (row.code === "required-sub-issue-incomplete") {
    const open = row.subIssues.filter((item) => item.state !== "closed");
    const dropped = row.subIssues.filter((item) => item.state === "closed" && !isCompleted(item));
    const why = [
      ...(open.length ? ["Open sub-issues: " + issueLinks(open, repository) + "."] : []),
      ...(dropped.length ? ["Sub-issues closed, but not as completed: " + issueLinks(dropped, repository) + "."] : []),
    ];
    const next = [
      ...(open.length ? ["Finish the open sub-issues, or remove from this Issue those it does not need."] : []),
      ...(dropped.length ? ["Remove from this Issue the sub-issues that were closed without being done: with them it never closes by itself."] : []),
    ];
    return {
      why: why.join(" ") || "A sub-issue is not closed as completed.",
      next: next.join(" ") || "Finish that sub-issue or remove it from this Issue.",
    };
  }
  if (row.code === "blocked-by-open-issue") {
    const open = row.blockedBy.filter(isOpen);
    return {
      why: "It is blocked by an open Issue" + (open.length ? ": " + issueLinks(open, repository) : "") + ".",
      next: "Finish the blocking Issue, or remove the blocked-by link if it no longer applies.",
    };
  }
  const [why, next] = REFUSALS[row.code] ?? [
    "The sweep refused to close it (code " + String(row.code).replace(/[^a-z0-9-]/gu, "") + ").",
    "See the completion rules linked above for this code.",
  ];
  return { why, next };
}

function renderRow(row, repository) {
  if (row.text) return row.text;
  const { why, next } = describeRefusal(row, repository);
  return "- **" + issueLink(repository, repository, row.number) + "** " + inertTitle(row.title)
    + "\n  - Why it is open: " + why + "\n  - Next step: " + next;
}

/** The rows of a list body as they are written: Map Issue number -> text (a title is one line, so it cannot fake a row). */
export function readListRows(body) {
  return new Map([...comparable(body).matchAll(/^- \*\*\[Issue (\d+)\]\(.*\n {2}- Why it is open: .*\n {2}- Next step: .*$/gmu)]
    .map((match) => [Number(match[1]), match[0]]));
}

/** The whole body. No time or run link in it, so the same list renders the same text and is not written again. */
export function renderReleasedOpenList(rows, repository) {
  const head = [
    RELEASED_OPEN_LIST_MARKER,
    "The work of these open Issues is in production, or they wait in `Awaiting release`, but the completion sweep will not close them."
      + " Each one needs a person.",
    "",
    "The sweep rewrites this Issue when the list changes and closes it when the list is empty. Do not edit it or use it as a task."
      + " [Completion rules](" + DOCS_URL + ").",
    "",
  ].join("\n");
  if (rows.length === 0) return head + "\nNothing is on the list now.\n";
  let body = head;
  for (const [index, row] of rows.entries()) {
    const entry = "\n" + renderRow(row, repository);
    if (body.length + entry.length > MAX_BODY) {
      body += "\n\n" + (rows.length - index) + " more Issues do not fit here.";
      break;
    }
    body += entry;
  }
  return body + "\n";
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

const comparable = (body) => String(body ?? "").replace(/\r\n?/gu, "\n").trimEnd();

/** The fresh list Issue, or an error when it is no longer only a list: it is never written over someone's work. */
async function readListForWrite(client, { owner, repo, number }) {
  const node = (await client.graphql(LIST_IDENTITY_QUERY, { owner, repo, number }))?.repository?.issue;
  const linked = node?.closedByPullRequestsReferences;
  const counts = [
    node?.projectItems?.totalCount,
    Array.isArray(linked?.nodes) ? countedLinkedPullRequests(linked, owner + "/" + repo).totalCount : null,
  ];
  if (node?.number !== number || !counts.every(Number.isInteger)) throw new Error("list Issue #" + number + " is unreadable");
  const list = releasedOpenListOf(node);
  const problems = [
    ...(list?.titled ? [] : ["its title, marker or author is not the list's"]),
    ...(node.issueType ? ["it has an Issue Type"] : []),
    ...(counts[0] > 0 ? ["it is in a Project"] : []),
    ...(counts[1] > 0 ? ["it has a linked pull request"] : []),
  ];
  if (problems.length > 0) throw new Error("Issue #" + number + " is not written as the list: " + problems.join(", "));
  return list;
}

/**
 * Bring the one list Issue in line with `rows`. `openLists` are the open Issues with the list marker the sweep already read.
 * Every change is one request, so a failure leaves the old state and the next run repeats it. Returns { action, issue }.
 */
export async function writeReleasedOpenList(client, { repository, rows, openLists }) {
  const titled = openLists.filter((list) => list.titled);
  const numbers = (lists) => lists.map((list) => "#" + list.number).join(", ");
  if (titled.length > 1) {
    throw new Error(titled.length + " open Issues are the released-but-open list ("
      + numbers(titled) + "); keep one and close the others by hand");
  }
  const [owner, repo] = repository.split("/");
  const root = "/repos/" + owner + "/" + repo + "/issues";
  const body = renderReleasedOpenList(rows, repository);
  const withLabel = (list) => (list.labels.includes(RELEASED_OPEN_LIST_LABEL) ? {} : { labels: [...list.labels, RELEASED_OPEN_LIST_LABEL] });
  const patch = async (number, change, state) => {
    const updated = await client.request(root + "/" + number, { method: "PATCH", body: change });
    if (updated?.state !== state) throw new Error("List Issue #" + number + " did not read back as " + state);
  };
  const [open] = titled;

  if (rows.length === 0) {
    if (!open) return { action: "none", issue: null };
    await readListForWrite(client, { owner, repo, number: open.number });
    await patch(open.number, { body, state: "closed", state_reason: "completed" }, "closed");
    return { action: "closed", issue: open.number };
  }
  if (open) {
    const changeOf = (list) => ({ ...(comparable(list.body) === comparable(body) ? {} : { body }), ...withLabel(list) });
    if (Object.keys(changeOf(open)).length === 0) return { action: "unchanged", issue: open.number };
    const change = changeOf(await readListForWrite(client, { owner, repo, number: open.number }));
    if (Object.keys(change).length === 0) return { action: "unchanged", issue: open.number };
    await patch(open.number, change, "open");
    return { action: "updated", issue: open.number };
  }
  // a renamed list, or work that starts with the marker: a second list beside it would be a guess
  if (openLists.length > 0) {
    throw new Error("open Issue(s) " + numbers(openLists) + " carry the list marker under another title; restore the title \""
      + RELEASED_OPEN_LIST_TITLE + "\" or remove the marker line");
  }
  const data = await client.graphql(CLOSED_LISTS_QUERY, { owner, repo, label: RELEASED_OPEN_LIST_LABEL });
  const nodes = data?.repository?.issues?.nodes;
  if (!Array.isArray(nodes)) throw new Error("closed list Issues are unreadable");
  const closed = nodes.map(releasedOpenListOf).find((list) => list?.titled);
  if (closed) {
    const fresh = await readListForWrite(client, { owner, repo, number: closed.number });
    await patch(closed.number, { body, state: "open", ...withLabel(fresh) }, "open");
    return { action: "reopened", issue: closed.number };
  }
  const created = await client.request(root, {
    method: "POST", body: { title: RELEASED_OPEN_LIST_TITLE, body, labels: [RELEASED_OPEN_LIST_LABEL] },
  });
  if (!Number.isInteger(created?.number)) throw new Error("the created list Issue has no number");
  return { action: "created", issue: created.number };
}

/** An error for the public run log: the request and status, never the answer body (it can quote a private Issue). */
export function publicErrorText(error) {
  const [line] = String(error instanceof Error ? error.message : error).split("\n");
  return (/^(?:[A-Z]+ \S+|GraphQL) -> \d{3}/u.exec(line)?.[0] ?? line).slice(0, 200);
}
