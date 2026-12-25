# ChipIn Workflow Standard v1

Approved by the owner on 2026-10-21 (epic [#149](https://github.com/ChipIn-one/.github/issues/149)).
Owned by `ChipIn-one/.github`. The entry point for every ChipIn repository and agent is [FLOW.md](FLOW.md); this README is the reference standard.

## How to read

AI agents start at [FLOW.md](FLOW.md); it is the entry point and the only place that spells out the reading order, precedence, and role selection. This README is reference material for the standard: read the section a task needs, on demand.

Canonical files: [FLOW](FLOW.md), [workspace](workspace.yaml), [project index](projects/index.md), [role index](roles/workflow.md), [core](roles/core.md), [planner](roles/planner.md), [architect](roles/architect.md), [executor](roles/executor.md), [reviewer](roles/reviewer.md), [auditor](roles/auditor.md), [publisher](roles/publisher.md), [model tiers](roles/models.md), [documentation contract](roles/documentation.md), and [context policy](roles/context.md).

| Page | Purpose |
| --- | --- |
| this page | the standard: principles, registry, reusable workflows, pins, relationships, conformance, routing |
| [onboarding.md](onboarding.md) | connect a repository to the standard |
| [relationships.md](relationships.md) | native Issue relationships contract and blocker gate |
| [release.md](release.md) | release policy: tags, GitHub Releases, version from `Version impact` |
| [conformance.md](conformance.md) | what the conformance audit checks |
| [tokens.md](tokens.md) | inventory of the workflow tokens and secrets, minimal permissions, renewal |
| [completion.md](completion.md) | completion policy: which merge closes an Issue per registry strategy, the evidence required, when the engine leaves it open |
| [notifications.md](notifications.md) | team notifications in Slack: events, channels, secrets, how to add a caller, decisions D21 to D24 |

Task metadata (Issue Type, Priority, Severity, Project #5 Status, Milestone) stays defined by [github-issue-schema.md](../../github-issue-schema.md).
Automation reference: [automation/README.md](../../automation/README.md).

Tests: `node --test automation/*.test.mjs` (the form `node --test automation/` fails on Node 24+; CI pins 24.21.0).

## Implementation status

The standard is specified in full; implementation lands task by task. Statements below describe the target unless marked.

| Part | State | Tracked in |
| --- | --- | --- |
| Registry `workflow-registry.yaml` + loader `automation/registry.mjs` | implemented | [#150](https://github.com/ChipIn-one/.github/issues/150) |
| Admission and intake scope from the registry (`.github` admitted, owner per record) | implemented | [#183](https://github.com/ChipIn-one/.github/issues/183) |
| Release tags and SHA pins, Dependabot in all repositories | implemented (tags by hand until #175) | [#151](https://github.com/ChipIn-one/.github/issues/151) |
| Release engine, reusable `release.yml`, `.github` tag and Release on merge to `master` | implemented | [#169](https://github.com/ChipIn-one/.github/issues/169), [#175](https://github.com/ChipIn-one/.github/issues/175) |
| Native relationships reconciler and blocker gate | implemented; live acceptance passed 2026-10-22; scheduled apply once `RELATIONSHIPS_RECONCILE_APPLY` is set (#188) | [#136](https://github.com/ChipIn-one/.github/issues/136), [#152](https://github.com/ChipIn-one/.github/issues/152) |
| Reusable `pr-gate` / `issue-gate` | planned | [#153](https://github.com/ChipIn-one/.github/issues/153) |
| Conformance audit | implemented; scheduled runs plan only until `CONFORMANCE_AUDIT_APPLY` is set | [#154](https://github.com/ChipIn-one/.github/issues/154) |
| Backend / knowledge-base conformance packages | planned | [#155](https://github.com/ChipIn-one/.github/issues/155), [#158](https://github.com/ChipIn-one/.github/issues/158) |
| Docs consolidation and routing blocks | planned | [#160](https://github.com/ChipIn-one/.github/issues/160) |
| Completion engine by registry strategy (`.github` and knowledge base close after the integration merge) | implemented | [#179](https://github.com/ChipIn-one/.github/issues/179) |

## 1. Purpose and principles

The standard describes how any repository of the `ChipIn-one` organization joins the single GitHub task workflow:
intake → admission → implementation → PR publication → review → human merge → completion, plus relationships between tasks.
It does not describe product logic, build/deploy or code rules; those stay in the repositories.

Principles (fixed inside v1):

1. The source of truth is native GitHub objects: Issue state/reason, Issue Type, org fields Priority/Severity, Project #5 Status,
   native relationships (blocked by, relates to, parent/sub-issue, Development link). Markdown, labels and comments only transport intent; they are not state.
2. Fail closed: unreadable, ambiguous or stale state blocks instead of being guessed.
3. Only a human merges. Automation never closes an Issue because of Status `Done` and never changes Status because a PR merged.
   Status writers ([github-issue-schema.md](../../github-issue-schema.md)): intake initializes `Backlog` (or `Todo` with `apply create --status Todo` for
   approved scope), the Project #5 built-in workflow `Pull request linked to issue` moves the linked Issue to `In Progress`
   ([below](#project-5-built-in-workflows); the custom development-link writer of #218 stays default-off, [completion.md](completion.md#in-progress-at-development-link)),
   the completion engine alone writes `Awaiting release`, `Done` is a derived mirror of `closed/completed`.
4. One writer per kind of metadata: intake — `automation/issue-intake.mjs`; relationships — `automation/relationships.mjs`;
   Project membership — intake, plus conformance for its own drift Issues and the built-in `Auto-add sub-issues to project` (Project #5 holds Issues only, never PR items); completion — `automation/completion.mjs`, driven by the registry strategy ([completion.md](completion.md)). Executor agents have no write rights.
5. Extensibility: a new repository is one registry record plus two caller files. Logic knows `kind` and capabilities, not the names FE/BE/KB.
6. Cost: $0 of infrastructure beyond GitHub; CI minutes are saved with path filters and self-hosted runners where they exist.

### Project #5 built-in workflows

Project #5 holds **Issues only** (.github#157, owner decision 2026-10-29). Pull requests are not Project items: a PR is visible in
its Issue's Development section. No automation adds a PR to the Project (the former org writer and its
scheduled workflow are removed), and the conformance audit reports any PR card as
`PROJECT_HAS_PULL_REQUESTS` drift ([conformance.md](conformance.md)).

The built-in workflows (Project #5 → Workflows) are owner configuration, not code. GraphQL `organization.projectV2.workflows { name enabled }` returned 8 of them on 2026-12-25; `Auto-add to project`, `Code changes requested` and `Code review approved` are not exposed, and neither the filter of `Auto-archive items` nor the Status a workflow sets is read there, so those are checked by hand. The conformance check `PROJECT_HAS_PULL_REQUESTS` is the backstop for PR cards whatever the workflow settings. Required state:

| Built-in workflow | State | Effect |
| --- | --- | --- |
| `Item closed` | on | closed Issue → `Done`, also for a `not planned` closure (display only; `Done` never closes an Issue, and the completion engine never reads Status) |
| `Item reopened` | on | reopened Issue → `In Progress` |
| `Pull request linked to issue` | on | linked Issue → `In Progress` on the Development link, not on merge state, **whatever its current Status**; replaces the custom writer of #218, which stays default-off in `development-link-action` |
| `Auto-add sub-issues to project` | on | a new sub-issue of a Project Issue becomes an item; it sets no Status itself; the new item is expected to get `Backlog` from `Item added to project` (not verifiable through the API) |
| `Item added to project` | on | trigger type Issue only; sets `Status: Backlog` on a newly added Issue item. Intake also writes the initial Status, only while the item has none, so a requested `--status Todo` can be overtaken by this `Backlog` ([issue-intake.md](../../automation/issue-intake.md#initial-status---status-backlogtodo-218)) |
| `Auto-add to project` | off | intake adds Issues with all fields; a repository-wide auto-add would also add PRs (not exposed by the API: checked by hand) |
| `Auto-archive items` | on | filter `is:issue is:closed updated:<@today-1m`: a closed Issue without a change for a month leaves the board; the Issue itself does not change. Nothing is deleted. Admission and intake do not count an archived item: for an Issue that has only an archived one they stop as blocked, and intake never adds a second one. An archived Issue that is **reopened** is not expected to come back by itself: restore it by hand (Project #5 → menu → Archived items → Restore), then check its Status, which can still be `Done`: set `In Progress`, or `Todo`/`Backlog` if work has not started |
| `Auto-close issue` | off | closing stays with the completion engine and humans; `Done` must never close an Issue |
| `Pull request merged` | off | it would set Status from PR merge state and act on PR items |
| all others (for example `Code changes requested`, `Code review approved`) | off | the two named here are not exposed by the API: checked by hand |

Interaction to know: `Pull request linked to issue` does not check the current Status. Unlike the custom #218 writer
(`Backlog`/`Todo` only, never backwards), it also moves an Issue from `Awaiting release` back to `In Progress` when a follow-up
PR is linked to it, and from `Backlog`/`Todo` straight to `In Progress`. Status is never completion input, so this changes
the board only; the completion engine writes `Awaiting release` again once every linked PR, the follow-up included, is merged and the Issue is still awaiting production.

A change to this table is an owner decision recorded in an Issue first.

## 2. Repository registry — `workflow-registry.yaml`

One file in the root of `ChipIn-one/.github`. `automation/registry.mjs` validates it (unknown keys, bad enum values, duplicate repositories and a null owner outside `docs`
all fail) and returns a profile by `owner/repo` through `loadRegistry()` and `getRepositoryProfile(fullName)`. Check it locally with:

```bash
node automation/registry.mjs --validate
```

The file is read by a strict built-in YAML subset reader, so the repository needs no dependencies. See the header of the file for the supported syntax.

| Field | Meaning |
| --- | --- |
| `repository` | `ChipIn-one/<name>` |
| `kind` | `code`, `docs` or `meta` |
| `visibility` | `public` or `private` |
| `owner` | required native assignee; `null` is allowed for `docs` only (owner chosen at intake) |
| `branches` | `default`, `integration`, optional `promotion` |
| `deploymentProfile` | `none`, `staging`, `production` |
| `completion` | `production-merge`, `integration-merge`, `deployment-receipt`, `manual` |
| `completionRunner` | optional, `repository` (default) or `org-sweep`: who runs the completion engine. `repository` = a completion caller in the repository; `org-sweep` = only an org sweep in `ChipIn-one/.github` that runs `completion.mjs --repository <it>` on a schedule, no repository caller (needs `capabilities.completion: automatic`, not for `meta`); see [completion.md](completion.md#deployment-receipt) |
| `productionEvidence` | only with `completion: deployment-receipt`, required there: `{ environment, creator }`, the GitHub Deployments that count as production receipts (e.g. `{ environment: Production, creator: "platform[bot]" }`). `environment` is one exact environment name or a non-empty list of distinct exact names (no leading or trailing whitespace), compared by exact string equality only: no prefix, case or dash normalization ([#287](https://github.com/ChipIn-one/.github/issues/287)); with `verifier` it must be a single name; a mapping with creator `github-actions[bot]` needs `verifier: workflow-run`; needs `deploymentProfile: production`; see [completion.md](completion.md#deployment-receipt). Optional, all together: `task`, `verifier: workflow-run`, `workflow`, `branch` (= `branches.integration`), `job` (the job's display name), for a receipt written by our own workflow and proven against its run (chipin-backend); see [completion.md](completion.md#workflow-run-verifier-backend). Optional with the verifier: `payload: workers-app` (the Workers app receipt payload rule). Per-environment form ([#337](https://github.com/ChipIn-one/.github/issues/337)): a non-empty list of such mappings, one per kind of receipt; a name belongs to one entry only, an entry by `github-actions[bot]` needs the verifier, and only the newest receipt across all entries counts; see [completion.md](completion.md#per-environment-evidence-frontend-workers-receipts) |
| `protection` | `ruleset`, `protection`, `unavailable` (no branch protection is recorded; the audit reports the record as stale once GitHub answers the protection API) |
| `requiredChecks` | names of checks the integration branch must require for a merge; read only by the conformance audit. A listed check may exist on pull requests only (`design-approval`), so do not wait for this list on a merged commit |
| `requireUpToDateBranch` | optional, `true` or `false` (default): the integration branch requires a branch to be up to date before it merges. `true` needs `requiredChecks` and a `protection` other than `unavailable`; read only by the conformance audit |
| `release` | `strategy` (`semver-by-impact`, `deploy-tag`, `none`), `trigger` (`promotion-merge`, `integration-merge`, `production-deploy`; none for `none`), `tagPrefix` (default `v`); see [release.md](release.md). Optional: `tagProtection: ruleset`, a tag ruleset must forbid moving and deleting the release tags. Optional, `deploy-tag` only: `productionSource: { environment, creator, task }` (task optional), the GitHub Deployments whose newest receipt names the SHA running in production, for a record without `productionEvidence` (no live record uses it since [chipin-backend#184](https://github.com/ChipIn-one/chipin-backend/issues/184): the backend declares `productionEvidence` with `verifier: workflow-run`); read only by the conformance audit ([conformance.md](conformance.md#production-release-state)) |
| `capabilities` | `admission` (required/advisory/off), `developmentLink` (required/advisory/off), `prMetadata`, `relationships`, `dependabot`, `agentRouting` (required/off), `completion` (automatic/manual), `milestones` (enabled/off) |

Defaults by `kind` apply to capabilities a record does not list: `code` — everything required/automatic/enabled; `docs` — no `prMetadata` and no `milestones`;
`meta` — no `prMetadata`. A record overrides the default. A capability `completion: automatic` contradicts a top-level `completion: manual` and fails validation.

`chipin-frontend` is on canonical `master` since [#216](https://github.com/ChipIn-one/.github/issues/216) (cutover [chipin-frontend#497](https://github.com/ChipIn-one/chipin-frontend/issues/497)): `branches: { default: master, integration: master }` (no promotion), `completion: deployment-receipt` with
per-environment `productionEvidence` ([#337](https://github.com/ChipIn-one/.github/issues/337)) with one entry, the Workers app receipt `Workers Production – chipin-app` (EN DASH, U+2013) by `github-actions[bot]` with the `workflow-run` verifier (`release-after-promote.yml`, job `receipt`, task `deploy:workers-production`, `payload: workers-app`; until 2026-12-16 the frontend also accepted Vercel receipts, `Production` / `Production – chipin-frontend` by `vercel[bot]`, [#287](https://github.com/ChipIn-one/.github/issues/287), dropped in [#348](https://github.com/ChipIn-one/.github/issues/348)), `release: deploy-tag / production-deploy` (tags since [#171](https://github.com/ChipIn-one/.github/issues/171)/[#172](https://github.com/ChipIn-one/.github/issues/172)), and
`capabilities.completion: automatic` with `completionRunner: org-sweep` since [#217](https://github.com/ChipIn-one/.github/issues/217): by owner decision the frontend has no completion caller of its own; the org sweep `.github/workflows/frontend-production-completion.yml` (on the frontend release dispatch within minutes, otherwise `.github` pushes and a throttled schedule, about three times a day in December 2026; [#228](https://github.com/ChipIn-one/.github/issues/228)) closes FE Issues on a valid `Workers Production – chipin-app` receipt (written by `release-after-promote.yml` after a release) and writes `Awaiting release`. FE PRs are routed `feature -> master` only; the dev/main record is kept in tests as the rollback target of the cutover window. Rollback is a `git revert` of the whole #216 commit, not an edit of the record alone (the tests assert the live record); revert #217 first (engine off, `completionRunner` dropped).

Repositories outside the registry are not managed by the standard. The conformance audit counts organization repositories that are not registered
(excluded by owner decision) as `UNREGISTERED` and takes no action.

Consumers that used to hardcode repository names read the registry: the Development-link allowlist, task-identity pattern and integration-branch check
(`development-link.mjs`), the milestone allowlist (`create-milestone.mjs`), and the PR-metadata owner, branches (PR routes) and Project number (`pr-metadata.mjs`).
The admission/intake modules (`issue-admission.mjs`, `issue-admission-pr.mjs`, `issue-intake.mjs`, `issue-admission-preflight.mjs`, the evidence and human-orchestrator checks) read their scope from the registry too ([#183](https://github.com/ChipIn-one/.github/issues/183)): every repository with `admission` not `off`, owner from the record.

## 3. Reusable workflows and callers

Planned in [#153](https://github.com/ChipIn-one/.github/issues/153). `ChipIn-one/.github/.github/workflows/` gets two `workflow_call` workflows that wrap the existing composite actions; neither exists yet:

- `pr-gate` — inputs `pull-request-number`, `head-sha`; secret `admission-token`. Steps by registry capability: admission (`issue-admission-action`) →
  relationships gate (read-only: a `blockedBy` on the Task identity that is neither closed nor open in Project #5 `Awaiting release`/`Done` → `BLOCKED_BY_DEPENDENCY`, exit 1) → development link (`development-link-action`) →
  PR metadata (`pr-metadata-action`, when `prMetadata: required`). It never checks out PR code. Output: one job `pr-gate` with a summary receipt artifact.
- `issue-gate` — input `issue-number`; read-only check of declared relationships (format, direction, target existence, cycles) and intake completeness;
  used by the conformance audit and manual dispatch.

A caller in a repository will be a copy of a template of about 12 lines, planned in the same Issue:

```yaml
name: PR gate
on:
  pull_request:
    branches: [master]       # integration branch from the registry
    types: [opened, reopened, edited, synchronize, ready_for_review]
permissions: { contents: read, issues: write, pull-requests: write }
jobs:
  pr-gate:
    if: github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]'
    uses: ChipIn-one/.github/.github/workflows/pr-gate.yml@<sha>   # v1.0.0
    secrets: { admission-token: ${{ secrets.CHIPIN_DEV_READ_TOKEN }} }
```

Existing frontend callers (`frontend-ci` admission step, `pr-metadata.yml`) are replaced gradually: `pr-gate` is added first,
and after two green weeks the old callers are removed. The Development link caller of the frontend was removed early ([chipin-frontend#760](https://github.com/ChipIn-one/chipin-frontend/issues/760)): `pr-metadata-action` already reconciles the Development link, and two parallel writers raced on the same Issue revision. The required check name `frontend-ci` is kept (admission stays inside it until protection is switched).
Composite actions remain the units of logic and tests; direct action calls from repositories stay allowed only for milestones and completion.

## 4. Versioning and pins

- `.github` gets semantic tags `v1.0.0`, `v1.1.0`, …. Since [#175](https://github.com/ChipIn-one/.github/issues/175) the tag and the GitHub Release are created automatically:
  `.github/workflows/release-on-master.yml` runs after every push to `master` (a human merge) and calls the reusable release workflow pinned to an org tag;
  the version is the previous tag bumped by the maximum `## Version impact` of the pull requests merged since that tag ([release.md](release.md)).
  Merges whose PRs all declare `none` create nothing; a head that is already tagged is a no-op. The engine that runs is the pinned one, never the `master` being
  released, so after a release that changes the engine the pin in the caller is raised (Dependabot `github-actions` or by hand). Tags placed by hand before #175 (`v1.0.0`–`v1.2.1`) stay valid.
- Choosing `## Version impact` in a `.github` PR (the first non-empty line of the section is one keyword; a mixed PR takes the highest):
  - `none` — nothing a consumer pins changes: documentation, tests, Issue forms, templates, evidence, and org-internal workflows (`.github/workflows/*` that are not `workflow_call`).
  - `patch` — a fix inside `automation/` (modules, composite actions), in a reusable `workflow_call` workflow or in a registry value, without new inputs and without behaviour a consumer must adopt.
  - `minor` — a backward-compatible addition: a new module, action or reusable workflow, a new optional input or output, a new registry field or record.
  - `major` — a removed or renamed input, a changed meaning of an existing one, a new required input, a registry schema change (`v2`); an explicit owner decision.
  - Unsure between `none` and `patch`: if a consumer that moves its pin to the new tag gets different behaviour, it is `patch`.
- A merged PR without a valid section blocks the run (`INVALID_VERSION_IMPACT`, red run on `master`), and the block persists for every later merge because the
  range is "everything since the previous tag". Remedy: edit the body of the *merged* PR (add `## Version impact` with the keyword), then re-run the failed
  `Release on master` run (the engine re-reads PR bodies on every run); placing the tag by hand is the fallback. Dependabot PRs have no such section: a PR authored
  by `dependabot[bot]` without the section gets a default from its head branch (receipt `impactRaw: dependabot-default`): `dependabot/github_actions/…` counts
  as `none` (an action pin bump changes nothing a consumer pins), any other ecosystem (`dependabot/npm_and_yarn/…`, `pip`, `docker`, …) counts as `patch`
  (a runtime dependency bump ships code to production and needs a version). A Dependabot PR whose head branch is not `dependabot/<ecosystem>/…` still blocks.
  To choose another value, add the section to its body (an explicit section always wins and is validated like any other). The remedy above stays for human PRs.
- Consumers pin a **SHA** with a version comment: `@<sha> # v1.0.0`. This keeps the fail-closed pin policy and lets Dependabot (ecosystem `github-actions`) raise the pin.
  Dependabot `github-actions` is enabled in every registry repository (`dependabot: required`), weekly, targeting the integration branch.
- Compatibility inside v1: inputs of actions and reusable workflows are never removed and never change meaning; new inputs are optional.
- The conformance audit treats a pin as stale when it is older than the latest tag that touches a capability the repository uses.

## 5. Task relationships

Summary; the full contract is in [relationships.md](relationships.md).

| Edge | Native object | Meaning | Gate |
| --- | --- | --- | --- |
| `Blocked by: owner/repo#N` | `blockedBy` (reverse: `blocking`) | true ordering dependency | admission `BLOCKED_BY_DEPENDENCY` while the blocker is open and not in Project #5 `Awaiting release`/`Done` |
| `Blocks: owner/repo#N` | `blocking` | same, declared from the blocker | as above, for the target |
| `Relates to: owner/repo#N` | `relatesTo` | paired work without order (FE↔BE of one feature) | none |
| `Parent: owner/repo#N` | `parent` / `subIssues` | decomposition; cross-repository product parents live in KB (per schema), process epics in `.github` | none; Project shows `Sub-issues progress` |
| Development link | `closedByPullRequestsReferences` | implementation | already exists |

## 6. Conformance audit

Implemented in [#154](https://github.com/ChipIn-one/.github/issues/154); the checks are listed in [conformance.md](conformance.md).
A weekly org workflow reports one `conformance-<repo>.json` artifact per registry repository and keeps one drift Issue per repository in `.github`.

## 7. Documentation and routing

`ChipIn-one/.github/docs/workflow/` holds this standard, `onboarding.md`, `relationships.md`, `conformance.md`; the profile page `backend.md`
describes the differences of the backend and links to its local rules. The other repositories have no profile page.
`github-issue-schema.md` and `automation/*.md` stay and link here.

Routing: the managed `ai-workflow:agents-routing` block in each registry repository's `AGENTS.md` is copied byte-for-byte from this repository's [`AGENTS.md`](../../AGENTS.md) and points agents at [FLOW.md](FLOW.md).
Every repository in [`workspace.yaml`](workspace.yaml) is `access: managed`, including backend and knowledge base; `read-only` applies only to declared context dependencies, with one exception: the companion knowledge-base PR under [knowledge-base sync](roles/core.md#knowledge-base-sync). Publication still needs explicit human authorization and only a human merges ([FLOW.md](FLOW.md#roles-and-publication)).

## 8. Onboarding a repository

See [onboarding.md](onboarding.md).

## 9. Out of scope for v1

An external service or GitHub App for cross-repository events; shadow relationship databases; automatic merge; product CI/deploy; Trello.

## 10. Open owner decisions

- [#161](https://github.com/ChipIn-one/.github/issues/161): the organization is on GitHub Team since 2026-12-22 and the knowledge base has its ruleset; the backend `develop` ruleset is not set up yet, and the backend registry record is still `protection: unavailable`.
- ~~[#156](https://github.com/ChipIn-one/.github/issues/156): backend completion contract~~ decided 2026-10-30: `deployment-receipt`, no promotion branch ([backend.md](backend.md)).
- Pin policy for `actions/*` in backend (SHA, as in frontend) — part of [#155](https://github.com/ChipIn-one/.github/issues/155), confirmed by olegbal.
