import type { IncomingMessage } from 'node:http'
import { parse as parseQueryString } from 'node:querystring'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createRebilderAsk, handleRequest, type GatewayConfig } from '../src/index'
import {
  createGatewayMiddleware,
  toWebRequest,
  type NodeRequestLike,
  type NodeResponseLike,
} from '../src/adapters/node/index'
import {
  BROWSER_CHROME_HEADERS,
  CLAUDE_CODE_HEADERS,
  GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS,
  PDP_PATH,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
} from './fixtures'

// ---------------------------------------------------------------------------
// Node-shaped request/response doubles. The adapter's contract is structural
// (no express/fastify/node:http imports), so plain objects ARE the real
// interface — what any Node framework hands its middleware.
// ---------------------------------------------------------------------------

const STORE_HOST = new URL(STORE_ORIGIN).host

function nodeRequest(
  path: string,
  headers: Record<string, string | string[] | undefined>,
  overrides: Partial<NodeRequestLike> = {},
): NodeRequestLike {
  return {
    url: path,
    method: 'GET',
    headers: { host: STORE_HOST, 'x-forwarded-proto': 'https', ...headers },
    ...overrides,
  }
}

interface MockResponse extends NodeResponseLike {
  headers: Record<string, string>
  body: string | undefined
  ended: boolean
}

function mockResponse(): MockResponse {
  const res: MockResponse = {
    statusCode: 200, // Node's default before anyone writes
    headers: {},
    body: undefined,
    ended: false,
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value
      return res
    },
    end(body?: string) {
      res.body = body
      res.ended = true
      return res
    },
  }
  return res
}

/** Run the middleware and resolve once it either responded or called next(). */
function run(
  config: GatewayConfig,
  req: NodeRequestLike,
  options?: { fallbackHost?: string; trustProxy?: boolean },
): Promise<{ res: MockResponse; nextCalls: number }> {
  const middleware = createGatewayMiddleware(config, options)
  const res = mockResponse()
  return new Promise((resolve) => {
    let nextCalls = 0
    const originalEnd = res.end.bind(res)
    res.end = (body?: string) => {
      const out = originalEnd(body)
      resolve({ res, nextCalls })
      return out
    }
    middleware(req, res, () => {
      nextCalls += 1
      resolve({ res, nextCalls })
    })
  })
}

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { storeId: 'store_test', sources: pathMatchedSources(), ...overrides }
}

describe('toWebRequest', () => {
  it('builds the URL from headers.host + x-forwarded-proto + url when trustProxy is true', () => {
    const req = toWebRequest(nodeRequest(`${PDP_PATH}?variant=v-10`, CLAUDE_CODE_HEADERS), {
      trustProxy: true,
    })
    expect(req.url).toBe(`${STORE_ORIGIN}${PDP_PATH}?variant=v-10`)
    expect(req.method).toBe('GET')
    expect(req.headers.get('user-agent')).toBe(CLAUDE_CODE_HEADERS['user-agent']!)
  })

  it('ignores x-forwarded-proto unless trustProxy: true is explicitly enabled', () => {
    const untrusted = toWebRequest(nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(new URL(untrusted.url).protocol).toBe('http:')

    const trusted = toWebRequest(nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), { trustProxy: true })
    expect(new URL(trusted.url).protocol).toBe('https:')
  })

  it('rejects non-http(s) protocols in x-forwarded-proto and req.protocol', () => {
    expect(() =>
      toWebRequest(
        { url: '/', headers: { host: STORE_HOST, 'x-forwarded-proto': 'javascript' } },
        { trustProxy: true },
      ),
    ).toThrow()
    expect(() =>
      toWebRequest({ url: '/', headers: { host: STORE_HOST }, protocol: 'file' }),
    ).toThrow()
  })

  it('rejects protocol-relative paths and origin smuggling', () => {
    expect(() =>
      toWebRequest({ url: '//evil.example/products/x', headers: { host: STORE_HOST } }),
    ).toThrow()
    expect(() =>
      toWebRequest({ url: '/\\evil.example/products/x', headers: { host: STORE_HOST } }),
    ).toThrow()
    expect(() =>
      toWebRequest({ url: 'https://evil.example/products/x', headers: { host: STORE_HOST } }),
    ).toThrow()
    expect(() =>
      toWebRequest({ url: '/ok', headers: { host: 'user:pass@evil.example' } }),
    ).toThrow()
  })

  it('prefers originalUrl over url (Express router rewrites url)', () => {
    const req = toWebRequest(
      nodeRequest('/rewritten-by-router', CLAUDE_CODE_HEADERS, {
        originalUrl: PDP_PATH,
      }),
    )
    expect(new URL(req.url).pathname).toBe(PDP_PATH)
  })

  it('falls back to req.protocol, then socket.encrypted, when x-forwarded-proto is absent', () => {
    const viaProtocol = toWebRequest({
      url: '/',
      headers: { host: STORE_HOST },
      protocol: 'https',
    })
    expect(new URL(viaProtocol.url).protocol).toBe('https:')

    const viaTls = toWebRequest({
      url: '/',
      headers: { host: STORE_HOST },
      socket: { encrypted: true },
    })
    expect(new URL(viaTls.url).protocol).toBe('https:')

    const plain = toWebRequest({ url: '/', headers: { host: STORE_HOST } })
    expect(new URL(plain.url).protocol).toBe('http:')
  })

  it('takes the FIRST x-forwarded-proto value from a proxy chain (list or array) when trustProxy is true', () => {
    const listed = toWebRequest(
      {
        url: '/',
        headers: { host: STORE_HOST, 'x-forwarded-proto': 'https, http' },
      },
      { trustProxy: true },
    )
    expect(new URL(listed.url).protocol).toBe('https:')

    const arrayed = toWebRequest(
      {
        url: '/',
        headers: { host: STORE_HOST, 'x-forwarded-proto': ['https', 'http'] },
      },
      { trustProxy: true },
    )
    expect(new URL(arrayed.url).protocol).toBe('https:')
  })

  it('appends array (repeated) headers per value and skips undefined entries', () => {
    const req = toWebRequest({
      url: '/',
      headers: {
        host: STORE_HOST,
        accept: ['text/markdown', 'text/plain;q=0.8'],
        'x-empty': undefined,
      },
    })
    // Headers combines repeated values per the HTTP spec — same header text
    // classification would see from a single comma-joined line.
    expect(req.headers.get('accept')).toBe('text/markdown, text/plain;q=0.8')
    expect(req.headers.has('x-empty')).toBe(false)
  })

  it('defaults method to GET and host to the fallback when absent', () => {
    const req = toWebRequest({ headers: {} }, { fallbackHost: 'store.internal' })
    expect(req.method).toBe('GET')
    expect(new URL(req.url).host).toBe('store.internal')
    expect(new URL(toWebRequest({ headers: {} }).url).host).toBe('localhost')
  })
})

describe('createGatewayMiddleware — markdown path', () => {
  it('serves markdown with core status/headers/body; next() is not called', async () => {
    const { res, nextCalls } = await run(config(), nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(nextCalls).toBe(0)
    expect(res.ended).toBe(true)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(res.headers['vary']).toBe('Accept')
    expect(res.headers['x-rebilder-path']).toBe('markdown')
    expect(res.body).toContain('Trail Runner 2')
    expect(res.body).toContain('$89.00')
  })

  it('classifies a repeated (array) Accept header carrying text/markdown as agent traffic', async () => {
    const { res, nextCalls } = await run(
      config(),
      nodeRequest(PDP_PATH, {
        accept: ['text/markdown', 'text/html;q=0.8'],
        'user-agent': CLAUDE_CODE_HEADERS['user-agent'],
      }),
    )
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('$89.00')
  })

  it('resolves sources against the https URL derived from x-forwarded-proto when trustProxy is true', async () => {
    const seen: URL[] = []
    const { res } = await run(
      config({
        sources: {
          product: (url) => {
            seen.push(url)
            return pathMatchedSources().product(url)
          },
        },
      }),
      nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      { trustProxy: true },
    )
    expect(res.statusCode).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.protocol).toBe('https:')
    expect(seen[0]!.host).toBe(STORE_HOST)
  })

  it('serves the identical body the web-standard core serves for the same request', async () => {
    const { res } = await run(config(), nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS))
    const webRes = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config())
    expect(res.body).toBe(await webRes!.text())
  })
})

describe('createGatewayMiddleware — pass-through and containment', () => {
  it('calls next() exactly once for a human browser; the response is left to the app', async () => {
    const { res, nextCalls } = await run(config(), nodeRequest(PDP_PATH, BROWSER_CHROME_HEADERS))
    expect(nextCalls).toBe(1)
    expect(res.ended).toBe(false)
    expect(res.body).toBeUndefined()
  })

  it('declares Vary: Accept on the pass-through, so a cache cannot mix the two', async () => {
    // This assertion used to read `expect(Object.keys(res.headers)).toHaveLength(0)`
    // — "res is untouched" — and untouched was the bug. The markdown path sets
    // `Vary: Accept`; the HTML path did not, so exactly one of the two
    // representations at a negotiated URL announced that it was negotiated, and
    // a shared cache could hand either one to the wrong requester.
    const { res } = await run(config(), nodeRequest(PDP_PATH, BROWSER_CHROME_HEADERS))
    // Lowercase: `Headers.forEach` normalises names, and HTTP header
    // names are case-insensitive anyway.
    expect(res.headers['vary']).toBe('Accept')
  })

  it('does not advertise an alternate the config cannot confirm', async () => {
    // `Vary` is a correctness header and is never under-declared. `Link:
    // rel="alternate"` is an advertisement and is never over-declared — a
    // config with no `match` router cannot say a URL has markdown without
    // running resolvers on every human request, so it says nothing.
    const { res } = await run(config(), nodeRequest(PDP_PATH, BROWSER_CHROME_HEADERS))
    expect(res.headers['link']).toBeUndefined()
  })

  it('calls next() for Googlebot even when it asks for markdown and marks response private, no-store', async () => {
    const { nextCalls, res } = await run(
      config(),
      nodeRequest(PDP_PATH, GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS),
    )
    expect(nextCalls).toBe(1)
    expect(res.ended).toBe(false)
    expect(res.headers['cache-control']).toBe('private, no-store')
  })

  it('calls next() for an agent URL no source matches', async () => {
    const { nextCalls } = await run(config(), nodeRequest('/no-such-page', CLAUDE_CODE_HEADERS))
    expect(nextCalls).toBe(1)
  })

  it('calls next() (never throws) when the matching source throws', async () => {
    const { nextCalls, res } = await run(
      config({
        sources: {
          product: () => {
            throw new Error('merchant bug')
          },
        },
      }),
      nodeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
    )
    expect(nextCalls).toBe(1)
    expect(res.ended).toBe(false)
  })

  it('returns 400 Bad Request (never calls next) on malformed Host or URL so config.access cannot be bypassed', async () => {
    const denyConfig = config({
      access: { default: 'deny', rules: [{ subject: '*', action: 'deny' }] },
    })

    const badHost = await run(
      denyConfig,
      nodeRequest(PDP_PATH, { ...CLAUDE_CODE_HEADERS, host: 'exa mple.com' }),
    )
    expect(badHost.nextCalls).toBe(0)
    expect(badHost.res.ended).toBe(true)
    expect(badHost.res.statusCode).toBe(400)

    const protocolRelative = await run(
      denyConfig,
      nodeRequest('//evil.example/products/x', CLAUDE_CODE_HEADERS),
    )
    expect(protocolRelative.nextCalls).toBe(0)
    expect(protocolRelative.res.ended).toBe(true)
    expect(protocolRelative.res.statusCode).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// A question posted to the ask path. Express and Fastify hand the middleware a
// Node stream; the gateway must read that request's body (and no other) for
// the question to reach `config.ask`.
// ---------------------------------------------------------------------------

const QUESTION = 'What are your opening hours?'

/** Fastify's `req.raw`, or Express with no body parser: an unread stream. */
function streamRequest(
  path: string,
  chunks: readonly string[],
  overrides: Partial<NodeRequestLike> = {},
): NodeRequestLike & Readable {
  const stream = Readable.from(chunks.map((chunk) => Buffer.from(chunk)))
  return Object.assign(stream, {
    url: path,
    method: 'POST',
    headers: {
      host: STORE_HOST,
      'content-type': 'application/json',
      'user-agent': 'ClaudeBot/1.0',
    },
    ...overrides,
  })
}

/** Express after `express.json()`: the stream is read, the body is on `req.body`. */
function parsedRequest(path: string, body: unknown): NodeRequestLike & { reads: number } {
  const req = {
    url: path,
    originalUrl: path,
    method: 'POST',
    headers: {
      host: STORE_HOST,
      'content-type': 'application/json',
      'content-length': '9999',
      'user-agent': 'ClaudeBot/1.0',
    },
    body,
    readableEnded: true,
    reads: 0,
    on() {
      req.reads += 1
      return req
    },
  }
  return req
}

/** What `express.urlencoded({ extended: false })` leaves on `req.body`. */
function parseForm(text: string): Record<string, unknown> {
  return { ...parseQueryString(text) }
}

function forwarding() {
  const sent: string[] = []
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    sent.push(String(init?.body))
    return new Response('{"answer":"Nine to five."}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof globalThis.fetch
  return { fetch, sent }
}

describe('createGatewayMiddleware — a question posted to the ask path', () => {
  it('a Node request satisfies the structural type, stream methods included', () => {
    const asNode = (req: IncomingMessage): NodeRequestLike => req
    expect(typeof asNode).toBe('function')
  })

  it('reads the question from an unread stream (Fastify req.raw)', async () => {
    const { fetch, sent } = forwarding()
    const req = streamRequest('/ask', [JSON.stringify({ query: QUESTION })])
    const { res, nextCalls } = await run(
      config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }),
      req,
    )
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body ?? '')).toEqual({ answer: 'Nine to five.' })
    expect(sent).toEqual([JSON.stringify({ query: QUESTION })])
  })

  it('reads a body that arrives in pieces (Express with no body parser)', async () => {
    const { fetch, sent } = forwarding()
    const json = JSON.stringify({ query: QUESTION })
    const req = streamRequest('/ASK/', [json.slice(0, 7), json.slice(7, 20), json.slice(20)], {
      originalUrl: '/ASK/',
    })
    const { res } = await run(config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }), req)
    expect(res.statusCode).toBe(200)
    expect(sent).toEqual([JSON.stringify({ query: QUESTION })])
  })

  it('takes the body an Express body parser already read, without touching the stream', async () => {
    const { fetch, sent } = forwarding()
    const req = parsedRequest('/ask', { query: QUESTION })
    const { res, nextCalls } = await run(
      config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }),
      req,
    )
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(200)
    expect(sent).toEqual([JSON.stringify({ query: QUESTION })])
    expect(req.reads).toBe(0)
  })

  it('takes a body express.text() or express.raw() left as a string or Buffer', async () => {
    for (const body of [
      JSON.stringify({ query: QUESTION }),
      Buffer.from(JSON.stringify({ q: QUESTION })),
    ]) {
      const seen: string[] = []
      const { res } = await run(
        config({
          ask: async (_req, query) => {
            seen.push(query)
            return new Response('ok')
          },
        }),
        parsedRequest('/ask', body),
      )
      expect(res.statusCode).toBe(200)
      expect(seen).toEqual([QUESTION])
    }
  })

  it('puts back JSON that express.urlencoded() took apart, as the fetch adapters read it', async () => {
    // `curl -d '{"query":"..."}'` marks JSON as a form. express.urlencoded()
    // parses it the way node:querystring does: into one key with an empty
    // value, split again at any `&` or `=` in the text.
    const form = (text: string) => {
      const req = parsedRequest('/ask', parseForm(text))
      req.headers['content-type'] = 'application/x-www-form-urlencoded'
      return req
    }
    const plain = JSON.stringify({ query: QUESTION })
    const split = JSON.stringify({ query: 'Do you open Saturday & Sunday? Size=10' })
    expect(parseForm(plain)).toEqual({ [plain]: '' })
    expect(Object.keys(parseForm(split))).toHaveLength(2)
    for (const [text, question] of [
      [plain, QUESTION],
      [split, 'Do you open Saturday & Sunday? Size=10'],
      // An ordinary form post still reads as its own field.
      [`query=${encodeURIComponent(QUESTION)}`, QUESTION],
    ] as const) {
      const { fetch, sent } = forwarding()
      const req = form(text)
      const { res, nextCalls } = await run(
        config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }),
        req,
      )
      expect(nextCalls).toBe(0)
      expect(res.statusCode, text).toBe(200)
      expect(sent).toEqual([JSON.stringify({ query: question })])
      expect(req.reads).toBe(0)
    }
    // The same request on the fetch adapters reads the raw body.
    const seen: string[] = []
    await handleRequest(
      new Request(`${STORE_ORIGIN}/ask`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': 'ClaudeBot/1.0',
        },
        body: split,
      }),
      config({
        ask: async (_req, query) => {
          seen.push(query)
          return new Response('ok')
        },
      }),
    )
    expect(seen).toEqual(['Do you open Saturday & Sunday? Size=10'])
  })

  it('gives no question, never a reordered one, when the form parser lost the order of the pieces', async () => {
    // A piece the question holds twice comes back once, as an array, where it
    // first appeared; a piece that is a whole number is listed first. Neither
    // can be put back in the order it was sent.
    const form = (text: string) => {
      const req = parsedRequest('/ask', parseForm(text))
      req.headers['content-type'] = 'application/x-www-form-urlencoded'
      return req
    }
    expect(parseForm(JSON.stringify({ query: 'a&b&x&b&c' }))).toMatchObject({ b: ['', ''] })
    expect(Object.keys(parseForm(JSON.stringify({ query: 'sizes 8&9&10' })))[0]).toBe('9')
    for (const question of ['a&b&x&b&c', 'a&b&b&c', 'sizes 8&9&10']) {
      const seen: string[] = []
      await run(
        config({
          ask: async (_req, query) => {
            seen.push(query)
            return new Response('ok')
          },
        }),
        form(JSON.stringify({ query: question })),
      )
      expect(seen, question).toEqual([''])
      const { fetch, sent } = forwarding()
      const { res } = await run(
        config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }),
        form(JSON.stringify({ query: question })),
      )
      expect(res.statusCode, question).toBe(400)
      expect(JSON.parse(res.body ?? '')).toMatchObject({ error: 'missing_query' })
      expect(sent).toEqual([])
    }
  })

  it('reads what the form parser left of the characters it decodes', async () => {
    // The limits the CHANGELOG and the ops doc state: `+` is a space, `%xx`
    // is decoded, and an `=` that ends a piece is gone. Sent as JSON, or to
    // the fetch adapters, each question arrives exactly as written.
    for (const [question, read] of [
      ['C++ or 100%25?', 'C   or 100%?'],
      ['Is 2=&2 true?', 'Is 2&2 true?'],
    ] as const) {
      const seen: string[] = []
      const req = parsedRequest('/ask', parseForm(JSON.stringify({ query: question })))
      req.headers['content-type'] = 'application/x-www-form-urlencoded'
      await run(
        config({
          ask: async (_req, query) => {
            seen.push(query)
            return new Response('ok')
          },
        }),
        req,
      )
      expect(seen, question).toEqual([read])
    }
  })

  it('keeps an object a JSON body parser left as it is, whatever it looks like', async () => {
    // Only a form-encoded body is put back together.
    const seen: string[] = []
    await run(
      config({
        ask: async (_req, query) => {
          seen.push(query)
          return new Response('ok')
        },
      }),
      parsedRequest('/ask', { [JSON.stringify({ query: QUESTION })]: '' }),
    )
    expect(seen).toEqual([''])
  })

  it('hands the hook a request without the wire length, which no longer describes the body', async () => {
    let length: string | null = 'unset'
    await run(
      config({
        ask: async (req) => {
          length = req.headers.get('content-length')
          return new Response('ok')
        },
      }),
      parsedRequest('/ask', { query: QUESTION }),
    )
    expect(length).toBeNull()
  })

  it('answers a question too long to read with query_too_long and sends nothing', async () => {
    const { fetch, sent } = forwarding()
    const long = JSON.stringify({ query: 'x'.repeat(70_000) })
    const req = streamRequest('/ask', [long.slice(0, 40_000), long.slice(40_000)])
    const { res, nextCalls } = await run(
      config({ ask: createRebilderAsk({ apiKey: 'k_test', fetch }) }),
      req,
    )
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body ?? '')).toMatchObject({ error: 'query_too_long' })
    expect(sent).toEqual([])
  })

  it.each([
    ['a POST to another path', '/cart', true],
    ['a POST to the ask path with no ask hook', '/ask', false],
    ['a POST to the ask path with the inert hook', '/ask', 'inert'],
  ] as const)('leaves the body unread for %s', async (_name, path, ask) => {
    const req = parsedRequest(path, undefined)
    Object.assign(req, { readableEnded: false })
    const hook =
      ask === true
        ? async () => new Response('ok')
        : ask === 'inert'
          ? createRebilderAsk({ apiKey: undefined })
          : undefined
    const { nextCalls } = await run(config(hook === undefined ? {} : { ask: hook }), req)
    expect(nextCalls).toBe(1)
    expect(req.reads).toBe(0)
  })
})
