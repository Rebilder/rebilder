/**
 * The connector for Rebilder's answering service.
 *
 * `createRebilderAsk` returns a `config.ask` hook that forwards a question to
 * Rebilder's service and hands back the answer. The answering itself runs on
 * Rebilder's service, so no answering logic lives in this package.
 *
 * With a question the hook sends the question, the asker's `User-Agent`,
 * `Referer` and `Signature-Agent`, the asker's `Accept` header, the site's key
 * and the package name and version (`x-rebilder-ask-client`). To confirm a
 * connection it sends the nonce Rebilder sent and the site's ask path, with
 * the key and the package name and version. It never sends the asker's
 * cookies, `Authorization` header or network address, and it never throws.
 */

import { INTENT_HEADER_TOOL } from '@rebilder/events'
import {
  askBodyOverLimit,
  attachConnectorMcp,
  CONNECT_HEADER,
  CONNECT_NONCE_RE,
  DEFAULT_ASK_PATH,
  markConnectorAsk,
  markdownAddress,
  NO_ASK,
  readRequestText,
  resolveAskPath,
} from '../core/ask'
import { howToAskPage, howToAskResponse, type SiteAgentAddresses } from '../core/discovery'
import { labelMarkdownFor } from '../core/media-type'
import { askDocumentResponse, wantsAskDocument } from './document'
import { GATEWAY_VERSION } from '../version'

/** Options for `createRebilderAsk`. */
export interface RebilderAskOptions {
  /** The store's API key, the same key the event sink uses. Blank or missing: the hook answers nothing. */
  apiKey: string | undefined
  /** Rebilder's service. Default 'https://api.rebilder.com'. */
  url?: string
  /** Give up after this many milliseconds. Default 4000. */
  timeoutMs?: number
  /**
   * Questions one client may ask in a minute, Rebilder's requests to confirm
   * the connection included. Past it the hook answers `429` itself and sends
   * nothing. Counted in this process's memory, so a site on several instances
   * allows this many on each; the client's address never leaves the site.
   * Default 30. `0` turns it off.
   */
  clientLimit?: number
  /**
   * Names the client a question came from, for `clientLimit`. Return
   * `undefined` to leave a request out of the count.
   *
   * Default on Vercel and Cloudflare Workers: the one header the host's own
   * documentation says it sets to the visitor's address, a value the visitor
   * cannot choose. `x-real-ip` on Vercel and `cf-connecting-ip` on Cloudflare
   * Workers. No other header is read there, so a visitor cannot get a fresh
   * count by sending another CDN's header.
   *
   * Default on any other host, Fly.io and Netlify included: the first of
   * `cf-connecting-ip`, `true-client-ip`, `fly-client-ip` and
   * `x-nf-client-connection-ip` the request carries, else `x-real-ip` when
   * the request shows no proxy in front of the host (no `Via`, and no
   * `x-forwarded-for` address other than that one). Where the host passes on
   * a header the visitor wrote that comes earlier in this list than the
   * host's own, the visitor gets a fresh count for each value they write.
   *
   * An IPv6 address counts by its /64. A request with none of these headers
   * is not counted. A site behind a CDN in front of its host, or on any host
   * but Vercel and Cloudflare Workers, sets this to read the one header its
   * CDN or host sets, such as
   * `(req) => req.headers.get('cf-connecting-ip') ?? undefined` behind
   * Cloudflare.
   */
  clientKey?: (req: Request) => string | undefined
  /**
   * Forward `POST /mcp` to Rebilder's MCP server for this site, whose
   * `ask_business` tool answers from the same pages as `/ask`, and name the
   * address in llms.txt and on the ask page. Default `false`: `/mcp` is an
   * address on your site, and it stays yours until you turn this on, here or
   * with `config.mcp: true`. `config.mcp: false` turns it off either way.
   * Each forwarded request counts against `clientLimit` like a question.
   */
  mcp?: boolean
  /**
   * A browser gets a question form. Other readers get a short Markdown
   * guide. Default `true`. `false` answers it with `400` `missing_query`, as
   * before the page existed. Through the gateway, `config.askPage` decides
   * when it is set, and the page names the addresses the gateway names: your
   * `publicOrigin`, your `mountPath` and your MCP server. Called from a route
   * of your own, the page names the address the request came to.
   */
  askPage?: boolean
  /** Replace fetch (tests, custom runtimes). Default globalThis.fetch. */
  fetch?: typeof fetch
}

const DEFAULT_URL = 'https://api.rebilder.com'
const DEFAULT_TIMEOUT_MS = 4000
const MIN_TIMEOUT_MS = 500
const MAX_TIMEOUT_MS = 15_000
const MAX_BODY_BYTES = 1_048_576
const CLIENT = `gateway/${GATEWAY_VERSION}`
const JSON_TYPE = 'application/json; charset=utf-8'
const FORWARDED = 'ask.forwarded'
/**
 * The site's event for a forwarded MCP request, one for every request of the
 * exchange. Rebilder records the question an `ask_business` call carries, so
 * this event carries no question, and Rebilder's events ingest accepts it and
 * does not store it (as with `ask.forwarded`): a question counts once. The
 * site's own `onEvent` still sees every one.
 */
const MCP_FORWARDED = 'mcp.forwarded'
/** The largest MCP request body forwarded, as the protocol handlers read. */
const MAX_MCP_BODY_BYTES = 65_536
const MCP_ACCEPT = 'application/json, text/event-stream'
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const DEFAULT_CLIENT_LIMIT = 30
const CLIENT_WINDOW_MS = 60_000
const MAX_CLIENTS = 10_000

/**
 * The one header a host the hook recognises sets to the visitor's address,
 * where the host's own documentation says the visitor cannot choose its
 * value, or undefined on any other host. Read once, when the hook is made:
 * these do not change while a process runs.
 *
 * - Cloudflare Workers: `navigator.userAgent` is `Cloudflare-Workers`
 *   (developers.cloudflare.com/workers/runtime-apis/web-standards/).
 *   `cf-connecting-ip` holds the address that connected to Cloudflare
 *   (developers.cloudflare.com/fundamentals/reference/http-headers/), and
 *   Cloudflare halts a request that arrives with a `CF-Connecting-IP` header
 *   of its own (Error 1000, developers.cloudflare.com/support/troubleshooting/
 *   http-status-codes/cloudflare-1xxx-errors/error-1000/). Self-hosted
 *   `workerd` reports the same user agent with no Cloudflare in front, where a
 *   visitor can write that header; a site run that way sets `clientKey`. The
 *   order below would read the same header first, so it is no safer there.
 * - Vercel: `VERCEL` is `1` at build time and at runtime
 *   (vercel.com/docs/environment-variables/system-environment-variables).
 *   Vercel overwrites `x-forwarded-for` to prevent IP spoofing, and
 *   `x-real-ip` is identical to it (vercel.com/docs/headers/request-headers).
 *   A Vercel env file loaded elsewhere (`vercel env pull` writes `VERCEL="1"`
 *   when system variables are exposed) makes any host look like Vercel, and
 *   no request header can prove otherwise, because a visitor can send any of
 *   them. A site run that way unsets `VERCEL` or sets `clientKey`.
 *
 * Not listed, because their documentation does not say a value the visitor
 * sent is replaced. Fly.io: its proxy adds `fly-client-ip`, "the IP address
 * of the client from the perspective of Fly Proxy"
 * (docs.fly.io/networking/request-headers). Netlify: its documentation gives
 * functions `context.ip` and names no request header. Both use the order
 * below, and a site there sets `clientKey`.
 */
function hostClientHeader(): string | undefined {
  try {
    const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator
    if (nav?.userAgent === 'Cloudflare-Workers') return 'cf-connecting-ip'
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env
    if (env?.['VERCEL'] === '1') return 'x-real-ip'
  } catch {
    // A runtime whose globals cannot be read is an unknown host.
  }
  return undefined
}

/**
 * On any other host: headers a CDN or hosting platform sets to the visitor's
 * address, outermost first. A CDN in front of a host puts the visitor in its
 * own header, and the host's header then holds the CDN's address, which many
 * visitors share. `x-real-ip`, the last, is where a host or a reverse proxy
 * writes whatever address connected to it, so it is only read when nothing
 * shows a proxy in front (`hostSawVisitor`). `x-forwarded-for` is never the
 * key: proxies append to it, so its first entry is whatever the visitor wrote
 * and its last can be a proxy every visitor shares.
 *
 * The cost of this order: on a host that passes on a `cf-connecting-ip` the
 * visitor wrote, a visitor who changes it on every question is never limited.
 * `clientKey` closes that by naming the one header the host sets.
 */
const CLIENT_ADDRESS_HEADERS = [
  'cf-connecting-ip',
  'true-client-ip',
  'fly-client-ip',
  'x-nf-client-connection-ip',
  'x-real-ip',
] as const

const CONTROL_RE = /[\u0000-\u001f\u007f]/g
const HEXTET_RE = /^[0-9a-f]{1,4}$/
const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/

/** What the gateway hands the hook with each request (`GatewayConfig.ask`). */
interface AskContext {
  askPath?: string
  askPage?: boolean
  addresses?: SiteAgentAddresses
}

type AskHook = (req: Request, query: string, context?: AskContext) => Promise<Response | null>

/**
 * An address as the limit counts it. An IPv6 address counts by its /64, the
 * block one subscriber is usually given, so stepping through the addresses of
 * that block is still one client. Anything else is counted as written.
 */
function addressKey(value: string): string {
  const address = value
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/%.*$/, '')
  const mapped = IPV4_MAPPED_RE.exec(address)
  if (mapped !== null) return mapped[1]!
  const halves = address.split('::')
  if (halves.length > 2) return value
  const head = halves[0] === '' ? [] : halves[0]!.split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1]!.split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return value
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (!groups.every((group) => HEXTET_RE.test(group))) return value
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

/**
 * Whether `x-real-ip` can hold the visitor's own address. A host writes there
 * the address that connected to it, and behind a CDN or load balancer that is
 * the proxy's, which every visitor behind it shares. A request that names a
 * proxy in `Via`, or whose `x-forwarded-for` holds anything but that same one
 * address, came through one. Counting it by that header would let one visitor
 * use up the questions of everyone behind the proxy, so it is not counted.
 */
function hostSawVisitor(req: Request, realIp: string): boolean {
  if (req.headers.has('via')) return false
  const forwarded = req.headers.get('x-forwarded-for')?.trim() ?? ''
  return forwarded === '' || forwarded.toLowerCase() === realIp.toLowerCase()
}

/**
 * The key a question counts against by default, named after its header. On a
 * host the hook recognises, only that host's header is read. Anywhere else it
 * is the first address header present: a value a visitor writes into a header
 * can only land in a count kept under that header's name, never in the count
 * of a visitor whose address arrived in another one. An `x-real-ip` that may
 * be a proxy's address gives no key.
 */
function defaultClientKey(req: Request, hostHeader: string | undefined): string | undefined {
  if (hostHeader !== undefined) {
    const value = req.headers.get(hostHeader)?.trim()
    if (value === undefined || value === '') return undefined
    return `${hostHeader}:${addressKey(value.slice(0, 128))}`
  }
  for (const name of CLIENT_ADDRESS_HEADERS) {
    const value = req.headers.get(name)?.trim()
    if (value === undefined || value === '') continue
    if (name === 'x-real-ip' && !hostSawVisitor(req, value)) return undefined
    return `${name}:${addressKey(value.slice(0, 128))}`
  }
  return undefined
}

/**
 * A fixed one-minute count per client, in memory. The minute starts with the
 * client's first question. A question asked past the limit is refused without
 * being counted and does not move the minute, so a client that keeps asking is
 * answered again once that minute ends.
 */
function createClientLimiter(limit: number) {
  const counts = new Map<string, { start: number; count: number }>()
  return (key: string, now: number): number | null => {
    const entry = counts.get(key)
    if (entry !== undefined && now - entry.start < CLIENT_WINDOW_MS) {
      if (entry.count >= limit) {
        return Math.max(1, Math.ceil((entry.start + CLIENT_WINDOW_MS - now) / 1000))
      }
      entry.count += 1
      return null
    }
    counts.delete(key)
    if (counts.size >= MAX_CLIENTS) {
      for (const [name, old] of counts) {
        if (now - old.start >= CLIENT_WINDOW_MS) counts.delete(name)
      }
      // Still full: forget the oldest, which can only make a count lighter.
      if (counts.size >= MAX_CLIENTS) {
        const oldest = counts.keys().next().value
        if (oldest !== undefined) counts.delete(oldest)
      }
    }
    counts.set(key, { start: now, count: 1 })
    return null
  }
}

function clean(value: string | null, max: number): string | undefined {
  if (value === null) return undefined
  const out = value.replace(CONTROL_RE, '').trim().slice(0, max)
  return out === '' ? undefined : out
}

function endpointBase(url: string): string | null {
  try {
    const parsed = new URL(url)
    const secure = parsed.protocol === 'https:'
    const local = parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname)
    if (!secure && !local) return null
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

function jsonResponse(
  status: number,
  body: Record<string, string>,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...headers },
  })
}

/** Read a body as text, or null when it is longer than the cap. */
async function readCapped(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(all)
}

/**
 * The ask path the site uses: the one the gateway names, else the path this
 * request reached, which is the ask path when a site's own wrapper calls the
 * hook without the gateway's third argument.
 */
function askPathOf(req: Request, context: AskContext | undefined): string {
  if (typeof context?.askPath === 'string') return resolveAskPath(context.askPath)
  try {
    return resolveAskPath(new URL(req.url).pathname)
  } catch {
    return DEFAULT_ASK_PATH
  }
}

/**
 * The addresses the how-to-ask page names. Through the gateway they are the
 * gateway's own (`siteAgentAddresses`), so the page is the one the gateway
 * serves: on `publicOrigin`, under `mountPath`, with the MCP server when one
 * is named. Called from a route of the site's own there is no config to read,
 * so the page names the address the request came to and nothing else, made
 * safe for markdown the same way (`markdownAddress`).
 */
function askPageAddresses(req: Request, context: AskContext | undefined): SiteAgentAddresses {
  const named = context?.addresses
  if (named !== undefined && typeof named.ask === 'string' && named.ask !== '') return named
  const url = new URL(req.url)
  return {
    host: url.host,
    mount: '',
    ask: markdownAddress(`${url.origin}${askPathOf(req, context)}`),
    markdown: false,
    markdownUrls: false,
  }
}

function unavailable(): Response {
  return jsonResponse(
    503,
    { error: 'unavailable', message: 'Answers are unavailable right now. Try again shortly.' },
    { 'retry-after': '30' },
  )
}

function tooLong(): Response {
  return jsonResponse(400, {
    error: 'query_too_long',
    message: 'The question is too long. Ask it in fewer words.',
  })
}

function rateLimited(retryAfter: string): Response {
  return jsonResponse(
    429,
    { error: 'rate_limited', message: 'Too many questions right now. Try again shortly.' },
    { 'retry-after': retryAfter },
  )
}

function missingQuery(): Response {
  return jsonResponse(400, {
    error: 'missing_query',
    message: 'Provide a non-empty question via ?q=... or JSON {"query":"..."}.',
  })
}

/** The media type of a `Content-Type` value, lowercased, without parameters. */
function mediaType(value: string | null): string {
  return (value ?? '').split(';')[0]!.trim().toLowerCase()
}

/**
 * Build the `config.ask` hook that forwards questions to Rebilder's service.
 *
 * With no usable key or URL it returns the inert hook. A config whose `ask` is
 * that hook advertises and answers nothing, whatever `askPath` says: no `Link`
 * to the ask path, no `askInvitation` line, no search interception, and the
 * ask path is whatever the site serves there.
 *
 * Otherwise it answers every question with the service's reply, a 429 of its
 * own for a client past `clientLimit`, or a plain 503 when the service cannot
 * be reached. The gateway hands it Rebilder's request to confirm the
 * connection at the ask path, and at `/ask` too when `askPath` names another
 * address: a site that has not confirmed yet is asked at the ask path its
 * home page's `Link` header names, else at `/ask`. The hook sends the nonce
 * back with the ask path in use, so Rebilder's later requests go there.
 */
export function createRebilderAsk(options: RebilderAskOptions): AskHook {
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''
  const base = endpointBase(options.url ?? DEFAULT_URL)
  if (apiKey === '' || base === null) return NO_ASK

  const requested = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutMs = Number.isFinite(requested)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, requested))
    : DEFAULT_TIMEOUT_MS
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const requestedLimit = options.clientLimit ?? DEFAULT_CLIENT_LIMIT
  const clientLimit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.floor(requestedLimit))
    : DEFAULT_CLIENT_LIMIT
  const limiter = clientLimit > 0 ? createClientLimiter(clientLimit) : null
  const clientKey = options.clientKey
  const hostHeader = limiter !== null && clientKey === undefined ? hostClientHeader() : undefined

  /** The client's key, or none: a `clientKey` that throws counts nothing. */
  function keyFor(req: Request): string | undefined {
    if (clientKey === undefined) return defaultClientKey(req, hostHeader)
    try {
      const key = clientKey(req)
      return typeof key === 'string' && key !== '' ? `key:${key.slice(0, 256)}` : undefined
    } catch {
      return undefined
    }
  }

  /** Count this request against its client: a `429` past the limit, else null. */
  function overLimit(req: Request): Response | null {
    if (limiter === null) return null
    const key = keyFor(req)
    if (key === undefined) return null
    const wait = limiter(key, Date.now())
    return wait === null ? null : rateLimited(String(wait))
  }

  /**
   * One exchange with the service. The time limit covers the whole of it, the
   * reply's body included: `use` runs while the clock is still ticking, so a
   * reply that arrives and then stalls is cut off like one that never came.
   * Resolves `null` when the service could not be reached in time.
   */
  async function exchange<T>(
    path: string,
    headers: Record<string, string>,
    body: string,
    use: (res: Response) => Promise<T>,
  ): Promise<T | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          ...headers,
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'x-rebilder-ask-client': CLIENT,
        },
        body,
        signal: controller.signal,
      })
      return await use(res)
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async function handshake(nonce: string, askPath: string): Promise<Response> {
    const confirmed = await exchange(
      '/v1/ask/connect',
      {},
      JSON.stringify({ nonce, askPath }),
      async (res) => {
        await res.body?.cancel().catch(() => undefined)
        return res.status >= 200 && res.status < 300
      },
    )
    return confirmed === true
      ? new Response(null, {
          status: 204,
          headers: { 'cache-control': 'no-store', [INTENT_HEADER_TOOL]: FORWARDED },
        })
      : // Not marked as ours: a request that sent a made-up nonce is an
        // ordinary visit to /ask, and is recorded like one.
        jsonResponse(404, { error: 'not_found' })
  }

  /** Who asked: the asker's User-Agent, Referer and Signature-Agent, cleaned. Nothing else. */
  function requesterHeaders(req: Request): Record<string, string> {
    const headers: Record<string, string> = {}
    const agent = clean(req.headers.get('user-agent'), 512)
    if (agent !== undefined) headers['x-rebilder-requester-user-agent'] = agent
    const referer = clean(req.headers.get('referer'), 2048)
    if (referer !== undefined) headers['x-rebilder-requester-referer'] = referer
    // An agent can name itself here instead of in its User-Agent. The gateway
    // credits its page visits by it, and the service credits the agent's
    // questions by it the same way.
    const signatureAgent = clean(req.headers.get('signature-agent'), 512)
    if (signatureAgent !== undefined) {
      headers['x-rebilder-requester-signature-agent'] = signatureAgent
    }
    return headers
  }

  async function answer(req: Request, query: string, context?: AskContext): Promise<Response> {
    const document = wantsAskDocument(req)
    const headers: Record<string, string> = {
      accept: document ? 'application/json' : clean(req.headers.get('accept'), 256) ?? 'application/json',
      ...requesterHeaders(req),
    }

    // A URL shared in chat may explicitly ask for a readable copy even
    // when the reader only sends Accept: text/html. Pass a format, never
    // the URL, arbitrary query parameters or a browser's request body.
    const requested = new URL(req.url).searchParams.get('format')?.trim().toLowerCase()
    const format = document ? 'json'
      : requested === 'markdown' || requested === 'md' ? 'md'
      : requested === 'json' ? 'json' : undefined
    const reply = await exchange('/v1/ask', headers, JSON.stringify({ query, format }), async (res) => {
      if (res.status === 200 || res.status === 400) {
        const text = await readCapped(res)
        if (text === null) return unavailable()
        const type = res.headers.get('content-type')?.trim() || JSON_TYPE
        if (document) {
          // Never serve a proxy error page or arbitrary response HTML
          // from the business's own origin. Use only the data contract.
          if (mediaType(type) !== 'application/json') return unavailable()
          if (res.status === 400) return jsonResponse(400, {
            error: 'invalid_question', message: 'Enter a short public question.',
          })
          try {
            const page = askDocumentResponse(askPageAddresses(req, context).host, JSON.parse(text))
            if (!page) return unavailable()
            page.headers.set(INTENT_HEADER_TOOL, FORWARDED)
            return page
          } catch {
            return unavailable()
          }
        }
        if (res.status === 400) {
          return new Response(text, {
            status: 400,
            headers: { 'content-type': type, 'cache-control': 'no-store' },
          })
        }
        return new Response(text, {
          status: 200,
          headers: {
            'content-type': type,
            'cache-control': 'no-store',
            vary: 'Accept',
            [INTENT_HEADER_TOOL]: FORWARDED,
          },
        })
      }
      if (res.status === 413) {
        await res.body?.cancel().catch(() => undefined)
        return tooLong()
      }
      if (res.status === 429) {
        const raw = res.headers.get('retry-after')
        const seconds = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN
        const retry = seconds >= 1 && seconds <= 86_400 ? String(seconds) : '60'
        await res.body?.cancel().catch(() => undefined)
        return rateLimited(retry)
      }
      await res.body?.cancel().catch(() => undefined)
      return unavailable()
    })
    return reply ?? unavailable()
  }

  /**
   * One `POST` at `/mcp`, forwarded to the site's MCP server on Rebilder's
   * service. Sends the body, the MCP session and version headers, the asker's
   * `Accept`, `User-Agent`, `Referer` and `Signature-Agent`, and the key. The
   * gateway answers a `GET` or `DELETE` itself (`405`); any other method goes
   * back to the site, which may serve its own page there.
   *
   * WHAT COMES BACK IS SERVED FROM THE SITE'S OWN ORIGIN, so only what the
   * MCP server itself writes is passed on: a `200` with JSON or an event
   * stream, a `202`, and a `4xx` with JSON. Anything else, such as an error
   * page from a proxy in front of the service, becomes the gateway's own JSON.
   * The `Content-Type` is always set here, never copied.
   */
  async function forwardMcp(req: Request): Promise<Response | null> {
    if (req.method !== 'POST') return null
    const limited = overLimit(req)
    if (limited !== null) return limited
    const body = await readRequestText(req, MAX_MCP_BODY_BYTES)
    if (body === null) {
      return jsonResponse(413, {
        error: 'payload_too_large',
        message: 'The request body is over 64 KiB.',
      })
    }
    const headers: Record<string, string> = {
      accept: clean(req.headers.get('accept'), 256) ?? MCP_ACCEPT,
      ...requesterHeaders(req),
    }
    const session = clean(req.headers.get('mcp-session-id'), 256)
    if (session !== undefined) headers['mcp-session-id'] = session
    const version = clean(req.headers.get('mcp-protocol-version'), 32)
    if (version !== undefined) headers['mcp-protocol-version'] = version

    const reply = await exchange('/v1/mcp', headers, body, async (res) => {
      if (res.status === 429) {
        const raw = res.headers.get('retry-after')
        const seconds = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN
        await res.body?.cancel().catch(() => undefined)
        return rateLimited(seconds >= 1 && seconds <= 86_400 ? String(seconds) : '60')
      }
      const type = mediaType(res.headers.get('content-type'))
      // The site's own key refused, or no MCP server there: the asker cannot
      // fix either, so both are the plain 503, like anything not the server's.
      const relayed =
        res.status === 202 ||
        (res.status === 200 && (type === 'application/json' || type === 'text/event-stream')) ||
        (res.status >= 400 &&
          res.status < 500 &&
          ![401, 403, 404].includes(res.status) &&
          type === 'application/json')
      if (!relayed) {
        await res.body?.cancel().catch(() => undefined)
        return unavailable()
      }
      const out: Record<string, string> = {
        'cache-control': 'no-store',
        [INTENT_HEADER_TOOL]: MCP_FORWARDED,
      }
      const replySession = clean(res.headers.get('mcp-session-id'), 256)
      if (replySession !== undefined) out['mcp-session-id'] = replySession
      const replyVersion = clean(res.headers.get('mcp-protocol-version'), 32)
      if (replyVersion !== undefined) out['mcp-protocol-version'] = replyVersion
      if (res.status === 202) {
        // An accepted notification has no body to pass on.
        await res.body?.cancel().catch(() => undefined)
        return new Response(null, { status: 202, headers: out })
      }
      const text = await readCapped(res)
      if (text === null) return unavailable()
      out['content-type'] =
        type === 'text/event-stream' ? 'text/event-stream; charset=utf-8' : JSON_TYPE
      return new Response(text, { status: res.status, headers: out })
    })
    return reply ?? unavailable()
  }

  const pageByDefault = options.askPage !== false

  const hook: AskHook = async (req, query, context) => {
    try {
      if (query === '') {
        const nonce = req.headers.get(CONNECT_HEADER)
        if (req.method === 'GET' && nonce !== null) {
          // Each attempt costs a request to the service, so it counts like a
          // question, before anything is sent. A nonce that is not well formed
          // is refused here and sends nothing: it was never Rebilder's.
          if (!CONNECT_NONCE_RE.test(nonce)) return missingQuery()
          return overLimit(req) ?? (await handshake(nonce, askPathOf(req, context)))
        }
        // A GET with no question asks how to ask. Through the gateway this
        // page comes from `handleRequest`, and the gateway says here when it
        // wants the 400 instead (`config.askPage: false`). Called by a route
        // of the site's own, the hook's own `askPage` option decides. Either
        // way there is one page: the same function writes it, from the
        // gateway's addresses whenever the gateway handed them over.
        if (req.method === 'GET' && (context?.askPage ?? pageByDefault)) {
          if (wantsAskDocument(req)) return askDocumentResponse(askPageAddresses(req, context).host)
          // Labelled as the gateway labels it, for a hook mounted as a route.
          return labelMarkdownFor(
            req.headers.get('accept'),
            howToAskResponse(howToAskPage(askPageAddresses(req, context))),
          )
        }
        // A posted question longer than the gateway reads arrives as no
        // question at all; say what is wrong with it.
        if (await askBodyOverLimit(req)) return tooLong()
        return missingQuery()
      }
      return overLimit(req) ?? (await answer(req, query, context))
    } catch {
      return null
    }
  }
  return attachConnectorMcp(
    markConnectorAsk(hook, { askPage: pageByDefault }),
    async (req) => {
      try {
        return await forwardMcp(req)
      } catch {
        return null
      }
    },
    options.mcp === true,
  )
}
