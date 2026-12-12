/**
 * A page's HTML → the document its markdown copy is rendered from.
 *
 * This is what `config.pages` runs on every page that has no source of its
 * own, and it is exported (`htmlToDocument`) so a site can call it from a
 * resolver, a build step or a test.
 *
 * Where each part of the copy comes from, all of it the page's own:
 *
 *   title    the first `<h1>` in the content, else `og:title`, else `<title>`
 *   summary  `<meta name="description">`, else `og:description`
 *   facts    the page's JSON-LD: price, availability, rating, dates
 *   actions  public booking, quote, contact and browsing links in navigation
 *   sections the content of `<main>` (or `<body>`), in document order
 *
 * A page with no title, or with almost no text in its content, has no copy:
 * the function returns null and the gateway serves the site's HTML. A page
 * that is filled in by JavaScript after it loads looks like that, and an
 * empty copy would tell an assistant the page says nothing.
 */

import type { DocumentSource } from '@rebilder/render-md'
import { navigationActions } from './actions'
import { escapeLineStart, escapeText } from './escape'
import { pageFacts } from './facts'
import { parsePage } from './html'
import { pageBody } from './markdown'

/** Below this much text in the content there is no page to copy. */
const MIN_TEXT_LENGTH = 80

export interface PageCopy {
  document: DocumentSource
  /** The page asks search engines not to index it (`<meta name="robots">`). */
  noindex: boolean
}

function clean(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  return text === '' ? undefined : text
}

/**
 * Build the document for a page from its HTML. `pageUrl` is the page's own
 * address: it becomes the document's URL and relative links resolve against
 * it. Returns null when there is no copy to make. Never throws.
 */
export function htmlToDocument(html: string, pageUrl: string | URL): PageCopy | null {
  try {
    const base = new URL(pageUrl)
    base.hash = ''
    const page = parsePage(html)
    if (page === null) return null

    const body = pageBody(page, base)
    if (body.textLength < MIN_TEXT_LENGTH) return null

    // The page's own words from outside its content are text like any other:
    // they are escaped before they are set in the copy (./escape).
    const named = clean(page.meta['og:title']) ?? clean(page.title)
    const title = body.title ?? (named === undefined ? undefined : escapeText(named))
    if (title === undefined) return null

    const described = clean(page.meta['description']) ?? clean(page.meta['og:description'])
    const summary = described === undefined ? undefined : escapeLineStart(escapeText(described))
    const { facts, updated } = pageFacts(page.jsonLd)
    const actions = navigationActions(page.root, base)
    const robots = `${page.meta['robots'] ?? ''},${page.meta['googlebot'] ?? ''}`.toLowerCase()

    const document: DocumentSource = {
      url: base.href,
      title,
      kind: 'page',
      sections: body.sections,
      ...(actions.length ? {actions} : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(facts.length > 0 ? { facts } : {}),
      ...(updated !== undefined ? { updated } : {}),
    }
    return { document, noindex: /\bnoindex\b|\bnone\b/.test(robots) }
  } catch {
    return null
  }
}
