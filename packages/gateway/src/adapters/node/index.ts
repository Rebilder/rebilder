/**
 * Node HTTP adapter for @rebilder/gateway — Express/Fastify-compatible
 * middleware. Import from '@rebilder/gateway/node'. (ROADMAP Phase 1 P1 —
 * "Express/Fastify + Cloudflare Worker adapters".)
 *
 * Deliberately imports NOTHING from express, fastify, or even node:http: the
 * types below are structural descriptions of what every Node HTTP framework
 * hands its middleware (`IncomingMessage`/`ServerResponse` and their framework
 * subclasses satisfy them), so the adapter adds zero dependency weight — the
 * gateway's zero-external-deps invariant holds (README § Dependency policy).
 *
 * Express — the 1-line integration:
 *
 * ```ts
 * import express from 'express'
 * import { createGatewayMiddleware } from '@rebilder/gateway/node'
 * import { gatewayConfig } from './gateway-config'
 *
 * const app = express()
 * app.use(createGatewayMiddleware(gatewayConfig)) // before your routes
 * ```
 *
 * Fastify — via its middleware compat layer, or a 3-line hook wrapper (no
 * fastify import here; see README § Node adapter for both in full):
 *
 * ```ts
 * const gateway = createGatewayMiddleware(gatewayConfig)
 * fastify.addHook('onRequest', (req, reply, done) => {
 *   gateway(req.raw, reply.raw, done)
 * })
 * ```
 *
 * Failure containment: any error — a malformed Host header, a broken res —
 * calls `next()` so the merchant's own pipeline serves the request. The
 * gateway must never crash or blank a merchant's server (core `handleRequest`
 * already contains source/render errors as pass-throughs).
 *
 * The markdown body is buffered (`await response.text()`) before writing —
 * fine by construction: rendered markdown is capped at `maxBytes`
 * (default 5KB, ROADMAP exit criterion "< 5KB"), so there is nothing to
 * stream.
 */

import { isAskRoute, isMcpRoute, MAX_ASK_BODY_BYTES } from '../../core/ask'
import { handleRequest } from '../../core/handle'
import { applyNegotiationHeaders } from '../../core/negotiation'
import type { GatewayConfig } from '../../core/types'

/**
 * Structural subset of `http.IncomingMessage` as extended by Express/Fastify.
 * Only what the adapter reads — any real Node request object satisfies it.
 */
export interface NodeRequestLike {
  /** Path + query as Node received it (Express may rewrite this on mounted routers). */
  url?: string
  /** Express: the original, unrewritten URL. Preferred over `url` when present. */
  originalUrl?: string
  method?: string
  /** Node header shape: lowercased names; repeated headers arrive as arrays. */
  headers: Record<string, string | string[] | undefined>
  /** Express: 'http' | 'https' (respects app trust-proxy settings). */
  protocol?: string
  /**
   * TLS sockets expose `encrypted: true`; plain sockets omit it.
   * `localAddress` and `localPort` are where this server took the connection.
   */
  socket?: { encrypted?: boolean; localAddress?: string; localPort?: number }
  /**
   * Express body parsers: the body they already read (an object, a string or
   * a Buffer). Read only for a question posted to the ask path, and only when
   * the request stream has already been read to its end.
   */
  body?: unknown
  /** Node streams: true once the body has been read to its end. */
  readableEnded?: boolean
  /** Node streams: how the ask path's posted body is read when nothing has read it yet. */
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
  resume?(): unknown
}

/** Structural subset of `http.ServerResponse` the adapter writes to. */
export interface NodeResponseLike {
  statusCode: number
  getHeader?(name: string): string | string[] | number | undefined
  setHeader(name: string, value: string | string[]): unknown
  end(body?: string): unknown
}

/** Connect/Express-style continuation. Called exactly once on pass-through or error. */
export type NodeNextFunction = () => void

export type NodeGatewayMiddleware = (
  req: NodeRequestLike,
  res: NodeResponseLike,
  next: NodeNextFunction,
) => void

export interface ToWebRequestOptions {
  /**
   * Host used when the request carries no Host header (an HTTP/1.0 client or
   * a synthetic request). Default: 'localhost'. Real traffic always has one.
   */
  fallbackHost?: string
  /**
   * Whether to honour `x-forwarded-proto` from a trusted reverse proxy.
   * Default: `false` (ignore `x-forwarded-proto` so clients cannot spoof scheme).
   */
  trustProxy?: boolean
}

function parseAllowedProtocol(value: string | undefined): 'http' | 'https' | undefined {
  if (value === undefined) return undefined
  const lower = value.trim().toLowerCase()
  if (lower === 'http' || lower === 'https') return lower
  return undefined
}

/**
 * First value of a possibly-repeated Node header, e.g. for `x-forwarded-proto`
 * where proxy chains produce `'https, http'` or `['https', 'http']` — the
 * FIRST entry is the client-facing protocol.
 */
function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined) return undefined
  const first = raw.split(',')[0]?.trim()
  return first !== undefined && first !== '' ? first : undefined
}

/**
 * Build a web-standard `Request` from a Node request object.
 *
 * - URL: `originalUrl` preferred over `url` (Express rewrites `url` under
 *   mounted routers; sources must see the real path), host from the Host
 *   header, protocol from `x-forwarded-proto` (only when `trustProxy: true`) →
 *   `req.protocol` → `socket.encrypted`. Leading duplicate slashes on `path`
 *   are rejected and the resolved URL's origin is asserted against
 *   `${protocol}://${host}` so path/host smuggling cannot redirect origin.
 * - Headers: every defined Node header is appended; repeated (array) headers
 *   are appended per value, which the Headers class combines per the HTTP
 *   spec — classification sees the same header text either way.
 * - Body: only the `body` passed in, and never on GET or HEAD. Pages are
 *   negotiated from the URL and headers alone; the middleware reads a body
 *   only for a question posted to the ask path, at most `MAX_ASK_BODY_BYTES`
 *   and one byte more, and passes it here. With a body, `content-length` and
 *   `transfer-encoding` are left off, because they describe the bytes on the
 *   wire, not the body given.
 *
 * Exported for reuse — anything that wants core `handleRequest` semantics
 * against a Node request (custom servers, other frameworks' raw req) can
 * build the Request the same way the middleware does.
 */
export function toWebRequest(
  nodeReq: NodeRequestLike,
  options: ToWebRequestOptions = {},
  body?: string | Uint8Array,
): Request {
  const host = firstHeaderValue(nodeReq.headers['host']) ?? options.fallbackHost ?? 'localhost'

  let protocol: 'http' | 'https'
  const rawForwardedProto =
    options.trustProxy === true ? firstHeaderValue(nodeReq.headers['x-forwarded-proto']) : undefined
  if (rawForwardedProto !== undefined) {
    const parsed = parseAllowedProtocol(rawForwardedProto)
    if (parsed === undefined) {
      throw new TypeError(`Unsupported x-forwarded-proto: ${rawForwardedProto}`)
    }
    protocol = parsed
  } else if (nodeReq.protocol !== undefined) {
    const parsed = parseAllowedProtocol(nodeReq.protocol)
    if (parsed === undefined) {
      throw new TypeError(`Unsupported request protocol: ${nodeReq.protocol}`)
    }
    protocol = parsed
  } else {
    protocol = nodeReq.socket?.encrypted === true ? 'https' : 'http'
  }

  // Validate `${protocol}://${host}` has no embedded credentials, path, query, or fragment.
  const baseUrl = new URL(`${protocol}://${host}`)
  if (
    baseUrl.protocol !== `${protocol}:` ||
    baseUrl.username !== '' ||
    baseUrl.password !== '' ||
    baseUrl.pathname !== '/' ||
    baseUrl.search !== '' ||
    baseUrl.hash !== ''
  ) {
    throw new TypeError('Malformed Host header')
  }

  const path = nodeReq.originalUrl ?? nodeReq.url ?? '/'
  if (!path.startsWith('/') || /^\/[\/\\]/.test(path)) {
    throw new TypeError('Malformed request path')
  }

  const resolved = new URL(path, baseUrl.origin)
  if (resolved.origin !== baseUrl.origin) {
    throw new TypeError('Resolved request origin mismatch')
  }

  const headers = new Headers()
  for (const [name, value] of Object.entries(nodeReq.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry)
    } else {
      headers.append(name, value)
    }
  }

  const method = nodeReq.method ?? 'GET'
  const upper = method.toUpperCase()
  if (body === undefined || upper === 'GET' || upper === 'HEAD') {
    return new Request(resolved, { method, headers })
  }
  headers.delete('content-length')
  headers.delete('transfer-encoding')
  return new Request(resolved, {
    method,
    headers,
    body: typeof body === 'string' ? body : new Uint8Array(body),
  })
}

const encoder = new TextEncoder()

/**
 * The body of a question posted to the ask path, at most `maxBytes` of it, or
 * null when there is none to read.
 *
 * - Nothing has read the stream yet (Fastify's `req.raw`, Express with no
 *   body parser in front): read it here, up to `maxBytes`. Past that, the rest
 *   is dropped and the first `maxBytes` are returned, so the gateway can tell
 *   the asker the question is too long.
 * - A body parser read it first (`express.json()`, `express.text()`,
 *   `express.raw()`): use what it left on `req.body`. When
 *   `express.urlencoded()` took apart JSON sent as a form, put it back
 *   together (`formSplitJson`).
 *
 * Never throws and never leaves the request hanging: an error or a closed
 * connection gives null.
 */
function readAskBody(
  nodeReq: NodeRequestLike,
  maxBytes: number,
): Promise<string | Uint8Array | null> {
  const stream = nodeReq
  if (typeof stream.on !== 'function' || stream.readableEnded === true) {
    return Promise.resolve(parsedBody(nodeReq.body, maxBytes, isFormEncoded(nodeReq)))
  }
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let settled = false
    const finish = (value: Uint8Array | null): void => {
      if (settled) return
      settled = true
      stream.removeListener?.('data', onData)
      stream.removeListener?.('end', onEnd)
      stream.removeListener?.('error', onFail)
      stream.removeListener?.('close', onFail)
      resolve(value)
    }
    const onData = (chunk: unknown): void => {
      const bytes =
        typeof chunk === 'string'
          ? encoder.encode(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : null
      if (bytes === null || bytes.byteLength === 0) return
      const room = maxBytes - size
      chunks.push(bytes.byteLength > room ? bytes.subarray(0, room) : bytes)
      size += Math.min(room, bytes.byteLength)
      if (size >= maxBytes) {
        finish(concat(chunks, size))
        // Let the rest flow past unread, as Node does for a body nobody reads.
        stream.resume?.()
      }
    }
    const onEnd = (): void => finish(concat(chunks, size))
    const onFail = (): void => finish(null)
    stream.on?.('data', onData)
    stream.on?.('end', onEnd)
    stream.on?.('error', onFail)
    stream.on?.('close', onFail)
  })
}

function isFormEncoded(nodeReq: NodeRequestLike): boolean {
  const raw = nodeReq.headers['content-type']
  const type = Array.isArray(raw) ? raw[0] : raw
  return (
    typeof type === 'string' &&
    type.split(';')[0]!.trim().toLowerCase() === 'application/x-www-form-urlencoded'
  )
}

/**
 * The JSON a form parser took apart. `curl -d '{"query":"..."}'` sends JSON
 * marked as a form, and `express.urlencoded()` turns it into
 * `{ '{"query":"..."}': '' }`, splitting it again at any `&` or `=` inside.
 * Joining the pairs back gives the JSON that was sent, except that the parser
 * has already turned each `+` into a space and decoded each `%xx` (`qs`
 * leaves a piece that also holds a stray `%` as it was), and an `=` at the end
 * of a piece is gone. `qs` (`extended: true`) also drops a piece
 * with no name before its `=`, one named `__proto__`, and, unless
 * `allowPrototypes` is on, one named after an `Object` method such as
 * `toString`. Null when the pairs do not make a JSON object, such as an
 * ordinary form's `{ query: '...' }`.
 *
 * Also null when the order of the pieces is lost. A piece the text holds more
 * than once comes back once, as an array, where it first appeared, and a piece
 * that is a whole number is listed before all the others. Joined back, either
 * could put the question's words in another order, so the hook gets no
 * question rather than a different one.
 */
function formSplitJson(body: object): string | null {
  const parts: string[] = []
  for (const [name, value] of Object.entries(body)) {
    if (typeof value !== 'string') return null
    parts.push(value === '' ? name : `${name}=${value}`)
  }
  const text = parts.join('&')
  if (!text.trimStart().startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? text : null
  } catch {
    return null
  }
}

function parsedBody(
  body: unknown,
  maxBytes: number,
  formEncoded: boolean,
): string | Uint8Array | null {
  if (body === undefined || body === null) return null
  if (body instanceof Uint8Array) return body.subarray(0, maxBytes)
  let text: string
  if (typeof body === 'string') {
    text = body
  } else if (typeof body === 'object') {
    try {
      text = (formEncoded ? formSplitJson(body) : null) ?? JSON.stringify(body)
    } catch {
      return null
    }
  } else {
    return null
  }
  const bytes = encoder.encode(text)
  return bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : text
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const all = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.byteLength
  }
  return all
}

/**
 * This server's own address, for `config.pages` to read a page from, or
 * undefined when there is no safe one.
 *
 * Taken from the socket, so it is where the connection really arrived and not
 * what a header says. Only a loopback address over plain HTTP counts: that is
 * a server behind a reverse proxy on the same machine, or one on a developer's
 * laptop, and a request sent back to it arrives exactly as the visitor's own
 * did. A server reached on a network address (a container, a platform that
 * terminates TLS elsewhere) sets `pages.origin` instead.
 */
function ownServerOrigin(req: NodeRequestLike): string | undefined {
  const socket = req.socket
  if (socket === undefined || socket.encrypted === true) return undefined
  const { localAddress, localPort } = socket
  if (typeof localAddress !== 'string' || typeof localPort !== 'number') return undefined
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) return undefined
  const address = localAddress.startsWith('::ffff:') ? localAddress.slice(7) : localAddress
  if (address === '::1') return `http://[::1]:${localPort}`
  const parts = address.split('.')
  const isLoopback =
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  return isLoopback ? `http://${address}:${localPort}` : undefined
}

/**
 * Build Connect-style middleware: `(req, res, next) => void`.
 *
 * - Malformed request headers or URL (`toWebRequest` throws): 400 Bad Request;
 *   `next()` is NOT called, so malformed headers cannot bypass `config.access`.
 * - Markdown path (agent + matching source): status/headers copied from the
 *   core response (`text/markdown; charset=utf-8`, `Vary: Accept`,
 *   `X-Rebilder-Path: markdown`), body buffered and written via `res.end()`.
 *   `next()` is NOT called — the gateway answered.
 * - Pass-through (`handleRequest` → null): `next()` — humans, crawlers,
 *   unmatched URLs, throwing sources; the merchant's pipeline runs untouched.
 * - A `POST` to the ask path, when `config.ask` is set: its body is read here
 *   (up to `MAX_ASK_BODY_BYTES`), or taken from `req.body` when a body parser
 *   ran first, so a question posted as JSON reaches the hook. No other request
 *   body is read. A read stream cannot be read again, so when the hook returns
 *   `null` or throws for that `POST`, `next()` hands the site's own route a
 *   body already read (see `GatewayConfig.ask`). A `POST` to a protocol route
 *   is read the same way when `config.protocols` is set, and a `POST` to
 *   `/mcp` when the connector forwards it (`GatewayConfig.mcp`).
 * - Unexpected error after request parsing: `next()` — never crash the
 *   merchant's server, never leave the request hanging.
 */
const MAX_PROTOCOL_BODY_BYTES = 64 * 1024

const PROTOCOL_POST_PATHS = new Set([
  '/.well-known/ucp/v0/checkout',
  '/ucp/v0/checkout',
  '/mcp',
  '/a2a',
])

function isProtocolPostRoute(config: GatewayConfig, method: string, url: URL): boolean {
  if (method !== 'POST') return false
  const normalized = url.pathname.toLowerCase().replace(/\/+$/, '') || '/'
  if (config.protocols !== undefined) return PROTOCOL_POST_PATHS.has(normalized)
  // Without a handler, only `/mcp`, and only while the connector forwards it.
  return isMcpRoute(config, method, url)
}

function setMergedPassthroughHeader(res: NodeResponseLike, name: string, value: string): void {
  const existing = res.getHeader?.(name)
  if (existing === undefined) {
    res.setHeader(name, value)
    return
  }
  const lower = name.toLowerCase()
  if (lower === 'vary') {
    const current = Array.isArray(existing) ? existing.join(', ') : String(existing)
    const tokens = current
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '')
    const seen = new Set(tokens.map((t) => t.toLowerCase()))
    if (seen.has('*')) return
    for (const token of value.split(',').map((t) => t.trim())) {
      if (token !== '' && !seen.has(token.toLowerCase())) {
        tokens.push(token)
        seen.add(token.toLowerCase())
      }
    }
    res.setHeader(name, tokens.join(', '))
    return
  }
  if (lower === 'link') {
    const existingList = Array.isArray(existing) ? existing : [String(existing)]
    if (!existingList.some((entry) => entry.includes(value))) {
      res.setHeader(name, [...existingList, value])
    }
    return
  }
  res.setHeader(name, value)
}

export function createGatewayMiddleware(
  config: GatewayConfig,
  options: ToWebRequestOptions = {},
): NodeGatewayMiddleware {
  return (req, res, next) => {
    let webRequest: Request
    try {
      webRequest = toWebRequest(req, options)
    } catch {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(
        JSON.stringify({
          error: 'bad_request',
          message: 'Invalid request headers or URL.',
        }),
      )
      return
    }

    let writing = false
    void (async () => {
      // A question or protocol action can be posted to the ask or protocol
      // routes. Only those request bodies are read, and only when the config
      // wires the corresponding hook, so every other body stays untouched for
      // the merchant's own routes.
      const parsedUrl = new URL(webRequest.url)
      if (webRequest.method === 'POST') {
        if (isAskRoute(config, webRequest.method, parsedUrl)) {
          const body = await readAskBody(req, MAX_ASK_BODY_BYTES + 1)
          if (body !== null) webRequest = toWebRequest(req, options, body)
        } else if (isProtocolPostRoute(config, webRequest.method, parsedUrl)) {
          const body = await readAskBody(req, MAX_PROTOCOL_BODY_BYTES + 1)
          if (body !== null) webRequest = toWebRequest(req, options, body)
        }
      }
      const origin = ownServerOrigin(req)
      const response = await handleRequest(
        webRequest,
        config,
        origin === undefined ? undefined : { pages: { origin } },
      )
      if (response === null) {
        // The HTML half of a negotiated URL has to declare the negotiation too
        // (core/negotiation.ts). Express hands us `res` before the route
        // writes to it, so the headers can be set here and the merchant's
        // handler never has to know — which is the point, because the version
        // of this that lived in the README as a rule got ignored.
        const passthrough = new Headers()
        applyNegotiationHeaders(passthrough, config, parsedUrl, webRequest)
        passthrough.forEach((value, name) => {
          setMergedPassthroughHeader(res, name, value)
        })
        next()
        return
      }
      const body = await response.text()
      writing = true
      res.statusCode = response.status
      response.headers.forEach((value, name) => {
        res.setHeader(name, value)
      })
      res.end(body)
    })().catch(() => {
      if (!writing) next()
    })
  }
}
