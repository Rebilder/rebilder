/**
 * A business's hours and services as structured data, for the site owner to
 * put in a page's `<head>`.
 *
 * The gateway never changes the site's HTML, so, like `llmsTxtLink` and
 * `markdownAlternate`, these are helpers the owner calls while rendering:
 *
 *   - `businessJsonLd`: the schema.org blocks (one `LocalBusiness` carrying
 *     the opening hours, one `Service` per service), rendered by
 *     `renderBusinessJsonLd` in `@rebilder/render-md`. The hosted paths and
 *     the WordPress plugin print the output of the same renderer.
 *   - `jsonLdScript`: one block as the text of a
 *     `<script type="application/ld+json">` element.
 *
 * Pass the hours and the service documents the site already hands
 * `sources.document`, and the page and its markdown copy state the same facts.
 * Every value is the one passed in: a business with no hours gets no
 * `LocalBusiness` block, a service with no price gets no offer, and nothing
 * passed in means an empty list.
 */

import { renderBusinessJsonLd, type BusinessJsonLdSource } from '@rebilder/render-md'

export type { BusinessJsonLdSource }

/**
 * The schema.org blocks for a business's page: its hours as one
 * `LocalBusiness`, then each service as a `Service`. Pure and synchronous:
 * safe to call while rendering a page. Empty when nothing was stated.
 *
 * ```tsx
 * const blocks = businessJsonLd({
 *   name: 'Bloom Salon',
 *   url: 'https://bloom.example',
 *   hours,                 // the HoursSpec your hours page states
 *   services: [haircut],   // the DocumentSource your service pages return
 * })
 * {blocks.map((block) => (
 *   <script
 *     key={String(block.name)}
 *     type="application/ld+json"
 *     dangerouslySetInnerHTML={{ __html: jsonLdScript(block) ?? '' }}
 *   />
 * ))}
 * ```
 */
export function businessJsonLd(source: BusinessJsonLdSource): Record<string, unknown>[] {
  return renderBusinessJsonLd(source)
}

/** `<`, `>`, `&` and the two line separators a script element must not carry raw. */
const SCRIPT_UNSAFE = /[<>&\u2028\u2029]/g

const SCRIPT_ESCAPES: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

/**
 * A JSON-LD block as the text of a `<script type="application/ld+json">`
 * element, or `null` when the value is not JSON.
 *
 * In valid JSON these characters occur only inside strings, so writing each as
 * its `\uXXXX` escape changes no value and leaves nothing in the text that can
 * close the element or open another. Put the result in the element as it is;
 * do not HTML-escape it again.
 */
export function jsonLdScript(block: unknown): string | null {
  let json: string | undefined
  try {
    json = JSON.stringify(block)
  } catch {
    return null
  }
  if (typeof json !== 'string') return null
  return json.replace(SCRIPT_UNSAFE, (char) => SCRIPT_ESCAPES[char] ?? char)
}
