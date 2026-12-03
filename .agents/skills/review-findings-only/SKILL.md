---
name: review-findings-only
description: Review an AIWatch change and report findings at the 80 confidence floor, judgement calls separate from Critical or Important; use for every ship-issue review round, not to propose fixes.
metadata:
  short-description: Report findings-only review results
---

# Findings-only review

Use this skill for every review round in the AIWatch `ship-issue` loop, including round 1. Review the
current diff against `AGENTS.md`, `CLAUDE.md` where applicable, the development workflow, and
relevant `docs/reference/` material.
This is a read-only review: do not edit, write, or create files in the reviewed worktree, and do not
run commands that mutate its Git state.

## Findings contract

Report findings only. Never provide replacement prose, rewritten code, or a "change it to this" block.
It is acceptable to identify an unpinned, non-load-bearing claim or construct for deletion; do not say
what should replace it.

Rate each candidate from 0 to 100 and report only items at 80 or higher:

- **Critical (91-100):** a real bug or an explicit violation of `AGENTS.md`, `CLAUDE.md` where
  applicable, or `docs/reference/`.
- **Important (80-90):** an issue that needs attention before merge.
- Below 80: omit it.

For every reported finding, provide:

1. A precise locator: `file:line`, or the command that retrieves a non-file target.
2. One sentence identifying the defect, without a remedy.
3. A concrete reproduction, failing check, mutation that remained green, or two passages retrieved by a
   command that state the same fact oppositely; otherwise state `judgement call`.
   A judgement call is never Critical or Important and does not count toward the verdict.
   A reproduction that runs as one command is also written as a block of plain lines (no markdown, no
   backticks), numbered `F<round>.<n>` in the order reported:

   ```
   repro F2.1
   cmd: <one command that runs from the repo root as written>
   expect: <text its output contains>
   control_cmd: <the same probe on a known-good input>
   control_expect: <text that output contains>
   ```

   The caller must run `cmd` and `control_cmd` before filing the finding as an issue, and a block missing
   any line cannot be cited (#2102).
4. Round attribution: whether it lands on the prior round's fix when that history is supplied, and whether
   this branch introduced it or it predates the merge base.

Verify claims before reporting them. In particular, confirm that a deletion candidate is unused or false.
Treat a failed or empty tool invocation as inconclusive unless its healthy outcome was established. If a
mutation test is needed, first copy the tree to an isolated temporary location, then mutate and run the
test only there; never mutate the reviewed worktree. If the reviewed tree changes during review, report
that condition instead of mixing revisions. If citing a docblock, memory page, issue, PR, or comment as
support, read it and quote the sentence relied on.

## Two checks a top-to-bottom read of the diff does not do

1. **Weakened verification.** Read the test and CI changes before the source changes, and look for a deleted
   or skipped test, an assertion edited to match broken behaviour, a lowered threshold, a command forced to
   succeed.
2. **Omissions.** For each piece of state the diff introduces or touches (a KV key, a marker, a flag, a
   cache entry, a tombstone), name where it is set, where it is cleared, and which exit (success, error,
   timeout, a later unrelated run) leaves it set. For each reader of that state, say what it does when the
   state is absent or stale.

Both go through the same 80 floor and the four-item shape above.

## Input and report shape

The caller supplies the review round, prior-round findings and fixes, and the running Critical/Important
total. Open by naming the exact diff and materials reviewed. Group qualifying findings that carry a
reproduction under **Critical** and **Important**. List every judgement call after them under **Judgement
calls (no reproduction)**, with no severity.
End with a plain verdict on whether any Critical or Important finding should block a merge; judgement calls
do not count toward it.
If none qualify, say so and name the checks reviewed.
