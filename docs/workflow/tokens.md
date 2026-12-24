# Tokens and secrets

Inventory of the GitHub Actions secrets of `.github`, chipin-frontend, chipin-backend and chipin-knowledge-base, and of the personal access tokens behind them ([#193](https://github.com/ChipIn-one/.github/issues/193)). `chipin-android` and `chipin-ios` are listed as planned: they have no secret yet ([#428](https://github.com/ChipIn-one/.github/issues/428), [#433](https://github.com/ChipIn-one/.github/issues/433)).
No secret value is ever written here, and neither are token expiry dates; the owner tracks expiry in the GitHub token settings.
Checked on 2026-12-24 against the secret lists and the workflow files on each default branch (`.github` and chipin-frontend `master`, chipin-backend `develop`, chipin-knowledge-base `master`).

All workflow tokens are fine-grained personal access tokens owned by `syllik`, resource owner `ChipIn-one`.
Fine-grained tokens have no Checks permission; check results and receipts are read through Actions jobs and job logs ([#189](https://github.com/ChipIn-one/.github/issues/189)).
The organization secret list could not be read; the per-repository list of organization secrets came back empty for all four repositories. A renewal means updating every copy listed in the token's row.

## Workflow tokens

| Secret | Held by | Token | Used by | Minimal permissions |
| --- | --- | --- | --- | --- |
| `CHIPIN_DEV_READ_TOKEN` | `.github` | `chipin-dev-readonly` | `conformance-audit`, `daily-summary`, `issue-admission-preflight`, `issue-metadata-finalize` (read), `kb-docs-validation`, `native-development-link`, `relationships-reconcile` (read) | all ChipIn repositories: Metadata, Contents, Issues, Pull requests, Actions, Administration (rules and protection) — Read-only; `Deployments: Read-only` on `deployment-receipt` and `deploy-tag` repositories; organization Projects, Issue Types and Issue Fields: Read-only |
| `CHIPIN_DEV_READ_TOKEN` | chipin-frontend, chipin-backend, chipin-knowledge-base | `chipin-admission-read` | FE `frontend-ci`, `pr-metadata`, `prepare-release-qa` (also checks out `.github`), `release-qa-health`; BE `pull-request-checks`, `native-development-link`; KB `native-development-link` | all ChipIn repositories: Metadata, Contents, Issues, Pull requests — Read-only; organization Projects: Read-only |
| `CHIPIN_DEV_READ_TOKEN` | chipin-android (planned, not set yet, [#428](https://github.com/ChipIn-one/.github/issues/428)), chipin-ios (planned, not set yet, [#433](https://github.com/ChipIn-one/.github/issues/433)) | `chipin-admission-read` or, for each repository, a token of its own with the same rights | admission, Development link and `pr-metadata` in their pull request workflows, once they exist | as in the row above |
| `CHIPIN_ISSUE_WRITE_TOKEN` | `.github`, chipin-frontend (environment `ci-master`) | owner to confirm | `conformance-audit` (drift Issues), `frontend-production-completion`, `integration-completion`, `issue-intake-connector-bridge`, `issue-intake-drain-retry`, `issue-metadata-finalize` (apply), `relationships-reconcile` (apply); FE `prepare-release-qa` (QA Issue), `design-board` (Project #5 `Design` and `Design status` fields; `pull_request_target`, default-branch checkout only) | all ChipIn repositories: Issues Read and write, Contents and Metadata Read-only, `Deployments: Read-only` on chipin-frontend, `Actions: Read-only` on chipin-frontend (runs, run list, jobs and the `receipt` job log of `release-after-promote.yml`, for the Workers receipts of #337); organization Projects: Read and write; organization Issue fields: Read-only and Issue types (intake and metadata) |
| `CHIPIN_ISSUE_WRITE_TOKEN` | chipin-backend | owner to confirm | BE `completion` (`completion-action`, closes backend Issues after Deploy Production) | KB, FE, BE and `.github`: Issues Read and write, Actions Read-only (runs, jobs, `record-receipt` job log), Contents, Pull requests, Deployments and Metadata Read-only; organization Projects: Read and write (Project #5); organization Issue fields: Read-only and Issue types |
| `CHIPIN_COMPLETION_DISPATCH_TOKEN` | chipin-frontend | owner to confirm | FE `release-followup`, job `completion` (environment `release-master`; `repository_dispatch` to `.github`) | `ChipIn-one/.github` only: Contents Read and write (required by the dispatches endpoint), Metadata Read-only |

The two `CHIPIN_ISSUE_WRITE_TOKEN` rows may hold the same token or two tokens; the owner records which in the Token column. One token with the union of both rows is acceptable; then every copy is updated together on renewal.

`GITHUB_TOKEN` (release workflows) and the `token` input of the reusable `release.yml` are the built-in job token and are not inventoried.

Two read tokens are kept on purpose: the product repositories hold the narrower `chipin-admission-read`, so a product workflow never carries Administration or Actions read on every repository.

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
| `SLACK_WEBHOOK_CI` | `.github` (to be added, [#397](https://github.com/ChipIn-one/.github/issues/397)) | `master-failures` | syllik |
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
