/**
 * Request orchestration: classify → (maybe) render → emit → respond.
 *
 * Hot-path budget (project convention: p95 < 50ms compute at the edge):
 * no network calls, no dynamic imports, no clock reads beyond the timestamps
 * below. Classification is a few header string scans; rendering is pure
 * string assembly from data the merchant's resolver returns; verification is
 * pure crypto over an injected key registry. `render_ms` is measured with
 * performance.now() and stamped on every emitted event.
 *
 * The one exception is `config.pages` (core/pages.ts), which is off unless the
 * site turns it on: for a markdown request no source answered it reads the
 * site's own page once, then serves the copy from memory.
 */

import {
  readIntentSignalHeaders,
  stripIntentSignalHeaders,
  type ResponseCoverageV0,
  type ResponsePathV0,
  type ResponseSourceV0,
} from '@rebilder/events'
import {
  accessDeniedResponse,
  createAccessRuntime,
  evaluateAccess,
  type AccessRuntime,
} from './access'
import {
  advertisedAskPath,
  askInvitation,
  configuredAsk,
  buildAskIntent,
  CONNECT_HEADER,
  connectorMcp,
  extractAskQuery,
  extractSearchInterceptQuery,
  isAskRequest,
  isConnectAtDefaultAskPath,
  isMcpPath,
  mcpMethodNotAllowed,
  readAndStripAskIntent,
  resolveAskPath,
  servesAskPage,
} from './ask'
import { classifyRequest } from './classify'
import { askDocumentResponse, wantsAskDocument } from '../ask/document'
import {
  howToAskPage,
  howToAskResponse,
  LLMS_TXT_PATH,
  llmsTxtOptions,
  llmsTxtRecordedUrl,
  llmsTxtResponse,
  siteAgentAddresses,
  siteLlmsTxt,
  withCheckoutLink,
} from './discovery'
import { isHomePageRead, openingFor, withOpening } from './opening'
import { buildEvent, emitEvent, ownRequestMark } from './events'
import { markdownVariantPage } from './markdown-urls'
import { labelMarkdownFor } from './media-type'
import { isMissingPage, markdownNotFoundResponse } from './not-found'
import { isOwnPageRead, isPageRead, pagesOptions, resolvePage, type PageRuntime } from './pages'
import {
  applyConditionalMarkdown,
  markdownResponse,
  renderPageMarkdown,
  resolveMarkdownWithSource,
} from './render'
import {
  applyVerification,
  stampVerification,
  stripVerificationHeaders,
  verifyProtocolRequest,
} from './verification'
import type { VerificationResult } from '@rebilder/agent-detect'
import type { CompatibilityProfile } from '@rebilder/render-md'
import type { GatewayConfig } from './types'

/**
 * Handle one request end to end.
 *
 * Returns:
 * - a markdown `Response` (`Vary: Accept`, `X-Rebilder-Path: markdown`, and
 *   `text/markdown; charset=utf-8` when `Accept` names `text/markdown`,
 *   otherwise `text/plain; charset=utf-8`: see ./media-type.ts) when the
 *   request classified as agent traffic
 *   and a configured source matched the URL, or
 * - a protocol `Response` when the request classified onto the protocol path
 *   and the merchant's `config.protocols` handler (see GatewayConfig) served
 *   it, or
 * - with `config.markdownUrls`, the same markdown response for a GET or HEAD
 *   of `<page>.md` when a source answers `<page>`, whoever asks, or
 * - with `config.pages`, the markdown copy of the site's own page, for a
 *   markdown request no source answered, or
 * - with `config.notFound`, a markdown 404 for a markdown request that no
 *   source answered and `notFound.isMissing` confirms, or
 * - `null` — serve your normal HTML. This covers humans, crawlers (Googlebot
 *   always gets canonical HTML — consistent source content), protocol routes without a
 *   wired `protocols` handler (or where it answered null/threw), URLs no
 *   source matched, sources that returned null, and sources that threw.
 *   A throwing source NEVER breaks the site.
 *
 * Every handled request — including every pass-through — emits one
 * RebilderEventV0 via `config.onEvent` when configured. Emission is
 * fire-and-forget and can neither block nor break the response. The one
 * request with no event is the gateway's own read of a page for
 * `config.pages`, which is not a visit.
 *
 * `runtime` is for adapters: what the adapter knows about reading this site's
 * own pages. A direct caller leaves it out.
 */
export async function handleRequest(
  req: Request,
  config: GatewayConfig,
  runtime?: GatewayRuntime,
): Promise<Response | null> {
  const response = await handleUnlabeled(req, config, runtime)
  return response === null
    ? null
    : applyConditionalMarkdown(req, labelMarkdownFor(req.headers.get('accept'), response))
}

async function handleUnlabeled(
  req: Request,
  config: GatewayConfig,
  runtime?: GatewayRuntime,
): Promise<Response | null> {
  const start = performance.now()
  const decision = classifyRequest(req)
  // Not const: Web Bot Auth verification on the protocol path folds its
  // verdict (and any verified platform identity) back into the detection the
  // event is built from.
  let detection = decision.detection
  const reqUrl = new URL(req.url)
  const askRoute =
    isAskRequest(req, reqUrl, config) || isConnectAtDefaultAskPath(req, reqUrl, config)
  // The ask address as the public site serves it, for the `service-desc` link.
  const askPath = advertisedAskPath(config)
  const discovery = askPath === undefined ? {} : { askPath }
  const userAgent = req.headers.get('user-agent')
  // Rebilder's page reader reads pages to answer at /ask; the line that
  // points at /ask is not part of any page's facts.
  // This copy varies by User-Agent. Every path serving it must disable shared caching.
  const readerRead = ownRequestMark(userAgent).siteIndex
  const invitation = readerRead ? undefined : askInvitation(config, reqUrl)
  const homePageRead = isHomePageRead(req)
  // A request that says it is a gateway's read of a page (config.pages).
  const pageRead = pagesOptions(config) !== null && isPageRead(req)

  const emit = (
    path: ResponsePathV0,
    coverage: ResponseCoverageV0,
    source?: ResponseSourceV0,
    protocolIntent?: Record<string, unknown>,
    profile?: CompatibilityProfile,
    served?: { url?: string; status?: number },
  ): void => {
    if (config.onEvent === undefined) return
    emitEvent(
      config,
      buildEvent({
        storeId: config.storeId,
        detection,
        url: served?.url ?? req.url,
        accept: req.headers.get('accept') ?? undefined,
        referrer: req.headers.get('referer') ?? undefined,
        ...ownRequestMark(userAgent),
        pageRead,
        path,
        renderMs: performance.now() - start,
        coverage,
        ...(profile === undefined ? {} : { profile }),
        ...(source !== undefined ? { source } : {}),
        ...(protocolIntent !== undefined ? { protocolIntent } : {}),
        ...(served?.status !== undefined ? { status: served.status } : {}),
      }),
    )
  }

  // ── ACCESS CONTROL, BEFORE ANYTHING ELSE ──────────────────────────────────
  //
  // First because a refusal must cost the merchant nothing: no source resolver
  // runs, no protocol handler is invoked, no markdown is rendered. A denial
  // that still paid for the work it refused to serve is a denial that makes an
  // abusive client cheaper to serve, not more expensive.
  //
  // When both verification and access control are configured, Web Bot Auth
  // verification runs BEFORE `evaluateAccess` so platform-named allow/deny/limit
  // rules see the real cryptographic `detection.verified` and `detection.platform`
  // state. The result is reused on the protocol path so Ed25519 verification is
  // never computed twice for one request.
  //
  // `evaluateAccess` returns "allowed" for humans and crawlers unconditionally,
  // so a policy can never deindex the merchant's site (consistent source content).
  //
  // The event is emitted for a denial exactly as for anything else — a
  // merchant who cannot see what their policy turned away cannot tell a working
  // policy from one that is blocking their best traffic.
  let verificationResult: VerificationResult | undefined
  if (config.access !== undefined) {
    if (config.verification !== undefined && detection.kind !== 'crawler') {
      verificationResult = await verifyProtocolRequest(req, config.verification)
      detection = applyVerification(detection, verificationResult)
    }
    const runtime = accessRuntimeFor(config)
    const verdict = evaluateAccess(runtime.policy(), detection, runtime.limiter, Date.now(), {
      protocolRoute: decision.path === 'protocol' || askRoute,
    })
    if (!verdict.allowed) {
      emit('denied', 'not-applicable')
      return accessDeniedResponse(verdict)
    }
  }

  // ── THE GATEWAY'S OWN READ OF A PAGE (config.pages) ───────────────────────
  //
  // The read asks for HTML and names no agent, so it would pass through
  // anyway. A read this process sent carries its own token: it passes through
  // here and stays out of the events, because it is the gateway fetching the
  // page, not somebody visiting it. After access control, so the header can
  // never lift a denial, and only when the option is on, so it means nothing
  // to a site that does not use it.
  //
  // The header with any other value is not proof of anything. Such a request
  // is handled like every other and its event is recorded, marked as a page
  // read, so a client cannot use the header to stay out of the events. No copy
  // is made for it (core/pages.ts), which is what rules out a loop when the
  // read lands on another instance of the site.
  if (pageRead && isOwnPageRead(req)) return null

  // ── /llms.txt (config.llmsTxt, off unless set) ────────────────────────────
  //
  // For everyone who asks, like a `.md` URL: it is a file with one
  // representation. After access control, so a denied agent stays denied.
  //
  // THE SITE'S OWN FILE WINS where the adapter can see it (`runtime.site`):
  // a 2xx answer that is not HTML is served as it is (`isSiteLlmsTxt`), so
  // is a 304 to a client revalidating its copy, and the gateway makes its file
  // for any other answer. A host with a catch-all
  // fallback (an app shell, a rewrite of every path to `index.html`) answers
  // 200 with HTML for an address it has no file for; that page is not an
  // llms.txt, and its body is cancelled, not left unread.
  //
  // A read is recorded as rebilder.com and the WordPress plugin record it: the
  // pass-through path (`html-variant`), `not-applicable`, status 200, at the
  // file's own address, with `response.source` 'llms-txt' so a read of the
  // file is counted as its own thing, never as a page or an answer.
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    reqUrl.pathname === LLMS_TXT_PATH &&
    llmsTxtOptions(config) !== null
  ) {
    let own: Response | null = null
    if (runtime?.site !== undefined) {
      try {
        own = await runtime.site()
      } catch {
        own = null // contained: the gateway's file is served instead
      }
      if (own !== null && isSiteLlmsTxt(own)) {
        emit('html-variant', 'not-applicable')
        return own
      }
    }
    let body: string | null
    try {
      // Rebilder's page reader reads it for the site's pages; the section's
      // addresses are not pages, so its copy has none.
      body = await siteLlmsTxt(config, reqUrl, { section: !readerRead })
    } catch {
      body = null // contained: the site's own /llms.txt route, if any, serves
    }
    if (body !== null) {
      // The site's answer is not sent, so its body is released now.
      await own?.body?.cancel().catch(() => {})
      emit('html-variant', 'not-applicable', LLMS_TXT_SOURCE, undefined, undefined, {
        url: llmsTxtRecordedUrl(config, reqUrl) ?? req.url,
        status: 200,
      })
      return llmsTxtResponse(body, req.method, { privateNoStore: readerRead })
    }
    if (own !== null) {
      // The site's own answer, already fetched: served as it is, not fetched again.
      emit('html-variant', 'not-applicable')
      return own
    }
  }

  if (decision.path === 'protocol') {
    // Protocol route (/.well-known/ucp, /.well-known/agent-card.json, /mcp,
    // /acp, /a2a). When the merchant wired
    // a protocol handler (config.protocols — typically @rebilder/protocols'
    // createProtocolHandler), serve its response; a throw is contained to a
    // pass-through (a protocol bug never breaks the site). Without a handler
    // — or when it answers null — the request passes through unchanged and
    // the event still records the demand (response.path 'protocol').
    //
    // Sources are never consulted on this path, so coverage is
    // not-applicable — a protocol probe is not an Agent Miss.
    //
    // `/mcp` that no `protocols` handler answered goes to Rebilder's MCP
    // server for this site when the site turned it on (config.mcp). The
    // forwarder takes a POST. A GET (a stream) or a DELETE (the end of a
    // session) gets 405 with `Allow: POST`, as Rebilder's own MCP server
    // answers them; any other method comes back null and goes on to the
    // site, like every protocol request nothing here answered.
    const mcpForward = isMcpPath(reqUrl) ? connectorMcp(config) : undefined
    if (config.protocols !== undefined) {
      let response: Response | null
      try {
        // The verdict header is ours, never the client's. When verification is
        // wired, stampVerification overwrites it with the real verdict; when it
        // is NOT, we still strip any client-sent value so a merchant handler
        // that trusts the header cannot be spoofed by a request that simply
        // sets it. Either path, the client's value never reaches the handler.
        let downstream: Request
        // The forwarder may still need the body if the handler answers null.
        const handed = mcpForward !== undefined && req.body !== null ? req.clone() : req
        if (config.verification === undefined) {
          downstream = stripVerificationHeaders(handed)
        } else {
          // Web Bot Auth verification (Phase 3): pure crypto over the
          // injected key registry — no network. The verdict rides to the
          // handler on a cloned request ('x-rebilder-agent-verified',
          // overwriting any client-sent value) and onto the event
          // (requester.verified). The hook runs either way: read endpoints
          // stay open; transactional gating is the handler's job.
          const result =
            verificationResult ?? (await verifyProtocolRequest(req, config.verification))
          if (verificationResult === undefined) {
            detection = applyVerification(detection, result)
          }
          // Stamp straight from the original request. Stripping first would
          // rebuild the request once already, which consumes a POST body, and
          // the second rebuild here would then throw on the used body.
          downstream = stampVerification(handed, result)
        }
        response = await config.protocols(downstream)
      } catch {
        response = null
      }
      if (response !== null) {
        // The adapter's intent headers (tool, scrubbed query, result count —
        // see @rebilder/events intent channel) are read into the event and
        // STRIPPED: through the gateway they are an internal channel, not a
        // wire surface. Stripping can fail only on an immutable-header
        // Response, which then simply keeps its headers.
        const protocolIntent = readIntentSignalHeaders(response.headers)
        try {
          stripIntentSignalHeaders(response.headers)
        } catch {
          /* immutable headers — response serves unchanged */
        }
        emit('protocol', 'not-applicable', undefined, protocolIntent)
        return response
      }
    }
    if (mcpForward !== undefined && (req.method === 'GET' || req.method === 'DELETE')) {
      emit('protocol', 'not-applicable')
      return mcpMethodNotAllowed()
    }
    if (mcpForward !== undefined) {
      let response: Response | null
      try {
        // The forwarder sends only the body and the headers it names; the
        // client's verdict headers, cookies and authorization never leave.
        response = await mcpForward(req)
      } catch {
        response = null
      }
      if (response !== null) {
        const mcpIntent = readIntentSignalHeaders(response.headers)
        try {
          stripIntentSignalHeaders(response.headers)
        } catch {
          /* immutable headers — response serves unchanged */
        }
        emit('protocol', 'not-applicable', undefined, mcpIntent)
        return response
      }
    }
    emit('protocol', 'not-applicable')
    return null
  }

  // ── REAL-TIME `/ask` ENDPOINT (config.ask) ────────────────────────────────
  //
  // Runs after `config.access` enforcement so denied agents cost nothing.
  // Query extraction reads a bounded clone on POST so `req` stays intact if
  // `config.ask` reads it or returns null to fall through. Any throw is
  // contained to null fallthrough.
  if (askRoute && config.ask !== undefined) {
    const query = await extractAskQuery(req, reqUrl)
    const askPage = servesAskPage(config)
    const addresses = siteAgentAddresses(config, reqUrl)
    // No question: the page saying how to ask. A request that names a
    // connection nonce, well formed or not, goes to the hook as before: the
    // hook confirms a real one and refuses anything else.
    if (query === '' && req.method === 'GET' && !req.headers.has(CONNECT_HEADER) && askPage) {
      if (addresses.ask !== undefined) {
        // Recorded like a read of llms.txt (`html-variant`, `not-applicable`,
        // status 200), with its own tool, so a view of the page is never
        // counted as a question or an answer.
        emit('html-variant', 'not-applicable', undefined, { tool: ASK_PAGE_TOOL }, undefined, {
          status: 200,
        })
        return wantsAskDocument(req)
          ? askDocumentResponse(addresses.host)
          : howToAskResponse(howToAskPage(addresses))
      }
    }
    let response: Response | null
    try {
      const askReq = req.method === 'POST' && req.body !== null ? req.clone() : req
      let downstream: Request
      if (config.verification === undefined) {
        downstream = stripVerificationHeaders(askReq)
      } else {
        const result = verificationResult ?? (await verifyProtocolRequest(req, config.verification))
        if (verificationResult === undefined) {
          detection = applyVerification(detection, result)
        }
        downstream = stampVerification(askReq, result)
      }
      // The addresses go too, so a page the hook writes about this site
      // (the connector's own how-to-ask page) names what the gateway names.
      response = await config.ask(downstream, query, {
        askPath: resolveAskPath(config.askPath),
        askPage,
        addresses,
      })
    } catch {
      response = null
    }
    if (response !== null) {
      const askIntent = readAndStripAskIntent(response, query, 'ask')
      emit('protocol', 'not-applicable', undefined, askIntent)
      return query && !req.headers.has(CONNECT_HEADER) ? withCheckoutLink(response, addresses) : response
    }
    emit('protocol', 'not-applicable', undefined, buildAskIntent(query, 'ask'))
    return null
  }

  // ── `.md` URL VARIANTS (config.markdownUrls) ──────────────────────────────
  //
  // `/docs/setup.md` is its own URL whose only representation is the markdown
  // of `/docs/setup`, so it is answered for every requester, not only agents:
  // a person pasting the link into a chat, a CLI with no Accept header. The
  // page URL is unaffected and still gives crawlers their HTML. After access
  // control (a denied agent stays denied) and after the protocol routes.
  //
  // No source for the page, and no copy of it from `config.pages`, means this
  // is not a variant we own: the request continues below as the ordinary URL
  // it is, so a real `.md` file serves.
  if (config.markdownUrls === true) {
    const page = markdownVariantPage(reqUrl, req.method)
    if (page !== null) {
      const variant = await resolveMarkdownWithSource(page, config)
      if (variant !== null) {
        emit('markdown', 'sourced', variant.source, undefined, variant.profile)
        return markdownResponse(
          withOpening(
            variant.markdown,
            openingFor(config, page, userAgent, homePageRead),
            invitation,
          ),
          page.href,
          variant.profile,
          { privateNoStore: readerRead, ...discovery },
        )
      }
      const copy = await pageCopy(page, req, config, runtime)
      if (copy.rendering !== null) {
        emit('markdown', 'sourced', PAGE_SOURCE, undefined, copy.rendering.profile)
        return markdownResponse(
          withOpening(
            copy.rendering.markdown,
            openingFor(config, page, userAgent, homePageRead),
            invitation,
          ),
          page.href,
          copy.rendering.profile,
          {
            privateNoStore: copy.privateNoStore || readerRead,
            noindex: copy.noindex,
            ...discovery,
          },
        )
      }
    }
  }

  if (decision.path === 'html') {
    // Humans, crawlers, and unidentified agents that didn't ask for markdown:
    // the merchant serves their canonical HTML ('html-variant' in the events
    // schema; variant selection itself is Phase 4). No source was consulted,
    // so this is not-applicable, not a miss — counting every human page view
    // as an unanswered agent question would make the Miss Report noise.
    emit('html-variant', 'not-applicable')
    return null
  }

  // ── AGENT SEARCH INTERCEPTION (config.interceptSearch) ────────────────────
  //
  // Only reachable when `decision.path === 'markdown'` (identified agents or
  // explicit `Accept: text/markdown`) and NEVER for humans or crawlers
  // (`Googlebot`, etc.) — they always exited on the HTML pass-through above.
  const searchAsk = configuredAsk(config)
  if (
    searchAsk !== undefined &&
    config.interceptSearch === true &&
    detection.kind !== 'crawler' &&
    req.method === 'GET'
  ) {
    const search = extractSearchInterceptQuery(reqUrl)
    if (search !== null) {
      let response: Response | null
      try {
        let downstream: Request
        if (config.verification === undefined) {
          downstream = stripVerificationHeaders(req)
        } else {
          const result =
            verificationResult ?? (await verifyProtocolRequest(req, config.verification))
          if (verificationResult === undefined) {
            detection = applyVerification(detection, result)
          }
          downstream = stampVerification(req, result)
        }
        response = await searchAsk(downstream, search.query, {
          askPath: resolveAskPath(config.askPath),
        })
      } catch {
        response = null
      }
      if (response !== null) {
        const askIntent = readAndStripAskIntent(response, search.query, search.param)
        emit('protocol', 'not-applicable', undefined, askIntent)
        return response
      }
    }
  }

  // Markdown path. resolveMarkdownWithSource never throws: a throwing source
  // is a no-match, a render failure is a pass-through.
  const resolution = await resolveMarkdownWithSource(reqUrl, config)
  if (resolution === null) {
    // No source answered. With `config.pages` the site's own page is the
    // source of last resort: read it, copy it, serve the copy. The event says
    // `page`, so a Console can tell a copy made from the page from one a
    // source wrote.
    const copy = await pageCopy(reqUrl, req, config, runtime)
    if (copy.rendering !== null) {
      emit('markdown', 'sourced', PAGE_SOURCE, undefined, copy.rendering.profile)
      return markdownResponse(
        withOpening(
          copy.rendering.markdown,
          openingFor(config, reqUrl, userAgent, homePageRead),
          invitation,
        ),
        reqUrl.href,
        copy.rendering.profile,
        {
          privateNoStore: copy.privateNoStore || !detection.acceptsMarkdown || readerRead,
          noindex: copy.noindex,
          ...discovery,
        },
      )
    }
    // THE Agent Miss: an agent asked for markdown and every configured
    // resolver returned null. The serving path is still 'html-variant' (we
    // passed through), which is exactly why coverage is a separate field.
    emit('html-variant', 'unsourced', 'none')
    // The markdown 404 (config.notFound) answers only when the page does not
    // exist: the site said so when `config.pages` read it, or the merchant's
    // own predicate says so. The event above is deliberately the same one: the
    // request is still an Agent Miss, and Console numbers must not move
    // because the 404 body changed format (core/not-found.ts).
    if (config.notFound !== undefined) {
      if (copy.missing !== null || isMissingPage(config, reqUrl)) {
        return markdownNotFoundResponse(config.notFound, reqUrl, copy.missing ?? 404, {
          privateNoStore: copy.privateNoStore || !detection.acceptsMarkdown,
        })
      }
    }
    return null
  }

  emit('markdown', 'sourced', resolution.source, undefined, resolution.profile)
  // The request URL IS the canonical URL on this path — the gateway serves
  // markdown at the page's own address, which is the whole content-negotiation
  // premise. (The dedicated markdown route is the case where they differ, and
  // it renders its own response.)
  return markdownResponse(
    withOpening(
      resolution.markdown,
      openingFor(config, reqUrl, userAgent, homePageRead),
      invitation,
    ),
    reqUrl.href,
    resolution.profile,
    {
      privateNoStore: !detection.acceptsMarkdown || readerRead,
      ...discovery,
    },
  )
}

/** What adapters pass to {@link handleRequest}. */
export interface GatewayRuntime {
  /** How this adapter reads the site's own pages for `config.pages`. */
  pages?: PageRuntime
  /**
   * The site's own response to this request, for an adapter that can get it
   * before answering (the fetch middleware, the edge handler, the hosted
   * gateway). Asked only for an address the gateway serves where the site has
   * nothing (`/llms.txt`): a 2xx that is not HTML is the site's own and is
   * served; anything else is not, and the gateway serves its own. When it is
   * returned, the adapter must not ask the site again.
   */
  site?: () => Promise<Response>
}

/**
 * Whether the site's own answer at `/llms.txt` is its own llms.txt: a 2xx
 * whose content type is not HTML. A real llms.txt is `text/plain` or
 * `text/markdown`, and an answer that names no type is taken as the site's
 * file. A 404, a 5xx, a redirect, and a 200 with HTML (the app shell a
 * catch-all fallback sends for every address) are not.
 *
 * A 304 is the site's own too. It answers a request that carried a validator
 * (`If-None-Match`, `If-Modified-Since`), and the only copy a client can
 * hold a validator for is the site's: the file the gateway makes carries
 * none. Serving the gateway's file there would overwrite the copy the client
 * already holds of the site's own.
 */
function isSiteLlmsTxt(response: Response): boolean {
  if (response.status === 304) return true
  if (response.status < 200 || response.status > 299) return false
  const type = response.headers.get('content-type')
  const essence = (type ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return essence !== 'text/html' && essence !== 'application/xhtml+xml'
}

/** `response.source` on the event for a copy `config.pages` made from the page. */
const PAGE_SOURCE = 'page'

/** `response.source` on the event for a read of the llms.txt the gateway serves. */
const LLMS_TXT_SOURCE = 'llms-txt'

/**
 * `intent_signals.tool` on the event for a view of the page saying how to ask:
 * a visit to the ask address, never a question or an answer.
 */
export const ASK_PAGE_TOOL = 'ask.page'

interface PageCopyResult {
  rendering: { markdown: string; profile: CompatibilityProfile } | null
  noindex: boolean
  privateNoStore: boolean
  /** The status the site gave the read, when it said the page does not exist. */
  missing: 404 | 410 | null
}

/**
 * The copy of `page` from `config.pages`, rendered. Off, unreadable or
 * unrenderable all come back as no rendering, and the caller carries on as it
 * did before the option existed.
 */
async function pageCopy(
  page: URL,
  req: Request,
  config: GatewayConfig,
  runtime: GatewayRuntime | undefined,
): Promise<PageCopyResult> {
  const nothing: PageCopyResult = {
    rendering: null,
    noindex: false,
    privateNoStore: false,
    missing: null,
  }
  if (pagesOptions(config) === null) return nothing
  const outcome = await resolvePage(page, req, config, runtime?.pages)
  if (outcome.kind === 'missing') {
    return { ...nothing, missing: outcome.status, privateNoStore: outcome.privateNoStore }
  }
  if (outcome.kind !== 'copy') return nothing
  return {
    rendering: renderPageMarkdown(outcome.document, page, config),
    noindex: outcome.noindex,
    privateNoStore: outcome.privateNoStore,
    missing: null,
  }
}

/**
 * One compiled policy and one limiter per config object, built on first use.
 *
 * A WeakMap rather than module state, because a process can host more than one
 * gateway (a monorepo dev server, a multi-tenant host) and they must not share
 * a rate-limit bucket — one tenant's traffic would throttle another's. Weak so
 * a discarded config takes its counters with it.
 *
 * This is where "compiled to a static blob at boot" actually happens: the
 * compile runs once per config, and every subsequent request is a Map lookup.
 */
const RUNTIMES = new WeakMap<object, { runtime: AccessRuntime; verificationConfigured: boolean }>()

/**
 * THE KEY IS THE POLICY SOURCE, NOT THE CONFIG WRAPPER. A host that builds a
 * fresh config per request (the hosted multi-tenant path does — sources are
 * per-request closures) must still get ONE compiled policy and ONE limiter
 * per tenant, or a `limit` rule would hand every request a fresh, empty
 * bucket and never fire. The policy source object is the identity that
 * actually means "same policy": reuse the same object (or getter) and the
 * runtime follows; hand each gateway its own literal and the budgets stay
 * separate, which is what the per-gateway tests pin. Rebuilt if the same
 * source reappears under different verification wiring, since compilation
 * depends on it.
 */
export function accessRuntimeFor(config: GatewayConfig): AccessRuntime {
  const source = config.access as NonNullable<GatewayConfig['access']>
  const verificationConfigured = config.verification !== undefined
  const existing = RUNTIMES.get(source)
  if (existing !== undefined && existing.verificationConfigured === verificationConfigured) {
    return existing.runtime
  }
  const runtime = createAccessRuntime(source, { verificationConfigured })
  RUNTIMES.set(source, { runtime, verificationConfigured })
  return runtime
}
