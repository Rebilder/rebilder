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

/**
 * Discovery `askPath` advertised via `Link: <path>; rel="service-desc"; type="application/json"`
 * on negotiated markdown responses when either `config.ask` or `config.askPath`
 * is configured. Returns `undefined` when neither is set so existing responses
 * stay byte-for-byte unchanged.
 */
export function discoveryAskPath(config: GatewayConfig): string | undefined {
  if (config.ask === undefined && config.askPath === undefined) return undefined
  return resolveAskPath(config.askPath)
}

/** True when `req` targets the configured `askPath` via GET or POST. */
export function isAskRequest(req: Request, url: URL, config: GatewayConfig): boolean {
  if (config.ask === undefined) return false
  if (req.method !== 'GET' && req.method !== 'POST') return false
  return normalizePathname(url.pathname) === resolveAskPath(config.askPath).toLowerCase()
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

/** Read a request body stream with a strict byte ceiling; returns null on overflow or absence. */
async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  const contentLength = Number(req.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await req.body?.cancel().catch(() => {})
    return null
  }
  const reader = req.body?.getReader()
  if (reader === undefined) return null
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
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
  return new TextDecoder().decode(bytes)
}

/**
 * Extract the ask query from a GET (`?q=` / `?query=`) or POST (JSON `{ query }`
 * or `{ q }`, falling back to URL params) request without consuming `req`'s body.
 * Never throws; returns `''` when no query is present or the body is invalid.
 */
export async function extractAskQuery(req: Request, url: URL): Promise<string> {
  if (req.method === 'POST' && req.body !== null) {
    try {
      const text = await readBoundedText(req.clone(), MAX_ASK_BODY_BYTES)
      if (text !== null && text.trim() !== '') {
        const parsed: unknown = JSON.parse(text)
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
