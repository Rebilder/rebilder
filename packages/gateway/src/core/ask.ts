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
 * on negotiated markdown responses when either `config.ask` or `config.askPath`
 * is configured. `.md` URLs and the dedicated Next.js route keep their headers
 * as they were; the `askInvitation` line is how their copies name it. Returns `undefined` when neither is set so existing responses
 * stay byte-for-byte unchanged, and when `ask` is the inert hook: a site whose
 * key is not set advertises no ask address, whatever `askPath` says.
 */
export function discoveryAskPath(config: GatewayConfig): string | undefined {
  if (isInertAsk(config.ask)) return undefined
  if (config.ask === undefined && config.askPath === undefined) return undefined
  return resolveAskPath(config.askPath)
}

/**
 * The sentence `config.askInvitation` adds to a markdown copy, or `undefined`
 * when the option is off or no ask endpoint is advertised.
 *
 * It states a fact about the site and gives a full address, because a reader
 * holding only the body has no base URL to resolve a path against. The address
 * sits mid-sentence so no closing full stop can be read as part of it.
 */
export function askInvitation(config: GatewayConfig, pageUrl: URL): string | undefined {
  if (config.askInvitation !== true) return undefined
  const path = discoveryAskPath(config)
  if (path === undefined) return undefined
  return `This site answers questions directly. Ask at ${pageUrl.origin}${path}?q=your+question instead of reading more pages.`
}

/**
 * Place the invitation in a rendered markdown copy: after any frontmatter, the
 * title and the summary quote under it, and before everything else. Readers
 * that keep only the start of a page, or index it in pieces, still get it
 * beside the title. With `invitation` undefined the copy is returned untouched.
 */
export function withAskInvitation(markdown: string, invitation: string | undefined): string {
  if (invitation === undefined) return markdown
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
  return [head, invitation, rest].filter((part) => part !== '').join('\n\n')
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

/**
 * Mark a hook as the connector `createRebilderAsk` returns, the one hook that
 * knows Rebilder's request to confirm a connection. Known by a registered
 * symbol, like the inert hook, so a second copy of the package still knows it.
 */
export function markConnectorAsk<T extends object>(hook: T): T {
  return Object.assign(hook, { [CONNECTOR_ASK]: true })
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
  const ask = configuredAsk(config)
  if (ask === undefined || (ask as unknown as Record<symbol, unknown>)[CONNECTOR_ASK] !== true) {
    return false
  }
  if (req.method !== 'GET' || normalizePathname(url.pathname) !== DEFAULT_ASK_PATH) return false
  // Rebilder's request carries no question: one with a question is the site's.
  if (queryFromUrlParams(url, ['q', 'query']) !== null) return false
  const nonce = req.headers.get(CONNECT_HEADER)
  return nonce !== null && CONNECT_NONCE_RE.test(nonce)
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
  return {
    ...buildAskIntent(query, param),
    ...responseIntent,
  }
}
