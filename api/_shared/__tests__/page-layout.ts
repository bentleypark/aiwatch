/** Puts a rendered page's own stylesheets and body markup (scripts removed) into the test document,
 *  so getComputedStyle answers with the page's cascade. */
export function loadPageLayout(html: string): void {
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
  const body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/)?.[1] ?? '').replace(/<script[\s\S]*?<\/script>/g, '')
  document.head.innerHTML = `<style>${styles}</style>`
  document.body.innerHTML = body
}

export function clearPageLayout(): void {
  document.head.innerHTML = ''
  document.body.innerHTML = ''
}
