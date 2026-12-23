// The "released but still open" list of the completion sweep (.github#387, docs/workflow/completion.md).
//
// One Issue in the swept repository, found by RELEASED_OPEN_LIST_MARKER as the first line of its body plus
// `viewerDidAuthor` (written by the account of this token). It lists the open Issues the sweep refused to close although
// their work is released, for a person to act on. It never decides, closes or moves another Issue: it runs after the
// closing pass on that pass's results. completion.mjs supplies the production evidence and the reads of the sweep.

export const RELEASED_OPEN_LIST_MARKER = "<!-- chipin-completion:released-open-list -->";
export const RELEASED_OPEN_LIST_LABEL = "waits-owner";
export const RELEASED_OPEN_LIST_TITLE = "Released but still open: Issues the completion sweep did not close";

const DOCS_URL = "https://github.com/ChipIn-one/.github/blob/master/docs/workflow/completion.md#released-but-still-open-list";
const AWAITING_RELEASE = "Awaiting release";
// Not a refusal to act on: waiting for the release, or no longer open.
const NEVER_LISTED = new Set(["awaiting-production", "already-closed"]);
// "Could not tell in this run", not "not allowed": never a row, and while such an Issue could belong on the list the whole
// list is left as it is. Every other code, also one nobody classified, is a real refusal and is listed.
export const TEMPORARY_REFUSALS = Object.freeze([
  "stale-snapshot",
  "required-relationships-unreadable",
  "scope-history-unreadable",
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
  "      nodes { number body viewerDidAuthor labels(first: 100) { nodes { name } } }",
  "    }",
  "  }",
  "}",
].join("\n");

/** The list Issue of a GraphQL Issue node ({ number, body, labels }), or null when the node is any other Issue. */
export function releasedOpenListOf(node) {
  if (node?.viewerDidAuthor !== true) return null;
  const [firstLine] = String(node.body ?? "").split(/\r?\n/u);
  if (firstLine.trim() !== RELEASED_OPEN_LIST_MARKER) return null;
  return {
    number: node.number,
    body: node.body,
    labels: (node.labels?.nodes ?? []).map((label) => label?.name).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

const issueKey = (item) => item.repository + "#" + item.number;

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
 * { rows, unsettled }: the refused Issues to list, by number, and how many Issues that could belong on the list have a
 * temporary refusal (TEMPORARY_REFUSALS) in this run. `results` are the decisions of the closing pass, `facts` its reads per Issue
 * number ({ status, subIssues, blockedBy }), `isInProduction(mergeCommitSha)` the production evidence of this run.
 * An Issue refused for any reason except `awaiting-production` is listed when its Status is `Awaiting release`, one of
 * its linked PRs is in production, or a linked PR of one of its sub-issues is. Cheap conditions are tried first.
 * An Issue with a temporary refusal could belong when it meets a condition or a condition cannot be read.
 */
export async function selectReleasedOpenIssues(client, { repository, results, facts, isInProduction }) {
  // only a PR of this repository can be in its production receipt
  const anyInProduction = async (pullRequests) => {
    const merged = pullRequests
      .filter((pr) => pr.repository === repository && pr.mergedAt && SHA_PATTERN.test(String(pr.mergeCommitSha ?? "")))
      // the oldest merge is the likeliest to be released: usually one compare per Issue
      .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
    for (const pullRequest of merged) if (await isInProduction(pullRequest.mergeCommitSha)) return true;
    return false;
  };

  const rows = [];
  const undecided = [];
  let unsettled = 0;
  const belongs = async (row, pullRequests) => {
    if (!row.temporary) return anyInProduction(pullRequests);
    // the read that failed in the sweep may fail again here: that is the same "could not tell", not a failed list
    return anyInProduction(pullRequests).catch(() => true);
  };
  const add = (row) => {
    if (row.temporary) unsettled += 1;
    else rows.push(row);
  };
  for (const { issue, decision } of results) {
    if (decision.action !== "leave-open" || NEVER_LISTED.has(decision.code)) continue;
    const { status = null, subIssues: readSubIssues, blockedBy = [] } = facts.get(issue.number) ?? {};
    const subIssues = readSubIssues ?? [];
    const temporary = TEMPORARY_REFUSALS.includes(decision.code);
    const row = { number: issue.number, title: issue.title, code: decision.code, subIssues, blockedBy, temporary };
    const unknownSubIssues = temporary && readSubIssues === undefined;
    if (status === AWAITING_RELEASE || unknownSubIssues || await belongs(row, issue.linkedPullRequests ?? [])) add(row);
    else if (subIssues.length > 0) undecided.push(row);
  }

  const known = new Map(results.map(({ issue }) => [repository + "#" + issue.number, issue.linkedPullRequests ?? []]));
  const unread = new Map(undecided.flatMap((row) => row.subIssues)
    .filter((item) => REPOSITORY_PATTERN.test(String(item.repository)) && Number.isInteger(item.number) && !known.has(issueKey(item)))
    .map((item) => [issueKey(item), item]));
  const read = await readSubIssuePullRequests(client, [...unread.values()]);
  for (const row of undecided) {
    const pullRequests = row.subIssues.flatMap((item) => known.get(issueKey(item)) ?? read.get(issueKey(item)) ?? []);
    if (await belongs(row, pullRequests)) add(row);
  }
  return { rows: rows.sort((a, b) => a.number - b.number), unsettled };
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
  "relationship-not-reconciled": [
    "The Dependencies section names a blocking Issue that is not linked as a blocker on GitHub yet.",
    "Wait for the hourly relationships run; if this stays, fix or remove that line in the Dependencies section.",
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

/** Plain words for one refusal: { why, next }. */
export function describeRefusal(row, repository) {
  if (row.code === "required-sub-issue-incomplete") {
    const open = row.subIssues.filter((item) => item.state !== "closed");
    const dropped = row.subIssues.filter((item) => item.state === "closed" && item.stateReason !== "completed");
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
    const open = row.blockedBy.filter((item) => item.state === "open");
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
    const { why, next } = describeRefusal(row, repository);
    const entry = "\n- **" + issueLink(repository, repository, row.number) + "** " + inertTitle(row.title)
      + "\n  - Why it is open: " + why + "\n  - Next step: " + next;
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

/**
 * Bring the one list Issue in line with `rows`. `openLists` are the open list Issues the sweep already read. Every change
 * is one request, so a failure leaves the old state and the next run repeats it. Returns { action, issue }.
 */
export async function writeReleasedOpenList(client, { repository, rows, openLists }) {
  if (openLists.length > 1) {
    throw new Error(openLists.length + " open Issues are the released-but-open list ("
      + openLists.map((list) => "#" + list.number).join(", ") + "); keep one and close the others by hand");
  }
  const [owner, repo] = repository.split("/");
  const root = "/repos/" + owner + "/" + repo + "/issues";
  const body = renderReleasedOpenList(rows, repository);
  const withLabel = (list) => (list.labels.includes(RELEASED_OPEN_LIST_LABEL) ? {} : { labels: [...list.labels, RELEASED_OPEN_LIST_LABEL] });
  const patch = async (number, change, state) => {
    const updated = await client.request(root + "/" + number, { method: "PATCH", body: change });
    if (updated?.state !== state) throw new Error("List Issue #" + number + " did not read back as " + state);
  };
  const [open] = openLists;

  if (rows.length === 0) {
    if (!open) return { action: "none", issue: null };
    await patch(open.number, { body, state: "closed", state_reason: "completed" }, "closed");
    return { action: "closed", issue: open.number };
  }
  if (open) {
    const change = { ...(comparable(open.body) === comparable(body) ? {} : { body }), ...withLabel(open) };
    if (Object.keys(change).length === 0) return { action: "unchanged", issue: open.number };
    await patch(open.number, change, "open");
    return { action: "updated", issue: open.number };
  }
  const data = await client.graphql(CLOSED_LISTS_QUERY, { owner, repo, label: RELEASED_OPEN_LIST_LABEL });
  const nodes = data?.repository?.issues?.nodes;
  if (!Array.isArray(nodes)) throw new Error("closed list Issues are unreadable");
  const closed = nodes.map(releasedOpenListOf).find(Boolean);
  if (closed) {
    await patch(closed.number, { body, state: "open", ...withLabel(closed) }, "open");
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
