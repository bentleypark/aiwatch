#!/usr/bin/env node
// #2107 — does main change what a Worker serves? CI deploys tag each version with its commit
// (`wrangler deploy --tag <sha>`), so the comparison base is the commit LIVE right now, not the
// previous push: a cancelled pending run or a local deploy in between cannot hide a change.
// What counts as a change is read from the bundle's own input list (`--dry-run --metafile`),
// because the bundle reaches outside its directory (aiwatch-worker pulls in api/_shared/*,
// mistral-reader pulls in scripts/* and worker/src/*).
//
//   node scripts/deploy-decision.mjs --config worker/wrangler.toml --metafile meta.json \
//     --deployments deployments.json --versions versions.json
//
// deployments/versions are `wrangler deployments list --json` / `wrangler versions list --json`.
// Decides for the checked-out commit. Prints the reasons and writes `deploy=true|false` and
// `sha=<that commit>` (the deploy's --tag) to $GITHUB_OUTPUT when set.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { isMain } from './is-main.mjs'

// Metafile input keys are relative to the config's directory; turn them into repo paths.
// Virtual inputs (`node-built-in-modules:tty`) and installed packages are not files in a diff —
// a package change reaches the diff as its lockfile, which configFiles() covers.
export function bundleFiles(inputKeys, configDir) {
  const out = new Set()
  for (const key of inputKeys) {
    if (/^[\w-]+:/.test(key)) continue
    const path = posix.normalize(posix.join(configDir, key))
    if (path.split('/').includes('node_modules')) continue
    out.add(path)
  }
  return out
}

export function configFiles(configPath) {
  const dir = posix.dirname(configPath)
  return new Set([configPath, `${dir}/package.json`, `${dir}/package-lock.json`, 'package.json', 'package-lock.json'])
}

// The commit tag of the version serving 100% of traffic, or null when that cannot be named
// (an untagged local deploy, a split rollout, a version outside the listed page).
export function liveTag(deployments, versions) {
  if (!Array.isArray(deployments) || !Array.isArray(versions) || deployments.length === 0) return null
  const latest = deployments.reduce((a, b) => (Date.parse(b.created_on) > Date.parse(a.created_on) ? b : a))
  const full = (latest.versions ?? []).filter((v) => v.percentage === 100)
  if (full.length !== 1) return null
  const tag = versions.find((v) => v.id === full[0].version_id)?.annotations?.['workers/tag']
  return typeof tag === 'string' && /^[0-9a-f]{40}$/.test(tag) ? tag : null
}

export function changedFiles(base, head, git = (args) => execFileSync('git', args, { encoding: 'utf8' })) {
  if (!base) return null
  try {
    return git(['diff', '--name-only', base, head]).split('\n').filter(Boolean)
  } catch {
    return null
  }
}

export function decide({ changed, inputKeys, configPath }) {
  if (changed === null) return { deploy: true, reasons: ['live commit unknown — deploying'] }
  const bundle = bundleFiles(inputKeys, posix.dirname(configPath))
  const config = configFiles(configPath)
  const reasons = changed.filter((f) => bundle.has(f) || config.has(f))
  return { deploy: reasons.length > 0, reasons }
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

if (isMain(import.meta.url)) {
  const configPath = arg('config')
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const inputKeys = Object.keys(JSON.parse(readFileSync(arg('metafile'), 'utf8')).inputs)
  if (inputKeys.length === 0) throw new Error(`empty metafile for ${configPath}`)
  const base = liveTag(readJson(arg('deployments')), readJson(arg('versions')))
  const { deploy, reasons } = decide({ changed: changedFiles(base, head), inputKeys, configPath })
  console.log(`${configPath}: live=${base ?? 'unknown'} deploy=${deploy}`)
  for (const r of reasons) console.log(`  ${r}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${deploy}\nsha=${head}\n`)
}
