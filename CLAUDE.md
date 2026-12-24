# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Persistent Memory (LLM Wiki / OKF)

Persistent memory is a **file-based LLM Wiki** (Karpathy's pattern, formalized by Google's Open Knowledge Format) in the harness memory dir `~/.claude/projects/<slug>/memory/` (a clone of the private `aiwatch-wiki` repo) — markdown concept files + a `MEMORY.md` index + a `log.md` history + `[[wikilinks]]`. No vector DB: read the index, load the relevant pages. **MemPalace MCP is retired (#891)** — it was ~98.7% raw code-dump noise, dual-wrote the file memory, and its semantic search returned noise. Retirement is completed by a paired **local cutover** (remove the `mempalace` MCP server from `.claude/mcp.json` and global `~/.claude.json`, rewire the `SessionStart`/`PreCompact` hooks in `.claude/settings.local.json` off the mempalace tools, delete `.mempalace/`) — those are gitignored local/data files, not part of this PR. Single system.

### Three operations
- **query** — before answering about past decisions / architecture history / debugging context (or when the user references past work: "지난번에", "이전에", "아까"), read `MEMORY.md` and load the relevant pages. Session-start memory auto-load is native; a `SessionStart` hook in `settings.local.json` may also nudge it.
- **ingest** — run the `memory-ingest` skill (manually, or on the `PreCompact` hook if wired in `settings.local.json`) to distill decisions / debugging findings / user feedback into pages before context is lost; dedup against existing pages; append a `log.md` line. Skip ephemeral task state.
- **lint** — run the `memory-lint` skill periodically to check for contradictions, stale claims, orphan pages, broken `[[wikilinks]]`, index drift; record findings in `log.md`.

### When to store (page `type`)
| Store Type | `type` |
|---|---|
| User corrections / confirmed approaches (+ **Why** + **How to apply**) | `feedback` |
| Root-cause findings, non-obvious fixes | `debugging` |
| Ongoing work / goals / constraints not derivable from code | `project` |
| Pointers to external resources (URLs, dashboards) | `reference` |
| Strategy / major-architecture decisions (Decision/Context/Options/Why/Constrains/Status) | `decision` (#917) |
| Standing limits that cap what's decidable (solo capacity, KR network separation, neutrality moat, free-tier budget) | `constraint` (#917) |
| Never-closing strategy threads — thesis / current state / next action / kill criterion (growth #803, monetization #637). **The state of record**; the `tracking` GitHub issue is a thin pointer | `initiative` (#917) |

Don't store what the repo already records (code structure, past fixes, git history, CLAUDE.md).

**Decision graph (#917)** — `type:decision` + `type:constraint` + `type:initiative` pages joined by typed `[[wikilink]]` relations (`advances`/`constrains`/`supersedes`/`evidences`/`bounds`/`blocks`) form a lightweight ontology (schema-level only — NO OWL/RDF/graph-DB; the LLM traverses the markdown). Four writing rules keep an edge single-homed: a typed `rel::` link lives **on the page-backed end** (the subject's page when both ends have one; the object's page when the subject is page-less — rule 1b), the other end takes a **plain untyped backlink** (there are no inverse names — `constrained-by`/`expressed-as` are not vocabulary), an object may be a `[[wikilink]]` **or a stable external id** (`#920`) since an Issue/PR has an id but no memory page (a **Decision and an Initiative always have pages** — never point an edge at a PR standing in for an unrecorded decision, nor at the `#803` tracking issue instead of `[[initiative_growth]]`), and **an Initiative is NOT a GitHub issue** — its state of record is an `initiative_*` page (thesis / current state / next action / kill criterion, no `N/M`), the `tracking` issue is a thin pointer, and since `advances` (Issue→Initiative) has a page-less subject its edge is written on the initiative page (rule 1b). Forcing a never-closing strategy thread into an issue's done-condition is what made #803/#637 read `0/N` — the complaint that motivated this graph. The vocabulary + page format is **[docs/reference/decision-graph.md](docs/reference/decision-graph.md)**; the **`strategy-review` skill** traverses it to report where the never-closing biz/marketing threads stand and what each needs next. It deliberately does **not** prioritise the board — ~90% of open issues are dev/ops, so ranking them beside two strategy actions buries the strategy, and a hard external deadline always beats a kill-criterion clock that merely evaporates. Board work is `issue-triage`'s job; run both. `delivered::` (closed) vs `advances::` (open) edges give each thread its progress and its backlog, and `Next action` must carry `Inputs (have)/(missing)` — a missing input means the line is a precondition, not an action, and a cost you did not derive is never written (#969).

### OKF frontmatter convention
Each page carries YAML frontmatter: `name`, `description`, `type` (+ optional `title`/`tags`). **Caveat: the harness normalizes memory frontmatter on write** (relocates `type`/`title`/`tags` under `metadata:`) — don't fight it; the fields survive under `metadata`. **Gotcha: quote any `description`/`title` containing a bare `#`** (e.g. `#N`) — unquoted YAML treats `#` as a comment and truncates the value (hit in #891 Phase 1). True OKF top-level conformance (for the Google graph visualizer) lives in the in-repo bundle **`docs/reference/*`** — an OKF bundle with `type`/`title`/`description`/`tags` frontmatter + `index.md` catalog + `log.md` (#891 Phase 4) — not the harness memory dir.

## API Docs (context7)

Fetch current docs **before writing code against an external API/SDK/library** instead of trusting
training-cutoff knowledge. Lookup order:
1. **A first-party skill, when one covers it** — `cloudflare` / `workers-best-practices` / `wrangler`
   for Worker runtime code, `claude-api` for Anthropic, `modern-web-guidance` for HTML/CSS/client-JS.
2. **context7** (MCP, wired in `.mcp.json`) — resolve the library id, then query ONE topic per call.
   Optional: export `CONTEXT7_API_KEY` for the higher free-account quota.
3. WebFetch of the official doc page.

**Status-page parsers are not an API-docs problem.** No docs tool covers a provider's status page;
the ground truth for `worker/src/parsers/*` is the live upstream response — fetch it.

Docs give the API *shape*, not our battle scars — those live in
**[docs/reference/reference-tooling.md](docs/reference/reference-tooling.md)** (Workers AI response
shape, Anthropic via AI Gateway), alongside the `tooling-trigger.sh` file-path trigger map. Context
Hub (`chub`) was the prior tool, dropped in #1410: stale registry, whole-file retrieval, weak ranking.

## Commands

```bash
npm run dev        # Start frontend dev server (localhost:5173) — dashboard
npm run dev:worker # Start Worker dev server (localhost:8788)
npm run dev:all    # Start both simultaneously
npm run build      # Production build → dist/
npm run preview    # Preview production build
npm run lint       # Run ESLint — CI-gated in the `Frontend Unit Tests` job (#1121)
```

```bash
npm test           # Run Playwright E2E tests
npm run test:src   # Run frontend unit tests (vitest, src/**/*.test.js + api/__tests__/*.test.ts incl. the CSP drift pin) — CI-gated via the always-on `Frontend Unit Tests` job (#877; the gap that let PR #871's vercel.json CSP-hash drift ship green)
npm run test:worker # Run Worker unit tests (vitest)
npm run typecheck:worker # tsc gate — full `tsc --noEmit`, fails on ANY type error across worker source incl tests (#533 Phase 4; two-pass: prod strict workers-types-only + tests with @types/node)
npm run test:scripts # node:test unit tests for scripts/*.mjs (e.g. verify-reminders #541; lint-okf-bundle #891 — incl. its real-bundle assertion; check-e2e-ga-guard #998 — incl. its real-tests/ assertion, so a spec that could reach the production GA4 property fails CI; check-edge-e2e-coverage #1051 — incl. its real-api/ assertion, so a new Edge SSR page with no e2e fails CI; check-doc-symbols #1100 — incl. its real-docs assertion, so a made-up symbol name cited in CLAUDE.md/docs/reference fails CI, ALSO wired into docs-lint.yml so a docs-only PR is gated; lint-korean-copy #1094 — incl. its real-copy assertion + a poisoned-source wiring assertion, so a dev-token leak in Korean copy AND an unwired rule both fail CI; plugin-monitor #1238 — a stub-`curl` harness drives the real `plugin/aiwatch/bin/aiwatch-monitor.sh` under each installed shell, asserting the lines it emits, so a shipped shell script's behaviour is CI-gated; the separate `awk-matrix` job re-runs that one suite under original-awk/mawk/gawk, the axis the shell loop cannot vary; ci-workflow-timeouts #1253 — the structural CI invariants a green run cannot establish — its test names are the list, with the YAML parser itself fixture-tested, since the apt stall it guards is intermittent and a green run proves nothing; ci-change-detector #1254 — the e2e/build frontend detector must never answer "nothing changed" because its own command failed, asserted by EXECUTING the shipped `scripts/ci-detect-frontend.sh` against git fixtures, since this defect's symptom is a green run and a structural scan passes on an inverted verdict; ci-action-majors #671 — a FLOOR ratchet on every workflow's `actions/*` major pin + a bare-`@vN` shape rule; a second copy lives in `aiwatch-reports` (no shared package), so the rule changes in both). Runs in the `Test` workflow, which `paths-ignore`s docs — so it gates CODE PRs
npm run lint:okf   # docs/reference OKF-bundle structural lint (frontmatter/#-truncation/dangling-link/index-drift) — gated on DOCS PRs by the separate `Docs Lint` workflow (#961; `test.yml`'s paths-ignore means a docs-only PR starts none of its jobs)
npm run lint:docs        # #1100 — fail on a made-up symbol cited in CLAUDE.md/docs/reference (allowlist: docs/reference/doc-symbols-allow.txt). #1444 — also fails a LIST of service ids written right after a config field name, unbroken, in a doc or a `services.ts`/`types.ts` comment, when a listed service does not set that field (allowlist: docs/reference/doc-membership-allow.txt). A single id in prose is out of scope
npm run lint:budget # #1285 — ratchet on the ALWAYS-loaded context (CLAUDE.md + the per-turn gate injection). Growth past `BUDGET_CHARS` fails, and so does a reduction leaving more than `MAX_SLACK` unused — either way that number moves in the same PR, so it lands in the diff. Gated on DOCS PRs by `Docs Lint`, on code PRs via test:scripts; detail in workflow-hooks.md
npm run lint:graph -- --github  # decision-graph structural lint (#967) over the LLM-Wiki memory bundle: edge grammar, dead `advances::` edges, duplicate claims, dangling wikilinks + an unclaimed-issue REPORT (judgement, exits 0). The `--` is required — `npm run lint:graph --github` swallows the flag and silently runs the offline subset. Not CI-gatable (memory is a private repo); its pure fns are, via test:scripts. Run by the `memory-lint` skill
npm run lint:korean # Korean copy lint (#1094): dev-token leak (hard-fail) + term drift (warn). Pure fns + real-copy scan CI-gated via test:scripts; detail in workflow-hooks.md

```

### Local verification by page type

| Page | Command | URL |
|------|---------|-----|
| **Dashboard** (SPA) | `npm run dev` | `http://localhost:5173` |
| **Landing page** (`/intro`) | `npx vercel dev --listen 3333 --yes` | `http://localhost:3333/intro` |
| **Is X Down** (`/is-*-down`) | `npx vercel dev --listen 3333 --yes` | `http://localhost:3333/is-claude-down` |
| **Worker API** | `npx wrangler dev --config worker/wrangler.toml --port 8788` | `http://localhost:8788/api/status` |
| **Monthly Reports** (Jekyll) | command + one-time setup: [development-workflow.md](docs/reference/development-workflow.md#monthly-reports-one-time-setup) (`--unpublished` renders a `published:false` draft) | `http://localhost:4000/reports/2026-03/` (baseurl `/reports`) |

> **Note**: Dashboard reads Worker API from `VITE_API_URL` in `.env` (default: `localhost:8788`). Landing page and Is X Down pages are Vercel Edge Functions — use `vercel dev`, not Vite. **Authoring a monthly report? Invoke the `write-monthly-report` skill** (`.claude/skills/write-monthly-report/`) — the full narrative-authoring + publish runbook (hand-filled sections, ground-in-tables, heed the generate-time RECURRENCE CHECK `aiwatch-reports#54` + delete draft fences before the pre-publish lint `aiwatch-reports#55` hard-fails, service-count lockstep, keep `published:false` until confirmed).
>
> **Data source for dashboard local-verify — local worker (real data) is the DEFAULT, mock is the exception.** Run the **local worker** alongside the dashboard: `npm run dev:worker` (needs `ALLOWED_ORIGIN=*` in `worker/.dev.vars` so the `localhost:5173` dashboard passes CORS) — it live-fetches the REAL production status sources, so incidents / flap groups / edge states render faithfully. Do **NOT** rely on the SPA's `MOCK_SERVICES` fallback (`usePolling.js`): it's a static fixture with a fixed `REF` date and fabricated ongoing incidents, so it misrepresents real behavior (e.g. it has no real ×N flap group, and its stale-dated resolved incidents get filtered out). The **prod `workers.dev` worker cannot be reached from `localhost`** — it uses an `ALLOWED_ORIGIN` allowlist (`ai-watch.dev` + Vercel preview only, see `worker/src/cors.ts`), so a localhost browser fetch is CORS-blocked and silently falls back to mock. Use the mock fixture ONLY to force a **deterministic rare state** the live data won't reliably show (a specific `down`/error/edge combo) — craft it as a fixture and **revert it before commit** (step-3.5 reachability gate). **Crafting one? The fixture runs on TWO clocks** (#1108): `ago()` is anchored to the frozen `REF`, `agoNow()` to the run, and any incident an AI analysis names must use `agoNow` — mixing them across a pair renders a duration in the thousands of hours instead of erroring. The three fixtures also reference each other by id, and `src/hooks/__tests__/mock-fixture-consistency.test.js` (in `test:src`, so CI-gated) pins both — an impossible fixture fails the build instead of surfacing as a wrong screen you debug as a product bug.
>
> **Cookie banner in the way? Click "Essential Only", NOT "Accept All" (#998).** Both dismiss it, but Accept loads gtag.js against the single production GA4 property (`.env` carries the real `VITE_GA4_ID`), so a dashboard screen check lands in the growth numbers as a real session. Without `'granted'`, neither the SPA nor an Edge SSR page loads gtag.js (#2070). The e2e suite is blocked either way — see [docs/reference/ga4-events.md](docs/reference/ga4-events.md#keeping-local-runs-out-of-the-production-property-998).

## Branch Strategy (GitHub Flow)

```
main (always deployable — protected branch, no direct push)
  └── fix/123-mobile-padding      ← per-issue feature branch
  └── feat/456-new-service
  └── refactor/789-polling
```

### Rules
- **main**: PR merge only (no force push, no deletion)
- **Branch naming**: `{type}/{issue#}-{description}` (e.g., `fix/123-mobile-padding`)
  - type: `fix`, `feat`, `refactor`, `docs`, `chore`, `test`
- **Merge method**: squash merge (clean per-PR history)
- **Deploy**: Vercel and the Workers (CI, `deploy-workers.yml`, #2107) auto-deploy on main merge
- **Vercel Preview**: auto-generated preview URL on PR creation — use for mobile/desktop verification

### Branch workflow
```bash
# 1. Start work
git checkout main && git pull
git checkout -b fix/123-description

# 2. Code + commit (multiple commits OK — will be squash merged)
git add ... && git commit

# 3. Create PR
git push -u origin fix/123-description
gh pr create --title "fix: description (#123)" --body "..."

# 4. Verify Vercel Preview → merge
gh pr merge --squash --delete-branch
```

### Parallel sessions (git worktrees)

To run multiple AI-agent sessions on this repo at once without file/git/port collisions, use
git worktrees — `claude --worktree <name>` (or `git worktree add`). **Before starting issue work,
run `git worktree list`**: a worktree or main-repo branch you didn't create means a concurrent
session is active → branch in a NEW worktree, never in-place on the shared main repo (a concurrent
session can `git checkout` it out from under you, dragging its uncommitted WIP into your diff). **Launched from the VS Code
extension button** (no `--worktree` flag)? Say **"work in a worktree"** right after the session
starts — Claude relocates via the `EnterWorktree` tool (the Desktop app auto-creates one per
session; the extension does not). `.worktreeinclude` copies the gitignored local config it lists
into every Claude-Code-created worktree (`--worktree`/`EnterWorktree` **and** subagent
`isolation: worktree`), matching at any depth (`.dev.vars` → `worker/.dev.vars`) and creating missing
dirs; it is read from the MAIN checkout, so an edit to it only takes effect once merged. Without the
Vercel link `vercel dev --yes` silently creates a throwaway project per worktree. Run
`npm install` per worktree; offset dev-server ports by `+100·N` per slot; **deployment stays
sequential** (single prod Worker/KV). Full workflow + launch-method table + port table:
**[docs/reference/parallel-agents.md](docs/reference/parallel-agents.md)**.

## Development Workflow

> **IMPORTANT**: The full step-by-step runbook (each step's detail, the start-of-work + 5 non-negotiable gates, and
> the cross-issue / refs-not-closes / deferred-reverify / label-exit hygiene) lives in the
> **`ship-issue` skill** (`.claude/skills/ship-issue/`) — **invoke it at the START of issue work and
> BEFORE closing**. This outline is the map; the skill is the runbook. The #415 hooks re-inject the
> gates every turn regardless. Never skip review or tests.

### Per-issue process — outline (full runbook: invoke the `ship-issue` skill)

0. **Review** — invoke `ship-issue`; re-read the issue checklist (`gh issue view N`)
1. **Branch** from main: `git checkout -b {type}/{issue#}-{desc}` — never commit to main; `git status` must show only intended files
2. **Design check** (UI only) — diff against `docs/AIWatch_화면디자인_초안_v2.html`; list every difference first
3. **Code**
3.5. **Local verify** — start the right dev server (see "Local verification by page type"); get the USER's **in-browser confirmation** (curl/Playwright/tests do NOT count). Reachability gate: if the change needs a specific state (incident / `down` / error / flag), set up the trigger + verify yourself first, revert it before commit. **STOP and wait.**
4. **Build + test** by scope — frontend: `npm run build` + `npm run test:src` + `npm test`; worker: `npx wrangler deploy --config worker/wrangler.toml --dry-run` + `npm run test:worker` + `npm run typecheck:worker` (the dry-run uses esbuild — it does **not** type-check, so this full-`tsc` gate (#533 Phase 4) is what catches a missing import like #532 OR any other type error; prod source is checked workers-types-ONLY so a `process`/`node:fs` use that would crash the no-`nodejs_compat` runtime also fails). New worker/util logic → exported fn + unit test; **every bug fix → a test that catches it**
5. **PR review** before commit — `review-findings-only` (#1412)
6. **Fix → re-test → re-review, auto-loop** until 0 Critical/Important (Suggestions-only = converged). Gate each finding on whether it arrived with a reproduction or failing check. That rule and what to carry into each review prompt are in `ship-issue` steps 5-6 (#1097/#1124/#1245)
7. **Docs update** — CLAUDE.md (lean, **~40k-char guideline**; detail → `docs/reference/`), the relevant `docs/reference/*`, README(.ko), `CONTRIBUTING.md`, `index.html` SEO, `aiwatch-reports/`
8. **Commit + PR** (only after the user confirms) — footer required; `closes #N` only when every item is done **and verified** (time/prod-gated verification = remaining → `refs`); also reconcile OTHER open issues this change closes / supersedes / invalidates
9. **Verify Vercel Preview** (frontend)
10. **Merge** `gh pr merge --squash --delete-branch` — the merge deploys the Workers from CI (`deploy-workers.yml`, #2107); check that run went green
11. **Verify checklist** against code before closing; periodically re-verify `deferred`/`tracking` issues (later work may have completed one)
12. **Close** only after verification; deferred items → keep open with a label carrying a **written exit condition**. Only an undatable event left: `ship-issue` step 12. A production-data check needed after a delay → add a `- [ ] **verify-after YYYY-MM-DD** — what to check + where` line under a `## Production-gated verification` heading at the body bottom; the daily `verify-reminders` Action (#541) pings the operator Discord when due, and scans **both this repo and `aiwatch-reports`**. Machine-checkable? Add an indented Tier-A `assert:` clause (#873) and the job auto-verifies instead of pinging (ticking + commenting + dropping `verify-blocked`; it closes only once EVERY box is ticked) — validate it the moment you add it: `node scripts/verify-assertions.mjs --issue N` (dry-run is the DEFAULT; `--apply` is what mutates — there is no `--dry-run` flag). GA4/CTR/behavioral checks are NOT assertable; leave those as a human ping — but a human ping still has to name what it will READ: add an indented `durable:` sub-line naming an artifact that outlives the date, or the job labels **`verify-undecidable`** (#1206). The same job labels **`body-drift`** on a `verify-blocked` issue whose shipped boxes were never synced (sync at MERGE, step 10 — this is only the backstop), and reminder lines inside a **blockquote are skipped** (#966), so a retrospective `> **Status:**` note may quote a `verify-after` token safely — but **never quote an unchecked `- [ ]` box**: it will never fire, and the only signal is a runtime warn nobody reads.

> Grammar (`assert:` + `durable:`), the allowlist, fail-open semantics, the label lifecycle, the `verify-overdue` self-healing rules and the 30-day escalation: **[docs/reference/verify-assertions.md](docs/reference/verify-assertions.md)**.

> Never close an issue immediately after merging. Verify each checklist item against the code first; deferred → keep open with a labeled exit condition (bar the undated-event rule).

### Debugging rules
- Before writing any fix, read all relevant code and identify the root cause
- Propose ONE fix approach with reasoning — do not shotgun multiple approaches
- Wait for user confirmation before implementing the fix

### Workflow-gate hooks (#415/#657)

Written rules are passive context — loaded once per session, dropped by compaction — so they get only
probabilistic compliance. `.claude/settings.json` wires these hooks (`.claude/hooks/`) that fire at
the decision moment instead:

| Hook | Event | Enforces |
|---|---|---|
| `workflow-gates-reminder.sh` | UserPromptSubmit | Re-injects the non-negotiable gates **every turn** (incl. gate 0 = invoke `ship-issue` first). Soft. |
| `git-mutation-gate.sh` | PreToolUse/Bash | Warns before `git commit`/`push`/`gh pr create`/`merge` — step-3.5, `--no-verify`, docs-drift, methodology-drift (#937), truncated ids (#1053). Soft. |
| `stop-nag-gate.sh` | Stop | Blocks a closing "shall I proceed / 진행할까요?" and re-prompts. |
| `evidence-line-gate.mjs` | Stop | A proposal / decision / remaining-work list with no `근거:` line gets one re-prompt (gate 5); so does a `운영 데이터`/`공식 기록` line admitting an unchecked part, or a cued `미확인` line (#2080); so do stacked `근거:` lines, per `STACKED_MIN_PROSE` (#2102). Soft. |
| `service-add-gate.mjs` | PreToolUse/Edit\|Write\|MultiEdit | **HARD** — DENIES a new `id:` in `worker/src/services.ts` unless the branch's issue carries a Step-0 block the gate accepts (#1974). |
| `tooling-trigger.sh` | PreToolUse/Edit\|Write\|MultiEdit | Reminds, by file path, to fetch the live upstream (parsers) / current docs (SDK, bindings) / modern-web-guidance (UI). Soft. |
| `korean-copy-trigger.sh` | PreToolUse/Edit\|Write\|MultiEdit | On a Korean-copy file (ko.js / methodology·intro templates / LegalContent·AnalysisModal), reminds to run `lint:korean` + re-read the whole card (#1094/#1097). Soft. |
| `memory-dup-hint.mjs` | PreToolUse/Edit\|Write\|MultiEdit | New memory page → dupes. Soft. |
| `public-issue-figures-trigger.sh` | PreToolUse/Bash | This repo is PUBLIC: absolute adoption numbers (subscriber/browser/install counts, and any value that divides into one) belong in the private `aiwatch-wiki` bundle — a public issue carries the verdict, field name or ratio only (#1354). Fires on the command name, never on the text. Soft. |
| **`step35-verify-gate.mjs`** | PreToolUse/Bash + Edit\|Write\|MultiEdit | **HARD** — DENIES a UI/Edge `git commit` with no transcript-confirmed user verification, denies `--no-verify`, denies unauthorized Edit/Write self-edits to `.claude/hooks/**` + `.claude/settings*.json` (Bash writes unchecked). Fail-closed. The COMMIT deny's override is a user turn saying `검증 생략하고 커밋`; a self-edit deny needs stated intent toward the gate instead (`훅 작업`), which that path checks separately. |
| **`repro-gate.mjs`** | PreToolUse/Bash | **HARD** — denies a `gh issue create\|edit\|comment` that `unverifiedIds` reports on; see workflow-hooks.md (#2102). |
| `repro-run-reminder.mjs` | PreToolUse/Edit\|Write\|MultiEdit | Soft; see workflow-hooks.md (#2102). |
| `review-loop-gate.mjs` | PreToolUse/Task\|Agent | **Telemetry, not a gate** (#1150) — records each review spawn's round (or none) and **branch** (#1245). Never blocks; read in `hook-audit`'s `🔁` section. Enforcing convergence stays `ship-issue` steps 5-6 — why, in workflow-hooks.md. |

Every fire is logged to `.claude/hook-audit.jsonl` (gitignored); `npm run hook-audit` summarizes.
The effectiveness signal is the **`Violations intercepted`** tally (`block` / `deny` except `fail-closed` / `no_verify=1`),
NOT raw `warn`/`inject` counts — those are preventive telemetry that scale with workload. For the hard
gate the key signal is the **false-positive rate** (a `commit:override` pass, and `fail-closed` health),
and the response to a rising rate is to TUNE `CONFIRM_RE` or soften to a warn, never to harden further.

> Per-hook behaviour, the #415/#657 rationale, the audit-note vocabulary, the monitoring guidance and
> the known blind spots are in **[docs/reference/workflow-hooks.md](docs/reference/workflow-hooks.md)**.
> New `.claude/settings.json` only takes effect after `/hooks` is opened once or a restart.

### Adding a new service (checklist)

When adding a new monitored service, files across worker, frontend, docs, SEO meta, landing page, Is-X-Down, **the `/methodology` page** (service count + category breakdown + probe count, lockstep-tested), the reports site, and assets must all update together (service count + sync invariants). Follow the full checklist in **[docs/reference/adding-a-service.md](docs/reference/adding-a-service.md)** — do not skip steps. **Start with the Step-0 data-richness audit** (#601/#680): fetch the candidate's status source and confirm it carries official uptime + incident history (+ ideally a probeable endpoint) BEFORE coding — gcloud-`incidents.json`-only sources (e.g. Veo/Imagen) are thin (no uptime, ~0 incidents → bedrock-like empty card) and usually not worth adding.

## Architecture

**AIWatch** is a React SPA that monitors 56 AI services in real time:
- **40 API services**: Claude, OpenAI, Gemini, Mistral, Cohere, Groq, Together, Fireworks, Cerebras, Perplexity, HuggingFace, Replicate, fal.ai, ElevenLabs, AssemblyAI, Deepgram, Fish Audio, Speechmatics, SpaceXSI, DeepSeek, Kimi, OpenRouter, Kilo AI Gateway, Bedrock, Azure OpenAI, Pinecone, turbopuffer, Stability AI, Black Forest Labs (FLUX), Voyage AI, Jina AI, Modal, Twelve Labs, LangChain (LangSmith), Helicone, Langfuse, Runway, Luma (Dream Machine), Tavily, Firecrawl
- **6 AI apps**: claude.ai, ChatGPT, DeepSeek App, Grok, Kimi App, Grok Bot
- **7 coding agents**: Claude Code, Codex, Grok Build (Cursor), GitHub Copilot, Windsurf, Junie, Kimi Code
- **3 AI app builders**: Lovable, v0, AI Studio

### Tech Stack
- **React 19 + Vite 8**
- **TailwindCSS v4** — utility classes + CSS custom properties for design tokens (see below)
- **Cloudflare Workers** — status polling proxy with KV cache
- **Cloudflare Workers AI** — Gemma 4 26B incident analysis (primary, via `[ai]` binding)
- **Cloudflare KV** — daily uptime counters, status cache, history archival

### KV Key Schema (STATUS_CACHE namespace)

The full KV reference (40+ keys: pattern, value, TTL, writes/day, purpose) and the monthly write budget live in **[docs/reference/kv-schema.md](docs/reference/kv-schema.md)**. Read it before adding or changing any KV key.

### Directory Layout

> Path → one-line purpose. **The annotations (why each module exists, its behaviours, the #-issues
> that shaped it) live in [docs/reference/directory-map.md](docs/reference/directory-map.md)** — read
> that before changing a module. Adding a module → add a line here AND its annotation there.

```
api/                 # Vercel Edge Functions (SSR pages + proxies). `_`-prefixed dirs = helpers, not Functions (#867)
  intro.ts           # Landing page (/intro); ?banner=<key> announcement slot
  is-down.ts         # "Is X Down?" SEO pages (54 services; excl. bedrock/azureopenai)
  reports.ts         # /reports/* proxy → aiwatch-reports Jekyll site (#264)
  methodology.ts     # Public "How AIWatch Works" page (/methodology, #673)
  plugin.ts          # Claude Code plugin landing (/plugin, #920)
  plugin-privacy.ts  # Plugin privacy policy — the marketplace policy URL (#920)
  extension-privacy.ts # Chrome-extension privacy policy — the Web Store policy URL (#837)
  badges.ts          # "AI Status Badges" gallery (/badges, #805)
  sitemap.ts         # /sitemap.xml — per-page lastmod from incident activity (#887)
  confirm.ts slack-alerts.ts  # Alert opt-in pages: Discord confirm (#486), Slack install result + manage (#1581)
  csp-report.ts      # CSP violation sink (#482)
  _is-down/ _intro/ _methodology/ _plugin/ _badges/ _sitemap/ _shared/   # SSR templates + shared helpers (incl. _is-down/upstream-note.ts — the #1053 card's per-service claim)
src/                 # React 19 SPA (Vite, no router — hash routing in App.jsx)
  components/        # StatusPill, SkeletonUI, EmptyState, Modal, Sidebar, Topbar, CookieBanner, AnalysisModal
  pages/             # Overview, Latency, Incidents, Uptime, ServiceDetails, Settings, Ranking, Statusline
  hooks/             # usePolling, useTheme, useLang, useSettings, useGitHubStars, useModalDialog
  utils/             # analytics, calendar, time, pageContext, constants, hashRoute, webhookSubscription, liveIncident (#1104 — the one "is this service still carrying a live incident?" rule the SPA's resolved-claims share), reportGuard (#1369 — one crowd report per service per UTC day; the Edge is-down page carries the same rule as inline source), referenceIncidents (#1669), affectedServices (#1959), reportNotice (#2224)
  locales/           # ko.js, en.js — flat key→string maps
  sw/                # PWA service worker → /sw.js (#1386); policy.js = cache decisions
worker/src/          # Cloudflare Worker: status polling, KV cache, cron, alerts, AI analysis
  index.ts           # Entry: CORS, routing, /api/*, /badge, /feed, Cron scheduled handler
  services.ts        # Service configs + fetch orchestrator + status determination
  types.ts utils.ts  # Shared types (ServiceStatus, Incident) + shared utils (formatDuration, fetchWithTimeout, sanitize)
  status-verdict.ts  # The one raw-status → affected/healthy/unreadable mapping (#1233) — `unknown` is neither an outage nor an all-clear
  score.ts           # AIWatch Score (Uptime 40 / Incidents 25 / Recovery 15 / Responsiveness 20)
  alerts.ts alerted-gone.ts # Incident + status-edge alert detection, holds, merges, tweet/reply drafts
  alert-enrich.ts    # AI section edited into an operator alert sent without it (#1152)
  ai-analysis.ts     # Hybrid incident analysis — Gemma 4 26B primary, Claude Sonnet fallback
  anthropic.ts       # Anthropic Messages REST call — model id, request body, retry + status classification (#955)
  incident-history.ts # Durable resolved-incident corpus → prediction accuracy + RAG (#827)
  status-refresh.ts  # StatusRefresher DO decisions (#1910)
  recovery-mark.ts   # The shared "incident resolved" step both cron paths call — recovered: marker + analysis resolvedAt stamp (#1003)
  prediction-snapshot.ts recovery-baseline.ts recovery-baseline-text.ts prediction-accuracy.ts analysis-reads.ts # Per-analysis input snapshots + monthly ledger (#1695); past recovery times (#1697); predicted vs actual, which analyses are read (#1772)
  archive-patch.ts   # #1295 — corrects a FROZEN monthly archive with the builder's own functions (no mirror); refuses a service whose stored figures do not reproduce
  rss.ts             # Incident RSS feeds (/feed.xml, /feed/:slug) + Slack-poller behaviours
  fallback.ts status-view.ts # Fallback recommendation (tiered, Score-ranked); is-down view (#1831)
  service-groups.ts  # Fine service taxonomy (llm/voice/inference/…) → /api/v1/status `group` (mirror of frontend SERVICE_CATEGORIES, sync-tested) (#1068)
  upstream-link.ts   # Cross-provider upstream link (#1053) — a dependent's own incident names a provider that is itself down
  upstream-feed.ts   # Non-carded upstream feeds (#1072) — GitHub platform status read ONLY by upstream-link; no card/Score/uptime
  shared-upstream.ts # Third party named by 2+ providers' live incidents (#1991) — Overview + is-down "likely shared cause" line
  incident-text.ts incident-presence.ts # Incident primitives: can it be a CAUSE + its text (#1053); still on the page? (#1698)
  withdrawn.ts       # Provider-DELETED incident tombstones (#1106)
  withdrawal-log.ts  # Durable record that a withdrawal happened + whether its notice went out (#1106 Part 5)
  discord-send-log.ts # One KV key per operator Discord embed
  uptime-showcase.ts # Atlassian's lazy uptime endpoint (#1389)
  cron-heartbeat.ts  # Cron watchdog (#1501)
  local-outbound.ts  # Local worker sends no operator alerts (#2058)
  uptime-liveness.ts late-resolution.ts reissued-duplicates.ts # Alerts: uptime stopped publishing (#1389/#957); archive row left open (#1797); re-issued id banked twice (#1938)
  suppression.ts     # Operator incident-suppression layer (#904)
  overrides.ts       # Operator incident duration-override layer (#1019) — pins a paperwork-inflated duration, keeps the incident
  duration-audit.ts  # Daily read-only audit of approved duration overrides against the public monthly/live responses (#2176)
  probe.ts probe-archival.ts degradation-count.ts # Direct RTT probing (42 targets) + daily archival + degradation count
  daily-summary.ts weekly-briefing.ts monthly-archive.ts monthly-narrative.ts  # Discord reports + archives
  api-traffic.ts outage-audience.ts history-click.ts slack-cta-click.ts report-click.ts x-reply-mark.ts referral.ts vitals.ts mistral-feed-observation.ts mistral-public-api.ts status-fetch-run.ts drop-log.ts csp-violation.ts # WAE/KV instrumentation
  mistral-email.ts   # email() handler — Mistral notification mail triggers a scrape (#1510)
  kv-read-census.ts  # KV READ attribution (#1224) — every read bucketed by key
  stage-watchdog.ts stage-stall-log.ts # Stalled /api/status/cached stage: log+WAE (#1531/#1934)
  growth-series.ts   # Durable daily series of the consent-free growth counters (#986)
  reddit.ts security-monitor.ts changelog.ts provider-changes.ts platform-monitor.ts infra-status.ts rum.ts  # External monitoring
  last-good-copy.ts last-good-copy-path.ts # is-down fallback copy in Vercel Blob (#1531)
  alert-feed.ts ext-claude.ts sitemap-feed.ts latest-report.ts indexnow.ts badge.ts og.ts og-render.ts slack.ts slack-message.ts  # Feeds, projections, SEO, images, Slack
  parsers/           # one module per status-page platform — `ls` it, or directory-map.md for what each does
extension/           # Claude-only Chrome extension (MV3, #837) — consumes ?src=ext-claude only
mistral-reader/      # Mistral page reader, Browser Run (#1851)
plugin/aiwatch/      # Claude Code plugin (#920) — outage monitor + /aiwatch command
.claude-plugin/      # marketplace.json — AIWatch's OWN plugin catalog (`aiwatch-dev`); makes plugin/aiwatch/ installable with no third-party review (#920)
scripts/             # Build/CI/ops scripts (verify-reminders, lint-okf-bundle, check-vercel-function-count, …)
docs/reference/      # OKF knowledge bundle — read index.md first
```
### Design System
All colors are CSS custom properties in `src/index.css`. **Never hardcode hex** — use tokens:

| Token | Purpose |
|---|---|
| `--bg0…--bg4` | Surface backgrounds |
| `--bg-selected` | Selected tab |
| `--on-accent / --on-yellow` | Text on a fill / on yellow |
| `--green / --amber / --red` | Operational / Degraded / Down |
| `--yellow / --yellow-text` | Partial, fair: fill / text |
| `--purple` | AI Analysis accent |
| `--blue / --teal` | Informational |
| `--text0…--text2` | Primary → muted text |
| `--border / --border-hi` | Subtle / prominent borders |

Theme: `data-theme="light"` on `<html>` remaps tokens. Default: dark.

**Never set margin/padding on `*` outside a `@layer`**: unlayered rules outrank every Tailwind utility, so such a reset zeroed them all (#978, #980). Pinned by `src/__tests__/css-layering.test.js`.

### i18n
`src/locales/ko.js` and `en.js` export flat `{ 'dot.key': 'string' }` maps (default exports).

### GA4 Analytics Events

All events use `trackEvent()` from `src/utils/analytics.js`; GA4 activates only on cookie consent (`aiwatch-cookie-consent` localStorage key, shared across SPA / Edge SSR / Jekyll). The cross-surface consent flow (#352), the full event catalog (parameters · location · purpose), and the reports-site events are in **[docs/reference/ga4-events.md](docs/reference/ga4-events.md)**. Read it before adding/changing analytics events or touching consent logic. **#888** — the extension install CTA (a QUIET standalone strip below the is-down answer — NOT a 5th button in the crowded alert block, per CRO evidence — + a landing badge row under the cta-box) is **URL-gated** via `api/_shared/extension-cta.ts` `EXTENSION_STORES` (one link per non-empty store URL — Chrome Web Store + Firefox Add-ons, #1773; all empty = CTA hidden everywhere). On is-down it's ALSO Claude-surface-gated (`isClaudeSurface` — claude/claudeai/claudecode only, since the extension is Claude-only). Fires `install_extension` via the delegated `[data-ga]` listener; pure `renderExtInstallCta` + `isClaudeSurface` unit-tested.

**#998 — there is ONE GA4 property (`G-D4ZWVHQ7JK`) and no dev/staging one**, so local runs report into the numbers we measure growth with. **During a local/MCP screen check, click "Essential Only" — never "Accept All"** (any non-null `aiwatch-cookie-consent` dismisses the banner; only `'granted'` loads gtag.js). E2E is handled structurally: every spec imports `test` from **`tests/fixtures.js`**, whose `context` fixture aborts all `google-analytics.com`/`analytics.google.com` requests — `googletagmanager.com` stays reachable on purpose (static script, no measurement, and consent.spec needs the `_ga` cookie gtag.js writes). Proven at runtime by `tests/ga-block.spec.js` in the always-run `desktop` project (a bare `fetch` at a collect endpoint must not complete) — CI is the wrong place to trust here, since `.env` is gitignored so `VITE_GA4_ID` is EMPTY in CI: the pollution was always a **local**-run and Edge-surface problem, and a broken block would otherwise stay green. Escapes are CI-gated by `scripts/check-e2e-ga-guard.mjs`. The SPA and the Edge SSR pages load gtag.js only on `'granted'` (#2070); the block stays at the network layer because `consent.spec` grants consent on purpose. Rationale: [docs/reference/ga4-events.md](docs/reference/ga4-events.md).

### Service Status Determination
Per-service status is resolved in `worker/src/services.ts` with a layered priority chain (multi-component worst-of → component match → overall-indicator fallback → `incidentExclude` bypass → component-status filter → fetch-failure cross-validation). The full ordered rules and their #-issue rationale are in **[docs/reference/status-determination.md](docs/reference/status-determination.md)** — read it before changing status resolution.

### Status Data Flow
Browser (60s polling) → `/api/status/cached` (stale → `StatusRefresher` DO: parallel 56-service fetch, KV write) → React state. Cron (`*/5`) handles probing, incident detection + Discord alerts, AI analysis, daily/monthly aggregation, changelog/security/weekly briefing. Full flow (cron, Web Vitals) **[docs/reference/data-flow.md](docs/reference/data-flow.md)**.

### SPA Navigation
Hash-based routing in `App.jsx` — `#claude` for service details, `#latency` for pages. `PageContext` shares current page state.

### Key Product Constraints

> Headlines only. **The detail each of these accumulated lives in
> [docs/reference/product-constraints.md](docs/reference/product-constraints.md)** — read the relevant
> block before changing AI analysis, fallback gating, deploy/cron behaviour, CSP, the PWA service
> worker, or any Edge SSR surface.

- **Mobile breakpoint 768px** — sidebar hidden (overlay on hamburger), cards go 1-column.
- **Phase 3 AI Analysis (Beta)** — hybrid Gemma 4 26B (Workers AI, primary) + Claude Sonnet (AI Gateway, fallback); per-incident `ai:analysis:{svcId}:{incId}` KV, TTL refresh, re-analysis, dedup, ongoing-past-estimate wording. `ANTHROPIC_API_KEY` secret required for the Sonnet fallback.
- **Contextual + grouped fallback** — the modal/Overview gate on service status, the is-down card + Discord gate on `needsFallback` (#454). A capability-ROUTED outage (#1062) is the ONE path allowed to cross the category filter (#1119). Tier priority + `EXCLUDE_FALLBACK` membership: [docs/reference/fallback-tiers.md](docs/reference/fallback-tiers.md).
- **Uptime is COMPUTED by AIWatch, not copied** (#1006) — from the provider's own published records, over a trailing 30-day window on the **Official** path. Which parser serves which source is not listed here — `grep -n uptimeSource worker/src/services.ts`. Weights per `/methodology`: full outage 1.0, partial/degraded 0.3, announced maintenance excluded. **Neither the weighting nor the window is uniform across sources (#1110) — never write that they are.** `platform_avg` (Better Stack) measures each resource only over its own monitored days; `parseInstatusNextUptime` lets a provider-published `customImpactPercentage` win; and `uptimeWindowDays` — the short-history disclosure — is emitted on SOME paths only, so a service on one of the others publishes a short history silently (`grep -n uptimeWindowDays worker/src/services.ts`). Per-source detail: [status-determination.md](docs/reference/status-determination.md). incident.io's published `component_uptimes[].uptime` aggregate is NOT a 30-day figure and differs in definition page to page (LangSmith's tracked ~90d and ranked it `fair` on 60-day-old outages; OpenAI's excludes degraded/partial), so copying it made the ranking compare incomparable numbers. Our figure can therefore differ from the % on a provider's own page — by design, and disclosed.
- **No-official-uptime services** — AIWatch invents **no** uptime value (#713); Score rescales onto available components, `low` confidence withholds the score entirely. Coverage gate (#802) holds a <30-day service out of rankings. **#1186** — the rescale itself IS a mathematical imputation: dropping uptime and computing `(I+R+P)/60×100` is algebraically identical to keeping uptime in a full `/100` sum at the fixed ratio `40/60` of the other three components, so a `medium`-confidence score (probed, no official uptime) is not on the same scale as a `high` one. `Ranking.jsx`/`status-view.ts` therefore rank `medium` in a table/tier separate from `high` — never merged into one shared rank sequence (`splitByConfidence` in `serviceReliability.js`).
- **Worker deploy rules** — dev via `npx wrangler dev --config worker/wrangler.toml --port 8788`; deploys run from CI on merge (#2107); manual fallback only via `npm run deploy:worker` from merged main (never bare `wrangler deploy` — it deploys the SPA). Verify the output says `Uploaded aiwatch-worker`.
- **Cron `*/5`** — incident detection + Discord alerts (KV ID dedup), AI analysis inline (cancellable 15s budget), holds, cache refresh on a status edge (#488). Alert paths: [docs/reference/discord-alert-paths.md](docs/reference/discord-alert-paths.md).
- **Frontend deployment** — Vercel, `ai-watch.dev`; `git push origin main` auto-deploys. `npm run build` is local only. `api/` files count against the Hobby **12-Serverless-Function cap** unless edge-runtime or `_`-prefixed (#862/#867; CI guard `check-vercel-function-count`).
- **CSP (#482)** — enforced on the SPA (`vercel.json`, hash-locked) and per-response on every Edge SSR page (nonce for no-store surfaces, content-hash for cached is-down). Policy + rationale: [docs/reference/reference-csp.md](docs/reference/reference-csp.md).
- **PWA** — `public/manifest.json` + `src/sw/` → `/sw.js` (#1386); navigations **network-first**, assets cache-first (#1880). `/sw.js` embeds the asset version, so deploys re-install it (#1889); registered in prod only (#432).
- **Edge SSR surfaces** — is-down (SEO, `?e=`/`?i=` social-card pinning), intro, methodology, plugin, plugin-privacy, badges, reports proxy.
