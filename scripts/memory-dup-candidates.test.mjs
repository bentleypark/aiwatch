import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidatePairs, daysSinceLastSweep, pageTokens, similarTo } from './memory-dup-candidates.mjs'

const fm = (name) => `---\nname: ${name}\ndescription: "x #999"\n---\n`

test('pageTokens: backticked spans, issue numbers and numbers with a unit; not frontmatter or wikilinks', () => {
  const t = pageTokens(`${fm('a')}Uses \`probeContradicted\` (#1272), 720폴/일, ~63% of views. See [[other_page]] and \`ab\`.`)
  assert.ok(t.has('`probeContradicted'))
  assert.ok(t.has('#1272'))
  assert.ok(t.has('n:720폴'))
  assert.ok(t.has('n:63%'))
  assert.ok(!t.has('#999'), 'frontmatter is not body')
  assert.ok(![...t].some((x) => x.includes('other_page')), 'wikilinks do not count')
  assert.ok(!t.has('`ab'), 'spans under 4 chars are noise')
  assert.deepEqual([...pageTokens('`ab` then plain prose `cd`')], [], 'prose between two short spans is not a span')
})

// Fixture shaped like the bundle: two pages that repeat one case's evidence, two that share only
// common tokens, and enough other pages that the common tokens are not rare.
function bundle() {
  const common = '`MEMORY.md` `npm run lint` #415'
  const pages = {
    debugging_metrics: `${fm('d')}CWS installs \`ext-claude\` \`extension/config.js\` 720폴 #837 ${common}`,
    project_corrections: `${fm('p')}Repeats: \`ext-claude\` \`extension/config.js\` 720폴 #837 ${common}`,
    feedback_unrelated_a: `${fm('a')}Different lesson. ${common}`,
    feedback_unrelated_b: `${fm('b')}Another lesson. ${common}`,
  }
  for (let i = 0; i < 4; i++) pages[`filler_${i}`] = `${fm('f')}${common}`
  return pages
}

test('candidatePairs: lists the pair that repeats rare identifiers, and not pages sharing only common ones', () => {
  const pairs = candidatePairs(bundle())
  assert.deepEqual(pairs.map((p) => [p.a, p.b]), [['debugging_metrics', 'project_corrections']])
  assert.deepEqual(pairs[0].shared, ['#837', '`ext-claude', '`extension/config.js', 'n:720폴'])
})

test('candidatePairs: an identifier in more than MAX_DF pages is not rare', () => {
  const pages = bundle()
  pages.extra_1 = `${fm('e')}\`ext-claude\``
  pages.extra_2 = `${fm('e')}\`ext-claude\``
  const [pair] = candidatePairs(pages)
  assert.ok(!pair.shared.includes('`ext-claude'))
  assert.equal(pair.shared.length, 3)
})

test('candidatePairs: two shared identifiers are not enough', () => {
  const pages = { x: `${fm('x')}\`alpha-one\` #1111`, y: `${fm('y')}\`alpha-one\` #1111` }
  assert.deepEqual(candidatePairs(pages), [])
})

test('similarTo: a new page is compared with every existing page, itself excluded', () => {
  const pages = bundle()
  const draft = `${fm('n')}New page: \`ext-claude\` \`extension/config.js\` #837`
  assert.deepEqual(similarTo('feedback_new', draft, pages).map((r) => r.page), ['debugging_metrics', 'project_corrections'])
  assert.deepEqual(similarTo('debugging_metrics', pages.debugging_metrics, pages).map((r) => r.page), ['project_corrections'])
  assert.deepEqual(similarTo('feedback_new', `${fm('n')}Nothing shared.`, pages), [])
})

test('similarTo: the draft counts toward rarity, so it agrees with candidatePairs once the page is written', () => {
  const pages = {
    a: `${fm('a')}\`tok-shared\` \`rare-one\` \`rare-two\``,
    b: `${fm('b')}\`tok-shared\``,
    c: `${fm('c')}\`tok-shared\``,
  }
  const draft = `${fm('n')}\`tok-shared\` \`rare-one\` \`rare-two\``
  assert.deepEqual(similarTo('n', draft, pages), [])
  assert.deepEqual(candidatePairs({ ...pages, n: draft }).filter((p) => p.a === 'n' || p.b === 'n'), [])
})

test('daysSinceLastSweep: newest sweep line wins; other log lines and no line are told apart', () => {
  const log = '2026-10-01 semantic sweep: 3 groups\n2026-11-20 lint: 0 findings\n2026-11-05 semantic sweep: 1 group\n'
  assert.equal(daysSinceLastSweep(log, new Date('2026-12-05T23:00:00Z')), 30)
  assert.equal(daysSinceLastSweep('2026-11-20 lint: semantic sweep later\n', new Date('2026-12-05T00:00:00Z')), null)
  assert.equal(daysSinceLastSweep('', new Date()), null)
})
