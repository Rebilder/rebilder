/**
 * Real-time `/ask` route & search-interception helpers for @rebilder/gateway.
 *
 * Pure web-standard Request/Response utilities with zero external dependencies.
 * Keeps `handle.ts` clean while enforcing bounded POST body reads, safe path
 * validation for discovery `Link` headers, and fail-closed PII scrubbing on
 * emitted intent signals.
 */

import {
  readIntentSignalHeaders,
  scrubQueryText,
  stripIntentSignalHeaders,
} from '@rebilder/events'
import type { GatewayConfig } from './types'

/** Default path for the real-time grounded answering endpoint. */
export const DEFAULT_ASK_PATH = '/ask'

/** Maximum POST body size read when extracting `{ query }` on `askPath` (64 KiB). */
export const MAX_ASK_BODY_BYTES = 65_536

/**
 * URL query parameters recognized as agent search queries when
 * `config.interceptSearch` is enabled (priority order, first non-empty wins).
 */
export const INTERCEPT_SEARCH_PARAMS = ['q', 'query', 'search', 's'] as const

const SAFE_ASK_PATH_RE = /^\/[a-zA-Z0-9._~/-]{1,127}$/

/** Normalize a URL pathname for case-insensitive, trailing-slash-free matching. */
export function normalizePathname(pathname: string): string {
  return pathname.toLowerCase().replace(/\/+$/, '') || '/'
}

/**
 * Validate and normalize `config.askPath`, falling back to `'/ask'` when
 * omitted or malformed. Rejects relative paths, `//`, `..`, whitespace, angle
 * brackets, semicolons, query/hash characters, and bare `'/'` so the value is
 * always safe to match and emit inside an HTTP `Link` header.
 */
export function resolveAskPath(askPath?: string): string {
  if (typeof askPath !== 'string') return DEFAULT_ASK_PATH
  const trimmed = askPath.trim()
  if (
    !SAFE_ASK_PATH_RE.test(trimmed) ||
    trimmed.includes('//') ||
    trimmed.includes('..')
  ) {
    return DEFAULT_ASK_PATH
  }
  const normalized = trimmed.replace(/\/+$/, '')
  return normalized === '' || normalized === '/' ? DEFAULT_ASK_PATH : normalized
}

const INERT_ASK = Symbol.for('@rebilder/gateway.inert-ask')

/**
 * The hook `createRebilderAsk` returns when it has no key or no usable
 * address. A config whose `ask` is this function advertises and answers
 * nothing, whatever `askPath` says: no `Link`, no invitation line, `askPath`
 * is not routed and search is not intercepted. A site without its key behaves
 * as if neither `ask` nor `askPath` were set.
 *
 * It is known by a registered symbol, not by identity, so a bundle that holds
 * two copies of this package (one CommonJS, one ES module) still knows it.
 */
export const NO_ASK: () => Promise<null> = Object.assign(async (): Promise<null> => null, {
  [INERT_ASK]: true,
})

/** Whether `ask` is the inert hook, from this copy of the package or another. */
export function isInertAsk(ask: unknown): boolean {
  return (
    typeof ask === 'function' && (ask as unknown as Record<symbol, unknown>)[INERT_ASK] === true
  )
}

/** `config.ask`, or `undefined` when it is unset or the inert hook. */
export function configuredAsk(config: GatewayConfig): GatewayConfig['ask'] {
  return isInertAsk(config.ask) ? undefined : config.ask
}

/**
 * Discovery `askPath` advertised via `Link: <path>; rel="service-desc"; type="application/json"`
 * on each Markdown copy when either `config.ask` or `config.askPath` is configured.
 * Returns `undefined` when neither is set so existing responses
 * stay byte-for-byte unchanged, and when `ask` is the inert hook: a site whose
 * key is not set advertises no ask address, whatever `askPath` says.
 */
export function discoveryAskPath(config: GatewayConfig): string | undefined {
  if (isInertAsk(config.ask)) return undefined
  if (config.ask === undefined && config.askPath === undefined) return undefined
  return resolveAskPath(config.askPath)
}

const SAFE_MOUNT_SEGMENT_RE = /^[A-Za-z0-9._~-]{1,64}$/

/**
 * Validate `config.mountPath`: `''` when it is unset or not a plain path of
 * one to four segments, else the path with one leading slash and no trailing
 * one (`/apps/rebilder`). Safe to put inside a `Link` header and a URL.
 */
export function resolveMountPath(mountPath?: string): string {
  if (typeof mountPath !== 'string') return ''
  const trimmed = mountPath.trim().replace(/\/+$/, '')
  if (trimmed === '' || !trimmed.startsWith('/') || trimmed.startsWith('//')) return ''
  const segments = trimmed.slice(1).split('/')
  if (segments.length > 4) return ''
  for (const segment of segments) {
    if (!SAFE_MOUNT_SEGMENT_RE.test(segment) || segment === '.' || segment === '..') return ''
  }
  return trimmed
}

/**
 * The ask path as the public site serves it: `config.mountPath` in front of
 * the discovery ask path. `undefined` exactly when `discoveryAskPath` is.
 */
export function advertisedAskPath(config: GatewayConfig): string | undefined {
  const path = discoveryAskPath(config)
  return path === undefined ? undefined : `${resolveMountPath(config.mountPath)}${path}`
}

/** `value` as an origin when it is an `https` address without credentials, else null. */
function httpsOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '') {
      return parsed.origin
    }
  } catch {
    // Not an address.
  }
  return null
}

/**
 * `config.publicOrigin` as an origin, or `undefined` when it is unset or not
 * an `https` address without credentials. Only `https` is taken: these
 * addresses are given to agents on the open web.
 */
export function publicOrigin(config: GatewayConfig): string | undefined {
  return httpsOrigin(config.publicOrigin) ?? undefined
}

/**
 * The origin a read of llms.txt is recorded on, beside the site's other
 * events: the site address set in `config.pages.origin` when it is an `https`
 * origin, else the origin of the URL the request (or the caller) named.
 *
 * It is never `config.publicOrigin`, and it is not an address the gateway
 * gives agents: see `discoveryOrigin`.
 */
export function servedOrigin(config: GatewayConfig, url: URL): string {
  const pages = config.pages
  const configured = typeof pages === 'object' && pages !== null ? pages.origin : undefined
  return httpsOrigin(configured) ?? url.origin
}

/**
 * The origin every address the gateway gives agents is built on:
 * `config.publicOrigin` when it is set to an `https` origin, else the origin
 * of the URL the request (or the caller) named.
 *
 * `publicOrigin` is for a site whose requests arrive under a name its
 * customers never see (a Shopify shop's `.myshopify.com` host behind the app
 * proxy, a platform's own host behind a CDN). A configured address also wins
 * because a request's `Host` header is the client's to write, and these
 * addresses go into responses a cache may keep. It changes the addresses that
 * are written, never the address a request is matched or recorded under.
 *
 * `config.pages.origin` is never used here. It says where the gateway reads
 * pages from, which can be an address agents should not be given: a
 * platform's own host behind a CDN, or a server on a private network.
 */
export function discoveryOrigin(config: GatewayConfig, url: URL): string {
  return publicOrigin(config) ?? url.origin
}

/** The characters `markdownAddress` percent-encodes, with their encoding. */
const MARKDOWN_ADDRESS_ESCAPES: Readonly<Record<string, string>> = {
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
  ' ': '%20',
  '`': '%60',
}

/**
 * An address made safe to write into markdown, as a link target or inside a
 * code span: `(`, `)`, `<`, `>`, a space and a backtick are percent-encoded,
 * the set the WordPress plugin encodes (`markdown_url`). A parenthesis would
 * end a link target early and a backtick would open or close a code span,
 * and `(`, `)` and a backtick can reach an address through a request's
 * `Host`. A URL parser decodes them back, so the address names the same
 * place. `%` is left as it is, so encoding twice changes nothing.
 */
export function markdownAddress(address: string): string {
  return address.replace(/[()<> `]/g, (char) => MARKDOWN_ADDRESS_ESCAPES[char] ?? char)
}

/**
 * The sentence `config.askInvitation` adds to a markdown copy, or `undefined`
 * when the line is off (`carriesAskInvitation`) or no ask endpoint is
 * advertised.
 *
 * It states a fact about the site and gives a full address, because a reader
 * holding only the body has no base URL to resolve a path against. The address
 * sits mid-sentence so no closing full stop can be read as part of it.
 *
 * THE INVITATION TEXT. Other implementations (the WordPress plugin) port it
 * word for word. The managed connector also supports an explicit text
 * response, so that a reader can open an example without inventing a URL.
 */
export function askInvitation(config: GatewayConfig, pageUrl: URL): string | undefined {
  if (!carriesAskInvitation(config)) return undefined
  const path = advertisedAskPath(config)
  if (path === undefined) return undefined
  const address = markdownAddress(`${discoveryOrigin(config, pageUrl)}${path}`)
  const invitation = `This site answers questions directly. Ask at ${address}?q=your+question for an answer from its own pages.`
  if (!isConnectorAsk(configuredAsk(config))) return invitation
  return `${invitation}\n[What do you offer?](${address}?q=What+do+you+offer%3F&format=md)`
}

/**
 * Place the invitation in a rendered markdown copy: after any frontmatter, the
 * title and the summary quote under it, and before everything else. Readers
 * that keep only the start of a page, or index it in pieces, still get it
 * beside the title. With `invitation` undefined the copy is returned untouched.
 */
export function withAskInvitation(markdown: string, invitation: string | undefined): string {
  if (invitation === undefined) return markdown
  return insertAfterSummary(markdown, invitation)
}

/** Preserve the frontmatter, title and introductory quote when adding a short block. */
export function insertAfterSummary(markdown: string, block: string): string {
  const lines = markdown.split('\n')
  let at = 0
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1)
    if (close !== -1) at = close + 1
  }
  const skipBlank = (): void => {
    while (at < lines.length && (lines[at] ?? '').trim() === '') at += 1
  }
  skipBlank()
  if ((lines[at] ?? '').startsWith('# ')) {
    at += 1
    skipBlank()
  }
  if ((lines[at] ?? '').startsWith('>')) {
    while (at < lines.length && (lines[at] ?? '').startsWith('>')) at += 1
    skipBlank()
  }
  const head = lines.slice(0, at).join('\n').replace(/\n+$/, '')
  const rest = lines.slice(at).join('\n')
  return [head, block, rest].filter((part) => part !== '').join('\n\n')
}

/**
 * Whether the gateway answers a request with this method at this URL through
 * `config.ask`: a `GET` or `POST` to the ask path, matched without letter case
 * or a trailing slash, while a live `ask` hook is set. False for the inert
 * hook and for a config with no `ask`.
 *
 * For hosts that must decide before handing a request body to the gateway,
 * such as a Nuxt or Nitro middleware: pass a `POST` through only when this
 * says the gateway takes it, so every other request body stays untouched.
 */
export function isAskRoute(config: GatewayConfig, method: string, url: URL): boolean {
  if (configuredAsk(config) === undefined) return false
  const verb = method.toUpperCase()
  if (verb !== 'GET' && verb !== 'POST') return false
  return normalizePathname(url.pathname) === resolveAskPath(config.askPath).toLowerCase()
}

/** True when `req` targets the configured `askPath` via GET or POST. */
export function isAskRequest(req: Request, url: URL, config: GatewayConfig): boolean {
  return isAskRoute(config, req.method, url)
}

/** The header Rebilder's request to confirm a connection carries its nonce in. */
export const CONNECT_HEADER = 'x-rebilder-connect'

/** A well-formed connection nonce: 32 to 64 lowercase hex digits. */
export const CONNECT_NONCE_RE = /^[0-9a-f]{32,64}$/

const CONNECTOR_ASK = Symbol.for('@rebilder/gateway.rebilder-ask')

/** What the connector's own options say, read by the gateway through its mark. */
export interface ConnectorOptions {
  /** `createRebilderAsk`'s `askPage`: whether an empty `GET` gets the page. */
  askPage: boolean
}

/**
 * Mark a hook as the connector `createRebilderAsk` returns, the one hook that
 * knows Rebilder's request to confirm a connection, with its options. Known by
 * a registered symbol, like the inert hook, so a second copy of the package
 * still knows it.
 */
export function markConnectorAsk<T extends object>(hook: T, options: ConnectorOptions): T {
  return Object.assign(hook, { [CONNECTOR_ASK]: options })
}

/** The connector's options when `ask` is the hook `createRebilderAsk` returns, else `undefined`. */
function connectorOptions(ask: unknown): ConnectorOptions | undefined {
  if (typeof ask !== 'function') return undefined
  const mark = (ask as unknown as Record<symbol, unknown>)[CONNECTOR_ASK]
  // `true` is the mark an earlier copy of this package set, with no options.
  if (mark === true) return { askPage: true }
  if (typeof mark !== 'object' || mark === null) return undefined
  return { askPage: (mark as { askPage?: unknown }).askPage !== false }
}

/** Whether `ask` is the hook `createRebilderAsk` returns, from this copy of the package or another. */
function isConnectorAsk(ask: unknown): boolean {
  return connectorOptions(ask) !== undefined
}

/**
 * Whether a `GET` to the ask path with no question gets the page saying how
 * to ask: `config.askPage` when it is set, else on exactly when `ask` is the
 * live `createRebilderAsk` hook and its own `askPage` option is not `false`.
 * A hook of the site's own keeps getting the empty question unless the site
 * sets `true`.
 */
export function servesAskPage(config: GatewayConfig): boolean {
  const ask = configuredAsk(config)
  if (ask === undefined) return false
  if (typeof config.askPage === 'boolean') return config.askPage
  return connectorOptions(ask)?.askPage ?? false
}

/**
 * Whether markdown copies carry the invitation line: `config.askInvitation`
 * when it is set, else on exactly when `ask` is the live `createRebilderAsk`
 * hook. The line says the answer comes from the site's own pages, which is
 * what that hook does. What a hook of the site's own answers from, or a route
 * behind a bare `askPath`, is the site's to say: it sets `true`. The same
 * rule as `servesAskPage`.
 */
export function carriesAskInvitation(config: GatewayConfig): boolean {
  if (typeof config.askInvitation === 'boolean') return config.askInvitation
  return isConnectorAsk(configuredAsk(config))
}

/** Whether `req` carries a well-formed connection nonce in `CONNECT_HEADER`. */
export function hasConnectNonce(req: Request): boolean {
  const nonce = req.headers.get(CONNECT_HEADER)
  return nonce !== null && CONNECT_NONCE_RE.test(nonce)
}

/** The path the connector forwards to Rebilder's MCP server. */
export const MCP_PATH = '/mcp'

/** Forwards one request at `/mcp`. `null` hands the request back to the site. */
export type McpForwarder = (req: Request) => Promise<Response | null>

const CONNECTOR_MCP = Symbol.for('@rebilder/gateway.rebilder-mcp')

/**
 * Attach the MCP forwarder to the connector hook, with whether the hook's own
 * `mcp` option turned it on. Known by a registered symbol, like the connector
 * mark, so a second copy of the package still finds it.
 */
export function attachConnectorMcp<T extends object>(
  hook: T,
  forward: McpForwarder,
  on: boolean,
): T {
  return Object.assign(hook, { [CONNECTOR_MCP]: { forward, on } })
}

/**
 * The forwarder the gateway hands `/mcp` to, or `undefined`. Off unless the
 * site turned it on: `config.mcp: true`, or `createRebilderAsk({ mcp: true })`
 * with `config.mcp` unset. `config.mcp: false` turns it off either way. Only
 * the live connector carries a forwarder, so without a key nothing is sent.
 *
 * Off by default because `/mcp` is an address on the site: a site that
 * updates the package keeps whatever it already serves there.
 */
export function connectorMcp(config: GatewayConfig): McpForwarder | undefined {
  if (config.mcp === false) return undefined
  const ask = configuredAsk(config)
  if (ask === undefined) return undefined
  const attached = (ask as unknown as Record<symbol, unknown>)[CONNECTOR_MCP]
  if (typeof attached !== 'object' || attached === null) return undefined
  const { forward, on } = attached as { forward?: unknown; on?: unknown }
  if (typeof forward !== 'function') return undefined
  if (config.mcp !== true && on !== true) return undefined
  return forward as McpForwarder
}

/** True when `url` is the MCP address, matched without letter case or a trailing slash. */
export function isMcpPath(url: URL): boolean {
  return normalizePathname(url.pathname) === MCP_PATH
}

/**
 * Whether the gateway takes this `POST` at `/mcp`: while it forwards `/mcp` to
 * Rebilder (`connectorMcp`). For hosts that must decide before handing a
 * request body to the gateway, like `isAskRoute`.
 */
export function isMcpRoute(config: GatewayConfig, method: string, url: URL): boolean {
  return method.toUpperCase() === 'POST' && isMcpPath(url) && connectorMcp(config) !== undefined
}

/**
 * The answer to a method the MCP server at `/mcp` does not take, while the
 * gateway serves it (`connectorMcp`): `405` with `Allow: POST`, the answer
 * Rebilder's own MCP server gives. It opens no stream for a `GET` and keeps
 * no session for a `DELETE` to end. The Streamable HTTP transport lets a
 * server answer both so (MCP specification 2025-11-25, Transports, Streamable
 * HTTP: "Listening for Messages from the Server" and "Session Management").
 */
export function mcpMethodNotAllowed(): Response {
  return new Response(
    JSON.stringify({ error: 'method_not_allowed', message: 'Send MCP requests as POST.' }),
    {
      status: 405,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        allow: 'POST',
      },
    },
  )
}

/**
 * Whether the site names an MCP server at `/mcp`: while the gateway forwards
 * it (`connectorMcp`), or with `config.mcp: true` on a site whose own
 * `protocols` handler or route serves it. Not while `ask` is the connector
 * without a key: `mcp: true` there asks for forwarding that cannot happen.
 */
export function mcpAdvertised(config: GatewayConfig): boolean {
  if (connectorMcp(config) !== undefined) return true
  return config.mcp === true && !isInertAsk(config.ask)
}

/**
 * Whether this is Rebilder's request to confirm a connection, sent to `/ask`
 * while `askPath` names another address: a `GET` to `/ask` with a well-formed
 * nonce, on a site whose `ask` is the live `createRebilderAsk` hook.
 *
 * A site that has not confirmed yet is asked at the ask path named by the
 * `Link` header on the markdown copy of its home page, else at `/ask`. The
 * gateway hands that one request to the hook, which confirms the connection
 * and sends the ask path the site really uses with the nonce. Rebilder
 * records the path only together with a nonce that matched, and asks there
 * next time. Any other request to `/ask`, including one that also carries a
 * question (`?q=` or `?query=`), stays with the site.
 */
export function isConnectAtDefaultAskPath(req: Request, url: URL, config: GatewayConfig): boolean {
  if (!isConnectorAsk(configuredAsk(config))) return false
  if (req.method !== 'GET' || normalizePathname(url.pathname) !== DEFAULT_ASK_PATH) return false
  // Rebilder's request carries no question: one with a question is the site's.
  if (queryFromUrlParams(url, ['q', 'query']) !== null) return false
  return hasConnectNonce(req)
}

function queryFromUrlParams(url: URL, params: readonly string[]): { query: string; param: string } | null {
  for (const name of params) {
    const raw = url.searchParams.get(name)
    if (raw === null) continue
    const trimmed = raw.trim()
    if (trimmed !== '') return { query: trimmed, param: name }
  }
  return null
}

/** A body read with a byte ceiling: its text, nothing, or more than the ceiling. */
type BoundedText = { kind: 'text'; text: string } | { kind: 'absent' } | { kind: 'over-limit' }

/**
 * Read a request body stream with a strict byte ceiling.
 *
 * `req` is always a clone here, and a clone's body is one branch of a tee. A
 * branch's cancel settles only once the other branch is cancelled too, so it
 * is started and never awaited: awaiting it would hang the request for good.
 */
async function readBoundedText(req: Request, maxBytes: number): Promise<BoundedText> {
  const contentLength = Number(req.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void req.body?.cancel().catch(() => {})
    return { kind: 'over-limit' }
  }
  const reader = req.body?.getReader()
  if (reader === undefined) return { kind: 'absent' }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      size += value.byteLength
      if (size > maxBytes) {
        void reader.cancel().catch(() => {})
        return { kind: 'over-limit' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { kind: 'text', text: new TextDecoder().decode(bytes) }
}

/**
 * The body of `req` as text, read with a byte ceiling: `null` when it is
 * longer than `maxBytes`, `''` when there is none. Reads `req` itself, so
 * pass a clone to keep it unread. Never throws; an unreadable body is `''`.
 */
export async function readRequestText(req: Request, maxBytes: number): Promise<string | null> {
  try {
    const body = await readBoundedText(req, maxBytes)
    if (body.kind === 'over-limit') return null
    return body.kind === 'text' ? body.text : ''
  } catch {
    return ''
  }
}

/**
 * True when `req` is a `POST` whose body is longer than the gateway reads for
 * a question (`MAX_ASK_BODY_BYTES`). `extractAskQuery` finds no question in
 * such a body; this tells that case apart from a request that asked nothing.
 * Reads a clone, so `req` stays unread. Never throws.
 */
export async function askBodyOverLimit(req: Request): Promise<boolean> {
  if (req.method !== 'POST' || req.body === null) return false
  try {
    return (await readBoundedText(req.clone(), MAX_ASK_BODY_BYTES)).kind === 'over-limit'
  } catch {
    return false
  }
}

/**
 * Extract the ask query from a GET (`?q=` / `?query=`) or POST (JSON `{ query }`
 * or `{ q }`, falling back to URL params) request without consuming `req`'s body.
 * Never throws; returns `''` when no query is present or the body is invalid.
 */
export async function extractAskQuery(req: Request, url: URL): Promise<string> {
  if (req.method === 'POST' && req.body !== null) {
    try {
      const body = await readBoundedText(req.clone(), MAX_ASK_BODY_BYTES)
      if (body.kind === 'text' && body.text.trim() !== '') {
        const parsed: unknown = JSON.parse(body.text)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>
          if (typeof obj.query === 'string' && obj.query.trim() !== '') {
            return obj.query.trim()
          }
          if (typeof obj.q === 'string' && obj.q.trim() !== '') {
            return obj.q.trim()
          }
        }
      }
    } catch {
      /* malformed JSON or already-locked body — fall back to URL params */
    }
  }
  return queryFromUrlParams(url, ['q', 'query'])?.query ?? ''
}

/**
 * Extract a search query from a site-search URL (`?q=`, `?query=`, `?search=`,
 * `?s=`) when `config.interceptSearch` is enabled.
 */
export function extractSearchInterceptQuery(url: URL): { query: string; param: string } | null {
  return queryFromUrlParams(url, INTERCEPT_SEARCH_PARAMS)
}

/**
 * Build scrubbed intent signals for an ask request when no response headers
 * were produced (e.g. `config.ask` returned `null` or threw).
 */
export function buildAskIntent(query: string, param: string): Record<string, unknown> {
  const scrubbed = scrubQueryText(query)
  return {
    tool: 'ask',
    ...(scrubbed !== null ? { query: scrubbed, query_param: param } : {}),
  }
}

/**
 * Read any internal `x-rebilder-intent-*` headers stamped by the ask handler,
 * strip them from the wire response, and merge them with scrubbed query signals.
 */
export function readAndStripAskIntent(
  response: Response,
  query: string,
  param: string,
): Record<string, unknown> {
  const responseIntent = readIntentSignalHeaders(response.headers)
  try {
    stripIntentSignalHeaders(response.headers)
  } catch {
    /* immutable headers — response serves unchanged */
  }
  // The same hosted hook serves direct questions and opt-in site search.
  // Only the gateway knows which route actually matched this request.
  if (param !== 'ask' && responseIntent['tool'] === 'http.ask') {
    responseIntent['tool'] = 'http.search_ask'
    if (responseIntent['query'] !== undefined) responseIntent['query_param'] = param
  }
  return {
    ...buildAskIntent(query, param),
    ...responseIntent,
  }
}
