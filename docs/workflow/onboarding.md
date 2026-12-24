# Onboarding a repository

How to connect a new repository to [ChipIn Workflow Standard v1](README.md). A new repository is one registry record plus its caller workflows, and a PR metadata policy when its record has `prMetadata: required`.
There are no templates for the callers of step 2 yet; they are planned in [#153](https://github.com/ChipIn-one/.github/issues/153). Until then use the
existing caller workflows of `chipin-frontend` (on its canonical `master` since [#216](https://github.com/ChipIn-one/.github/issues/216)) as the example.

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
   - `milestones: enabled`: also a caller of `create-milestone-action` (example: `chipin-frontend`).

   Set the integration branch
   from the registry and pin the tagged SHA with a version comment (`@<sha> # v1.x.y`). Admission, the Development link and PR metadata accept only the
   routes the record allows: an implementation PR into `branches.integration`, plus `integration -> promotion` release PRs when `branches.promotion` is set;
   every other base is rejected. A repository with `capabilities.completion: automatic` also needs its completion caller ([completion.md](completion.md)),
   unless its record says `completionRunner: org-sweep` (an org sweep in `ChipIn-one/.github` runs the engine, e.g. `chipin-frontend` since
   [#217](https://github.com/ChipIn-one/.github/issues/217)); with `manual` none is required.
3. **Dependabot.** Add `.github/dependabot.yml` with ecosystem `github-actions` (weekly, target = integration branch) plus the repository's package ecosystem.
4. **Secret.** Add the repository to the selected repositories of the organization secret `CHIPIN_DEV_READ_TOKEN` ([tokens.md](tokens.md)); do not add a repository secret of that name.
5. **Agent context.** Copy the managed `ai-workflow:agents-routing` block byte-for-byte from [`AGENTS.md`](../../AGENTS.md); it sends agents to [FLOW.md](https://github.com/ChipIn-one/.github/blob/master/docs/workflow/FLOW.md), which holds the reading order. Add a record to [`workspace.yaml`](workspace.yaml) (with `ChipIn-one/.github` as a read-only context dependency). `contextPath` is optional: without it `AGENTS.md` is the only context file. When the record declares `contextPath: .ai/context.md`, add that file on the integration branch: a short bullet list of repository facts, as in this repository's [`.ai/context.md`](../../.ai/context.md) — repository, purpose, integration branch, what it owns and does not own, where product/engineering rules live, and the merge policy. Keep shared workflow rules out of it; link the canon instead.
6. **Verify.** Dispatch `conformance-audit` for the repository and expect `CONFORMANT`.

Do not change build/deploy workflows as part of onboarding. The organization is on GitHub Team, so [rulesets are available for private repositories](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets): create one and record `protection: ruleset`
([#161](https://github.com/ChipIn-one/.github/issues/161)).
