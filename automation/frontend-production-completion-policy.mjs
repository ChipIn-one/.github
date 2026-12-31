import { CONTRACT_SECTIONS, ISSUE_SECTION_HEADING } from "./issue-admission.mjs";
import { parseDeclarations, stripDeclarationLines } from "./relationships.mjs";

export const FRONTEND_REPOSITORY = "ChipIn-one/chipin-frontend";
export const INTEGRATION_BRANCH = "dev";
export const PRODUCTION_BRANCH = "main";

function leaveOpen(code, detail) {
  return { action: "leave-open", code, detail };
}

function closeCompleted(detail) {
  return { action: "close-completed", code: "production-complete", detail };
}

export function evaluateRequiredRelationships(issue) {
  if (issue.requiredRelationshipsReadable !== true) {
    return leaveOpen(
      "required-relationships-unreadable",
      "Required sub-issue/blocking relationships are unreadable; leave the Issue open and rerun after GitHub relationship reads recover.",
    );
  }

  const incompleteSubIssues = (issue.subIssues ?? []).filter((item) => (
    item.state !== "closed" || item.stateReason !== "completed"
  ));
  if (incompleteSubIssues.length > 0) {
    return leaveOpen(
      "required-sub-issue-incomplete",
      "Required sub-issue(s) are not closed/completed: "
        + incompleteSubIssues.map((item) => (
          (item.repository ?? "unknown") + "#" + item.number
          + " (" + (item.state ?? "unknown") + "/" + (item.stateReason ?? "unknown") + ")"
        )).join(", ")
        + ".",
    );
  }

  const openBlockers = (issue.blockedBy ?? []).filter((item) => item.state === "open");
  if (openBlockers.length > 0) {
    return leaveOpen(
      "blocked-by-open-issue",
      "Issue is still blocked by open Issue(s): "
        + openBlockers.map((item) => (item.repository ?? "unknown") + "#" + item.number).join(", ")
        + ".",
    );
  }

  const unreconciled = unreconciledDeclaredBlockers(issue);
  if (unreconciled.length > 0) {
    return leaveOpen(
      "relationship-not-reconciled",
      "`## Dependencies` declares blocker(s) without a native blocked-by edge yet: " + unreconciled.join(", ")
        + ". Wait for the relationships reconciler (or remove the declaration) and rerun.",
    );
  }

  return partialScopeBlocker(issue.linkedPullRequests ?? []);
}

const ISSUE_SCOPE_MARKER = "Issue scope:";

// `Issue scope: partial` in the body of the last merged linked pull request (.github#473): it did only a part of the
// Issue. The line is found like `Task identity:` (trimmed, same case, also inside a code fence). `partial` is the only
// value, so a line with any other text is a mistake and keeps the Issue open too. When several merged in the same
// second, one with the line is enough.
function partialScopeBlocker(pullRequests) {
  const lastMerge = Math.max(...pullRequests.filter((item) => item.mergedAt).map((item) => Date.parse(item.mergedAt)));
  const last = pullRequests.filter((item) => item.mergedAt && Date.parse(item.mergedAt) === lastMerge);
  const unreadable = last.find((item) => typeof item.body !== "string");
  if (unreadable) {
    return leaveOpen(
      "issue-scope-unreadable",
      "The body of the last merged linked PR #" + unreadable.number + " is unreadable; leave the Issue open and rerun.",
    );
  }
  const partial = last.find((item) => (
    item.body.split(/\r?\n/u).some((line) => line.trim().startsWith(ISSUE_SCOPE_MARKER))
  ));
  if (!partial) return null;
  return leaveOpen(
    "issue-scope-partial",
    "The last merged linked PR #" + partial.number + " did only a part of the Issue (`Issue scope: partial` in its body)."
      + " Link and merge a PR that does the rest.",
  );
}

// Declared `Blocked by:` targets that have no native blocked-by edge (.github#223 review: a blocker declared
// after the merge, before the reconciler ran, must not be bypassed by the scope exemption). Runs only when
// the caller supplies the current `body` (the shared completion.mjs sweep does; the legacy production-merge
// module does not). A missing target is ignored only when `declaredTargetStates[target]` is "closed" (a closed
// Issue would not block even with the edge, and the reconciler refuses edges to closed Issues); unknown state
// counts as open (fail closed).
export function unreconciledDeclaredBlockers(issue) {
  if (typeof issue?.body !== "string") return [];
  const native = new Set((issue.blockedBy ?? []).map((item) => (item.repository ?? "unknown") + "#" + item.number));
  const states = issue.declaredTargetStates ?? {};
  return parseDeclarations(issue.body).declarations
    .filter((declaration) => declaration.kind === "blocked_by" && !native.has(declaration.target))
    .filter((declaration) => states[declaration.target] !== "closed")
    .map((declaration) => declaration.target);
}

function latestTimestamp(...values) {
  const valid = values
    .filter(Boolean)
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((a, b) => b.time - a.time);
  return valid[0]?.value ?? null;
}

function isAfter(left, right) {
  if (!left || !right) return false;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  return Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime > rightTime;
}

function validTimestamps(values) {
  return (values ?? [])
    .filter((value) => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
}

const CHECKBOX_PATTERN = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\]/gmu;

export function normalizeCheckboxes(text) {
  return String(text ?? "").replace(/\r\n/gu, "\n").replace(CHECKBOX_PATTERN, "$1[ ]");
}

// Lines that can hide a recognized heading from a Markdown reader: a line whose content (after any `>` and list
// markers) starts a code fence or any HTML block (
// `<!--`, `<?`, `<!X`, `<![CDATA[`, or an open or close tag such as `<div>`, `<details>`, `<img … />`, `</span>`); a
// `<placeholder>` inside a line cannot start a block. Also
// heading-like lines a reader does not see as headings (a non-space, non-tab gap). Their exact CommonMark reading
// is not copied here: one of them before the last recognized heading makes the contract ambiguous (fail closed).
const OPAQUE_LINE =
  /^[ \t]*(?:(?:>|[*+-]|\d{1,9}[.)])[ \t]*)*(?:`{3}|~{3}|<(?:[!?]|\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)))/u;
const PLAIN_HEADING = /^#{2,3}[ \t]+[A-Za-z]+[ \t]*$/u;

/**
 * The scope contract of a body revision (.github#350): the text of `## Problem`, `## Outcome` and `## Acceptance`,
 * CRLF and checkbox toggles normalized. Sections are parsed as validateBody of issue-admission.mjs parses
 * them, line by line (shared `ISSUE_SECTION_HEADING`: `##` or `###`, case-insensitive): a section runs
 * from its heading to the next recognized section heading, so text under any other heading inside that range
 * (`## Scope`, `## Spec`, `## Checklist`, ...) is contract text. Blank lines at a section's start and whitespace at
 * its end are not part of it. Everything outside the three sections (preamble, `## Dependencies`,
 * `## References` with a `Design:` line there) is not part of the contract.
 * Returns null (projection ambiguous) when a contract heading is missing or repeated, the three are not in the
 * order Problem, Outcome, Acceptance, a recognized section heading follows a code fence or HTML block line
 * (a line starting, after any `>` or list markers, with ```, ~~~ or an HTML-like `<` such as `<!--`, `<?`, `<div>`,
 * `<img … />`, `</span>`) or has a gap
 * other than spaces or tabs,
 * or the text has a U+2028/U+2029 separator; callers then fail closed.
 */
export function contractProjection(text) {
  const raw = String(text ?? "");
  // LS and PS end a line for the `m` flag (validateBody) but not for a Markdown reader: ambiguous, fail closed.
  if (/[\u2028\u2029]/u.test(raw)) return null;
  // CRLF and a lone CR are line endings for both, so one split line is one regex line.
  const lines = normalizeCheckboxes(raw.replace(/\r\n?/gu, "\n")).split("\n");
  const markers = [];
  let lastOpaque = -1;
  for (const [index, line] of lines.entries()) {
    if (OPAQUE_LINE.test(line)) lastOpaque = index;
    const section = ISSUE_SECTION_HEADING.exec(line);
    if (!section) continue;
    // A recognized heading after a fence or HTML block opener may be quoted text to a reader while validateBody
    // ends a section there; a heading with an unusual gap is no heading to a reader: ambiguous, fail closed.
    if (lastOpaque >= 0 || !PLAIN_HEADING.test(line)) return null;
    markers.push({ index, name: section[1].toLowerCase() });
  }
  const sections = [];
  let previous = -1;
  for (const name of CONTRACT_SECTIONS) {
    const found = markers.filter((marker) => marker.name === name);
    if (found.length !== 1 || found[0].index < previous) return null;
    previous = found[0].index;
    const end = markers.find((marker) => marker.index > found[0].index)?.index ?? lines.length;
    sections.push(lines.slice(found[0].index + 1, end).join("\n").replace(/^(?:[ \t]*\n)+/u, "").trimEnd());
  }
  return JSON.stringify(sections);
}

// Fallback projection for a pair where the contract is ambiguous in either revision (fail closed: the pair is
// judged by the narrower pre-#350 rule): CRLF and checkbox toggles normalized (#178) and the well-formed
// relationship declaration lines of `## Dependencies` removed (#223). null when the Dependencies section is
// ambiguous.
function relationshipProjection(text) {
  return stripDeclarationLines(normalizeCheckboxes(text));
}

/**
 * Whether two consecutive body revisions have the same scope (.github#350). Identical after checkbox
 * normalization: same. Both contracts well defined: same exactly when the contracts are equal (text outside the
 * three sections never counts). Otherwise (a contract heading missing, repeated or out of order, a recognized
 * heading after a code fence or HTML block line or with an unusual gap, or a U+2028/U+2029 separator, in either revision)
 * the contract cannot be compared and only the pre-#350 rule can make the pair the same: identical apart from
 * well-formed declaration lines inside a single `## Dependencies` section (#223); any other byte counts.
 */
export function isSameScopeText(previous, next) {
  if (normalizeCheckboxes(previous) === normalizeCheckboxes(next)) return true;
  const beforeContract = contractProjection(previous);
  const afterContract = contractProjection(next);
  if (beforeContract !== null && afterContract !== null) return beforeContract === afterContract;
  const before = relationshipProjection(previous);
  const after = relationshipProjection(next);
  return before !== null && after !== null && before === after;
}

function hasInvalidTimestamp(values) {
  return (values ?? []).some((value) => typeof value !== "string" || !Number.isFinite(Date.parse(value)));
}

function scopeHistoryUnreadable(detail) {
  return {
    floor: null,
    blocker: leaveOpen(
      "scope-history-unreadable",
      "Issue timeline or edit history is unreadable; leave the Issue open and rerun: " + detail,
    ),
  };
}

/**
 * Resolve the moment after which fresh implementation evidence is required.
 *
 * Without `scopeHistory` the legacy rule applies: any body edit (`lastEditedAt`) or reopen (`reopenedAt`)
 * after the last merge is a scope change. With `scopeHistory` (timeline closes/reopens/renames and the
 * body edit history) the rule is refined:
 * - a reopen is ignored when the close it reverts happened after every PR merged before that reopen
 *   (an early manual close after the implementation merged, undone to let automation finish);
 * - a body edit counts only when the contract (`## Problem`, `## Outcome`, `## Acceptance`) changed beyond
 *   `- [ ]` / `- [x]` toggles (#350, isSameScopeText); text outside the three sections never counts. When the
 *   contract is ambiguous in either revision, only the pre-#350 rule applies (checkbox toggles and #223
 *   declaration lines inside `## Dependencies` ignored, any other byte counts);
 * - a title rename always counts.
 * Unreadable history fails closed.
 */
export function resolveScopeFreshnessFloor(issue, mergedAtValues = []) {
  const history = issue.scopeHistory;
  if (history === undefined) {
    return { floor: latestTimestamp(issue.lastEditedAt, issue.reopenedAt), blocker: null, reasons: [] };
  }
  if (!history || typeof history !== "object" || history.readable !== true) {
    return scopeHistoryUnreadable(history?.detail ?? "no readable scope history was provided.");
  }
  if (hasInvalidTimestamp(history.closedAt) || hasInvalidTimestamp(history.reopenedAt) || hasInvalidTimestamp(history.renamedAt)) {
    return scopeHistoryUnreadable("a timeline event has no readable timestamp.");
  }
  if (hasInvalidTimestamp(mergedAtValues)) {
    return scopeHistoryUnreadable("a linked pull request has no readable mergedAt.");
  }

  const merges = validTimestamps(mergedAtValues);
  const closes = validTimestamps(history.closedAt);
  const reasons = [];

  for (const reopenedAt of validTimestamps(history.reopenedAt)) {
    const precedingClose = closes.filter((closedAt) => !isAfter(closedAt, reopenedAt)).at(-1) ?? null;
    const mergedBetween = precedingClose !== null && merges.some((mergedAt) => (
      isAfter(mergedAt, precedingClose) && !isAfter(mergedAt, reopenedAt)
    ));
    if (precedingClose !== null && !mergedBetween) continue;
    reasons.push({ at: reopenedAt, kind: "reopened" });
  }

  for (const renamedAt of validTimestamps(history.renamedAt)) {
    reasons.push({ at: renamedAt, kind: "title changed" });
  }

  const revisions = Array.isArray(history.bodyRevisions) ? history.bodyRevisions : [];
  if (issue.lastEditedAt) {
    if (revisions.length < 2) {
      return scopeHistoryUnreadable("the Issue was edited (" + issue.lastEditedAt
        + ") but fewer than two body revisions are available.");
    }
    for (const revision of revisions) {
      if (typeof revision?.body !== "string" || !Number.isFinite(Date.parse(revision?.editedAt ?? ""))) {
        return scopeHistoryUnreadable("a body revision has no readable text or timestamp.");
      }
    }
    const ordered = [...revisions].sort((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt));
    // The earliest revision must be the original body (its editedAt equals the Issue createdAt);
    // otherwise the first real edit cannot be compared and a scope change could be missed.
    if (issue.createdAt && Date.parse(ordered[0].editedAt) !== Date.parse(issue.createdAt)) {
      return scopeHistoryUnreadable("the earliest body revision (" + ordered[0].editedAt
        + ") is not the original body (createdAt " + issue.createdAt + ").");
    }
    if (Date.parse(ordered.at(-1).editedAt) !== Date.parse(issue.lastEditedAt)) {
      return scopeHistoryUnreadable("the latest body revision (" + ordered.at(-1).editedAt
        + ") does not match lastEditedAt (" + issue.lastEditedAt + ").");
    }
    for (let index = 1; index < ordered.length; index += 1) {
      if (isSameScopeText(ordered[index - 1].body, ordered[index].body)) continue;
      reasons.push({ at: ordered[index].editedAt, kind: "text edited" });
    }
  }

  const floor = latestTimestamp(...reasons.map((reason) => reason.at));
  return { floor, blocker: null, reasons };
}

async function findProductionRelease(pullRequest, releases, containsCommit) {
  for (const release of releases) {
    if (Date.parse(release.mergedAt) < Date.parse(pullRequest.mergedAt)) continue;
    if (await containsCommit(pullRequest.mergeCommitSha, release.headSha)) return release;
  }
  return null;
}

export async function evaluateIssueForCompletion(issue, {
  repository = FRONTEND_REPOSITORY,
  releases = [],
  containsCommit,
  readScopeHistory,
} = {}) {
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
  const productionReceipts = [];

  for (const pullRequest of issue.linkedPullRequests) {
    const identity = (pullRequest.repository ?? "unknown") + "#" + pullRequest.number;
    if (identities.has(identity)) {
      return leaveOpen("ambiguous-development", "Duplicate Development PR identity: " + identity + ".");
    }
    identities.add(identity);

    if (pullRequest.repository !== repository) {
      return leaveOpen(
        "ambiguous-development",
        "Linked PR " + identity + " is outside the frontend repository; v1 will not guess cross-repository completion.",
      );
    }

    if (!pullRequest.mergedAt || !pullRequest.mergeCommitSha) {
      return leaveOpen(
        "implementation-not-merged",
        "Linked frontend PR #" + pullRequest.number + " is not merged with readable merge evidence.",
      );
    }

    mergedAtValues.push(pullRequest.mergedAt);

    if (pullRequest.baseRefName === PRODUCTION_BRANCH) {
      if (pullRequest.headRefName !== INTEGRATION_BRANCH || pullRequest.headRepository !== repository) {
        return leaveOpen(
          "ambiguous-production",
          "Linked PR #" + pullRequest.number
            + " targets main but is not the canonical same-repository dev -> main release path.",
        );
      }
      productionReceipts.push("PR #" + pullRequest.number + " merged directly through dev -> main.");
      continue;
    }

    if (pullRequest.baseRefName !== INTEGRATION_BRANCH) {
      return leaveOpen(
        "ambiguous-development",
        "Linked PR #" + pullRequest.number + " targets unsupported base "
          + (pullRequest.baseRefName ?? "unknown") + "; expected dev or canonical dev -> main.",
      );
    }

    if (typeof containsCommit !== "function") {
      throw new Error("containsCommit callback is required for dev implementation evidence");
    }

    const release = await findProductionRelease(pullRequest, releases, containsCommit);
    if (!release) {
      return leaveOpen(
        "awaiting-production",
        "Linked PR #" + pullRequest.number
          + " is merged to dev but no merged dev -> main release snapshot contains its merge commit.",
      );
    }

    productionReceipts.push("PR #" + pullRequest.number + " reached main via release PR #" + release.number + ".");
  }

  if (issue.scopeHistory === undefined && typeof readScopeHistory === "function") {
    const history = await readScopeHistory(issue);
    issue = { ...issue, scopeHistory: history && typeof history === "object" ? history : null };
  }
  const freshness = resolveScopeFreshnessFloor(issue, mergedAtValues);
  if (freshness.blocker) return freshness.blocker;

  const hasFreshImplementationEvidence = freshness.floor === null
    || mergedAtValues.some((mergedAt) => isAfter(mergedAt, freshness.floor));
  if (!hasFreshImplementationEvidence) {
    // every change after the last merge, not only the latest one
    const lastMergedAt = latestTimestamp(...mergedAtValues);
    const reasons = (freshness.reasons ?? [])
      .filter((reason) => lastMergedAt === null || isAfter(reason.at, lastMergedAt))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((reason) => reason.kind + " at " + reason.at);
    return leaveOpen(
      "scope-changed-after-implementation",
      "The Issue was edited or reopened after all currently linked implementation PRs merged"
        + (reasons.length > 0 ? " (" + reasons.join(", ") + ")" : "")
        + ". Link and merge fresh required implementation evidence before automatic completion.",
    );
  }

  return closeCompleted(productionReceipts.join(" "));
}
