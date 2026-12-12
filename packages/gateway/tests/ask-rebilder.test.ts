/**
 * createRebilderAsk: the connector that forwards a question to Rebilder's
 * service. Every rule is checked with an injected fetch, plus one pass
 * through the real handler.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTENT_HEADER_TOOL, type RebilderEventV0 } from '@rebilder/events'
import { createRebilderAsk, handleRequest, type GatewayConfig } from '../src/index'
import { createGatewayFetchHandler } from '../src/adapters/edge'
import { createFetchMiddleware, isAskRoute } from '../src/adapters/fetch'
import { createGatewayProxy } from '../src/adapters/next'
import { createGatewayMiddleware } from '../src/adapters/node'
import { ownRequestMark } from '../src/core/events'
import { GATEWAY_VERSION } from '../src/version'
import {
  CLAUDE_CODE_HEADERS,
  PDP_PATH,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
} from './fixtures'

const KEY = 'rblr_test_key_123'
const NONCE = 'a'.repeat(32)
const SERVICE = 'https://api.rebilder.com'

type Call = { url: string; init: RequestInit }

function stub(respond: () => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return respond()
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const ok = (body = '{"answer":"Yes."}', type = 'application/json') =>
  new Response(body, { status: 200, headers: { 'content-type': type, 'set-cookie': 'a=b' } })

function incoming(headers: Record<string, string> = {}, method = 'GET'): Request {
  return new Request(`${STORE_ORIGIN}/ask?q=hello`, { method, headers })
}

describe('createRebilderAsk: setup', () => {
  it.each([undefined, '', '   '])('answers nothing for a blank key (%j)', async (apiKey) => {
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey, fetch })
    expect(await hook(incoming(), 'hello')).toBeNull()
    expect(await hook(incoming(), '')).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it.each(['not a url', 'http://api.rebilder.com', 'ftp://x.example', ''])(
    'answers nothing for an unusable url (%j)',
    async (url) => {
      const { fetch, calls } = stub(() => ok())
      const hook = createRebilderAsk({ apiKey: KEY, url, fetch })
      expect(await hook(incoming(), 'hello')).toBeNull()
      expect(calls).toHaveLength(0)
    },
  )

  it.each(['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787'])(
    'allows plain http for %s',
    async (url) => {
      const { fetch, calls } = stub(() => ok())
      const res = await createRebilderAsk({ apiKey: KEY, url, fetch })(incoming(), 'hello')
      expect(res?.status).toBe(200)
      expect(calls[0]!.url.startsWith(url.replace(/\/$/, ''))).toBe(true)
    },
  )

  it('strips a trailing slash, keeps a path prefix and drops the query', async () => {
    const { fetch, calls } = stub(() => ok())
    await createRebilderAsk({ apiKey: KEY, url: 'https://x.example/api/?a=1#h', fetch })(
      incoming(),
      'hello',
    )
    expect(calls[0]!.url).toBe('https://x.example/api/v1/ask')
  })

  it('uses the Rebilder service by default', async () => {
    const { fetch, calls } = stub(() => ok())
    await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(calls[0]!.url).toBe(`${SERVICE}/v1/ask`)
  })
})

describe('createRebilderAsk: connection handshake', () => {
  const connect = (headers: Record<string, string> = { 'x-rebilder-connect': NONCE }) =>
    new Request(`${STORE_ORIGIN}/ask`, { headers })

  it('answers 204 when the service accepts the nonce', async () => {
    const { fetch, calls } = stub(() => new Response('{}', { status: 200 }))
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(connect(), '')
    expect(res?.status).toBe(204)
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.get(INTENT_HEADER_TOOL)).toBe('ask.forwarded')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${SERVICE}/v1/ask/connect`)
    expect(calls[0]!.init.method).toBe('POST')
    expect(calls[0]!.init.body).toBe(JSON.stringify({ nonce: NONCE, askPath: '/ask' }))
    expect(Object.fromEntries(new Headers(calls[0]!.init.headers))).toEqual({
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'x-rebilder-ask-client': `gateway/${GATEWAY_VERSION}`,
    })
  })

  it('sends the ask path the gateway names, else the path the request reached', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const hook = createRebilderAsk({ apiKey: KEY, fetch })
    await hook(connect(), '', { askPath: '/answers' })
    // A site's own wrapper that calls the hook with two arguments.
    await hook(
      new Request(`${STORE_ORIGIN}/questions/`, { headers: { 'x-rebilder-connect': NONCE } }),
      '',
    )
    expect(calls.map((call) => JSON.parse(String(call.init.body)))).toEqual([
      { nonce: NONCE, askPath: '/answers' },
      { nonce: NONCE, askPath: '/questions' },
    ])
  })

  it.each([401, 404, 500])('answers 404 when the service says %i', async (status) => {
    const { fetch } = stub(() => new Response('no', { status }))
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(connect(), '')
    expect(res?.status).toBe(404)
    expect(await res?.json()).toEqual({ error: 'not_found' })
    expect(res?.headers.get('cache-control')).toBe('no-store')
    // A made-up nonce is an ordinary visit to /ask, recorded like one.
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
  })

  it('answers 404 when the call throws', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('down')
    }) as unknown as typeof globalThis.fetch
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(connect(), '')
    expect(res?.status).toBe(404)
  })

  it.each(['short', 'G'.repeat(32), 'a'.repeat(65), 'A'.repeat(32), ''])(
    'refuses a malformed nonce (%s) with 400 and sends nothing, whatever askPage says',
    async (nonce) => {
      const { fetch, calls } = stub(() => ok())
      for (const askPage of [true, false, undefined]) {
        const res = await createRebilderAsk({ apiKey: KEY, fetch, askPage })(
          connect({ 'x-rebilder-connect': nonce }),
          '',
        )
        expect(res?.status).toBe(400)
        expect(await res?.json()).toMatchObject({ error: 'missing_query' })
      }
      expect(calls).toHaveLength(0)
    },
  )

  it('only shakes hands on GET', async () => {
    const { fetch, calls } = stub(() => ok())
    const post = new Request(`${STORE_ORIGIN}/ask`, {
      method: 'POST',
      headers: { 'x-rebilder-connect': NONCE },
    })
    expect((await createRebilderAsk({ apiKey: KEY, fetch })(post, ''))?.status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('createRebilderAsk: connecting through the gateway handler', () => {
  const shake = (path: string, headers: Record<string, string> = { 'x-rebilder-connect': NONCE }) =>
    new Request(`${STORE_ORIGIN}${path}`, { headers })
  const sentAskPaths = (calls: Call[]) =>
    calls.map((call) => (JSON.parse(String(call.init.body)) as { askPath: string }).askPath)

  it('tells Rebilder the default ask path', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const res = await handleRequest(shake('/ask'), {
      storeId: 'store_test',
      ask: createRebilderAsk({ apiKey: KEY, fetch }),
    })
    expect(res?.status).toBe(204)
    expect(sentAskPaths(calls)).toEqual(['/ask'])
  })

  it('connects a site with its own askPath, asked at /ask or at its ask path', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const cfg = {
      storeId: 'store_test',
      askPath: '/answers/',
      ask: createRebilderAsk({ apiKey: KEY, fetch }),
    }
    // A home page with no markdown copy names no ask path, so Rebilder asks
    // at /ask. The hook confirms there and names the path the site uses.
    expect((await handleRequest(shake('/ask'), cfg))?.status).toBe(204)
    expect((await handleRequest(shake('/ASK/'), cfg))?.status).toBe(204)
    expect((await handleRequest(shake('/answers'), cfg))?.status).toBe(204)
    expect(sentAskPaths(calls)).toEqual(['/answers', '/answers', '/answers'])
  })

  it('leaves every other request to /ask with the site when askPath names another address', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const cfg = {
      storeId: 'store_test',
      askPath: '/answers',
      ask: createRebilderAsk({ apiKey: KEY, fetch }),
    }
    expect(await handleRequest(shake('/ask', {}), cfg)).toBeNull()
    expect(await handleRequest(makeRequest('/ask?q=hello', CLAUDE_CODE_HEADERS), cfg)).toBeNull()
    expect(await handleRequest(shake('/ask', { 'x-rebilder-connect': 'short' }), cfg)).toBeNull()
    expect(
      await handleRequest(
        new Request(`${STORE_ORIGIN}/ask`, {
          method: 'POST',
          headers: { 'x-rebilder-connect': NONCE },
        }),
        cfg,
      ),
    ).toBeNull()
    expect(await handleRequest(shake('/ask/more'), cfg)).toBeNull()
    // The header with a question is not Rebilder's request to confirm.
    expect(await handleRequest(shake('/ask?q=hello'), cfg)).toBeNull()
    expect(await handleRequest(shake('/ask?query=hello'), cfg)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('hands /ask only to the connector, not to a hook of the site’s own', async () => {
    const seen: string[] = []
    const own = async (req: Request) => {
      seen.push(new URL(req.url).pathname)
      return new Response('ok')
    }
    const connector = createRebilderAsk({ apiKey: KEY, fetch: stub(() => ok()).fetch })
    const wrapped = async (req: Request, query: string) => connector(req, query)
    for (const ask of [own, wrapped]) {
      expect(
        await handleRequest(shake('/ask'), { storeId: 's', askPath: '/answers', ask }),
      ).toBeNull()
    }
    expect(seen).toEqual([])
    // With no key the connector is inert, and /ask stays with the site.
    expect(
      await handleRequest(shake('/ask'), {
        storeId: 's',
        askPath: '/answers',
        ask: createRebilderAsk({ apiKey: undefined }),
      }),
    ).toBeNull()
  })
})

describe('createRebilderAsk: connecting at /ask through every adapter', () => {
  // A site that has never confirmed is asked at /ask when its home page names
  // no ask path. Each adapter must hand that request to the connector while
  // askPath names another address, and the reply must name that address.
  const SITE = 'site page'
  const cfg = (fetch: typeof globalThis.fetch): GatewayConfig => ({
    storeId: 'store_test',
    askPath: '/Answers/',
    ask: createRebilderAsk({ apiKey: KEY, fetch }),
  })
  const html = () => new Response(SITE, { headers: { 'content-type': 'text/html' } })

  /** What an adapter did: the status it answered, or that the site's own page served. */
  type Outcome = { status: number; site: boolean }
  const outcome = async (res: Response): Promise<Outcome> => ({
    status: res.status,
    site: (await res.text()) === SITE,
  })

  /** Run the Node middleware on a GET: the status it wrote, or `next()` for the site. */
  function viaNode(config: GatewayConfig, request: Request): Promise<Outcome> {
    const url = new URL(request.url)
    const headers: Record<string, string> = { host: url.host }
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    const middleware = createGatewayMiddleware(config)
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        setHeader: () => res,
        end: () => {
          resolve({ status: res.statusCode, site: false })
          return res
        },
      }
      middleware({ url: `${url.pathname}${url.search}`, method: 'GET', headers }, res, () =>
        resolve({ status: 200, site: true }),
      )
    })
  }

  const adapters: [string, (config: GatewayConfig, request: Request) => Promise<Outcome>][] = [
    [
      'fetch middleware',
      async (config, request) => outcome(await createFetchMiddleware(config)(request, html)),
    ],
    [
      'edge handler',
      async (config, request) =>
        outcome(await createGatewayFetchHandler(config, { fallback: html })(request)),
    ],
    [
      'Next.js proxy',
      async (config, request) => outcome(await createGatewayProxy(config, html)(request)),
    ],
    ['Node middleware', viaNode],
  ]

  it.each(adapters)('%s: confirms at /ask and names the ask path in use', async (_name, run) => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const config = cfg(fetch)
    const shake = (
      path: string,
      headers: Record<string, string> = { 'x-rebilder-connect': NONCE },
    ) => new Request(`${STORE_ORIGIN}${path}`, { headers })
    expect(await run(config, shake('/ask'))).toEqual({ status: 204, site: false })
    // Once that confirm has recorded the ask path, Rebilder asks there.
    expect(await run(config, shake('/Answers'))).toEqual({ status: 204, site: false })
    expect(calls.map((call) => String(call.init.body))).toEqual([
      JSON.stringify({ nonce: NONCE, askPath: '/Answers' }),
      JSON.stringify({ nonce: NONCE, askPath: '/Answers' }),
    ])
    // Any other request to /ask is the site's own.
    expect(await run(config, shake('/ask', {}))).toEqual({ status: 200, site: true })
    expect(await run(config, shake('/ask?q=hello'))).toEqual({ status: 200, site: true })
    expect(calls).toHaveLength(2)
  })
})

describe('createRebilderAsk: no question', () => {
  it('answers a GET with the page saying how to ask, without a network call', async () => {
    const { fetch, calls } = stub(() => ok())
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(
      new Request(`${STORE_ORIGIN}/ask`),
      '',
    )
    expect(res?.status).toBe(200)
    // No Accept names text/markdown, so the page is labelled text/plain, as
    // the gateway labels it (core/media-type.ts).
    expect(res?.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    const body = (await res?.text()) ?? ''
    expect(body.startsWith('# Ask store.example.com\n')).toBe(true)
    expect(body).toContain(`\`GET ${STORE_ORIGIN}/ask?q={question}\``)
    // A route of the site's own names no MCP address it cannot vouch for.
    expect(body).not.toContain('/mcp')
    expect(calls).toHaveLength(0)
  })

  it('answers a POST with no question 400 without a network call', async () => {
    const { fetch, calls } = stub(() => ok())
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(
      new Request(`${STORE_ORIGIN}/ask`, { method: 'POST', body: '{}' }),
      '',
    )
    expect(res?.status).toBe(400)
    expect(res?.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
    expect(await res?.text()).toBe(
      '{"error":"missing_query","message":"Provide a non-empty question via ?q=... or JSON {\\"query\\":\\"...\\"}."}',
    )
    expect(calls).toHaveLength(0)
  })
})

describe('createRebilderAsk: a question', () => {
  it('sends exactly the documented request and nothing else from the caller', async () => {
    const { fetch, calls } = stub(() => ok())
    const req = incoming({
      cookie: 'session=secret',
      authorization: 'Bearer visitor-token',
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '203.0.113.9',
      'cf-connecting-ip': '203.0.113.9',
      'user-agent': '  ClaudeBot/1.0\u0007 ',
      referer: 'https://example.com/a\u0001b',
      'signature-agent': '"https://chatgpt.com"\u0002',
    })
    await createRebilderAsk({ apiKey: KEY, fetch })(req, 'hello')
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]!
    expect(url).toBe(`${SERVICE}/v1/ask`)
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ query: 'hello' }))
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      accept: 'application/json',
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'x-rebilder-ask-client': `gateway/${GATEWAY_VERSION}`,
      'x-rebilder-requester-user-agent': 'ClaudeBot/1.0',
      'x-rebilder-requester-referer': 'https://example.com/ab',
      'x-rebilder-requester-signature-agent': '"https://chatgpt.com"',
    })
  })

  it('omits the requester headers that are absent', async () => {
    const { fetch, calls } = stub(() => ok())
    await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.has('x-rebilder-requester-user-agent')).toBe(false)
    expect(headers.has('x-rebilder-requester-referer')).toBe(false)
    expect(headers.has('x-rebilder-requester-signature-agent')).toBe(false)
  })

  it('caps the forwarded header lengths', async () => {
    const { fetch, calls } = stub(() => ok())
    await createRebilderAsk({ apiKey: KEY, fetch })(
      incoming({
        accept: 'a'.repeat(400),
        'user-agent': 'u'.repeat(900),
        referer: 'https://x.example/' + 'r'.repeat(3000),
        'signature-agent': 's'.repeat(900),
      }),
      'hello',
    )
    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('accept')).toHaveLength(256)
    expect(headers.get('x-rebilder-requester-user-agent')).toHaveLength(512)
    expect(headers.get('x-rebilder-requester-referer')).toHaveLength(2048)
    expect(headers.get('x-rebilder-requester-signature-agent')).toHaveLength(512)
  })

  it.each([['md','md'],['MARKDOWN','md'],['JSON','json'],['arbitrary',undefined]])('keeps just the explicit public answer format %s', async (format, expected) => {
    const { fetch, calls } = stub(() => ok('Answer','text/plain; charset=utf-8'))
    const request = new Request(`${STORE_ORIGIN}/ask?q=hello&format=${format}&secret=never-forward`, {headers:{accept:'text/html'}})
    const response=await createRebilderAsk({ apiKey: KEY, fetch })(request, 'hello')
    expect(calls[0]!.url).toBe(SERVICE + '/v1/ask')
    expect(calls[0]!.init.body).toBe(JSON.stringify({query:'hello',format:expected}))
    expect(new Headers(calls[0]!.init.headers).get('accept')).toBe('text/html')
    expect(response?.headers.get('content-type')).toContain('text/plain')
    expect(await response?.text()).toBe('Answer')
  })

  it('renders an explicit HTML request locally and keeps other parameters out of the service request', async () => {
    const { fetch, calls } = stub(() => ok(JSON.stringify({
      protocol: 'nlweb/0.5', status: 'answered', query: 'hello', answer: 'Yes.', results: [],
    })))
    const request = new Request(`${STORE_ORIGIN}/ask?q=hello&format=html&secret=never-forward`, {
      headers: { accept: 'text/html' },
    })
    const response = await createRebilderAsk({ apiKey: KEY, fetch })(request, 'hello')
    expect(calls[0]!.url).toBe(SERVICE + '/v1/ask')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ query: 'hello', format: 'json' })
    expect(new Headers(calls[0]!.init.headers).get('accept')).toBe('application/json')
    expect(response?.headers.get('content-type')).toContain('text/html')
    const text = await response?.text()
    expect(text).toContain('<p>Yes.</p>')
    expect(text).not.toContain('never-forward')
  })

  it('passes the caller accept header through', async () => {
    const { fetch, calls } = stub(() => ok('# Yes', 'text/markdown'))
    await createRebilderAsk({ apiKey: KEY, fetch })(incoming({ accept: 'text/markdown' }), 'hello')
    expect(new Headers(calls[0]!.init.headers).get('accept')).toBe('text/markdown')
  })

  it('maps a 200 JSON answer and copies no other service header', async () => {
    const { fetch } = stub(() => ok())
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.status).toBe(200)
    expect(await res?.text()).toBe('{"answer":"Yes."}')
    expect(res?.headers.get('content-type')).toBe('application/json')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.get('vary')).toBe('Accept')
    expect(res?.headers.get(INTENT_HEADER_TOOL)).toBe('ask.forwarded')
    expect(res?.headers.has('set-cookie')).toBe(false)
  })

  it('maps a 200 markdown answer', async () => {
    const { fetch } = stub(() => ok('# Yes\n', 'text/markdown; charset=utf-8'))
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await res?.text()).toBe('# Yes\n')
  })

  it('defaults the content type of a 200 without one', async () => {
    const { fetch } = stub(
      () => new Response('{}', { status: 200, headers: { 'content-type': '' } }),
    )
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.headers.get('content-type')).toBe('application/json; charset=utf-8')
  })

  it('passes a 400 through without an intent header', async () => {
    const { fetch } = stub(
      () =>
        new Response('{"error":"bad"}', {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.status).toBe(400)
    expect(await res?.text()).toBe('{"error":"bad"}')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
  })

  it.each([
    ['120', '120'],
    ['1', '1'],
    ['86400', '86400'],
    ['0', '60'],
    ['86401', '60'],
    ['soon', '60'],
    ['1.5', '60'],
    [null, '60'],
  ])('maps a 429 with retry-after %j to %s', async (given, expected) => {
    const { fetch } = stub(
      () =>
        new Response('x', { status: 429, headers: given === null ? {} : { 'retry-after': given } }),
    )
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.status).toBe(429)
    expect(res?.headers.get('retry-after')).toBe(expected)
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
    expect(await res?.json()).toEqual({
      error: 'rate_limited',
      message: 'Too many questions right now. Try again shortly.',
    })
  })

  it('answers a question the service finds too long with 400, not a retry', async () => {
    const { fetch } = stub(() => new Response('{"error":"payload_too_large"}', { status: 413 }))
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'x'.repeat(70_000))
    expect(res?.status).toBe(400)
    expect(res?.headers.has('retry-after')).toBe(false)
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(await res?.json()).toEqual({
      error: 'query_too_long',
      message: 'The question is too long. Ask it in fewer words.',
    })
  })

  const unavailable = async (res: Response | null) => {
    expect(res?.status).toBe(503)
    expect(res?.headers.get('retry-after')).toBe('30')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
    expect(await res?.json()).toEqual({
      error: 'unavailable',
      message: 'Answers are unavailable right now. Try again shortly.',
    })
  }

  it.each([401, 403, 404, 500, 502])('maps a %i to 503', async (status) => {
    const { fetch } = stub(() => new Response('x', { status }))
    await unavailable(await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello'))
  })

  it('maps a thrown fetch to 503 and never leaks the key', async () => {
    const fetch = vi.fn(async () => {
      throw new Error(`failed with ${KEY}`)
    }) as unknown as typeof globalThis.fetch
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(await res?.clone().text()).not.toContain(KEY)
    await unavailable(res)
  })

  it('gives up after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi.fn(
        (_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      ) as unknown as typeof globalThis.fetch
      const pending = createRebilderAsk({ apiKey: KEY, fetch, timeoutMs: 1000 })(
        incoming(),
        'hello',
      )
      await vi.advanceTimersByTimeAsync(999)
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(2)
      await unavailable(await pending)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up when the reply starts and then stalls', async () => {
    vi.useFakeTimers()
    try {
      // Headers arrive at once; the body never does, until the request is aborted.
      const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"answer":'))
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof globalThis.fetch
      const pending = createRebilderAsk({ apiKey: KEY, fetch, timeoutMs: 1000 })(
        incoming(),
        'hello',
      )
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(2)
      await unavailable(await pending)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cannot have its key or client label replaced by a forwarded header', async () => {
    const { fetch, calls } = stub(() => ok())
    await createRebilderAsk({ apiKey: KEY, fetch })(
      incoming({ authorization: 'Bearer stolen', 'x-rebilder-ask-client': 'other' }),
      'hello',
    )
    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(headers.get('x-rebilder-ask-client')).toBe(`gateway/${GATEWAY_VERSION}`)
  })

  it('clamps the timeout to 500..15000 and falls back to 4000 when not finite', async () => {
    const timeoutFor = async (timeoutMs: number): Promise<number> => {
      const spy = vi.spyOn(globalThis, 'setTimeout')
      const { fetch } = stub(() => ok())
      await createRebilderAsk({ apiKey: KEY, fetch, timeoutMs })(incoming(), 'hello')
      const delay = spy.mock.calls[0]![1] as number
      spy.mockRestore()
      return delay
    }
    expect(await timeoutFor(10)).toBe(500)
    expect(await timeoutFor(999_999)).toBe(15_000)
    expect(await timeoutFor(Number.NaN)).toBe(4000)
    expect(await timeoutFor(2500)).toBe(2500)
  })

  it('treats a body over 1 MiB as a failure', async () => {
    const big = 'x'.repeat(1_048_577)
    const { fetch } = stub(() => ok(big))
    await unavailable(await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello'))
  })

  it('accepts a body of exactly 1 MiB', async () => {
    const { fetch } = stub(() => ok('x'.repeat(1_048_576)))
    const res = await createRebilderAsk({ apiKey: KEY, fetch })(incoming(), 'hello')
    expect(res?.status).toBe(200)
  })

  it('returns responses with mutable headers', async () => {
    const { fetch } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch })
    for (const res of [
      await hook(incoming(), 'hello'),
      await hook(incoming(), ''),
      await hook(
        new Request(`${STORE_ORIGIN}/ask`, { headers: { 'x-rebilder-connect': NONCE } }),
        '',
      ),
    ]) {
      expect(() => res!.headers.delete(INTENT_HEADER_TOOL)).not.toThrow()
    }
  })
})

describe('createRebilderAsk: through the gateway handler', () => {
  it('serves the forwarded answer, hides the intent header and records the tool', async () => {
    const { fetch } = stub(() => ok('{"answer":"Hi."}'))
    const events: RebilderEventV0[] = []
    const res = await handleRequest(makeRequest('/ask?q=hello', CLAUDE_CODE_HEADERS), {
      storeId: 'store_test',
      sources: pathMatchedSources(),
      ask: createRebilderAsk({ apiKey: KEY, fetch }),
      onEvent: (event) => {
        events.push(event)
      },
    })
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({ answer: 'Hi.' })
    expect(res?.headers.has(INTENT_HEADER_TOOL)).toBe(false)
    expect(events).toHaveLength(1)
    expect(events[0]!.request.intent_signals).toMatchObject({ tool: 'ask.forwarded' })
  })
})

describe('createRebilderAsk: with no key, through the gateway handler', () => {
  const config = (apiKey: string | undefined, fetch: typeof globalThis.fetch) => ({
    storeId: 'store_test',
    sources: pathMatchedSources(),
    ask: createRebilderAsk({ apiKey, fetch }),
    askInvitation: true,
    interceptSearch: true,
  })

  it('advertises no ask address and leaves /ask to the site', async () => {
    const { fetch, calls } = stub(() => ok())
    const page = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config('', fetch))
    expect(page?.status).toBe(200)
    expect(page?.headers.get('link') ?? '').not.toContain('service-desc')
    expect(await page?.text()).not.toContain('answers questions directly')

    expect(
      await handleRequest(makeRequest('/ask?q=hello', CLAUDE_CODE_HEADERS), config('', fetch)),
    ).toBeNull()
    // A search address is not taken over either.
    expect(
      await handleRequest(makeRequest('/search?q=hello', CLAUDE_CODE_HEADERS), config('', fetch)),
    ).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('advertises nothing with no key, even with askPath set', async () => {
    const { fetch, calls } = stub(() => ok())
    const keyless = { ...config('', fetch), askPath: '/answers' }
    const page = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), keyless)
    expect(page?.headers.get('link') ?? '').not.toContain('service-desc')
    expect(await page?.text()).not.toContain('answers questions directly')
    expect(
      await handleRequest(makeRequest('/answers?q=hello', CLAUDE_CODE_HEADERS), keyless),
    ).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('knows the inert hook from another copy of the package in the same bundle', async () => {
    // What a second copy (CommonJS beside an ES module) hands back with no key.
    const otherCopy = Object.assign(async () => null, {
      [Symbol.for('@rebilder/gateway.inert-ask')]: true,
    })
    const cfg = { ...config(KEY, stub(() => ok()).fetch), ask: otherCopy }
    const page = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), cfg)
    expect(page?.headers.get('link') ?? '').not.toContain('service-desc')
    expect(await handleRequest(makeRequest('/ask?q=hello', CLAUDE_CODE_HEADERS), cfg)).toBeNull()
  })

  it('advertises the ask address once the key is set', async () => {
    const { fetch } = stub(() => ok())
    const page = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config(KEY, fetch))
    expect(page?.headers.get('link')).toContain('</ask>; rel="service-desc"')
    expect(await page?.text()).toContain(
      `This site answers questions directly. Ask at ${STORE_ORIGIN}/ask?q=your+question`,
    )
  })
})

describe('ownRequestMark', () => {
  it('marks the install probe and the page reader', () => {
    expect(ownRequestMark('rebilder-install-check/0.1')).toEqual({
      diagnostic: true,
      siteIndex: false,
    })
    expect(ownRequestMark('rebilder-index/1')).toEqual({ diagnostic: false, siteIndex: true })
    expect(ownRequestMark('Mozilla/5.0')).toEqual({ diagnostic: false, siteIndex: false })
    expect(ownRequestMark(null)).toEqual({ diagnostic: false, siteIndex: false })
  })

  it('records site-index events through the handler, ahead of page-read', async () => {
    const events: RebilderEventV0[] = []
    const cfg = {
      storeId: 'store_test',
      sources: pathMatchedSources(),
      onEvent: (event: RebilderEventV0) => {
        events.push(event)
      },
    }
    await handleRequest(
      makeRequest('/products/x', { accept: 'text/markdown', 'user-agent': 'rebilder-index/1.0' }),
      cfg,
    )
    expect(events.at(-1)!.request.intent_signals).toMatchObject({ diagnostic: 'site-index' })
    await handleRequest(
      makeRequest('/products/x', {
        accept: 'text/markdown',
        'user-agent': 'rebilder-install-check/1',
      }),
      cfg,
    )
    expect(events.at(-1)!.request.intent_signals).toMatchObject({ diagnostic: 'install-check' })
  })
})

/** No host the hook recognises, whatever the machine running the tests sets. */
function onUnknownHost(): void {
  beforeEach(() => {
    vi.stubEnv('VERCEL', '')
    vi.stubEnv('FLY_APP_NAME', '')
    vi.stubEnv('NETLIFY', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })
}

describe('createRebilderAsk: one client cannot use up the site’s questions', () => {
  onUnknownHost()
  const from = (headers: Record<string, string>) => incoming(headers)
  const ask = async (hook: ReturnType<typeof createRebilderAsk>, headers: Record<string, string>) =>
    (await hook(from(headers), 'hello'))!

  it('answers 429 itself past 30 questions a minute from one address, and sends nothing', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-04T10:00:00Z'))
      const { fetch, calls } = stub(() => ok())
      const hook = createRebilderAsk({ apiKey: KEY, fetch })
      for (let i = 0; i < 30; i += 1) {
        expect((await ask(hook, { 'x-real-ip': '198.51.100.1' })).status).toBe(200)
      }
      vi.setSystemTime(new Date('2026-12-04T10:00:20Z'))
      const refused = await ask(hook, { 'x-real-ip': '198.51.100.1' })
      expect(refused.status).toBe(429)
      expect(refused.headers.get('retry-after')).toBe('40')
      expect(refused.headers.get('cache-control')).toBe('no-store')
      expect(refused.headers.has(INTENT_HEADER_TOOL)).toBe(false)
      expect(await refused.json()).toEqual({
        error: 'rate_limited',
        message: 'Too many questions right now. Try again shortly.',
      })
      expect(calls).toHaveLength(30)
      // Another client is still answered.
      expect((await ask(hook, { 'x-real-ip': '198.51.100.2' })).status).toBe(200)
      // Asking again while refused neither restarts nor stretches the minute:
      // the wait still counts down from the first question at 10:00:00.
      vi.setSystemTime(new Date('2026-12-04T10:00:50Z'))
      const again = await ask(hook, { 'x-real-ip': '198.51.100.1' })
      expect(again.status).toBe(429)
      expect(again.headers.get('retry-after')).toBe('10')
      vi.setSystemTime(new Date('2026-12-04T10:01:00Z'))
      expect((await ask(hook, { 'x-real-ip': '198.51.100.1' })).status).toBe(200)
      expect(calls).toHaveLength(32)
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts a visitor behind a CDN by the CDN’s header, never by the edge address others share', async () => {
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch })
    // Cloudflare in front of a host that writes the connecting address into
    // x-real-ip: that header holds the CDN's edge, shared by many visitors.
    const edge = '172.68.0.1'
    for (let i = 0; i < 30; i += 1) {
      await ask(hook, { 'cf-connecting-ip': '198.51.100.7', 'x-real-ip': edge })
    }
    expect(
      (await ask(hook, { 'cf-connecting-ip': '198.51.100.7', 'x-real-ip': edge })).status,
    ).toBe(429)
    const other = await ask(hook, { 'cf-connecting-ip': '203.0.113.50', 'x-real-ip': edge })
    expect(other.status).toBe(200)
    expect(calls).toHaveLength(31)
  })

  it('never counts by an x-real-ip that may be a proxy’s, so no visitor uses up another’s questions', async () => {
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    const edge = '172.68.0.1'
    // A CDN that sets none of the listed headers, in front of a host that
    // writes the connecting address into x-real-ip and x-forwarded-for
    // (CloudFront in front of Vercel): the CDN names itself in Via.
    const cdn = {
      'x-real-ip': edge,
      'x-forwarded-for': edge,
      via: '1.1 abc.cloudfront.net (CloudFront)',
    }
    // A load balancer in front of an nginx that writes X-Real-IP $remote_addr:
    // the visitor is earlier in x-forwarded-for.
    const balancer = (visitor: string) => ({
      'x-real-ip': edge,
      'x-forwarded-for': `${visitor}, ${edge}`,
    })
    for (let i = 0; i < 3; i += 1) {
      expect((await ask(hook, cdn)).status).toBe(200)
      expect((await ask(hook, balancer('198.51.100.7'))).status).toBe(200)
      expect((await ask(hook, balancer('203.0.113.50'))).status).toBe(200)
    }
    expect(calls).toHaveLength(9)
    // With nothing in front, the host's own x-real-ip is the visitor's, alone
    // or equal to x-forwarded-for (Vercel sets both to the same address).
    expect(
      (await ask(hook, { 'x-real-ip': '198.51.100.8', 'x-forwarded-for': '198.51.100.8' })).status,
    ).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '198.51.100.8' })).status).toBe(429)
    // A CDN header still counts the visitor even when a proxy is named.
    const behind = { 'cf-connecting-ip': '198.51.100.9', via: '1.1 proxy', 'x-real-ip': edge }
    expect((await ask(hook, behind)).status).toBe(200)
    expect((await ask(hook, behind)).status).toBe(429)
  })

  it('takes the first address header present, in order from the CDN in', async () => {
    const { fetch } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    expect((await ask(hook, { 'x-real-ip': '10.0.0.1', 'fly-client-ip': '10.0.0.2' })).status).toBe(
      200,
    )
    // Counted under fly-client-ip, which comes before x-real-ip.
    expect((await ask(hook, { 'fly-client-ip': '10.0.0.2' })).status).toBe(429)
    expect((await ask(hook, { 'x-real-ip': '10.0.0.1' })).status).toBe(200)
    expect(
      (await ask(hook, { 'true-client-ip': '10.0.0.3', 'x-nf-client-connection-ip': '10.0.0.1' }))
        .status,
    ).toBe(200)
    expect((await ask(hook, { 'true-client-ip': '10.0.0.3' })).status).toBe(429)
    // The known cost: on a host that leaves cf-connecting-ip alone, a client
    // that writes one gets a count of its own. clientKey is the way to name
    // the one header the host sets.
    expect((await ask(hook, { 'cf-connecting-ip': 'x', 'x-real-ip': '10.0.0.1' })).status).toBe(200)
  })

  it('counts an IPv6 address by its /64, and an IPv4-mapped address as the IPv4 one', async () => {
    const { fetch } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 2 })
    expect((await ask(hook, { 'x-real-ip': '2001:db8:1:2::1' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '2001:0DB8:0001:0002:ffff:1:2:3' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '[2001:db8:1:2::9]' })).status).toBe(429)
    // The next /64 is another client.
    expect((await ask(hook, { 'x-real-ip': '2001:db8:1:3::1' })).status).toBe(200)

    expect((await ask(hook, { 'x-real-ip': '::ffff:198.51.100.1' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '198.51.100.1' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '198.51.100.1' })).status).toBe(429)
    // Anything that is not an IPv6 address is counted as written.
    for (let i = 0; i < 2; i += 1) {
      expect((await ask(hook, { 'x-real-ip': '198.51.100.2:443' })).status).toBe(200)
    }
    expect((await ask(hook, { 'x-real-ip': '198.51.100.2' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '2001:db8::1::2' })).status).toBe(200)
  })

  it('cannot spend another visitor’s count by naming their address in another header', async () => {
    const { fetch } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 2 })
    // The attacker writes the victim's address into a header this host does not set.
    for (let i = 0; i < 5; i += 1) {
      await ask(hook, { 'x-real-ip': '198.51.100.66', 'cf-connecting-ip': '198.51.100.7' })
    }
    expect((await ask(hook, { 'x-real-ip': '198.51.100.7' })).status).toBe(200)
  })

  it('counts nothing for a request that carries no client address', async () => {
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 2 })
    for (let i = 0; i < 5; i += 1) expect((await ask(hook, {})).status).toBe(200)
    // x-forwarded-for is not read: a visitor writes its first entry.
    for (let i = 0; i < 5; i += 1) {
      expect((await ask(hook, { 'x-forwarded-for': '198.51.100.1' })).status).toBe(200)
    }
    expect(calls).toHaveLength(10)
  })

  it('takes a clientKey of the site’s own, and counts nothing when it throws', async () => {
    const { fetch } = stub(() => ok())
    const keyed = createRebilderAsk({
      apiKey: KEY,
      fetch,
      clientLimit: 1,
      clientKey: (req) => req.headers.get('x-site-client') ?? undefined,
    })
    expect((await ask(keyed, { 'x-site-client': 'a', 'x-real-ip': '1.1.1.1' })).status).toBe(200)
    expect((await ask(keyed, { 'x-site-client': 'a', 'x-real-ip': '2.2.2.2' })).status).toBe(429)
    expect((await ask(keyed, { 'x-site-client': 'b', 'x-real-ip': '1.1.1.1' })).status).toBe(200)

    const throwing = createRebilderAsk({
      apiKey: KEY,
      fetch,
      clientLimit: 1,
      clientKey: () => {
        throw new Error('no')
      },
    })
    expect((await ask(throwing, { 'x-real-ip': '1.1.1.1' })).status).toBe(200)
    expect((await ask(throwing, { 'x-real-ip': '1.1.1.1' })).status).toBe(200)
  })

  it('turns off with clientLimit: 0', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 200 }))
    const off = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 0 })
    const address = { 'x-real-ip': '198.51.100.1' }
    for (let i = 0; i < 40; i += 1) {
      expect((await ask(off, address)).status).toBe(200)
      const shake = new Request(`${STORE_ORIGIN}/ask`, {
        headers: { ...address, 'x-rebilder-connect': NONCE },
      })
      expect((await off(shake, ''))!.status).toBe(204)
    }
    expect(calls).toHaveLength(80)
  })

  it('counts each request to confirm the connection before sending it, and no empty question', async () => {
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 2 })
    const address = { 'x-real-ip': '198.51.100.1' }
    const shake = () =>
      new Request(`${STORE_ORIGIN}/ask`, { headers: { ...address, 'x-rebilder-connect': NONCE } })
    // The first one still connects.
    expect((await hook(shake(), ''))!.status).toBe(204)
    expect((await hook(shake(), ''))!.status).toBe(204)
    // A visitor who keeps sending empty questions with a nonce is refused, and
    // the service hears nothing more.
    for (let i = 0; i < 20; i += 1) {
      const refused = (await hook(shake(), ''))!
      expect(refused.status).toBe(429)
      expect(refused.headers.get('retry-after')).toMatch(/^\d+$/)
    }
    expect(calls).toHaveLength(2)
    // An empty question with no nonce sends nothing and is not counted: it
    // gets the page saying how to ask.
    expect((await hook(from(address), ''))!.status).toBe(200)
    // The same count holds the client's questions.
    expect((await ask(hook, address)).status).toBe(429)
    expect((await ask(hook, { 'x-real-ip': '198.51.100.2' })).status).toBe(200)
    expect(calls).toHaveLength(3)
  })
})

describe('createRebilderAsk: the default client key on a host it recognises', () => {
  onUnknownHost()
  const ask = async (hook: ReturnType<typeof createRebilderAsk>, headers: Record<string, string>) =>
    (await hook(incoming(headers), 'hello'))!

  it('on Vercel, a forged cf-connecting-ip that changes every time still lands in one count', async () => {
    vi.stubEnv('VERCEL', '1')
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    // Vercel writes x-forwarded-for and x-real-ip itself and passes the rest on.
    const visitor = (i: number) => ({
      'x-real-ip': '203.0.113.9',
      'x-forwarded-for': '203.0.113.9',
      'cf-connecting-ip': `198.51.100.${i}`,
      'true-client-ip': `198.51.101.${i}`,
      'fly-client-ip': `198.51.102.${i}`,
      'x-nf-client-connection-ip': `198.51.103.${i}`,
      via: '1.1 made-up',
    })
    expect((await ask(hook, visitor(0))).status).toBe(200)
    for (let i = 1; i < 6; i += 1) expect((await ask(hook, visitor(i))).status).toBe(429)
    expect(calls).toHaveLength(1)
    // Another visitor has a count of their own, an IPv6 one by its /64.
    expect((await ask(hook, { 'x-real-ip': '203.0.113.10' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '2001:db8:1:2::1' })).status).toBe(200)
    expect((await ask(hook, { 'x-real-ip': '2001:db8:1:2::9' })).status).toBe(429)
    // Without Vercel's header nothing else is read, so nothing is counted.
    for (let i = 0; i < 3; i += 1) {
      expect((await ask(hook, { 'cf-connecting-ip': '198.51.100.200' })).status).toBe(200)
    }
  })

  // Their documentation does not say a header the visitor sent is replaced,
  // so these hosts keep the order for any other host, and a site there sets
  // clientKey.
  it.each([
    ['Fly.io', 'FLY_APP_NAME', 'my-store', 'fly-client-ip'],
    ['Netlify', 'NETLIFY', 'true', 'x-nf-client-connection-ip'],
  ])('on %s, keeps the order for any other host', async (_host, name, value, header) => {
    vi.stubEnv(name, value)
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    // The platform's proxy names itself in Via, which does not stop this count.
    const own = { [header]: '203.0.113.9', via: '2 proxy' }
    expect((await ask(hook, own)).status).toBe(200)
    expect((await ask(hook, own)).status).toBe(429)
    // A CDN header comes first, as on any other host: each value it carries
    // is a count of its own.
    for (let i = 1; i < 4; i += 1) {
      expect((await ask(hook, { ...own, 'cf-connecting-ip': `198.51.100.${i}` })).status).toBe(200)
    }
    expect(calls).toHaveLength(4)
    // With clientKey the site names the client itself.
    const keyed = createRebilderAsk({
      apiKey: KEY,
      fetch,
      clientLimit: 1,
      clientKey: (req) => req.headers.get('x-site-client') ?? undefined,
    })
    const site = { ...own, 'x-site-client': 'visitor-1' }
    expect((await ask(keyed, { ...site, 'cf-connecting-ip': '198.51.100.1' })).status).toBe(200)
    expect((await ask(keyed, { ...site, 'cf-connecting-ip': '198.51.100.2' })).status).toBe(429)
  })

  it('on Cloudflare Workers, counts by cf-connecting-ip alone', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' })
    // The runtime decides, even beside a stray platform variable.
    vi.stubEnv('VERCEL', '1')
    const { fetch, calls } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    const visitor = (i: number) => ({
      'cf-connecting-ip': '203.0.113.9',
      'x-real-ip': `198.51.100.${i}`,
      'true-client-ip': `198.51.101.${i}`,
    })
    expect((await ask(hook, visitor(0))).status).toBe(200)
    for (let i = 1; i < 4; i += 1) expect((await ask(hook, visitor(i))).status).toBe(429)
    for (let i = 0; i < 3; i += 1) {
      expect((await ask(hook, { 'x-real-ip': '198.51.100.50' })).status).toBe(200)
    }
    expect(calls).toHaveLength(4)
  })

  it('keeps the order from the CDN in on any other host', async () => {
    const { fetch } = stub(() => ok())
    const hook = createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1 })
    const vercelShaped = { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' }
    expect((await ask(hook, vercelShaped)).status).toBe(200)
    expect((await ask(hook, vercelShaped)).status).toBe(429)
    // A CDN header comes first, so this one is counted on its own.
    expect((await ask(hook, { ...vercelShaped, 'cf-connecting-ip': '198.51.100.1' })).status).toBe(
      200,
    )
  })

  it('uses the site’s clientKey on a host it recognises', async () => {
    vi.stubEnv('VERCEL', '1')
    const { fetch } = stub(() => ok())
    // Cloudflare in front of Vercel: x-real-ip is Cloudflare's, shared by many.
    const hook = createRebilderAsk({
      apiKey: KEY,
      fetch,
      clientLimit: 1,
      clientKey: (req) => req.headers.get('cf-connecting-ip') ?? undefined,
    })
    const edge = '172.68.0.1'
    expect(
      (await ask(hook, { 'x-real-ip': edge, 'cf-connecting-ip': '198.51.100.1' })).status,
    ).toBe(200)
    expect(
      (await ask(hook, { 'x-real-ip': edge, 'cf-connecting-ip': '198.51.100.2' })).status,
    ).toBe(200)
    expect(
      (await ask(hook, { 'x-real-ip': edge, 'cf-connecting-ip': '198.51.100.1' })).status,
    ).toBe(429)
  })
})

describe('createRebilderAsk: a posted question too long to read', () => {
  const askConfig = (fetch: typeof globalThis.fetch) => ({
    storeId: 'store_test',
    sources: pathMatchedSources(),
    ask: createRebilderAsk({ apiKey: KEY, fetch }),
  })
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request(`${STORE_ORIGIN}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    } as RequestInit)
  const long = JSON.stringify({ query: 'x'.repeat(70_000) })

  it.each([
    ['a body with no length', () => post(long)],
    ['a body whose length says so', () => post(long, { 'content-length': String(long.length) })],
    [
      'a streamed body',
      () =>
        post(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const bytes = new TextEncoder().encode(long)
              controller.enqueue(bytes.subarray(0, 30_000))
              controller.enqueue(bytes.subarray(30_000))
              controller.close()
            },
          }),
        ),
    ],
  ])('answers %s with query_too_long and sends nothing', async (_name, request) => {
    const { fetch, calls } = stub(() => ok())
    const res = await handleRequest(request(), askConfig(fetch))
    expect(res?.status).toBe(400)
    expect(await res?.json()).toEqual({
      error: 'query_too_long',
      message: 'The question is too long. Ask it in fewer words.',
    })
    expect(calls).toHaveLength(0)
  })

  it('still answers missing_query for a posted body with no question', async () => {
    const { fetch, calls } = stub(() => ok())
    const res = await handleRequest(post('{"note":"hi"}'), askConfig(fetch))
    expect(res?.status).toBe(400)
    expect(await res?.json()).toMatchObject({ error: 'missing_query' })
    expect(calls).toHaveLength(0)
  })
})

describe('isAskRoute: what a host hands the gateway', () => {
  const live = (extra: Record<string, unknown> = {}) => ({
    storeId: 'store_test',
    ask: createRebilderAsk({ apiKey: KEY, fetch: stub(() => ok()).fetch }),
    ...extra,
  })
  const at = (path: string) => new URL(`${STORE_ORIGIN}${path}`)

  it('matches the ask path the way the gateway routes it', () => {
    expect(isAskRoute(live(), 'POST', at('/ask'))).toBe(true)
    expect(isAskRoute(live(), 'post', at('/ASK/'))).toBe(true)
    expect(isAskRoute(live(), 'GET', at('/ask?q=hi'))).toBe(true)
    expect(isAskRoute(live(), 'PUT', at('/ask'))).toBe(false)
    expect(isAskRoute(live(), 'POST', at('/cart'))).toBe(false)
    expect(isAskRoute(live(), 'POST', at('/ask/more'))).toBe(false)
  })

  it('follows a configured askPath', () => {
    const cfg = live({ askPath: '/questions' })
    expect(isAskRoute(cfg, 'POST', at('/questions'))).toBe(true)
    expect(isAskRoute(cfg, 'POST', at('/Questions/'))).toBe(true)
    expect(isAskRoute(cfg, 'POST', at('/ask'))).toBe(false)
  })

  it('takes nothing with no live hook', () => {
    expect(isAskRoute({ storeId: 's' }, 'POST', at('/ask'))).toBe(false)
    expect(isAskRoute({ storeId: 's', askPath: '/ask' }, 'POST', at('/ask'))).toBe(false)
    expect(
      isAskRoute(
        { storeId: 's', ask: createRebilderAsk({ apiKey: undefined }) },
        'POST',
        at('/ask'),
      ),
    ).toBe(false)
  })

  it('agrees with the gateway on every case above', async () => {
    const { fetch } = stub(() => ok())
    const cfg = live({ askPath: '/questions', ask: createRebilderAsk({ apiKey: KEY, fetch }) })
    for (const [method, path] of [
      ['POST', '/questions'],
      ['POST', '/QUESTIONS/'],
      ['POST', '/ask'],
      ['GET', '/questions?q=hi'],
    ] as const) {
      const req = new Request(`${STORE_ORIGIN}${path}`, {
        method,
        ...(method === 'POST' ? { body: '{"query":"hi"}' } : {}),
        headers: { 'content-type': 'application/json' },
      })
      const served = await handleRequest(req, cfg)
      expect(served !== null, `${method} ${path}`).toBe(isAskRoute(cfg, method, at(path)))
    }
  })
})
