// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { ESLint } from 'eslint'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

async function dupeKeySeverities(code) {
  const [result] = await new ESLint({ cwd: root }).lintText(code, { filePath: join(root, 'src', 'probe.js') })
  return result.messages.filter((m) => m.ruleId === 'no-dupe-keys').map((m) => m.severity)
}

describe('no-dupe-keys (#1121)', () => {
  it('is an error for a duplicate key two levels deep', async () => {
    expect(await dupeKeySeverities('export const a = { outer: { k: 1, k: 2 } }\n')).toEqual([2])
  })
  it('reports nothing for distinct keys', async () => {
    expect(await dupeKeySeverities('export const a = { outer: { k: 1, j: 2 } }\n')).toEqual([])
  })
})
