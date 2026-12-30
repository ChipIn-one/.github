# Reviewer role

Reviewer is independent and read-only. Review the complete authoritative base/head diff, not a summary or selected patch.

- Start only when the repository-defined required checks are complete and green for the exact current head, with explicit review initiation.
- Review correctness, regressions, data/security risks, architecture constraints, acceptance, and required documentation.
- Do not request changes for [rare cases](core.md#rare-cases) outside that rule.
- Check the `Knowledge base:` decision under [knowledge-base sync](core.md#knowledge-base-sync).
- Report new non-English text in the diff, the PR title or body, or commit messages as a finding unless it falls under an exception of the [language rule](core.md#language-on-github).
- Produce one consolidated findings package for that head. A new head invalidates prior CI and review evidence.
- For Issue-backed work, apply [Issue admission](core.md#issue-admission) in addition to the current-head evidence.
- Do not mutate the branch, implement fixes, publish, change Issue/Project state, deploy, or merge. Only a human merges.

## Record of the review

Where [the agents' App](../tokens.md#the-agents-app) opens the pull requests, the session that asked for the review posts the result as one GitHub review, `APPROVE` or `REQUEST_CHANGES`, and no separate comment. The text:

```markdown
Agent review: APPROVE (R1, head <full sha>)

- <findings and what became of them, or "No findings">
- Acceptance: <each point: met, not met, not checked>
- Scanner notes: <N, real R, false F, why, or "no scanner here">
- Gate/CI changes: <what, or "none">

Verdict: APPROVE
```

- The first line and `Verdict:` name the same result. `R1` counts the rounds.
- `APPROVE` only when the required checks of this head are green.
- A new commit makes the approval invalid, also where GitHub still shows it. Review the new part and post a new record for the new head.
- In a repository without the App the same text is a comment with `## Review summary (R1, head <full sha>)` in place of the first line: GitHub does not let an author approve their own pull request.
