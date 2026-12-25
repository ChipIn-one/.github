# GitHub coordination automation

This directory contains narrow, fail-closed automation for ChipIn GitHub coordination.

## Workflow status model

Project #5 `Status` uses `Backlog`, `Todo`, `In Progress`, `Awaiting release`, and `Done`. `Awaiting release` is written only by the completion engine (`completion.mjs`, production-merge or deployment-receipt, `CHIPIN_COMPLETION_AWAITING_RELEASE=1`) for an open Issue whose linked PRs are merged into the integration branch but not yet released; it never closes anything. `Done` is accepted only as a derived mirror of an Issue already `closed/completed`; terminal completion authority remains native Issue closure. `DEV`/`PROD` stay retired. The retired DEV-readiness reader/writer workflows are not part of the active automation surface; PR merge state remains native GitHub evidence.

## Repository registry

`registry.mjs` loads and validates `../workflow-registry.yaml` (see [docs/workflow](../docs/workflow/README.md)): repository kind, owner, branches, protection and capabilities.
`development-link.mjs`, `create-milestone.mjs` and `pr-metadata.mjs` read repository allowlists, integration branches and owners from it; `registry.test.mjs` guards the admission and intake modules that still carry their own literals against drift.
Validate locally with `node automation/registry.mjs --validate`; `automation-tests` runs it on every pull request.

## Native relationships

`relationships.mjs` is the only writer of native Issue relationships (`blocked by`, `relates to`, parent/sub-issue). It parses `Blocked by:`, `Blocks:`, `Relates to:` and `Parent:` lines in `## Dependencies`, adds missing native edges (never removes, inverts or re-parents), mirrors native edges back into the body, reads every write back, and exposes the read-only blocker gate used by `readAdmission()` (`BLOCKED_BY_DEPENDENCY`). `reconcile` is run by `.github/workflows/relationships-reconcile.yml`; `declare` writes lines and edges for one Issue; `issue-intake.mjs apply create` accepts `--blocked-by/--blocks/--relates-to/--parent`. See [docs/workflow/relationships.md](../docs/workflow/relationships.md).

Blocker gate rule (.github#307): a native `blocked by` Issue is satisfied when it is closed, or when it is open and its single ChipIn Development Project #5 item (organization `ChipIn-one`; a same-numbered Project of another owner never counts) has Status exactly `Awaiting release` or `Done`, i.e. its work is merged and waits only for the Production release sweep. Every other case returns `BLOCKED_BY_DEPENDENCY` (fail closed): open with any other Status, no unarchived Project #5 item, more than one, an empty Status, a truncated, mismatched or unreadable read, or an unreadable native state. `readIssueSnapshot()` (`github-metadata.mjs`) reads all blockers' Project items in one extra GraphQL request (`blockedBy(first: 50)` x `projectItems(first: 20, includeArchived: false)`), only when the Issue has an open native blocker; closed blockers carry no Status, so a closed blocker's Project moves do not change the admission revision (an open blocker's Status, like its state, does). A transient failure of that read (5xx, 408/429, rate limit, network, where the transport surfaces it as such) is rethrown as `Native Issue unreadable` (BLOCKED) and left to the existing admission retries, never reported as a dependency blocker. The read uses the same admission principal that already reads Project #5 (`CHIPIN_DEV_READ_TOKEN` in the FE `frontend-ci`/`pr-metadata` and BE `pull-request-checks`/`native-development-link` workflows), so that token needs Projects read for the organization (classic `read:project`, or fine-grained organization permission Projects: read) plus Issues read on every repository a blocker lives in; on a 401/403 or "not accessible" answer the diagnostic says `Projects read denied` and names the missing scope. Agents still never edit relationships: the only other way out is a human removing the native edge.

## Conformance audit

`conformance.mjs audit` compares every `workflow-registry.yaml` repository (integration branch) with its record: callers, pins against `ChipIn-one/.github` tags, Dependabot `github-actions`, routing block and the `contextPath` file when the workspace record declares one, visibility, protection, required checks and the up-to-date rule (both ways), pull requests in Project #5, closed Issues with open PRs, merges past a red required check. `upsert` keeps one drift Issue per repository. Run weekly by `.github/workflows/conformance-audit.yml`; see [docs/workflow/conformance.md](../docs/workflow/conformance.md).

## Release

`release.mjs` turns "what merged since the previous tag" into a version, a tag and a GitHub Release for registry repositories with a release strategy (`plan` reads only; `apply` needs `--activate release-v1` and `CHIPIN_RELEASE_WRITE=1`). The version is the previous tag bumped by the maximum `## Version impact` of the included pull requests; a missing or invalid impact, a tag on another commit, a commit outside the release branch or a failed read-back blocks. `release-action/` wraps it for the reusable `.github/workflows/release.yml`; callers come from `templates/caller-release-*.yml`. See [docs/workflow/release.md](../docs/workflow/release.md).

## Completion

`completion.mjs` is the single completion engine: it reads the registry record, runs only when `capabilities.completion: automatic`, and picks the strategy from `completion`. `production-merge` (frontend) delegates unchanged to `frontend-production-completion.mjs`; `integration-merge` (`.github`, knowledge base) closes an Issue once every Development-linked same-repository PR (base and `headRepository`) is merged into `branches.integration` and its merge commit is still in that branch head. Both share the fail-closed gates (native Development link read from `closedByPullRequestsReferences`, merged PR evidence, no open blockers or incomplete sub-issues, no scope change after the last merge, stale-snapshot check); `integration-merge` additionally fails closed when `sub_issues_summary.total` does not match the listed sub-issues and counts any reopen after the last merge as a scope change. `deployment-receipt` (.github#212) runs every `integration-merge` gate and then requires each linked PR's merge commit to be contained in a valid production receipt: a GitHub Deployment of the registry `productionEvidence` environment (one exact name or a list of exact names, matched by exact string equality, #287) and creator, newest status `success`, SHA on the integration branch; merged but not yet received gives `awaiting-production`. Per-environment `productionEvidence` (a list of entries, #337; the frontend: the Workers app receipt only since #348, Vercel receipts until 2026-12-16) trusts only the newest Deployment across every named environment, validated for its own entry (a Workers receipt through `verifyWorkflowRunReceipt`), with no fallback to an older one. The only Issue mutation is `state=closed`, `state_reason=completed`; for `production-merge` and `deployment-receipt` it also upserts one marked explanatory comment on an Issue closed by hand before production (.github#263, never a reopen or field edit). The frontend org sweep also sets `CHIPIN_COMPLETION_RELEASED_OPEN_LIST=1`: `released-open-list.mjs` then keeps one Issue in chipin-frontend with the released Issues it did not close and why (.github#387). `manual` does not run (an org sweep with `CHIPIN_COMPLETION_SKIP_MANUAL=1` gets a green `skipped` receipt instead). The frontend record (`deployment-receipt` on canonical `master` since .github#216) is `automatic` with `completionRunner: org-sweep` since .github#217: no FE caller, the org sweep is its only runner; `production-merge` and `frontend-production-completion.mjs` stay for the dev/main rollback record only. Writes need `CHIPIN_COMPLETION_WRITE=1`; `CHIPIN_COMPLETION_PROJECT_RECONCILE=0` keeps repository-local runs away from Project #5; `CHIPIN_COMPLETION_AWAITING_RELEASE=1` (production-merge or deployment-receipt with Project reconciliation on) moves `Todo`/`In Progress` to `Awaiting release` for `awaiting-production` Issues, used by the org workflow `.github/workflows/frontend-production-completion.yml`, which runs `completion.mjs --repository ChipIn-one/chipin-frontend`. `completion-action/` wraps it for repository-local callers (`templates/caller-completion-integration.yml`, knowledge base, repository token: blockers in other private repositories are invisible to it; `templates/caller-completion-deployment-receipt.yml`, `deployment_status` + push (`workflow_run` of the deploy workflow + push for a `verifier: workflow-run` record, the backend), input `awaiting-release: "true"` with an org token that writes Project #5); `.github` runs it through `.github/workflows/integration-completion.yml` with the org write PAT `CHIPIN_ISSUE_WRITE_TOKEN` (as `CHIPIN_CANONICAL_WRITE_TOKEN`, workflow `permissions: contents: read`, Project #5 repair on). GitHub's native "Auto-close issues with merged linked pull requests" must be disabled by the owner in every `integration-merge` repository, otherwise GitHub closes linked Issues on merge without these gates. The `.github` development-link caller lands with the org pin bump after the first tag containing #179. See [docs/workflow/completion.md](../docs/workflow/completion.md).

## Slack notification

`slack-notify.mjs` posts one message to a Slack Incoming Webhook; `slack-notify-action/` wraps it as the shared composite action for every repository (.github#276). The action runs `slack-notify-cli.mjs`; `slack-notify.mjs` itself has no side effects on import.

Inputs:

- `webhook-url` (optional, default empty): the Incoming Webhook URL. It must come from `secrets.*`: a `vars.*` or literal value is printed in the step log (the `with:` header) before the action can mask it. Empty means `skipped`.
- `text` (required): Slack mrkdwn built by the caller; it is also the fallback text when `blocks` is set.
- `blocks` (optional, default empty): Block Kit blocks as a JSON array string. Invalid JSON or a non-array is `failed`.
- `timeout-seconds` (optional, default `10`, capped at 60): one deadline for the request, the headers and the body read.

Output `result`: `sent`, `skipped` (no webhook) or `failed` (webhook not `https://hooks.slack.com/...`, invalid input, timeout, network error or non-2xx answer). It is empty only when the runner's `$GITHUB_OUTPUT` file cannot be written.

Contract: a notification never fails the caller job. Every outcome exits 0; `failed` also writes a `::warning::` line, and if the notifier cannot start at all the step still writes `result=failed`. The webhook URL is masked with `::add-mask::` before the request and is never printed otherwise, not even when it is rejected. A non-2xx answer reports the status code and at most a short sanitized snippet of the body.

Escaping is the caller's job: pass external values (PR titles, branch names, commit messages) through `env:`, never `${{ }}` inside `run:`, and escape `&`, `<` and `>` (Slack rules) before they go into `text`. JavaScript callers may import `escapeMrkdwn` from `slack-notify.mjs`; anything equivalent is fine. Use a random heredoc delimiter when writing multi-line values to `$GITHUB_OUTPUT`. Pin the action by full commit SHA:

```yaml
- name: Build the message
  id: message
  env:
    PR_TITLE: ${{ github.event.pull_request.title }}
  run: |
    set -euo pipefail
    title="$(printf '%s' "$PR_TITLE" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"
    delimiter="EOF_$(openssl rand -hex 8)"
    { echo "text<<$delimiter"; echo "Merged: $title"; echo "$delimiter"; } >> "$GITHUB_OUTPUT"
- name: Notify Slack
  uses: ChipIn-one/.github/automation/slack-notify-action@<full-commit-sha> # vX.Y.Z
  with:
    webhook-url: ${{ secrets.SLACK_WEBHOOK_CI }}
    text: ${{ steps.message.outputs.text }}
```

Tests: `slack-notify.test.mjs` (injected fetch, no network; includes the action step's fallback).

## Daily summary

`daily-summary.mjs --output <file>` builds the daily Slack message of `#day-summary` (.github#439, look: .github#445, layout: .github#448) as JSON with `text` (the title) and `blocks`: a header with the title, the time of the snapshot, then a divider, a header and the lines for each repository. The time is the moment the read started, and Slack shows it in the time zone of each reader. Repositories never share a section; one whose lines are over 3,000 characters continues in another section. A blank line ends every repository but the last, unless it does not fit. It only reads GitHub, with `GITHUB_TOKEN`, and keeps no state.

Per registry repository (without `admission: off`), leaving out zeros and repositories without content:

- one line with the title for every P0 (`:alert:`) and at most three P1 (`:gachi-bass:` bug, ✨ feature, 🔧 task and any other type), then `➕ N more P1`. Order: Bug by Severity, Feature, Task, the older first. Only Issues in Todo or Backlog without sub-issues;
- `:dumaju:` open pull requests, `:rage-face:` those created more than 7 days ago (drafts and Dependabot included): the five oldest, then `+N`;
- `:idinahuipon:` P2 and `:vsem-pohui:` bugs of Severity Minor, both not started and without sub-issues, 🚧 in progress, `:trol-facel:` awaiting release, `:amaze-gachi:` pull requests merged in the last 24 hours.

Every number is a link. The pull request counts lead to a search in the repository, the others to Project #5 (view 1, "All") with a filter, because search does not know the Status. The lists are live, so they move on after the message, and the list behind `N more P1` holds all P1 that have not started, also the three above it. A title is external text: `titleText` makes it one line of at most 70 characters without markup, and mentions, emoji codes and URLs in it stay plain text.

It is all or nothing: a failed or incomplete read, a Status that the registry does not name, or a message that Slack would refuse (more than 50 blocks, a line over 3,000 characters, or a header over 150) ends with exit code 1 and no file. The log holds totals only, never a title or an Issue number; among them are the open P0 to P2 Issues without a Project Status, which the message leaves out. `.github/workflows/daily-summary.yml` runs it and posts the file; the channel and secret are in [notifications.md](../docs/workflow/notifications.md).

`daily-summary-due.mjs` decides whether a scheduled run posts (.github#455). The schedule tries every hour, and the script uses the real time, not the planned one:

- before 10:00 (+07) the summary is not due;
- after that it is due until a run of the workflow has posted on the same day (+07). A run has posted when the step `Post to Slack` succeeded in any attempt, whatever started the run and however it ended; the end of that step gives the day. A scheduled post counts only from 10:00 (+07) on, because an earlier one is the late summary of the day before; a manual post counts for the whole day. A skipped step (message only, not due, no webhook) and a failed one do not count;
- it reads the runs created in the last 7 days and opens those updated today or not finished. A post by a repeated run that is older than that is not seen;
- a failed or incomplete read ends with exit code 1, and nothing is posted. A finished job whose post step has no result is such a read; a manual run with `post` on ends that state. A green run of another branch than `master` without the step is ignored.

It uses the token of the job with `actions: read`. A manual run does not ask it. The record depends on the step name, so do not rename `Post to Slack`, and keep it skipped or red when nothing was sent.

Tests: `daily-summary.test.mjs`, `daily-summary-due.test.mjs`.

## Issue intake

`issue-intake.mjs` provides one bounded create/finalize and reconcile path for new ChipIn issues. It reuses active schema IDs and shared Project/Issue readers from `github-metadata.mjs`; migration #117 is historical only.

- `plan reconcile` reads one existing issue and reports exactly what is missing.
- `apply reconcile` writes only missing requested values, ensures one Project #5 membership, initializes `Backlog` only when Status is absent, and reads everything back.
- `plan create` validates explicit Issue Type/Priority/applicable Severity without creating anything; Milestone is optional and is never inferred or mutated by intake.
- `apply create` creates with explicit Issue Type / issue-field values, persists the returned issue identity before Project writes, then runs the same reconciliation and read-back path.
- conflicting existing human values, duplicate membership, permission failures, schema drift, or unreadable read-back produce an incomplete result rather than overwrite/guess/success.
- apply mode requires both `--activate issue-intake-v1` and `CHIPIN_ISSUE_WRITE=1`.

`issue-draft-check.mjs` is the offline draft check for a new Issue (#285): the same offline rules as the writer (body, classification, owner, `## Dependencies` declarations), all reported at once, no GitHub call and no credential, `DRAFT_OK` or `DRAFT_BLOCKED`. It is step 3 of the [agent create path](./issue-intake.md#agent-create-path-local-session-285); it is not admission.

The UI entry point is the manual `.github/workflows/issue-metadata-finalize.yml` workflow. It runs the full automation test suite before plan/apply. Read-only plans can use `CHIPIN_DEV_READ_TOKEN`; writes require the separate `CHIPIN_ISSUE_WRITE_TOKEN`.

For API clients/connectors that can create normal Issues but cannot mutate Issue Fields / Issue Type / Projects v2, `.github/workflows/issue-intake-connector-bridge.yml` accepts a narrowly formatted control issue in this repository. `issue-intake-request.mjs` validates the trusted author/trigger actor, exact target, request schema, and canonical classification, persists a durable normalized queue snapshot, then a repository-wide serialized drain invokes the same existing `issue-intake.mjs apply reconcile` path. The manual UI finalizer uses this same queue for apply operations. Pending drain replacement cannot lose a request because queue state exists before concurrency admission. The bridge never implements a second metadata writer.

See [issue-intake.md](./issue-intake.md) for CLI examples, connector request format, retry semantics, the named-gap reconciliation plan, and the live activation procedure.

## Native Development linking

`development-link.mjs` is the shared fail-closed reconciler for implementation PRs in
`ChipIn-one/chipin-frontend`, `ChipIn-one/chipin-backend`,
`ChipIn-one/chipin-android`, `ChipIn-one/chipin-ios`, and `ChipIn-one/chipin-knowledge-base`.

- The task identity is the existing canonical `ChipIn-one/<repository>#<issue-number>` value.
  Automatic PR-event reconciliation reads it only from one exact PR-body line,
  `Task identity: ChipIn-one/<repository>#<issue-number>`. Manual reconciliation may pass the
  same canonical identity as an explicit workflow input. The marker/input is identity transport
  only; it is never implementation evidence.
- Plain URLs, closing keywords, branch names, PR titles, matching numbers, Milestones, and other
  prose are never identity fallbacks.
- The only write is GitHub GraphQL `addCloseIssueReferences(issueId, pullRequestIds)`. Before a
  write, and again after it, the reconciler reads
  `closedByPullRequestsReferences(includeClosedPrs: true, userLinkedOnly: true)` with complete
  pagination. Success is impossible without exact native read-back. The one exception is GitHub's
  per-Issue cap on user-linked Development references: when the mutation's whole answer is
  `Issue exceeds manual reference limit` and a fresh read shows no link, the result is
  `skipped-reference-limit` (`readBackConfirmed: false`) with a warning, not a failure; the PR's Task
  identity line stays its Issue mapping and the opt-in `In Progress` writer does not run. See
  [pr-metadata.md](pr-metadata.md#github-manual-reference-limit).
- A closing keyword in the PR body (`Closes #N`, `Fixes #N`, …) makes GitHub hold the PR as an
  *automatic* closing reference. The mutation was observed to return normally without creating a
  user-linked reference in that state (.github#125, chipin-backend#159 / PR #176), so the read-back
  fails. After a failed read-back the reconciler reads
  `closedByPullRequestsReferences(includeClosedPrs: true, excludeUserLinked: true)` for diagnostics only and, when the PR is
  there, the error says `AUTOMATIC_CLOSING_REFERENCE` and asks to remove the closing keyword. An
  automatic reference is never accepted as the link; an unreadable diagnostic read says the cause is
  unknown and changes nothing else.
- An already linked PR is an idempotent success. More than one implementation PR may link to the
  same Issue, and unrelated existing links are preserved.
- Missing/ambiguous identity, unsupported repositories, unreadable Issue/PR/relationship state,
  unavailable mutation permission/capability, incomplete pagination, and failed read-back all
  block without guessing (the manual reference limit above is the only non-blocking mutation refusal).
- This path never closes/reopens an Issue, writes `Done`, or implements production completion from #40.
  Its only Project #5 write is the opt-in `In Progress` writer (.github#218, action input
  `set-in-progress`, default off, with `project-status-token`): after the link is read back it moves the
  open Issue's Status `Backlog`/`Todo` to `In Progress` (not for draft or Dependabot PRs), leaves every other
  value, and never fails the link: deterministic faults (write path, Project access, configuration) exit 1
  after the link, anything transient or drifted is a warning. See [docs/workflow/completion.md](../docs/workflow/completion.md#in-progress-at-development-link).

The composite action at `automation/development-link-action/action.yml` packages this reconciler
for minimal repository-local PR-event callers. Organization `.github` workflows are not inherited
by sibling repositories, so FE/BE/KB each need a small caller on their canonical integration branch.
Those callers use normal `pull_request` metadata events, never check out or execute PR code, and
automatically reconcile only same-repository PR heads; fork PRs therefore have no write path. The
caller file ignores a PR that changes only that same caller path so its initial bootstrap does not
self-block before any local task identity exists; manual reconciliation remains available. The caller
grants `issues: write`, `pull-requests: read`, and `contents: read`; missing task identity or any
native mutation/read-back problem still fails eligible same-repository reconciliation instead of
substituting a textual link.

## Repository-local milestone creation

`create-milestone.mjs` is a shared repository-scoped control-Issue reconciler exposed by
`automation/create-milestone-action/action.yml`.
The allowlist contains **FE and BE only**; KB remains specification/documentation
and does not receive a product-release milestone caller. The FE and BE callers each
grant only `contents: read` and `issues: write`, and pass the local `GITHUB_TOKEN`;
no shared PAT, webhook, Project API, or alternate release metadata is needed.

Control Issues use `[create-milestone] <title>` and mandatory `Description:`
with optional `Due date: YYYY-MM-DD`. Both the original Issue author and
the triggering GitHub actor must have write/maintain/admin permission.
Ordinary Issues are ignored. Closed and open
milestones both participate in deduplication, and existing release objects are
never reopened or changed. Callers serialize competing requests through
`concurrency.queue: max`, and the reconciler re-reads conflicts and writes an
updatable bot receipt with milestone URL and number. Errors leave the Issue open.

Each repository must merge its caller workflow to its own **default branch**
before an Issue event can invoke it. See
[create-milestone-action/README.md](./create-milestone-action/README.md) and
`create-milestone.test.mjs`. A live canary is independent of Project #5
membership reconciliation and Release-scope retirement.

## Historical metadata migration

`metadata-migration.mjs` implements the completed task #6 / backend #117 migration as historical, auditable evidence. Active intake imports `github-metadata.mjs` directly; the historical mapping is not canonical schema.

- Active Organization Issue Field IDs (Priority/Severity) and Issue Type IDs are pinned in `metadata-migration.config.json`. The retired Release scope definition and old backend mapping live only under `historicalMigration` so the old run can be reproduced without making that field active authority.
- Shared schema verification checks only active fields. Historical migration adapts its explicitly historical configuration before reproducing old #117 checks.
- Issue Type, Project membership, native dependencies/parent/sub-issues, and Project Status are read independently.
- canonical writes are re-read before any legacy cleanup.
- inaccessible or inconsistent structured state fails closed.
- `apply` requires both `--activate issue-117` and `CHIPIN_METADATA_APPLY=1`; CI never supplies either.
- a state file checkpoints completed issues for resumable operator runs.

See [metadata-migration.md](./metadata-migration.md) for the prepared diff, permissions, and activation procedure.

## Knowledge-base documentation validation

`.github/workflows/kb-docs-validation.yml` is the trusted external host for the existing
`ChipIn-one/chipin-knowledge-base/infra/check-docs.py` validator. It does not copy or reimplement
validator logic.

- the workflow resolves `chipin-knowledge-base@master` to an immutable SHA with the existing
  `CHIPIN_DEV_READ_TOKEN`, then checks out that exact revision without persisting the credentials;
- Python 3.13 installs the KB-pinned `infra/requirements-docs.txt`, then runs both validator
  `--self-test` and the full `--base master` check;
- an artifact receipt records target/check-out SHA, validator and dependency blob SHAs, runtime
  versions, both check outcomes, and an overall complete/incomplete result;
- the log shows only the outcomes; for the details run the validator locally in the KB
  repository;
- missing credentials, unresolved/mismatched provenance, dependency setup failure, or either
  validator failure fail closed;
- the host runs on this repository's PRs and pushes, on a daily schedule, and by manual dispatch.

This is an external current-master validation host, not a cross-repository PR status check. Native
GitHub Actions events cannot attach this repository's job as a required check to a private KB pull
request without separate cross-repository check-run/dispatch infrastructure.

## Names in documents (#401)

`docs-references.mjs` compares the names in backquotes in the tracked `*.md` files with the tracked files. A name that does
not exist makes the check red; the output holds the document, line and name. Links are not its job.

- **Checked:** repository paths (from the root or from the document, also without their first folders), workflow files by
  name, and `npm run <name>` (scripts of the root package and of its workspaces). A glob needs one match.
- **Not checked:** fenced blocks, the label of a link that leads to the same file or to a web address, archives
  (`docs/superpowers/**` and those of the config), placeholders such as `<name>`, `$VAR` and `YYYY`, files that `.gitignore`
  names, routes such as `/activity`. Without a file ending, a path counts only when its first folder exists in the
  repository. A name without a folder is checked for scripts, documents, YAML and `package.json` only; a workflow name
  without `.yml` is not checked.

The config is `.github/docs-references.json`; an unknown key or an invalid value fails the check:

```json
{
  "repository": "ChipIn-one/<this repository>",
  "archives": ["docs/old/**"],
  "otherRepositories": [{ "repository": "ChipIn-one/<other>", "names": ["deploy.yml", "npm run dev"] }],
  "exceptions": [{ "document": "docs/a.md", "name": "docs/b.md", "reason": "why the text is right although the file is missing" }]
}
```

`otherRepositories` holds names that live elsewhere, as paths in that repository; a document may put the repository before
them. A name that also exists in this repository must carry its repository (`chipin-frontend/.github/workflows/release.yml`),
or the file here answers for it. An entry that no document needs is an error, so both lists only shrink. Correct a wrong document instead of adding an exception.

`.github/workflows/docs-references.yml` runs `check` on pull requests and `master` without a secret. Once a day it runs
`daily`, which reads the file tree of each other repository with `CHIPIN_DEV_READ_TOKEN` and fails when a listed name is
gone, a tree is truncated or unreadable, the token is missing, or the config lists no name.

One more key, `adopters`, is used only in the config of `.github`. It names the repositories that have a config of their own
(`["ChipIn-one/<repository>"]`). `daily` reads `.github/docs-references.json` on the default branch of each and compares its
`otherRepositories` too; a wrong name is reported with the repository that lists it. A config that is missing, unreadable or
invalid fails the run. The log is public and the config may be private, so the log does not say what is invalid: run `check`
in that repository. An empty `otherRepositories` is valid there, and the log shows 0 names.

Locally, with Node 24 (a new document or config counts after `git add`): `node automation/docs-references.mjs check`; for
another checkout add `--root <path>`.

**Another repository** adds its config, corrects the names the check finds, and calls the action after a checkout and
`actions/setup-node` with Node 24, with `contents: read` and no token:

```yaml
- uses: ChipIn-one/.github/automation/docs-references-action@<sha> # v1.x.y
```

The daily comparison of its `otherRepositories` is not part of the action, because it needs the read token. To join it, first
merge the config there, then add the repository to `adopters` in `.github/docs-references.json` here. The names it lists
appear in the public log when they are gone. Before a repository drops its config, remove it from `adopters`.

## GitHub client (#396)

All scripts that create a `GitHubClient` (`github-metadata.mjs`) share its handling of failures:

- **Timeout:** 30 s for one attempt, connection, headers and body together (`REQUEST_TIMEOUT_MS`).
- **Reads** (GET, GraphQL queries) get three attempts, 1 s and 3 s apart. Repeated: a failed connection, a timeout, a body
  that breaks off, 502/503/504, 429, a 403 that is a rate limit, and the GraphQL errors `RATE_LIMITED` and `Something went
  wrong while executing your query`. Any other answer fails at once.
- **Rate limits:** the client waits as long as `Retry-After` says, else until `x-ratelimit-reset` when the limit is used up,
  else 60 s.
- **Budget:** failed attempts and waits of one client may take 90 s together (`READ_RETRY_BUDGET_MS`). It never refills,
  however long the client lives. A wait that does not fit is not started: the read fails at once and the error names the
  wait. The scans of all repositories (`conformance.mjs`, `relationships.mjs`) have 5 minutes; each of the up to three
  clients of `development-link.mjs` has 45 s, because its job ends after 5 minutes. A client that gives up may lose one
  timeout (30 s) more.
- **Writes** (every other method, mutations, any GraphQL document that is not clearly a query) are sent once. A lost answer
  does not mean a lost write. After a rate limit the write did not run, but the checks the caller made before it are stale
  after the wait. Only a caller that reads the state again repeats a write: `relationships.mjs` (once, for an edge that the
  read-back does not show) and `pr-metadata.mjs` (the whole reconciliation).
- **Errors:** a network error reads `GET /path: fetch failed (ECONNRESET)`, has that constant as `code` and the original as
  `cause`; a public log shows the constant only. `read failed after N attempts` marks a read the client gave up on.
- **Exceptions:** `issue-admission-preflight.mjs` creates its client with one attempt, because its own bounded retry (30 s,
  code `RETRY_EXHAUSTED`) covers the token and the `gh` transport. `create-milestone.mjs` and
  `issue-admission-human-orchestrator.mjs` have their own `fetch` without a retry.

A paginated GraphQL list that grew while it was read (more entries than the first `totalCount`) is read again up to two
times: Project #5 items and the open Issues of the completion sweep. A short list still fails.

## Project #5 items reads (#221)

Every Project #5 items reader (`readProjectSnapshot` in `github-metadata.mjs`, used by completion
and the metadata migration; the conformance PR scan) goes through
`readProjectItemsPage`:

- GitHub intermittently answers a Project items page, first page or cursor page alike, with HTTP
  200, no `errors`, and a phantom empty connection (`totalCount: 0`, `hasNextPage: false`, no
  nodes). Such a page is re-read with the delays `PROJECT_PAGE_RETRY_DELAYS_MS`
  (100, 250, 500, 1000, 2000, 4000 ms).
- A page still phantom after every retry fails with `PROJECT_ITEMS_PHANTOM`; it never becomes a
  short read or an empty Project. Only a caller passing `allowEmptyProject: true` accepts an empty
  first page, and no production caller does.
- One whole read (all pages, phantom re-reads and growth re-reads) has a budget of
  `PROJECT_READ_DEADLINE_MS` = 60 s; exceeding it fails with `PROJECT_READ_DEADLINE`. Failed requests and waits of the
  client are not counted; they have [their own budget](#github-client-396).
- The completeness (`read N of totalCount`), Project identity and growth re-read checks still apply.

Admission, intake and the In Progress writer do not read the items (#381): `readProjectSchema` requests
only the Project identity, closed state and fields, so its cost does not grow with the Project. A missing,
inaccessible or closed Project and an incomplete field list fail closed. The full-read override of
admission and intake keeps the name `readProjectSnapshot`.

## Conditional REST reads (#385)

`GitHubClient.request` and `GhReadClient.request` keep the ETag and text of each GET answer, per client
instance and exact path, in memory only. A repeated GET is still sent, with `If-None-Match`: a `304` returns a
fresh copy of the stored answer and, by GitHub's documentation, does not count against the REST limit; a `200`
replaces it. So the second
admission read-back still asks GitHub about every authority, and pays only for what changed and for a `404`
(an Issue without a parent). Writes, GraphQL, `requestText`, `404` and other errors are never stored. One client keeps at most
`CONDITIONAL_READS_MAX_CHARS` (8 Mi characters), least recently used answers go first; a dropped answer costs
one more full read. The local preflight reads the status and ETag from `gh api -i`; `gh` exits non-zero on `304`.

## Tests

```sh
node --test automation/*.test.mjs
```

The tests include issue-intake retry and fail-closed coverage, migration safety/idempotency coverage, and a consistency check for all supported shared Issue Forms.


## Fail-closed Issue admission

Versioned read-only `issue-admission.mjs` validates a fresh exact Issue revision, durable body, native Type/Priority/Bug Severity, the required assignee from the registry record (explicit `--owner` where the record has `owner: null`), exactly one Project #5 item and readable Status. Writers remain exclusively in `issue-intake.mjs`. The `issue-admission-pr.mjs` boundary and `issue-admission-action/action.yml` guard PR reconciliation, publication handoff and review where callers opt in with an org read credential. A queued connector bridge is not a positive admission. See [issue-intake.md](./issue-intake.md) for roll-out; the admission scope (including `.github`) and the required owner per repository come from the registry (#183).

### Issue-based trusted preflight (#119)

Use `node automation/issue-admission-preflight.mjs --issue ChipIn-one/chipin-frontend#153` before any PR exists. It preserves canonical `readAdmission()` and uses explicit approved `GITHUB_TOKEN`, otherwise the existing authenticated `gh api` session (including GraphQL pagination); it never extracts tokens. KB uses `--owner <login>`. Only read-only REST GET/GraphQL query is allowed. Policy/auth failures do not become a metadata bypass.

Connector-only continuation is provided by the dedicated trusted `.github/workflows/issue-admission-preflight.yml` producer and `issue-admission-consumer.mjs`. A separately authorized trusted orchestrator dispatches `chipin-admission-preflight-v1`, with issue/request-id/optional revision using its own pre-existing GitHub dispatch authority; this is not an Executor action. GitHub authenticates the principal, the workflow checks `vars.CHIPIN_TRUSTED_PREFLIGHT_ACTOR`, runs only pinned trusted `master` code with `CHIPIN_DEV_READ_TOKEN`, and uploads a run-attempt-bound artifact. The consumer obtains the authenticated run and artifact IDs from that orchestrator, re-reads trusted branch, exact reader/config, run and artifact through approved GitHub reads, downloads ZIP bytes through the GitHub artifact interface and verifies hashes, issue/revision, source, actor, attempt, original freshness and durable single-use request correlation. First read may bind full revision only explicitly; later boundaries must provide their previously pinned revision and produce new evidence. No receipt is renewed by retimestamping; queue/upload/download must fit 120 seconds.

This repository owns canonical reader/producer/verifier. Generic role and handoff routing is defined by the organization-owned canon in `docs/workflow/`, with a separately prepared target context. BE and KB are `access: managed` workspace records; `.github` is their declared read-only context dependency for this tooling. The connector/orchestrator integration and live recheck must be proven before #119 can close; isolated tests are not proof of deployed delivery.
