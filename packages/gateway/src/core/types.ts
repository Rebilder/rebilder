/**
 * Public configuration types for @rebilder/gateway.
 *
 * The gateway is the front door of the Rebilder compiler (ARCHITECTURE.md
 * § The Compiler): it classifies every request and, for agent traffic, turns
 * the merchant's source of truth into clean markdown via @rebilder/render-md.
 * Merchants wire their catalog into it through `GatewaySources`; everything
 * substantive in a response is injected from those sources (source validation).
 */

import type { AgentKeyRegistry, DetectionResult } from '@rebilder/agent-detect'
import type { AccessPolicySource } from './access'
import type { SiteAgentAddresses } from './discovery'
import type { LlmsTxtSection } from './llms-txt'
import type {
  CompatibilityProfile,
  CatalogItemSource,
  CollectionSource,
  DocumentSource,
  PolicySource,
  ProductSource,
} from '@rebilder/render-md'
import type { RebilderEventV0 } from '@rebilder/events'

/**
 * A merchant-provided lookup from request URL to source-of-truth data.
 * Return `null` (or `undefined`) when the URL doesn't match this source.
 * May be sync or async — but must not do slow I/O: the gateway sits on the
 * edge hot path (p95 < 50ms compute budget). Back it with your in-memory
 * catalog, a KV cache, or a fast local store.
 */
export type SourceResolver<T> = (url: URL) => T | null | undefined | Promise<T | null | undefined>

/**
 * Which of the five sources answered (or would answer) a URL. Also the key
 * space of `GatewayConfig.maxBytesBySource` and the return type of the
 * optional `GatewaySources.match` router.
 */
export type SourceKind = 'product' | 'policies' | 'catalog' | 'document' | 'collection'

/**
 * Merchant wiring to the source of truth. All sources are optional; a URL
 * that no configured source matches simply passes through to normal HTML.
 *
 * Resolution order on the markdown path is fixed: product → policies →
 * catalog → document → collection. The first source that returns data wins
 * (product wins if several would match). A source that throws, hangs past
 * `sourceTimeoutMs`, or returns a malformed value is treated as "no match" —
 * it never breaks the merchant's site — and resolution continues with the
 * next source. An empty policies/catalog array, and a collection with no
 * `items` array, are all treated as no match.
 *
 * The two universal sources are appended *below* the three commerce ones, so
 * precedence is unchanged for every config that existed before them: a
 * commerce merchant who adds site-wide documents keeps their PDPs rendering
 * as PDPs. Overlap is narrowed by narrowing the higher-precedence resolver —
 * the same rule as product-over-policies. There is no new knob for it.
 */
export interface GatewaySources {
  /** URL → product data for a PDP (rendered with renderProductMarkdown). */
  product?: SourceResolver<ProductSource>
  /** URL → policy documents (shipping, returns, …) rendered verbatim. */
  policies?: SourceResolver<PolicySource[]>
  /** URL → catalog/collection listing rendered as a markdown table. */
  catalog?: SourceResolver<CatalogItemSource[]>
  /**
   * URL → any page that is not a product, policy set, or catalog: a service,
   * a location, a plan, an article, a job posting (renderDocumentMarkdown).
   */
  document?: SourceResolver<DocumentSource>
  /** URL → a listing of documents, rendered as a link list or table. */
  collection?: SourceResolver<CollectionSource>
  /**
   * Optional router. When present, **at most one resolver is called per
   * request** — the one it names. Return `null` to fall through to the
   * ordered chain above (which is also what a throw, or an unrecognised
   * kind, is treated as).
   *
   * Pure and synchronous, because it runs on the edge hot path: it exists to
   * turn the worst case of five sequential awaits into one, so anything it
   * does must be cheaper than the awaits it saves. Match on `url.pathname`,
   * not on I/O.
   */
  match?: (url: URL) => SourceKind | null
}

/**
 * Web Bot Auth verification wiring (ROADMAP Phase 3 P0: agent verification
 * before accepting protocol transactions).
 */
export interface GatewayVerification {
  /**
   * The injected key registry (@rebilder/agent-detect `AgentKeyRegistry`),
   * keyed by Signature-Agent origin. Verification is PURE CRYPTO over these
   * keys — the gateway never fetches a key directory on the hot path; the
   * operator populates/refreshes the registry offline from the platforms'
   * published directories (KNOWN_AGENT_DIRECTORY ships empty on purpose —
   * see @rebilder/agent-detect's README § Verification).
   */
  keys: AgentKeyRegistry
  /**
   * Which serving paths verification runs on. v0 supports exactly
   * `'protocol'` (the default): verify before invoking the `protocols` hook.
   * Markdown/HTML paths never verify — format transformation needs no
   * cryptographic identity (consistent source content keeps substance identical anyway).
   */
  require?: 'protocol'
}

export interface GatewayConfig {
  /** Synchronous selection from local state. Refresh signed updates outside serving. */
  compatibilityProfile?: CompatibilityProfile | (() => CompatibilityProfile)

  /** Merchant store identifier; stamped on every emitted event. */
  storeId: string
  /**
   * Wiring to the merchant's source of truth. Optional: with `pages` on, a
   * page with no source gets its copy from the page the site already serves,
   * and a source is how a page says more than that.
   */
  sources?: GatewaySources
  /**
   * Event sink for the observation layer (@rebilder/events RebilderEventV0).
   * Fire-and-forget: the gateway never awaits it, sync throws and async
   * rejections are swallowed, and it can never block or break a response.
   */
  onEvent?: (event: RebilderEventV0) => void | Promise<void>
  /**
   * Markdown response size budget in UTF-8 bytes, passed through to
   * @rebilder/render-md. Default 5120 (render-md's default).
   */
  maxBytes?: number
  /**
   * Per-source override of `maxBytes`, in UTF-8 bytes. A source with no entry
   * falls back to `maxBytes`, and then to render-md's default.
   *
   * One global budget is the wrong shape once documents exist: a store may
   * hold products to a tight budget on purpose (8192 bytes, say, for policy
   * reasons) without forcing the same ceiling onto a long article.
   */
  maxBytesBySource?: Partial<Record<SourceKind, number>>
  /**
   * How long, in milliseconds, to wait for one source resolver before giving
   * up on it. Default 250. A timed-out resolver is a no-match: resolution
   * continues with the next source, and the request falls through to the
   * merchant's HTML if nothing else matches.
   *
   * Without this a resolver that hangs — one bad upstream, one un-timeout-ed
   * fetch someone put in a resolver despite the advice above — holds the
   * whole response open. The timeout is what makes "a failing source cannot
   * break your page" true for hangs and not only for throws. Set a
   * non-positive value to disable it (the resolver is then awaited forever,
   * which is the merchant's decision to make).
   */
  sourceTimeoutMs?: number
  /**
   * Optional protocol-endpoint handler, invoked when a request classifies
   * onto the `'protocol'` path (/.well-known/ucp, /.well-known/agent-card.json,
   * /mcp, /acp, /a2a). Pass
   * `createProtocolHandler(...)` from `@rebilder/protocols` — the gateway
   * deliberately does NOT depend on that package (the public SDK's dependency
   * count never grows; protocol adapters version independently), so the
   * merchant constructs the handler and hands it in.
   *
   * Contract: return a `Response` to serve it (the gateway emits the request's
   * event with `response.path: 'protocol'` and measured `render_ms`), or
   * `null` for "not a protocol route I serve" — the request passes through
   * exactly as when this field is unset. A throw or rejection is contained to
   * a pass-through; a protocol bug never breaks the merchant's site.
   *
   * PSP note: checkout over these endpoints is a redirect handoff onto the
   * merchant's own PSP rails — neither this SDK nor @rebilder/protocols ever
   * holds, moves, or custodies funds.
   */
  protocols?: ((req: Request) => Promise<Response | null>) & {
    checkoutDiscovery?: () => { storeId: string; requireVerified: boolean } | null
  }
  /**
   * For separately mounted UCP handlers, report the current store's live
   * capability. Return null on withdrawal. Set false to suppress discovery
   * even when a protocol handler supplies it. Never return payment URLs.
   */
  checkoutDiscovery?: false | (() => { storeId: string; requireVerified: boolean } | null)
  /**
   * Optional Web Bot Auth verification for the protocol path. When set and a
   * request classifies onto `'protocol'` with a wired `protocols` hook, the
   * gateway runs `verifyWebBotAuth` (pure crypto over `verification.keys` —
   * no network) BEFORE invoking the hook, then invokes it with a cloned
   * request carrying the verdict:
   *
   *   `x-rebilder-agent-verified: 'true' | 'false'`
   *   `x-rebilder-agent-verified-reason: <reason>` (unverified only)
   *
   * Client-sent values of these headers are always overwritten. The hook is
   * invoked either way — read endpoints stay open to unverified agents;
   * gating transactional endpoints on the verdict belongs to the protocol
   * handler (see @rebilder/protocols checkout `requireVerified`, default
   * true). The emitted event records the outcome (`requester.verified`).
   *
   * Unset (the default): behavior is byte-for-byte the pre-verification
   * gateway — no clone, no headers stamped, no stripping of client-sent
   * verdict headers, `requester.verified` stays false. A protocol handler
   * that gates on the verdict header must then not be trusted-exposed
   * without an edge stripping that header (README § Verification).
   */
  verification?: GatewayVerification
  /**
   * The merchant's own agent access policy — allow / deny / rate-limit, by
   * agent (ROADMAP Phase 3). Unset (the default): every agent is served, which
   * is the behaviour every gateway had before this field existed.
   *
   * NOT A QUOTA, AND NOT A TIER (self-hosted serving). This is the merchant's policy
   * about third-party agents visiting the merchant's own site, handed in
   * already decided. The gateway cannot tell whether the merchant is entitled
   * to author it and never asks — entitlement is evaluated where policy is
   * saved, exactly as self-hosted serving prescribes for managed hosting.
   *
   * Compiled ONCE per config object into an indexed structure; evaluation is a
   * Map lookup and an integer comparison, with no `await` in the path. Pass a
   * synchronous getter to swap the policy at runtime (a signed poll refreshing
   * a module variable, say) — the type is deliberately not a Promise, because
   * a Promise here would be an invitation to fetch per request.
   *
   * A rule naming a platform requires `verification` to be wired; without it
   * the compiler rejects that rule and reports why. Allow/deny keyed on an
   * unverified header is not a control.
   *
   * The rate limiter is PER PROCESS INSTANCE — see README § Access control.
   */
  access?: AccessPolicySource
  /**
   * Serve each page's markdown at its own URL plus `.md`: `GET /docs/setup.md`
   * returns what `/docs/setup` returns to `Accept: text/markdown`, with a
   * `Link: rel="canonical"` header naming the HTML page. `/index.md` is the
   * root page. Default `false`.
   *
   * The `.md` address is a URL of its own with one representation, like the
   * dedicated markdown route: everyone who asks for it gets the markdown,
   * browsers and crawlers included. That is not cloaking, which is different
   * substance at the SAME URL; the page URL itself still negotiates exactly as
   * before, and crawlers still always get its HTML.
   *
   * Only GET and HEAD, and only when a source answers the page. Every other
   * `.md` request passes through untouched, so a real `.md` file (a README, a
   * changelog) keeps serving. If you also publish a file at the `.md` address
   * of a page a source answers, the source wins; narrow that source or your
   * `match` router to hand the path back.
   */
  markdownUrls?: boolean
  /**
   * Start each markdown response with YAML frontmatter: `title`,
   * `description`, `canonical_url` and `last_updated`, copied from the source
   * that answered (render-md `renderFrontmatter`). A field the source does not
   * have is left out; nothing is generated. Default `false`, so responses stay
   * byte-for-byte what they were.
   *
   * The block is added after the byte budget and the compatibility profile,
   * is capped at 2 KB (the description goes first), and changes the markdown's
   * byte offsets. Anything that measures position in the body, including the
   * Agent Readability Score, can report different numbers with it on.
   */
  frontmatter?: boolean
  /**
   * Answer a markdown request for a page your site does not have with a short
   * markdown 404, instead of your HTML error page. Unset (the default): such a
   * request passes through, as it always has. Humans and crawlers always get
   * your own error page.
   */
  notFound?: GatewayNotFound
  /**
   * Optional real-time grounded answering hook. When set, `handleRequest`
   * routes `GET`/`POST` requests on `askPath` (default `'/ask'`) to this hook
   * after `config.access` enforcement, extracting `q`/`query` from the URL or
   * `{ query }` from a JSON POST body. Returning `null` or throwing falls
   * through to the merchant's site; internal `x-rebilder-intent-*` headers are
   * read into the emitted event and stripped from the wire response. The Node
   * middleware reads the body of a `POST` to the ask path before the hook
   * runs, so a `POST` that falls through reaches the site's own route with its
   * body already read: a hook there answers every `POST` itself.
   *
   * The third argument names the ask path in use (`askPath`, or `'/ask'`), so
   * a hook can say where it answers, whether the gateway wants the page
   * saying how to ask for a `GET` with no question (`askPage`), and the
   * addresses the gateway names for the site (`addresses`), so a hook that
   * writes that page names the same ones. A hook may ignore all three. The
   * hook `createRebilderAsk` returns also gets Rebilder's request to confirm
   * the connection at `/ask` when `askPath` names another address.
   *
   * With `createRebilderAsk`, a `GET` to the ask path with no question gets a
   * short markdown page saying how to ask (`askPage`).
   *
   * Like `protocols`, this is a hook rather than a package dependency so
   * `@rebilder/gateway` stays zero-external-dep and independent of any ask
   * engine implementation.
   */
  ask?: (
    req: Request,
    query: string,
    context?: { askPath: string; askPage?: boolean; addresses?: SiteAgentAddresses },
  ) => Promise<Response | null>
  /**
   * Path served by `config.ask` and advertised via
   * `Link: <askPath>; rel="service-desc"; type="application/json"` on
   * each Markdown copy. Default `'/ask'`. Setting `askPath` alone
   * (e.g. when `/ask` is mounted directly as a framework route) advertises the
   * discovery header without intercepting the route in middleware.
   */
  askPath?: string
  /**
   * A visit to the empty ask path opens a question form. Other readers
   * get a Markdown guide with an example, formats and the MCP address
   * when one is named (`mcp`). An agent that finds the address and opens it
   * learns how to use it instead of getting an error.
   *
   * On by default when `ask` is the hook `createRebilderAsk` returns (unless
   * its own `askPage` option is `false`). `true` turns it on for a hook of
   * your own that answers from your pages and names its sources. `false`
   * turns it off: the connector then answers such a request with `400`
   * `missing_query`, as it did before the page existed, and a hook of your
   * own gets the empty question.
   */
  askPage?: boolean
  /**
   * One line in every markdown copy saying the site answers questions, with
   * the address to send one to:
   *
   * `This site answers questions directly. Ask at
   * https://example.com/ask?q=your+question for an answer from its own pages.`
   *
   * It sits after the title and its summary, where a reader that keeps only
   * the start of a page still sees it. The `Link` header already advertises
   * the endpoint, but a model reading through a fetch tool is handed the body
   * and never sees a header.
   *
   * On by default when `ask` is the hook `createRebilderAsk` returns, which
   * answers from your pages as the line says. `true` turns it on for a hook
   * of your own that answers from your pages, or for an `askPath` a route of
   * your own serves. `false` leaves the copy without it. Only the markdown
   * copy changes: the HTML your site serves to people is untouched.
   */
  askInvitation?: boolean
  /**
   * Serve `/llms.txt`: the site's name, a `## Ask this site` section with the
   * ask address, the MCP address and, where it works on this site, how to get
   * a page as markdown, then the Products, Pages and Policies your `catalog`,
   * `collection` and `policies` sources list, then your own sections. HTML
   * responses the gateway passes on also get
   * `Link: <…/llms.txt>; rel="describedby"; type="text/plain"`.
   *
   * Off unless set: `true` or an object turns it on. Where the adapter sees
   * your site's own answer first (the fetch middleware and the edge handler),
   * a `/llms.txt` your site serves still wins: a `2xx` that is not HTML. For
   * any other answer (a `404`, an error, a redirect, or the HTML page a
   * catch-all route sends for every address) the gateway serves its file.
   * With the Next proxy and the Node middleware the gateway answers
   * `/llms.txt` before your routes do.
   */
  llmsTxt?: boolean | GatewayLlmsTxt
  /**
   * Forward `/mcp` to Rebilder's MCP server for this site, whose
   * `ask_business` tool answers from the same pages as `/ask`, and name the
   * address in llms.txt and on the page `GET /ask` returns. Needs `ask` to be
   * the connector `createRebilderAsk` returns, with a key.
   *
   * Off unless set: `true` turns it on (as does `createRebilderAsk({ mcp: true })`
   * with this unset), and `false` turns it off either way. A `POST` is
   * forwarded, a `GET` or `DELETE` gets `405` with `Allow: POST`, and any
   * other method at `/mcp` goes on to your site. Set `true`
   * also when your own `protocols` handler or route serves `/mcp`, so the
   * address is named.
   */
  mcp?: boolean
  /**
   * The path the gateway's addresses sit under on your public site, when a
   * proxy serves them there: `/apps/rebilder` behind a Shopify app proxy. It
   * goes in front of every address the gateway names (the ask address in the
   * `Link` header and the invitation line, `/mcp` and `/llms.txt`) and does
   * not change how requests are matched. Unset: the addresses sit at the
   * root. The Shopify adapter sets it from the path Shopify signs.
   */
  mountPath?: string
  /**
   * The address your customers use, such as `https://www.example.com`, when
   * requests reach the gateway under another one: a Shopify shop's own
   * domain, where the app proxy names the shop by its `.myshopify.com` host,
   * or your site behind a CDN that hands your server a platform's host. An
   * `https` address here is the one every address the gateway gives agents is
   * built on (llms.txt and the pages it lists, the ask page, the invitation
   * line, `/mcp`, the `describedby` link), ahead of the host a request names.
   * Setting it also means a client cannot choose the host these addresses
   * name by writing its own `Host` header. A value that is not an `https`
   * address is ignored. Unset: the origin of the request, as your host hands
   * it to the gateway. `pages.origin` is where pages are read from and is
   * never given to agents.
   *
   * Only those addresses change. Requests are matched, pages are read and
   * events are recorded as they are without it.
   */
  publicOrigin?: string
  /**
   * A short block about the whole site, added to every markdown copy. An
   * assistant usually reads one page and leaves, so this is how a single read
   * of any page still carries what the business is, the answers customers ask
   * for most and how it compares.
   *
   * By default the page's own facts come first. On a copy of up to 4,096 bytes the
   * block goes at the end. On a longer copy it goes before the first section,
   * so a reader that keeps only the start of a page still sees it. Set
   * `placement: 'after-summary'` on a block to lead with a short action.
   *
   * Pass the block, or a function of the page URL that returns it (return
   * `undefined` to leave a page as it is). The function is pure and
   * synchronous: it runs on every markdown response. A throw counts as no
   * block.
   *
   * The gateway writes none of the text. It leaves out any line whose `source`
   * is the page being served, and drops lines from the end until the block
   * fits `maxBytes` (never more than 2,048 bytes). Default unset: the copy
   * stays byte-for-byte unchanged.
   */
  opening?: GatewayOpening | ((page: URL) => GatewayOpening | undefined)
  /**
   * When `true` and `config.ask` is configured, agent requests (and requests
   * sending `Accept: text/markdown`) hitting a search query URL (`?q=`, `?s=`,
   * `?search=`, `?query=`) invoke `config.ask(req, query)`. Humans and search
   * crawlers (`Googlebot`, etc.) are NEVER intercepted and always receive
   * canonical HTML. Default `false`.
   */
  interceptSearch?: boolean
  /**
   * A markdown copy of every page, with nothing to write. When an agent asks
   * for markdown at a URL none of your `sources` answers, the gateway reads
   * the page your site already serves, keeps its headings, text, lists, tables
   * and links, leaves out the menus, scripts and styling, and serves that.
   * The words are your page's own; nothing is rewritten or added.
   *
   * `true` turns it on with the defaults. Pass a {@link GatewayPages} object
   * to choose which pages, how long a copy is kept, or where pages are read
   * from. Default off: a site that does not set it behaves exactly as before.
   *
   * A source always wins. Wire one for a page whose copy should say more than
   * the page does, or lead with different facts.
   *
   * The first request for a page waits while your site renders it once; a
   * copy that is the same for every visitor is then kept in memory (five
   * minutes by default). A page that is missing, is not HTML, is filled in by
   * JavaScript after it loads, or takes longer than `timeoutMs` has no copy,
   * and the request is served by your site as it is today.
   */
  pages?: boolean | GatewayPages
}

/** What `config.llmsTxt` puts in `/llms.txt`. Every field is optional. */
export interface GatewayLlmsTxt {
  /** The H1. Default: the site's host name. Injected verbatim. */
  siteName?: string
  /** One line about the site, rendered as a blockquote under the name. */
  description?: string
  /** Your own sections, after the automatic ones, in order. Empty sections are left out. */
  sections?: LlmsTxtSection[]
  /**
   * Whether a page's own address answers `Accept: text/markdown` with its
   * markdown copy, so the `## Ask this site` section says how to get one
   * (and, with `markdownUrls`, that `.md` works too). Default: when `pages`
   * is on. Set `true` when your `sources` answer for every page without it.
   */
  pagesAsMarkdown?: boolean
}

/** How `config.pages` reads and keeps your pages. Every field is optional. */
export interface GatewayPages {
  /**
   * Your site's own address, such as `https://www.example.com`. Pages are read
   * from here. It is never an address the gateway gives agents: those are
   * built on `publicOrigin`, else on the request's origin.
   *
   * You can leave it out on Vercel (for the domain Vercel names as the
   * project's own), with the fetch middleware and the edge handler, with
   * `next start`, and behind a reverse proxy on the same machine: there the
   * gateway already knows a safe address. Set it anywhere else, and on Vercel
   * when the project serves the same pages on a second domain. The gateway
   * never reads from an address a request names, so without a safe one it
   * serves no copy.
   */
  origin?: string
  /**
   * Return `false` for a URL that should have no copy. Called only for a
   * markdown request no source answered. Pure and synchronous. A throw counts
   * as `false`.
   *
   * Files (`.png`, `.pdf`, `.json`) and the paths `/api/`, `/_next/`,
   * `/_nuxt/`, `/.well-known/` and `/cdn-cgi/` are always left out.
   */
  include?: (url: URL) => boolean
  /** How long to wait for your site to render a page, in milliseconds. Default 5000. */
  timeoutMs?: number
  /**
   * How long a copy is kept in memory, in seconds. Default 300. `0` reads the
   * page on every request.
   *
   * Only a copy that is the same for every visitor is kept. One made from a
   * response marked `private` or `no-store`, or one that sets a cookie, is
   * not. Neither is one the fetch middleware made from the page it rendered
   * for the visitor's own request, or one read from the server's own address;
   * set `origin` on such a server and copies are kept.
   */
  cacheSeconds?: number
  /**
   * Size budget for a copy, in UTF-8 bytes. Default: `maxBytes`, then
   * render-md's 5120. A longer page is cut from the end.
   */
  maxBytes?: number
  /**
   * Your own way to fetch a page, in place of the global `fetch`: a service
   * binding, an internal address, a cache you already keep. It is called with
   * a GET for the page that carries no cookie and no authorization. Return
   * the page's HTML response.
   *
   * The request is addressed to `origin`, never to the host a visitor named.
   * With no `origin` it is addressed to `https://page.invalid`, so set
   * `origin` when your function sends the request over the network.
   */
  fetch?: (request: Request) => Response | Promise<Response>
}

/**
 * One line of the opening block: a question or a label, its answer in one
 * line, and the page that states it.
 */
export interface OpeningLine {
  /**
   * A question (`What does it cost?`) or a short label (`Returns`). A label
   * that does not end in `?` or `:` is written as `Label:`.
   */
  label: string
  /** The answer, in one line. State only what the site's own pages state. */
  value: string
  /**
   * The page that states it, as a path (`/pricing`) or an absolute URL. The
   * line links to it, and is left out of that page's own copy.
   */
  source?: string
  /** Link text for `source`. Default `Source`. */
  sourceTitle?: string
}

/** A titled list inside the opening block, such as the answers or the comparisons. */
export interface OpeningGroup {
  /** Shown in bold above the lines, such as `Customers ask most`. */
  heading: string
  /** In priority order. When the block is too long, the last lines go first. */
  lines: readonly OpeningLine[]
  /**
   * Set the two column headings to lay the lines out as a table, one row each:
   * the label, then the value. Use it for options a reader lines up side by
   * side, such as `['Compared with', 'The difference']`. When every row has the
   * same source, it is named once under the table.
   */
  columns?: readonly [string, string]
}

/** The opening block a site adds to every markdown copy. See `config.opening`. */
export interface GatewayOpening {
  /** Put a short action before the facts, even on a short page. Default is automatic. */
  placement?: 'after-summary'
  /** The block's heading, such as `Acme at a glance`. */
  heading: string
  /** One or two sentences: what the business is. */
  about?: string
  /** In priority order. When the block is too long, the last group is cut first. */
  groups: readonly OpeningGroup[]
  /** A lower ceiling for the block, in UTF-8 bytes. Never more than 2,048. */
  maxBytes?: number
}

/**
 * The markdown 404. Where the gateway can see your site's own response (the
 * fetch middleware and the edge handler), a 404 or 410 you return to a
 * markdown request becomes this body with the same status. Where it cannot
 * (the Next.js proxy and the Node middleware run before your routes),
 * `isMissing` is how it knows.
 */
export interface GatewayNotFound {
  /**
   * Links for the body, such as your `/sitemap.md` and `/llms.txt`. A relative
   * URL resolves against the request's origin. List only files you serve.
   */
  links?: Array<{ title: string; url: string; note?: string }>
  /**
   * Return `true` for a URL your site does not serve. Called only for a
   * markdown request that no source answered. Pure and synchronous, like
   * `sources.match`: it runs on the hot path. A throw counts as `false`.
   */
  isMissing?: (url: URL) => boolean
}

/**
 * Which serving path a request classifies into (ARCHITECTURE.md § Request
 * classification):
 *
 * - `'markdown'` — agent traffic; serve a markdown format transformation of
 *    the canonical page from the merchant's source of truth.
 * - `'protocol'` — protocol route hit (/.well-known/ucp,
 *   /.well-known/agent-card.json, /mcp, /acp, /a2a). The
 *    endpoints themselves are served by the merchant's `protocols` hook when
 *    one is wired; without it the gateway passes through, but the decision
 *    (and the emitted event) records the demand.
 * - `'html'` — pass through untouched. Humans AND crawlers: Googlebot always
 *    gets the canonical HTML page (consistent source content, the cloaking guardrail).
 */
export type GatewayPath = 'markdown' | 'protocol' | 'html'

export interface GatewayDecision {
  path: GatewayPath
  /** The full @rebilder/agent-detect result the decision was derived from. */
  detection: DetectionResult
}
