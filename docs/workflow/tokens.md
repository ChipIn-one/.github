# Tokens and secrets

Inventory of the GitHub Actions secrets of the organization and of its repositories, and of the personal access tokens behind them ([#193](https://github.com/ChipIn-one/.github/issues/193)). `chipin-knowledge-base`, `chipin-android` and `chipin-ios` have no secret of their own; they use the organization secret.
No secret value is ever written here, and neither are token expiry dates; the owner tracks expiry in the GitHub token settings.
Checked on 2026-12-26 against the secret lists and the workflow files on each default branch (chipin-backend `develop`, the others `master`).

All workflow tokens are fine-grained personal access tokens owned by `syllik`, resource owner `ChipIn-one`.
Fine-grained tokens have no Checks permission; check results and receipts are read through Actions jobs and job logs ([#189](https://github.com/ChipIn-one/.github/issues/189)).
The full list of organization secrets could not be read, only those that each repository gets. An organization secret is stored once and read by its selected repositories. A repository secret of the same name takes precedence over it, so do not add a copy of `CHIPIN_DEV_READ_TOKEN` to one of those five. A renewal means updating every copy listed in the token's row.

## Workflow tokens

| Secret | Held by | Token | Used by | Minimal permissions |
| --- | --- | --- | --- | --- |
| `CHIPIN_DEV_READ_TOKEN` | `.github` | `chipin-dev-readonly` | `conformance-audit`, `daily-summary`, `docs-references` (daily job), `issue-metadata-finalize` (read), `native-development-link`, `relationships-reconcile` (read) | all ChipIn repositories: Metadata, Contents, Issues, Pull requests, Actions, Administration (rules and protection) — Read-only; `Deployments: Read-only` on `deployment-receipt` and `deploy-tag` repositories; organization Projects, Issue Types and Issue Fields: Read-only |
| `CHIPIN_DEV_READ_TOKEN` | organization secret, selected repositories: chipin-frontend, chipin-backend, chipin-knowledge-base, chipin-android, chipin-ios | `chipin-org-read` (name confirmed by the owner, rights not) | FE `frontend-ci` (also checks out chipin-knowledge-base), `pr-metadata`, `prepare-release-qa` and `release-qa-health` (both also check out `.github`); BE `pull-request-checks`, `native-development-link`; KB `native-development-link`; Android and iOS `pr-metadata` | all ChipIn repositories: Metadata, Contents, Issues, Pull requests — Read-only; organization Projects, Issue Types and Issue Fields: Read-only |
| `CHIPIN_ISSUE_WRITE_TOKEN` | environment `ci-master` of `.github` and of chipin-frontend | `CHIPIN_ISSUE_WRITE_TOKEN` | `conformance-audit` (drift Issues), `frontend-production-completion`, `integration-completion`, `issue-intake-connector-bridge`, `issue-intake-drain-retry`, `issue-metadata-finalize` (apply), `relationships-reconcile` (apply); FE `prepare-release-qa` (QA Issue), `design-board` (Project #5 `Design` and `Design status` fields; `pull_request_target`, default-branch checkout only) | all ChipIn repositories: Issues Read and write, Contents and Metadata Read-only, `Deployments: Read-only` on chipin-frontend, `Actions: Read-only` on chipin-frontend (runs, run list, jobs and the `receipt` job log of `release-after-promote.yml`, for the Workers receipts of #337); organization Projects: Read and write; organization Issue fields: Read-only and Issue types (intake and metadata) |
| `CHIPIN_ISSUE_WRITE_TOKEN` | chipin-backend | `chipin-backend-completion` | BE `completion` (`completion-action`, closes backend Issues after Deploy Production) | KB, FE, BE and `.github`: Issues Read and write, Actions Read-only (runs, jobs, `record-receipt` job log), Contents, Pull requests, Deployments and Metadata Read-only; organization Projects: Read and write (Project #5); organization Issue fields: Read-only and Issue types |
| `CHIPIN_COMPLETION_DISPATCH_TOKEN` | chipin-frontend | `chipin-completion-dispatch` | FE `release-followup`, job `completion` (environment `release-master`; `repository_dispatch` to `.github`) | `ChipIn-one/.github` only: Contents Read and write (required by the dispatches endpoint), Metadata Read-only |

The two `CHIPIN_ISSUE_WRITE_TOKEN` rows are two tokens, each renewed on its own. The first one is stored in two places: a renewal updates both together.

The environment `ci-master` accepts only the branch `master`, and a job gets its secrets only when it names the environment. So a workflow with such a job is dispatched on `master` only (`conformance-audit` and `relationships-reconcile` also with `apply=false`); on another branch the job fails at once.

`GITHUB_TOKEN` (release workflows) and the `token` input of the reusable `release.yml` are the built-in job token and are not inventoried.

Two read tokens are kept on purpose: the organization secret holds the narrower one, so a product workflow never carries Administration or Actions read on every repository. `.github` is not selected for the organization secret and keeps `chipin-dev-readonly`, because the audit reads rules and protection with it.

## The agents' App

Agents open Issues, pull requests and comments as the GitHub App `deep-dark-billy` (author `deep-dark-billy[bot]`, owner `ChipIn-one`). It is installed on `.github`, `chipin-android`, `chipin-frontend` and `chipin-knowledge-base`.

- Read and write: Contents, Pull requests, Issues, Workflows, Actions, organization Projects.
- Read-only: Checks, Commit statuses, Deployments, Metadata, organization Issue types and Issue fields.
- It has no right to change settings, rulesets, members or secrets. No workflow uses it.

Agents write their reviews with a limited token of `syllik`. Such a review starts with `Agent review:` ([format](roles/reviewer.md#record-of-the-review)). An approval says that the review is done; it is not the product owner's consent to a merge.

Two rulesets hold the merge on the default branch of these repositories:

- **`only people merge`** (all four): only the maintainers `syllik` and `olegbal` update the branch.
- **`one approval`** (`.github`, `chipin-android`, `chipin-frontend`): a pull request needs one approval, and a new commit takes it off. The maintainers may bypass it in a pull request; agents never use that. The knowledge base does not have this rule yet ([#267](https://github.com/ChipIn-one/.github/issues/267)).

## Other repository secrets

Not tokens of the workflow standard; listed so the inventory is complete.

| Secret | Held by | Used by | Owner |
| --- | --- | --- | --- |
| `CHIPIN_CONTRACT_SWAGGER_USER`, `CHIPIN_CONTRACT_SWAGGER_PASSWORD` | chipin-frontend | `contract-smoke`, `openapi-drift`, `e2e-run`, `e2e-smoke`, `prepare-release-qa` | syllik |
| `CLOUDFLARE_API_TOKEN_DEV` | chipin-frontend environment `ci-master` | `workers-preview-deploy`, `workers-preview-pin`, `prepare-release-qa` | syllik |
| `CLOUDFLARE_API_TOKEN_RELEASE` | chipin-frontend environment `release-master` | `release` (upload) | syllik |
| `CLOUDFLARE_API_TOKEN_READ` | chipin-frontend | `release-after-promote`, `workers-drift` | syllik |
| `SENTRY_AUTH_TOKEN` | chipin-frontend | `release`, `release-followup` (jobs in environment `release-master`) | syllik |
| `SLACK_WEBHOOK_CI` | chipin-frontend | `master-failures` | syllik |
| `SLACK_WEBHOOK_CI` | `.github` | `master-failures` | syllik |
| `SLACK_WEBHOOK_TODAY` | `.github` | `daily-summary` | syllik |
| `SLACK_WEBHOOK_FE_RELEASES` | chipin-frontend | `prepare-release-qa`, `release-qa-result`, `release-followup` | syllik |
| `SLACK_WEBHOOK_FE_DEPENDS_BOT` | chipin-frontend (Dependabot secrets) | no workflow | syllik |
| `SLACK_WEBHOOK_CI` | chipin-backend | `notify-deploy-failure` | olegbal |
| `DOCKER_HUB_USERNAME`, `DOCKER_HUB_PASSWORD` | chipin-backend | `docker-build-push`, `deploy-compose` | olegbal |
| `QODANA_TOKEN` | chipin-backend | no workflow | olegbal |
| application and deployment secrets | chipin-backend environments `production` and `staging` | `deploy-compose` (via `deploy-production`, `deploy-staging`, `redeploy-staging`) | olegbal |

## Unused

- `SLACK_WEBHOOK_FE_DEPENDS_BOT` (chipin-frontend Dependabot secret) and `QODANA_TOKEN` (chipin-backend): referenced by no workflow; delete or keep is the holder's decision.

## Renewal

Renew a token before it expires, then update every secret copy listed in its rows. A failed renewal shows as red runs: completion stops with `production-evidence-unreadable` ([completion.md](completion.md)), and admission and the audit report `UNREADABLE`.
