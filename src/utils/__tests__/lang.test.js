import { describe, it, expect } from 'vitest'
import { langFromBrowser } from '../lang'

describe('langFromBrowser', () => {
  it.each([
    ['ko-KR', 'ko'],
    ['ko', 'ko'],
    ['KO-kr', 'ko'],
    ['en-US', 'en'],
    ['en', 'en'],
    ['nl-NL', 'en'],
    ['de-DE', 'en'],
    ['ja-JP', 'en'],
    ['', 'en'],
    [undefined, 'en'],
    [null, 'en'],
  ])('%s → %s', (language, expected) => {
    expect(langFromBrowser(language)).toBe(expected)
  })
})
