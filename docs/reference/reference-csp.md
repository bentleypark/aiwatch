---
type: reference
title: "Content-Security-Policy (CSP) — #482"
description: "The #482 Content-Security-Policy — per-surface enforcement split (nonce vs content-hash), the SPA vercel.json policy, and the negative-lookahead source scoping."
tags: [security, csp, edge]
---

# Content-Security-Policy (CSP) — #482

AIWatch ships a CSP across the Vercel-served surfaces (SPA + Edge SSR). Rolled out **phased**:
**Report-Only first → refactor inline → enforce**, so a strict policy never breaks the live site.

## Current state — ENFORCING everywhere (#482 complete)

- **Edge SSR pages enforce their own per-response CSP** (#823/#828/#829/#830): badges / methodology /
  intro via a **nonce** (`api/_shared/csp-nonce.ts`, `Cache-Control: no-store`), is-down via a
  **content hash** (`api/_shared/csp-hash.ts` `cspForHtml`, keeps `s-maxage=60`). Each handler sets
  `Content-Security-Policy` (enforcing) itself.
- **SPA also ENFORCES** (`vercel.json`, the SPA-enforce PR): `Content-Security-Policy` (not Report-Only),
  `script-src` hash-locked to `index.html`'s two inline scripts (the font preload→stylesheet swap, moved
  out of `<link onload/onerror>`; and the FOUC theme script) — bundle is `'self'` (no eval/Worker/blob).
  The header `source` is a **negative lookahead** that EXCLUDES the Edge SSR surfaces (own enforcing
  headers) + the proxy routes (`reports`/`confirm`/`feed`/`api`, which serve external/worker content):
  `"/((?!is-[^/]+-down|intro|badges|methodology|reports|confirm|feed|api/).*)"` — so each surface is
  gated by exactly one policy (no two enforcing policies intersect-blocking). Update the two
  `'sha256-…'` if the `index.html` inline scripts change (pinned by `api/__tests__/csp-headers.test.ts`,
  which hashes them and asserts the source scoping).
- Every inline `on*=` handler across all surfaces was refactored to a delegated listener first.
- `Reporting-Endpoints: csp="/api/csp-report"` is set by its own `vercel.json` block on `/(.*)`, so the Edge SSR responses carry it too (#2026). Without it a browser that supports `report-to` drops the report.
- **Sink**: **`api/csp-report.ts`** (Vercel Edge Function) receives violation reports via the policy's
  `report-uri` (legacy `application/csp-report`) + `report-to` (modern `application/reports+json`),
  normalizes both wire formats (`parseCspReports`), and logs one compact line per violation
  (`summarizeCspReport`); `forwardCspReports` sends them on to the worker's `POST /api/csp-violation`,
  which writes a WAE point (#2026, `worker/src/csp-violation.ts`). Always `204`s; `GET` → `405`. Unauthenticated by design (a report sink
  takes anonymous browser beacons).

### The policy (Phase 1 target, shipped as Report-Only)

```
default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self';
script-src 'self' https://www.googletagmanager.com https://t1.kakaocdn.net;
connect-src 'self' https://aiwatch-worker.p2c2kbf.workers.dev https://api.ai-watch.dev https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com;
img-src 'self' data: https://ai-watch.dev https://aiwatch-worker.p2c2kbf.workers.dev https://api.ai-watch.dev;
style-src 'self' https://fonts.googleapis.com 'unsafe-inline';
font-src 'self' https://fonts.gstatic.com;
report-uri /api/csp-report; report-to csp
```

**Why these choices:**
- **`script-src` deliberately OMITS `'unsafe-inline'`** — this is the *inventory mechanism*. Report-Only
  then flags every inline `<script>` (theme init, GA4 config, Kakao loader, i18n) and every inline
  `onclick`/`onerror`/`onmouseover` handler (~30 across is-down + intro) — exactly the surfaces Phase 2
  must refactor before enforcing. Adding `'unsafe-inline'` would suppress those reports and defeat the phase.
- **`style-src` KEEPS `'unsafe-inline'`** — inline `style=` attributes are pervasive in the SSR templates
  and are low XSS risk; CSP3 `'unsafe-hashes'` for style attributes is brittle. Kept indefinitely.
- **Microsoft Clarity (#2024)** — `www.clarity.ms` (tag loader) + `scripts.clarity.ms` (clarity.js) in script, `*.clarity.ms` in connect and img; `c.bing.com` is deliberately left out, so Clarity's Bing `MUID` sync is blocked, on all three policies (`vercel.json`, `csp-hash.ts`, `csp-nonce.ts`). The block above is the historical Phase 1 policy and does not list them.
- **Allowlisted origins** (browser-loaded only): GA4 `googletagmanager.com` (gtag.js) in script+connect;
  `google-analytics.com` + `region1.google-analytics.com` + `www.google.com` (GA4 beacons, #2026) in connect;
  `api.github.com` (SPA star count, #2026) in connect on `vercel.json` and `csp-nonce.ts` (the drift pin keeps those two equal); Kakao
  `t1.kakaocdn.net` (share SDK, injected on is-down) in script and `*.kakao.com` in **form-action**, both on the
  hash-CSP pages only (`csp-hash.ts`) — the SDK form-POSTs to `sharer.kakao.com`, which redirects a
  logged-out viewer to `accounts.kakao.com`, and form-action is checked on every redirect (#1619); the **Worker origin** and its custom domain `api.ai-watch.dev` (#439) in connect (`/api/*`
  fetches) AND img (the status/uptime **badges** on ServiceDetails load from `<worker>/badge/<id>` — #482
  review); Google Fonts `fonts.googleapis.com` (stylesheet) in style, `fonts.gstatic.com` (files) in font;
  `ai-watch.dev` (OG images, icons) + `data:` in img; `www.googletagmanager.com` + `*.google-analytics.com` (gtag.js image pings, #2026) in img. The many `status.*` provider origins are *server-side
  Worker fetches*, not browser loads — correctly excluded.

### Reviewing violations
The weekly Discord briefing's `🛡️ CSP Violations` line counts the last 7 days by directive and blocked host (#2126; it was a daily 24h line before)
(#2026). The Vercel function logs carry the full `[csp-report]` line (`directive=… blocked=… doc=…
src=file:line`) only within their log window. Before merge, the `no CSP violation on load` e2e in
`tests/edge-pages.spec.js` fails on a violation on any page it loads. Triage: a **legit origin** → add to the policy; an **inline
script/handler** → refactor in Phase 2.

### Known expected reports (not bugs to chase)
- Every inline `<script>` + `onclick`/`onerror` handler (the Phase 2 refactor list).

## Roadmap

- **Phase 2 — IN PROGRESS (per-surface, still Report-Only).** Each Edge SSR page now sets its OWN CSP
  header (so the per-surface nonce/hash works) and refactors every inline `on*=` handler → delegated
  `addEventListener`. The mechanism splits by **whether the page is cached**:
  - **Low-traffic, no-store pages → per-response NONCE** (`api/_shared/csp-nonce.ts`): badges +
    methodology (#823), intro (#828). The handler mints a nonce, stamps it on each inline `<script>`,
    and sets `Cache-Control: no-store` — a nonce is incompatible with caching (a cached page would
    reuse one nonce for all visitors). Fine here: these pages are low-traffic, self-contained SSR.
  - **High-traffic /is-down → per-response HASH** (`api/_shared/csp-hash.ts`, #482 PR3): the handler
    hashes the rendered inline scripts (`cspForHtml`) into `script-src 'sha256-…'`. A content hash is
    derived from the served bytes, so it stays valid when the page is **edge-cached** — `/is-down`
    keeps its `s-maxage=60` cache (it's the busiest, outage-viral SEO surface). The delegated handlers
    are a single always-rendered dispatcher (`[data-ga]` for GA4 + `[data-action]` for copy/share);
    this retired the `escJsForAttr` JS-string-in-attribute footgun.
  - **`extraConnectSrc` (#2009)** — `cspForHtml` can append origins to `connect-src` for ONE response. A
    per-service page adds only its own provider's origin (`deviceCheckConnectSrc` in
    `api/_shared/device-check.ts`) for the "Check connection" button, and a family page the
    origin of each testable member (`deviceCheckGroupConnectSrc`), so the shared policy in
    `vercel.json` / `csp-nonce.ts` stays as it was.
  - The SPA keeps the static `vercel.json` Report-Only header.
- **Phase 3** — flip each surface's own header to enforcing `Content-Security-Policy`, and **scope the
  `vercel.json` `/(.*)` CSP to exclude the migrated Edge routes** (else its nonce/hash-less policy
  co-applies and the browser, enforcing the intersection of all delivered policies, blocks the inline
  scripts). Keep the allowlist + `object-src 'none'` / `base-uri 'self'` / `frame-ancestors 'none'`.
- **Verification is log-free**: each surface is checked by serving its own header in ENFORCING mode
  locally and confirming zero console CSP violations + every control still works (the prod-log review
  is infeasible on the free Vercel plan; that's why the original Phase-2 gate was re-scoped).

## Tests
- `api/__tests__/csp-report.test.ts` — `parseCspReports` (both wire formats + garbage → no throw) +
  `summarizeCspReport` (kebab ↔ camel field names).
- `api/__tests__/csp-headers.test.ts` — reads `vercel.json` and asserts: Report-Only (not enforcing),
  `script-src` without `'unsafe-inline'`, origins allowlisted (incl. the Worker origin in `img-src`),
  hardening directives + sink wiring.

## Local verification note
`vercel dev` applies the `vercel.json` headers, so the header is visible on the Edge SSR routes
(`/is-*-down`, `/intro`). The **SPA root `/` 307-loops in `vercel dev`** (a pre-existing routing quirk
reproducible with the headers block removed too — unrelated to CSP); the SPA's CSP is verified on a
real Vercel Preview deployment, not `vercel dev`.
