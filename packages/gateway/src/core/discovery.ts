/**
 * How an agent reaches a site directly: the addresses the gateway serves for
 * it (`/llms.txt`, the ask endpoint, an MCP server) and the text that names
 * them.
 *
 * ONE FUNCTION PER TEXT. Every word an agent reads about these addresses is
 * written by exactly one function:
 *
 *   - `askThisSiteSection`: the `## Ask this site` section of llms.txt;
 *   - `howToAskPage`: the page `GET /ask` returns without a question;
 *   - `askLine`: the one visible line a site owner may choose to show;
 *   - `askInvitation` (core/ask.ts): the line in each markdown copy.
 *
 * Other implementations of the same discovery (the WordPress plugin) port
 * these functions. Change the text here and nowhere else, and port the change.
 *
 * Every address is absolute, built from `discoveryOrigin`
 * (`config.publicOrigin`, else the request's origin) and `config.mountPath`,
 * because a reader holding only a body has no base URL to resolve a path
 * against.
 */

import {
  advertisedAskPath,
  discoveryOrigin,
  markdownAddress,
  MCP_PATH,
  mcpAdvertised,
  resolveMountPath,
  servedOrigin,
} from './ask'
import { composeLlmsTxt } from './llms-txt'
import { pagesOptions } from './pages'
import type { GatewayConfig, GatewayLlmsTxt } from './types'

/** Where the gateway serves llms.txt, before `config.mountPath`. */
export const LLMS_TXT_PATH = '/llms.txt'

/**
 * The media type llms.txt is served with, and the `type` every link to it
 * names (the `Link` header, `llmsTxtLink`, the Shopify theme embed). The
 * response adds `charset=utf-8`, a parameter of the same type.
 */
export const LLMS_TXT_TYPE = 'text/plain'

/** The addresses an agent can use on one site, all absolute. */
export interface SiteAgentAddresses {
  /** The site's host as agents see it, such as `shop.example.com`. */
  host: string
  /** `config.mountPath`, or `''`. */
  mount: string
  /**
   * The ask endpoint, without a query, safe to write into markdown
   * (`markdownAddress`). Absent when none is advertised.
   */
  ask?: string
  /** The MCP server, safe to write into markdown. Absent when none is named. */
  mcp?: string
  /** The site's read-only UCP description, never a cart or payment URL. */
  checkout?: { discovery: string; requireVerified: boolean }
  /** llms.txt. Absent when the gateway does not serve it. */
  llmsTxt?: string
  /**
   * Whether a page's own address answers `Accept: text/markdown` with its
   * markdown copy on this site, so llms.txt may say so.
   */
  markdown: boolean
  /** Whether `<page>.md` serves the page's markdown (`config.markdownUrls`). */
  markdownUrls: boolean
}

/**
 * `config.llmsTxt` normalised: the options when the gateway serves llms.txt,
 * else null. Off unless the site sets it: `/llms.txt` is an address on the
 * site, and a site that updates the package keeps whatever it serves there.
 */
export function llmsTxtOptions(config: GatewayConfig): GatewayLlmsTxt | null {
  const { llmsTxt } = config
  if (typeof llmsTxt === 'object' && llmsTxt !== null) return llmsTxt
  return llmsTxt === true ? {} : null
}

/**
 * Whether every page's own address answers `Accept: text/markdown` on this
 * site: `pages` is on, or the owner says so (`llmsTxt.pagesAsMarkdown`).
 * Without either, a page with no source returns its HTML, so llms.txt does
 * not say every page can be read as markdown. `markdownUrls` alone does not
 * change that: it adds a `.md` address for the pages that have a copy, and
 * a page with no source has none.
 */
function servesPagesAsMarkdown(config: GatewayConfig): boolean {
  const stated = llmsTxtOptions(config)?.pagesAsMarkdown
  if (typeof stated === 'boolean') return stated
  return pagesOptions(config) !== null
}

/**
 * The address a read of llms.txt is recorded under, or `undefined` when the
 * gateway does not serve the file: where it is served (`config.mountPath` in
 * front), on the origin the site's requests are recorded on. That is
 * `servedOrigin`, not `config.publicOrigin`: the event sits beside the
 * site's other events, whatever address the file itself names.
 */
export function llmsTxtRecordedUrl(config: GatewayConfig, url: URL): string | undefined {
  if (llmsTxtOptions(config) === null) return undefined
  return `${servedOrigin(config, url)}${resolveMountPath(config.mountPath)}${LLMS_TXT_PATH}`
}

function checkoutAddress(
  config: GatewayConfig,
  base: string,
  request: URL,
): SiteAgentAddresses['checkout'] {
  try {
    const read = config.checkoutDiscovery ?? config.protocols?.checkoutDiscovery
    if (!read || !base.startsWith('https://')) return
    const current = read()
    if (
      !current ||
      !current.storeId ||
      current.storeId !== config.storeId ||
      typeof current.requireVerified !== 'boolean'
    )
      return
    if (/^https?:/i.test(config.storeId) && new URL(config.storeId).origin !== request.origin)
      return
    return {
      discovery: markdownAddress(base + '/.well-known/ucp'),
      requireVerified: current.requireVerified,
    }
  } catch {
    // A failing optional capability must not break the site's answers.
    return
  }
}

function checkoutLine(checkout: NonNullable<SiteAgentAddresses['checkout']>): string {
  const gate = checkout.requireVerified ? ' Only verified assistants can request a link.' : ''
  return `Read the store’s [checkout options](${checkout.discovery}) to find its endpoint.${gate} Check the selected items there before sharing a link. The customer reviews the order and pays at the store’s checkout.`
}

/** A site-wide descriptor, not a promise to sell a particular item. */
export function withCheckoutLink(response: Response, addresses: SiteAgentAddresses): Response {
  const checkout = addresses.checkout
  if (!checkout || response.status !== 200 || response.bodyUsed) return response
  const headers = new Headers(response.headers)
  const label = checkout.requireVerified
    ? 'Checkout options for verified assistants'
    : 'Checkout options'
  headers.append(
    'Link',
    `<${checkout.discovery}>; rel="service-desc"; type="application/json"; title="${label}"`,
  )
  headers.set('cache-control', 'private, no-store')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** The addresses this config serves for agents, at the site `url` belongs to. */
export function siteAgentAddresses(config: GatewayConfig, url: URL): SiteAgentAddresses {
  const origin = discoveryOrigin(config, url)
  const mount = resolveMountPath(config.mountPath)
  const base = `${origin}${mount}`
  const askPath = advertisedAskPath(config)
  const checkout = checkoutAddress(config, base, url)
  // The ask and MCP addresses are written into markdown (the llms.txt
  // section, the ask page), so they are made safe for it here, once, as the
  // WordPress plugin's `site_addresses` makes them.
  return {
    host: new URL(origin).host,
    ...(checkout ? { checkout } : {}),
    mount,
    ...(askPath !== undefined ? { ask: markdownAddress(`${origin}${askPath}`) } : {}),
    ...(mcpAdvertised(config) ? { mcp: markdownAddress(`${base}${MCP_PATH}`) } : {}),
    ...(llmsTxtOptions(config) !== null ? { llmsTxt: `${base}${LLMS_TXT_PATH}` } : {}),
    markdown: servesPagesAsMarkdown(config),
    markdownUrls: config.markdownUrls === true,
  }
}

/** How to get one page as markdown, for the site these addresses belong to. */
function markdownInstruction(addresses: SiteAgentAddresses): string {
  if (addresses.mount !== '') {
    return `add \`${addresses.mount}\` before a page's path and request that address with \`Accept: text/markdown\`${
      addresses.markdownUrls ? ', or add `.md` to the end of it' : ''
    }.`
  }
  return `request a page's own address with \`Accept: text/markdown\`${
    addresses.markdownUrls ? ', or add `.md` to its path' : ''
  }.`
}

/**
 * THE llms.txt SECTION: how to ask this site, its MCP server, and how to read
 * a page as markdown. Returned as lines in the shape `renderSection` uses: a
 * blank line, the heading, a blank line, the items.
 *
 * Each item is written only when it is true for the site. Titled
 * `## Ask this site` when there is an ask address or an MCP server; with
 * neither it is `## Read this site`, with the markdown line alone; with none
 * of the three there is no section at all.
 */
export function askThisSiteSection(addresses: SiteAgentAddresses): string[] {
  const items: string[] = []
  if (addresses.ask !== undefined) {
    items.push(
      `- [Ask a question](${addresses.ask}?q={question}): Get an answer from this site's own pages, with the page each part came from. Answers are JSON; send \`Accept: text/markdown\` for Markdown. To post instead, send \`{"query": "..."}\` to the same address.`,
    )
  }
  if (addresses.mcp !== undefined) {
    items.push(
      `- [MCP server](${addresses.mcp}): Call the \`ask_business\` tool with your question.`,
    )
  }
  const asks = items.length > 0
  if (addresses.checkout) items.push('- ' + checkoutLine(addresses.checkout))
  if (addresses.markdown) items.push(`- Pages as Markdown: ${markdownInstruction(addresses)}`)
  if (items.length === 0) return []
  return ['', `## ${asks ? 'Ask this site' : 'Read this site'}`, '', ...items]
}

/** How long one generated llms.txt is kept in memory, in milliseconds. */
const LLMS_TXT_KEEP_MS = 60_000
/** The most copies kept for one config: one per origin and reader. */
const LLMS_TXT_MAX_COPIES = 16

/**
 * Generated bodies, per config object. Building one runs the catalog,
 * collection and policies sources, so a copy is kept for a minute; every read
 * is still recorded by the caller. Weak, so a discarded config takes its
 * copies with it, and bounded per config. A caller that builds a config for
 * each request (the hosted gateway does, per tenant) gets no reuse: each read
 * is made fresh.
 */
const LLMS_TXT_COPIES = new WeakMap<GatewayConfig, Map<string, { body: string; until: number }>>()

/**
 * The llms.txt the gateway serves itself (`config.llmsTxt`), for the site
 * `url` belongs to: the name (default the host), the description when one is
 * set, the `## Ask this site` section, then the source and owner sections.
 *
 * `section: false` leaves the section out, for Rebilder's page reader: it
 * reads the file for the site's pages, and the section's addresses are not
 * pages (the same reason it gets no invitation line).
 */
export async function siteLlmsTxt(
  config: GatewayConfig,
  url: URL,
  { section = true }: { section?: boolean } = {},
): Promise<string> {
  const addresses = siteAgentAddresses(config, url)
  const gate = addresses.checkout?.requireVerified ?? 'off'
  const key = `${gate}\n${addresses.llmsTxt ?? addresses.host}\n${section ? 'section' : 'plain'}`
  const now = Date.now()
  let copies = LLMS_TXT_COPIES.get(config)
  const kept = copies?.get(key)
  if (kept !== undefined && kept.until > now) return kept.body

  const options = llmsTxtOptions(config) ?? {}
  const body = await composeLlmsTxt(
    config,
    {
      baseUrl: discoveryOrigin(config, url),
      siteName: options.siteName ?? addresses.host,
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.sections !== undefined ? { sections: options.sections } : {}),
    },
    section ? askThisSiteSection(addresses) : [],
  )

  if (copies === undefined) {
    copies = new Map()
    LLMS_TXT_COPIES.set(config, copies)
  }
  copies.delete(key)
  if (copies.size >= LLMS_TXT_MAX_COPIES) {
    for (const [name, copy] of copies) {
      if (copy.until <= now) copies.delete(name)
    }
    if (copies.size >= LLMS_TXT_MAX_COPIES) {
      const oldest = copies.keys().next().value
      if (oldest !== undefined) copies.delete(oldest)
    }
  }
  copies.set(key, { body, until: now + LLMS_TXT_KEEP_MS })
  return body
}

/**
 * The response for llms.txt: plain text, checked again by a cache on every
 * request so each read is recorded. `privateNoStore` for a copy chosen by who
 * asked, which a shared cache must never hand to anyone else.
 */
export function llmsTxtResponse(
  body: string,
  method: string,
  { privateNoStore = false }: { privateNoStore?: boolean } = {},
): Response {
  return new Response(method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'content-type': `${LLMS_TXT_TYPE}; charset=utf-8`,
      'cache-control': privateNoStore ? 'private, no-store' : 'public, max-age=0, must-revalidate',
    },
  })
}

/** The response for the ask page. Never stored: Rebilder's connection check uses the same address. */
export function howToAskResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** A question every business can answer, for the example on the ask page. */
const EXAMPLE_QUESTION = 'What do you offer?'

/**
 * THE PAGE `GET /ask` RETURNS WITHOUT A QUESTION: what the address does, the
 * GET template, one example, the answer formats, and the MCP server when one
 * is named. Markdown. `addresses.ask` must be set; without it there is no ask
 * page to serve.
 */
export function howToAskPage(addresses: SiteAgentAddresses): string {
  const ask = addresses.ask ?? ''
  const example = `${ask}?q=${encodeURIComponent(EXAMPLE_QUESTION).replace(/%20/g, '+')}`
  const lines = [
    `# Ask ${addresses.host}`,
    '',
    "This site answers questions from its own pages and names the page each part of the answer came from.",
    '',
    '## Ask',
    '',
    `\`GET ${ask}?q={question}\``,
    '',
    `Example: ${example}`,
    '',
    `Answers are JSON. Send \`Accept: text/markdown\` for Markdown, or POST \`{"query": "..."}\` to the same address. A question the pages do not answer gets the status \`unanswered\`.`,
  ]
  if (addresses.mcp !== undefined) {
    lines.push(
      '',
      '## MCP',
      '',
      `Connect to ${addresses.mcp} and call the \`ask_business\` tool with your question.`,
    )
  }
  if (addresses.checkout) lines.push('', '## Checkout', '', checkoutLine(addresses.checkout))
  return `${lines.join('\n')}\n`
}

/** The ask address and a line to show on the page, from `askThisSite`. */
export interface AskThisSite {
  /** The ask endpoint, without a query, such as `https://example.com/ask`. */
  address: string
  /** One plain line naming the address, for the site owner to show if they choose. */
  line: string
}

/**
 * THE VISIBLE LINE a site owner may put on a page: one plain sentence that
 * names the ask address. Shown only where the owner places it; the gateway
 * never adds it to the HTML. The Shopify theme embed renders the same words.
 */
export function askLine(address: string): string {
  return `AI assistants can ask this site directly at ${address}?q=your+question for an answer from its own pages.`
}

/**
 * The ask address and a suggested line for the page at `url`, or `null` when
 * the site advertises no ask endpoint (no live `ask`, no `askPath`). Pure and
 * synchronous: safe to call while rendering a page.
 *
 * ```tsx
 * const ask = askThisSite(gatewayConfig, 'https://example.com/')
 * {ask && <a href={ask.address}>Ask us a question</a>}
 * ```
 */
export function askThisSite(config: GatewayConfig, url: string | URL): AskThisSite | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const { ask } = siteAgentAddresses(config, parsed)
  return ask === undefined ? null : { address: ask, line: askLine(ask) }
}

/**
 * The `<link rel="describedby">` an HTML page should carry in its `<head>`,
 * naming the site's llms.txt, or `null` when the gateway does not serve it
 * (`config.llmsTxt`). The same target as the `Link` header on HTML
 * pass-through responses, and the same `type` the file is served with. Pure
 * and synchronous.
 *
 * ```tsx
 * const link = llmsTxtLink(gatewayConfig, 'https://example.com/')
 * {link && <link rel={link.rel} type={link.type} href={link.href} />}
 * ```
 */
export function llmsTxtLink(
  config: GatewayConfig,
  url: string | URL,
): { rel: 'describedby'; type: typeof LLMS_TXT_TYPE; href: string } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const { llmsTxt } = siteAgentAddresses(config, parsed)
  return llmsTxt === undefined ? null : { rel: 'describedby', type: LLMS_TXT_TYPE, href: llmsTxt }
}
