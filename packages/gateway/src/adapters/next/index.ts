/**
 * Next.js adapter for @rebilder/gateway. Import from '@rebilder/gateway/next'.
 *
 * Deliberately imports NOTHING from `next`: Next middleware/proxy handlers
 * and app-router route handlers accept and return web-standard
 * Request/Response, so standard types are the whole contract and the adapter
 * adds zero dependency weight (this repo's apps use the Next 16 `proxy.ts`
 * convention; the same code works in a Next 15 `middleware.ts`).
 *
 * Middleware / proxy.ts. The wiring is four lines and never changes; the work
 * is the `sources` block in your config, which maps your URLs onto your own
 * source of truth.
 *
 * ```ts
 * // proxy.ts (Next 16) or middleware.ts (Next ≤15)
 * import { NextResponse } from 'next/server'
 * import { createGatewayProxy } from '@rebilder/gateway/next'
 * import { gatewayConfig } from './lib/gateway-config'
 *
 * export default createGatewayProxy(gatewayConfig, () => NextResponse.next())
 * ```
 *
 * Then check it, before you call it done:
 * `npx rebilder diff https://your-store.example/products/x`
 *
 * Optional dedicated markdown route (always-markdown preview/permalink):
 *
 * ```ts
 * // app/md/[[...path]]/route.ts
 * import { createGatewayRouteHandler } from '@rebilder/gateway/next'
 * import { gatewayConfig } from '../../../lib/gateway-config'
 *
 * export const GET = createGatewayRouteHandler(gatewayConfig, { stripPrefix: '/md' })
 * ```
 */

import { advertisedAskPath, askInvitation, discoveryOrigin, withAskInvitation } from '../../core/ask'
import { isHomePageRead, openingFor, withOpening } from '../../core/opening'
import { classifyRequest } from '../../core/classify'
import { buildEvent, emitEvent, ownRequestMark } from '../../core/events'
import { handleRequest, accessRuntimeFor } from '../../core/handle'
import { evaluateAccess, accessDeniedResponse } from '../../core/access'
import { askThisSiteSection, LLMS_TXT_TYPE, siteAgentAddresses } from '../../core/discovery'
import { jsonErrorResponse, stripPathPrefix } from '../../core/http'
import { composeLlmsTxt, type LlmsTxtOptions } from '../../core/llms-txt'
import { markdownAlternate, withNegotiationHeaders } from '../../core/negotiation'
import {
  applyConditionalMarkdown,
  markdownResponse,
  resolveMarkdownWithSource,
} from '../../core/render'
import { labelMarkdownFor, PLAIN_TEXT_CONTENT_TYPE } from '../../core/media-type'
import { generateSitemapMd, type SitemapMdOptions } from '../../core/sitemap-md'
import { applyVerification, verifyProtocolRequest } from '../../core/verification'
import type { GatewayConfig } from '../../core/types'

/**
 * Where `config.pages` reads this site's pages from when Next runs its own
 * server (`next start`, `next dev`, a standalone build): the address that
 * server is listening on, which Next records for its own workers. It is the
 * server's word about itself and never the client's. On Vercel there is no
 * such server and the request's own host is used (core/pages.ts).
 */
function ownServerOrigin(): string | undefined {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env
    if (env === undefined || env['VERCEL'] === '1') return undefined
    const origin = env['__NEXT_PRIVATE_ORIGIN']
    return typeof origin === 'string' && origin !== '' ? origin : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the middleware/proxy entry point.
 *
 * **Pass `fallthrough` if you can.** Given it, the proxy always returns a
 * `Response`. It appends `Vary: Accept` to the pass-through and, when your
 * config has a `match` router, a `Link: rel="alternate"` pointing at the
 * markdown. Without it the proxy returns `null` for non-markdown traffic and
 * those headers are yours to add — see `withNegotiationHeaders`.
 *
 * **What reaches the wire on Next.** The `Link` header always does. `Vary`
 * depends on what renders the HTML:
 *
 * - Pages Router pages and app-router route handlers keep `Accept` in `Vary`.
 * - App Router pages lose it. Next's page handler calls
 *   `res.setHeader('Vary', …)` with its own router tokens after the proxy has
 *   run, for static and dynamic pages alike. A `Vary` from `next.config`
 *   `headers()` is replaced the same way. Observed on Next 16.4 under
 *   `next start` and on Vercel; Next 15.5's page handler has the same call.
 *
 * So for App Router pages, put `Accept` in the cache key of any shared cache
 * in front of your app (a CDN or reverse proxy you run): vary on `Accept`
 * there, or key on whether `Accept` contains `text/markdown`. On Vercel the
 * proxy runs before the CDN cache lookup, so Vercel's own cache still hands
 * agents markdown when the HTML for that URL is cached.
 *
 * ```ts
 * // preferred: one call, correct caching headers on both representations
 * const gateway = createGatewayProxy(config, (req) => updateSession(req))
 * export const proxy = gateway
 *
 * // still supported: you own the fallthrough, and the headers with it
 * const gateway = createGatewayProxy(config)
 * export async function proxy(req: NextRequest) {
 *   return (await gateway(req)) ?? withNegotiationHeaders(NextResponse.next(), config, new URL(req.url))
 * }
 * ```
 *
 * The overload exists because the one-argument form is published API and
 * merchants are running it; this adds the correct path without breaking them.
 * Classification, source resolution, event emission and failure containment
 * are all `handleRequest` semantics — the merchant's site keeps serving HTML
 * no matter what a source does.
 */
export function createGatewayProxy(
  config: GatewayConfig,
): (req: Request) => Promise<Response | null>
export function createGatewayProxy(
  config: GatewayConfig,
  fallthrough: (req: Request) => Response | Promise<Response>,
): (req: Request) => Promise<Response>
export function createGatewayProxy(
  config: GatewayConfig,
  fallthrough?: (req: Request) => Response | Promise<Response>,
): (req: Request) => Promise<Response | null> {
  return async (req: Request) => {
    const origin = ownServerOrigin()
    const served = await handleRequest(
      req,
      config,
      origin === undefined ? undefined : { pages: { origin } },
    )
    if (served !== null) return served
    if (fallthrough === undefined) return null
    return withNegotiationHeaders(await fallthrough(req), config, new URL(req.url), req)
  }
}

export { withNegotiationHeaders } from '../../core/negotiation'
// For the page `<head>` and an optional visible line, in a layout:
//   const link = llmsTxtLink(gatewayConfig, SITE_URL)
//   {link && <link rel={link.rel} type={link.type} href={link.href} />}
export { askThisSite, llmsTxtLink } from '../../core/discovery'

export interface GatewayRouteHandlerOptions {
  /**
   * Route prefix to strip from the pathname before consulting sources, so a
   * dedicated route like `app/md/[[...path]]/route.ts` can resolve
   * `/md/products/x` with sources keyed by canonical paths (`/products/x`).
   * Matched on whole path segments only. Default: strip nothing.
   */
  stripPrefix?: string
}

/**
 * Build a GET route handler that ALWAYS renders markdown for the requested
 * path, regardless of who is asking — a stable markdown permalink agents can
 * be pointed at, and the "what agents see" preview URL. (The cloaking
 * guardrail is about serving different substance on the SAME URL; a dedicated
 * markdown route is its own URL, so crawlers indexing it just see markdown.)
 *
 * - Source match → 200 markdown response (same headers as the middleware
 *   path) + a 'markdown' RebilderEventV0 when `onEvent` is configured.
 * - No source match (including a source that returned null or threw) →
 *   404 `application/json` body `{ "error": "not_found" }`; one unsourced event.
 */
export function createGatewayRouteHandler(
  config: GatewayConfig,
  options: GatewayRouteHandlerOptions = {},
): (req: Request) => Promise<Response> {
  const { stripPrefix } = options
  return async (req: Request): Promise<Response> => {
    const start = performance.now()
    const url = new URL(req.url)
    if (stripPrefix !== undefined) {
      url.pathname = stripPathPrefix(url.pathname, stripPrefix)
    }

    let detection = classifyRequest(req).detection
    if (config.access !== undefined) {
      if (config.verification !== undefined && detection.kind !== 'crawler') {
        const verification = await verifyProtocolRequest(req, config.verification)
        detection = applyVerification(detection, verification)
      }
      const runtime = accessRuntimeFor(config)
      const verdict = evaluateAccess(runtime.policy(), detection, runtime.limiter, Date.now())
      if (!verdict.allowed) {
        emitEvent(
          config,
          buildEvent({
            storeId: config.storeId,
            detection,
            url: url.href,
            accept: req.headers.get('accept') ?? undefined,
            path: 'denied',
            coverage: 'not-applicable',
            renderMs: performance.now() - start,
          }),
        )
        return accessDeniedResponse(verdict)
      }
    }
    const resolution = await resolveMarkdownWithSource(url, config)
    emitEvent(
      config,
      buildEvent({
        storeId: config.storeId,
        detection,
        url: url.href,
        accept: req.headers.get('accept') ?? undefined,
        referrer: req.headers.get('referer') ?? undefined,
        ...ownRequestMark(req.headers.get('user-agent')),
        path: 'markdown',
        profile: resolution?.profile,
        source: resolution?.source ?? 'none',
        coverage: resolution === null ? 'unsourced' : 'sourced',
        renderMs: performance.now() - start,
      }),
    )
    if (resolution === null) {
      return jsonErrorResponse(404, 'not_found', 'No gateway source matched this path.')
    }
    const userAgent = req.headers.get('user-agent')
    const readerRead = ownRequestMark(userAgent).siteIndex
    const askPath = advertisedAskPath(config)
    // Labelled text/markdown only for a reader that names it, as
    // `handleRequest` labels its copies (core/media-type.ts).
    return applyConditionalMarkdown(
      req,
      labelMarkdownFor(
        req.headers.get('accept'),
        markdownResponse(
          withOpening(
            withAskInvitation(
              resolution.markdown,
              readerRead ? undefined : askInvitation(config, url),
            ),
            openingFor(config, url, userAgent, isHomePageRead(req)),
          ),
          undefined,
          resolution.profile,
          // The reader's copy differs by User-Agent, so no shared cache may keep it.
          { privateNoStore: readerRead, ...(askPath === undefined ? {} : { askPath }) },
        ),
      ),
    )
  }
}

/** Options for `createLlmsTxtRouteHandler`. */
export interface LlmsTxtRouteHandlerOptions extends LlmsTxtOptions {
  /**
   * Put the `## Ask this site` section under the name and description: the
   * ask address, the MCP address and how to read a page as markdown, each
   * only where `config` serves it. Default `true`. `false` leaves the section
   * out, so the file is the source and owner sections alone, as it was.
   */
  askSection?: boolean
}

/**
 * Build a GET route handler serving the store's llms.txt (see
 * core/llms-txt.ts for the generation contract and the honest scope note —
 * llms.txt is shipped because it is cheap, it is NOT the strategy). Under the
 * name and description it carries the `## Ask this site` section, built from
 * `config` for `options.baseUrl` (`askSection: false` leaves it out), then the
 * source and owner sections. With the section, the whole file is on one
 * origin: `config.publicOrigin` when it is set, as for every address the
 * gateway names, else `baseUrl`'s.
 *
 * With `config.llmsTxt` set, the proxy serves `/llms.txt` itself and this
 * route is not reached: put these options in `config.llmsTxt` instead, or
 * leave `llmsTxt` unset to keep this route.
 *
 * ```ts
 * // app/llms.txt/route.ts
 * import { createLlmsTxtRouteHandler } from '@rebilder/gateway/next'
 * import { gatewayConfig } from '../../lib/gateway-config'
 *
 * export const GET = createLlmsTxtRouteHandler(gatewayConfig, {
 *   baseUrl: 'https://store.example.com',
 *   siteName: 'Acme Outdoors',
 *   description: 'Trail footwear and gear, shipped from Bend, OR.',
 * })
 * ```
 *
 * Responses are `text/plain; charset=utf-8` with long shared-cache headers
 * (`s-maxage=3600`) — the output is deterministic, so caching hard is safe.
 */
export function createLlmsTxtRouteHandler(
  config: GatewayConfig,
  options: LlmsTxtRouteHandlerOptions,
): (req: Request) => Promise<Response> {
  const { askSection = true, ...llmsTxt } = options
  return async (): Promise<Response> => {
    if (!askSection) return llmsTxtRouteResponse(await composeLlmsTxt(config, llmsTxt, []))
    // One origin for the whole file, chosen as for every other address the
    // gateway names (`discoveryOrigin`): `config.publicOrigin`, else
    // `baseUrl`'s own. The section and the sources' base URL both use it, so
    // the ask address and the pages listed under it name the same site.
    const given = new URL(llmsTxt.baseUrl)
    const origin = discoveryOrigin(config, given)
    const baseUrl =
      origin === given.origin ? llmsTxt.baseUrl : `${origin}${given.pathname}${given.search}`
    const lead = askThisSiteSection(siteAgentAddresses(config, new URL(baseUrl)))
    return llmsTxtRouteResponse(await composeLlmsTxt(config, { ...llmsTxt, baseUrl }, lead))
  }
}

/** The llms.txt route's response: plain text, kept by shared caches for an hour. */
function llmsTxtRouteResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': `${LLMS_TXT_TYPE}; charset=utf-8`,
      'cache-control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
    },
  })
}

/**
 * Build a GET route handler serving `/sitemap.md` (see core/sitemap-md.ts):
 * the site's pages as markdown links, sent as `text/plain; charset=utf-8`
 * with the same cache headers as llms.txt. One response serves every reader,
 * so it carries the label every reader takes: ChatGPT refuses `text/markdown`
 * (see core/media-type.ts).
 *
 * ```ts
 * // app/sitemap.md/route.ts
 * import { createSitemapMdRouteHandler } from '@rebilder/gateway/next'
 * import { gatewayConfig } from '../../lib/gateway-config'
 *
 * export const GET = createSitemapMdRouteHandler(gatewayConfig, {
 *   baseUrl: 'https://store.example.com',
 * })
 * ```
 */
export function createSitemapMdRouteHandler(
  config: GatewayConfig,
  options: SitemapMdOptions,
): (req: Request) => Promise<Response> {
  return async (): Promise<Response> => {
    const body = await generateSitemapMd(config, options)
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': PLAIN_TEXT_CONTENT_TYPE,
        'cache-control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
      },
    })
  }
}

/**
 * The page's markdown alternate in the shape Next.js metadata takes, for
 * `alternates.types`. Next renders it as
 * `<link rel="alternate" type="text/markdown" href="…">`. `undefined` when the
 * config's `match` router does not confirm a source for the URL, so a page
 * never advertises markdown it cannot serve.
 *
 * ```ts
 * export const metadata: Metadata = {
 *   alternates: {
 *     canonical: 'https://example.com/services/bike-fitting',
 *     types: markdownAlternateTypes(gatewayConfig, 'https://example.com/services/bike-fitting'),
 *   },
 * }
 * ```
 */
export function markdownAlternateTypes(
  config: GatewayConfig,
  url: string | URL,
): { 'text/markdown': string } | undefined {
  const alternate = markdownAlternate(config, url)
  return alternate === null ? undefined : { 'text/markdown': alternate.href }
}
