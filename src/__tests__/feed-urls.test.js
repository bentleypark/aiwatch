import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

describe('feed URLs are handed out on the Worker custom domain (#439)', () => {
  it.each([
    'index.html',
    'public/llms.txt',
    'src/utils/constants.js',
    'api/_intro/html-template.ts',
    'api/_is-down/html-template.ts',
    'api/_methodology/html-template.ts',
    'api/is-down-group.ts',
  ])('%s', (file) => {
    const source = readFileSync(resolve(__dirname, '../..', file), 'utf8')
    expect(source).not.toContain('//ai-watch.dev/feed')
  })
})
