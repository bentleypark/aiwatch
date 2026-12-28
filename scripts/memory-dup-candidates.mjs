#!/usr/bin/env node
// Duplicate-page candidates for the LLM-Wiki memory bundle — the cheap pre-filter of the memory-lint
// skill's duplicate check. Two pages that share several RARE identifiers (a backticked code
// span, an issue number, a number with a unit) are listed as a candidate pair for a reader to judge.
// It finds candidates, not duplicates: two pages that tell one case in different words share no
// identifier and are not listed, which is why the skill also runs a periodic full read.
//
//   node scripts/memory-dup-candidates.mjs                 every candidate pair in the bundle
//   node scripts/memory-dup-candidates.mjs --last-sweep    days since log.md's last "semantic sweep" line

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from './is-main.mjs'
import { pointerPathFor, readBundle, resolveMemoryDir } from './lint-decision-graph.mjs'

export const MAX_DF = 3
export const MIN_SHARED = 3

/** The identifiers in one page's body. Frontmatter and [[wikilinks]] do not count. Pure. */
export function pageTokens(text) {
  const body = String(text ?? '')
    .replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/\[\[[^\]]+\]\]/g, '')
  const out = new Set()
  for (const m of body.matchAll(/`([^`\n]+)`/g)) if (m[1].length >= 4 && m[1].length <= 60) out.add('`' + m[1])
  for (const m of body.matchAll(/#\d{3,4}\b/g)) out.add(m[0])
  for (const m of body.matchAll(/\b\d{2,}(?:[.,]\d+)?(?:폴|분|뷰|건|대|h|m|%)/g)) out.add('n:' + m[0])
  return out
}

function documentFrequency(tokenSets) {
  const df = new Map()
  for (const set of tokenSets) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1)
  return df
}

function shared(a, b, df, maxDf) {
  return [...a].filter((t) => b.has(t) && df.get(t) <= maxDf).sort()
}

/** Every pair of pages sharing at least `minShared` rare identifiers, most shared first. Pure. */
export function candidatePairs(pages, { maxDf = MAX_DF, minShared = MIN_SHARED } = {}) {
  const names = Object.keys(pages).sort()
  const tokens = Object.fromEntries(names.map((n) => [n, pageTokens(pages[n])]))
  const df = documentFrequency(Object.values(tokens))
  const pairs = []
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const s = shared(tokens[names[i]], tokens[names[j]], df, maxDf)
      if (s.length >= minShared) pairs.push({ a: names[i], b: names[j], shared: s })
    }
  }
  return pairs.sort((x, y) => y.shared.length - x.shared.length || x.a.localeCompare(y.a))
}

/** Pages sharing at least `minShared` rare identifiers with one page (new or existing). Pure. */
export function similarTo(name, text, pages, { maxDf = MAX_DF, minShared = MIN_SHARED } = {}) {
  const others = Object.fromEntries(Object.entries(pages).filter(([n]) => n !== name))
  const mine = pageTokens(text)
  const tokens = Object.fromEntries(Object.entries(others).map(([n, t]) => [n, pageTokens(t)]))
  const df = documentFrequency([mine, ...Object.values(tokens)])
  return Object.entries(tokens)
    .map(([page, set]) => ({ page, shared: shared(mine, set, df, maxDf) }))
    .filter((r) => r.shared.length >= minShared)
    .sort((x, y) => y.shared.length - x.shared.length || x.page.localeCompare(y.page))
}

/** Whole days from the newest `YYYY-MM-DD semantic sweep` line in log.md to `today`, or null. Pure. */
export function daysSinceLastSweep(logText, today) {
  const dates = [...String(logText ?? '').matchAll(/^(\d{4}-\d{2}-\d{2}) semantic sweep\b/gm)].map((m) => m[1]).sort()
  if (!dates.length) return null
  return Math.floor((Date.parse(today.toISOString().slice(0, 10)) - Date.parse(dates.at(-1))) / 86_400_000)
}

function main(argv) {
  let pointerText = null
  try { pointerText = readFileSync(pointerPathFor(import.meta.url), 'utf8') } catch { /* not configured */ }
  const dir = resolveMemoryDir(process.env.MEMORY_DIR, pointerText)
  if (!dir || !existsSync(dir)) {
    console.error(dir ? `memory bundle not found at: ${dir}` : 'memory bundle location not configured')
    console.error('Set MEMORY_DIR, or write the bundle\'s path into .memory-dir at the repo root.')
    process.exit(2)
  }
  if (argv[0] === '--last-sweep') {
    let log = ''
    try { log = readFileSync(join(dir, 'log.md'), 'utf8') } catch { /* no log yet */ }
    const days = daysSinceLastSweep(log, new Date())
    console.log(days === null ? 'no semantic sweep recorded in log.md' : `last semantic sweep: ${days} day(s) ago`)
    return
  }
  const pages = readBundle(dir)
  const pairs = candidatePairs(pages)
  console.log(`${pairs.length} candidate pair(s) from ${Object.keys(pages).length} pages — judge each by reading both pages`)
  for (const p of pairs) console.log(`${p.shared.length}  ${p.a}  |  ${p.b}  ${p.shared.slice(0, 6).join('  ')}`)
}

if (isMain(import.meta.url)) main(process.argv.slice(2))
