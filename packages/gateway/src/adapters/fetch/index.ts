/**
 * Framework-neutral fetch middleware for @rebilder/gateway. Import from
 * '@rebilder/gateway/fetch'.
 *
 * Most modern server frameworks hand their middleware a web-standard `Request`
 * and a `next()` that produces the downstream `Response`: SvelteKit's `handle`,
 * Astro's `onRequest`, React Router's route middleware, Netlify Edge Functions,
 * Hono (via `c.req.raw`). One function of that shape covers all of them, so
 * this adapter imports nothing from any framework and adds no dependency.
 *
 * ```ts
 * import { createFetchMiddleware } from '@rebilder/gateway/fetch'
 * import { gatewayConfig } from './gateway-config'
 *
 * const gateway = createFetchMiddleware(gatewayConfig)
 *
 * // SvelteKit: src/hooks.server.ts
 * export const handle = ({ event, resolve }) => gateway(event.request, () => resolve(event))
 * ```
 *
 * The recipes for each framework live at
 * https://rebilder.com/docs/adapters/frameworks#fetch-middleware.
 *
 * SEMANTICS, which are `handleRequest`'s:
 *  - An agent asking for markdown on a URL a source answers gets the markdown
 *    `Response`, and `next` is never called.
 *  - Everything else calls `next()` exactly once and returns its response with
 *    the negotiation headers added: `Vary: Accept` always, and a
 *    `Link: rel="alternate"` when the config's `match` router knows the URL has
 *    a markdown representation (see core/negotiation.ts for why those two
 *    headers have different conditions).
 *  - A gateway failure falls through to `next()`. An error thrown by `next()`
 *    itself is the application's and propagates unchanged; swallowing it would
 *    hide the merchant's own bug behind ours.
 *  - With `config.pages`, a markdown request no source answers is answered
 *    with a copy of the page `next()` renders. `next()` still runs at most
 *    once: its response becomes the copy, or is returned as it is.
 *
 * For frameworks that cannot hand back the downstream response (a Nitro
 * middleware, Vercel Routing Middleware), `negotiationHeaders` returns the
 * header pairs to append instead.
 */

import { handleRequest } from '../../core/handle'
import { applyNegotiationHeaders, withNegotiationHeaders } from '../../core/negotiation'
import { withMarkdownNotFound } from '../../core/not-found'
import type { PageReader } from '../../core/pages'
import type { GatewayConfig } from '../../core/types'

/** Produces the downstream response: the framework's own `next`/`resolve`. */
export type FetchNext = () => Response | Promise<Response>

/** `(request, next) => Promise<Response>`, the shape every adapter recipe mounts. */
export type FetchMiddleware = (request: Request, next: FetchNext) => Promise<Response>

/** Build the middleware. Build it once, at module scope, and mount the result. */
export function createFetchMiddleware(config: GatewayConfig): FetchMiddleware {
  return async (request: Request, next: FetchNext): Promise<Response> => {
    // `next()` runs at most once for a request, whoever needs it first: the
    // page reader for `config.pages`, or the pass-through below.
    let rendered: Promise<Response> | undefined
    const render = (): Promise<Response> => (rendered ??= (async () => next())())
    let served: Response | null = null
    try {
      served = await handleRequest(request, config, {
        pages: { read: ownPageReader(request, render), visitor: true },
        // The site's own answer comes first for `/llms.txt`: its own file wins.
        site: render,
      })
    } catch {
      served = null // contained: a gateway failure serves the site, never a 500
    }
    if (served !== null) {
      // The page was rendered to make its copy; its own response is not sent,
      // unless it is the response being served (the site's own llms.txt).
      const answer = served
      rendered
        ?.then((response) => (response === answer ? undefined : response.body?.cancel()))
        .catch(() => {})
      return served
    }
    const downstream = await render()
    // With `config.notFound`, your own 404 or 410 to a markdown request comes
    // back as the markdown 404 with the same status (core/not-found.ts).
    const answered = withMarkdownNotFound(config, request, downstream)
    if (answered !== downstream) return answered
    return withNegotiationHeaders(downstream, config, new URL(request.url), request)
  }
}

/**
 * The page reader for `config.pages`: the page is whatever `next()` renders
 * for this request, so nothing is fetched and no address is chosen.
 *
 * The page is rendered for the visitor's own request, so the copy is theirs:
 * the core serves it to them and never keeps it for anyone else (`visitor` on
 * the runtime, core/pages.ts).
 *
 * Only for a GET of the page itself that carries no cookie and no
 * authorization, so a copy is still the page a signed-out visitor gets; a
 * request that carries either is left to the other ways of reading a page,
 * which are always anonymous. A `.md` address is a different URL from its
 * page, so it is too.
 *
 * The copy is made from a clone. The response itself is untouched and is what
 * the middleware returns when no copy can be made.
 */
function ownPageReader(request: Request, render: () => Promise<Response>): PageReader {
  return async (read) => {
    if (request.method !== 'GET') return null
    if (request.headers.has('cookie') || request.headers.has('authorization')) return null
    if (new URL(request.url).href !== read.url) return null
    const response = await render()
    try {
      return response.clone()
    } catch {
      return null // already being sent: the read gave up waiting for it
    }
  }
}

/**
 * The negotiation headers a pass-through response at `url` should carry, as
 * `[name, value]` pairs to APPEND (never set: a framework's own `Vary` tokens
 * matter to its router).
 *
 * For hosts whose middleware cannot touch the downstream response and instead
 * sets headers up front: `appendResponseHeader` in a Nitro middleware, or
 * `next({ headers })` in Vercel Routing Middleware. `Vary` is a set, so
 * appending `Accept` to a response that already names it is harmless.
 */
export function negotiationHeaders(
  config: GatewayConfig,
  url: URL,
  request?: Request,
): Array<[string, string]> {
  const headers = new Headers()
  applyNegotiationHeaders(headers, config, url, request)
  return [...headers.entries()].map(([name, value]) => [
    name === 'vary'
      ? 'Vary'
      : name === 'link'
        ? 'Link'
        : name === 'cache-control'
          ? 'Cache-Control'
          : name,
    value,
  ])
}

export { withNegotiationHeaders } from '../../core/negotiation'
export { handleRequest } from '../../core/handle'
// For a middleware that hands the gateway only the requests it takes (Nitro):
// whether a POST is a question at the ask path that `config.ask` answers.
export { isAskRoute, isMcpRoute } from '../../core/ask'
export type { GatewayConfig } from '../../core/types'
