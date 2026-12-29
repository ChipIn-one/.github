# ChipIn GitHub issue schema

Last reviewed: 2026-11-26

This document defines the shared GitHub task metadata model for ChipIn repositories.
It does not define repository-specific implementation, review, build, test, deploy, or agent-execution rules.
Which repositories take part in this model, with which branches, owners and capabilities, is defined by the [ChipIn Workflow Standard v1](docs/workflow/README.md) and `workflow-registry.yaml`.

## Authorities

Keep the axes separate:

| Concern | Canonical GitHub source | Values / rule |
| --- | --- | --- |
| Task specification | Issue body | Problem, Outcome, Acceptance, Dependencies, References |
| Work kind | Organization Issue Type | `Task`, `Feature`, `Bug` |
| Priority | Organization Issue Field `Priority` | `P0`, `P1`, `P2`, `P3` |
| Severity | Organization Issue Field `Severity` | `Critical`, `Major`, `Minor`; use only when relevant |
| Product goal | Native repository Milestone (FE/BE only) | Optional named product goal, same name in FE and BE when both work toward it, never a version (rules below); KB does not use milestones |
| Workflow position / completion mirror | ChipIn Project #5 `Status` | `Backlog`, `Todo`, `In Progress`, `Awaiting release`; `Done` mirrors `closed/completed` only |
| Completion state | Native GitHub Issue state/reason | open = unfinished; closed/completed = complete; closed/not planned = cancelled |
| Parent / decomposition | Native GitHub issue relationships | Parent is optional; cross-repo product parent lives in KB when decomposition is needed |
| PR implementation relationship | Native GitHub Development relationship | Do not use plain URLs or closing-keyword inference as a substitute for a required manual/native link |

Organization Issue Fields and Project fields are different objects. Do not create same-named Project custom fields as fallbacks for Organization Issue Fields.

A missing Milestone is valid and means the issue is not committed to a product goal. Milestone membership never authorizes execution or completion.

GitHub Milestones are repository-scoped. Only FE and BE use product milestones. Owner decision of 2026-11-26 ([#300](https://github.com/ChipIn-one/.github/issues/300), option A): a product milestone is a named product goal, and repository versions stay technical.

- A milestone is named after the product goal it delivers, without a version-like number: `Telegram TMA`, not `1.2 Telegram TMA` or `POST RELEASE 1.1`.
- A goal that needs frontend and backend work has a milestone with the same name in `chipin-frontend` and `chipin-backend`; the same name is the same goal, and it is how both repositories plan work toward it. A goal that touches only one repository has its milestone only there.
- Repository versions are technical and independent: each repository's tag follows the `Version impact` of its own PRs ([release policy](docs/workflow/release.md#rules)). FE and BE versions are not kept in lockstep, a milestone name is never derived from them, and a release does not close or define a milestone.
- The knowledge base is not a milestone participant; KB specs and documentation are linked to FE/BE work through native relationships/PRs.

## Product milestone rules

- Name a new milestone after its product goal (for example `Telegram TMA`). The version-like milestones of the earlier scheme (`POST RELEASE 1.1`, `1.2 Telegram TMA`) are triaged, renamed or closed only with the owner's approval ([#300](https://github.com/ChipIn-one/.github/issues/300)).
- Do not create generic `PRE-PROD` or `POST-PROD` milestones to replace the retired field.
- Existing Milestone assignments are human-owned product-goal intent. Intake/reconciliation preserves them and does not infer, add, clear, or rename Milestones.
- Milestone progress is based on its Issues. Linked implementation PRs do not need the issue's milestone solely to inflate progress.
- Project #5 `Status` remains secondary to native Issue state. `Done` is a derived Project mirror of `closed/completed`, never the authority that makes an Issue complete.

## Legacy metadata

The Organization Issue Field `Release scope` and its `PRE-PROD` / `POST-PROD` values are historical migration evidence only. They are not active canonical schema and must not be written for new work.

Legacy priority/severity/type labels and the historical `PRE-PROD` milestone semantics are also migration-only. Historical migration tooling may retain old terminology when explicitly marked historical.

Retirement order is fail-closed:

1. Snapshot current legacy values and current native Milestones.
2. Update active readers/writers/contracts so the legacy field is no longer required.
3. Pilot on explicitly approved issues and re-read Priority, Severity, Issue Type, Milestone, Project membership/Status, and native relationships.
4. Reconcile the approved mapping without overwriting human-owned values.
5. Only after clean read-back, retire/remove the legacy organization field.

A failed or unavailable structured read blocks destructive cleanup. Do not guess a replacement.

## Issue body shape

Use only the relevant durable subset of these sections, in this order: `Problem`, `Outcome`, `Acceptance`, `Dependencies`, `References`.

Use checkable acceptance criteria. Use GitHub-native relationships for real blocking/decomposition semantics. References are informational only.

## Issue Forms and complete intake

Shared forms live in `.github/ISSUE_TEMPLATE/` and set only native Issue Type. The one exception is `qa-bug.yml` for frontend release QA bugs, which also presets label, assignee and project (see README).

Issue Forms do not encode Priority, Severity, or Milestone as body dropdowns. Body values are Markdown, not canonical metadata.

A UI-created issue is canonically complete after the manual `Issue metadata finalizer` has received explicit Issue Type, Priority, applicable Severity, ensured exactly one Project #5 membership, preserved any existing Status, initialized `Backlog` only when Status is absent, and returned a clean read-back receipt. Milestone is optional and is preserved as-is.

API/agent creation uses `automation/issue-intake.mjs apply create` with the same classification. `apply reconcile` repairs an existing incomplete issue. Existing human canonical values, native Milestone, relationships, and Project Status are preserved; conflicts, duplicate membership, permission failures, and unreadable state fail closed.

## Relationships and workflow

Use GitHub-native relationships for workflow meaning:

- A parent is optional for standalone FE/BE work.
- Cross-repository product decomposition uses native parent/sub-issue relationships.
- Native `blocked by` / `blocking` relationships represent true dependencies.
- A Development-linked PR is implementation evidence for its specific issue or sub-issue.
- A plain issue/PR URL is a reference, not a workflow relationship.

Implementation PR linking uses the existing canonical task identity `ChipIn-one/<repository>#<issue-number>`.
For automatic PR-event reconciliation, one exact `Task identity: ChipIn-one/<repository>#<issue-number>`
PR-body line may carry that identity; manual reconciliation may supply the same value explicitly. This
metadata is identity transport only. It does not itself create or prove a Development relationship.
Branch names, titles, closing keywords, plain URLs, matching numbers, and Milestones are not identity
fallbacks. Canonical implementation evidence exists only after the native Development relationship is
read back from GitHub.

Project #5 holds Issues only (.github#157): pull requests are never Project items; a PR shows in its Issue's Development section, and conformance reports a PR card as `PROJECT_HAS_PULL_REQUESTS` drift. The owner-configured built-in workflows of Project #5 are listed in [docs/workflow/README.md](docs/workflow/README.md#project-5-built-in-workflows).

Project #5 Status tracks active work as `Backlog -> Todo -> In Progress -> Awaiting release`. Who writes each value (.github#218, .github#157):

| Status | Written by | Rule |
| --- | --- | --- |
| `Backlog` | intake (`issue-intake.mjs`, finalizer, connector bridge); conformance (`conformance.mjs`) for its own new drift Issues; the built-in workflow `Item added to project` on every new Issue item | default initial Status for new work, set only on an item that has no Status |
| `Todo` | intake `apply create --status Todo`, or a human | only for an Issue inside a scope the owner already approved (e.g. a sub-task of an approved plan); intake writes it only while the item has no Status, so the built-in `Item added to project` `Backlog` can overtake it ([issue-intake.md](automation/issue-intake.md#initial-status---status-backlogtodo-218)); reconcile, finalizer and bridge never write it |
| `In Progress` | the built-in workflows `Pull request linked to issue` and `Item reopened`, the development-link reconciler (opt-in per caller, default off), or a human | built-ins: the linked or reopened Issue moves to `In Progress` whatever its current Status, including back from `Awaiting release` when a follow-up PR is linked ([docs/workflow/README.md](docs/workflow/README.md#project-5-built-in-workflows)); custom writer: `Backlog`/`Todo` -> `In Progress` after the native Development link of an open same-repository PR to the open Issue is read back; every other value is left as it is, never backwards; no draft or Dependabot PRs, no closed Issues ([completion.md](docs/workflow/completion.md#in-progress-at-development-link)) |
| `Awaiting release` | the completion engine only | see below |
| `Done` | derived mirror: the built-in workflow `Item closed`; conformance when it closes its own drift Issue | display only for a closed Issue; `Item closed` also marks `not planned` closures `Done`, which stays display only (the completion engine never reads Status) |

`Awaiting release` means the last required implementation PR merged into the integration branch of a repository whose completion needs a later step (frontend: a production Deployment receipt on `master`); it is set only by the completion engine and is never a closure trigger. `Done` stays the derived mirror of `closed/completed`: a display state only for an Issue already `closed/completed`. Do not use or recreate `DEV` or `PROD`; `Done` must never authorize Issue closure.

Native Issue state is the completion authority. Closing as completed means the task is complete; closing as not planned means it was cancelled or intentionally abandoned. Reopening makes the task unfinished again.

Development-linked PRs are implementation evidence. Their merge state must not be copied into Project Status, except `Awaiting release`, which only the completion engine writes (docs/workflow/completion.md). Linking an open PR may move `Backlog`/`Todo` to `In Progress` (table above); that move reflects started work, not merge state, and is never completion evidence.

For frontend code work, merge to the integration branch (`master` since .github#216) is not completion. Close only after the required implementation is in production (a valid `Workers Production – chipin-app` receipt of `master`, written by chipin-frontend's `release-after-promote.yml`, .github#337; until 2026-12-16 also a Vercel `Production` receipt, .github#348).

Completion triggers per repository are defined by the registry `completion` strategy (docs/workflow/completion.md).

Knowledge-base and standalone non-code work close when their accepted durable outcome is complete on the canonical source of truth. Ambiguous completion evidence fails closed.

## Admission contract (version 1)

Admission is a live, read-only `chipin-issue-admission/v1` verification using the same native readers as the sole writer `automation/issue-intake.mjs`. An `INTAKE_COMPLETE` receipt includes exact `owner/repo#number`, Issue revision digest/updated time, fresh checked time (maximum 120 seconds), Issue Type, Priority, applicable Bug Severity, native assignees and required owner, one Project #5 item and valid readable Status, plus optional Milestone. `QUEUED` or a raw GitHub URL is not admission. The Issue body must have substantive `## Problem`, `## Outcome`, checkable `## Acceptance` (and relevant Dependencies/References). Do not accept placeholder content.

The required native assignee is the registry `owner`: `syllik` for FE and Android, `olegbal` for BE and iOS; KB must supply an explicit owner in request/CLI and match a real GitHub assignee. Add only missing required owners, never remove other human owners. Human Type/Priority/Severity/Status and Milestone are preserved; conflicts block and require review. Project `Done` is a derived mirror of `closed/completed` only. Reader failure, duplicate items and revision change all block. Do not repair historical Issues en masse.

`ChipIn-one/.github#53` is a **one-Issue governance bootstrap**, not a general exception or an `INTAKE_COMPLETE` substitute for FE/BE/KB work. The release-milestone control issue workflow is separately scoped to milestone creation; it does not authorize agent execution, publication or task completion.
