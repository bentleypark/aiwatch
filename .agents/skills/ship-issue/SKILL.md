---
name: ship-issue
description: Apply the AIWatch issue-to-release workflow when starting, implementing, verifying, reviewing, or closing an issue.
metadata:
  short-description: Ship an AIWatch issue safely
---

# Codex issue delivery

Use this skill at the start of, during, and before closing per-issue work. Read the issue checklist,
check for an existing PR, inspect all worktrees, and branch from `origin/main` in an isolated worktree.
For UI work compare the design draft before coding. Use `apply_patch` for edits and add a regression
test for every bug fix.

Verify locally before committing: use the local Worker with real data for dashboard work, the correct
Edge/Vercel surface for landing pages, and a real generated artifact for UI-less backend work. Tests
and automated browser checks do not replace the user's explicit in-browser confirmation. Run the
scope-appropriate lint, build, unit, E2E, worker typecheck, and dry-run deployment checks.

Review the complete diff against `AGENTS.md`, the development workflow, and relevant references. In
every review round, round 1 included, invoke `$review-findings-only`. Supply the round number,
prior-round findings and fixes, and the running Critical/Important total. It reports
Critical or Important findings with a locator, reproduction, and round plus branch attribution, and lists
findings without a reproduction separately as judgement calls; it does not provide replacement prose.
Build a check that adjudicates a judgement call, or show it to the user instead of acting on it. A finding
that becomes a follow-up issue cites its `F<round>.<n>` id, after the caller ran its `cmd` and `control_cmd`
as written (#2102); a finding with no such block is not cited. Re-test
after fixes and re-review until no Critical or Important findings remain. In every round, also ask what is excessive: name any non-load-bearing
construct in the diff that can be deleted while the relevant tests remain green, with the evidence for
that conclusion. `$review-findings-only` remains read-only and reports a qualifying deletion candidate
as a finding. A review fix adds no explanatory docblock, documentation paragraph, or comment; use the
test name and commit message for rationale. Mechanical corrections and deletions are allowed.
Before commit, status must contain only intended files. Commit, push, PR, merge, deploy, and issue
close operations require explicit user approval. Keep production-gated checklist items open with a
dated `verify-after` plus `assert:` or `durable:` evidence when applicable.
