import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// #1395 — the `index.ts` cron-handler seam for the workflow_dispatch call site, in the idiom
// `client-poll-wiring.test.ts` / `feed-poll-instrumentation-wiring.test.ts` established.
//
// ALREADY COVERED WITHOUT THIS FILE, and deliberately not re-asserted:
//   - The dispatch/cooldown LOGIC (fail-cooldown on a thrown fetch, cooldown values) is unit-tested
//     against `maybeDispatchWorkflow` directly in `workflow-dispatch.test.ts`. What that function is CALLED WITH from the actual cron handler is
//     not — see the source scan below.
//
// WHY THE SOURCE SCAN: this is a cron-only side effect with no return value and no observable
// synchronous behavior change — deleting the `ctx.waitUntil(maybeDispatchWorkflow(env, ...))` call
// (with or without the import) still satisfies `tsc` (no `noUnusedLocals`) and stays green on every
// other worker test, since nothing else asserts the scheduled handler dispatches these workflows at
// all.
const SRC = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8')
// Strip comments so a mutation cannot hide behind a mention of the token it removed.
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((l) => !l.trim().startsWith('//'))
  .map((l) => l.replace(/\s\/\/.*$/, ''))
  .join('\n')

// Scope to the `scheduled` handler only — a call site anywhere else in this large file would not
// actually run on the Worker's */5 cron, which is the whole point of #629/#1395.
const scheduledStart = CODE.indexOf('async scheduled(')
const scheduledEnd = CODE.indexOf('async fetch(', scheduledStart)
const SCHEDULED_BODY = CODE.slice(scheduledStart, scheduledEnd)

describe('#1395 dispatch call-site wiring (scheduled handler)', () => {
  it('the scheduled handler exists where expected (sanity check on the slice above)', () => {
    expect(scheduledStart, 'no async scheduled( found').toBeGreaterThan(-1)
    expect(scheduledEnd, 'no async fetch( found after scheduled(').toBeGreaterThan(scheduledStart)
  })

  it('dispatches DeepSeek from inside the scheduled handler', () => {
    expect(SCHEDULED_BODY).toContain('maybeDispatchWorkflow(env, DEEPSEEK_DISPATCH_CONFIG)')
  })

  it('the dispatch call is wrapped in ctx.waitUntil — a bare (un-awaited, un-waited) call would be dropped on isolate teardown', () => {
    const idx = SCHEDULED_BODY.indexOf('maybeDispatchWorkflow(env, DEEPSEEK_DISPATCH_CONFIG)')
    const waitUntil = SCHEDULED_BODY.lastIndexOf('ctx.waitUntil(', idx)
    expect(waitUntil, 'no ctx.waitUntil( before the DeepSeek dispatch').toBeGreaterThan(-1)
    // The waitUntil must not belong to some earlier, unrelated call.
    expect(idx - waitUntil).toBeLessThan(80)
  })

  it('the module-level import brings in the config', () => {
    const importLine = CODE.split('\n').find((l) => l.includes("from './workflow-dispatch'"))
    expect(importLine, 'no import from workflow-dispatch').toBeTruthy()
    expect(importLine).toContain('DEEPSEEK_DISPATCH_CONFIG')
    expect(importLine).toContain('maybeDispatchWorkflow')
  })
})
