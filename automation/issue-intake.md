# Canonical issue intake

This tooling completes or reconciles canonical ChipIn issue metadata for every repository of `workflow-registry.yaml` whose `admission` capability is not `off` (#183), today:

- `ChipIn-one/chipin-frontend` (owner `syllik`)
- `ChipIn-one/chipin-backend` (owner `olegbal`)
- `ChipIn-one/chipin-android` (owner `syllik`)
- `ChipIn-one/chipin-ios` (owner `olegbal`)
- `ChipIn-one/chipin-knowledge-base` (explicit `--owner`)
- `ChipIn-one/.github` (owner `syllik`)

Active schema configuration is in `metadata-migration.config.json`; shared GitHub transport/schema/readers are in `github-metadata.mjs`. The old backend #117 mapping is retained only under `historicalMigration`.

## Safety contract

Every run requires explicit Issue Type and Priority, plus Severity when applicable. `Bug` requires Severity. There is no Release-scope input.

Native Milestone is optional. Missing milestone is valid and means “not committed to a product goal”. Intake never infers, writes, clears, or renames Milestones.

Existing canonical values are human-owned. If requested Issue Type/Priority/Severity conflicts with an existing value, reconciliation stops rather than overwriting it. Existing Project Status is also preserved. Project Status values are `Backlog`, `Todo`, `In Progress`, `Awaiting release` (written only by the completion engine), and `Done`; `Done` is valid only when the Issue is already `closed/completed` and is never completion authority. `DEV`/`PROD` are retired. The initial Status (`Backlog`, or `Todo` with `apply create --status Todo`) is initialized only when the issue has exactly one Project #5 item with no Status. Intake never writes `In Progress` (the development-link reconciler does, .github#218), `Awaiting release` or `Done`. Intake never closes or reopens an Issue.

Project membership is read independently. Missing membership may be added by the guarded writer; duplicate membership is fail-closed and requires manual reconciliation. Native dependency, parent/sub-issue, Milestone, assignee, body, labels, and Development relationships are not modified.

Final success requires read-back of Issue Type, required Issue Fields, exactly one Project #5 membership, readable Status, preserved Milestone, and native relationships.

Apply mode is double-gated:

```text
--activate issue-intake-v1
CHIPIN_ISSUE_WRITE=1
```

## UI path: shared Issue Form -> manual finalizer

After creating an issue with a shared form, run `ChipIn-one/.github -> Actions -> Issue metadata finalizer`.

Provide exact issue identity, Issue Type, Priority, applicable Severity, and `apply=false` first. For KB Issues, choose an explicit native GitHub login in the workflow `owner` input for both plan and apply. FE/BE use their required owner policies; leaving KB owner blank fails closed. No milestone is required. Existing Milestone state is left untouched. The uploaded plan and drain summary hold the outcome and the number of blockers for private repositories; run the plan locally for its details.

The workflow is intentionally `workflow_dispatch` only. Organization-profile workflows do not subscribe to sibling-repository issue events.

## Connector bridge

A connector that can create an ordinary issue but cannot complete Issue Fields/Issue Type/Project #5 uses one control issue in `ChipIn-one/.github`.

Title:

```text
[issue-intake] ChipIn-one/<repository>#<number>
```

Body:

```markdown
<!-- chipin-issue-intake-request:v1
{"target":"ChipIn-one/chipin-frontend#308","issueType":"Feature","priority":"P2","severity":"none"}
-->
```

Rules:

- `target` is the exact existing issue identity in a registry repository with admission on (FE/BE/Android/iOS/KB/`.github`), canonical spelling;
- `issueType`, `priority`, and applicable `severity` are explicit;
- `"severity":"none"` is used when not applicable;
- retired `releaseScope` is rejected as an unsupported request key;
- Bug requires `Critical`, `Major`, or `Minor`;
- title and payload target must match;
- trusted actor/trigger checks, unsupported repositories, malformed/duplicate markers, extra keys, and conflicting human values fail closed;
- the drain processes only control Issues whose author, as returned by the API, is a trusted requester; any other control Issue is skipped without a comment.

Validated requests are durably queued before the shared serialized drain. Manual finalizer and connector bridge use the same `canonical-issue-intake-writes` concurrency group (with the retry drain; `queue: max`, so up to 100 drains wait instead of replacing each other, #397) and the same guarded intake implementation.

Result comments of a public target include canonical read-back for Issue Type, Priority, Severity, native Milestone, Project #5 membership and Status. For any other target ([`public-output.mjs`](public-output.mjs)) the comment holds the outcome, the target, the requested values, the admission status with `revision` and `checkedAt`, the pending code and the stable part of each blocker; the other blockers are counted. When a blocker is shortened or counted, the comment points to the [read-only `plan reconcile` command](#api--agent-create-path): run it locally with read access for the details. The hidden result marker holds `queueCommentId`, `status` and, when complete, `intake` with at least `contractVersion`, `status`, `issue`, `revision` and `checkedAt`; a connector reads nothing else. Milestone is an optional product goal only; it is not workflow or completion authority.

### Read-back lag, pending retry and the manual requeue path (#182)

On 2026-10-20 seven requests ended BLOCKED although every write succeeded: the Project #5 items listing showed the new membership only after more than a minute (six cases), and in one case the item set grew while the pages were read (`read 191 of 190`). Both are consistency races of the read-back, handled as follows:

- Intake and admission no longer read the Project items at all (.github#381), so an item added meanwhile cannot fail them. In the remaining full reads (completion, metadata migration) `readProjectSnapshot` re-reads the Project from the first page (up to two more times) when `items.length > totalCount`; `items.length < totalCount` still fails.
- Before adding a membership the writer reads the Issue's own `projectItems`; an item already visible there is never added again (`project-membership:already-present`), two items are a duplicate and block.
- The initial Status (`Backlog`, or `Todo` from `apply create --status Todo`) is initialised right after the add on the item id the mutation returned (or on the item the Issue side already shows, when its Status is absent), so a slow read-back cannot turn the Status step into a blocker.
- Since .github#328 membership and Status are read from the Issue's own `projectItems` (ChipIn-one Project #5 only, archived items never count), not from the organization Project items listing, which stopped returning new items on 2026-12-02 for more than 19 hours (.github#326). A schema-only Project read (`readProjectSchema`, .github#381) supplies the field schema, the mutation coordinates and the Project id for the add. An Issue whose only Project #5 item is archived is `BLOCKED` with an "unarchive it manually" reason; intake never adds a second item.
- The membership wait is a time budget (4 minutes, 2 s between Issue-side reads, hard cap 120 reads). If the Issue side still does not show the item, the writer returns `action: pending-readback` with `pending.code = PROJECT_MEMBERSHIP_READBACK_PENDING` (or `PROJECT_STATUS_READBACK_PENDING` when the item is visible but its freshly set Status is not) and no blockers (exit 2 for the CLI). It is a distinct, retryable state: the bridge/finalizer post a **PENDING** result comment, the control Issue stays open, the drain summary outcome is `pending` (exit 0, not `attention-required`), and `.github/workflows/issue-intake-drain-retry.yml` re-runs the drain for open control Issues in the same `canonical-issue-intake-writes` concurrency group: once about 10 minutes after each finalizer or bridge run that leaves a control Issue open, and on a schedule as the fallback. GitHub starts scheduled runs far less often than written: in December 2026 about three times a day, not every 30 minutes (#397). The retry runs the same idempotent reconcile: metadata and assignee are already canonical, the add is skipped once the membership is visible, Status is initialised only when absent, and the control Issue is closed after `INTAKE_COMPLETE`.
- A drain does not repeat a request whose newest PENDING result is under 5 minutes old (`PENDING_RETRY_GAP_MS`): it counts as still pending, gets no new comment and its control Issue stays open. So a burst of queued drains does not wait 4 minutes each for the same request. A request past the 3 hour limit below is never skipped (#397).
- Cost: each membership or Status poll is one small Issue-side `projectItems` query (about one GraphQL point), so the lag wait costs at most about 126 points per request (120 membership polls plus up to 6 Status polls) on the shared write token. On top of that, an apply request still does up to three schema-only Project reads (global context, the write path and the final confirmation), one GraphQL request each whatever the number of Project items.
- On a pending early return the relationships step of `apply create` (`--blocked-by` and friends) has not run yet; the create checkpoint keeps the Issue identity, so the retry resumes the same create and declares the relationships once the Project read-back is complete.
- A request that is still pending 3 hours after its first PENDING result (`MAX_PENDING_MS`) is reported **BLOCKED** ("Read-back still pending after N PENDING results") by the next retry, which is a scheduled one unless another intake run comes first, so usually within the same day, and its control Issue is closed, so a permanent divergence reaches a human instead of looping. Drain job timeouts are 30 minutes because one lagging request can wait up to 4 minutes.
- Manual requeue (still valid for a genuinely BLOCKED request): edit or reopen the control Issue; the bridge re-validates and enqueues a fresh request snapshot. A PENDING request needs no manual action; editing it only adds a second queue entry for the same target, which the drain processes in order. Closing a PENDING control Issue by hand does not cancel it: the retry drain (`--state open`) skips it, but the next event-driven drain (`--state all`) processes and closes it.

## Agent create path (local session, #285)

The short procedure for an agent that creates a ChipIn Issue from a local session. Follow it in this order; do not keep a private copy of these rules in handoff notes.

1. **Draft the body.** Required sections, each with real content (no `TBD`, `n/a`, `...`):

   ```markdown
   ## Problem
   What is wrong or missing today, with evidence.

   ## Outcome
   What is true when the work is done.

   ## Acceptance
   - [ ] One verifiable item per line (a list is required).

   ## Dependencies
   Parent: ChipIn-one/<repo>#<n>

   ## References
   - files, runs, docs
   ```

   `## Dependencies` and `## References` are optional for the Issue, but declare relationships only in `## Dependencies`, one per line as `Parent:`, `Blocked by:`, `Blocks:` or `Relates to:` with one exact `ChipIn-one/<repo>#<n>`; any other text there (for example `Part of:`) is ignored and creates no edge ([relationships](../docs/workflow/relationships.md)). A bug report with `Actual` / `Expected` still needs the three required sections.

2. **Choose the native metadata.** Never infer it from labels, title or Milestone:

   | Issue Type | Organization Issue Field `Priority` | Organization Issue Field `Severity` | Owner (native assignee) | Project #5 |
   | --- | --- | --- | --- | --- |
   | `Task` | required, `P0`–`P3` | none | registry `owner`: FE, Android and `.github` `syllik`, BE and iOS `olegbal`, KB an explicit `--owner` | exactly one item with a Status |
   | `Feature` | required, `P0`–`P3` | none | same | same |
   | `Bug` | required, `P0`–`P3` | required, `Critical`, `Major` or `Minor` | same | same |

3. **Check the draft offline.** No GitHub call and no credential; it runs the same offline rules as the canonical writer (body, classification, owner, `## Dependencies` declarations) and reports them all at once. It cannot see the writer's online checks (org schema, Project #5):

   ```sh
   node automation/issue-draft-check.mjs --repository ChipIn-one/chipin-frontend \
     --title "Short task title" --body-file /tmp/issue-body.md \
     --type Bug --priority P2 --severity Major
   # KB additionally requires --owner <explicitly-selected-login>
   ```

   `DRAFT_OK` (exit 0) or `DRAFT_BLOCKED` (exit 2, JSON on stdout, one `DRAFT BLOCKER:` line per problem on stderr; an unreadable body file is a blocker too). Exit 1 is a usage error. Fix every blocker before any create. `DRAFT_OK` is not admission.

4. **Create.**
   - With an approved write credential: the canonical writer, `apply create` as in the [API / agent create path](#api--agent-create-path) below (it creates, writes Type, Fields, owner and Project #5, and reads them back in one run).
   - Without one: one raw create with the checked body (`gh issue create` or the connector), then the [connector bridge](#connector-bridge) request with the same Type, Priority and Severity, or the owner-approved field writes. Never create a second Issue on a retry.

5. **Read back.** Run the read-only preflight until it returns `INTAKE_COMPLETE`, before any branch, PR or handoff:

   ```sh
   node automation/issue-admission-preflight.mjs --issue ChipIn-one/chipin-frontend#<n>
   ```

   Until then report `PENDING_INTAKE: <blockers>`, never "created".

6. **Implementation PR body.** One line `Task identity: ChipIn-one/<repo>#<n>` (exactly one). Do not add a closing keyword such as `Closes #<n>`: it never counts as the link, and it makes the native Development link read-back fail (#125). The PR metadata check also requires `## Summary`, `## Tests`, `## Version impact` and `## Dependencies` and, for a UI-affecting frontend PR, QA steps ([pr-metadata.md](pr-metadata.md)). It covers repositories with `prMetadata: required`: it runs in the frontend, and the backend caller does not exist yet. Other repositories follow their own PR checks (`.github` needs `## Version impact`, [release](../docs/workflow/release.md)).

## API / agent create path

Example:

```sh
GITHUB_TOKEN=... CHIPIN_ISSUE_WRITE=1 \
node automation/issue-intake.mjs apply create ChipIn-one/chipin-frontend \
  --title "Short task title" \
  --body-file /tmp/issue-body.md \
  --type Task \
  --priority P2 \
  --severity none \
  --status Backlog \
  --state /tmp/issue-create-state.json \
  --activate issue-intake-v1 \
  --output /tmp/issue-intake.json
```

### Initial Status: `--status Backlog|Todo` (#218)

`apply create` (and `plan create`) accepts `--status Backlog` (the default) or `--status Todo`; any other value, and `--status` with `reconcile`, is rejected before any GitHub read.

- `Backlog` is for new work: it waits for owner triage.
- `Todo` is only for an Issue inside a scope the owner already approved, for example a sub-task of an approved plan or decomposition. It is not a priority signal and does not replace admission.
- The Status is written once, on the new item, and only when the item has no Status; a Status already visible on the item (human-set) is preserved as it is.
- The result carries `initialStatus` and `initialStatusApplied` (`true` when this run wrote it, then `applied` also names `status:<value>`); when a requested Status was not written because the item already had another one, `initialStatusNote` says so. The receipt's `project.status` is the read-back. When this run wrote the Status and the final read-back shows another value, the receipt is `BLOCKED`.
- The create checkpoint (`--state`) records `initialStatus`; a retry with a different `--status` fails closed. A checkpoint written before #218 has no `initialStatus` and counts as `Backlog`.
- `initialStatusApplied` describes this run only: when a resume follows a `pending-readback` run that already wrote the Status, it is `false` (the Status is then visible and preserved, with no `initialStatusNote` when it equals the requested value).
- The UI finalizer, the connector bridge and the drain run `reconcile`, so they keep `Backlog`; they do not accept a Status input.
- `Todo` versus the Project #5 built-in workflow: see the next subsection.

#### `--status Todo` versus the built-in `Item added to project` Backlog (#236)

Project #5 has the built-in workflow `Item added to project` on (Issues only, sets `Status: Backlog`; [docs/workflow/README.md](../docs/workflow/README.md#project-5-built-in-workflows)). It runs asynchronously after the add, so it can land before or after any Todo intake writes. For `--status Todo` on an item **this create added**:

1. Intake does not write right after the add. It waits (bounded, 30 s, polling the Issue-side Project items) for any Status. An item briefly missing from the Issue side is tolerated while polling; if it is still missing at the end, the run is `pending-readback`.
2. Backlog appears: a fresh re-read still shows exactly one item with Backlog, then Todo is written **once** (`applied` has `status:Todo:override-built-in-backlog`, the note says the built-in Backlog was overridden).
3. Status is still empty after the wait: Todo is written directly (`status:Todo`).
4. After the write, intake waits for Todo to read back, pauses (3 s) and re-reads once more (final settle). A Backlog that lands later makes the run `BLOCKED` with `initialStatusNote` "Todo override blocked"; it is never retried or overridden a second time. The usual combined final read-back must also show Todo.

Preserved, never overwritten (no write, `initialStatusNote` says so):

- an item that existed before this run (a human or an earlier run added it), including one with Backlog;
- an item this create added whose Status is anything other than Backlog or empty (for example `In Progress`);

Persistence: the create checkpoint (`--state`) records `addRequestedAt` before the add mutation, `addedItemId` right after it, and `todoWritten` after the Todo write. A resume after `pending-readback` (membership or Status not yet visible) reads them and still applies the override only to that item id, so the receipt reports `initialStatusApplied: true` instead of a human Backlog. If the process died between the add and the id checkpoint (`addRequestedAt` set, `addedItemId` missing), the resume adopts the single Project item of the Issue as ours and records its id. A resume that finds `todoWritten` and Backlog does not override again: it is `BLOCKED`; with `todoWritten` and no Status visible yet it is `pending-readback` again. A checkpoint written before #236 has neither field; its item counts as not added by us and is never overridden. If the checkpoint cannot record the add request, the added item or the Todo write, the run is `BLOCKED` (the Todo write is still reported in `applied` and `initialStatusApplied`). If the Issue side keeps showing Backlog after the override write, the run is `BLOCKED` and the note says the Todo was not confirmed.

Residual window: intake does not use who or when a Status was set (`creator`/`updatedAt`; a local-clock comparison is unreliable), so a human who sets `Backlog` on the new item within the seconds between the add and the override is indistinguishable from the built-in workflow and is overridden to Todo. Adoption after a kill assumes nobody else added the item in that gap. Backlog requested, and every non-Todo path, are unchanged.

Plan versus apply: `plan create` returns `ready-to-create` with `initialStatus` before any GitHub write and does not simulate the built-in workflow, the wait or the override; those exist only in `apply create`. `reconcile` never overrides.

Read-only reconcile example:

```sh
GITHUB_TOKEN=... node automation/issue-intake.mjs plan reconcile \
  ChipIn-one/chipin-backend#145 \
  --type Bug \
  --priority P3 \
  --severity Minor \
  --output /tmp/145-plan.json
```

Existing human values are preserved. Fresh Project membership/Status must be read before apply. Do not bulk-classify or infer missing values from title/body/labels/Milestone.

## Credentials and activation

Apply uses `CHIPIN_ISSUE_WRITE_TOKEN` with the narrowest permissions that can:

- read active Organization Issue Fields and Issue Types;
- write issue metadata in the approved target repository;
- read/write ChipIn Project #5.

No credential is stored in the repository. Live writes require explicit operator approval and an approved target.

## Tests

```sh
node --test automation/*.test.mjs
```

Coverage includes explicit intake, optional Milestone behavior, rejection of retired Release-scope bridge payloads, preservation of human values, Bug Severity requirements, missing/duplicate Project membership, retry safety, permission failure, and read-back failure.

## Admission v1 and agent entrypoints

The sole canonical create/reconcile writer remains `issue-intake.mjs`. It now validates a substantive title/body (Problem/Outcome/Acceptance per [github-issue-schema.md](../github-issue-schema.md)), actual assignees (from the registry: FE and `.github` `syllik`, BE `olegbal`, KB explicitly supplied `--owner <login>`), Type/Priority/applicable Severity, Project #5 membership/Status and full native read-back before an `INTAKE_COMPLETE` receipt. Other native human assignees and Milestones are never cleared. Reads fail closed, and a writer checkpoint with unknown issue identity cannot be retried as a new create.

`apply create` also accepts repeatable `--blocked-by`, `--blocks`, `--relates-to` and `--parent` (`owner/repo#number`). The declaration lines are added to `## Dependencies` of the created body and the native edges are written after the Issue is created, with read-back; any relationship blocker makes the receipt `incomplete`. `reconcile` rejects these flags: it never edits bodies (use `relationships.mjs declare`). See [docs/workflow/relationships.md](../docs/workflow/relationships.md).

Read-only preflight (run again immediately before each execution/publication/handoff, not from a stored cache):

```sh
GITHUB_TOKEN=... node automation/issue-admission.mjs --issue ChipIn-one/chipin-frontend#123 --output /tmp/intake-readback.json
# KB additionally requires --owner <explicitly-selected-login>
```

On positive read-back the JSON has `contractVersion: chipin-issue-admission/v1`, `status: INTAKE_COMPLETE`, exact `issue`, `revision`, `checkedAt`, `issueUpdatedAt`, native `assignees`, `requiredAssignee`, Issue Type/fields and Project item/Status. A receipt is valid for no more than 120 seconds; after a revision change it is stale even inside the window. Use `--expected-revision` to ensure a pinned task revision remains current. For implementation PR and FE release PR use `issue-admission-pr.mjs` or the shared composite action: it resolves the single exact Task identity (or a release's explicit Included Issues list) before verifying each Issue. Native Development relationship is separate evidence. Never treat a completed intake as human execution approval. A terminal `chipin-terminal-reconciliation/v1` / `TERMINAL_RECONCILED` receipt records a closed/completed state only and never grants execution, PR publication or handoff.

The connector uses the existing `[issue-intake]` control issue; the request accepts optional `owner` (mandatory for KB), e.g. `{"target":"ChipIn-one/chipin-knowledge-base#32","issueType":"Task","priority":"P2","severity":"none","owner":"approved-login"}`. FE/BE owner is repository policy. `QUEUED` is **not** a completed receipt: only a subsequent canonical result comment with an `INTAKE_COMPLETE` admission payload can unblock work. The GitHub connector can still create an ordinary raw Issue directly; its tool cannot be intercepted by an org repository workflow. Agents must enforce the stop before continuing and must not report successful canonical creation until read-back. Permissions are required for organization Issue Fields and Project #5; missing credential/visibility blocks, without fallback. Manual Issue Forms require finalizer and the same read-back before execution.

Admission and intake scope is the registry (`workflow-registry.yaml`, #183): every repository whose `admission` capability is not `off`, with the required owner from its record (`owner: null` = explicit `--owner`). `ChipIn-one/.github` tasks are therefore admitted like the product repositories (owner `syllik`); repositories with admission off and unregistered repositories are rejected with `Unsupported admission repository`. The former `#53`-only governance bootstrap is retired. Milestone control issue commands in `create-milestone.mjs` remain narrow to FE/BE releases; they cannot authorize any LLM execution.

## Admission routing repair (#119) — execution, not metadata intake

The canonical read-only entry for task execution is now `automation/issue-admission-preflight.mjs --issue <exact Issue in a registry repository with admission on>`; `--owner <login>` remains mandatory for KB. It invokes the unchanged `readAdmission()` and `chipin-issue-admission/v1`. Missing shell `GITHUB_TOKEN` does not stop discovery: an authorized existing `gh api` session can perform the complete native Issue, org Issue Fields/Types and Project GraphQL reads without token extraction. Never substitute ordinary Issue GET, queued intake, Project Status alone, or a borrowed credential. Do not repair metadata from preflight.

A connector-only Executor may consume only fresh Actions evidence from the trusted preflight producer workflow, dispatched by a separate authorized orchestrator, with original timestamp <120 seconds, exact full revision, authenticated run/ref/SHA/actor/attempt/artifact digest, verified reader/config and single-use request identity. Reproduce a new read at each controlled boundary and compare the full revision even when Issue `updated_at` is unchanged. The consumer may bind initial revision only after trusted evidence verification; later checks require the pinned previous revision. In a public run the receipt in the envelope of a repository that is not public holds only what the consumer verifies: `contractVersion`, `status`, `issue`, `revision`, `checkedAt`, `blockers` and `project` (`number`, `itemId`, `membershipCount`, `status`). Replay registry and trusted dispatch are orchestrator responsibilities; Executor cannot dispatch privileged Actions or create control Issues. `issue-intake.mjs` remains the sole canonical writer.
