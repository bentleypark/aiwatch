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

describe('useLang document language', () => {
  beforeEach(() => {
    localStorage.clear()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    document.documentElement.lang = 'ko'
  })
  afterEach(() => vi.restoreAllMocks())

  async function mount(browserLanguage) {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(browserLanguage)
    vi.resetModules()
    const { act } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { LangProvider, useLang } = await import('../useLang')
    let api
    function Probe() {
      api = useLang()
      return null
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    act(() => root.render(createElement(LangProvider, null, createElement(Probe))))
    return { setLang: (l) => act(() => api.setLang(l)), unmount: () => act(() => root.unmount()) }
  }

  it('declares the language the dashboard opens in', async () => {
    const m = await mount('nl-NL')
    expect(document.documentElement.lang).toBe('en')
    m.unmount()
  })

  it('follows a language switch', async () => {
    const m = await mount('nl-NL')
    m.setLang('ko')
    expect(document.documentElement.lang).toBe('ko')
    m.setLang('en')
    expect(document.documentElement.lang).toBe('en')
    m.unmount()
  })
})
