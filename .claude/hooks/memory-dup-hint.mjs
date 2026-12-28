#!/usr/bin/env node
// PreToolUse(Edit|Write|MultiEdit) — before a NEW memory page is created, list the existing pages that share rare
// identifiers with it (scripts/memory-dup-candidates.mjs), so the writer reads them and updates one
// instead of adding a duplicate. Soft: additionalContext only, never blocks, exits quietly on any fault.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AUDIT_FILE = process.env.HOOK_AUDIT_LOG ? path.resolve(process.env.HOOK_AUDIT_LOG) : path.join(HERE, '..', 'hook-audit.jsonl')
export const MEMORY_PAGE_RE = /\/\.claude\/projects\/[^/]+\/memory\/[^/]+\.md$/
export const MAX_LISTED = 5

function audit(decision, note = '') {
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const esc = String(note).replace(/\p{Cc}+/gu, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  try { fs.appendFileSync(AUDIT_FILE, `{"ts":"${ts}","hook":"memory-dup-hint","decision":"${decision}","note":"${esc}"}\n`) } catch { /* never break the turn */ }
}

/** The text a tool call would put in a new file: Write's content, or an Edit/MultiEdit creating one. Pure. */
export function draftText(toolInput) {
  if (typeof toolInput?.content === 'string') return toolInput.content
  if (Array.isArray(toolInput?.edits)) return toolInput.edits.map((e) => e?.new_string ?? '').join('\n')
  return toolInput?.new_string ?? ''
}

/** The message for the pages a new page overlaps, or null when there are none. Pure. */
export function hintFor(newName, rows) {
  if (!rows.length) return null
  const lines = rows.slice(0, MAX_LISTED).map((r) => `- ${r.page}.md (shares ${r.shared.slice(0, 4).join(', ')})`)
  return [
    `🧠 새 메모리 페이지 ${newName}.md가 기존 페이지와 드문 식별자를 여럿 공유한다:`,
    ...lines,
    '쓰기 전에 위 페이지를 읽어라. 같은 교훈·사실이면 새 페이지를 만들지 말고 기존 페이지를 고쳐라(memory-ingest의 중복 확인). 식별자를 공유하지 않는 중복은 이 목록에 안 나온다.',
  ].join('\n')
}

async function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return }
  const file = path.resolve(input.cwd || process.cwd(), input.tool_input?.file_path ?? '')
  if (!MEMORY_PAGE_RE.test(file.split(path.sep).join('/'))) return
  if (fs.existsSync(file)) return
  let mod, graph
  try {
    mod = await import(pathToFileURL(path.join(HERE, '..', '..', 'scripts', 'memory-dup-candidates.mjs')).href)
    graph = await import(pathToFileURL(path.join(HERE, '..', '..', 'scripts', 'lint-decision-graph.mjs')).href)
  } catch { audit('skip', 'module-missing'); return }
  if (graph.NON_PAGE_FILES.has(path.basename(file))) return
  const name = path.basename(file, '.md')
  let rows
  try { rows = mod.similarTo(name, draftText(input.tool_input), graph.readBundle(path.dirname(file))) } catch { audit('skip', 'bundle-unreadable'); return }
  const msg = hintFor(name, rows)
  if (!msg) { audit('clean', name); return }
  audit('warn', `${name}:${rows.length}`)
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: msg } }))
}

function isEntryPoint() {
  try { return fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1] ?? '') } catch { return false }
}
if (isEntryPoint()) main().catch(() => {})
