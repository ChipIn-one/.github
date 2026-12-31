# Shared workflow invariants

## Invariants

- GitHub is the project registry. Select one exact record from [`workspace.yaml`](../workspace.yaml); do not discover or infer repositories.
- Resolve repository instructions and work against the selected record's `integrationBranch`. Every record is `access: managed` and may receive approved work within the task scope.
- `contextDependencies` are explicit, task-scoped, `read-only` sources: read them on their own integration branch and never write to them as part of the task. Missing required context blocks work. The one exception is the companion knowledge-base PR under [knowledge-base sync](#knowledge-base-sync).
- Preserve target repository rules and the approved task scope. Shared workflow policy does not define product behavior, APIs, build, deployment, or repository-specific engineering rules.
- Admission, task approval, and context completeness are separate gates. None substitutes for another. Project #5 Status is workflow state, not authorization.
- Planner, Architect, Executor, Reviewer, and Auditor do not inherit Trusted Publisher authority. Executor implements and validates but never reviews its own changes. Executor does not commit, push, or publish without explicit human authorization naming the Trusted Publisher. Reviewer is independent and read-only.
- Required checks must be green for the exact current head before review. A head change makes prior CI and review evidence stale. Only a human merges.

## Knowledge-base sync

This is the only statement of the rule; other files link here. `ChipIn-one/chipin-knowledge-base` owns the domain language, the behaviour specs and the HTTP contract change rules. When a task in `chipin-frontend`, `chipin-backend`, `chipin-android` or `chipin-ios` adds or changes domain language, user-visible behaviour, or the HTTP contract:

- **Decision.** The Planner records one line in the handoff, and the Executor carries it into the PR body: `Knowledge base: ChipIn-one/chipin-knowledge-base#<n>` or `Knowledge base: not needed — <reason>`. Valid reasons: internal refactor, observability, test-only, tooling or CI, docs-only, or a fix that restores behaviour the spec already states. The [PR metadata check](../../../automation/pr-metadata.md#knowledge-base-line--390) requires exactly one such line in every implementation PR, `not needed` included. It runs in `chipin-frontend`; its policy asks for the line in `chipin-backend`, `chipin-android` and `chipin-ios` too, but their callers do not exist yet.
- **Specify first.** A new product decision gets a knowledge-base Issue and a PR that adds `planned` requirements (knowledge-base `common/conventions/docs.md`, "Planned requirements") before or together with the code PR. Product rules kept only in a code-repository Issue, a design doc, or chat do not count as specified.
- **Second target.** For that companion PR the knowledge base is a second managed target of the same approved task, not a context dependency: the Executor drafts it under the knowledge base's own `AGENTS.md`, and the Trusted Publisher publishes it under the same human authorization. The task changes nothing else there.
- **Reconcile.** After the implementation merges, a linked knowledge-base PR drops the `planned` marker and matches the text to the verified behaviour. The implementation task opens it, or its handoff names the follow-up Issue that will.
- **Review.** The Reviewer checks the decision against the diff. A missing line, or `not needed` on a diff that changes behaviour, domain language, or the contract, is a finding.

## Rare cases

This is the only statement of the rule (product owner, 2026-12-29); other files link here. Write code and tests for a rare case only when at least one of these is true:

- A real person met it: Sentry or feedback shows it.
- Money or data would break in a way that nobody notices or can repair.
- It is a matter of security.

An acceptance point, a regression, or a bug in normal use is not a rare case.

Any other finding about a rare case becomes one line in the review summary or in an Issue that is already open: no code, no new Issue, no question to the owner, and it does not block the pull request.

## New scripts and checks

Add a new script, check or workflow only after a real problem that it would have caught, and name that problem in the pull request. Exceptions: security, and what an approved feature or plan needs to work. Until then a line in a document or a manual step is enough (product owner, 2026-12-30). Ordinary tests of a feature or a fix are not meant here.

## Never

- Never store secrets, credentials, tokens, environment-file content, or conversation dumps in files, PR bodies, or Issue bodies, including the canon and task artifacts.
- Never push directly to `master`, `main` or `develop`, or to any other default or integration branch; work reaches an integration branch only through a reviewed PR.
- Never force-push to `master`, `main` or `develop`, or to any other default or integration branch (`branches.default` / `branches.integration` in [`workflow-registry.yaml`](../../../workflow-registry.yaml)). A task branch may be rebased and pushed with `--force-with-lease=<branch>:<sha>`, where `<sha>` is the remote head you rebased from; without that value the lease protects nothing after a `git fetch`.
- Never bypass required checks, branch protection, or rulesets. The bypass entries of a ruleset are for the maintainers themselves, not for agents that work with their login.

## Language on GitHub

This is the only statement of the language rule; other files link here. Everything written to GitHub is English: code and code comments, every repository file (including new text added inside an existing non-English document), commit messages, branch names, PR and Issue titles and bodies, review and Issue comments, and release notes.

Exceptions:

- **Existing text** stays as it is until a task touches it. A task does not translate parts of a file it does not otherwise change. When a task picks up an Issue whose body is not in English, the body is translated before execution starts: a human, or a session the human authorized to edit Issues, makes the edit. The edit creates a new Issue revision and starts intake again, so [Issue admission](#issue-admission) runs on the new revision before work continues.
- **Text for human testers and end users** that is Russian by design: product and gallery locale files, the frontend QA tester guide (`docs/qa/` in `chipin-frontend`), the QA bug form ([`qa-bug.yml`](../../../.github/ISSUE_TEMPLATE/qa-bug.yml)), the release-QA Issue and Slack texts generated by `scripts/release-qa/` in `chipin-frontend`, the tests that pin those texts, and test inputs that check non-ASCII handling. A repository may name more such files in its own `AGENTS.md`.
- **Quotes**: a PR, Issue or comment may quote non-English UI text or an owner's message verbatim, marked as a quote; the text around it is English.
- **Chat** reports to the owner may be in any language; they do not land on GitHub.

Check: not automated (decided in [#259](https://github.com/ChipIn-one/.github/issues/259)). A Cyrillic blocker in PR metadata would fail on the legitimate quotes and QA texts above, and Issue admission cannot require it because many existing Issues are in Russian. Instead, the Trusted Publisher checks every text before posting (see [publisher](publisher.md)) and Reviewer reports new non-English text outside the exceptions as a finding. Revisit with an automated check if violations keep reaching GitHub.

## Issue admission

This is the only statement of the admission rule; other files link here. For an Issue-backed task, read `capabilities.admission` from the target's record in [`workflow-registry.yaml`](../../../workflow-registry.yaml):

- `required` — a fresh `INTAKE_COMPLETE` for the exact current Issue revision is needed before executable planning, execution, publication, or review; a missing or stale result blocks work.
- `advisory` — run the preflight, report the result in the handoff, warn when it is not `INTAKE_COMPLETE`, and proceed.
- `off` — skip admission.

The preflight is the read-only [`issue-admission-preflight.mjs`](../../../automation/issue-admission-preflight.mjs) `--issue ChipIn-one/<repository>#<number>`, run from the `ChipIn-one/.github` checkout (a declared context dependency); knowledge-base checks need an explicit `--owner`. Refresh it at each controlled boundary. The only canonical metadata writer is [`issue-intake.mjs`](../../../automation/issue-intake.mjs); its contract is in [`issue-intake.md`](../../../automation/issue-intake.md). No role repairs Issue metadata or dispatches privileged workflows. A raw Issue URL, queued request, PR, or Project Status is not admission or approval.
