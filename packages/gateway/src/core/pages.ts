/**
 * `config.pages`: a markdown copy of every page, with no source to write.
 *
 * When an agent asks for markdown at a URL no source answers, the gateway
 * reads the page the site already serves, converts it (core/page), and serves
 * the copy. The copy is made from the page a person gets, so the two cannot
 * disagree, and a page the site adds tomorrow has a copy tomorrow.
 *
 * WHERE THE PAGE IS READ FROM, and why that is a security decision. Reading a
 * page means making a request, and the address of a request comes from the
 * `Host` header, which the client writes. A server that fetches whatever host
 * a client names can be pointed at machines only the server can reach. So the
 * gateway reads a page only from an address it has a reason to trust, in this
 * order:
 *
 *   1. `pages.fetch`, the site's own function, which decides where a read goes;
 *   2. the adapter's own way in: the downstream handler, in process;
 *   3. `pages.origin`, which the site's owner wrote;
 *   4. the server's own address, as the adapter observed it (never as a client
 *      described it);
 *   5. the request's host, when it is one of the domains Vercel names as this
 *      project's own.
 *
 * With none of those the option does nothing and the request passes through,
 * exactly as before the option existed. The path and query of the page are
 * set on that address and never resolved against it, so a path that starts
 * `//other.example` stays a path.
 *
 * A READ OF THE SERVER'S OWN ADDRESS (4) arrives from the server itself, and an
 * application may treat such a request as more trusted than a visitor's. So
 * that read is made the way a reverse proxy in front of the server would make
 * it: it names the site it is for (`x-forwarded-host`, `x-forwarded-proto`) and
 * passes on the headers that say who asked (`x-forwarded-for` and its
 * relatives), unchanged. It never follows a redirect, because the host in one
 * can come from the forwarded host, which the client chose.
 *
 * THE READ IS ANONYMOUS. It carries no cookie and no authorization, so the
 * copy is the page a signed-out visitor gets.
 *
 * ONLY A COPY THAT IS THE SAME FOR EVERYONE IS KEPT. A read sent over the
 * network to the site's address says nothing about who asked, so its copy is
 * kept for a few minutes and shared. Two kinds of read do say who asked: the
 * in-process read of an adapter that renders the visitor's own request, and
 * the read of the server's own address, which passes on the visitor's IP. A
 * copy made from either is served to that reader and never kept. Nor is a
 * copy of a response the site marked `private` or `no-store`, sent with a
 * cookie, or varied on everything.
 *
 * IT CANNOT LOOP. The read asks for HTML, names no agent, and carries
 * `x-rebilder-page-read`. No copy is ever made for a request with that header.
 * The header's value is a token this process made up: a read that comes back
 * to the process that sent it passes straight through without an event, and
 * any other request with the header is handled, and recorded, like any other.
 *
 * NOTHING HERE THROWS. A page that is slow, missing, not HTML, too large or
 * too thin gives no copy, and the caller serves the site's own response.
 */

import type { DocumentSource } from '@rebilder/render-md'
import { htmlToDocument } from './page'
import type { GatewayConfig, GatewayPages } from './types'

/** Marks the gateway's own read of a page. A request carrying it passes through. */
export const PAGE_READ_HEADER = 'x-rebilder-page-read'

const PAGE_READ_USER_AGENT = 'rebilder-gateway (page copy)'
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_CACHE_SECONDS = 300
/** A refusal the site may lift at any moment is remembered only this long. */
const SHORT_CACHE_MS = 30_000
const MAX_CACHE_ENTRIES = 256
/** Characters of copy kept in all, and in one entry. A larger copy is not kept. */
const MAX_CACHE_CHARS = 8_000_000
const MAX_ENTRY_CHARS = 500_000
const MAX_PAGE_BYTES = 3_000_000
const MAX_REDIRECTS = 2
/**
 * Where a request handed to `pages.fetch` is addressed when the site set no
 * `pages.origin`. `.invalid` never resolves, so a function that sends the
 * request over the network reads nothing rather than a host a client named.
 */
const PLACEHOLDER_ORIGIN = 'https://page.invalid'

/** Path prefixes that are never pages. */
const NOT_PAGES = ['/api/', '/_next/', '/_nuxt/', '/.well-known/', '/cdn-cgi/']
/** Extensions a page URL can carry. Anything else with a dot is a file. */
const PAGE_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm', 'php', 'asp', 'aspx', 'jsp'])

/**
 * Headers that say who a request is from. A read of the server's own address
 * passes them on, so the application sees the visitor and not itself.
 */
const CLIENT_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'x-client-ip',
  'fly-client-ip',
  'fastly-client-ip',
]

/**
 * Produces a page's HTML. Called with an anonymous GET for the page's URL;
 * returns the response, or null when this reader cannot produce it.
 */
export type PageReader = (request: Request) => Response | null | Promise<Response | null>

/** What an adapter knows that the core cannot: see the file header. */
export interface PageRuntime {
  /** The adapter's own way to produce the page, without choosing an address. */
  read?: PageReader
  /**
   * True when `read` answers with what the site renders for the visitor's own
   * request, not for the anonymous one it is handed. Such a copy is for that
   * visitor alone: it is never kept and never shared.
   */
  visitor?: boolean
  /**
   * The server's own address (`http://127.0.0.1:3000`), as the adapter
   * observed it. Never derived from a request header.
   */
  origin?: string
}

export type PageOutcome =
  | { kind: 'copy'; document: DocumentSource; noindex: boolean; privateNoStore: boolean }
  /** The site answered the read with a 404 or 410. */
  | { kind: 'missing'; status: 404 | 410; privateNoStore: boolean }
  | { kind: 'none' }

const NONE: PageOutcome = { kind: 'none' }

interface PageState {
  entries: Map<string, { expires: number; outcome: PageOutcome; size: number }>
  pending: Map<string, Promise<PageOutcome>>
  /** Characters of copy held in `entries`. */
  size: number
}

/** One cache per `pages` object, or per config when the option is `true`. */
const STATES = new WeakMap<object, PageState>()

/** The option, normalised. Null when the site has not turned it on. */
export function pagesOptions(config: GatewayConfig): GatewayPages | null {
  const { pages } = config
  if (pages === true) return {}
  return typeof pages === 'object' && pages !== null ? pages : null
}

let readToken: string | undefined

/** The value of the header on this process's reads. Made on first use. */
function pageReadToken(): string {
  if (readToken === undefined) {
    const bytes = new Uint8Array(16)
    try {
      globalThis.crypto.getRandomValues(bytes)
    } catch {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
    }
    readToken = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }
  return readToken
}

/** True for a request that says it is a gateway's read of a page. */
export function isPageRead(request: Request): boolean {
  return request.headers.has(PAGE_READ_HEADER)
}

/** True for a read this process sent: the header carries its own token. */
export function isOwnPageRead(request: Request): boolean {
  return readToken !== undefined && request.headers.get(PAGE_READ_HEADER) === readToken
}

function isPagePath(url: URL): boolean {
  const { pathname } = url
  // `//host/x` and `/\\host/x` name another host to anything that resolves them.
  if (pathname.startsWith('//') || pathname.includes('\\')) return false
  for (const prefix of NOT_PAGES) {
    if (pathname.startsWith(prefix)) return false
  }
  const name = pathname.slice(pathname.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 || PAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

function included(options: GatewayPages, url: URL): boolean {
  if (options.include === undefined) return true
  try {
    return options.include(url) === true
  } catch {
    return false
  }
}

/**
 * The domains Vercel names as this project's own, in production and in
 * previews: its production domain, this deployment's address and its branch
 * address. Empty anywhere else, `vercel dev` on a laptop included.
 *
 * Vercel routes only a project's own domains to it, but the variables that
 * say "this is Vercel" can be copied to a server that checks nothing. So the
 * host on a request is trusted only when it is one of these names, which are
 * the site's own wherever the code runs.
 */
function platformHosts(): string[] {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env
    if (env === undefined || env['VERCEL'] !== '1') return []
    if (env['VERCEL_ENV'] !== 'production' && env['VERCEL_ENV'] !== 'preview') return []
    const hosts: string[] = []
    for (const name of ['VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL', 'VERCEL_BRANCH_URL']) {
      const host = (env[name] ?? '').trim().toLowerCase()
      if (/^[a-z0-9.-]{1,253}$/.test(host)) hosts.push(host)
    }
    return hosts
  } catch {
    return []
  }
}

/** `example.com` and `www.example.com` are one site; nothing else is. */
function sameSite(a: string, b: string): boolean {
  const bare = (host: string): string => (host.startsWith('www.') ? host.slice(4) : host)
  return bare(a.toLowerCase()) === bare(b.toLowerCase())
}

/** The address of `page`'s host, when the platform says the host is the site's. */
function vouchedOrigin(page: URL): string | null {
  if (page.port !== '') return null
  const host = page.hostname.toLowerCase()
  return platformHosts().some((known) => sameSite(known, host)) ? `https://${host}` : null
}

function httpOrigin(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

interface ReadFrom {
  origin: string
  /** The server's own address: read as a reverse proxy would, without redirects. */
  own: boolean
}

/** The address to read `page` from, or null when none can be trusted. */
function readFrom(
  page: URL,
  options: GatewayPages,
  runtime: PageRuntime | undefined,
): ReadFrom | null {
  // The site's own `fetch` decides where a request goes. The request it is
  // handed is addressed to the origin the site wrote, never to the host a
  // client named: a function that passes it to the network would follow it.
  if (options.fetch !== undefined) {
    return { origin: httpOrigin(options.origin) ?? PLACEHOLDER_ORIGIN, own: false }
  }
  if (options.origin !== undefined) {
    const origin = httpOrigin(options.origin)
    return origin === null ? null : { origin, own: false }
  }
  const observed = httpOrigin(runtime?.origin)
  if (observed !== null) return { origin: observed, own: true }
  const vouched = vouchedOrigin(page)
  return vouched === null ? null : { origin: vouched, own: false }
}

/**
 * `page`'s path and query at `origin`. The two are set on the address, not
 * resolved against it: resolving `//other.example/x` would change the host.
 */
function pageAt(origin: string, page: URL): URL | null {
  try {
    const target = new URL(origin)
    const { host } = target
    target.pathname = page.pathname
    target.search = page.search
    target.hash = ''
    return target.host === host ? target : null
  } catch {
    return null
  }
}

/**
 * True when the option is on and neither the config nor the platform says
 * where to read from. The adapters that read the page themselves do not need
 * an address, so this is a note for a diagnostic and never an error.
 */
export function pagesNeedOrigin(config: GatewayConfig): boolean {
  const options = pagesOptions(config)
  if (options === null) return false
  if (options.fetch !== undefined || httpOrigin(options.origin) !== null) return false
  return platformHosts().length === 0
}

function discard(response: Response | null): void {
  response?.body?.cancel().catch(() => {})
}

/** The body as text, or null when it is larger than the cap. */
async function readText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_PAGE_BYTES) {
    discard(response)
    return null
  }
  const body = response.body
  if (body === null) return ''
  const charset = /charset=["']?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1]
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(charset ?? 'utf-8')
  } catch {
    decoder = new TextDecoder('utf-8')
  }
  const reader = body.getReader()
  let text = ''
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_PAGE_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/**
 * The anonymous GET for a page. `behalf` is set only for a read of the
 * server's own address: the page it is for and the request that asked.
 */
function pageRequest(
  url: string,
  signal: AbortSignal,
  behalf?: { page: URL; request: Request },
): Request {
  const headers = new Headers({
    accept: 'text/html,application/xhtml+xml',
    'user-agent': PAGE_READ_USER_AGENT,
    [PAGE_READ_HEADER]: pageReadToken(),
  })
  if (behalf !== undefined) {
    headers.set('x-forwarded-host', behalf.page.host)
    headers.set('x-forwarded-proto', behalf.page.protocol.replace(':', ''))
    for (const name of CLIENT_HEADERS) {
      const value = behalf.request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
  }
  return new Request(url, { method: 'GET', headers, redirect: 'manual', signal })
}

async function fetchPage(
  page: URL,
  from: ReadFrom,
  request: Request,
  options: GatewayPages,
  signal: AbortSignal,
): Promise<Response | null> {
  const send = options.fetch ?? ((outgoing: Request) => fetch(outgoing))
  const first = pageAt(from.origin, page)
  if (first === null) return null
  let target = first
  for (let hop = 0; ; hop += 1) {
    const response = await send(
      pageRequest(target.href, signal, from.own ? { page, request } : undefined),
    )
    if (response.status < 300 || response.status >= 400) return response
    // A redirect to the same path on the same site (http to https, the bare
    // domain to `www`) is the same page: follow it. Any other redirect is the
    // site sending the reader somewhere else, which is the reader's to follow.
    const location = response.headers.get('location')
    discard(response)
    if (from.own || location === null || hop >= MAX_REDIRECTS) return null
    let next: URL
    try {
      next = new URL(location, target)
    } catch {
      return null
    }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') return null
    if (next.pathname !== target.pathname || next.search !== target.search) return null
    if (next.port !== '' && next.port !== target.port) return null
    if (!sameSite(next.hostname, target.hostname)) return null
    target = next
  }
}

interface ReadResult {
  outcome: PageOutcome
  /** How long the outcome may be reused. */
  keep: 'full' | 'short' | 'no'
}

/**
 * True when the site says a response is for one reader: `private` or
 * `no-store`, a cookie being set, or `Vary: *`. How fresh a copy is stays
 * `cacheSeconds`' business; this is only about who it may be shown to.
 */
function forOneReader(response: Response): boolean {
  const cache = (response.headers.get('cache-control') ?? '').toLowerCase()
  if (/(?:^|[\s,])(?:private|no-store)(?:$|[\s,=])/.test(cache)) return true
  if (response.headers.has('set-cookie')) return true
  return (response.headers.get('vary') ?? '').split(',').some((name) => name.trim() === '*')
}

async function readPage(
  page: URL,
  request: Request,
  options: GatewayPages,
  runtime: PageRuntime | undefined,
  signal: AbortSignal,
): Promise<ReadResult> {
  let response: Response | null = null
  // False once the read has said who asked: its copy is for that reader only.
  let shared = true
  if (options.fetch === undefined && runtime?.read !== undefined) {
    response = await runtime.read(pageRequest(page.href, signal))
    if (response !== null && runtime.visitor === true) shared = false
  }
  if (response === null) {
    const from = readFrom(page, options, runtime)
    if (from === null) return { outcome: NONE, keep: 'no' }
    if (from.own) shared = false
    response = await fetchPage(page, from, request, options, signal)
  }
  const kept = (outcome: PageOutcome, keep: ReadResult['keep']): ReadResult => ({
    outcome,
    keep: shared ? keep : 'no',
  })
  if (response === null) return kept(NONE, 'short')
  if (forOneReader(response)) shared = false

  if (response.status === 404 || response.status === 410) {
    discard(response)
    return kept({ kind: 'missing', status: response.status, privateNoStore: !shared }, 'full')
  }
  if (response.status !== 200) {
    discard(response)
    return kept(NONE, 'short')
  }
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!type.startsWith('text/html') && !type.startsWith('application/xhtml+xml')) {
    discard(response)
    return kept(NONE, 'full')
  }
  const html = await readText(response)
  if (html === null) return kept(NONE, 'full')
  const copy = htmlToDocument(html, page)
  if (copy === null) return kept(NONE, 'full')
  const robots = (response.headers.get('x-robots-tag') ?? '').toLowerCase()
  return kept(
    {
      kind: 'copy',
      document: copy.document,
      noindex: copy.noindex || /\bnoindex\b|\bnone\b/.test(robots),
      privateNoStore: !shared,
    },
    'full',
  )
}

function atLeastZero(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Roughly how many characters an outcome holds in memory. */
function sizeOf(outcome: PageOutcome): number {
  if (outcome.kind !== 'copy') return 64
  const { document } = outcome
  let size = 512 + document.title.length + (document.summary?.length ?? 0)
  for (const section of document.sections ?? []) {
    size += 64 + (section.heading?.length ?? 0) + section.body.length
  }
  return size
}

/** Keep an outcome, within the count and size the cache may hold. */
function remember(state: PageState, key: string, outcome: PageOutcome, keepMs: number): void {
  const size = sizeOf(outcome)
  if (size > MAX_ENTRY_CHARS) return
  const now = Date.now()
  const drop = (name: string, held: number): void => {
    state.entries.delete(name)
    state.size -= held
  }
  const previous = state.entries.get(key)
  if (previous !== undefined) drop(key, previous.size)
  const full = (): boolean =>
    state.entries.size >= MAX_CACHE_ENTRIES || state.size + size > MAX_CACHE_CHARS
  // Out of room: what has expired goes first, then the oldest.
  if (full()) {
    for (const [name, entry] of state.entries) {
      if (entry.expires <= now) drop(name, entry.size)
    }
  }
  while (full()) {
    const oldest = state.entries.entries().next()
    if (oldest.done === true) break
    drop(oldest.value[0], oldest.value[1].size)
  }
  state.entries.set(key, { expires: now + keepMs, outcome, size })
  state.size += size
}

/**
 * The copy for `page`, read from the site and converted, or the reason there
 * is none. Never throws and never waits longer than `pages.timeoutMs`.
 */
export async function resolvePage(
  page: URL,
  request: Request,
  config: GatewayConfig,
  runtime?: PageRuntime,
): Promise<PageOutcome> {
  const options = pagesOptions(config)
  if (options === null) return NONE
  if (request.method !== 'GET' && request.method !== 'HEAD') return NONE
  if (isPageRead(request)) return NONE
  if (page.protocol !== 'https:' && page.protocol !== 'http:') return NONE
  if (!isPagePath(page) || !included(options, page)) return NONE

  const owner: object =
    typeof config.pages === 'object' && config.pages !== null ? config.pages : config
  let state = STATES.get(owner)
  if (state === undefined) {
    state = { entries: new Map(), pending: new Map(), size: 0 }
    STATES.set(owner, state)
  }
  // The host is part of the key, always: links in a copy carry the host it was
  // asked for on, so a copy made for one host is never served on another.
  const key = `${page.host} ${page.pathname}${page.search}`
  const now = Date.now()
  const cached = state.entries.get(key)
  if (cached !== undefined) {
    if (cached.expires > now) return cached.outcome
    state.entries.delete(key)
    state.size -= cached.size
  }
  // Readers that arrive together share one read, but only where a read never
  // says who asked. Elsewhere each reader's copy is made from their own.
  const saysWhoAsked =
    options.fetch === undefined &&
    ((runtime?.read !== undefined && runtime.visitor === true) ||
      (options.origin === undefined && httpOrigin(runtime?.origin) !== null))
  let share = !saysWhoAsked
  const timeoutMs = atLeastZero(options.timeoutMs, DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS
  const deadline = now + timeoutMs
  if (share) {
    const pending = state.pending.get(key)
    if (pending !== undefined) {
      const outcome = await pending
      if (outcome.kind === 'none' || !outcome.privateNoStore) return outcome
      // The headers made the result private. Read independently within the
      // original time budget, without making other callers wait for this read.
      share = false
    }
  }

  const remaining = deadline - Date.now()
  if (remaining <= 0) return NONE
  const cacheMs = atLeastZero(options.cacheSeconds, DEFAULT_CACHE_SECONDS) * 1000
  const held = state
  const work = (async (): Promise<PageOutcome> => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        readPage(page, request, options, runtime, abort.signal),
        new Promise<ReadResult>((resolve) => {
          timer = setTimeout(() => {
            abort.abort()
            resolve({ outcome: NONE, keep: 'no' })
          }, remaining)
        }),
      ])
      const keepMs =
        result.keep === 'full'
          ? cacheMs
          : result.keep === 'short'
            ? Math.min(cacheMs, SHORT_CACHE_MS)
            : 0
      if (keepMs > 0) remember(held, key, result.outcome, keepMs)
      return result.outcome
    } catch {
      return NONE
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (share) held.pending.delete(key)
    }
  })()
  if (share) held.pending.set(key, work)
  return work
}
