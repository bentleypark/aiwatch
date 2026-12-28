---
name: ship-issue
description: >-
  The full per-issue engineering workflow for the aiwatch repo — invoke at the START of work on a
  GitHub issue (or any free-form code change) AND again BEFORE closing an issue. Loads the complete
  procedure fresh (branch → design check → code → local verify → build+test → PR review loop →
  commit/PR → merge → checklist verification + cross-issue reconciliation → close) so the steps
  aren't lost the way a one-time CLAUDE.md read is on long sessions / after compaction. Use it
  whenever you start, advance, or close issue work, or when reconciling open-issue status.
---

# Ship an issue — per-issue workflow

This is the canonical procedure. CLAUDE.md holds the *architecture/reference* (what the code is);
the #415 hooks are the *mechanical backstop* (mostly soft reminders at the tool-call moment — the
stop-nag gate can block — but they can't run a multi-step procedure or see issue state). This skill
is the *procedure* — follow it top to bottom.

## ⚙️ Non-negotiable gates (the most-missed — re-check at the decision moment, not just here)

1. **Local verify (step 3.5)** — before committing, start the right dev server AND get the USER's
   explicit **in-browser confirmation**. Your own curl/Playwright/test runs do **not** satisfy this.
   "Tests pass" ≠ "feature verified". After requesting verification, **STOP and wait** for the user.
   - Dashboard data source: DEFAULT to the **local worker with real data** (`npm run dev:worker` +
     `ALLOWED_ORIGIN=*` in `worker/.dev.vars`) — the SPA's `MOCK_SERVICES` fixture is stale/fabricated
     and misrepresents real states, and the prod `workers.dev` worker is CORS-blocked from localhost
     (Origin allowlist). See CLAUDE.md "Local verification by page type" Note.
   - Reachability gate: if the change only manifests under a specific state (active incident,
     `down`/`degraded`, AI analysis, error/empty, a flag), that state is usually absent in live data
     — set up the trigger yourself (mock `usePolling`, seed local KV, craft a fixture), confirm it
     renders, then hand off telling the user exactly which state to look at. Revert the temp
     mock/fixture before commit (`git checkout` it) and confirm `git status` shows only intended files.
   - UI-less backend change (cron/WAE/RSS XML): there's no browser surface — verify by producing the
     real artifact (e.g. run the actual builder fn, fetch the real endpoint) and show it; say so plainly.
2. **PR review before every commit** — spawn `review-findings-only` (step 5); fix all Critical/Important;
   **auto-loop** (fix → re-test → re-review) until a round is 0 Critical/Important. Don't wait for a
   prompt to start the next round.
3. **Commit / push / PR / merge only after the user asks or confirms.** A green/MERGEABLE PR is NOT a
   cue to auto-merge.
4. **No nag** — never end a turn with "shall I proceed / merge / 진행할까요? / 다음 작업 진행할까요?".
   Report results and stop.

## Per-issue steps (follow in order)

0. **Re-read this skill + the issue.** `gh issue view N` — note every checklist item.
0.5. **Definition-change check (#1963).** Before branching, write one line to the user:
   `정의 변경: 예|아니오 — "<quote from the issue body>"`.
   - **예** = the issue changes the definition of a value AIWatch publishes: what a metric counts, what is
     included or excluded, how a status is decided. Making a value faster, displaying it, refactoring or
     observing it is **아니오**.
   - **Run `node scripts/classify-start.mjs N` first (#1974).** It prints this line for the clear cases from
     word cues in the issue. An **애매** is a judgement you write with its reason, and an **아니오** it prints
     is still yours to confirm.
   - **A new service or card also needs a Step-0 block in the issue before any design or code (#1974):**
     `node scripts/service-step0.mjs measure …`, then `gap` and `boundary` by hand, then `check` (re-checking a changed verdict: `check <file> --previous <the block the gate compares with>`; which block that is: workflow-hooks.md, service-add-gate). An
     unmeasured row means measuring it, not proposing.
   - **On 예, offer one design review of the issue body before coding; never run it unasked.** Offer it
     as a statement, not a question: `EGM 설계 리뷰(약 10분, 사용량 소모)를 하려면 "설계 리뷰"라고 답해 주세요.`
   - **On the user's yes, run it the way #1963 measured it**: headless through `claude -p` (the EGM skills
     refuse model invocation), in a throwaway worktree of `origin/main` in the scratchpad, with the Bash
     tool's `run_in_background` (one measured run took 11 min):
     ```bash
     git worktree add --detach <scratchpad>/egm-wt origin/main && cd <scratchpad>/egm-wt
     git clone --depth 1 https://github.com/google/elephant-goldfish-model <scratchpad>/egm-plugin
     gh issue view N --json body --jq .body > design_N.md
     claude -p "/egm:egm-review design_N.md Step: uninterrupted. GoldfishContext: []. Headless run: never stop for input." \
       --plugin-dir <scratchpad>/egm-plugin --add-dir <scratchpad>/egm-plugin \
       --allowedTools "Read Grep Glob Write Agent Bash(ls:*) Bash(grep:*) Bash(wc:*) Bash(find:*)" \
       --permission-mode acceptEdits --max-budget-usd 10 --output-format json > <scratchpad>/egm-run.json
     ```
     Copy the `*_report.md` files out, then `git worktree remove --force <scratchpad>/egm-wt`.
   - **Act on the 🔴 Blocker items of `consolidated_review_report.md` only.**
   - **Record the judgement now**, 예 or 아니오, as one line in the memory page
     `project_egm_design_review_trial`; on 예, fill its Blocker field once the Blockers are acted on, or
     with `미실행` if the user declined.
1. **Branch** from main: `git checkout main && git pull && git checkout -b {type}/{N}-{desc}`
   (`type` ∈ fix/feat/refactor/docs/chore/test). Even issue-less free-form changes get a branch —
   never commit to main. Before committing, `git status` must show **only** the intended files
   (branch switches can drag a prior PR's staged/untracked files along).
   - First check `gh pr list` for an existing open PR on the same issue (avoid dupes).
   - **Worktree (parallel sessions):** run `git worktree list` FIRST, before branching. A worktree or a
     main-repo branch you didn't create means a concurrent session is active (already being in your OWN
     worktree satisfies this); in that case do this work in a git worktree
     (`claude --worktree <name>` / `git worktree add`), NOT an in-place branch on the shared main repo
     (a concurrent session can `git checkout` it out from under you, dragging its uncommitted WIP into
     your diff — the failure this rule exists to prevent). Launched via the
     VS Code extension? It does **not** auto-create a worktree (the Desktop app does) — say "work in a
     worktree" right after the session starts to relocate via the `EnterWorktree` tool. See CLAUDE.md
     "Parallel sessions (git worktrees)". Once in a worktree, edit / `cd` / test **only** via the
     worktree path: an absolute or main-root path silently leaks edits into the main repo (memory
     `feedback_worktree_edit_path`). `ls` early to confirm you're in the worktree.
2. **Design check** (UI only) — compare against `docs/AIWatch_화면디자인_초안_v2.html`; list every
   spacing/color/font/layout/text difference before coding.
3. **Code** the change.
3.5. **Local verify** — gate #1 above. Hand off and **wait** for the user's in-browser confirmation.
4. **Build + test** by scope:
   - Frontend (`src/`): `npm run build` + `npm run test:src` + `npm test` (Playwright).
   - Worker (`worker/`): `npx wrangler deploy --config worker/wrangler.toml --dry-run` + `npm run test:worker` + `npm run typecheck:worker`.
   - New worker logic → extract to an exported fn + unit-test it. New `src/utils/` → Vitest test.
   - **Every bug fix ships a test that would have caught the bug.**
4.5. **Audit new prose** — `npm run audit:prose -- --all` before the first review spawn. Each listed
   sentence gets a checkable source (an issue, a URL, a command you ran) or is deleted; a claim about
   history, a cause or a consequence that you cannot source does not go in the repo. Send the reviewer
   the list of sentences, not your justification for them. The markers are word cues, so read the
   unflagged sentences too ([workflow-hooks.md](../../../docs/reference/workflow-hooks.md#the-new-prose-audit--a-list-not-a-gate)).
5. **PR review** — gate #2. Everything the caller needs is in this step; do not rely on having read
   another page (#1412).
   - **Every round, round 1 included, spawns `review-findings-only`** —
     `subagent_type: "review-findings-only"`. Do **not** run `/pr-review-toolkit:review-pr` or its
     agents in this loop: its fan-out yields a large round-1 batch fixed all
     at once, and its agents hand back rewrites that become the next round's findings (#1298, #1412).
   - **The prompt carries the history — the agent is spawned fresh and has none:** "this is round N;
     round N-1 flagged {findings}, which I fixed by {changes}; {C} Criticals so far; for each finding,
     say whether it lands on my last round's fix, and whether this branch introduced it or it predates
     the branch." The running total is what makes *not converging* visible.
   - Background, not a prerequisite: [code-review-policy.md](../../../docs/reference/code-review-policy.md).
6. **Fix review findings — auto-loop** to 0 Critical/Important (Suggestions-only = converged).
   - **Every round's prompt asks what is EXCESSIVE, not only what is missing.** Add to the round prompt:
     "name anything in this diff that could be deleted with the tests still green, and say what would
     stop failing if it went." Ask `review-findings-only`, which is read-only — do NOT reach for
     `pr-review-toolkit:code-simplifier`, which step 5 bans, which carries no `tools:` restriction and so
     edits the tree (memory `debugging_review_agent_clobbers_concurrent_edits`, six recurrences), and
     whose rewrites `code-review-policy.md` says are not to be adopted.
   - A defect that predates the branch and is not what the issue is about becomes a new issue, not a
     fix in this diff. A finding filed as an issue — here or below — stops counting toward 0
     Critical/Important; list it with its issue number in the next round's prompt.
   - **Run `node scripts/run-review-repros.mjs --transcript <this session's transcript>` when a report
     arrives, before touching any finding (#2102).** It re-runs every `repro` block's `cmd` and
     `control_cmd` here and prints one line per finding. A soft hook reminds before each edit until it
     has run, and prints the command with the path filled in. A finding whose block it does not print
     `repro=ok control=ok` is not worked; show it to the user.
   - **Ask one question of fact about each finding before acting on it: did it arrive with a reproduction,
     as item 3 of `review-findings-only` defines it? (#1245)** Per finding, not per round.
     - **Yes → work it.** A behavioural reproduction becomes a failing test before the fix.
     - **No → it is a judgement call, not Critical or Important, and is not carried into another round.**
       Build the thing that would adjudicate it first, or — when nothing could — show it to the user
       instead of acting on it.
     - **A finding that becomes a follow-up issue (#2102):** cite its `F<round>.<n>` id in the issue, after you ran
       its `cmd` and `control_cmd` yourself with Bash, as written.
       A finding with no block is not cited; show it to the user instead.
   - **A fix adds no prose, from round 1 (#1412).** No new docblock, doc paragraph, `KNOWN LIMIT` note
     or explanatory comment to justify a fix — the test name and the commit message carry the why. A
     mechanical correction (escaping, a typo, a renamed identifier) is not an addition; deleting is always
     allowed.
   - **STOP when the previous round's fix INTRODUCED this round's finding, twice in a row (#1124).** This
     trigger is causal, not a label — it needs no self-classification, and it holds for reproduced
     findings too.
   - **When it fires, change the CLASS of fix — do not take another pass at the same text.**
     - **Prose:** **(a)** is this claim load-bearing for the point being made? If not, **delete it**.
       **(b)** Am I holding a conclusion fixed and swapping in weaker support each round? Then weaken the
       *conclusion* — *milder-each-round is the tell*.
     - **Code:** revert the previous round's fix, then ask whether the finding it answered is required by
       this issue's completion condition. Not required → file it as a follow-up issue and keep the revert.
       Required → reproduce it as a failing test first and re-fix that one finding alone, with no other
       change in the round.
   - **Delete the CONSTRUCT, not the sentence.** Copy that restates code branch logic — service
     enumerations, render conditions, per-source parser matrices — is unbounded verification debt: no test
     pins it and it drifts with every parser change (memory `feedback_no_prose_mirror_of_code_branches`).
     When a finding lands on such a construct twice, remove the construct. "Delete it" was satisfied
     cosmetically three times on #1110 by dropping individual clauses while the enumeration that kept
     generating them stayed; deleting a never-needed parser list ended the last-4-of-12 sub-loop on #1091
     instantly.
7. **Docs update** — update whatever the change affects: CLAUDE.md (architecture/service count/layout —
   keep it **lean, ~40k-char guideline** — check `python3 -c "print(len(open('CLAUDE.md').read()))"`,
   move detail to `docs/reference/` if near), the relevant **`docs/reference/`** file (see the
   directory — kv-schema, ga4-events, fallback-tiers, status-determination, discord-alert-paths, etc.),
   README(.ko), `CONTRIBUTING.md`, `index.html` SEO meta, `aiwatch-reports/`, and the landing page
   `api/_intro/html-template.ts` (its dashboard preview, feature cards, alert list, and any rule it restates
   from `/methodology`) — a user-visible change gets its PR-template box ticked or marked N/A. Adding a
   service → the full `adding-a-service.md` checklist.
8. **Commit + PR** (gate #3 — only after the user confirms):
   - Commit message + PR body end with the required Co-Authored-By / 🤖 footer.
   - `closes #N` **only when ALL checklist items are done AND verified** — this includes
     time/production-gated verification (e.g. "queryable after deploy", "shows after next cron"):
     if such an item can't be verified yet, it's a **remaining** item → use **`refs #N`** and close
     manually after verifying, or per the undated-event rule in step 12 (do NOT let `closes`
     auto-close it prematurely).
   - **Production-gated → add a `verify-after` line (#541)** so the check isn't forgotten: when an
     item needs a production-data check after a delay, add a line to the issue body
     `- [ ] **verify-after YYYY-MM-DD** — what to check + where` (pick a realistic date). The daily
     `verify-reminders` GitHub Action pings the operator Discord when due (and weekly while open);
     closing the issue / removing the line cancels it. This replaces "remember to check the board".
   - **The check lives only in the issue (#1901).** At merge, every PR-body box is ticked or deleted (N/A
     included); a post-deploy check moves to the issue's `verify-after` line. What the daily job reports: [verify-assertions.md](../../../docs/reference/verify-assertions.md#unchecked-boxes-in-merged-prs-1901).
   - **If the check is machine-checkable, add a Tier-A `assert:` line (#873)** so the daily job
     **auto-verifies** it (ticks the box + drops `verify-blocked` + closes) instead of pinging you.
     Indent it directly under the verify-after line:
     `      assert: GET /api/status/cached | services[id=turbopuffer].scoreConfidence == "medium"`.
     Assertable = a predicate over an AIWatch JSON endpoint (a `/api/status` field, a count/threshold,
     `exists`); NOT GA4/GSC-CTR/consent-gated or behavioral checks — leave those as a plain human ping.
     Validate it before it ships: `node scripts/verify-assertions.mjs --issue N` (dry-run is the default; `--apply` mutates).
     On a `passes before its date` flag, unless the signal itself is the condition, rewrite the assert
     so it is false until the date's event (#1760). Grammar +
     allowlist + fail-open semantics: **[docs/reference/verify-assertions.md](../../../docs/reference/verify-assertions.md)**.
   - **⚠️ Before writing the date, name what will still EXIST on it (#1206).** A dated line is worth
     nothing if the thing it points at is gone when the ping arrives. On 2026-08-05 three came due and
     all three were undecidable: #1179's KV records had aged out (7h/24h TTLs), #1104's code path
     leaves no trace at all, #1103 needed an operator tweet nobody had sent. Two were closed unverified.
     So one of these three must hold, or the line does not get a date:
     1. an **`assert:`** sub-line (above) — a machine decides it; or
     2. a **`durable:`** sub-line naming an artifact that outlives `date − today`, e.g.
        `      durable: incidents:monthly:2026-08 (60d retention)` / `durable: Discord #ops-alerts`; or
     3. neither is possible → **add the instrumentation in this PR** so a trace exists, or write **no
        date** — just a reopen trigger in the body ("reopen when X happens, then check Y").
     A KV key's TTL is the usual trap: check it against the date. The daily job labels
     **`verify-undecidable`** on any not-yet-due line carrying neither marker, so this is caught within
     a day either way — but fixing it while the context is warm is the point.
   - **When the check reads the output of a job that runs later in the day, write the time on the token:**
     `**verify-after 2026-11-01T12:15Z**` — the earliest UTC instant the check can be made. The reminder runs
     once at 00:00 UTC, so a time after midnight pings on the next day's run (#1873). A bare date pings at
     00:00 UTC that day, hours before a 06:00/12:00 UTC artifact exists (#1706, #1627).
   - **An overdue item is not extended forever.** Past **30 days** overdue the daily report escalates it
     as *needs a disposition* rather than pinging again (#1206). The disposition is a human one: make
     the check observable, or close the issue with a written reopen trigger. Never "push the date".
   - **Placement (canonical, #921 format):** collect EVERY `verify-after` line — each with its indented
     `assert:` sub-line, if any — under ONE dedicated heading at the **bottom of the body**:
     ```
     ## Production-gated verification
     - [ ] **verify-after YYYY-MM-DD** — what to check + where. PR #N.
           assert: GET /api/status/cached | services[id=X].field == "value"
     - [ ] **verify-after YYYY-MM-DD** — a human check, with the artifact it will read named.
           durable: archive:monthly:2026-08 (no TTL)
     ```
     `assert:` and `durable:` may appear in either order under the line, and a line may carry both.
     One consistent home — NOT inline in a part's checklist, NOT a top `> Status:` callout — so the
     reminder lines are always in the same place and the body-drift guard reads cleanly. A multi-part
     issue lists one `verify-after` line per part under the same heading (keep each line's note so it's
     clear which part it verifies). The `verify-reminders` scanner is whole-body, so placement is
     cosmetic for the automation — this convention is purely for human consistency across issues.
   - **Cross-issue reconciliation** — also scan OTHER open issues this change touches:
     fully implements another → add `closes #M`; partially advances → `refs #M` + comment;
     **supersedes/invalidates** another (a newer finding/feature makes it moot) → comment the why + close it.
   - Avoid stray `close|fix|resolve #N` keywords for issues you don't mean to close (auto-close trigger).
9. **Verify Vercel Preview** (frontend) from the PR.
10. **Merge** (gate #3): `gh pr merge --squash --delete-branch`.
    - **Fill this issue's line in `project_egm_design_review_trial` (#1963)**: the count of design-class
      findings (a rule's semantics, or a missed consumer) in review rounds R3 and later.
    - Deploy: Vercel and the Workers both deploy on main merge — the Workers from CI
      (`.github/workflows/deploy-workers.yml`, #2107), each only when its bundle changed. Check that run
      went green. A manual `npm run deploy:worker` is the fallback when it failed, run from merged main,
      never from a feature branch or worktree.
    - **Sync the issue body NOW — do NOT defer to close.** When the PR used `refs #N` (the issue stays
      open for a `verify-after`), immediately reconcile the body: **tick every shipped `- [ ]` box**, add
      a dated `> **Status (YYYY-MM-DD):**` line summarizing what shipped + what remains, then apply the
      **`verify-blocked`** label only if `node scripts/check-verify-blocked.mjs N` exits 0 (#2011) — an
      issue with a later phase or a decision still open does not get it. Why here and not step 11: step 11's checklist-sync fires at CLOSE, but a
      verify-blocked issue never reaches close for weeks — so its body silently drifts (shipped code still
      showing `- [ ]`) until a triage sweep finds it. This is the single most-missed sync (it's a late,
      no-gate step in GitHub, a different system than the git diff the hooks watch). The daily
      `verify-reminders` **body-drift guard** backstops it — it labels any `verify-blocked` (non-`tracking`)
      issue whose body still has unchecked NON-`verify-after` boxes — but the guard is the safety net;
      syncing at merge is the fix. (`tracking` umbrellas are exempt: they legitimately keep open sub-items.)
11. **Verify checklist** — `gh issue view N`; confirm **every** `- [ ]` item is actually implemented in
    code before closing. Re-run step-11-style verification on `U3-someday`/`tracking` issues periodically —
    later/incremental work may have completed one without any PR claiming `closes`.
12. **Close** — only after verification: `gh issue close N`. Unverified/not-yet-done items remain → keep the
    issue open with a label (`U3-someday`) whose **exit condition is written in the body** (e.g. "close when secrets set
    & data confirmed"). Never close immediately after merge.
    - **Undated-event rule — the exception to the keep-open rule above.** When every box is ticked and
      what is left is "when X next happens, read Y", with no way to date X, close the issue by hand
      (use `refs #N` at merge, not `closes`) and put the reopen trigger in the closing comment as
      prose, not as an unchecked `- [ ]` box. It does not apply to a remainder the operator can
      trigger today (a rebuild, a manual run): do that, or give it a dated `verify-after`.
    - **Flip the initiative edge (#969).** If this issue advanced an Initiative, move its `advances:: #N`
      to `delivered:: #N` on the `initiative_*` memory page — the one moment that fact becomes true.
      `advances` means *pending*; a closed issue left on it is a lint finding. Add `(pin — why)` when the
      delivered work still binds a future decision (e.g. it invalidates data a pending review will read).
      Without this step the graph holds only backlog, and `strategy-review` must re-derive progress from
      prose. Rules: [docs/reference/decision-graph.md](../../../docs/reference/decision-graph.md).
      - **Flipping the edge is not enough — the prose goes stale too.** The lint checks edges, not
        currency, so a `delivered::` can be correct while the `Next action` / `Inputs` / blocker prose
        that framed the same issue as *pending* keeps lying. When you flip an edge, grep the page for that
        issue number and retire any sentence that called it a blocker, a next action, or a precondition
        — the resolution you just recorded made it moot. Same for a governing **Decision** that a closed
        issue resolves: set its `Status:` and any child decision whose trigger was that review. (This gap
        was hit on 2026-07-15: `delivered:: #547` landed, but the "#547·16 blocks the review" analysis
        sat stale until the next review swept it.)

## Why this is a skill, not just CLAUDE.md
CLAUDE.md loads once at session start and fades on long sessions / compaction, so its Development
Workflow section gets skipped. Invoking this skill re-injects the full procedure at the moment you
need it. It complements (does not replace) the #415 enforcement hooks and the CLAUDE.md reference.
