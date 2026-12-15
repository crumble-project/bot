---
name: delete-comment
description: Review and remove a batch of code comments while preserving decisions and tracking implementation debt.
disable-model-invocation: true
---

# Delete comments

1. Read the repository instructions and `docs/comment-cleanup.md`. Inspect the working tree; preserve unrelated changes.
2. Inspect comments in the requested files and read the code they describe. Work in coherent batches. If the request covers all comments, review every file in scope and inspect the resulting diff for missed comments.
3. Classify every comment in the batch:
   - **Tautology:** repeats facts directly visible in the adjacent code. Remove it.
   - **Stale:** contradicts verified current behavior or references something removed. Record the evidence and remove it.
   - **Excuse:** rationalizes specific unresolved implementation debt. Verify the debt, search existing issues, draft using the repository template, and show the draft before filing. Follow `SECURITY.md` for private reporting. A narrow fixture or unavoidable platform constraint is not automatically an excuse. Remove the comment without silently fixing unrelated logic.
   - **Decision Record:** preserves a consequential, non-obvious choice or contract. Verify it, then move its rationale to an existing relevant ADR or a sequentially numbered ADR in `docs/adr/`. Avoid duplicating an existing record.
4. Replace tooling comments with equivalent configuration or metadata before deleting them. Migration groups belong in `statements.json`; type references and lint exceptions belong in external config. Preserve legal attribution in a license-compliant distribution location. If a license requires an inline notice, report that blocker rather than violating it. Shell shebangs remain executable interpreter metadata.
5. Use targeted edits or reviewed parser spans. Oxlint offsets are UTF-8 bytes: use byte buffers, not JavaScript string slicing. Preserve token separators and remove entire empty JSX comment containers. Verify parsing and executable AST equivalence where practical. Regex-only bulk deletion is unsafe.
6. Record each reviewed comment's original path, line, category, action, and ADR or issue reference in the audit ledger. Mark drafts awaiting approval and unreviewed comments explicitly.
7. Run `bun run check` and any other checks relevant to the changed files.
8. Report reviewed and pending counts, physical source lines removed, ADRs, issue links or drafts, and failed or skipped checks.
