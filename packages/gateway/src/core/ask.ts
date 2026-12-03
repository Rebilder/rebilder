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
