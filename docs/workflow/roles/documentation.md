# Documentation contract

When behavior, UI, UX, commands, contracts, or workflow change, update the target repository's canonical user documentation in the same revision as defined by its `AGENTS.md` and `.ai/context.md`.

A move or removal of files updates, in the same work, every document and organization config that names the old path; one in another repository gets its own linked PR.

Shared product specification lives in `ChipIn-one/chipin-knowledge-base`, not in the target repository: behaviour, domain-language, and contract changes also follow [knowledge-base sync](core.md#knowledge-base-sync).

For changes that do not affect user-facing behavior or workflow, record the applicable documentation decision in the task approval/handoff. Do not create extra documentation files when an existing canonical document should be updated.

Role and workflow files, repository instructions, context files, and historical design records are process material rather than user guides. Keep repository-specific documentation policy in the owning repository. This canon does not replace that policy.
