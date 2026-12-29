// Unit tests for the decision-graph structural lint (#967).
//
// The pure functions are the whole testable surface: the IO half reads a private-repo memory
// bundle Actions has no credential for, so `npm run test:scripts` gates the logic and `npm run lint:graph`
// gates the actual bundle locally.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync, mkdirSync, realpathSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  readBundle,
  resolveMemoryDir,
  pointerPathFor,
  POINTER_FILE,
  NON_PAGE_FILES,
  parseEdges,
  parseWikilinks,
  stripCode,
  issueNumber,
  checkEdgeGrammar,
  findDuplicateClaims,
  findDanglingLinks,
  claimedIssues,
  deliveredIssues,
  pinnedIssues,
  parsePinned,
  liveness,
  deliveredLiveness,
  foldCandidates,
  verificationReport,
  classifyGhError,
  findUnclaimed,
  SUBJECT_PREFIX,
  NOT_A_SLICE,
} from './lint-decision-graph.mjs'

test('parseEdges reads both wikilink and issue targets', () => {
  const t = 'bounds:: [[decision_x]] · advances:: #842 · constrains:: #920'
  assert.deepEqual(parseEdges(t), [
    { rel: 'bounds', target: 'decision_x', kind: 'page', gloss: null },
    { rel: 'advances', target: '842', kind: 'issue', gloss: null },
    { rel: 'constrains', target: '920', kind: 'issue', gloss: null },
  ])
})

// The real bundle carries `constrains:: #842-B`. A `#(\d+)` capture silently truncated it to 842 —
// an unrelated, real issue. A structural lint that misreads a target id is worse than not checking.
test('parseEdges keeps a suffixed issue id whole, never truncating #842-B to 842', () => {
  assert.deepEqual(parseEdges('constrains:: #842-B'), [{ rel: 'constrains', target: '842-B', kind: 'issue', gloss: null }])
  assert.equal(issueNumber('842-B'), null)
  assert.equal(issueNumber('842'), 842)
})

test('an advances:: edge with a non-dereferenceable id is a loud finding, not a silent 842', () => {
  const f = checkEdgeGrammar({ initiative_a: 'advances:: #842-B (모델 프로빙)' })
  assert.equal(f.length, 1)
  assert.equal(f[0].kind, 'edge-undereferenceable')
  assert.deepEqual([...claimedIssues({ initiative_a: 'advances:: #842-B' })], [], 'never dereferenced')
})

// Vocabulary docs and memory pages both write example edges inside backticks — `bounds:: #862` is
// literally a don't-do-this illustration in decision-graph.md. Those must not become real edges.
test('stripCode blanks code spans and fenced blocks, so an example edge is not an edge', () => {
  assert.deepEqual(parseEdges('never write `bounds:: #862` on a constraint page'), [])
  assert.deepEqual(parseEdges('```\nadvances:: #5\n```'), [])
  assert.deepEqual(parseEdges('`advances:: #5` but really advances:: #7'), [
    { rel: 'advances', target: '7', kind: 'issue', gloss: null },
  ])
  assert.equal(stripCode('a `b` c').length, 'a `b` c'.length, 'offsets preserved')
})

test('parseEdges ignores a backticked prose mention with no target', () => {
  // MEMORY.md's section note says "…/ `advances::` 슬라이스" — a mention, not an edge.
  assert.deepEqual(parseEdges('the `advances::` slices are listed on the page'), [])
})

test('parseWikilinks collects every link target', () => {
  assert.deepEqual(parseWikilinks('see [[a_b]] and [[c]] again [[a_b]]'), ['a_b', 'c', 'a_b'])
})

test('checkEdgeGrammar flags an edge written on a page that cannot be its subject', () => {
  const f = checkEdgeGrammar({ decision_x: 'bounds:: [[decision_y]]' })
  assert.equal(f.length, 1)
  assert.equal(f[0].kind, 'edge-wrong-subject')
  assert.match(f[0].detail, /constraint_/)
})

test('checkEdgeGrammar accepts each relation on its allowed subject page', () => {
  const pages = {
    constraint_a: 'bounds:: [[decision_a]]',
    decision_a: 'constrains:: [[initiative_a]] · supersedes:: [[decision_b]]',
    initiative_a: 'advances:: #1 (슬라이스)',
    project_a: 'evidences:: [[decision_a]]',
  }
  assert.deepEqual(checkEdgeGrammar(pages), [])
})

test('checkEdgeGrammar rejects a bounds:: edge aimed at an issue number', () => {
  // The #917 invariant: a Decision always has a page, so `bounds:: #862` (a PR standing in for an
  // unrecorded architecture decision) must never be written.
  const f = checkEdgeGrammar({ constraint_a: 'bounds:: #862' })
  assert.equal(f.length, 1)
  assert.equal(f[0].kind, 'edge-wrong-object')
})

// Object-side rules the doc states. Review found the lint enforced only half of one of them.
test('checkEdgeGrammar enforces the object PAGE TYPE, not just page-vs-issue', () => {
  const bad = checkEdgeGrammar({ constraint_a: 'bounds:: [[initiative_x]]' })
  assert.equal(bad[0].kind, 'edge-wrong-object')
  assert.match(bad[0].detail, /decision_/)
  assert.deepEqual(checkEdgeGrammar({ constraint_a: 'bounds:: [[decision_x]]' }), [])
})

test('checkEdgeGrammar rejects supersedes:: aimed at an issue (rule 3: a Decision always has a page)', () => {
  const f = checkEdgeGrammar({ decision_a: 'supersedes:: #862' })
  assert.equal(f[0].kind, 'edge-wrong-object')
})

test('checkEdgeGrammar rejects advances:: aimed at a page (its object is always an Issue)', () => {
  const f = checkEdgeGrammar({ initiative_a: 'advances:: [[decision_x]]' })
  assert.equal(f[0].kind, 'edge-wrong-object')
  assert.match(f[0].detail, /must target an issue/)
})

test('checkEdgeGrammar allows constrains:: to target a page OR an issue', () => {
  assert.deepEqual(checkEdgeGrammar({ decision_a: 'constrains:: [[project_x]] · constrains:: #920' }), [])
})

test('checkEdgeGrammar rejects `blocks::` as a wiki edge', () => {
  const f = checkEdgeGrammar({ initiative_a: 'blocks:: #5' })
  assert.equal(f[0].kind, 'edge-not-a-wiki-edge')
  assert.equal(SUBJECT_PREFIX.blocks, null)
})

test('findDuplicateClaims catches one issue claimed by two initiatives', () => {
  const pages = { initiative_a: 'advances:: #7', initiative_b: 'advances:: #7 · advances:: #8' }
  assert.deepEqual(findDuplicateClaims(pages), [
    { kind: 'duplicate-claim', issue: '7', owners: ['initiative_a', 'initiative_b'] },
  ])
})

test('findDuplicateClaims keys on the raw id, so #842 and #842-B are distinct designations', () => {
  const pages = { initiative_a: 'advances:: #842', initiative_b: 'advances:: #842-B' }
  assert.deepEqual(findDuplicateClaims(pages), [], 'different slices, not a double claim')
})

test('findDuplicateClaims ignores advances:: written outside an initiative page', () => {
  assert.deepEqual(findDuplicateClaims({ decision_a: 'advances:: #7', initiative_a: 'advances:: #7' }), [])
})

test('findDanglingLinks reports a link with no page', () => {
  const pages = { a: 'see [[b]] and [[missing]]', b: 'hi' }
  assert.deepEqual(findDanglingLinks(pages), [{ kind: 'dangling-wikilink', page: 'a', target: 'missing' }])
})

// Symmetry with parseEdges: the vocabulary's page-format snippet shows `[[decision_y]]` inside a
// fence. An example link must not become a hard exit-1 finding.
test('findDanglingLinks ignores a wikilink inside a code fence or span', () => {
  assert.deepEqual(findDanglingLinks({ a: '```\n[[decision_ghost]]\n```' }), [])
  assert.deepEqual(findDanglingLinks({ a: 'write `[[decision_ghost]]` like so' }), [])
  assert.equal(findDanglingLinks({ a: '`[[x_ghost]]` but real [[y_ghost]]' }).length, 1)
})

test('checkEdgeGrammar enforces a MULTI-prefix object range, per the doc', () => {
  // constrains → Initiative / Decision / Project / Issue
  assert.deepEqual(checkEdgeGrammar({ decision_a: 'constrains:: [[initiative_x]]' }), [])
  assert.deepEqual(checkEdgeGrammar({ decision_a: 'constrains:: [[project_x]]' }), [])
  const bad = checkEdgeGrammar({ decision_a: 'constrains:: [[feedback_x]]' })
  assert.equal(bad[0].kind, 'edge-wrong-object')
  // evidences → Decision / Initiative, never a project object
  assert.deepEqual(checkEdgeGrammar({ project_a: 'evidences:: [[decision_x]]' }), [])
  assert.equal(checkEdgeGrammar({ project_a: 'evidences:: [[project_x]]' })[0].kind, 'edge-wrong-object')
})

test('claimedIssues collects slices from initiative pages only', () => {
  const pages = { initiative_a: 'advances:: #1 · advances:: #2', decision_a: 'constrains:: #3' }
  assert.deepEqual([...claimedIssues(pages)].sort(), [1, 2])
})

// The bug that made the first hand-run of this check report nine false failures: `gh api` returns
// a LOWERCASE `state`, and the check compared it against `'OPEN'`. Every live edge looked dead.
test('liveness accepts GitHub lowercase "open" — the comparison that broke the first hand-run', () => {
  assert.equal(liveness(842, { state: 'open' }), null)
})

test('liveness also accepts an uppercase state, so a gh CLI change cannot silently fail everything', () => {
  assert.equal(liveness(842, { state: 'OPEN' }), null)
})

// #969 flipped this: a CLOSED issue on an `advances::` edge is not a dead edge — it is delivered.
// The old semantics meant an issue left the graph the moment it shipped, so the graph held only
// backlog and "what advanced this initiative" had to be re-derived from prose.
test('liveness calls a closed advances:: target DELIVERED, not dead', () => {
  const f = liveness(1, { state: 'closed' })
  assert.equal(f.kind, 'edge-should-be-delivered')
  assert.match(f.detail, /move advances:: → delivered::/)
})

test('liveness still flags missing and PR targets as dead', () => {
  assert.equal(liveness(2, null).kind, 'dead-edge')
  assert.match(liveness(2, null).detail, /no such issue/)
  assert.equal(liveness(3, { state: 'open', pull_request: {} }).kind, 'dead-edge')
  assert.match(liveness(3, { state: 'open', pull_request: {} }).detail, /is a PR/)
})

test('deliveredLiveness is the mirror: an OPEN target belongs on advances::', () => {
  assert.equal(deliveredLiveness(1, { state: 'closed' }), null)
  const f = deliveredLiveness(2, { state: 'open' })
  assert.equal(f.kind, 'edge-should-be-advances')
  assert.equal(deliveredLiveness(3, null).kind, 'dead-edge')
  assert.equal(deliveredLiveness(4, { state: 'closed', pull_request: {} }).kind, 'dead-edge')
})

test('parseEdges reads a folded period aggregate, only as a delivered:: object', () => {
  assert.deepEqual(parseEdges('delivered:: 2026-04 ×6'), [
    { rel: 'delivered', target: '2026-04', kind: 'period', count: 6, gloss: null },
  ])
  assert.deepEqual(parseEdges('delivered:: 2026-04 x6'), [
    { rel: 'delivered', target: '2026-04', kind: 'period', count: 6, gloss: null },
  ])
  assert.deepEqual(checkEdgeGrammar({ initiative_a: 'delivered:: 2026-04 ×6' }), [], 'legal on delivered')
  assert.equal(checkEdgeGrammar({ initiative_a: 'advances:: 2026-04 ×6' })[0].kind, 'edge-wrong-object')
})

// A work list of bare numbers is unreadable: "delivered:: #778 · #777 · #805" tells a reader nothing.
test('advances/delivered issue edges require a gloss; other relations do not', () => {
  assert.equal(checkEdgeGrammar({ initiative_a: 'advances:: #547' })[0].kind, 'edge-missing-gloss')
  assert.equal(checkEdgeGrammar({ initiative_a: 'delivered:: #936' })[0].kind, 'edge-missing-gloss')
  assert.deepEqual(checkEdgeGrammar({ initiative_a: 'advances:: #547 (아웃티지 CTA 전환 누수)' }), [])
  assert.deepEqual(checkEdgeGrammar({ initiative_a: 'delivered:: #936 (pin — UTM 귀속 봉합)' }), [])
  assert.deepEqual(checkEdgeGrammar({ initiative_a: 'delivered:: 2026-04 ×6' }), [], '접힌 기간은 gloss 불요')
  assert.deepEqual(checkEdgeGrammar({ decision_a: 'constrains:: #920' }), [], 'constrains 는 gloss 불요')
})

test('parseEdges captures the gloss and multiple glossed edges on one line', () => {
  const edges = parseEdges('advances:: #547 (전환 누수) · advances:: #842 (오디언스 측정)')
  assert.deepEqual(edges.map((e) => [e.target, e.gloss]), [
    ['547', '전환 누수'],
    ['842', '오디언스 측정'],
  ])
})

// A gloss-less edge followed by a `(…)` note on the NEXT line must NOT swallow that note as its gloss
// — that would silently defeat the gloss-required check for exactly the hand-writer who forgot one.
test('a parenthetical on the next line is not swallowed as the edge gloss', () => {
  assert.deepEqual(parseEdges('advances:: #547\n(stray note)'), [
    { rel: 'advances', target: '547', kind: 'issue', gloss: null },
  ])
  assert.equal(checkEdgeGrammar({ initiative_a: 'advances:: #547\n(stray note)' })[0].kind, 'edge-missing-gloss')
  // but a same-line gloss still attaches
  assert.equal(parseEdges('advances:: #547 (전환 누수)')[0].gloss, '전환 누수')
})

// The dangling check and the edge grammar must share a wikilink charset, or a dangling `[[Upper]]` /
// `[[a-b]]` is a real edge object yet invisible to findDanglingLinks (escapes exit 1).
test('findDanglingLinks sees the same wikilink targets parseEdges does', () => {
  assert.equal(findDanglingLinks({ a: 'bounds:: [[Decision_Ghost]]' }).length, 1)
  assert.equal(findDanglingLinks({ a: 'bounds:: [[decision-ghost]]' }).length, 1)
})

test('parsePinned finds only the pinned delivered ids', () => {
  const t = 'delivered:: #936 (pin — invalidates pre-07-08 data) · delivered:: #777 · advances:: #842'
  assert.deepEqual([...parsePinned(t)], [936])
})

test('foldCandidates skips pinned edges and anything inside the horizon', () => {
  const now = '2026-07-09T00:00:00Z'
  const rows = [
    { issue: 936, closedAt: '2026-01-01T00:00:00Z' }, // old but pinned
    { issue: 777, closedAt: '2026-06-26T00:00:00Z' }, // inside 90d
    { issue: 100, closedAt: '2026-01-01T00:00:00Z' }, // old, unpinned → foldable
    { issue: 101, closedAt: null }, // no close date → never folded
  ]
  assert.deepEqual(foldCandidates(rows, new Set([936]), now), [100])
  assert.deepEqual(foldCandidates(rows, new Set(), now, 400), [], 'a wide horizon folds nothing')
})

// The bug that would have bitten an operator: a bare `catch {}` treated EVERY gh failure as a 404,
// so one network blip during `memory-lint` would report all nine edges dead and exit 1.
test('classifyGhError calls only a real 404 "missing"; everything else is "unreachable"', () => {
  assert.equal(classifyGhError('gh: Not Found (HTTP 404)'), 'missing')
  assert.equal(classifyGhError('HTTP 404: Not Found'), 'missing')
  assert.equal(classifyGhError('dial tcp: lookup api.github.com: no such host'), 'unreachable')
  assert.equal(classifyGhError('gh: API rate limit exceeded (HTTP 403)'), 'unreachable')
  assert.equal(classifyGhError('gh auth login required'), 'unreachable')
  assert.equal(classifyGhError('HTTP 502: Bad Gateway'), 'unreachable')
  assert.equal(classifyGhError(undefined), 'unreachable', 'no stderr → never claim the edge is dead')
})

test('findUnclaimed returns candidates, excluding the initiatives own pointer issues', () => {
  const board = [
    { number: 547, labels: ['area:marketing'] }, // claimed
    { number: 920, labels: ['area:marketing'] }, // genuinely unclaimed
    { number: 803, labels: ['area:marketing'] }, // the growth initiative's own pointer issue
    { number: 428, labels: ['area:biz'] }, // a Decision node, not an execution unit
    { number: 999, labels: ['area:dev'] }, // not initiative-ish
  ]
  assert.deepEqual(findUnclaimed(new Set([547]), board), [920])
  assert.ok(NOT_A_SLICE.has(803) && NOT_A_SLICE.has(637) && NOT_A_SLICE.has(428))
})

test('findUnclaimed never reports a claimed issue', () => {
  const board = [{ number: 861, labels: ['area:marketing'] }]
  assert.deepEqual(findUnclaimed(new Set([861]), board), [])
})

// NOT_A_SLICE is a STRUCTURAL exclusion list, not a place to bury judgements. An issue adjudicated
// "not a slice" (e.g. #880, a breadth add that depth-not-breadth constrains rather than advances)
// must keep surfacing, or a dated judgement becomes permanent and un-revisitable.
test('NOT_A_SLICE holds only pointer issues and Decision nodes — never adjudicated exclusions', () => {
  assert.deepEqual([...NOT_A_SLICE].sort((a, b) => a - b), [428, 637, 803])
  for (const adjudicated of [880, 345]) {
    assert.ok(!NOT_A_SLICE.has(adjudicated), `#${adjudicated} is a judgement, not a structural exclusion`)
    assert.deepEqual(
      findUnclaimed(new Set(), [{ number: adjudicated, labels: ['area:biz'] }]),
      [adjudicated],
      'an adjudicated exclusion must keep surfacing as a candidate',
    )
  }
})


// ── #1353: where the bundle lives ────────────────────────────────────────────
// Three inference schemes were tried and each was reproduced selecting a directory that was not the
// bundle while printing `0 findings` at exit 0. Nothing is inferred any more, so what is left to pin is
// the precedence of the two explicit sources and the two ways a misconfiguration must FAIL.

test('resolveMemoryDir prefers the environment over the pointer file', () => {
  assert.equal(resolveMemoryDir('/from/env', '/from/file'), '/from/env')
})

test('resolveMemoryDir falls back to the pointer file, trimming the trailing newline', () => {
  // The file is written by hand or by `echo`, so a trailing newline is the normal case, not the edge.
  assert.equal(resolveMemoryDir(undefined, '/from/file\n'), '/from/file')
  assert.equal(resolveMemoryDir('', '  /from/file  \n'), '/from/file')
})

test('resolveMemoryDir returns null when neither source names a path', () => {
  for (const [env, file] of [[undefined, undefined], ['', ''], ['   ', '\n'], [null, null]]) {
    assert.equal(resolveMemoryDir(env, file), null, `${JSON.stringify([env, file])}`)
  }
})

test('an EMPTY bundle exits 2 instead of reporting all clean', () => {
  // End-to-end on the shipped script, because this guard is the amplifier: every misconfiguration
  // used to arrive as `0 pages` followed by a green tick, which reads as "verified", not "no data".
  const script = fileURLToPath(new URL('./lint-decision-graph.mjs', import.meta.url))
  const empty = mkdtempSync(join(tmpdir(), 'empty-bundle-'))
  let code = 0
  let stderr = ''
  try {
    execFileSync('node', [script], { env: { ...process.env, MEMORY_DIR: empty }, encoding: 'utf8', stdio: 'pipe' })
  } catch (err) {
    code = err.status
    stderr = String(err.stderr)
  }
  assert.equal(code, 2, `expected exit 2, got ${code}`)
  assert.match(stderr, /has no pages/)
})

test('a MEMORY_DIR that does not exist exits 2 and echoes the path it was given', () => {
  const script = fileURLToPath(new URL('./lint-decision-graph.mjs', import.meta.url))
  const missing = join(tmpdir(), 'no-such-bundle-1353')
  let code = 0
  let stderr = ''
  try {
    execFileSync('node', [script], { env: { ...process.env, MEMORY_DIR: missing }, encoding: 'utf8', stdio: 'pipe' })
  } catch (err) {
    code = err.status
    stderr = String(err.stderr)
  }
  assert.equal(code, 2)
  // The path the operator supplied must appear: the previous message described a search that the
  // override had skipped, and never showed what it had actually been handed.
  assert.ok(stderr.includes(missing), stderr)
})

test('resolveMemoryDir expands a leading ~, which is the form every doc shows', () => {
  assert.equal(resolveMemoryDir(undefined, '~/x/memory\n', '/home/u'), '/home/u/x/memory')
  assert.equal(resolveMemoryDir('~', undefined, '/home/u'), '/home/u')
  // Only a LEADING `~/` — a directory legitimately containing a tilde must survive untouched.
  assert.equal(resolveMemoryDir(undefined, '/a/~b/memory', '/home/u'), '/a/~b/memory')
  assert.equal(resolveMemoryDir(undefined, '~weird/memory', '/home/u'), '~weird/memory')
})

test('pointerPathFor resolves to the REPO ROOT, one level above scripts/', () => {
  // Pins the level. Hardcoding the root, or dropping one `dirname`, left the whole suite green:
  // every other test either passes MEMORY_DIR (which short-circuits the pointer) or calls a pure fn.
  assert.equal(pointerPathFor('file:///r/scripts/lint-decision-graph.mjs'), `/r/${POINTER_FILE}`)
})

test('POINTER_FILE is the name .gitignore and .worktreeinclude actually carry', () => {
  // The two files hardcode the literal. A rename here without renaming there leaves the pointer both
  // untracked and un-ignored — i.e. committable, with one machine's absolute path inside it.
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  for (const f of ['.gitignore', '.worktreeinclude']) {
    const lines = readFileSync(join(repoRoot, f), 'utf8').split('\n').map((l) => l.trim())
    assert.ok(lines.includes(POINTER_FILE), `${f} does not list ${POINTER_FILE}`)
  }
})

test('main() resolves the bundle through .memory-dir when MEMORY_DIR is unset', () => {
  // The pure `pointerPathFor` test pins the LEVEL; it does not pin that main() calls it. Applying the
  // same one-`dirname` defect at the CALL SITE, helper untouched, left the whole suite green while the
  // shipped script stopped finding the bundle. This runs the real script through the real pointer file.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ptr-root-')))
  mkdirSync(join(root, 'scripts'))
  const script = join(root, 'scripts', 'lint-decision-graph.mjs')
  copyFileSync(fileURLToPath(new URL('./lint-decision-graph.mjs', import.meta.url)), script)
  copyFileSync(fileURLToPath(new URL('./is-main.mjs', import.meta.url)), join(root, 'scripts', 'is-main.mjs'))
  const bundle = realpathSync(mkdtempSync(join(tmpdir(), 'ptr-bundle-')))
  writeFileSync(join(bundle, 'decision_solo.md'), '---\nname: solo\n---\nNo edges, no links.')
  writeFileSync(join(root, POINTER_FILE), `${bundle}\n`)

  const env = { ...process.env }
  delete env.MEMORY_DIR
  const out = execFileSync('node', [script], { env, encoding: 'utf8', stdio: 'pipe' })
  assert.match(out, /1 pages/, out)
})

test('NON_PAGE_FILES holds the bundle scaffolding and nothing that looks like a page', () => {
  for (const f of ['MEMORY.md', 'log.md', 'README.md']) assert.ok(NON_PAGE_FILES.has(f), f)
  for (const f of ['initiative_growth.md', 'decision_depth_not_breadth.md', 'constraint_solo_capacity.md']) {
    assert.ok(!NON_PAGE_FILES.has(f), f)
  }
})

test('readBundle APPLIES the NON_PAGE_FILES exclusion, not just declares it', () => {
  // Asserting the Set's own literals left the call site unpinned: reverting `readBundle` to a
  // hardcoded MEMORY.md/log.md test kept every test green while the real page count went 149 -> 150
  // and README.md became an un-indexed orphan. This exercises the exclusion where it is applied.
  const dir = mkdtempSync(join(tmpdir(), 'bundle-'))
  writeFileSync(join(dir, 'decision_x.md'), '---\nname: x\n---\nbody')
  for (const f of NON_PAGE_FILES) writeFileSync(join(dir, f), 'scaffolding')
  writeFileSync(join(dir, 'notes.txt'), 'not markdown')
  const stems = Object.keys(readBundle(dir))
  assert.deepEqual(stems, ['decision_x'], `expected only the page, got ${JSON.stringify(stems)}`)
})

const checkedPage = (...fields) => `---\nname: x\nmetadata:\n${fields.map((f) => `  ${f}\n`).join('')}---\n\nbody`
const VERIFIED = 'verified: { by: "human:op", at: "2026-12-29T14:00:00+09:00" }'

test('verificationReport sorts pages into expired, unverified and invalid (#2243)', () => {
  const report = verificationReport({
    decision_fresh: checkedPage(VERIFIED, 'stale_after: "2027-06-29T00:00:00+09:00"'),
    decision_superseded: checkedPage(VERIFIED),
    constraint_expired: checkedPage(VERIFIED, 'stale_after: "2027-01-31T00:00:00+09:00"'),
    reference_undated: checkedPage('type: reference'),
    reference_bad_date: checkedPage(VERIFIED, 'stale_after: "next spring"'),
    reference_no_at: checkedPage('verified: { by: "human:op" }'),
    feedback_out_of_scope: checkedPage('type: feedback'),
  }, '2027-02-01T00:00:00Z')
  assert.deepEqual(report, {
    unverified: ['reference_undated'],
    expired: ['constraint_expired'],
    invalid: ['reference_bad_date', 'reference_no_at'],
  })
})

test('verificationReport expires at the instant itself and ignores fields quoted in the body (#2243)', () => {
  const page = checkedPage(VERIFIED, 'stale_after: "2027-01-31T00:00:00+09:00"')
  assert.deepEqual(verificationReport({ decision_a: page }, '2027-01-30T14:59:59Z').expired, [])
  assert.deepEqual(verificationReport({ decision_a: page }, '2027-01-30T15:00:00Z').expired, ['decision_a'])
  assert.deepEqual(
    verificationReport({ decision_b: `${checkedPage('type: decision')}\n${VERIFIED}` }, '2027-01-01T00:00:00Z').unverified,
    ['decision_b'],
  )
})

const runLint = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-verified-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.md`), text)
  const script = join(dirname(fileURLToPath(import.meta.url)), 'lint-decision-graph.mjs')
  const { status, stdout } = spawnSync('node', [script], { encoding: 'utf8', env: { ...process.env, MEMORY_DIR: dir } })
  return { status, stdout }
}

test('main prints each verification list under its own label and still exits 0 (#2243)', () => {
  const { status, stdout } = runLint({
    reference_undated: checkedPage('type: reference'),
    reference_old: checkedPage(VERIFIED, 'stale_after: "2020-01-01"'),
    reference_bad: checkedPage(VERIFIED, 'stale_after: "next spring"'),
  })
  assert.equal(status, 0)
  assert.match(stdout, /past stale_after, re-check \(1\): reference_old\n/)
  assert.match(stdout, /never verified \(1\): reference_undated\n/)
  assert.match(stdout, /unreadable verified\/stale_after \(1\): reference_bad\n/)
})

test('main prints structural findings last, where memory-autocommit reads them (#2243)', () => {
  const { status, stdout } = runLint({
    decision_a: `${checkedPage('type: decision')}\n[[no_such_page]]`,
    reference_old: checkedPage(VERIFIED, 'stale_after: "2020-01-01"'),
  })
  assert.equal(status, 1)
  assert.match(stdout.trim().split('\n').at(-1), /dangling-wikilink/)
})
