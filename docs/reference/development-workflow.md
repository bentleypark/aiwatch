---
type: runbook
title: "Agent-neutral development workflow"
description: "The shared issue-to-release workflow for Codex, Claude Code, and other coding agents."
tags: [workflow, agents, development]
---

# Agent-neutral development workflow

This is the shared procedure for implementing an issue in AIWatch. It applies to Codex, Claude
Code, and other coding agents. Agent-specific commands and automation are documented separately;
the engineering gates below remain the same.

## Before coding

1. Read `AGENTS.md`, this runbook, and the relevant `docs/reference/*` files.
2. Read the issue completely with `gh issue view <N>` and record every checklist item.
3. Run `git worktree list` before creating a branch. If another session is active, use a dedicated
   worktree and work only inside that directory.

   For a manually created worktree, complete the [worktree setup requirements](parallel-agents.md#two-things-every-new-worktree-needs)
   before running local commands: copy the required gitignored local config, run `npm install` in
   the worktree, and run `cd worker && npm install` for Worker work.
4. Create a branch from `main` using `{type}/{issue#}-{description}`. Never commit directly to
   `main`.
5. For UI work, compare the proposed change with `docs/AIWatch_화면디자인_초안_v2.html` before coding
   and record the intended differences.

## Implementation and verification

6. Read the relevant source and identify the root cause before changing code. Keep the change
   focused and add a regression test for every bug fix.
7. Run the appropriate local surface. Use the local Worker with real data for dashboard work and
   `vercel dev` for Edge pages. The standard local surfaces are:

   | Surface | Command | URL |
   | --- | --- | --- |
   | Dashboard | `npm run dev` | `http://localhost:5173` |
   | Landing / Is X Down | `npx vercel dev --listen 3333 --yes` | `http://localhost:3333/intro` or `http://localhost:3333/is-claude-down` |
   | Worker API | `npx wrangler dev --config worker/wrangler.toml --port 8788` | `http://localhost:8788/api/status` |
   | Monthly Reports | `cd "$(git rev-parse --path-format=absolute --git-common-dir)/../../aiwatch-reports" && PATH="$(brew --prefix ruby)/bin:$PATH" bundle exec jekyll serve --port 4000 --unpublished` | `http://localhost:4000/reports/2026-03/` |

   For dashboard verification, set `ALLOWED_ORIGIN=*` in `worker/.dev.vars` and run the local
   Worker alongside Vite. When running multiple worktrees, offset each port by `+100` per slot and
   point `VITE_API_URL` at that worktree's Worker port.
   Keep `AIWATCH_LOCAL=1` in `worker/.dev.vars` (the `.dev.vars.example` template carries it): the
   local Worker then sends nothing to the operator Discord or ntfy and writes no production Vercel
   Blob copy, though the same file carries those credentials (#2058). To check an alert's Discord
   output locally, add `AIWATCH_LOCAL_ALERTS=1` for that run.
8. For UI or Edge changes, obtain explicit user confirmation from the browser before committing.
   Curl, Playwright, and automated tests do not replace this confirmation. If the change requires
   a rare state, reproduce that state locally, verify it, and remove the temporary fixture before
   committing.
9. Run the scope-appropriate checks:

   - Frontend: `npm run lint`, `npm run build`, `npm run test:src`, and `npm test`
   - Worker: `npm run test:worker`, `npm run typecheck:worker`, and
     `npx wrangler deploy --config worker/wrangler.toml --dry-run`
   - Documentation: `npm run lint:okf`, `npm run lint:docs`, `npm run lint:map`, and `npm run lint:budget`; also run
     `npm run lint:korean` for Korean-copy changes and `npm run test:scripts` when scripts or
     workflow invariants are affected

## Monthly reports one-time setup

The report site is the separate `aiwatch-reports` repo, cloned next to the main checkout. The
commands reach it as `"$(git rev-parse --path-format=absolute --git-common-dir)/../../aiwatch-reports"`, which resolves to that sibling from the main
checkout and from any worktree (#1610). Per machine, once:

1. `git clone https://github.com/bentleypark/aiwatch-reports.git "$(git rev-parse --path-format=absolute --git-common-dir)/../../aiwatch-reports"`.
2. `brew install ruby`. The commands put `$(brew --prefix ruby)/bin` first on `PATH`, so macOS's
   system Ruby is never used.
3. Check the C compiler: `echo '#include <stdckdint.h>' | cc -xc -fsyntax-only -` must exit
   without an error. Homebrew Ruby's headers include `stdckdint.h`, so native gems (`bigdecimal`,
   `eventmachine`) fail to build with "The compiler failed to generate an executable file" under a
   compiler that lacks it. Xcode 15.4 (Apple clang 15) lacks it; Command Line Tools for Xcode 27.0
   (Apple clang 21) has it. If the check fails:
   - `softwareupdate --list` names the newest Command Line Tools label; install it with
     `sudo softwareupdate --install "<label>"`.
   - `xcode-select -p` names the toolchain `cc` uses. If it points at an Xcode.app, run
     `sudo xcode-select --switch /Library/Developer/CommandLineTools`.
   - Re-run the check.
4. `cd "$(git rev-parse --path-format=absolute --git-common-dir)/../../aiwatch-reports" && PATH="$(brew --prefix ruby)/bin:$PATH" bundle install`.
   If the Monthly Reports command then fails with `command not found: jekyll`, run
   `cd "$(git rev-parse --path-format=absolute --git-common-dir)/../../aiwatch-reports" && export PATH="$(brew --prefix ruby)/bin:$PATH" && bundle info --path jekyll && gem env user_gemhome`.
   When the first path starts with the second, move that directory aside with
   `mv "$(PATH="$(brew --prefix ruby)/bin:$PATH" gem env user_gemhome)"{,.bak}` and re-run this step.

Then run the Monthly Reports command from the table above.

## Review and handoff

10. Review the complete diff against `AGENTS.md`, this runbook, `CLAUDE.md` where applicable, and
    the relevant reference documents.
11. Follow the [code-review policy](code-review-policy.md): report only findings at the 80
    confidence floor or above, each with a precise locator (`file:line` for a file, or a retrieval command for a non-file
    target), a reproduction or `judgement call`, and round plus branch attribution. A finding without a reproduction is a
    judgement call: it is listed separately, does not count as Critical or Important, and is
    adjudicated with a check or shown to the user. A reproduction that runs as one command is also written as a
    `repro F<round>.<n>` block (`cmd`, `expect`, `control_cmd`, `control_expect`); a finding filed as an issue cites
    that id after the caller ran both commands as written (#2102).
    If the previous fix causes the finding in two consecutive rounds, change the fix class: delete
    a non-load-bearing construct or weaken the conclusion instead of rewriting it again. Re-test
    and re-review until no Critical or Important findings remain. For Codex, invoke the project-local
    `$review-findings-only` skill in every round with the round number, prior findings and fixes, and
    the running Critical/Important total.

12. Update all affected documentation in the same change: `AGENTS.md`, `CLAUDE.md` when its
    guidance is affected, `README.md`, `README.ko.md`, the relevant `docs/reference/*`,
    `CONTRIBUTING.md`, `index.html` SEO metadata, and `aiwatch-reports/` as applicable. Keep
    `AGENTS.md` concise; put detailed workflow or subsystem guidance in `docs/reference/`.
13. Before commit, confirm `git status` contains only intended files. Do not use `--no-verify`.

## GitHub and release boundaries

14. Commit, push, create a PR, merge, deploy, or close an issue only after the user explicitly asks
    or confirms that operation. A green test run or mergeable PR is not approval to publish.
15. Use the PR checklist and include both required footer lines:

    The `Co-Authored-By` line is a commit trailer in the commit message. The `🤖 Generated with`
    line is a PR-body footer. For any agent, use this form:

    ```text
    # Commit message trailer
    Co-Authored-By: <agent name> <agent email>

    # PR body footer
    🤖 Generated with [<agent name>](<agent product URL>)
    ```

    For Codex, use exactly:

    ```text
    # Commit message trailer
    Co-Authored-By: Codex <noreply@openai.com>

    # PR body footer
    🤖 Generated with [Codex](https://openai.com/codex/)
    ```

    Use `closes #N` only when every issue item is implemented and verified; otherwise use `refs #N`.
    At merge, every PR-body box is ticked or deleted (N/A included); a post-deploy check moves to the
    issue's `verify-after` line (step 17). What the daily job reports:
    [verify-assertions.md](verify-assertions.md#unchecked-boxes-in-merged-prs-1901).
16. Verify the Vercel Preview for frontend changes. Worker deployment is a separate, approved,
    sequential operation using `npm run deploy:worker`; confirm the output says `Uploaded aiwatch-worker`.
17. After merge, re-read the issue, verify every checklist item against the shipped code, and close
    only when no unverified or deferred item remains (bar the undated-event rule in `ship-issue`
    step 12). Keep production-gated work open with this
    canonical issue-body structure at the bottom:

    ```md
    ## Production-gated verification
    - [ ] **verify-after YYYY-MM-DD** — what to check and where
          assert: GET /api/status/cached | services[id=example].field == "value"
          durable: artifact that will still exist on the verification date
    ```

    `assert:` and `durable:` are optional and may appear in either order; the same line may carry
    both. Prefer the fast KV-backed `/api/status/cached` endpoint for assertions. After adding an
    `assert:` line, validate it immediately with `node scripts/verify-assertions.mjs --issue N`.
    Dry-run is the default; use `--apply` only when intentionally mutating the issue, and do not
    use a `--dry-run` flag. Use `assert:` for machine-checkable API predicates and `durable:` for a
    human check whose evidence will outlive the date. If neither is possible, do not add a date;
    write a concrete reopen condition instead.

    At merge, add the `verify-blocked` label when `node scripts/check-verify-blocked.mjs N` exits 0 (#2011). The daily job
    adds `body-drift` when shipped checklist boxes remain unchecked, and removes it after the issue
    body is synchronized. See the [assertion and label lifecycle](verify-assertions.md#label-lifecycle)
    for the complete lifecycle; without `verify-blocked`, the body-drift guard does not scan the issue.

## Git hook compatibility

The repository's `core.hooksPath` is `.githooks`, configured by the `prepare` script. The tracked
`.githooks/pre-push` hook only checks additions or modifications under `.claude/agents/`, so normal
Codex changes are unaffected. If a Codex change modifies a Claude agent definition, the hook requires
the conscious override `AGENT_VERIFIED=1 git push`, because the repository currently has no spawn
recorder. This is the only Claude-specific pre-push behavior; it does not apply to ordinary source,
documentation, or configuration changes.

## Agent-specific mapping

- Claude Code: use `.claude/skills/ship-issue/SKILL.md` for the detailed procedure and the
  `.claude/` hooks/plugins for Claude-specific reminders and review tooling.
- Codex: use this runbook directly, `$review-findings-only` for every review round, and repository
  commands from the active worktree. The project skill is installed into Codex with
  `npm run skills:install` when its source changes.
- Other agents: follow this runbook and use their native review/task mechanism only where it does
  not weaken the shared gates.
