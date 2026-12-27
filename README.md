# ChipIn-one/.github

Organisation-wide defaults and GitHub coordination tooling for `ChipIn-one`.

| Path | Purpose |
| --- | --- |
| `.github/ISSUE_TEMPLATE/` | shared Issue Forms: bug, enhancement, docs, tests, research, qa-bug |
| `.github/workflows/issue-metadata-finalize.yml` | manual UI finalizer for canonical issue metadata and Project #5 membership/Status |
| `.github/workflows/secret-scan.yml` | gitleaks with `.gitleaks.toml` on every pull request, every push to `master` and weekly on the whole history; a placeholder gets an exact-value entry in `.gitleaks.toml`, a real secret is revoked first |
| `github-issue-schema.md` | canonical task metadata model |
| `workflow-registry.yaml` | machine-readable registry of repositories in the ChipIn workflow standard |
| `docs/workflow/` | [ChipIn Workflow Standard v1](docs/workflow/README.md): registry, pins, relationships, conformance, onboarding |
| `automation/` | fail-closed coordination, issue-intake, and metadata migration tooling |

## Shared templates and repository overrides

Supported Issue Forms are owned here and set only native GitHub Issue Type: `Bug`, `Feature`, or `Task`. Priority and Severity remain Organization Issue Fields; native repository Milestones are optional named product goals (the same name in FE and BE when both work toward one), never versions; Project #5 Status remains the workflow field.

Exception: `qa-bug.yml` (frontend release QA, #229) also presets label `Frontend`, assignee `syllik` and project `ChipIn-one/5`. GitHub adds the project only when the reporter has write access to Project #5; otherwise the finalizer or intake reconcile adds it. Priority and Severity are still set afterwards. Its Russian `Устройство` / `Preview URL` / `Сборка (sha7)` / `Насколько мешает` / `Скриншоты или видео` answers render inside `## Problem` for admission.

GitHub uses the organization-profile Issue Forms only when a repository does not provide its own local template file. A repository-local template is therefore an explicit override and must remain compatible with the canonical schema or document why it differs.

Audited 2026-09-27:
- `chipin-frontend` `dev` and `main` (canonical branch `master` since .github#216): no local Issue Forms; shared forms apply.
- `chipin-backend` `develop`: no local Issue Forms; shared forms apply.
- `chipin-knowledge-base` `master`: no local Issue Forms; shared forms apply.

Added 2026-12-24: `chipin-android` `master` (an empty repository on that day) and `chipin-ios` `master`: shared forms apply.

CODEOWNERS and GitHub Actions workflows are repository-local. They are not inherited as organization defaults and must be created/maintained in the repository whose ownership or execution policy they control.

Product/domain documentation lives in [chipin-knowledge-base](https://github.com/ChipIn-one/chipin-knowledge-base). Frontend/backend implementation and review policy stays in those repositories.


## Issue intake and finalization

`automation/issue-intake.mjs` completes new issue intake and repairs incomplete canonical metadata without guessing values.

- explicit inputs are required for Issue Type, Priority, and applicable Severity; missing Milestone is valid and intake preserves any existing Milestone;
- existing human Issue Type/Issue Field values and Project Status are preserved;
- missing Project #5 membership is added; duplicate membership fails closed for manual reconciliation;
- `Backlog` is initialized only when the sole Project item has no Status; `apply create --status Todo` initializes `Todo` instead, only for an Issue inside a scope the owner already approved (.github#218);
- every apply path performs fresh reads and final read-back before reporting success; receipts include the preserved native Milestone;
- API/agent create mode checkpoints the created issue identity before later stages so a retry cannot create a duplicate issue;
- apply mode requires both `--activate issue-intake-v1` and `CHIPIN_ISSUE_WRITE=1`.

For the UI path, create the issue from a shared Issue Form, then run the manual `Issue metadata finalizer` workflow with explicit canonical values. The workflow has no sibling-repository event subscription and performs no write unless `apply=true` and the separate `CHIPIN_ISSUE_WRITE_TOKEN` is configured.

See [automation/issue-intake.md](automation/issue-intake.md) for CLI examples, reconciliation rules, credential requirements, and activation steps.

## Workflow and completion

Project #5 holds Issues only: pull requests are not Project items and show in their Issue's Development section (.github#157). Its owner-configured built-in workflows are listed in [docs/workflow/README.md](docs/workflow/README.md#project-5-built-in-workflows).

Project #5 `Status` tracks workflow position plus one derived completion mirror:

- `Backlog` — default for new work (intake)
- `Todo` — approved scope (`issue-intake.mjs apply create --status Todo`) or a human
- `In Progress` — set by the Project #5 built-in workflows `Pull request linked to issue` (when a PR is linked to the Issue) and `Item reopened`, or by a human; the custom development-link writer (.github#218) stays opt-in per caller, default off
- `Awaiting release` — implementation merged into the integration branch, waiting for the release step (frontend: a production Deployment receipt on `master`); written only by the completion engine, never closes an Issue
- `Done` — display mirror for an Issue already `closed/completed` (built-in workflow `Item closed`)

Do not use or recreate `DEV` or `PROD`. `Done` is not completion authority and must not cause an Issue to be closed.

Native GitHub Issue state is the terminal source of truth:

- open = unfinished;
- closed as completed = completed;
- closed as not planned = cancelled / intentionally not completed.

Development-linked PRs and their merge state remain implementation evidence and are not copied into Project Status, except `In Progress` when an open PR is linked (above) and `Awaiting release`, which only the completion engine writes ([docs/workflow/completion.md](docs/workflow/completion.md)).

For frontend code work, merge to the integration branch (`master` since .github#216) is integration only. The Issue closes only after the required implementation is in production (a valid `Workers Production – chipin-app` receipt of `master`, written by chipin-frontend's `release-after-promote.yml` after a release, .github#337; until 2026-12-16 also a Vercel `Production` receipt, .github#348); since .github#217 the completion engine closes it through the org sweep (`.github/workflows/frontend-production-completion.yml`, within minutes of a release via the frontend release dispatch, otherwise on `.github` pushes and a throttled schedule about three times a day in December 2026; .github#228).

Repository-specific completion triggers outside frontend are out of scope for this change and remain owned by their repositories.

Knowledge-base and standalone non-code work close when their accepted durable outcome is complete; they do not need a synthetic terminal Project status.
