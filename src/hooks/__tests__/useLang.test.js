import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

async function firstLang(browserLanguage) {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(browserLanguage)
  vi.resetModules()
  const { LangProvider, useLang } = await import('../useLang')
  let lang
  function Probe() {
    lang = useLang().lang
    return null
  }
  renderToStaticMarkup(createElement(LangProvider, null, createElement(Probe)))
  return lang
}

describe('useLang initial language', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('opens in English for a browser language that is neither English nor Korean', async () => {
    expect(await firstLang('nl-NL')).toBe('en')
  })

  it('opens in Korean for a Korean browser', async () => {
    expect(await firstLang('ko-KR')).toBe('ko')
  })

  it('keeps a stored choice over the browser language', async () => {
    localStorage.setItem('aiwatch-lang', 'ko')
    expect(await firstLang('nl-NL')).toBe('ko')
  })
})
