# ChipIn organization GitHub coordination context

- Repository: `ChipIn-one/.github`.
- Purpose: shared GitHub issue schema/forms and organization-level Project coordination mechanics.
- Integration branch: `master`.
- This repository owns the shared ChipIn AI workflow canon in `docs/workflow/` (entry point `FLOW.md`; roles, routing, Issue admission semantics, `workspace.yaml`) and the managed `ai-workflow:agents-routing` block that FE/BE/KB/Android/iOS copy into their `AGENTS.md`.
- This repository does not own repository-specific code review, build/test/deploy workflows, product behavior, API semantics, or repository-specific technical rules.
- Repository-specific code/AI review policy stays local to `chipin-frontend`, `chipin-backend`, `chipin-android` and `chipin-ios`; shared organization coordination does not choose or require a review agent for any of them.
- `ChipIn-one/chipin-knowledge-base` owns shared product/domain semantics and contract-change rules; HTTP wire shape remains code-first in backend runtime OpenAPI.
- The knowledge base contains shared product specification only. Frontend/backend implementation specifications, execution plans, architecture notes, and repository-specific engineering documentation stay in their implementation repositories.
- Knowledge-base product specification has shared human ownership: either FE or BE owner may propose changes; significant or disputed shared product-spec changes require review by the other owner.
- Cross-repository product parent issues live in `ChipIn-one/chipin-knowledge-base` when decomposition across repositories is needed.
- Native sub-issues are required work; native blocking relations are dependencies; Development-linked PRs are implementation evidence; References are informational only and never gate status.
- Project #5 `Status` uses `Backlog`, `Todo`, `In Progress`, `Awaiting release` (written only by the completion engine, never a closure trigger), plus `Done` only as a derived display mirror of an Issue already `closed/completed`. Do not use or recreate `DEV` or `PROD`; `Done` never authorizes completion.
- Native Issue state/reason is terminal authority: open means unfinished, closed/completed means complete, and closed/not planned means cancelled or intentionally abandoned.
- PR merge state remains native implementation evidence and is not copied into Project Status, except `Awaiting release`, which only the completion engine writes (docs/workflow/completion.md).
- Repository-specific completion triggers remain repository-owned. For frontend code work, `master` (canonical since .github#216) is integration only and completion is after the required implementation reaches a valid `Workers Production – chipin-app` receipt (`release-after-promote.yml`, .github#337; Vercel receipts no longer count since .github#348, 2026-12-16); since .github#217 the completion engine closes FE Issues through the org sweep only (`completionRunner: org-sweep`, no FE caller).
- Project automation is fail-closed: unreadable, missing, ambiguous, unauthorized, or inconsistent structured state blocks mutation.
- Human merge only.
- `workflow-registry.yaml` is the machine-readable registry of repositories in the ChipIn workflow standard; `docs/workflow/` is the standard itself (v1, owner-approved 2026-10-21, epic #149). Repository names, branches and owners belong in the registry, not in new code literals.
