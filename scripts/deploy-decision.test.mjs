import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleFiles, changedFiles, decide, liveTag } from './deploy-decision.mjs'

// Input keys in the shape `wrangler deploy --dry-run --metafile` writes them: relative to the config dir.
const WORKER_KEYS = [
  'src/index.ts',
  'src/parsers/statuspage.ts',
  '../api/_shared/substitutes.ts',
  'node_modules/@vercel/blob/dist/index.js',
]
const MISTRAL_KEYS = ['node-built-in-modules:tty', 'src/index.mjs', '../scripts/mistral-browser-run.mjs', '../worker/src/mistral-email.ts']
const worker = (changed) => decide({ changed, inputKeys: WORKER_KEYS, configPath: 'worker/wrangler.toml' })
const mistral = (changed) => decide({ changed, inputKeys: MISTRAL_KEYS, configPath: 'mistral-reader/wrangler.toml' })

test('bundleFiles: repo paths, outside the config dir included; packages and virtual inputs dropped', () => {
  assert.deepEqual([...bundleFiles(WORKER_KEYS, 'worker')], ['worker/src/index.ts', 'worker/src/parsers/statuspage.ts', 'api/_shared/substitutes.ts'])
  assert.deepEqual([...bundleFiles(MISTRAL_KEYS, 'mistral-reader')], ['mistral-reader/src/index.mjs', 'scripts/mistral-browser-run.mjs', 'worker/src/mistral-email.ts'])
})

test('a bundled file outside the Worker directory triggers a deploy', () => {
  assert.deepEqual(worker(['api/_shared/substitutes.ts']), { deploy: true, reasons: ['api/_shared/substitutes.ts'] })
  assert.equal(mistral(['worker/src/mistral-email.ts']).deploy, true)
})

test('a file under the Worker directory that the bundle does not include does not deploy', () => {
  assert.equal(worker(['worker/src/__tests__/alerts.test.ts', 'docs/reference/kv-schema.md', 'src/pages/Overview.jsx']).deploy, false)
  assert.equal(mistral(['worker/src/index.ts']).deploy, false)
})

test('config and lockfile changes deploy — a dependency change never shows up as a bundle input', () => {
  for (const f of ['worker/wrangler.toml', 'worker/package-lock.json', 'worker/package.json', 'package-lock.json', 'package.json']) {
    assert.equal(worker([f]).deploy, true, f)
  }
  assert.equal(mistral(['mistral-reader/package-lock.json']).deploy, true)
  assert.equal(mistral(['worker/wrangler.toml']).deploy, false)
})

test('unknown changes deploy, never "nothing changed"', () => {
  assert.equal(worker(null).deploy, true)
  assert.equal(changedFiles(null, 'abc'), null)
  assert.equal(changedFiles('a', 'b', () => { throw new Error('bad object') }), null)
})

test('changedFiles passes base and head to git diff --name-only and splits the output', () => {
  let seen
  const out = changedFiles('a', 'b', (args) => { seen = args; return 'worker/src/index.ts\napi/x.ts\n' })
  assert.deepEqual(seen, ['diff', '--name-only', 'a', 'b'])
  assert.deepEqual(out, ['worker/src/index.ts', 'api/x.ts'])
})

// Shapes as `wrangler deployments list --json` / `wrangler versions list --json` return them.
const SHA_OLD = 'a'.repeat(40)
const SHA_LIVE = 'b'.repeat(40)
const dep = (created_on, versions) => ({ created_on, versions })
const ver = (id, tag) => ({ id, annotations: tag ? { 'workers/triggered_by': 'version_upload', 'workers/tag': tag } : { 'workers/triggered_by': 'version_upload' } })

test('liveTag: the tag of the 100% version of the NEWEST deployment, whatever the list order', () => {
  const deployments = [
    dep('2026-12-04T10:26:47Z', [{ version_id: 'v2', percentage: 100 }]),
    dep('2026-12-01T14:48:29Z', [{ version_id: 'v1', percentage: 100 }]),
  ]
  const versions = [ver('v1', SHA_OLD), ver('v2', SHA_LIVE)]
  assert.equal(liveTag(deployments, versions), SHA_LIVE)
  assert.equal(liveTag([...deployments].reverse(), versions), SHA_LIVE)
})

test('liveTag: null whenever the live commit cannot be named', () => {
  const one = (versions, split = [{ version_id: 'v2', percentage: 100 }]) => liveTag([dep('2026-12-04T10:26:47Z', split)], versions)
  assert.equal(one([ver('v2')]), null, 'untagged (a local deploy)')
  assert.equal(one([ver('v1', SHA_OLD)]), null, 'live version not in the listed page')
  assert.equal(one([ver('v2', 'release-1')]), null, 'a tag that is not a commit')
  assert.equal(one([ver('v1', SHA_OLD), ver('v2', SHA_LIVE)], [{ version_id: 'v1', percentage: 50 }, { version_id: 'v2', percentage: 50 }]), null, 'split rollout')
  assert.equal(liveTag([], []), null)
  assert.equal(liveTag(null, null), null, 'the list command failed')
})
