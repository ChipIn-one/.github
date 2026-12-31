# Onboarding a repository

How to connect a new repository to [ChipIn Workflow Standard v1](README.md). A new repository is one registry record plus its caller workflows, and a PR metadata policy when its record has `prMetadata: required`.
There are no templates for the callers of step 2 yet; they are planned in [#153](https://github.com/ChipIn-one/.github/issues/153). Until then use the
existing caller workflows of `chipin-frontend` (on its canonical `master` since [#216](https://github.com/ChipIn-one/.github/issues/216)) as the example.

This page has only what is special to ChipIn. The common order for any project on GitHub (organization, repository, CI, rules, test pull request) comes first. It is kept in the shared agent workflow of the maintainers and links to this page; the steps below join it here:

| Moment in the common order | ChipIn step | Who | Check |
| --- | --- | --- | --- |
| Organization | agents work under the App in [tokens.md](tokens.md#the-agents-app); the content of the common rules is decided in [#161](https://github.com/ChipIn-one/.github/issues/161) | owner | the new repository is selected in the App: organization **Settings**, **GitHub Apps**, **Configure** |
| Before the first commit | 1 Register, 5 Agent context | agent; owner merges | `node automation/registry.mjs --validate` for step 1; step 7 for step 5 |
| CI | 2 Callers, 3 Dependabot | agent; owner merges | the admission check runs on the first pull request; step 7 for Dependabot |
| CI | 4 Secret | owner | the repository is selected at the secret: organization **Settings**, **Secrets and variables**, **Actions** |
| Rules | 6 Protection | owner sets the ruleset, agent updates the record | step 7 |
| After the test pull request | 7 Verify | agent | `CONFORMANT` |

1. **Register.** Add a record to [`workflow-registry.yaml`](../../workflow-registry.yaml) (kind, owner, branches, capabilities) and run
   `node automation/registry.mjs --validate` and `node --test automation/*.test.mjs`. Open the PR in `ChipIn-one/.github`; a patch or minor tag follows the merge.
   With `prMetadata: required` (the default for `kind: code`), add the policy of the repository under `repositories` in
   [`automation/pr-metadata.config.json`](../../automation/pr-metadata.config.json) in the same PR ([fields](../../automation/pr-metadata.md#repositories-and-policy--248)); a test fails without it.
   The caller of `pr-metadata-action` in any repository except `chipin-frontend` must pin the release that contains [#248](https://github.com/ChipIn-one/.github/issues/248)
   (the first one after `v1.24.2`) or a later one: an older action always reads `chipin-frontend`.
2. **Callers.** Add the callers that the record requires ([README §3](README.md#3-reusable-workflows-and-callers) describes the planned templates):
   - `prMetadata: required`: a caller of `issue-admission-action` and one of `pr-metadata-action`, which also writes the Development link (example: `chipin-frontend`).
   - `prMetadata: off`: a caller of `development-link-action`, which also checks the admission (example: `chipin-knowledge-base`).
   - Never both `pr-metadata-action` and `development-link-action`: two writers race on the same Issue revision ([pr-metadata.md](../../automation/pr-metadata.md)).

   Set the integration branch
   from the registry and pin the tagged SHA with a version comment (`@<sha> # v1.x.y`). Admission, the Development link and PR metadata accept only the
   routes the record allows: an implementation PR into `branches.integration`, plus `integration -> promotion` release PRs when `branches.promotion` is set;
   every other base is rejected. A repository with `capabilities.completion: automatic` also needs its completion caller ([completion.md](completion.md)),
   unless its record says `completionRunner: org-sweep` (an org sweep in `ChipIn-one/.github` runs the engine, e.g. `chipin-frontend` since
   [#217](https://github.com/ChipIn-one/.github/issues/217)); with `manual` none is required.
3. **Dependabot.** Add `.github/dependabot.yml` with ecosystem `github-actions` (weekly, target = integration branch) plus the repository's package ecosystem.
4. **Secret.** Add the repository to the selected repositories of the organization secret `CHIPIN_DEV_READ_TOKEN` ([tokens.md](tokens.md)); do not add a repository secret of that name. Update the tables of `tokens.md`.
5. **Agent context.** Copy the managed `ai-workflow:agents-routing` block byte-for-byte from [`AGENTS.md`](../../AGENTS.md); it sends agents to [FLOW.md](https://github.com/ChipIn-one/.github/blob/master/docs/workflow/FLOW.md), which holds the reading order. Add a record to [`workspace.yaml`](workspace.yaml) (with `ChipIn-one/.github` as a read-only context dependency). `contextPath` is optional: without it `AGENTS.md` is the only context file. When the record declares `contextPath: .ai/context.md`, add that file on the integration branch: a short bullet list of repository facts, as in this repository's [`.ai/context.md`](../../.ai/context.md) — repository, purpose, integration branch, what it owns and does not own, where product/engineering rules live, and the merge policy. Keep shared workflow rules out of it; link the canon instead.
6. **Protection.** Create the ruleset of the common order and record `protection: ruleset` and its checks in `requiredChecks` ([#161](https://github.com/ChipIn-one/.github/issues/161)). Private repositories can have [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) on GitHub Team or higher.
7. **Verify.** Dispatch `conformance-audit` for the repository and expect `CONFORMANT`.

Steps 1 to 7 do not change build or deploy workflows.
