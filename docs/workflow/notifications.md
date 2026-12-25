# Team notifications

Owned by `ChipIn-one/.github`. This page is the single source for team notifications in Slack: which events post where, which secret each repository needs, and how to add a new one. Part of [#276](https://github.com/ChipIn-one/.github/issues/276); the page itself is [#290](https://github.com/ChipIn-one/.github/issues/290).

## Decision

Owner decision, 2026-11-14:

- There is no separate repository or service for team notifications. They are steps in GitHub Actions workflows, built on the shared action `automation/slack-notify-action`.
- A standalone service is reconsidered only when one of two things happens:
  1. an event source outside GitHub cannot be wrapped in a workflow;
  2. Slack needs state: deduplication, digests or routing.
- The daily summary in `#day-summary` ([#439](https://github.com/ChipIn-one/.github/issues/439)) is not such a digest: every run reads the current GitHub state and posts one new message, and nothing is kept between runs. The hourly schedule only looks in the GitHub runs of its own workflow for a post of the day ([#455](https://github.com/ChipIn-one/.github/issues/455)), so it is no reason for a service.
- End-user notifications (push, email, Telegram) are out of scope. They are tracked in [chipin-frontend#222](https://github.com/ChipIn-one/chipin-frontend/issues/222).

The repository `chipin-notifications` held the design of a standalone service that was never built. It is archived.

## Earlier decisions D21 to D24

These were taken on 2026-10-20 in `chipin-notifications`. Only the parts that still apply are kept here.

- D21: no standalone service now. The CTO review found that a Workers, database and queue service is sized for the wrong team. Notifications run as GitHub Actions steps.
- D22: no money. Notifications must run on free allowances only: free runners, free Slack Incoming Webhooks, `GITHUB_TOKEN`. A design that fits a free tier only conditionally does not qualify.
- D23: plan for a team of two or three people and at most one QA person. QA handoff is bound to one commit SHA through a QA Issue. QA never gates a merge. Automatic QA assignment is not built.
- D24: Slack delivery uses one dedicated Slack App with Incoming Webhooks, one webhook per channel, stored as repository secrets. Delivery is at-least-once, so an occasional duplicate is acceptable. No threads, message updates or direct messages.

The 2026-11-14 decision above supersedes D21 where the two differ: the Slack logic now lives in one shared action in this repository, not in inline workflow code.

## Channels

Owner decision, 2026-11-25: releases and CI never share a channel.

| Channel | What posts there | Secret |
| --- | --- | --- |
| `#ci` | red CI and failed deploys from every repository | `SLACK_WEBHOOK_CI` |
| `#releases` | frontend release QA (handoff and results) and production release announcements | `SLACK_WEBHOOK_FE_RELEASES` (the name is historical; it holds the `#releases` webhook) |
| `#day-summary` | once a day, the open work of every active repository | `SLACK_WEBHOOK_TODAY` (only in `.github`; it holds the `#day-summary` webhook) |
| `#backend-health` | the external health check of the staging and production API: down and recovered | none in GitHub; see [Outside GitHub Actions](#outside-github-actions) |

Nothing posts backend release announcements yet.

A secret name always means the same channel in every repository. A new kind of message that fits none of these channels gets a new channel, a new webhook and a new secret name.

## Events

| Repository | Workflow | Event | Channel | Secret |
| --- | --- | --- | --- | --- |
| `chipin-frontend` | `chipin-frontend/.github/workflows/master-failures.yml`, job `notify` | a workflow in its `workflow_run` list (`Frontend CI` and others) fails, times out or cannot start on `master` | `#ci` | `SLACK_WEBHOOK_CI` |
| `.github` | `master-failures.yml`, job `notify` ([#397](https://github.com/ChipIn-one/.github/issues/397)) | a workflow in its `workflow_run` list fails on `master`: push, schedule, dispatch, Issue event or a run started by another workflow. Not reported: a `cancelled` run, which is also how GitHub names a job timeout. The script steps of the jobs that write have a shorter step timeout, which is a failure; a job timeout stays silent in automation tests, KB validation, release, Native Development link, finalizer `plan` and `enqueue`, bridge `validate`, drain retry `wait` and relationships `settle`. A failed Slack post or a missing secret is only a warning on a green run, and a failure of `master-failures.yml` itself is not reported | `#ci` | `SLACK_WEBHOOK_CI` |
| `chipin-frontend` | `prepare-release-qa.yml` | release candidate QA handoff: mentions the assigned QA, or says the owner checks, or says no QA is needed | `#releases` | `SLACK_WEBHOOK_FE_RELEASES` |
| `chipin-frontend` | `release-qa-result.yml` | a QA result is posted or withdrawn on the QA Issue | `#releases` | `SLACK_WEBHOOK_FE_RELEASES` |
| `chipin-frontend` | `release-followup.yml`, job `notify` | production release or rollback announcement ([chipin-frontend#484](https://github.com/ChipIn-one/chipin-frontend/issues/484)) | `#releases` | `SLACK_WEBHOOK_FE_RELEASES` |
| `chipin-backend` | `notify-deploy-failure.yml` ([chipin-backend#312](https://github.com/ChipIn-one/chipin-backend/issues/312)) | `Deploy Staging`, `Redeploy Staging` or `Deploy Production` fails or times out | `#ci` | `SLACK_WEBHOOK_CI` |
| `.github` | `daily-summary.yml` ([#439](https://github.com/ChipIn-one/.github/issues/439)) | once a day, soon after 10:00 (+07): per repository every P0 and up to three P1 that have not started, with their titles, then linked counts: other P1, open pull requests and those older than 7 days, P2, in progress, awaiting release, merged in 24 hours, minor bugs ([#445](https://github.com/ChipIn-one/.github/issues/445); what each emoji means: [automation/README.md](../../automation/README.md#daily-summary)). If any repository cannot be read, or Slack refuses the message, the run fails and `#ci` gets it. The schedule tries every hour at minute 37, because GitHub starts it late or not at all: the first run after 10:00 (+07) posts, and the others end green without a post ([#455](https://github.com/ChipIn-one/.github/issues/455)). When the earlier runs cannot be read, the run posts nothing and fails. After a failure the next hour tries again, so `#ci` can get one message an hour until a try succeeds. A manual run only builds the message unless its input `post` is on; with it the run always posts, and that post counts for its day (+07), also when it was made before 10:00. It is also the way out when the earlier runs stay unreadable | `#day-summary` | `SLACK_WEBHOOK_TODAY` |

There is no feed of successes. Only failures, QA handoffs and results, production releases and the daily summary post.

### Outside GitHub Actions

One source is not a workflow: the external health check of the backend, owned by olegbal. It runs on a separate host, so it still reports when a whole server is down, and it posts to `#backend-health` only when the state changes (down, recovered).

- It posts through its own Incoming Webhook of the shared Slack App (ChipIn Alerts). The URL is stored in the configuration on that host. It is not a GitHub secret and is never committed.
- Setup and operation are described in section 7a of the backend's [INFRASTRUCTURE.md](https://github.com/ChipIn-one/chipin-backend/blob/develop/deploy/INFRASTRUCTURE.md) (private repository).

## Secrets

- Each repository stores its own webhook secret.
- `SLACK_WEBHOOK_CI` holds the `#ci` webhook, `SLACK_WEBHOOK_FE_RELEASES` the `#releases` webhook and `SLACK_WEBHOOK_TODAY` the `#day-summary` webhook. The same URL is stored in every repository that posts to that channel, always under the same secret name.
- A webhook URL posts to exactly one channel, so pointing a secret at another channel means storing that channel's webhook URL; the workflows do not change.
- A missing secret means the step is skipped. It is never a failure. In `.github`, `master-failures.yml` and `daily-summary.yml` then end with a warning on the run. For the daily summary that day does not count as posted, so the next hour tries again.
- The URL must come from `secrets.*`, never `vars.*`: variables are not secret and are not masked in logs.
- The URL is never printed, echoed or written to a summary.

## Add a caller

1. Pick the channel and the secret from the [channels table](#channels). A new channel needs a new webhook and a new secret name; add its row to the channels table in the same pull request.
2. Add a separate job, or at least a separate step, for the notification.
3. Build the message text in a step that reads external values from `env:`.
4. Escape `&`, `<` and `>` in every external value (Slack mrkdwn rules) before it goes into the text.
5. Pass multi-line text through `$GITHUB_OUTPUT` with a random heredoc delimiter.
6. Call the action pinned by full commit SHA with a version comment, with `continue-on-error: true`.
7. Add a row to the events table.

In a public repository the runner's log shows every input and env value of a step. A message about private repositories therefore never goes through an output or the action: `daily-summary.yml` writes it to a file in `$RUNNER_TEMP` and posts it with `automation/slack-notify-cli.mjs` of its own checkout.

Minimal example:

```yaml
notify:
  runs-on: ubuntu-24.04
  permissions: {}
  steps:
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
      continue-on-error: true
      uses: ChipIn-one/.github/automation/slack-notify-action@<full-commit-sha> # vX.Y.Z
      with:
        webhook-url: ${{ secrets.SLACK_WEBHOOK_CI }}
        text: ${{ steps.message.outputs.text }}
```

The step that posts holds the webhook and nothing else: no write token in that step, and its job never checks out pull request code or runs `npm install`. Inputs, the `result` output and the exact failure contract are in the [Slack notification section of the automation README](../../automation/README.md#slack-notification). They are not repeated here.

## Security rules

- Workflow inputs are untrusted data: pull request and Issue titles, bodies, comments, branch names and commit messages. Pass them through `env:`, never through `${{ }}` inside `run:`.
- Escape `&`, `<` and `>` before external text goes into a message. Mentions come from a fixed map of GitHub login to Slack user ID, never from message content.
- The webhook URL lives only in `secrets.*`. It is never logged, put in a summary, an artifact or a message.
- The webhook never shares a step with write tokens, and never shares a job with pull request code or install scripts (`npm install`, build steps).
- A notification never gates anything. It is not a required check, its step uses `continue-on-error: true`, and a Slack outage cannot block CI, QA or a release. The one step without it is the post of `daily-summary.yml`: that workflow does nothing else, so a failed post fails only its own run.
- A message is a hint, not evidence. A release announcement is sent only from a verified production deployment, and a QA result is bound to one full commit SHA. A message never grants QA, merge or release authority.
- Pin the action by full commit SHA. Dependabot raises the pin in repositories that enable its `github-actions` ecosystem.
