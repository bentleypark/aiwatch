// SSR HTML template for the /methodology page (#673).
//
// Public, indexable explainer of how AIWatch measures AI service reliability.
// Mirrors api/_intro/html-template.ts conventions: inline <style> in <head>, inline
// KO/EN i18n + a client-side setLang() toggle, the shared Consent Mode v2 + cookie
// banner, dark theme + design tokens, mono headings.
//
// CSP-aware (#482): NO inline onclick=/onerror=/onmouseover= attributes anywhere.
// All interactivity (the KO/EN toggle + the GA4 link-click events) is wired via
// addEventListener inside the single inline <script> block using data-attributes +
// delegated listeners, so this page stays off the Phase-2 inline-handler refactor list.

import { CONSENT_INIT_COMMENT, consentInitScript } from '../_shared/consent-init'
import { clarityInitScript } from '../_shared/clarity'
import { cookieBannerHtml } from '../_shared/cookie-banner'
import { nonceAttr } from '../_shared/csp-nonce'

export function renderMethodologyPage(nonce?: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>How AIWatch Works — Methodology | AIWatch</title>
${CONSENT_INIT_COMMENT}
${consentInitScript(nonce)}
${clarityInitScript(nonce)}
<meta name="description" content="Transparent, independent measurement of AI service reliability. How AIWatch determines status, computes uptime and the AIWatch Score, and — explicitly — what we can't measure and why. 57 services, polled every 5 min.">
<meta name="robots" content="index, follow">
<meta property="og:type" content="website">
<meta property="og:url" content="https://ai-watch.dev/methodology">
<meta property="og:title" content="How AIWatch Works — Methodology | AIWatch">
<meta property="og:description" content="Transparent, independent measurement of AI service reliability. We publish what we can measure — and are explicit about what we can't.">
<meta property="og:image" content="https://ai-watch.dev/og-intro.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:locale" content="en_US">
<meta property="og:site_name" content="AIWatch">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="How AIWatch Works — Methodology | AIWatch">
<meta name="twitter:description" content="Transparent, independent measurement of AI service reliability. We publish what we can measure — and are explicit about what we can't.">
<meta name="twitter:image" content="https://ai-watch.dev/og-intro.png">
<link rel="canonical" href="https://ai-watch.dev/methodology">
<meta name="theme-color" content="#080c10">
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "TechArticle",
  "headline": "How AIWatch Works — Methodology",
  "description": "Transparent, independent measurement of AI service reliability: status determination, uptime, the AIWatch Score, latency probing, incident counting, and the limits of what is measurable.",
  "url": "https://ai-watch.dev/methodology",
  "author": { "@type": "Organization", "name": "AIWatch", "url": "https://ai-watch.dev" },
  "publisher": { "@type": "Organization", "name": "AIWatch", "url": "https://ai-watch.dev" },
  "mainEntityOfPage": "https://ai-watch.dev/methodology"
}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@300;400;500;600&family=IBM+Plex+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg0: #080c10; --bg1: #0d1117; --bg2: #161b22; --bg3: #1c2128;
    --text0: #e6edf3; --text1: #adbac7; --text2: #8b949e;
    --green: #3fb950; --green-dim: #1a3d25;
    --blue: #58a6ff; --amber: #e86235; --yellow: #faa72a; --red: #f85149;
    --purple: #a78bfa; --teal: #39c5cf;
    --border: #30363d;
    --font-mono: 'IBM Plex Mono', monospace;
    --font-sans: 'IBM Plex Sans', sans-serif;
  }
  html { scroll-behavior: smooth; }
  body { background: var(--bg0); color: var(--text0); font-family: var(--font-sans); font-size: 15px; line-height: 1.7; -webkit-font-smoothing: antialiased; }
  .page-wrap { overflow-x: clip; max-width: 100vw; }
  a { color: inherit; text-decoration: none; }

  /* NAV */
  .topnav { position: sticky; top: 0; z-index: 100; background: rgba(8,12,16,0.85); backdrop-filter: blur(12px); border-bottom: 1px solid var(--border); padding: 0 24px; height: 56px; display: flex; align-items: center; justify-content: space-between; }
  .nav-logo { display: flex; align-items: center; gap: 10px; font-family: var(--font-mono); font-size: 15px; font-weight: 600; letter-spacing: -0.3px; color: var(--text0); }
  .nav-logo .nav-word { color: var(--text0); }
  .nav-logo .nav-green { color: var(--green); }
  .nav-logo img { border-radius: 4px; display: block; }
  .nav-right { display: flex; align-items: center; gap: 20px; }
  .nav-links { display: flex; align-items: center; gap: 20px; }
  .nav-links a { font-size: 13px; color: var(--text2); transition: color 0.2s; }
  .nav-links a:hover { color: var(--text0); }
  .lang-toggle { display: flex; background: var(--bg2); border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .lang-btn { font-family: var(--font-mono); font-size: 11px; padding: 5px 10px; cursor: pointer; border: none; background: transparent; color: var(--text2); transition: all 0.2s; }
  .lang-btn.active { background: var(--green); color: var(--bg0); font-weight: 500; }
  .nav-cta { background: var(--green); color: var(--bg0) !important; font-size: 13px !important; font-weight: 500; padding: 6px 16px; border-radius: 6px; transition: opacity 0.2s !important; white-space: nowrap; }
  .nav-cta:hover { opacity: 0.85; }

  /* DOC HEADER (compact — replaces the landing-style hero; this is a reference doc, not a marketing page) */
  .doc-header { border-bottom: 1px solid var(--border); }
  .doc-header-inner { max-width: 1080px; margin: 0 auto; padding: 40px 40px 30px; }
  .hero-badge { display: inline-flex; align-items: center; gap: 8px; background: var(--green-dim); border: 1px solid rgba(63,185,80,0.3); color: var(--green); font-family: var(--font-mono); font-size: 11px; padding: 4px 14px; border-radius: 20px; margin-bottom: 16px; letter-spacing: 0.06em; }
  .doc-header h1 { font-size: clamp(25px, 3.2vw, 34px); font-weight: 600; line-height: 1.2; margin-bottom: 12px; }
  .doc-header h1 em { font-style: normal; color: var(--green); }
  .doc-header .tagline { font-size: 15px; color: var(--text1); max-width: 700px; margin-bottom: 10px; }
  .doc-header .meta-line { font-family: var(--font-mono); font-size: 12px; color: var(--text2); margin-bottom: 10px; }
  .doc-header .principle { font-size: 13px; color: var(--text1); }
  .doc-header .principle strong { color: var(--green); font-weight: 500; }

  /* DOC LAYOUT — sticky sidebar "on this page" TOC + content column (Artificial-Analysis-style reference doc) */
  .doc-layout { max-width: 1080px; margin: 0 auto; display: grid; grid-template-columns: 224px minmax(0, 1fr); align-items: start; }
  .toc-side { position: sticky; top: 56px; align-self: start; max-height: calc(100vh - 56px); overflow-y: auto; padding: 34px 16px 34px 40px; }
  .toc-nav .toc-label { display: block; font-family: var(--font-mono); font-size: 10px; color: var(--green); letter-spacing: 0.1em; text-transform: uppercase; margin-bottom: 12px; padding-left: 10px; }
  .toc-nav ul { list-style: none; display: flex; flex-direction: column; gap: 1px; margin: 0; padding: 0; }
  .toc-nav li { padding: 0; }
  .toc-nav li::before { content: none; }
  .toc-nav a { display: block; font-family: var(--font-mono); font-size: 12px; line-height: 1.45; color: var(--text2); padding: 7px 10px; border-left: 2px solid transparent; transition: color 0.2s, border-color 0.2s, background 0.2s; }
  .toc-nav a:hover { color: var(--text0); }
  .toc-nav a.active { color: var(--green); border-left-color: var(--green); background: rgba(63,185,80,0.07); }
  .doc-content { min-width: 0; border-left: 1px solid var(--border); }
  .doc-content .section { max-width: 760px; margin: 0; padding: 48px 40px; }

  /* SECTIONS */
  .section { max-width: 880px; margin: 0 auto; padding: 56px 40px; border-bottom: 1px solid var(--border); scroll-margin-top: 72px; }
  #detection { scroll-margin-top: 72px; }
  .section-label { font-family: var(--font-mono); font-size: 11px; color: var(--green); letter-spacing: 0.1em; text-transform: uppercase; margin-bottom: 10px; }
  .section h2 { font-size: 26px; font-weight: 600; margin-bottom: 14px; overflow-wrap: break-word; }
  .section h3 { font-size: 16px; font-weight: 600; margin: 28px 0 10px; color: var(--text0); }
  .section p { font-size: 14px; color: var(--text1); margin-bottom: 14px; }
  .section p.lead { font-size: 15px; color: var(--text0); }
  .section ul { list-style: none; margin: 0 0 14px; padding: 0; }
  .section ul li { font-size: 14px; color: var(--text1); padding: 5px 0 5px 18px; position: relative; }
  .section ul li::before { content: '–'; position: absolute; left: 0; color: var(--green); }
  .section ul li strong { color: var(--text0); font-weight: 500; }
  .note { font-size: 13px; color: var(--text2); font-style: italic; margin-top: 6px; }
  .note a, .section p a { color: var(--blue); text-decoration: underline; text-underline-offset: 2px; font-style: normal; }
  .note a:hover, .section p a:hover { opacity: 0.8; }

  /* CHAINS (ordered priority steps) */
  .chain { display: flex; flex-direction: column; gap: 8px; margin: 18px 0; }
  .chain-step { background: var(--bg2); border: 1px solid var(--border); border-left: 3px solid var(--green); border-radius: 6px; padding: 12px 14px; }
  .chain-step .cs-num { font-family: var(--font-mono); font-size: 10px; color: var(--green); letter-spacing: 0.08em; text-transform: uppercase; margin-bottom: 4px; }
  .chain-step .cs-title { font-size: 14px; font-weight: 500; color: var(--text0); margin-bottom: 3px; }
  .chain-step .cs-body { font-size: 13px; color: var(--text2); line-height: 1.6; }

  /* FORMULA BLOCK */
  .formula { font-family: var(--font-mono); font-size: 13px; color: var(--text0); background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; margin: 12px 0; overflow-x: auto; }
  .formula .fl-sub { color: var(--text2); font-size: 12px; }

  /* SCORE COMPONENT CARDS */
  .score-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 18px 0 24px; }
  .score-card { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 14px; text-align: center; }
  .score-card .sc-max { font-family: var(--font-mono); font-size: 22px; font-weight: 600; }
  .score-card .sc-label { font-family: var(--font-mono); font-size: 10px; color: var(--text2); text-transform: uppercase; letter-spacing: 0.04em; margin-top: 2px; }
  .sc-uptime .sc-max { color: var(--green); }
  .sc-inc .sc-max { color: var(--blue); }
  .sc-rec .sc-max { color: var(--teal); }
  .sc-resp .sc-max { color: var(--purple); }

  .subscore { background: var(--bg1); border: 1px solid var(--border); border-radius: 10px; padding: 18px 20px; margin: 16px 0; }
  .subscore h3 { margin-top: 0; }

  /* TABLES */
  .tbl-wrap { overflow-x: auto; margin: 14px 0; -webkit-overflow-scrolling: touch; }
  table.tbl { width: 100%; border-collapse: collapse; min-width: 360px; }
  table.tbl th { font-family: var(--font-mono); font-size: 11px; font-weight: 500; color: var(--text2); text-align: left; padding: 9px 14px; border-bottom: 1px solid var(--border); white-space: nowrap; }
  table.tbl td { font-size: 13px; padding: 9px 14px; border-bottom: 1px solid var(--border); color: var(--text1); vertical-align: top; }
  table.tbl td:first-child { color: var(--text0); }
  table.tbl tr:last-child td { border-bottom: none; }
  table.tbl.mono td, table.tbl.mono th { font-family: var(--font-mono); }
  .na { color: var(--amber); font-family: var(--font-mono); font-size: 12px; white-space: nowrap; }

  /* COVERAGE / LIMITS callout */
  .limits { background: rgba(232,98,53,0.07); border: 1px solid rgba(232,98,53,0.35); border-radius: 10px; padding: 16px 18px; margin: 20px 0; }
  .limits .limits-label { font-family: var(--font-mono); font-size: 10px; color: var(--amber); letter-spacing: 0.1em; text-transform: uppercase; margin-bottom: 8px; display: flex; align-items: center; gap: 6px; }
  .limits p, .limits li { color: var(--text1); }
  .limits ul li::before { content: '⚠'; color: var(--amber); font-size: 11px; }

  /* GRADES */
  .grades { display: flex; flex-direction: column; gap: 8px; margin: 14px 0; }
  .grade-row { display: flex; align-items: center; gap: 12px; }
  .grade-badge { width: 56px; text-align: center; font-family: var(--font-mono); font-size: 11px; font-weight: 500; border-radius: 4px; padding: 4px 0; color: var(--bg0); }
  .g-excellent { background: var(--green); }
  .g-good { background: #7ec699; color: var(--bg0); }
  .g-fair { background: var(--yellow); }
  .g-degrading { background: var(--amber); }
  .g-unstable { background: var(--red); }
  .grade-name { font-family: var(--font-mono); font-size: 13px; color: var(--text1); }

  /* INDEPENDENCE highlight */
  .indep { background: linear-gradient(180deg, var(--bg1), var(--bg0)); }
  .indep-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin: 18px 0; }
  .indep-card { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 18px; }
  .indep-card .ic-title { font-size: 14px; font-weight: 600; color: var(--text0); margin-bottom: 6px; display: flex; align-items: center; gap: 8px; }
  .indep-card .ic-body { font-size: 13px; color: var(--text2); line-height: 1.6; }
  .indep-card .ic-icon { font-size: 15px; }

  /* FOOTER */
  footer { border-top: 1px solid var(--border); padding: 24px; }
  .footer-inner { max-width: 880px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
  .footer-left { font-size: 13px; color: var(--text2); font-family: var(--font-mono); }
  .footer-links { display: flex; gap: 20px; flex-wrap: wrap; }
  .footer-links a { font-size: 13px; color: var(--text2); transition: color 0.2s; }
  .footer-links a:hover { color: var(--text0); }

  /* Below the sidebar breakpoint, collapse the TOC into a sticky horizontal jump-bar */
  @media (max-width: 860px) {
    .doc-layout { display: block; }
    .toc-side { position: sticky; top: 56px; z-index: 90; max-height: none; overflow-x: auto; overflow-y: hidden; padding: 0 20px; background: rgba(13,17,23,0.92); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); }
    .toc-nav .toc-label { display: none; }
    .toc-nav ul { flex-direction: row; gap: 2px; }
    .toc-nav a { white-space: nowrap; border-left: none; border-bottom: 2px solid transparent; padding: 11px 10px; }
    .toc-nav a.active { border-left: none; border-bottom-color: var(--green); background: transparent; }
    .doc-content { border-left: none; }
    .doc-content .section { max-width: none; scroll-margin-top: 108px; }
    #detection { scroll-margin-top: 108px; }
  }
  @media (max-width: 768px) {
    .nav-links { display: none; }
    .nav-right { gap: 10px; }
    .doc-header-inner { padding: 32px 20px 24px; }
    .doc-content .section { padding: 40px 20px; }
    .section h2 { font-size: 21px; }
    .score-grid { grid-template-columns: repeat(2, 1fr); }
    .indep-grid { grid-template-columns: 1fr; }
    .footer-inner { flex-direction: column; align-items: flex-start; gap: 16px; }
  }
</style>
</head>
<body>
<div class="page-wrap">
<nav class="topnav">
  <div class="nav-logo">
    <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAAIAAwAEN2eGb4AAAAHdElNRQfqAx4GGx+s3nLlAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTAzLTMwVDA2OjI2OjIxKzAwOjAwn2T7zQAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0wMy0zMFQwNjoyNjoyMSswMDowMO45Q3EAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMDMtMzBUMDY6Mjc6MzErMDA6MDCaRAkOAAAHl0lEQVRYw12XS28kVxXHf+fcW9Vlu9tu29OMx5OZJEwyKGIUKURBCg8lQiJkxSKKFCGBEAvEN8g6iD0rWMCOj8AOsSEhC4QiGEVkEoiTeWQm9sx4/Br3u6vuYXFvVbfT8m1X9a265/0//yOAAYgI4hziHM5nqCqiiojinAOB9IWZET+GBWt+MwuEELBQYWaEECBY3AsVWAAzmtcB3whPAtU5xDtEFBFBVTFAEEQEY+FtAzQpFuJTqkJAMQuICXiBKgCKBYCAYKQ/fGOYCGgUKoB4iQekfc0doQxYMCyE2n5MDFGNXrGontXKSVoaL8QEQ9Je1EAb10oSpoIBoYzuDKHCCPiWJ4SKUFXR1RYaBUwNy4UgRvoVJCljjUqYfkVWDIEkTeODIYTkkOhyDNSMwdFpil8KghiSK8WFFpdeeIL9Wwec7JxgI5vH2axOGxqfawqXCWAoyWkWYhLF60CoorUhBKqqoqrKdB+XWcC80bu2wa/feZuX3/gWrIJp8kE6q1Z6njo2D42kJASJXrEoXESwxgPWZL3VlklMaDEox4FJ6ONMIBBXk+bSuB9Ne5zd8ulkLClhZvFhAatCjJfMXWi1K0UwCxRZi5EbsXFuHcmVOscaIcx1WNQHifIUW3goRCusAqoUbzW0q7ieh9ZiAhmmsNpd5Yv9L1ldX6XVzqPyCr6Vod7NjzeLsQ/WeMnM6ipY0LC2VmKRSkd45Scv89O33yS/kINL2ayCOOhudvjvxzeZllPaG8uYi+/7Ise3snkZisT/TlmUqWcE6/y6LiVdclz55mWuPX8Vv+zrN+JrmbK+2eXOjV2OH56w2dtIZwjjwZDZdIqopsqTxu3zJBS0AY16LYKHF1qdFlIIB9NDOmvtCFBOwAnZckZ3bY1Hd47Y/+KQre0eZCCFol2HtBUySWFJSJryJ9pnqNTAkGInTpBM0cKhy561XofR6ZhbO/fobW9GF6sgXlhaLUCM470Tdu/cp9tbxS07fNfz+i9e5eqrV9CVeJa0HGSKOE2JHS31tcXiFMkd0lKkUKSlaMvxtac2ebh3wMlRn/NP9LjR3sEmARDavTbD6YjR4zGP9o4ovpuTd3La60u88uOXaP+zzc0bd6kGFTYJhAnY1JCpgAkWLJWhAzLQFcF3M4rzLbavbjE4HXDx2R67O/sc7B3znR++yMUXz7O5sc5H73/K5laXweMhs0FJX/soyupWm6effYLPv7zD+laHyy9v4cnY/WSP0YMx1cAIw4QnFXhZFtyap9hu0Xl6mc6lFS480+OXr/2K67c/4PPPbrK794Bxf0K+5nn9Z99nq9vj5s0vOLe1wePDU0KomE6M/mDAxee3+Pqzl7n+wcdcvNzjzZ+/xgsXXuKPf/0Dd3f2GDwc0r87ZHBnxOzhFG8joyxLhiNjcr/k+D9DDrb6/PbG7zncP+bRzhGTwynkQjWouPrS09zb26W9tkJnrc3n129jQ6MsKx7dP+S5b18hG3s+fe82Hw0/5cPn/se72x/w2Yc36e8NKfszqn5JNahgbHiCwQxCvyKMjNnRjPGDCYc3jiNEVwnaMvjw75+wu/eA7SsX2H7qPJ3NFY4OTyBAGAf2vzzgjWs/4m9/+QeP750STkpu7Y647e9iE8OmFVYaTANUBpXV3VCafmAlkUAkCLaaKwS48d4Oel35wVvf48krFymKFv3jIZJ6wP7dAwb3h+xcv0U4LaEWSoL1KqFgsLpPoUaCR4ubiY7MgQNBVBAUKRVGwsN7B1x66gIWYDYt0cyj6ji+85jf/eZPfPb+LRgnhLO4BJ2joWpCx1j5Dd9rQAIB0YYjivORpnmHqOPw6DEbG12mZUmlguQe8Z5qaOz9+yGTg1nEa5PEsKRhRV/9eGmIXaJgNUhIJKSignjFVNDcoYUykZJWllHmhq7k6JIRLHa2EP2NiTWNq+aR4lKjq/3fMKKmMwjqHUtrHcaD0RygMkWyqIC0FF12rBYbdM8fkm/kWD9QmiXKBYGFzpf6mgWL3daIIQgViOCjNgsdwmA2niIa8V6yJDRTdMmjKw7D8+d/vcvAleTn2oRBdGJ1OiUyC4MyzJOtMgSJ1PwrLdmJ8A4i0VKnSOYwB9JySOHQFYfv5Li1nOxcQXGxTfsbm+iT61x65hrTdklVTqPpTtBMwUWFTQxxLiWczV2/QFS1KUOJFtedCydIHhWKzUlxSx4tXBTgMgpX4IocWc6QwqNFnazJGOfimWdy72wiCoLFwcSBj1mvPlnR8lEJr2gr3uuyR1c8fiMn2yioDqeUR1NmJxOqQUkYlVTjGZSBkMJgZcDKCqoQ8SCEhhEJYKKCiMbBxLkmHHjF5T5VQSQg4iKVlUzQwmNTQ02pxhU2DYRpSZhVUBlhVsYhJgSsViYJrxVYIKUBCYJJqEkcmFEFi8ooMNE4cEgsKfUakROw0uKwEwyrosU2i/Q9ol9I9Dwk8mNnearU7Fc00agIHnFmXOB0CwUjmkisJfiuS7wK0dIqzGeCNElJomA1c58rsPgl8yWyeE8DLo0CyRoL9fBhZxlwzYvN5oPtwnwrZ2/r8xOCpUF1TqFqyfWzcsaa5mIhxgunNdPZ4uf/xYAMxFaxEJwAAAAASUVORK5CYII=" alt="AIWatch" width="28" height="28">
    <span class="nav-word">AI<span class="nav-green">Watch</span></span>
  </div>
  <div class="nav-right">
    <div class="nav-links">
      <a href="/reports/" data-i18n="nav.report">Monthly Report</a>
      <a href="https://github.com/bentleypark/aiwatch" data-i18n="nav.github" data-ga="click_github" data-ga-loc="methodology_nav">GitHub</a>
    </div>
    <div class="lang-toggle">
      <button type="button" class="lang-btn" data-lang="ko">KO</button>
      <button type="button" class="lang-btn active" data-lang="en">EN</button>
    </div>
    <a href="https://ai-watch.dev" class="nav-cta" data-i18n="nav.cta" data-ga="click_dashboard" data-ga-loc="methodology_nav">Dashboard →</a>
  </div>
</nav>

<!-- DOC HEADER (compact) -->
<header class="doc-header">
  <div class="doc-header-inner">
    <div class="hero-badge"><span data-i18n="hero.badge">METHODOLOGY</span></div>
    <h1 data-i18n="hero.title">How AIWatch <em>Works</em> — Methodology</h1>
    <p class="tagline" data-i18n="hero.tagline">Independent, transparent measurement of AI service reliability — no account, no PII.</p>
    <p class="meta-line" data-i18n="hero.meta">57 services · polled every 5 min</p>
    <p class="principle" data-i18n="hero.principle"><strong>We publish what we can measure — and are explicit about what we can't.</strong></p>
  </div>
</header>

<!-- DOC LAYOUT: sticky sidebar "on this page" TOC + content column -->
<div class="doc-layout">
<aside class="toc-side">
  <nav class="toc-nav" aria-label="On this page">
    <span class="toc-label" data-i18n="toc.onthispage">// on this page</span>
    <ul>
      <li><a href="#sources" data-i18n="toc.sources">What we measure</a></li>
      <li><a href="#status" data-i18n="toc.status">Status</a></li>
      <li><a href="#uptime" data-i18n="toc.uptime">Uptime</a></li>
      <li><a href="#latency" data-i18n="toc.latency">Latency</a></li>
      <li><a href="#incidents" data-i18n="toc.incidents">Incidents · MTTR · Detection</a></li>
      <li><a href="#score" data-i18n="toc.score">AIWatch Score</a></li>
      <li><a href="#independence" data-i18n="toc.independence">Independence · Privacy</a></li>
    </ul>
  </nav>
</aside>
<main class="doc-content">

<!-- §1 WHAT WE MEASURE -->
<section class="section" id="sources">
  <p class="section-label">// 01</p>
  <h2 data-i18n="s1.title">What we measure</h2>
  <p class="lead" data-i18n="s1.lead">AIWatch polls 57 AI services — 17 LLM APIs, 7 coding agents, 5 voice, 10 inference & infra, 2 search, 3 observability, 2 video, 2 image, 3 app builders, and 6 AI apps — up to every 5 minutes. The dashboard and the “Is X Down?” pages show times in your time zone.</p>
  <h3 data-i18n="s1.sourcesTitle">Data sources</h3>
  <p data-i18n="s1.sourcesDesc">Status, incident, and uptime data are all collected from each service's official status page. The provider's published data is the primary source, and we never fill a missing value with our own estimate — how a missing official uptime is handled is covered in the <a href="#uptime">Uptime section</a> below. Provider status sources are ordered by the number of monitored services that use them; AIWatch direct measurement is listed separately at the end.</p>
  <ul>
    <li><strong>Atlassian Statuspage</strong> <span data-i18n="s1.src.atlassian">— 22 services</span></li>
    <li><strong>incident.io</strong> <span data-i18n="s1.src.incidentio">— 15 services, per-component incidents + impact</span></li>
    <li><strong>Better Stack</strong> <span data-i18n="s1.src.betterstack">— 7 services, incident RSS + uptime JSON</span></li>
    <li><strong>RSS incident feeds</strong> <span data-i18n="s1.src.rss">— 3 services: Azure Status (Azure OpenAI) · SpaceXSI (status.x.ai) · Grok</span></li>
    <li><strong>Flashduty</strong> <span data-i18n="s1.src.flashduty">— 2 services: normalized DeepSeek API · DeepSeek App feed</span></li>
    <li><strong>Google Cloud Status · AI Studio Status</strong> <span data-i18n="s1.src.gcloud">— 2 services: Gemini API, AI Studio</span></li>
    <li><strong>Instatus</strong> <span data-i18n="s1.src.instatus">— 2 services: fal.ai · Lyceum, component health + uptime</span></li>
    <li><strong>AWS Health Dashboard</strong> <span data-i18n="s1.src.awshealth">— 1 service: Amazon Bedrock public events JSON API</span></li>
    <li><strong>Rootly</strong> <span data-i18n="s1.src.rootly">— 1 service: Mistral, incidents and per-day outage segments read through a <strong>browser</strong>. Only a day the page labels “Major outage” is weighted as a full outage (1.0); other marked days are weighted 0.3. An incident the outage chart does not mark is scored as minor. An incident is shown only when the components the page marks it as impacting include one on the card (one whose impacted components cannot be matched to any page component is judged by its title)</span></li>
    <li><strong>Cloudflare Status v3</strong> <span data-i18n="s1.src.cloudflare">— 1 service: Replicate exact-component health and attributed incidents (active + resolved)</span></li>
    <li><strong>Datadog Status Page</strong> <span data-i18n="s1.src.datadog">— 1 service: OpenRouter component health + incidents</span></li>
    <li><strong>Direct RTT probes</strong> <span data-i18n="s1.src.probe">— direct measurement of 43 AI service endpoints</span></li>
  </ul>
  <h3 data-i18n="s1.secTitle">Security-issue monitoring</h3>
  <p data-i18n="s1.secDesc">On a track separate from status & reliability, we also track security issues affecting the AI stack, aggregated into the <strong>monthly report</strong>. This data does not feed the AIWatch Score or incident counts.</p>
  <ul>
    <li><strong>OSV.dev</strong> <span data-i18n="s1.sec.osv">— SDK vulnerabilities (24 tracked PyPI · npm packages), enriched via GitHub Advisories</span></li>
    <li><strong>NVD</strong> <span data-i18n="s1.sec.nvd">— first-party product CVEs (Claude Code, Codex, ChatGPT app, …)</span></li>
    <li><strong>Hacker News</strong> <span data-i18n="s1.sec.hn">— security news about AI services (Algolia search API)</span></li>
  </ul>
</section>

<!-- §2 STATUS DETERMINATION -->
<!-- #937 — these cards MIRROR docs/reference/status-determination.md (the canonical rules). When a
     status-determination rule changes user-visibly, update these cards in the SAME commit. The
     git-mutation-gate.sh hook nudges when the rules doc is staged without this file (the #934 drift). -->
<section class="section" id="status">
  <p class="section-label">// 02</p>
  <h2 data-i18n="s2.title">Status determination</h2>
  <p class="lead" data-i18n="s2.lead">Per-service status is resolved by a layered priority chain and shown as <strong>Operational · Partial · Degraded · Down · Unknown</strong>. Unknown does not mean the service is impaired — it means AIWatch could not read the official status page for that provider, so it cannot confirm the status either way. Rules apply top-to-bottom and stop at the first match.</p>
  <div class="chain">
    <div class="chain-step">
      <div class="cs-num">1 · <span data-i18n="s2.1.tag">worst-of</span></div>
      <div class="cs-title" data-i18n="s2.1.title">Multi-component worst-of</div>
      <div class="cs-body" data-i18n="s2.1.body">When a user-facing surface spans multiple components (e.g. Grok Build (Cursor) IDE + Cloud Agents + Terminal UI), the worst of their statuses becomes the badge (Down > Degraded > Operational).</div>
    </div>
    <div class="chain-step">
      <div class="cs-num">2 · <span data-i18n="s2.2.tag">component match</span></div>
      <div class="cs-title" data-i18n="s2.2.title">Component match</div>
      <div class="cs-body" data-i18n="s2.2.body">If the service has a designated primary component, use that component's status.</div>
    </div>
    <div class="chain-step">
      <div class="cs-num">3 · <span data-i18n="s2.3.tag">overall indicator</span></div>
      <div class="cs-title" data-i18n="s2.3.title">Overall-indicator fallback</div>
      <div class="cs-body" data-i18n="s2.3.body">If no component is found, fall back to the page's overall indicator — but if no relevant unresolved incidents remain after filtering, treat as operational. This prevents cross-contamination on shared status pages (e.g. a ChatGPT incident shouldn't affect OpenAI API status).</div>
    </div>
    <div class="chain-step">
      <div class="cs-num">4 · <span data-i18n="s2.4.tag">title-based exclude bypass</span></div>
      <div class="cs-title" data-i18n="s2.4.title">Title-based exclude bypass</div>
      <div class="cs-body" data-i18n="s2.4.body">Even when a title-based exclude pattern matches, the incident is kept if its component tag starts with the service's primary component, or if its component IDs are among the service's badge components. The provider tagging an incident onto a component we watch is the provider's own assertion that it affects us, so it outranks title substring matching. (Component names can collide — one page carries two named "Login" — so IDs are what settle it.)</div>
    </div>
    <div class="chain-step">
      <div class="cs-num">5 · <span data-i18n="s2.5.tag">component-status filter</span></div>
      <div class="cs-title" data-i18n="s2.5.title">Component-status incident filter</div>
      <div class="cs-body" data-i18n="s2.5.body">The status page of a provider is split into per-product components. status.claude.com, for example, lists Claude API, Claude Code, claude.ai and Cowork separately, and AIWatch decides in advance which of those components each service follows. Even when only one of them is actually affected, providers sometimes attach a single incident to every one of those components. When the component we watch is shown as operational, we take it that whatever broke was a different component, and do not show that incident on the service. For some services the same test applies while we are down too: an incident on a component that is not ours is not shown, even when we happen to be degraded by something else. This applies to incidents still in progress; this step does not filter out one that has already been resolved. In two cases, though, being operational now is no evidence that the incident was never ours, and we go by whether the incident is attached to our component rather than by status, keeping it when it is. First, the provider rated the incident as "none" impact — nothing went down anywhere, so our component being operational is merely the default. Second, the provider records the window in which the incident affected each component — start and end — AIWatch reads that record, and the record names our component: there we keep showing the incident while it is in progress, even once the window has closed and our component is back to operational. The badge stays green there, matching the component's real state.</div>
    </div>
    <div class="chain-step">
      <div class="cs-num">6 · <span data-i18n="s2.6.tag">fetch-failure cross-validation</span></div>
      <div class="cs-title" data-i18n="s2.6.title">Fetch-failure cross-validation</div>
      <div class="cs-body" data-i18n="s2.6.body">A status page we cannot read is published as Unknown, not as an outage. For services we probe directly, we judge it from those records once at least 2 of the last 3 probes (they run every 5 minutes, so a 15-minute window) recorded that service. A 429 rate-limit response is not counted: it says nothing about whether the service is healthy. Confirmed healthy reverts it to Operational; confirmed failing raises it to Degraded; anything that confirms neither leaves it Unknown. With no probe target, or fewer than 2 recent records, it also stays Unknown. If 70%+ of the services whose status pages are hosted in the same place (e.g. Statuspage) land in that state at once, we read it as an outage at the host rather than at the services, and revert them all to operational. We only override when the evidence is strong.</div>
    </div>
  </div>
  <p class="note" data-i18n="s2.partial">When the status page of a Better Stack multi-component service reports a problem with some components, AIWatch compares the share of affected components with a 10% threshold. Below 10%, the service stays operational and is displayed as <strong>Partial</strong>; at 10% or more, it is displayed as <strong>Degraded</strong> or <strong>Down</strong>. How components under maintenance count toward that share is covered in <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md#intermediate-partial-display-state--betterstack-threshold-722" target="_blank" rel="noopener">the Partial section of the status-determination reference</a>. In either case, the affected component's real outage is reflected in the AIWatch Score &amp; ranking through uptime &amp; incident aggregation.</p>
  <p class="note" data-i18n="s2.maintenance"><strong>Scheduled maintenance</strong> is not an outage, so it changes no status, uptime, AIWatch Score or calendar. It is shown instead, apart from the status, on the service’s dashboard card and details view, on its own “Is X Down?” page, and on the group page it belongs to, if any. AIWatch reads maintenance windows only from Atlassian Statuspage, incident.io, Datadog and Better Stack status pages; on any other service a window is not shown. Maintenance alerts go only to Discord and Slack subscriptions that turned them on, when AIWatch first sees a window and when it starts.</p>
  <p class="note" data-i18n="s2.note">The full ordered rules and the rationale for each are published in the open-source <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md" target="_blank" rel="noopener">status-determination reference</a>.</p>
</section>

<!-- §3 UPTIME -->
<section class="section" id="uptime">
  <p class="section-label">// 03</p>
  <h2 data-i18n="s3.title">Uptime</h2>
  <p class="lead" data-i18n="s3.lead">Uptime is <strong>computed by AIWatch over a 30-day window from the incident and outage records the provider publishes</strong>. We do not copy the % a provider shows on its own page.</p>
  <p data-i18n="s3.why30"><strong>Why 30 days.</strong> Providers report uptime over different periods — 30, 60 or 90 days. Figures over different periods cannot be compared, so AIWatch recomputes them over a trailing 30 days. The Score uses that same period for its other components (incidents, recovery).</p>
  <ul>
    <li><strong data-i18n="s3.official">Official</strong> <span data-i18n="s3.officialDesc">— computed by AIWatch over the <strong>trailing 30 days</strong> from the <strong>per-day and component-impact records</strong> the provider publishes on its status page. So our number can differ from the % a provider shows on its own page. <strong>We do not hide that.</strong> The Uptime card on each service page states <strong>what the number rests on</strong>: the provider's own figure where we hold one, or the number of days we actually computed over when the provider's records do not reach back 30.</span></li>
    <li><strong data-i18n="s3.platform">Platform</strong> <span data-i18n="s3.platformDesc">— <strong>different evidence, and a different aggregation</strong>. On a status page run by Better Stack, the outage records are <strong>downtime measured by Better Stack monitors</strong>, not incidents the provider declared. We apply the 1.0 / 0.3 weighting below <strong>per day</strong> (a degraded day at 0.3, a down day at 1.0), and <strong>each monitor is measured only over the days it actually covered</strong> — so one service's figure can average a 7-day monitor together with 30-day ones. It is also not the provider vouching for an SLA, so we label it separately.</span></li>
  </ul>
  <p data-i18n="s3.grouped">DeepSeek groups several components under one section and publishes a separate uptime% for the section as a whole — its status page labels it "对话服务(Chat Service)" (its own name for the section, not an AIWatch label), covering its Instant/Expert/Vision Mode, File Upload and Search components. When a service's scope matches that section exactly (DeepSeek App), the provider's own section figure is shown beside ours when it differs; when there is no section (DeepSeek API's 2 components), the lowest of the provider's component figures is shown instead. In both cases the uptime that enters the Score is the one AIWatch computes itself, per component over 30 days, taking the lowest. An Atlassian Statuspage shows the uptime of a group as the average of its components; for a service on such a page AIWatch applies the same lowest-component rule, so our figure can read lower than that page's group figure. The choice keeps one component's outage from being averaged away.</p>
  <p data-i18n="s3.weighted"><strong>Weighted impact time:</strong> downtime is counted not as raw incident count but as affected time weighted by severity — full outage (critical · major) = 1.0, partial outage and degraded performance (minor) = 0.3 by default, informational = excluded, and <strong>announced maintenance = excluded</strong> (we do not penalise a provider for announcing a window). Atlassian Statuspage's uptime record holds only partial and major outage time, with no degraded-performance time, so on that source degraded performance adds nothing — we do not invent downtime the provider does not record. The Platform label applies it per day — see the caveat above.</p>
  <p class="note" data-i18n="s3.incidentGap">Incident COUNT and uptime can differ. Some providers log a brief degradation in their availability record but <strong>never publish it as a formal incident</strong> (fal and Hugging Face have shown minutes-to-an-hour degradations this way). Uptime reflects that real downtime, so a service can read below 100% even with no recent incidents listed — the outage was real, the provider just did not announce it.</p>

  <div class="limits">
    <div class="limits-label">⚠ <span data-i18n="s3.limits.label">Coverage & limits — what we can't measure and why</span></div>
    <p data-i18n="s3.limits.intro">These services' status pages do not expose a comparable rolling 30-day uptime %. We never fill it with a guess — they show "— Not provided".</p>
    <div class="tbl-wrap">
      <table class="tbl">
        <thead><tr><th data-i18n="s3.limits.col1">Service</th><th data-i18n="s3.limits.col2">Reason</th></tr></thead>
        <tbody>
          <tr><td>Amazon Bedrock · Azure OpenAI · Gemini · AI Studio · Replicate · Voyage AI</td><td data-i18n="s3.limits.none">Publishes no official rolling 30-day uptime</td></tr>
          <tr><td>Grok Build (Cursor) · Grok Bot · SpaceXSI API · Grok</td><td data-i18n="s3.limits.nonComparable">Exposed only in a form that cannot be compared with a 30-day figure — one status label per day, with no duration</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<!-- §4 LATENCY -->
<section class="section" id="latency">
  <p class="section-label">// 04</p>
  <h2 data-i18n="s5.title">Latency (Probe RTT)</h2>
  <p class="lead" data-i18n="s5.lead">We measure the endpoints of 43 AI services directly from the Cloudflare Workers edge every 5 minutes, producing p50 / p75 / p95 percentiles. The dashboard’s Latency page lists the median of each service’s last 24 hours of measurements, with the latest one beside it.</p>
  <div class="limits">
    <div class="limits-label">⚠ <span data-i18n="s5.limit.label">Key limit — network RTT ≠ inference latency</span></div>
    <p data-i18n="s5.limit.body">Probe RTT measures <strong>network round-trip time</strong>, NOT a model's inference (token-generation) latency. It reflects how fast the endpoint responds at the network layer, not how fast the service generates tokens.</p>
    <p data-i18n="s5.limit.failed"><strong>Failed probes:</strong> A probe that gets no response (timeout) or a server error (HTTP 5xx) is left out of the latency value and its percentiles and counted as a failure instead — the time a server takes to fail is not how fast the service responds. A 4xx answer to our unauthenticated request means the server responded, so it is kept as a measurement.</p>
    <p data-i18n="s5.limit.probe"><strong>No probe:</strong> The Latency page covers services whose endpoint we probe directly, in every category except apps. Services we do not probe (AI apps, some coding agents, Azure OpenAI, Modal and AI Studio) are not listed.</p>
  </div>
</section>

<!-- §5 INCIDENTS -->
<section class="section" id="incidents">
  <p class="section-label">// 05</p>
  <h2 data-i18n="s6.title">Incidents · MTTR · Detection</h2>

  <h3 data-i18n="s6.counting.title">Incident counting</h3>
  <p data-i18n="s6.counting.body">Incident counts reflect all affected components per service. Providers differ in reporting granularity — those that file one outage per component (e.g. Mistral) inflate their totals versus service-level reporters. A higher count does not mean lower reliability; adjust for granularity before comparing across providers.</p>

  <p data-i18n="s6.counting.overlap">Per-service downtime totals appear in the monthly report, and from September 2026 incidents that overlap in time are counted once in them: time when several were open at once is added once, as one impact window, not once per incident, and the longest incident is the longest such window. Reconstructed entries (below) are daily totals, so they are still added one by one. The incident count still counts every incident.</p>

  <p data-i18n="s6.counting.reconstructed">A Better Stack status page may stop publishing the incidents its monitors used to create. AIWatch then fills the downtime days the feed does not cover from the daily availability record published on the same page. One incident is not one entry there: each component contributes one entry for every day it had downtime. Only the last 30 days are filled, and nothing older than the oldest item still in the feed. A day with under 10 minutes of downtime and the current, unfinished day are left out too. An entry built this way is a daily total rather than the length of one incident, so it is excluded from MTTR.</p>

  <h3 data-i18n="s6.mttr.title">Recovery time (MTTR)</h3>
  <p data-i18n="s6.mttr.body">The Score's Recovery component uses a 30-day median. The ServiceDetails "Recovery" card is a separate display — a 7-day median + worst ("typical 15m · worst 29h34m"). The figures can legitimately differ.</p>
  <p data-i18n="s6.pastRecovery">On the “Is X Down?” page, in the dashboard analysis window, in Discord new-incident alerts and in the Slack feed, AIWatch shows beside the AI recovery estimate how long past incidents of that service took to recover: the median, and the time within which 80% of them recovered. It is computed once a day from AIWatch’s own record of resolved incidents (up to the last 50 per service), not by the AI model. Each incident counts once. Incidents opened by a provider’s automatic monitor, incidents reconstructed from a Better Stack feed and records with no measurable duration are left out, and an operator-corrected duration replaces the published one. The line appears only when at least 10 incidents remain, and it states how many it is based on and the earliest date.</p>

  <h3 id="detection" data-i18n="s6.detection.title">Detection</h3>
  <p data-i18n="s6.detection.body">AIWatch does not measure how quickly it detects an incident. Because status-page polling is necessarily later than an official publish, it <strong>never claims to be "faster than the official status page"</strong>. What the monthly report shows is the number of RTT degradation detections. One detection is counted when direct probes to a service fail (no answer or a server error) or take more than 3× their usual median 3 times in a row, at most once per service per hour. The report also shows how many of those were not on the status page at the time of detection. A detection is a signal, not a confirmed outage. None of this feeds the AIWatch Score or any dashboard number.</p>

  <div class="limits">
    <div class="limits-label">⚠ <span data-i18n="s6.limit.label">Limit</span></div>
    <p data-i18n="s6.limit.body">Sources that only retain recent items (Azure · Bedrock) can miss short-lived incidents that appear and disappear quickly.</p>
  </div>
</section>

<!-- §6 AIWATCH SCORE -->
<section class="section" id="score">
  <p class="section-label">// 06</p>
  <h2 data-i18n="s4.title">AIWatch Score</h2>
  <p class="lead" data-i18n="s4.intro">AIWatch Score is a composite 0–100 reliability metric combining uptime, incident affected days, recovery time, and (for probed services) responsiveness. It is based on 30-day data.</p>
  <p data-i18n="s4.coverage"><strong>Services under 30 days:</strong> A service that has been monitored for fewer than 30 days shows no score or grade and is held out of the reliability ranking, so a short observation window cannot rank it. Once 30 days have passed, this rule no longer withholds it. Its status and incident history are shown as usual. This is separate from the 7-day probe-data rule for Responsiveness below.</p>
  <div class="formula" data-i18n="s4.formulaStr">AIWatch Score = Uptime + Incidents + Recovery + Responsiveness</div>
  <div class="score-grid">
    <div class="score-card sc-uptime"><div class="sc-max">40</div><div class="sc-label">Uptime</div></div>
    <div class="score-card sc-inc"><div class="sc-max">25</div><div class="sc-label">Incidents</div></div>
    <div class="score-card sc-rec"><div class="sc-max">15</div><div class="sc-label">Recovery</div></div>
    <div class="score-card sc-resp"><div class="sc-max">20</div><div class="sc-label">Responsiveness</div></div>
  </div>

  <!-- Uptime sub -->
  <div class="subscore">
    <h3 data-i18n="s4.uptime.title">Uptime Score (0–40)</h3>
    <div class="formula">(uptime% − 95%) / 5% × 40</div>
    <div class="tbl-wrap">
      <table class="tbl mono">
        <thead><tr><th data-i18n="s4.input">Input</th><th data-i18n="s4.points">Points</th></tr></thead>
        <tbody>
          <tr><td>100%</td><td>40</td></tr>
          <tr><td>99.5%</td><td>36</td></tr>
          <tr><td>99.0%</td><td>32</td></tr>
          <tr><td>97.0%</td><td>16</td></tr>
          <tr><td>95% <span data-i18n="s4.below">or below</span></td><td>0</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- Incidents sub -->
  <div class="subscore">
    <h3 data-i18n="s4.inc.title">Incident Score (0–25)</h3>
    <div class="formula">25 × exp(−weighted_days / 10)</div>
    <div class="tbl-wrap">
      <table class="tbl mono">
        <thead><tr><th data-i18n="s4.input">Input</th><th data-i18n="s4.points">Points</th></tr></thead>
        <tbody>
          <tr><td>0 <span data-i18n="s4.days">days</span></td><td>25.0</td></tr>
          <tr><td>5 <span data-i18n="s4.days">days</span></td><td>15.2</td></tr>
          <tr><td>10 <span data-i18n="s4.days">days</span></td><td>9.2</td></tr>
          <tr><td>18 <span data-i18n="s4.days">days</span></td><td>4.1</td></tr>
          <tr><td>30 <span data-i18n="s4.days">days</span></td><td>1.2</td></tr>
        </tbody>
      </table>
    </div>
    <p class="note" data-i18n="s4.inc.note">Table values assume critical/major impact days (weight 1.0). Minor-only days are weighted 0.3 — e.g. 5 minor days ≈ 1.5 weighted days ≈ 21.5 points.</p>
    <p data-i18n="s4.inc.why"><strong>Why affected days:</strong> some services split one outage into several incidents, per model or per component, so it gets counted multiple times. We use affected days instead of raw count, each day weighted by its worst impact — critical/major = 1.0, minor = 0.3, informational/null = excluded. An incident belongs to the period it started in, and a resolved one counts every day from the one it started to the one it resolved.</p>
    <p data-i18n="s4.inc.freq"><strong>Counted by day:</strong> days are UTC days, except that an outage recorded only per day keeps its recorded day. Within one day, an incident counts once however long it lasted (duration mostly shows up in the Uptime and Recovery scores). A service that posts short minor notices on many days can therefore score lower here — e.g. a 5-minute minor notice on 10 days ≈ 3.0 weighted days ≈ 18.5 points, while one 12-hour major outage that starts and ends on the same day ≈ 1.0 weighted day ≈ 22.6 points. Posting more often does not mean being less reliable, so read this component together with the Uptime score when comparing services.</p>
  </div>

  <!-- Recovery sub -->
  <div class="subscore">
    <h3 data-i18n="s4.rec.title">Recovery Score (0–15)</h3>
    <div class="formula">15 × exp(−MTTR_hours / 4)</div>
    <div class="tbl-wrap">
      <table class="tbl mono">
        <thead><tr><th data-i18n="s4.input">Input</th><th data-i18n="s4.points">Points</th></tr></thead>
        <tbody>
          <tr><td>30 <span data-i18n="s4.min">min</span></td><td>13.2</td></tr>
          <tr><td>1 <span data-i18n="s4.hour">h</span></td><td>11.7</td></tr>
          <tr><td>2 <span data-i18n="s4.hour">h</span></td><td>9.1</td></tr>
          <tr><td>4 <span data-i18n="s4.hour">h</span></td><td>5.5</td></tr>
          <tr><td>10 <span data-i18n="s4.hour">h</span></td><td>1.2</td></tr>
        </tbody>
      </table>
    </div>
    <p class="note" data-i18n="s4.rec.note">MTTR is the 30-day median of resolved-incident impact windows (for a small sample of fewer than 3, an unusually long value is eased toward a 1-hour baseline so a single long incident cannot over-penalize a low-incident service). Incidents that overlap in time are merged into one window.</p>
  </div>

  <!-- Responsiveness sub -->
  <div class="subscore">
    <h3 data-i18n="s4.resp.title">Responsiveness Score (0–20)</h3>
    <p data-i18n="s4.resp.desc">Measures actual endpoint speed and stability via 5-minute health-check probes (43 AI services). Combines response speed and consistency.</p>
    <div class="formula"><span class="fl-sub" data-i18n="s4.resp.speed">Speed (0–10) — exp decay on p50 RTT</span><br>10 × exp(−max(p50, 50ms) / 400ms)</div>
    <div class="formula"><span class="fl-sub" data-i18n="s4.resp.stability">Stability (0–10) — exp decay on combined coefficient of variation</span><br>10 × exp(−CV_combined / 0.5)</div>
    <p data-i18n="s4.resp.na1">AI apps aren't probed. Coding agents are probed directly when they expose a representative endpoint (e.g. Grok Build (Cursor)), and Claude Code / Codex inherit the responsiveness of their underlying API (Claude, OpenAI). 3 other AI services outside the 43-service probe set (Azure OpenAI, Modal, AI Studio) are not probed either.</p>
    <p data-i18n="s4.resp.na2">Their score is rescaled from the 80-point base to 100 (computed on the available components).</p>
    <div class="formula">Score = (Uptime + Incidents + Recovery) / 80 × 100<br><span class="fl-sub" data-i18n="s4.resp.naFormula">probe-less: rescale base 80 → 100</span></div>
    <p class="note" data-i18n="s4.resp.insufficient">A probed service receives a 5% penalty while any of the last 7 days has no usable probe data, as in its first week or after a long outage.</p>
  </div>

  <!-- No uptime data -->
  <div class="subscore">
    <h3 data-i18n="s4.noUptime.title">Services without uptime data</h3>
    <p data-i18n="s4.noUptime.desc">Some services (Gemini, SpaceXSI, Replicate, Bedrock, etc.) publish no official uptime. We never estimate the displayed uptime % — but rescaling the score over the remaining available components (dropping the 40-point uptime component) is mathematically equivalent to filling that component with a fixed 40/60 of the sum of the other three — not a measured value — so a rescaled score is not on the same scale as one with real uptime measured. Services that ARE probed (Gemini, SpaceXSI, Replicate, etc.) are scored on incidents + recovery + responsiveness only after 7+ valid probe days, and shown in a separate ranking table — never mixed with services that have official uptime. Services with no probe either have only incidents + recovery left as signals — too thin for a trustworthy score, so we publish no score for them and provide incident tracking only.</p>
    <p class="note" data-i18n="s4.replicateProbe">Replicate retains its existing direct-probe history when its status-page source changes. If a valid probe summary already exists, its score is shown immediately at medium confidence; the migration does not reset that eligibility.</p>
    <div class="formula"><span data-i18n="s4.noUptime.formula">Score = (sum of available component scores) / (sum of their maxima) × 100</span> <span class="fl-sub" data-i18n="s4.noUptime.formulaSub">— uptime 40 points excluded</span></div>
  </div>

  <!-- Grades -->
  <h3 data-i18n="s4.grades.title">Grade thresholds</h3>
  <div class="grades">
    <div class="grade-row"><span class="grade-badge g-excellent">90+</span><span class="grade-name">Excellent</span></div>
    <div class="grade-row"><span class="grade-badge g-good">75+</span><span class="grade-name">Good</span></div>
    <div class="grade-row"><span class="grade-badge g-fair">55+</span><span class="grade-name">Fair</span></div>
    <div class="grade-row"><span class="grade-badge g-degrading">40+</span><span class="grade-name">Degrading</span></div>
    <div class="grade-row"><span class="grade-badge g-unstable">&lt;40</span><span class="grade-name">Unstable</span></div>
  </div>
</section>

<!-- §7 INDEPENDENCE -->
<section class="section indep" id="independence">
  <p class="section-label">// 07</p>
  <h2 data-i18n="s7.title">Independence · Privacy</h2>
  <p class="lead" data-i18n="s7.lead">AIWatch measures AI service reliability — neutrally. It shows the results as data and publishes them free of anyone's influence.</p>
  <div class="indep-grid">
    <div class="indep-card">
      <div class="ic-title"><span class="ic-icon">🆓</span> <span data-i18n="s7.free.title">Free · No signup</span></div>
      <div class="ic-body" data-i18n="s7.free.body">The public dashboard is completely free and open to anyone — no account, no login. We collect no personally identifiable information (PII).</div>
    </div>
    <div class="indep-card">
      <div class="ic-title"><span class="ic-icon">🔍</span> <span data-i18n="s7.open.title">Open source</span></div>
      <div class="ic-body" data-i18n="s7.open.body">Status determination, scoring, and collection logic are all published under AGPL-3.0. You can verify the methodology yourself.</div>
    </div>
    <div class="indep-card">
      <div class="ic-title"><span class="ic-icon">⚖️</span> <span data-i18n="s7.merit.title">Merit-based</span></div>
      <div class="ic-body" data-i18n="s7.merit.body">The Score and Fallback recommendations are based only on measured reliability. Rank and recommendations cannot be bought.</div>
    </div>
    <div class="indep-card">
      <div class="ic-title"><span class="ic-icon">🔒</span> <span data-i18n="s7.privacy.title">Privacy</span></div>
      <div class="ic-body" data-i18n="s7.privacy.body">Microsoft Clarity session replay runs only with consent. Without consent, no analytics or ad cookies are stored.</div>
    </div>
  </div>
  <p data-i18n="s7.close">This neutrality is what makes AIWatch data usable for decisions — we say only what we measure, and are explicit about what we can't.</p>
</section>

</main>
</div>

<footer>
  <div class="footer-inner">
    <div class="footer-left">© 2026 AIWatch · AGPL-3.0</div>
    <div class="footer-links">
      <a href="https://ai-watch.dev" data-i18n="footer.dashboard" data-ga="click_dashboard" data-ga-loc="methodology_footer">Live dashboard</a>
      <a href="/reports/" data-i18n="footer.reports">Monthly reports</a>
      <a href="https://github.com/bentleypark/aiwatch" data-i18n="footer.github" data-ga="click_github" data-ga-loc="methodology_footer">GitHub (open source)</a>
      <a href="https://api.ai-watch.dev/feed.xml" data-i18n="footer.rss">RSS</a>
    </div>
  </div>
</footer>
</div>

<script${nonceAttr(nonce)}>
const i18n = {
  ko: {
    'nav.report': '월간 리포트', 'nav.github': 'GitHub', 'nav.cta': '대시보드 열기 →',
    'toc.onthispage': '// 목차',
    'toc.sources': '측정 대상', 'toc.status': '상태 결정', 'toc.uptime': 'Uptime', 'toc.score': 'AIWatch Score', 'toc.latency': '레이턴시', 'toc.incidents': '인시던트 · MTTR · 탐지', 'toc.independence': '독립성 · 프라이버시',
    'hero.badge': 'METHODOLOGY',
    'hero.title': 'AIWatch는 <em>어떻게</em> 동작하는가 — 측정 방법론',
    'hero.tagline': 'AI 서비스 신뢰도를 독립적이고 투명하게 측정합니다 — 계정도, 개인정보도 필요 없습니다.',
    'hero.meta': '57개 서비스 · 5분 간격 폴링',
    'hero.principle': '<strong>측정할 수 있는 것은 공개하고, 측정할 수 없는 것은 분명히 밝힙니다.</strong>',
    's1.title': '측정 대상',
    's1.lead': 'AIWatch는 LLM API 17개, 코딩 에이전트 7개, 음성 5개, 추론·인프라 10개, 검색 2개, 관측 3개, 영상 2개, 이미지 2개, 앱 빌더 3개, AI 앱 6개 — 총 57개 AI 서비스를 최대 5분 간격으로 폴링합니다. 대시보드와 “Is X Down?” 페이지의 시각은 보는 사람의 시간대로 표시합니다.',
    's1.sourcesTitle': '데이터 출처',
    's1.sourcesDesc': '상태·인시던트·uptime 데이터는 각 서비스의 공식 상태 페이지에서 수집됩니다. 제공사가 공개한 데이터가 1차 출처이며, 없는 값을 자체 추정으로 채우지 않습니다 — 공식 uptime이 없는 경우의 처리는 아래 <a href="#uptime">Uptime 섹션</a>에서 다룹니다. 제공사 상태 출처는 이를 사용하는 모니터링 서비스 수가 많은 순서이며, AIWatch 직접 측정은 별도로 마지막에 둡니다.',
    's1.src.atlassian': '— 22개 서비스', 's1.src.incidentio': '— 15개 서비스, 컴포넌트 단위 인시던트 + 영향도', 's1.src.betterstack': '— 7개 서비스, 인시던트 RSS + 가동률 JSON', 's1.src.instatus': '— 2개 서비스: fal.ai · Lyceum, 컴포넌트 상태 + 가동률', 's1.src.rootly': '— 1개 서비스: Mistral의 인시던트와 일별 장애 구간을 <strong>브라우저로 읽어</strong> 수집. 상태 페이지가 “Major outage”로 표시한 날만 전면 장애(1.0)로, 나머지 표시일은 0.3으로 계산. 장애 구간 차트에 표시되지 않은 인시던트는 Score에서 경미(minor)로 계산. 인시던트는 상태 페이지가 표시한 영향 컴포넌트(Impacted)에 카드의 컴포넌트가 있을 때만 표시(영향 컴포넌트를 하나도 확인할 수 없는 인시던트는 제목으로 판단)', 's1.src.cloudflare': '— 1개 서비스: Replicate의 정확한 컴포넌트 상태와 귀속된 인시던트(진행 중 + 해결됨)', 's1.src.gcloud': '— 2개 서비스: Gemini API, AI Studio', 's1.src.datadog': '— 1개 서비스: OpenRouter의 컴포넌트 상태 + 인시던트', 's1.src.flashduty': '— 2개 서비스: DeepSeek API · DeepSeek App 상태 피드 정규화', 's1.src.awshealth': '— 1개 서비스: Amazon Bedrock 공개 이벤트 JSON API', 's1.src.rss': '— 3개 서비스: Azure Status (Azure OpenAI) · SpaceXSI (status.x.ai) · Grok', 's1.src.probe': '— 43개 AI 서비스의 엔드포인트 직접 측정',
    's1.secTitle': '보안 이슈 모니터링',
    's1.secDesc': '상태·신뢰도 측정과는 별개로, AI 스택에 영향을 주는 보안 이슈도 함께 추적해 <strong>월간 리포트</strong>에 집계합니다. 이 데이터는 AIWatch Score나 인시던트 집계에는 반영되지 않습니다.',
    's1.sec.osv': '— SDK 취약점 (PyPI · npm 24개 추적 패키지), GitHub Advisories로 상세 보강', 's1.sec.nvd': '— 자사 제품 CVE (Claude Code · Codex · ChatGPT 앱 등)', 's1.sec.hn': '— AI 서비스 관련 보안 뉴스 (Algolia 검색 API)',
    's2.title': '상태 결정',
    's2.lead': '서비스별 상태는 계층화된 우선순위 체인으로 결정되며, 화면에는 <strong>Operational · Partial · Degraded · Down · Unknown</strong> 로 표기됩니다. Unknown은 서비스에 장애가 있다는 뜻이 아니라, AIWatch가 해당 서비스의 공식 상태 페이지를 읽지 못해 확인할 수 없다는 뜻입니다. 규칙은 위에서부터 순서대로 확인하며, 처음 일치하는 규칙에서 상태가 결정됩니다.',
    's2.1.tag': 'worst-of', 's2.1.title': '멀티 컴포넌트 worst-of', 's2.1.body': '하나의 서비스가 여러 컴포넌트로 구성된 경우(예: Grok Build (Cursor)의 IDE + Cloud Agents + Terminal UI), 그중 가장 심각한 상태를 서비스 배지에 표시합니다 (Down > Degraded > Operational).',
    's2.2.tag': 'component match', 's2.2.title': '컴포넌트 매칭', 's2.2.body': '해당 서비스의 주요 컴포넌트가 지정되어 있으면 그 컴포넌트의 상태를 사용합니다.',
    's2.3.tag': 'overall indicator', 's2.3.title': '전체 인디케이터 폴백', 's2.3.body': '컴포넌트를 찾지 못하면 상태 페이지의 전체 인디케이터로 폴백합니다. 단, 필터링 후 관련된 미해결 인시던트가 없으면 정상으로 간주해, 공유 상태 페이지에서 다른 서비스의 인시던트가 섞이는 것을 막습니다(예: ChatGPT 인시던트가 OpenAI API 상태에 영향을 주지 않도록).',
    's2.4.tag': 'title-based exclude bypass', 's2.4.title': '제목 기반 제외 패턴 우회', 's2.4.body': '제목 기반 제외 패턴에 걸리더라도, 인시던트의 컴포넌트 태그가 해당 서비스의 주요 컴포넌트로 시작하거나 인시던트의 컴포넌트 ID가 해당 서비스의 배지 컴포넌트에 포함되면 포함합니다. 제공사가 우리가 보는 컴포넌트에 직접 태깅했다는 것은 영향을 받는다는 제공사 자신의 선언이므로, 제목 문자열 매칭보다 우선합니다. (컴포넌트 이름이 서로 겹칠 수 있어 — 예: 한 페이지에 "Login"이 둘 — ID 대조가 필요합니다.)',
    's2.5.tag': 'component-status filter', 's2.5.title': '컴포넌트 상태 인시던트 필터', 's2.5.body': '제공사의 상태 페이지는 제품·기능별 컴포넌트로 나뉩니다. 예를 들어 status.claude.com 한 페이지에 Claude API, Claude Code, claude.ai, Cowork가 각각 따로 표시되고, AIWatch는 서비스마다 이 중 어떤 컴포넌트를 볼지 정해두고 있습니다. 실제로 문제가 난 건 그중 하나뿐인데도, 제공사가 인시던트 하나를 모든 컴포넌트에 연결해두는 일이 있습니다. 이때 우리가 보는 컴포넌트가 정상으로 표시돼 있으면, 문제가 난 것은 다른 컴포넌트라고 보고 그 인시던트는 해당 서비스에 표시하지 않습니다. 일부 서비스에서는 우리가 장애 중일 때도 같은 기준을 적용합니다 — 문제가 난 컴포넌트가 우리 것이 아니면, 우리가 마침 다른 문제로 장애 중이더라도 그 인시던트는 표시하지 않습니다. 이는 아직 진행 중인 인시던트에만 적용됩니다 — 이미 해결된 인시던트는 이 단계에서 걸러내지 않습니다. 다만 &#39;지금 정상&#39;이라는 사실이 &#39;처음부터 우리 문제가 아니었다&#39;는 근거가 되지 못하는 경우가 두 가지 있고, 이때는 상태 대신 인시던트가 우리 컴포넌트에 연결돼 있는지로 판단해 연결돼 있으면 유지합니다. 첫째, 제공사가 그 인시던트의 영향도를 &#39;없음(none)&#39;으로 매긴 경우입니다 — 어느 컴포넌트도 장애로 내려가지 않았다는 뜻이라, 우리 컴포넌트가 정상인 것은 당연한 결과일 뿐입니다. 둘째, 제공사가 컴포넌트별 영향 구간을 시작·종료 시각까지 기록해두고 AIWatch가 그 기록을 읽어두는 인시던트에서, 그 기록이 우리 컴포넌트를 가리키는 경우입니다 — 영향 구간이 이미 끝나 정상으로 돌아왔더라도, 인시던트가 진행 중인 동안에는 계속 표시합니다. 이때 배지는 실제 상태대로 초록을 유지합니다.',
    's2.6.tag': 'fetch-failure cross-validation', 's2.6.title': '수집 실패 보정', 's2.6.body': '상태 페이지를 읽지 못하면 장애로 단정하지 않고 Unknown으로 둡니다. probe 대상 서비스에 한해, 최근 3회 probe(5분 간격이므로 15분) 중 그 서비스가 기록된 것이 2회 이상일 때 그 기록으로 판정합니다. 요청 제한 응답(429)은 서비스가 정상인지 아닌지를 알려 주지 않으므로 기록에 세지 않습니다. 정상 응답으로 확인되면 Operational로 되돌리고, 실패로 확인되면 Degraded로 올립니다. 어느 쪽으로도 확인되지 않으면 Unknown 그대로 둡니다. probe 대상이 아니거나 기록이 2회 미만일 때도 마찬가지입니다. 상태 페이지를 같은 곳(예: Statuspage)에서 운영하는 서비스 중 70% 이상이 동시에 이 상태가 되면, 개별 서비스가 아니라 상태 페이지 운영사 쪽 장애로 보고 모두 정상으로 처리합니다. 확실한 근거가 있을 때만 보수적으로 덮어씁니다.',
    's2.partial': 'Better Stack 기반 다중 컴포넌트 서비스의 상태 페이지가 일부 컴포넌트의 장애를 보고하면, AIWatch는 영향받은 컴포넌트의 비율을 기준값 10%와 비교합니다. 10% 미만이면 서비스 상태를 정상으로 두고 <strong>Partial</strong>을 표시하며, 10% 이상이면 <strong>Degraded</strong> 또는 <strong>Down</strong>으로 표시합니다. 점검 중인 컴포넌트를 비율에 어떻게 세는지는 <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md#intermediate-partial-display-state--betterstack-threshold-722" target="_blank" rel="noopener">상태 판정 문서의 Partial 항목</a>에 정리되어 있습니다. 어느 경우든 영향받은 컴포넌트의 실제 장애는 uptime · 인시던트 집계를 통해 AIWatch Score · 랭킹에 반영됩니다.',
    's2.maintenance': '<strong>예정 점검</strong>은 장애가 아니므로 상태 판정, Uptime, AIWatch Score, 캘린더에 반영하지 않습니다. 대신 대시보드의 서비스 카드·상세 화면과 서비스별 “Is X Down?” 페이지, 그리고 서비스가 속한 그룹 페이지가 있으면 그 페이지에도 상태와 따로 표시합니다. AIWatch가 점검 일정을 읽는 곳은 Atlassian Statuspage, incident.io, Datadog, Better Stack 상태 페이지뿐이고, 그 밖의 서비스는 점검이 있어도 표시되지 않습니다. 점검 알림은 Discord·Slack 알림 구독 중 점검 알림을 켠 곳에만, 점검 일정을 처음 확인했을 때와 점검이 시작될 때 보냅니다.',
    's2.note': '규칙의 전체 순서와 각 규칙의 근거는 오픈소스 저장소의 <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md" target="_blank" rel="noopener">상태 판정 문서</a>에 공개되어 있습니다.',
    's3.title': 'Uptime',
    's3.lead': 'Uptime은 <strong>제공사가 공개한 장애 기록을 AIWatch가 직접 30일치로 계산</strong>합니다. 제공사가 자기 페이지에 표시하는 값을 그대로 쓰지는 않습니다.',
    's3.why30': '<strong>왜 30일로 맞추나.</strong> 제공사마다 uptime 집계 기간이 30일·60일·90일로 제각각입니다. 기간이 다르면 서비스끼리 비교할 수 없으니, AIWatch가 30일 창으로 다시 계산합니다. AIWatch Score의 나머지 항목(인시던트·복구)도 같은 30일치로 계산합니다.',
    's3.official': 'Official', 's3.officialDesc': '— 제공사 상태 페이지가 공개한 <strong>일별 장애 기록·장애 구간</strong>으로 AIWatch가 <strong>최근 30일치</strong>를 직접 계산합니다. 그래서 우리 숫자는 제공사가 자기 페이지에 표시하는 %와 다를 수 있습니다. <strong>감추지 않습니다</strong> — 서비스 상세 페이지의 Uptime 카드에 <strong>그 숫자의 근거</strong>를 함께 밝힙니다. 제공사가 발표한 값을 우리가 확보했다면 그 값을 그대로 적고, 제공사 기록이 30일에 못 미쳐 그보다 짧게 계산했다면 실제 계산 일수를 적습니다.',
    's3.platform': 'Platform', 's3.platformDesc': '— <strong>Official과는 측정 주체도, 계산 방식도 다릅니다.</strong> Better Stack으로 운영되는 상태 페이지는 장애 기록이 <strong>제공사가 직접 올린 인시던트가 아니라 Better Stack 모니터가 잰 다운타임</strong>입니다. 아래의 1.0 / 0.3 가중은 <strong>하루 단위</strong>로 적용합니다(그날 상태가 성능 저하면 0.3, 중단이면 1.0). 또 <strong>모니터가 실제로 관측한 날만</strong> 계산에 넣기 때문에, 한 서비스 안에서 7일치 모니터와 30일치 모니터가 한데 평균되기도 합니다. 제공사가 보증하는 SLA 수치도 아니어서 라벨을 따로 붙였습니다.',
    's3.grouped': 'DeepSeek는 여러 컴포넌트를 하나의 섹션으로 묶어 그 섹션 전체의 uptime%를 별도로 발표합니다 — "对话服务(Chat Service)"는 Instant/Expert/Vision Mode·File Upload·Search 5개 컴포넌트를 묶은 값입니다. 서비스 범위가 그 섹션 전체와 정확히 일치하면(DeepSeek App) 제공사가 발표한 섹션 값을, 섹션이 없으면(DeepSeek API의 2개 컴포넌트) 제공사가 발표한 컴포넌트 값 중 가장 낮은 값을 우리 값과 다를 때 옆에 그대로 적습니다. 두 경우 모두 Score에 들어가는 uptime은 AIWatch가 컴포넌트별로 30일치를 계산해 그중 가장 낮은 값을 쓴 것입니다. Atlassian Statuspage는 그룹의 uptime을 컴포넌트 평균으로 보여주지만, 그런 페이지의 서비스에도 같은 규칙을 적용하므로 우리 값이 그 페이지의 그룹 값보다 낮게 보일 수 있습니다. 한 컴포넌트의 장애가 평균에 묻히지 않게 하려는 선택입니다.',
    's3.weighted': '<strong>장애 시간 가중 집계:</strong> 다운타임은 인시던트 건수가 아니라 <strong>영향받은 시간</strong>으로 셉니다. 심각도에 따라 전면 장애는 1.0, 부분 장애·성능 저하는 0.3을 기본값으로 가중하고, 정보성 공지와 <strong>사전 공지된 정기 점검은 빼줍니다</strong>(미리 알린 점검까지 감점할 이유는 없습니다). Atlassian Statuspage의 가동 기록에는 부분·전면 장애 시간만 있고 성능 저하 시간이 없어서, 이 출처에서는 성능 저하를 0으로 셉니다 — 제공사가 기록하지 않은 다운타임을 만들어 내지 않습니다. Platform 라벨은 이 가중을 하루 단위로 적용합니다 — 위 Platform 설명을 참고하세요.',
    's3.incidentGap': '인시던트 건수와 uptime은 서로 다를 수 있습니다. 일부 제공사는 짧은 성능 저하를 <strong>가용성 기록에는 남기되 별도 인시던트로는 발행하지 않습니다</strong>(예: fal · Hugging Face의 수분~1시간 degraded). uptime은 그 실제 다운타임 시간을 반영하므로, "최근 인시던트 없음"인데도 uptime이 100%보다 낮게 나올 수 있습니다 — 제공사가 공식 발표하지 않았을 뿐 장애는 실제로 있었기 때문입니다.',
    's3.limits.label': '측정 한계와 그 이유',
    's3.limits.intro': '아래 서비스는 상태 페이지가 <strong>비교 가능한 롤링 30일 uptime 근거를 공개하지 않습니다</strong>. 임의로 추측해 채우지 않고 "— Not provided"로 표시합니다. 직접 probe가 충분히 쌓인 서비스만 인시던트·복구·응답성으로 별도 점수를 산정하며, 그렇지 않으면 점수를 표시하지 않습니다.',
    's3.limits.col1': '서비스', 's3.limits.col2': '측정 불가 사유',
    's3.limits.none': '공식 롤링 30일 uptime을 공개하지 않음',
    's3.limits.nonComparable': '30일 값과 비교할 수 없는 형태로만 노출 — 하루 단위 상태 라벨뿐이고 지속 시간이 없음',
    's4.title': 'AIWatch Score',
    's4.coverage': '<strong>30일 미만 서비스:</strong> 모니터링에 추가한 지 30일이 되지 않은 서비스는 점수와 등급을 표시하지 않고 신뢰도 랭킹에서도 제외합니다. 관측 기간이 짧은 데이터만으로 순위가 매겨지는 일을 막기 위해서입니다. 30일이 지나면 이 기준으로는 더 이상 가려지지 않습니다. 그 사이에도 상태와 인시던트 기록은 그대로 볼 수 있습니다. 아래 Responsiveness의 7일 probe 기준과는 별개의 기준입니다.',
    's4.intro': 'AIWatch Score는 uptime, 인시던트 영향 일수, 복구 시간, (probe 대상 서비스의 경우) 응답성을 종합한 0~100점 신뢰도 지표입니다. 30일 데이터를 기준으로 합니다.',
    's4.formulaStr': 'AIWatch Score = Uptime + Incidents + Recovery + Responsiveness',
    's4.input': '입력', 's4.points': '점수', 's4.below': '이하', 's4.days': '일', 's4.min': '분', 's4.hour': '시간',
    's4.uptime.title': 'Uptime Score (0~40)',
    's4.inc.title': 'Incident Score (0~25)',
    's4.inc.note': '표의 값은 critical/major 영향(가중치 1.0)을 기준으로 합니다. minor만 발생한 날은 가중치 0.3입니다 — 예: minor 5일 ≈ 가중 1.5일 ≈ 21.5점.',
    's4.inc.why': '<strong>영향 일수를 쓰는 이유:</strong> 일부 서비스는 하나의 장애를 모델·컴포넌트별로 여러 인시던트로 나눠 보고해 같은 장애가 여러 건으로 집계됩니다. 그래서 건수가 아닌 영향 일수를 쓰고, 각 날짜를 그날의 가장 심각한 영향도로 가중합니다 — critical/major = 1.0, minor = 0.3, 정보성/null = 제외. 인시던트는 시작한 기간에 속하며, 해결된 인시던트는 시작한 날부터 해결된 날까지 걸친 모든 날을 셉니다.',
    's4.inc.freq': '<strong>날짜 단위로 셉니다:</strong> 날짜는 UTC 기준이며, 일 단위 기록만 있는 장애는 그 기록의 날짜를 씁니다. 같은 날 안에서는 인시던트가 얼마나 길었든 하루로 셉니다(길이는 주로 Uptime Score와 Recovery Score에 반영됩니다). 그래서 짧은 minor 공지를 여러 날에 걸쳐 자주 올리는 서비스는 이 항목이 더 낮게 나올 수 있습니다 — 예: 5분짜리 minor 공지가 10일 ≈ 가중 3.0일 ≈ 18.5점, 같은 날 시작해 끝난 12시간짜리 major 장애 1건 ≈ 가중 1.0일 ≈ 22.6점. 공지가 잦다고 해서 덜 안정적인 것은 아니므로, 서비스를 비교할 때는 Uptime Score와 함께 보세요.',
    's4.rec.title': 'Recovery Score (0~15)',
    's4.rec.note': 'MTTR은 해결된 인시던트의 장애 구간 길이로 구한 30일 중앙값입니다(3건 미만인 소표본에서는 지나치게 긴 값만 1시간 기준값 쪽으로 완화 — 단일 장기 인시던트가 인시던트 적은 서비스를 과도하게 깎지 않도록). 시간이 겹치는 인시던트는 하나의 구간으로 합칩니다.',
    's4.resp.title': 'Responsiveness Score (0~20)',
    's4.resp.desc': '5분 간격 health-check probe로 실제 엔드포인트의 응답 속도와 안정성을 측정합니다(43개 AI 서비스). 응답 속도와 일관성을 함께 반영합니다.',
    's4.resp.speed': 'Speed (0~10) — p50 RTT 지수 감쇠',
    's4.resp.stability': 'Stability (0~10) — 결합 변동계수 지수 감쇠',
    's4.resp.na1': 'AI 앱은 probe 대상이 아닙니다. 코딩 에이전트는 대표성 있는 엔드포인트가 있으면 직접 probe하며(예: Grok Build (Cursor)), Claude Code·Codex는 기반 API(Claude·OpenAI)의 응답성을 상속받습니다. probe 세트(43개)에 들지 않는 나머지 3개 AI 서비스(Azure OpenAI · Modal · AI Studio)도 probe하지 않습니다.',
    's4.resp.na2': '이 경우 80점 만점을 100점으로 환산합니다(가용 컴포넌트만으로 산정).',
    's4.resp.naFormula': 'probe-less: base 80 → 100 환산',
    's4.resp.insufficient': '추가된 지 일주일이 안 됐거나 장애가 길었던 경우처럼 최근 7일 중 제대로 측정되지 않은 날이 있으면 5% 페널티를 적용합니다.',
    's4.noUptime.title': 'Uptime 미제공 서비스',
    's4.noUptime.desc': '일부 서비스(Gemini·SpaceXSI·Replicate·Bedrock 등)는 공식 uptime 수치가 없습니다. 화면에 표시되는 uptime %는 추정하지 않습니다. 다만 계산 방식에는 차이가 있습니다. uptime 컴포넌트(40점)를 빼고 나머지 컴포넌트만으로 100점을 환산하는데, 이는 수학적으로 uptime 자리에 나머지 세 컴포넌트 합의 고정 비율(40/60)에 해당하는 값을 대입한 것과 동일한 결과를 냅니다 — 그래서 이렇게 산정된 점수는 공식 uptime이 있는 서비스와 같은 기준이 아닙니다. probe가 있는 서비스(Gemini·SpaceXSI·Replicate 등)는 7일 이상 유효한 probe 데이터가 있을 때만 인시던트·복구·응답성으로 점수를 산정하고, 랭킹에서는 공식 uptime 서비스와 섞지 않고 별도 표로 분리해 보여줍니다. probe도 없는 서비스는 측정 신호가 인시던트·복구뿐이라 신뢰할 점수를 낼 수 없어, 점수를 산출·표시하지 않고 인시던트 추적만 제공합니다.',
    's4.replicateProbe': 'Replicate는 상태 페이지가 바뀌어도 기존 직접 probe 이력을 유지합니다. 이미 유효한 probe 요약이 있으면 점수를 다시 수집할 때까지 기다리지 않고 즉시 medium 신뢰도로 표시합니다.',
    's4.noUptime.formula': 'Score = (가용 컴포넌트 점수 합) / (가용 컴포넌트 max 합) × 100',
    's4.noUptime.formulaSub': '— uptime 40점 제외',
    's4.grades.title': '등급 기준',
    's5.title': '레이턴시 (Probe RTT)',
    's5.lead': '43개 AI 서비스의 엔드포인트를 Cloudflare Workers 엣지에서 5분 간격으로 직접 측정합니다. p50 / p75 / p95 분위수를 산출합니다. 대시보드의 레이턴시 화면은 서비스마다 최근 24시간 측정의 중앙값을 보여 주고, 가장 최근 측정값을 옆에 함께 표시합니다.',
    's5.limit.label': '핵심 한계 — 네트워크 RTT ≠ 추론 레이턴시',
    's5.limit.body': 'Probe RTT는 <strong>네트워크 왕복 시간</strong>을 측정합니다. 모델의 추론(토큰 생성) 레이턴시가 아닙니다. "이 서비스가 얼마나 빨리 토큰을 만드나"가 아니라 "엔드포인트가 네트워크 계층에서 얼마나 빨리 응답하나"를 나타냅니다.',
    's5.limit.failed': '<strong>측정 실패:</strong> 응답이 없거나(타임아웃) 서버 오류(HTTP 5xx)가 돌아온 측정은 레이턴시 값과 분위수에 넣지 않고 실패로 따로 셉니다. 서버가 오류를 내는 데 걸린 시간은 그 서비스의 응답 속도가 아니기 때문입니다. 인증 없이 보낸 요청에 4xx가 돌아온 경우는 서버가 응답한 것이므로 측정값으로 씁니다.',
    's5.limit.probe': '<strong>Probe 미적용:</strong> 레이턴시 화면은 앱을 제외한 모든 분야에서 엔드포인트를 직접 probe하는 서비스를 대상으로 합니다. probe하지 않는 서비스(AI 앱, 일부 코딩 에이전트, Azure OpenAI · Modal · AI Studio)는 목록에 없습니다.',
    's6.title': '인시던트 · MTTR · 탐지',
    's6.counting.title': '인시던트 집계',
    's6.counting.body': '인시던트 수는 서비스별 영향 컴포넌트를 모두 반영합니다. 제공사마다 인시던트를 세분화하는 정도가 다릅니다 — 한 장애를 컴포넌트별로 따로 올리는 곳(예: Mistral)은 서비스 단위로 묶어 보고하는 곳보다 건수가 부풀려집니다. 따라서 건수가 많다고 신뢰도가 낮은 것은 아니며, 제공사끼리 비교할 때는 이 세분화 차이를 감안해야 합니다.',
    's6.counting.overlap': '서비스별 다운타임 합계는 월간 리포트에서 보여 주며, 2026년 9월부터는 시간이 겹치는 인시던트를 한 번만 셉니다. 여러 인시던트가 동시에 진행된 시간은 인시던트마다 더하지 않고 하나의 장애 구간으로 한 번만 더하며, 가장 긴 인시던트도 이렇게 합친 구간 가운데 가장 긴 것입니다. 단, 아래의 재구성 기록은 하루 합계라서 합치지 않고 하나씩 더합니다. 인시던트 수는 그대로 모든 인시던트를 셉니다.',
    's6.counting.reconstructed': 'Better Stack을 쓰는 상태 페이지는 모니터가 자동으로 만들던 인시던트를 더 이상 게시하지 않기도 합니다. 그래서 피드가 다루지 않은 다운타임 날짜는 같은 페이지에 공개된 일별 가동 기록으로 채웁니다. 이때는 인시던트 하나를 1건으로 세지 않고, 컴포넌트마다 다운타임이 있었던 날짜를 하루에 1건씩 셉니다. 최근 30일까지만 채우고, 피드에 남은 가장 오래된 항목보다 이전 날짜는 채우지 않습니다. 하루 다운타임이 10분 미만인 날과 아직 끝나지 않은 당일도 제외합니다. 이렇게 채운 기록은 하루 합계라서 인시던트 하나의 길이가 아니므로 MTTR 계산에서 뺍니다.',
    's6.mttr.title': '복구 시간 (MTTR)',
    's6.mttr.body': 'Score의 Recovery 항목은 30일 중앙값을 사용합니다. 반면 ServiceDetails의 "Recovery" 카드는 7일 중앙값 + 최악값("일반 15분 · 최악 29시간34분")을 보여줍니다. 두 값은 서로 다를 수 있으며, 이는 정상입니다.',
    's6.pastRecovery': '“Is X Down?” 페이지, 대시보드 AI 분석 창, Discord 새 인시던트 알림, Slack 피드에서는 AI 복구 예상 시간 옆에 그 서비스의 과거 인시던트가 복구되기까지 걸린 시간도 함께 보여 줍니다 — 중앙값, 그리고 80%가 그 안에 복구된 시간입니다. AI 모델이 아니라 AIWatch가 기록한 해결된 인시던트(서비스당 최근 최대 50건)로 하루 한 번 계산합니다. 인시던트 하나는 한 번만 셉니다. 제공사의 자동 모니터가 연 인시던트, Better Stack 피드에서 재구성한 인시던트, 길이를 잴 수 없는 기록은 빼고, 운영자가 바로잡은 길이가 있으면 그 값을 씁니다. 남은 인시던트가 10건 이상일 때만 표시하며, 몇 건으로 계산했는지와 가장 이른 날짜를 함께 밝힙니다.',
    's6.detection.title': '탐지 (Detection)',
    's6.detection.body': 'AIWatch는 인시던트를 얼마나 빨리 감지하는지 측정하지 않습니다. 상태 페이지 폴링은 공식 발표보다 늦을 수밖에 없으므로 <strong>"공식 상태 페이지보다 빠르다"고 주장하지 않습니다</strong>. 월간 리포트에 싣는 것은 RTT 저하 탐지 건수입니다. 한 서비스에 대한 직접 프로브가 실패(응답 없음 또는 서버 오류)하거나 평소 응답 시간 중앙값의 3배를 넘는 일이 3회 연속 이어지면 1건으로 세고, 같은 서비스는 1시간에 최대 1건만 셉니다. 그중 탐지 당시 상태 페이지에 없던 건수를 함께 보여 줍니다. 탐지는 신호일 뿐 확인된 장애가 아닙니다. 이 수치는 AIWatch Score나 대시보드 숫자에는 반영되지 않습니다.',
    's6.limit.label': '한계',
    's6.limit.body': '최근 항목만 짧게 노출되는 출처(Azure·Bedrock)는 잠깐 발생했다 사라지는 인시던트를 놓칠 수 있습니다.',
    's7.title': '독립성 · 프라이버시',
    's7.lead': 'AIWatch는 AI 서비스 신뢰도를 중립적으로 측정합니다. 그 결과를 데이터로 보여주고, 누구의 영향도 받지 않고 공개합니다.',
    's7.free.title': '무료 · 무가입', 's7.free.body': '공개 대시보드는 완전 무료이며, 계정이나 로그인 없이 누구나 이용할 수 있습니다. 개인정보(PII)는 수집하지 않습니다.',
    's7.open.title': '오픈소스', 's7.open.body': '상태 결정, 점수 산정, 수집 로직 전부가 AGPL-3.0으로 공개되어 있습니다. 방법론을 직접 검증할 수 있습니다.',
    's7.merit.title': '성과 기반', 's7.merit.body': 'Score와 Fallback 추천은 객관적으로 측정된 신뢰도에만 근거합니다. 순위나 추천은 비용으로 살 수 없습니다.',
    's7.privacy.title': '프라이버시', 's7.privacy.body': 'Microsoft Clarity 세션 리플레이는 동의 시에만 동작합니다. 동의 없이는 분석·광고 쿠키가 저장되지 않습니다.',
    's7.close': '이 중립성이 AIWatch 데이터를 의사결정에 쓸 수 있게 하는 핵심입니다 — AIWatch는 측정한 것만 말하고, 측정할 수 없는 것은 분명히 밝힙니다.',
    'footer.dashboard': '라이브 대시보드', 'footer.reports': '월간 리포트', 'footer.github': 'GitHub (오픈소스)', 'footer.rss': 'RSS'
  },
  en: {
    'nav.report': 'Monthly Report', 'nav.github': 'GitHub', 'nav.cta': 'Dashboard →',
    'toc.onthispage': '// on this page',
    'toc.sources': 'What we measure', 'toc.status': 'Status', 'toc.uptime': 'Uptime', 'toc.score': 'AIWatch Score', 'toc.latency': 'Latency', 'toc.incidents': 'Incidents · MTTR · Detection', 'toc.independence': 'Independence · Privacy',
    'hero.badge': 'METHODOLOGY',
    'hero.title': 'How AIWatch <em>Works</em> — Methodology',
    'hero.tagline': 'Independent, transparent measurement of AI service reliability — no account, no PII.',
    'hero.meta': '57 services · polled every 5 min',
    'hero.principle': '<strong>We publish what we can measure — and are explicit about what we can\\\'t.</strong>',
    's1.title': 'What we measure',
    's1.lead': 'AIWatch polls 57 AI services — 17 LLM APIs, 7 coding agents, 5 voice, 10 inference & infra, 2 search, 3 observability, 2 video, 2 image, 3 app builders, and 6 AI apps — up to every 5 minutes. The dashboard and the “Is X Down?” pages show times in your time zone.',
    's1.sourcesTitle': 'Data sources',
    's1.sourcesDesc': 'Status, incident, and uptime data are all collected from each service\\\'s official status page. The provider\\\'s published data is the primary source, and we never fill a missing value with our own estimate — how a missing official uptime is handled is covered in the <a href="#uptime">Uptime section</a> below. Provider status sources are ordered by the number of monitored services that use them; AIWatch direct measurement is listed separately at the end.',
    's1.src.atlassian': '— 22 services', 's1.src.incidentio': '— 15 services, per-component incidents + impact', 's1.src.betterstack': '— 7 services, incident RSS + uptime JSON', 's1.src.instatus': '— 2 services: fal.ai · Lyceum, component health + uptime', 's1.src.rootly': '— 1 service: Mistral, incidents and per-day outage segments read through a <strong>browser</strong>. Only a day the page labels “Major outage” is weighted as a full outage (1.0); other marked days are weighted 0.3. An incident the outage chart does not mark is scored as minor. An incident is shown only when the components the page marks it as impacting include one on the card (one whose impacted components cannot be matched to any page component is judged by its title)', 's1.src.cloudflare': '— 1 service: Replicate exact-component health and attributed incidents (active + resolved)', 's1.src.gcloud': '— 2 services: Gemini API, AI Studio', 's1.src.datadog': '— 1 service: OpenRouter component health + incidents', 's1.src.flashduty': '— 2 services: normalized DeepSeek API · DeepSeek App feed', 's1.src.awshealth': '— 1 service: Amazon Bedrock public events JSON API', 's1.src.rss': '— 3 services: Azure Status (Azure OpenAI) · SpaceXSI (status.x.ai) · Grok', 's1.src.probe': '— direct measurement of 43 AI service endpoints',
    's1.secTitle': 'Security-issue monitoring',
    's1.secDesc': 'On a track separate from status & reliability, we also track security issues affecting the AI stack, aggregated into the <strong>monthly report</strong>. This data does not feed the AIWatch Score or incident counts.',
    's1.sec.osv': '— SDK vulnerabilities (24 tracked PyPI · npm packages), enriched via GitHub Advisories', 's1.sec.nvd': '— first-party product CVEs (Claude Code, Codex, ChatGPT app, …)', 's1.sec.hn': '— security news about AI services (Algolia search API)',
    's2.title': 'Status determination',
    's2.lead': 'Per-service status is resolved by a layered priority chain and shown as <strong>Operational · Partial · Degraded · Down · Unknown</strong>. Unknown does not mean the service is impaired — it means AIWatch could not read the official status page for that provider, so it cannot confirm the status either way. Rules apply top-to-bottom and stop at the first match.',
    's2.1.tag': 'worst-of', 's2.1.title': 'Multi-component worst-of', 's2.1.body': 'When a user-facing surface spans multiple components (e.g. Grok Build (Cursor) IDE + Cloud Agents + Terminal UI), the worst of their statuses becomes the badge (Down > Degraded > Operational).',
    's2.2.tag': 'component match', 's2.2.title': 'Component match', 's2.2.body': 'If the service has a designated primary component, use that component\\\'s status.',
    's2.3.tag': 'overall indicator', 's2.3.title': 'Overall-indicator fallback', 's2.3.body': 'If no component is found, fall back to the page\\\'s overall indicator — but if no relevant unresolved incidents remain after filtering, treat as operational. This prevents cross-contamination on shared status pages (e.g. a ChatGPT incident shouldn\\\'t affect OpenAI API status).',
    's2.4.tag': 'title-based exclude bypass', 's2.4.title': 'Title-based exclude bypass', 's2.4.body': 'Even when a title-based exclude pattern matches, the incident is kept if its component tag starts with the service\\\'s primary component, or if its component IDs are among the service\\\'s badge components. The provider tagging an incident onto a component we watch is the provider\\\'s own assertion that it affects us, so it outranks title substring matching. (Component names can collide — one page carries two named "Login" — so IDs are what settle it.)',
    's2.5.tag': 'component-status filter', 's2.5.title': 'Component-status incident filter', 's2.5.body': 'The status page of a provider is split into per-product components. status.claude.com, for example, lists Claude API, Claude Code, claude.ai and Cowork separately, and AIWatch decides in advance which of those components each service follows. Even when only one of them is actually affected, providers sometimes attach a single incident to every one of those components. When the component we watch is shown as operational, we take it that whatever broke was a different component, and do not show that incident on the service. For some services the same test applies while we are down too: an incident on a component that is not ours is not shown, even when we happen to be degraded by something else. This applies to incidents still in progress; this step does not filter out one that has already been resolved. In two cases, though, being operational now is no evidence that the incident was never ours, and we go by whether the incident is attached to our component rather than by status, keeping it when it is. First, the provider rated the incident as "none" impact — nothing went down anywhere, so our component being operational is merely the default. Second, the provider records the window in which the incident affected each component — start and end — AIWatch reads that record, and the record names our component: there we keep showing the incident while it is in progress, even once the window has closed and our component is back to operational. The badge stays green there, matching the component\\'s real state.',
    's2.6.tag': 'fetch-failure cross-validation', 's2.6.title': 'Fetch-failure cross-validation', 's2.6.body': 'A status page we cannot read is published as Unknown, not as an outage. For services we probe directly, we judge it from those records once at least 2 of the last 3 probes (they run every 5 minutes, so a 15-minute window) recorded that service. A 429 rate-limit response is not counted: it says nothing about whether the service is healthy. Confirmed healthy reverts it to Operational; confirmed failing raises it to Degraded; anything that confirms neither leaves it Unknown. With no probe target, or fewer than 2 recent records, it also stays Unknown. If 70%+ of the services whose status pages are hosted in the same place (e.g. Statuspage) land in that state at once, we read it as an outage at the host rather than at the services, and revert them all to operational. We only override when the evidence is strong.',
    's2.partial': 'When the status page of a Better Stack multi-component service reports a problem with some components, AIWatch compares the share of affected components with a 10% threshold. Below 10%, the service stays operational and is displayed as <strong>Partial</strong>; at 10% or more, it is displayed as <strong>Degraded</strong> or <strong>Down</strong>. How components under maintenance count toward that share is covered in <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md#intermediate-partial-display-state--betterstack-threshold-722" target="_blank" rel="noopener">the Partial section of the status-determination reference</a>. In either case, the affected component\\'s real outage is reflected in the AIWatch Score &amp; ranking through uptime &amp; incident aggregation.',
    's2.maintenance': '<strong>Scheduled maintenance</strong> is not an outage, so it changes no status, uptime, AIWatch Score or calendar. It is shown instead, apart from the status, on the service’s dashboard card and details view, on its own “Is X Down?” page, and on the group page it belongs to, if any. AIWatch reads maintenance windows only from Atlassian Statuspage, incident.io, Datadog and Better Stack status pages; on any other service a window is not shown. Maintenance alerts go only to Discord and Slack subscriptions that turned them on, when AIWatch first sees a window and when it starts.',
    's2.note': 'The full ordered rules and the rationale for each are published in the open-source <a href="https://github.com/bentleypark/aiwatch/blob/main/docs/reference/status-determination.md" target="_blank" rel="noopener">status-determination reference</a>.',
    's3.title': 'Uptime',
    's3.lead': 'Uptime is <strong>computed by AIWatch over a 30-day window from the incident and outage records the provider publishes</strong>. We do not copy the % a provider shows on its own page.',
    's3.why30': '<strong>Why 30 days.</strong> Providers report uptime over different periods — 30, 60 or 90 days. Figures over different periods cannot be compared, so AIWatch recomputes them over a trailing 30 days. The Score uses that same period for its other components (incidents, recovery).',
    's3.official': 'Official', 's3.officialDesc': '— computed by AIWatch over the <strong>trailing 30 days</strong> from the <strong>per-day and component-impact records</strong> the provider publishes on its status page. So our number can differ from the % a provider shows on its own page. <strong>We do not hide that.</strong> The Uptime card on each service page states <strong>what the number rests on</strong>: the provider\\'s own figure where we hold one, or the number of days we actually computed over when the provider\\'s records do not reach back 30.',
    's3.platform': 'Platform', 's3.platformDesc': '— <strong>different evidence, and a different aggregation</strong>. On a status page run by Better Stack, the outage records are <strong>downtime measured by Better Stack monitors</strong>, not incidents the provider declared. We apply the 1.0 / 0.3 weighting below <strong>per day</strong> (a degraded day at 0.3, a down day at 1.0), and <strong>each monitor is measured only over the days it actually covered</strong> — so one service\\'s figure can average a 7-day monitor together with 30-day ones. It is also not the provider vouching for an SLA, so we label it separately.',
    's3.grouped': 'DeepSeek groups several components under one section and publishes a separate uptime% for the section as a whole — its status page labels it "对话服务(Chat Service)" (its own name for the section, not an AIWatch label), covering its Instant/Expert/Vision Mode, File Upload and Search components. When a service\\'s scope matches that section exactly (DeepSeek App), the provider\\'s own section figure is shown beside ours when it differs; when there is no section (DeepSeek API\\'s 2 components), the lowest of the provider\\'s component figures is shown instead. In both cases the uptime that enters the Score is the one AIWatch computes itself, per component over 30 days, taking the lowest. An Atlassian Statuspage shows the uptime of a group as the average of its components; for a service on such a page AIWatch applies the same lowest-component rule, so our figure can read lower than that page\\'s group figure. The choice keeps one component\\'s outage from being averaged away.',
    's3.weighted': '<strong>Weighted impact time:</strong> downtime is counted not as raw incident count but as affected time weighted by severity — full outage (critical · major) = 1.0, partial outage and degraded performance (minor) = 0.3 by default, informational = excluded, and <strong>announced maintenance = excluded</strong> (we do not penalise a provider for announcing a window). Atlassian Statuspage\\\'s uptime record holds only partial and major outage time, with no degraded-performance time, so on that source degraded performance adds nothing — we do not invent downtime the provider does not record. The Platform label applies it per day — see the caveat above.',
    's3.incidentGap': 'Incident COUNT and uptime can differ. Some providers log a brief degradation in their availability record but <strong>never publish it as a formal incident</strong> (fal and Hugging Face have shown minutes-to-an-hour degradations this way). Uptime reflects that real downtime, so a service can read below 100% even with no recent incidents listed — the outage was real, the provider just did not announce it.',
    's3.limits.label': 'Coverage & limits — what we can\\\'t measure and why',
    's3.limits.intro': 'These services\\\' status pages do not expose a comparable rolling 30-day uptime %. We never fill it with a guess — they show "— Not provided".',
    's3.limits.col1': 'Service', 's3.limits.col2': 'Reason',
    's3.limits.none': 'Publishes no official rolling 30-day uptime',
    's3.limits.nonComparable': 'Exposed only in a form that cannot be compared with a 30-day figure — one status label per day, with no duration',
    's4.title': 'AIWatch Score',
    's4.coverage': '<strong>Services under 30 days:</strong> A service that has been monitored for fewer than 30 days shows no score or grade and is held out of the reliability ranking, so a short observation window cannot rank it. Once 30 days have passed, this rule no longer withholds it. Its status and incident history are shown as usual. This is separate from the 7-day probe-data rule for Responsiveness below.',
    's4.intro': 'AIWatch Score is a composite 0–100 reliability metric combining uptime, incident affected days, recovery time, and (for probed services) responsiveness. It is based on 30-day data.',
    's4.formulaStr': 'AIWatch Score = Uptime + Incidents + Recovery + Responsiveness',
    's4.input': 'Input', 's4.points': 'Points', 's4.below': 'or below', 's4.days': 'days', 's4.min': 'min', 's4.hour': 'h',
    's4.uptime.title': 'Uptime Score (0–40)',
    's4.inc.title': 'Incident Score (0–25)',
    's4.inc.note': 'Table values assume critical/major impact days (weight 1.0). Minor-only days are weighted 0.3 — e.g. 5 minor days ≈ 1.5 weighted days ≈ 21.5 points.',
    's4.inc.why': '<strong>Why affected days:</strong> some services split one outage into several incidents, per model or per component, so it gets counted multiple times. We use affected days instead of raw count, each day weighted by its worst impact — critical/major = 1.0, minor = 0.3, informational/null = excluded. An incident belongs to the period it started in, and a resolved one counts every day from the one it started to the one it resolved.',
    's4.inc.freq': '<strong>Counted by day:</strong> days are UTC days, except that an outage recorded only per day keeps its recorded day. Within one day, an incident counts once however long it lasted (duration mostly shows up in the Uptime and Recovery scores). A service that posts short minor notices on many days can therefore score lower here — e.g. a 5-minute minor notice on 10 days ≈ 3.0 weighted days ≈ 18.5 points, while one 12-hour major outage that starts and ends on the same day ≈ 1.0 weighted day ≈ 22.6 points. Posting more often does not mean being less reliable, so read this component together with the Uptime score when comparing services.',
    's4.rec.title': 'Recovery Score (0–15)',
    's4.rec.note': 'MTTR is the 30-day median of resolved-incident impact windows (for a small sample of fewer than 3, an unusually long value is eased toward a 1-hour baseline so a single long incident cannot over-penalize a low-incident service). Incidents that overlap in time are merged into one window.',
    's4.resp.title': 'Responsiveness Score (0–20)',
    's4.resp.desc': 'Measures actual endpoint speed and stability via 5-minute health-check probes (43 AI services). Combines response speed and consistency.',
    's4.resp.speed': 'Speed (0–10) — exp decay on p50 RTT',
    's4.resp.stability': 'Stability (0–10) — exp decay on combined coefficient of variation',
    's4.resp.na1': 'AI apps aren\\'t probed. Coding agents are probed directly when they expose a representative endpoint (e.g. Grok Build (Cursor)), and Claude Code / Codex inherit the responsiveness of their underlying API (Claude, OpenAI). 3 other AI services outside the 43-service probe set (Azure OpenAI, Modal, AI Studio) are not probed either.',
    's4.resp.na2': 'Their score is rescaled from the 80-point base to 100 (computed on the available components).',
    's4.resp.naFormula': 'probe-less: rescale base 80 → 100',
    's4.resp.insufficient': 'A probed service receives a 5% penalty while any of the last 7 days has no usable probe data, as in its first week or after a long outage.',
    's4.noUptime.title': 'Services without uptime data',
    's4.noUptime.desc': 'Some services (Gemini, SpaceXSI, Replicate, Bedrock, etc.) publish no official uptime. We never estimate the displayed uptime % — but rescaling the score over the remaining available components (dropping the 40-point uptime component) is mathematically equivalent to filling that component with a fixed 40/60 of the sum of the other three — not a measured value — so a rescaled score is not on the same scale as one with real uptime measured. Services that ARE probed (Gemini, SpaceXSI, Replicate, etc.) are scored on incidents + recovery + responsiveness only after 7+ valid probe days, and shown in a separate ranking table — never mixed with services that have official uptime. Services with no probe either have only incidents + recovery left as signals — too thin for a trustworthy score, so we publish no score for them and provide incident tracking only.',
    's4.replicateProbe': 'Replicate retains its existing direct-probe history when its status-page source changes. If a valid probe summary already exists, its score is shown immediately at medium confidence; the migration does not reset that eligibility.',
    's4.noUptime.formula': 'Score = (sum of available component scores) / (sum of their maxima) × 100',
    's4.noUptime.formulaSub': '— uptime 40 points excluded',
    's4.grades.title': 'Grade thresholds',
    's5.title': 'Latency (Probe RTT)',
    's5.lead': 'We measure the endpoints of 43 AI services directly from the Cloudflare Workers edge every 5 minutes, producing p50 / p75 / p95 percentiles. The dashboard’s Latency page lists the median of each service’s last 24 hours of measurements, with the latest one beside it.',
    's5.limit.label': 'Key limit — network RTT ≠ inference latency',
    's5.limit.body': 'Probe RTT measures <strong>network round-trip time</strong>, NOT a model\\\'s inference (token-generation) latency. It reflects how fast the endpoint responds at the network layer, not how fast the service generates tokens.',
    's5.limit.failed': '<strong>Failed probes:</strong> A probe that gets no response (timeout) or a server error (HTTP 5xx) is left out of the latency value and its percentiles and counted as a failure instead — the time a server takes to fail is not how fast the service responds. A 4xx answer to our unauthenticated request means the server responded, so it is kept as a measurement.',
    's5.limit.probe': '<strong>No probe:</strong> The Latency page covers services whose endpoint we probe directly, in every category except apps. Services we do not probe (AI apps, some coding agents, Azure OpenAI, Modal and AI Studio) are not listed.',
    's6.title': 'Incidents · MTTR · Detection',
    's6.counting.title': 'Incident counting',
    's6.counting.body': 'Incident counts reflect all affected components per service. Providers differ in reporting granularity — those that file one outage per component (e.g. Mistral) inflate their totals versus service-level reporters. A higher count does not mean lower reliability; adjust for granularity before comparing across providers.',
    's6.counting.overlap': 'Per-service downtime totals appear in the monthly report, and from September 2026 incidents that overlap in time are counted once in them: time when several were open at once is added once, as one impact window, not once per incident, and the longest incident is the longest such window. Reconstructed entries (below) are daily totals, so they are still added one by one. The incident count still counts every incident.',
    's6.counting.reconstructed': 'A Better Stack status page may stop publishing the incidents its monitors used to create. AIWatch then fills the downtime days the feed does not cover from the daily availability record published on the same page. One incident is not one entry there: each component contributes one entry for every day it had downtime. Only the last 30 days are filled, and nothing older than the oldest item still in the feed. A day with under 10 minutes of downtime and the current, unfinished day are left out too. An entry built this way is a daily total rather than the length of one incident, so it is excluded from MTTR.',
    's6.mttr.title': 'Recovery time (MTTR)',
    's6.mttr.body': 'The Score\\\'s Recovery component uses a 30-day median. The ServiceDetails "Recovery" card is a separate display — a 7-day median + worst ("typical 15m · worst 29h34m"). The figures can legitimately differ.',
    's6.pastRecovery': 'On the “Is X Down?” page, in the dashboard analysis window, in Discord new-incident alerts and in the Slack feed, AIWatch shows beside the AI recovery estimate how long past incidents of that service took to recover: the median, and the time within which 80% of them recovered. It is computed once a day from AIWatch’s own record of resolved incidents (up to the last 50 per service), not by the AI model. Each incident counts once. Incidents opened by a provider’s automatic monitor, incidents reconstructed from a Better Stack feed and records with no measurable duration are left out, and an operator-corrected duration replaces the published one. The line appears only when at least 10 incidents remain, and it states how many it is based on and the earliest date.',
    's6.detection.title': 'Detection',
    's6.detection.body': 'AIWatch does not measure how quickly it detects an incident. Because status-page polling is necessarily later than an official publish, it <strong>never claims to be "faster than the official status page"</strong>. What the monthly report shows is the number of RTT degradation detections. One detection is counted when direct probes to a service fail (no answer or a server error) or take more than 3× their usual median 3 times in a row, at most once per service per hour. The report also shows how many of those were not on the status page at the time of detection. A detection is a signal, not a confirmed outage. None of this feeds the AIWatch Score or any dashboard number.',
    's6.limit.label': 'Limit',
    's6.limit.body': 'Sources that only retain recent items (Azure · Bedrock) can miss short-lived incidents that appear and disappear quickly.',
    's7.title': 'Independence · Privacy',
    's7.lead': 'AIWatch measures AI service reliability — neutrally. It shows the results as data and publishes them free of anyone\\\'s influence.',
    's7.free.title': 'Free · No signup', 's7.free.body': 'The public dashboard is completely free and open to anyone — no account, no login. We collect no personally identifiable information (PII).',
    's7.open.title': 'Open source', 's7.open.body': 'Status determination, scoring, and collection logic are all published under AGPL-3.0. You can verify the methodology yourself.',
    's7.merit.title': 'Merit-based', 's7.merit.body': 'The Score and Fallback recommendations are based only on measured reliability. Rank and recommendations cannot be bought.',
    's7.privacy.title': 'Privacy', 's7.privacy.body': 'Microsoft Clarity session replay runs only with consent. Without consent, no analytics or ad cookies are stored.',
    's7.close': 'This neutrality is what makes AIWatch data usable for decisions — we say only what we measure, and are explicit about what we can\\\'t.',
    'footer.dashboard': 'Live dashboard', 'footer.reports': 'Monthly reports', 'footer.github': 'GitHub (open source)', 'footer.rss': 'RSS'
  }
};

// Methodology defaults to English — the page is <html lang="en"> and English-indexed for SEO.
// The KO/EN toggle still lets visitors switch; we no longer auto-detect to KO.
let currentLang = 'en';

function setLang(lang) {
  currentLang = lang;
  document.querySelectorAll('.lang-btn').forEach(function (btn) {
    btn.classList.toggle('active', btn.getAttribute('data-lang') === lang);
  });
  document.querySelectorAll('[data-i18n]').forEach(function (el) {
    var key = el.getAttribute('data-i18n');
    if (i18n[lang] && key in i18n[lang]) el.innerHTML = i18n[lang][key];
  });
  document.documentElement.lang = lang;
}

try {
  setLang(currentLang);

  // CSP-safe (#482): all interactivity via addEventListener — no inline handlers.
  // Lang toggle (delegated on each button).
  document.querySelectorAll('.lang-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var l = btn.getAttribute('data-lang');
      if (l) setLang(l);
    });
  });

  // GA4 link-click events — wired from data-ga / data-ga-loc attributes.
  document.querySelectorAll('[data-ga]').forEach(function (el) {
    el.addEventListener('click', function () {
      if (typeof gtag === 'function') {
        gtag('event', el.getAttribute('data-ga'), {
          location: el.getAttribute('data-ga-loc') || 'methodology',
          source: 'methodology'
        });
      }
    });
  });

  // Scroll-spy: the active section is the LAST one whose top has scrolled above a line just below
  // the sticky nav. Pure geometry (rAF-throttled scroll) — robust vs IntersectionObserver, whose
  // band catches BOTH adjacent sections at a boundary (the off-by-one highlight after jumping up).
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll('.toc-nav a[href^="#"]'));
  var spySections = tocLinks
    .map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); })
    .filter(Boolean);
  if (spySections.length) {
    var currentId = null;
    var setActive = function (id) {
      if (id === currentId) return;   // skip redundant re-toggles + scrollIntoView
      currentId = id;
      tocLinks.forEach(function (a) {
        var on = a.getAttribute('href') === '#' + id;
        a.classList.toggle('active', on);
        // Keep the active chip visible in the collapsed horizontal bar (mobile).
        if (on) a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
    };
    var pick = function () {
      // A section becomes active once its top crosses an imaginary line below the sticky chrome.
      // These offsets are empirically tuned to sit just under the sticky nav (56px) and above each
      // section's scroll-margin-top (72px desktop / 108px mobile) — they are NOT the sum of those
      // values; the line deliberately sits higher so a section activates as its heading approaches.
      // Mobile (<=860px) needs a larger offset because the horizontal TOC bar also stacks on top.
      var navLine = window.innerWidth <= 860 ? 120 : 90;
      // Near the page bottom the last section can't scroll up to the line (not enough content
      // below it) — force it active once the page bottom is within view.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120) {
        setActive(spySections[spySections.length - 1].id);
        return;
      }
      var id = spySections[0].id;
      for (var i = 0; i < spySections.length; i++) {
        if (spySections[i].getBoundingClientRect().top <= navLine) id = spySections[i].id;
        else break;
      }
      setActive(id);
    };
    var ticking = false;
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { pick(); ticking = false; });
    }, { passive: true });
    pick();
  }
} catch (e) { console.error('[methodology] Client init failed:', e); }
</script>
${cookieBannerHtml(nonce)}
</body>
</html>
`
}
