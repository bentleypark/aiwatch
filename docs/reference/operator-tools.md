---
type: runbook
title: "Operator Tools — `POST /api/admin/analyze` (#299)"
description: "Operator runbook for POST /api/admin/analyze — force a Sonnet re-analysis on an active incident; secret setup, flags, request/response, failure codes, security posture."
tags: [worker, operator, admin]
---

# Operator Tools — `POST /api/admin/analyze` (#299)

Force a Sonnet analysis on a specific active incident when the cron's default (Gemma-first) produced low-signal output. Motivated by the 2026-04-20 ChatGPT outage where Gemma called a systemic infra failure a "service availability issue". Before this endpoint the override required hand-editing a local Node script + `wrangler kv key put --remote`.

```bash
# One-time secret setup (do NOT commit the value anywhere)
npx wrangler secret put ADMIN_API_KEY --config worker/wrangler.toml

# During an outage — helper script parses CLI args, handles UA / error hints,
# and avoids the shell-quoting pitfalls of raw curl.
export ADMIN_API_KEY=...  # paste locally from 1Password / keychain
node scripts/admin-analyze.mjs chatgpt 01KPNN2V2SMP3TAN3MCJK87W50
# Optional flags:
#   --model gemma         (default: sonnet — manual trigger implies escalation)
#   --sticky false        (default: true — prevents cron from re-analyzing with Gemma)
# See scripts/admin-analyze.mjs header for full usage + error-code hints.

# Or raw curl (same endpoint — use --data @file to avoid zsh brace-expansion issues):
# curl -X POST https://aiwatch-worker.p2c2kbf.workers.dev/api/admin/analyze \
#   -H "X-Admin-Key: $ADMIN_API_KEY" -H "Content-Type: application/json" \
#   --data '{"svcId":"chatgpt","incidentId":"01KPNN2V2SMP3TAN3MCJK87W50"}'
```

**Request body** (JSON): `svcId` (required), `incidentId` (required, must be an active incident present in `services:latest`), `model` (`'sonnet' | 'gemma'`, default `'sonnet'`), `sticky` (default `true` — cron skips re-analysis until the incident resolves).

**Response**: `{ ok: true, wrote, ttl, analysis }` on 200. Failure modes: 401 `unauthorized` (missing/wrong `X-Admin-Key` — never leaks whether the secret is even configured), 400 (malformed body), 404 (IDs don't match an active incident — scope guard against arbitrary KV writes), 429 (1-req-per-60s-per-incident rate limit via `admin:ratelimit:{hash}`), 502 (upstream model failure or unparseable response), 503 (`ANTHROPIC_API_KEY` not configured).

**#955 — a 502 now says WHY.** The operator reaches for this endpoint precisely when the automated path is broken, so a bare `"analysis returned null"` was the worst possible answer: it's the same ambiguity that let a retired model id 404 for weeks. The 502 body now carries `kind` (`permanent` / `transient` / `aborted` / `unknown`) and, on the `model=sonnet` path, the upstream `status` + a 300-char `detail` from the Anthropic error body — so a retired-model 404 (`kind: "permanent"`, fix the model id) is immediately distinguishable from a 529 overload (`kind: "transient"`, just retry). A failed manual analysis is also booked into `ai:usage` now (it used to increment the counter only on success, under-reporting exactly the failures the counter exists to surface).

**Security posture**: the endpoint accepts only IDs that match an active incident in `services:latest`, so a leaked secret can't be used to write arbitrary `ai:analysis:*` keys. Per-incident rate limit bounds damage to ~1 Sonnet call per incident per minute ≈ $0.01-level cost. Rotate `ADMIN_API_KEY` independently of `ANTHROPIC_API_KEY` if ever suspected compromised. Never paste the secret value into issues, PR bodies, or commit messages — only the variable name `$ADMIN_API_KEY` should appear in docs.

---

# Operator Tools — `GET/POST /api/admin/suppress` (#904)

Hide a **correctly-attributed** incident from the live list, the Score, the monthly accumulator, and
rebuilt archives — **no deploy, reversible**. This is for the recurring "an incident surfaced, then for
some (policy/operational) reason must be un-exposed" case (e.g. OpenAI's FedRAMP "degraded performance",
which is gov-compliance-scoped, not general-API availability). It is a SEPARATE layer from
`incidentExclude` (which is compile-time **source attribution** — "this belongs to another service");
suppression says "this IS ours but hide it". See [status-determination.md](status-determination.md).
Whether a row that may not be an incident at all is suppressed is decided in the `write-monthly-report`
skill, step 1.3.

Two entry scopes:
- **`incident`** — hide ONE specific incident by id (ad-hoc one-off). `{ scope:'incident', incId }`. With `svcId` (`--svc`) it is hidden on that service only, for an incident two cards read from one page (#1814). Add and remove name the same `svcId`.
- **`service-pattern`** — hide any incident on a service whose title contains `match` (recurring surface;
  a runtime-editable `incidentExclude`). `{ scope:'service-pattern', svcId, match }`.

```bash
# List current suppressions
ADMIN_API_KEY=... node scripts/suppress-incident.mjs list

# FedRAMP first use — recurring surface, so a service-pattern (covers all future FedRAMP incidents):
ADMIN_API_KEY=... node scripts/suppress-incident.mjs add --scope service-pattern \
  --svc openai --match fedramp --reason "gov-compliance scope, not general-API availability"

# Hide one specific incident by id:
ADMIN_API_KEY=... node scripts/suppress-incident.mjs add --scope incident --incId 01ABC... --reason "..."

# Un-hide (restore) — same flags as the matching add:
ADMIN_API_KEY=... node scripts/suppress-incident.mjs remove --scope service-pattern --svc openai --match fedramp
```

**A `200` does not prove the entry is stored (#1740).** The endpoint reads the whole list, changes it
and writes it back, and a KV read can miss a write made seconds earlier ([how KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/); seen 2026-10-19, #1731), so two writes close together
can drop one while both answer `200 changed:true`. After `add`/`remove` the CLI therefore waits 130s and
re-sends the same request, up to 3 times, until the endpoint answers `changed:false` (`check n/3: confirmed`,
exit 0); otherwise it exits 1 with `NOT CONFIRMED` — run `list` and re-run the same command. Runs of
the CLI on one machine take turns per endpoint (a lock file in the system temp directory, released on exit
and on Ctrl-C; a lock naming a process that is no longer running stops the run with exit 2 and the
file's path, to delete by hand), so with the confirm on each run confirms before the next
one reads the list. Runs on different machines at the same time do not wait for each other: they can still lose an
entry and exit 0, or undo each other's change to the same entry.
`--confirm off` skips this. A raw `curl` POST gets no such check: re-send it after 130s and look for
`changed:false`.

**Where it applies** (all read the single `incident:suppressions` KV key): (1) `fetchAllServices` return —
covers the live `/api/status` list, `scoreFor`, the go-forward `accumulateMonthlyIncidents`, and the
`services:latest` cache in one shot; (2) `buildMonthlyArchive` **build-time** — a month archived after
the suppression excludes it, **without deleting the accumulator KV**. The badge
is unaffected (suppression runs after status determination — it only removes the incident from the LIST +
Score inputs).

**The daily summary reports a PREVIOUS month that is short or missing (#1355)** — only the previous
month, so an unrepaired archive stops being mentioned at the next month rollover.

**A rebuild does not reliably repair a SHORT month — check before running one.** `buildMonthlyArchive`
re-reads the same `history:{date}` keys that were absent, and the #1260 guard refuses only a result that
went *down*, so an equal-and-still-short rebuild is accepted and written — after re-snapshotting
score/uptime from CURRENT data into that past month. Rebuild when the lost day is genuinely readable
again; otherwise record the gap and leave the archive alone. For a month never written at all, rebuild
IS the remedy (while `incidents:monthly` still exists, 60d).

**After adding a suppression for a month already archived**, apply it to that archive with
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --apply-suppressions` (#1735). It reads the
current `incident:suppressions`, drops the rows it hides, recomputes only the services that lost a row with the
archive's own functions (refusing the whole run if any such service's stored figures do not reproduce), and prints the commands to apply
it — it never writes KV. A service whose stored figures predate a change to the aggregation code can be patched anyway with `--accept-drift <id>` (#1731); the drift is printed per service. (The CURRENT month's 90-day view + weekly briefing filter the raw accumulator live — no
patch needed there.) **Do not rebuild for this:** a rebuild re-snapshots every service in the month from today's
data — on 2026-10-19 one did it to 37 / 38 scores and reverted #1580's patched uptimes — so a rebuild over a
stored month now answers `409` unless the body carries `resnapshot: true`. The run is refused as a whole when
another service in that month also has suppressed rows whose stored figures do not reproduce; to patch only the
row you suppressed, add a remove-only `ROW_REPLACEMENTS` entry and run `--correction` (as
`2026-07-openrouter-retraction` does).

**To compare a month archived before #1505 with one after it**, run
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --recount-downtime` (aiwatch-reports#161). It
recounts each service's downtime and average recovery from the stored `incidentList` with today's
`aggregateIncidentDurations` and suppression list, prints each service whose figures change, and writes `downtime-recount-YYYY-MM.json`. It never
writes KV. #1505 changed two rules at once: overlapping incidents count once (#1556), and auto-monitor rows count
as downtime (#1579). A month archived after both reproduces exactly (2026-09: no service changes).

**To correct one service's average recovery in a stored month**, run
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --recompute <id>[,<id>]` (#1793). It recomputes
the named services from their unchanged `incidentList` and refuses when anything other than `avgResolutionMin`
and `countedIncidents` would move. It never writes KV. 2026-08 OpenAI was archived before #1536, so its
month-end row that was still open sat in the divisor (2 / 254) while the published report used 1 / 507.

**When the "archive row still open, resolved upstream" alert fires (#1797)**, add a `ROW_REPLACEMENTS` entry
that removes the row and re-adds the same id with the provider's `startedAt` / `resolvedAt` (when the alert states no
end, from the provider's status history page), then run
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --correction <name>`. Review the printed figure
diff before applying: it can move a published score and grade. The re-added row keeps the removed row's `timeline`; put updates the row never received in the entry's `timeline` (#2033). A service whose stored figures predate a change to the aggregation code is patched with `--accept-drift <id>` here too (#1937). For a service archived without `countedIncidents`, `countedBy: 'row-sum'` on the entry counts by the plain row sum instead, and is refused when the stored figures do not reproduce that way; it keeps the stored Score and is refused when a replaced row has an impact level (#2231). The archive's `narrative` is not touched by the patch.

**To remove republished advisories from a stored month's security section (#1805)**, add a `SECURITY_REMOVALS`
entry (each url with its advisory's own publication date) and run
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --security-correction <name>`. It recomputes
`security` from `security:monthly:{period}` with the builder's own gate and summary, refusing the run if the stored
section does not reproduce or if a listed entry was detected within 7 days of its publication. `security:monthly`
expires 60 days after its last write, so this works only while that key exists. It never writes KV.

**To fill the update timeline of rows archived without one (#2140)**, save each incident's incident.io
detail page (one `.html` per incident, its id in the file name) and run
`npx tsx scripts/patch-archive-derived-dupes.ts --period YYYY-MM --timeline-backfill <id> --source-dir <dir>`.
It writes each named row's `timeline` with the accumulator's `compactTimeline` and nothing else, and refuses the
run if a row is missing, derived or already has a timeline. It never writes KV. After applying it, re-sync the
month's `_data/YYYY-MM.json` in aiwatch-reports (`scripts/fetch-archive.sh YYYY-MM`), or its nightly archive check fails.

### The rebuild refuses when it would hold less than what is stored (#1260)

`archive:monthly:{YYYY-MM}` has no TTL because nothing else holds a month's per-service figures — but every
source the rebuild reads *does* expire: `history:` at 90 days, `incidents:` / `security:` /
`probe-degradation:` at **60**. So a rebuild of an older month can produce an archive that is strictly worse
than the one it replaces, and before #1260 it wrote it and answered `200`.

The endpoint now builds first (the build performs no writes), compares the result against the stored
archive, and answers:

| | when |
|---|---|
| **`503` `retryable:true`** | a read taken BEFORE the build could not be completed. Retry; `force` does not override it. |
| **`500` `retryable:false`** | an operator list is present but unusable. Retrying never clears it — repair the KV value by hand. Both lists are checked to the same depth (#1274, #1318): a value that does not parse, parses to a non-array, or holds rows the normalizer rejects (a quoted `"18"` for `durationMin`, a suppression row with no `scope`) is refused, with `reason` and `droppedRows` in the body. |
| **`409`** | the rebuild measurably holds less than what is stored — `regressed` names what, alongside `prior` and `rebuilt`. Incidents the suppression list accounts for are NOT a loss. |
| **`409`** | the stored archive is unparseable, so the comparison could not be made at all. |
| **`409`** | an archive is already stored and the body does not carry `resnapshot: true` (#1735). Nothing is built or written. |
| **`400`** | the month is not a real calendar month, or has not ENDED yet — the current month included (#1274). |
| **`200`** | otherwise — including a first-ever build of an old month, where nothing is stored and so nothing can be lost. `emptyBuild: true` marks a build that collected no days (`daysCollected: 0`) (#1320). |

**Fields judged by today's state are kept, not emptied (#1504).** Whether `officialUptime` and `components` are written, and the build-day score itself, are decided by today's `services:latest` and `SERVICES` config, so a past month can rebuild to nothing for them. Where the rebuild yields no value for any field the stored group holds, the stored group is kept whole, absences included; `carried` in the `200` response names each one. The groups are `BUILD_DAY_FIELD_GROUPS` in `monthly-archive.ts`; the official uptime and the build-day score are one group, so they are kept or replaced together. Otherwise the rebuilt group replaces the stored one, and incident aggregates always replace.

**A `200` is not evidence that every read succeeded.** The reads the handler takes before the build fail closed and are answered above. Reads taken further in still absorb their own faults, and whether that surfaces depends on the content census: it counts presence, so a fault that removes a whole section registers, while one that only changes per-service VALUES does not. The duration-override read was the live instance of the second kind (#1274) and is now taken up front; the shape is not eliminated.

Widening the census to per-service values was tried and rejected in #1260: it produces false refusals faster than it closes gaps, and a refused rebuild teaches the operator to keep `force` typed, which disarms every guard behind it. The safety property is the unconditional `:prev:` copy below.

`{"resnapshot": true}` is required whenever an archive is already stored (#1735); without it nothing below
runs. `{"force": true}` overrides the census `409`s. **Every** overwrite of an existing archive — forced or not —
first copies the prior bytes to `archive:monthly:{period}:prev:{ts}` (90d) and is refused outright if
that copy fails. The comparison counts presence rather than value (it cannot see a real 99.97%
replaced by a computed 100%), so the copy, not the comparison, is what makes a mistake recoverable.
A forced overwrite also returns `forcedOver` / `priorUnreadable` and logs what it lost. The `409` states
no cause on purpose: this endpoint cannot tell an aged-out key from a KV blip, and guessing points at
`force` when a retry would have done.

**Caveats:**
- **Effect latency**: the live `/api/status` reflects a new suppression within ≤60s (isolate cache); the
  cached `/api/status/cached` and OG/SEO readers reflect it only after the next `services:latest` write
  (≤~5 min, next cron cycle). Don't re-issue the command expecting instant effect on cached surfaces.
- **Rebuilt-archive browser cache (#908)**: after `rebuild-archive`, the dashboard's archived-incident
  view (`/api/report`) served a client's PRE-rebuild copy stale for up to 24h (the old `max-age=86400`).
  Now the archive emits a weak ETag + `max-age=300`, so a client that had cached the month revalidates
  and re-fetches within ~5 min of the rebuild. It does NOT retroactively refresh a browser that cached
  the response under the OLD 24h `max-age` (pre-#908 entries clear on their own expiry / a hard reload);
  the fix bounds the window for FUTURE rebuilds. Live `/api/status` is real-time and unaffected either way.
- **Status pill vs list (general mechanism)**: suppression removes the incident from the LIST + Score but
  does NOT change the service's `status`. For FedRAMP this is fine (the `openai` badge is already scoped by
  #741 → operational). But suppressing an incident that DROVE a `degraded`/`down` status would leave the
  service showing a non-operational pill with an empty incident list — prefer fixing the attribution/badge
  scoping for that case rather than suppressing.

**Request body** (POST, JSON): `action` (`'add' | 'remove'`), `scope` (`'incident' | 'service-pattern'`),
plus `incId` (incident scope) or `svcId` + `match` (service-pattern scope), optional `reason`. **Response**:
`{ ok, changed, suppressions }` on 200; `add` is idempotent (`changed:false` on a duplicate target).
Failure modes: 401 `unauthorized`, 400 (missing/invalid scope or fields), 409 `retryable:false` (the stored
value is unusable — `reason` + `droppedRows`; read it with `wrangler kv key get --remote` and repair it there, #1318),
502 (KV read/write failed), 503 (`STATUS_CACHE` unavailable). GET always carries `listState`
(`ok`/`malformed`); on `malformed` it also carries `reason` + `droppedRows`, since `suppressions` lists only
the rows it could read. Auth reuses `X-Admin-Key` / `ADMIN_API_KEY`. The isolate caches the list
for 60s (a write invalidates its own isolate immediately; others converge within ≤60s).

# Operator Tools — `GET/POST /api/admin/duration-override` (#1019)

**Sibling of suppress, different verb.** Suppress HIDES an incident; a duration override KEEPS it but
PINS its `duration` to an operator-stated value. Use it when a provider left an incident open long AFTER
the affected component recovered, so the paperwork `duration` (`resolved_at − created_at`) overstates real
impact — inflating MTTR/Recovery and the monthly report's `longestIncidentMin`/`totalDowntimeMin`.
Reference case: Cursor `h71m65my586h` (2026-07-14) reads 13h 20m; the component actually recovered in
~18 min (sibling `96m8j04k15r5` resolved in 18 min). See [status-determination.md](status-determination.md).

```bash
# List current overrides
ADMIN_API_KEY=... node scripts/duration-override.mjs list

# Pin an incident's duration (minutes). Re-adding the same id UPDATES its value (a correction, not idempotent):
ADMIN_API_KEY=... node scripts/duration-override.mjs add --id h71m65my586h --minutes 18 \
  --evidence "sibling 96m8j04k15r5 (same outage) resolved in 18 min" --provider-shows "13h 20m" \
  --reason "provider left incident open ~13h after IDE recovered"

# Remove (restore the provider duration):
ADMIN_API_KEY=... node scripts/duration-override.mjs remove --id h71m65my586h
```

**When the start is wrong too (#2162).** `--started-at <ISO>` (API: `startedAt`) can move the row's start
as well, with `resolvedAt` derived from it. It is applied only when it falls in the same UTC month as the
row's stored start. An `add` with a start reports `match.startApplied` (`true` / `false`) when its lookup
finds the id, and is silent on it when it does not; a rebuild lists the ids whose start was not
applied in `overrides.startNotAppliedIds`. Without a start the override keeps the stored one, so a duration
pinned on a backdated incident lands on the wrong day. The endpoint refuses a start that is not an ISO
date-time with a zone, or names a date or time that does not exist (`2026-02-31`).

**`add` takes two runs.** The CLI refuses an `add` without `--evidence` (a quote of the provider's own
record, or its URL). A run without `--provider-shows` writes nothing: it prints the incident's start, end and
duration as `/api/report` serves them for the last three months next to the value about to be pinned, says
when the id is already in the override list, and exits 2. Open the provider's status page and re-run with
`--provider-shows "<the duration that page displays>"` (e.g. `"21h 9m"`); that run writes, printing
`The provider displays …; this pins …` when the two differ. `--evidence` and `--provider-shows` both go into the row's `reason`.

The list is one whole-list KV value like suppress's, so the CLI runs the same post-write confirmation
(see "A `200` does not prove the entry is stored" above; `--confirm off` skips it).

**Where it applies** (all read the single `incident:duration-overrides` KV key, each right after
suppression): `buildMonthlyArchive` build-time (a month already archived keeps its stored figures; a rebuild
over it needs `resnapshot: true`, #1735), the `/api/report` current-month partial (dashboard 30/90-day list), and the weekly briefing.
It recomputes `totalMinutes`/`longestMinutes` from the `durations` map, updates `incidents[].durationMin`,
and (for a resolved entry, including one stored with no end, #1664) sets `incidents[].resolvedAt = startedAt + durationMin` so the grouped-incident
row + Uptime calendar span agree. It also lands in the calendar-month `monthlyScore` (#993) — its MTTR
reads the same durations — so the report's Score/ranking is corrected too, not just the display stats. The
archive's `score` snapshot (the live Score at build time) is computed over the pinned list as well (#2165).

The live serving path applies it too (#2165): the snapshot every `/api/status/cached`-family route reads, and
`GET /api/status`, so the dashboard's incident card and the live Score read the pinned start, end and duration.
The cron's own list, its alerts and the accumulator keep the provider's values. That path reads the list
through a 60-second per-isolate cache; a failed read keeps the list that isolate last read, or serves the
provider's values when it has none.

**Daily propagation audit (#2176):** `runDurationAudit` checks approved values against the public
monthly report and cached-status responses at UTC 09:00 (KST 18:00), with a UTC 10:00 catch-up.
It discovers archived months through paginated KV listing, includes the current month and the pending
previous month before the archive build, and checks every matching detail row. Historical incidents
need not appear in the live feed. A missing report row is a mismatch only after a complete scan
(`incidentListComplete: true` for partial reports);
truncated detail lists, invalid timestamps and failed responses are unverifiable. The audit checks
duration and derived recovery, not supplier text, original timeline entries or a fixed Score.

Only `diagnostic:duration-audit` is written (90-day TTL); incidents, approvals and archives are read-only.
An operator warning is remembered after successful Discord delivery. Continuing mismatch
results stay quiet; verified recovery clears the marker, changed approved duration/start rearms it,
and removed approvals are pruned. Failed sends retry in the catch-up window. Corrupt approval or
diagnostic state is logged and left untouched. The state records the last run's per-incident outcome.
An `unknown` outcome's `details` name each cause: the failed leg (`archive listing`, `report YYYY-MM`,
`live`) with the error it threw, an incomplete monthly incident list, or an unreadable timestamp with
its surface. At most five failed monthly reports are listed, then a count of the rest.
Limits are 60 archived/current months, four listing pages, four concurrent report requests, 4 MiB per
response and a 20-second HTTP deadline. Crossing a limit is unverifiable. KV is eventually consistent:
concurrent invocations, a failed state write after delivery, or a 90-day gap can produce another warning.
The public self-fetch requires `global_fetch_strictly_public` in the Worker configuration.

**Caveats:**
- **Applied on READ/BUILD, never by editing the accumulator** — `accumulateMonthlyIncidents` rewrites a stored duration whenever
  the feed's differs (`dur !== oldDur`), so it would overwrite a raw KV edit on the next cron while the incident is still in
  the live feed. So a plain `wrangler kv put` correction does NOT stick; use this endpoint.

**Request body** (POST, JSON): `action` (`'add' | 'remove'`), `id`, `durationMin` (add only, finite ≥ 0),
optional `reason`. **Response**: `{ ok, changed, overrides }` on 200, plus `match` on an `add` (#1319). Failure modes and the GET
`listState` fields mirror suppress (401/400/409/502/503).

# Operator Tools — `GET /api/admin/withdrawals` (#1106 Part 5)

**Read-only, unlike its siblings above.** Suppress and duration-override are controls; this is a
*record*. It answers the one question #1106 left open after Parts 1–4 shipped: **did the ⚪ withdrawal
path ever actually fire in production, and did every announced thread get closed?**

That question was unanswerable before, and not for want of logging. A withdrawal leaves
`incidents:withdrawn`, `alerted:wd:{incId}`, `alert:feed:recent` and Workers Logs, and each of them
expires on its own. Once those expired there was nothing left to read, while the event itself is **unschedulable** (it needs a
provider to delete an announced incident), so a `verify-after` date would have fired on an absence.

```bash
# This month
curl -s "https://<worker>/api/admin/withdrawals" -H "X-Admin-Key: $ADMIN_API_KEY"

# A specific month
curl -s "https://<worker>/api/admin/withdrawals?month=2026-07" -H "X-Admin-Key: $ADMIN_API_KEY"

# "Did this EVER fire?" — walk back N months (1-24) in one call
curl -s "https://<worker>/api/admin/withdrawals?months=12" -H "X-Admin-Key: $ADMIN_API_KEY"
```

**Reading the answer.** Every row is one provider-deleted incident:

| Field | Means |
|---|---|
| `announced` | The ⚪ notice was accepted by Discord — the thread was closed. Working as designed |
| `closedByResolved` | After the prune, a 🟢 resolved notice was accepted by the operator webhook for the incident, which closed the thread (#1189) |
| `pending` | Not announced YET, and still before its send deadline. Normally a `withdrawalHold` (the provider re-published the id, an incident is still running, or the status source was unreadable) — benign, re-evaluated every 5 min |
| `neverClosed` | **#1106 recurring.** No operator ⚪ notice went out, and the window for sending it has closed, so nothing can send it now. Scoped to the OPERATOR webhook (see below) — subscribers may still have received it. Rows recorded before #1189 carry no `threadOpened`, so they land here even when no 🔴 was open |
| `noThread` | Past the deadline, and no `alerted:new:` marker existed at prune time: no 🔴 was ever sent, so there was no thread to close (#1189) |
| `malformedTimestamp` | An un-announced row whose `prunedAt` is unparseable, so it cannot be aged — counted apart rather than sitting in `pending` forever |
| `threadOpenedRecorded` | Rows carrying `threadOpened`, true or false. Not a bucket (#1864) |
| `partial` / `ok` | `partial: true` (and `ok: false`) means the counts are computed over LESS than the requested range — some month could not be opened, or some rows failed the shape check. Branch on `ok`; the rows are still returned |
| `unreadableMonths` | Months whose KV value could not be read at all |
| `malformedByMonth` | Rows excluded by the shape check, per month — that month's key is the one to repair |

These buckets partition `count`: `announced + closedByResolved + pending + neverClosed + noThread + malformedTimestamp === count`. Each row also carries its bucket as `outcome`.

A `neverClosed > 0` is the signal to investigate — pair it with the cron's own
`[cron] #1106 withdrawal notice held — <reason>` lines if they are still inside the Workers Logs window.

`announced` means Discord accepted the **operator** ⚪ message: the stamp is written after that send
and gated on its result, so a rejected send leaves the row un-announced and logs `⚪ withdrawal notice
FAILED to send to the OPERATOR webhook and will never retry`. That is the only dispatch whose result
is known at the stamp point — the #486 per-user relay and the `alert:feed` projection fan out after
the send loop, so a `neverClosed` row can coexist with subscribers who *did* get the notice. The
error direction is the safe one (it over-reports a failure, loudly), but read the bucket as "no
operator notice went out", not "nobody was told".

**Failure modes:** 401 `unauthorized` (neither a correct `X-Admin-Key` nor a correct `X-Verify-Key`, #1864), 400 (`month` not `YYYY-MM` with a
real 01-12 month, or `months` outside 1-24), 503 (`STATUS_CACHE` unavailable), 502 when **every** month
in the range is unreadable. That 502 is deliberate and is **not transient**: every writer refuses to
start from `[]` (an empty start would republish the month and erase its history), so a corrupt value
freezes that month permanently — no further withdrawal is recorded in it until the KV value is
repaired or deleted by hand. There is no POST: nothing an operator could edit here would be anything
but a falsified history.

# Operator Tools — restoring a permanent KV key from the `aiwatch-data` backup (#2034)

The private `bentleypark/aiwatch-data` repo's `KV backup` workflow copies the permanent (no-expiration)
`STATUS_CACHE` keys into `kv/` once a day, one file per key, committing only when a value changed. The file
name is the key passed through `encodeURIComponent`; the file holds the value byte for byte. Which key
prefixes are copied and which are left out is the `INCLUDE` / `EXCLUDE` lists in that repo's
`scripts/kv-backup.mjs`.

```bash
cd ~/aiwatch-data && git pull
git log --oneline -- 'kv/archive%3Amonthly%3A2026-10'        # pick the version to restore
git show <commit>:'kv/archive%3Amonthly%3A2026-10' > /tmp/kv-restore.value
KEY=$(node -e 'console.log(decodeURIComponent(process.argv[1]))' 'archive%3Amonthly%3A2026-10')
cd <aiwatch checkout>
npx wrangler kv key put "$KEY" --path /tmp/kv-restore.value --binding STATUS_CACHE --config worker/wrangler.toml --remote
```

Every backed-up key is permanent, so the put takes no `--ttl`.
