---
type: reference
title: "Service-addition candidates — what to add, by category"
description: "The candidate registry for new monitored services: per-category shortlists with their status-page platform, plus the categories already closed and the sources deliberately declined."
tags: [services, candidates, coverage, fallback]
---

# Service-addition candidates — what to add, by category

The canonical "what could we add next" list. It is a **registry, not a plan** — nothing here is
committed work. Each row is a candidate whose status page was checked for parseability at the date
noted on its section.

**This list does not authorize an add.** Before writing any code for a candidate, run the **Step-0
data-richness audit** in [Adding a New Service](adding-a-service.md)
and record the verdict in the issue. A row here means "the page is parseable", which is a far weaker
claim than "the source carries real signal" — a page can be perfectly parseable and still publish no
uptime and no incidents (see the declined gcloud sources below).

**Monitorability** = a public status page in a format AIWatch already parses: Atlassian Statuspage
(`/api/v2/summary.json`) · incident.io · Instatus · Better Stack (`/index.json` + RSS) · RSS.

> **Currency.** The platform labels below were live-verified **2026-06-11** (the Inference row
> 2026-06-23); rows re-checked since carry their own date inline. Providers migrate status pages —
> re-verify the platform at Step-0 rather than trusting a label here. In particular, a Statuspage-compatible `summary.json` does **not** prove Atlassian;
> incident.io serves one too, and reading it wrong silently drops the service's uptime
> ([adding-a-service.md §0](adding-a-service.md), #857).

## Why these categories

A category with only ONE monitored service cannot get a sensible fallback recommendation during an
outage. `getFallbacks` filters candidates by the **coarse** worker `category` (`'api'`) and then
orders by `API_TIER` distance — so a solo service isn't short of candidates, it gets wrongly-tiered
ones. Two outcomes, both bad: it sits in `EXCLUDE_FALLBACK` and returns nothing; or
it is fallback-eligible and gets a semantically wrong cross-category pick (Runway was offered
`openrouter`, an LLM router). A third is latent rather than live: since #859 capped the specialized
sub-tiers (4–10) to same-tier-only, giving a solo service its own sub-tier would make `sameTierOnly`
return `[]` — no service is in that state today (every populated specialized tier, 4–10, has ≥2
members). Adding a sibling is the prerequisite for a category-aware sub-tier. Tracking issue: #601; tier membership: [fallback-tiers.md](fallback-tiers.md).

**Tier 3 was not a gap.** Before #2197 `openrouter` was the only monitored service with ZERO same-tier
candidates — tier 3 also holds `bedrock` and `azureopenai`, and both sit in `EXCLUDE_FALLBACK`.
It needed no sibling: its substitutes are listed by use (#1753, [fallback-tiers.md](fallback-tiers.md)).
#2197 added `kilogateway` as an additive router, which both lists name first.
What makes its open-model group defensible is a fact about this service: several LLM-tier members are OpenRouter's own upstream
providers (Groq, Cerebras, Together, Fireworks and DeepSeek all appear in its public
`/api/v1/providers` list, 106 providers, checked 2026-09-15), so "the gateway is down, go direct to
the backend it was already calling" is sound advice for whoever was routing to one of them.
Router/gateway candidates (Portkey, Requesty,
LiteLLM, Vercel AI Gateway) are therefore **additive at best** — do not file them as a #601-style gap. #1755 declined
Vercel AI Gateway, Requesty and Cloudflare AI Gateway on Step-0; #2197 added Kilo AI Gateway.

## Pick order

Three kinds of candidate, and they are not comparable:

1. **No gap remains — [embeddings](#embeddings--closed-voyage-ai--jina-ai) closed with #880** (Jina AI
   joined Voyage AI in tier 9). A further embeddings sibling (Nomic) is additive, like item 3.
2. **[Search / RAG](#search--rag--seeded-tavily--firecrawl) — seeded with two members.** #392 (Tavily)
   and #2143 (Firecrawl) shipped together as the `search` category and its `10: 'Search'` sub-tier, so
   a 3rd search sibling is now additive, like item 3.
3. **Everything else is additive.** A category with ≥2 members and a live sub-tier gains coverage from
   a 3rd sibling, not capability — so these compete on their own merit against unrelated work, not
   against 1 or 2.

Best additive pick per category: **Ideogram** (image — Step-0 `add` on 2026-12-11, #601 Phase 4 named it the
optional 3rd) · **W&B or Comet** (observability — pick at Step-0) · **DeepInfra** (inference — a generic host;
re-run Step-0). Video and vector have no standing pick: see their tables. The earlier shortlist also named
Langfuse, FLUX and Kimi (#989); all three have since shipped.

## Video — CLOSED (Runway + Luma)

`5: 'Video'` sub-tier live. A 3rd sibling is additive, not gap-closing.

| Candidate | Status page | Platform | Monitorable | Note |
|---|---|---|---|---|
| **MiniMax / Hailuo** | status.minimax.io | Flashduty | Needs work | 2026-12-11: the page is Flashduty and `/api/v2/summary.json` → 404; `/history.rss` answers. AIWatch's Flashduty path reads a browser-rendered KV feed (DeepSeek, #618); a direct Worker fetch has not been tried |
| ~~Luma (Dream Machine)~~ | status.lumalabs.ai | Better Stack ✅ | **ADDED** (#602) | the Runway sibling that closed this category |
| Genmo | genmostatus.com | Atlassian ✅ | Yes | niche / open-source (Mochi) |
| Pollo AI | pollo.instatus.com | Instatus ✅ | Yes | lesser-known |
| Higgsfield | status.higgsfield.ai | Instatus ✅ | Yes | lesser-known |
| ❌ Pika | — | — | **No** | no official status page |
| ❌ Kling AI | — | — | **No** | no public status page (highest traffic but unmonitorable) |

## LLM observability / eval — CLOSED (LangSmith + Langfuse + Helicone)

`6: 'Observability'` sub-tier live (#753).

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| ~~Langfuse~~ | status.langfuse.com | incident.io ✅ | **ADDED** (#753) |
| ~~Helicone~~ | status.helicone.ai | Better Stack ✅ | **ADDED** (#753) |
| W&B (Weave) | status.wandb.com | ~~Atlassian~~ | **2026-12-08: 301 → status.forge.coreweave.com; re-run Step-0** |
| Comet (Opik) | status.comet.com | Atlassian ✅ | Yes — 2026-12-11: `incidents.json` holds 0 incidents |
| ❌ Arize/Phoenix | status.arize.com | custom SPA | **No** (not parseable) |

## Vector DB — CLOSED (Pinecone + turbopuffer)

`8: 'Vector'` sub-tier live (#857 / #863).

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| ~~Turbopuffer~~ | status.turbopuffer.com | incident.io ✅ | **ADDED** (#857) — chosen over Qdrant/Zilliz as the cleanest 1:1 RAG-retrieval substitute |
| ❌ Qdrant Cloud | status.qdrant.io | Better Stack ✅ | **Declined** (#1972) |
| **Zilliz / Milvus** | status.zilliz.com | Atlassian ✅ | Yes — 2026-12-11: 4 incidents in the feed, none in 90 days |
| Chroma Cloud | status.trychroma.com | Instatus ✅ | Yes |
| ❌ Weaviate Cloud | status.weaviate.cloud | empty stub | **No** (no real public page) |

## Image generation — CLOSED (Stability AI + FLUX)

`7: 'Image'` sub-tier live (#756 / #757).

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| ~~Black Forest Labs (FLUX)~~ | status.bfl.**ml** | Atlassian ✅ | **ADDED** (#756) — the code pins `status.bfl.ml` (`services.ts`); `status.bfl.ai` 302s here (`bfl.ai` is the API/product domain — `api.bfl.ai`) |
| **Ideogram** | status.ideogram.ai | Atlassian ✅ | Yes — Step-0 `add` on 2026-12-11, not added |
| Recraft | recraft.instatus.com | Instatus ✅ | Yes |
| Leonardo.ai | leonardo.instatus.com | Instatus ✅ | Yes (page branded "Rockgaming" — verify) |
| ❌ Midjourney | status.midjourney.com | own page | **No** — 2026-12-11: the page shows current state and wait times, no incident history. `midjourney.statuspage.io` (Atlassian) has one; who operates it is unverified |

## Embeddings — CLOSED (Voyage AI + Jina AI)

The last of the five single-service-category gaps, closed by #880 (Jina AI added, tier 9).

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| **Jina AI** | status.jina.ai | Atlassian ✅ | Added in #880 |
| **Nomic AI** | status.nomic.ai | incident.io ✅ | Yes — optional 3rd |
| Mixedbread | mixedbread-ai.openstatus.dev | OpenStatus + RSS | Likely (RSS path only; no Atlassian/Instatus JSON) |

## Voice / speech-to-text — Speechmatics added (#1973)

The Voice tier gates STT and TTS apart (#1062 facet A), so speech-to-text had one dedicated sibling
(Deepgram) before #1973. Measured 2026-11-12, in #1973.

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| **Speechmatics** | status.speechmatics.com | Atlassian ✅ | Added in #1973 |
| Gladia | status.gladia.io | incident.io ✅ | Yes — optional. 2026-12-11: 15 incidents in 90 days |
| Rev.ai | status.rev.ai | Atlassian ✅ | Thin — 0 incidents in 90 days, newest 182 days old |
| Soniox | status.soniox.com | Instatus | Thin — newest RSS item 2026-09-08 |

## Search / RAG — SEEDED (Tavily + Firecrawl)

`10: 'Search'` sub-tier live (#392, #2143). The Step-0 blocks for both are on their issues.

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| ~~Tavily~~ | status.tavily.com | **incident.io** ✅ | **ADDED** (#392). NOT Atlassian, despite serving `/api/v2/summary.json` |
| ~~Firecrawl~~ | status.firecrawl.dev | Better Stack ✅ | **ADDED** (#2143) |

## Inference — populated already (ADDITIVE, low priority)

`together` / `fireworks` / `cerebras` / `groq` / … already have many siblings, so these are
coverage-additive, **not** a fallback gap. Do not let them block the gap work above.

| Candidate | Status page | Platform | Monitorable | Note |
|---|---|---|---|---|
| **DeepInfra** | status.deepinfra.com | unknown | Re-check | Serverless LLM inference. `api.deepinfra.com/v1/openai/models` → 200 (2026-12-11). 2026-12-11: no `/api/v2`, `/index.json` or RSS feed found |
| ~~Lyceum~~ | lyceum-status.instatus.com (read by status.lyceum.technology) | Instatus ✅ | **ADDED** (#1979) | Probe `GET /openai/v1/models` answers 401 |
| ~~Kimi (Moonshot AI)~~ | status.moonshot.cn | Atlassian ✅ | **ADDED** (#989) | The Kimi Code plan on the same page is its own coding-agent card, `kimicode` (#1690) |

## Areas with no monitored service

Measured 2026-12-11, over vultyr.app's AI list plus Suno; areas outside that list were not looked at.
Incident counts are the last 90 days, as far back as each feed reaches.

| Area | Candidates (platform) | Reading |
|---|---|---|
| Agent sandboxes / remote browsers | E2B, Browserbase (incident.io) | E2B 11 incidents, Browserbase 0. Modal (`inference`) overlaps in part |
| Translation | DeepL (own page + RSS) | 20 of the feed's 25 items; uptime not checked |
| GPU cloud | Lambda (incident.io), Nebius (Atlassian) | Lambda 15, Nebius 36. Modal (`inference`) overlaps in part |
| Document parsing / agent frameworks | LlamaParse (Atlassian), CrewAI (incident.io) | 2 each |
| Music generation | Suno, Udio (Better Stack) | No usable source: `suno.statuspage.io` is an inactive page, Udio's newest item is 232 days old |
| Business AI (legal, presentations) | Harvey (incident.io), Gamma (Instatus) | 3 each |

Two narrower gaps sit inside existing categories: avatar video (HeyGen, incident.io) in `video`, and
voice-agent platforms (Vapi, Better Stack) in `voice`.

## AI app builders — SEEDED (Lovable + v0 + AI Studio)

Measured 2026-12-11; AI Studio 2026-12-13.

| Candidate | Status page | Platform | Monitorable |
|---|---|---|---|
| ~~Lovable~~ | status.lovable.dev | incident.io ✅ | **ADDED** (#2175) — publishes uptime (read 2026-12-24, #2226) |
| ~~v0~~ | v0-status.com (`status.v0.dev` redirects here) | incident.io ✅ | **ADDED** (#2175) — publishes uptime |
| ~~AI Studio~~ | aistudio.google.com/status (the Gemini API card's feed, component 3 = the whole Google AI Studio) | MakerSuite RPC | **ADDED** (#2179) — publishes no uptime, no representative probe |
| Bolt | status.bolt.new | incident.io ✅ | Held — publishes no uptime, no public API found to probe, and 23 of its latest 25 incidents are titled "Features → … Degraded" |

## Declined

- **Google Cloud AI products** (Veo · Imagen · Speech-to-Text · Text-to-Speech · Vertex AI Vector
  Search) — **#680, closed 2026-07-17 (not planned).** The Step-0 audit found gcloud
  `incidents.json` thin: no official uptime, ~0 incidents for these products, and Vertex is
  unprobeable (auth). Every category it targeted has since been filled by a richer sibling (Video →
  Luma, Image → FLUX, Vector → turbopuffer); Voice was already covered by
  AssemblyAI/Deepgram/ElevenLabs. **Do not re-propose a gcloud-only source for these rows without a
  fresh Step-0 audit.**
- **Google Antigravity** — no official status page exists (only crowdsourced trackers, which the
  official-source-primary methodology cannot use), and the coding-agent category is already
  saturated at 6 monitored services. Declined 2026-07-17, not queued.
- **Qdrant Cloud** — #1972, closed not planned: the Step-0 audit failed once the reports were read rather
  than counted.
