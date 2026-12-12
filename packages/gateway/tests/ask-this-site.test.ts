/**
 * How an agent learns it can ask a site directly: llms.txt and `/mcp` once the
 * site turns them on (`rebilder init` writes both), the `describedby` link on
 * HTML pages, the invitation on by default with the connector, the page
 * `GET /ask` returns without a question, and the addresses under a Shopify
 * app proxy.
 *
 * THE RULE: an update never takes over an address on a customer's site. A
 * site that updates the package without touching its config keeps serving
 * whatever it served at `/llms.txt` and `/mcp`. Content only agents read (the
 * invitation, the page at the ask address) is on by default.
 *
 * The agent-facing texts are pinned in full here. Other implementations port
 * them (core/discovery.ts); a change to any of them shows up as a diff below.
 */
import { createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { INTENT_HEADER_TOOL, type RebilderEventV0 } from '@rebilder/events'
import {
  askThisSite,
  createRebilderAsk,
  handleRequest,
  llmsTxtLink,
  LLMS_TXT_TYPE,
  type GatewayConfig,
} from '../src/index'
import { createGatewayFetchHandler } from '../src/adapters/edge/index'
import { createFetchMiddleware, isMcpRoute } from '../src/adapters/fetch/index'
import { createGatewayProxy, llmsTxtLink as nextLlmsTxtLink } from '../src/adapters/next/index'
import {
  createGatewayMiddleware,
  type NodeRequestLike,
  type NodeResponseLike,
} from '../src/adapters/node/index'
import { createShopifyAppProxyHandler } from '../src/adapters/shopify/index'
import { markdownAddress } from '../src/core/ask'
import { howToAskPage, siteAgentAddresses } from '../src/core/discovery'
import {
  BROWSER_CHROME_HEADERS,
  CLAUDE_CODE_HEADERS,
  PDP_PATH,
  PROTOCOL_CLIENT_HEADERS,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
} from './fixtures'

const KEY = 'rblr_test_key_123'
const SERVICE = 'https://api.rebilder.com'
const PLAIN_AGENT = { 'user-agent': 'python-httpx/0.27.0', accept: 'text/plain' }

type Call = { url: string; init: RequestInit }

function stub(respond: () => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return respond()
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

function collect(): { events: RebilderEventV0[]; onEvent: (event: RebilderEventV0) => void } {
  const events: RebilderEventV0[] = []
  return { events, onEvent: (event) => void events.push(event) }
}

function connector(fetch?: typeof globalThis.fetch) {
  return createRebilderAsk({ apiKey: KEY, fetch: fetch ?? stub(() => new Response('{}')).fetch })
}

/** A site as `rebilder init` writes it: page copies, llms.txt, MCP, the connector. */
function liveSite(overrides: Partial<GatewayConfig> = {}, fetch?: typeof globalThis.fetch) {
  return {
    storeId: 'store_test',
    pages: true,
    llmsTxt: true,
    mcp: true,
    ask: connector(fetch),
    ...overrides,
  } satisfies GatewayConfig
}

/** A site that updated the package and changed nothing in its config. */
function updatedSite(overrides: Partial<GatewayConfig> = {}, fetch?: typeof globalThis.fetch) {
  return {
    storeId: 'store_test',
    pages: true,
    ask: connector(fetch),
    ...overrides,
  } satisfies GatewayConfig
}

const EXPECTED_SECTION = [
  '## Ask this site',
  '',
  "- [Ask a question](https://store.example.com/ask?q={question}): Get an answer from this site's own pages, with the page each part came from. Answers are JSON; send `Accept: text/markdown` for Markdown. To post instead, send `{\"query\": \"...\"}` to the same address.",
  '- [MCP server](https://store.example.com/mcp): Call the `ask_business` tool with your question.',
  "- Pages as Markdown: request a page's own address with `Accept: text/markdown`.",
].join('\n')

const EXPECTED_ASK_PAGE = `# Ask store.example.com

This site answers questions from its own pages and names the page each part of the answer came from.

## Ask

\`GET https://store.example.com/ask?q={question}\`

Example: https://store.example.com/ask?q=What+do+you+offer%3F

Answers are JSON. Send \`Accept: text/markdown\` for Markdown, or POST \`{"query": "..."}\` to the same address. A question the pages do not answer gets the status \`unanswered\`.

## MCP

Connect to https://store.example.com/mcp and call the \`ask_business\` tool with your question.
`

/** The same page on a site that names no MCP server: it ends after the answer formats. */
const ASK_PAGE_WITHOUT_MCP = EXPECTED_ASK_PAGE.slice(0, EXPECTED_ASK_PAGE.indexOf('\n## MCP'))

const EXPECTED_INVITATION =
  'This site answers questions directly. Ask at https://store.example.com/ask?q=your+question for an answer from its own pages.'

const OWN_LLMS_TXT = '# My own llms.txt\n'
const ownSite = () =>
  vi.fn(async (req?: Request) => {
    const path = req === undefined ? '' : new URL(req.url).pathname
    if (path === '/mcp') return new Response('my own mcp page', { status: 200 })
    return new Response(OWN_LLMS_TXT, { headers: { 'content-type': 'text/plain' } })
  })

describe('an update takes over no address on the site', () => {
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const llms = () => makeRequest('/llms.txt', PLAIN_AGENT)
  const mcp = () =>
    new Request(`${STORE_ORIGIN}/mcp`, { method: 'POST', headers: PROTOCOL_CLIENT_HEADERS, body: rpc })

  it('leaves /llms.txt and /mcp to the site in every adapter while the config is unchanged', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const config = updatedSite({}, fetch)
    expect(await handleRequest(llms(), config)).toBeNull()
    expect(await handleRequest(mcp(), config)).toBeNull()

    const site = ownSite()
    const fetched = await createFetchMiddleware(config)(llms(), () => site(llms()))
    expect(await fetched.text()).toBe(OWN_LLMS_TXT)
    const posted = await createFetchMiddleware(config)(mcp(), () => site(mcp()))
    expect(await posted.text()).toBe('my own mcp page')

    const edge = createGatewayFetchHandler(config, { fallback: (req) => site(req) })
    expect(await (await edge(llms())).text()).toBe(OWN_LLMS_TXT)
    expect(await (await edge(mcp())).text()).toBe('my own mcp page')

    const proxy = createGatewayProxy(config, (req) => site(req))
    expect(await (await proxy(llms())).text()).toBe(OWN_LLMS_TXT)
    expect(await (await proxy(mcp())).text()).toBe('my own mcp page')

    const node = await runNode(config, nodeRequest('/llms.txt', PLAIN_AGENT), { trustProxy: true })
    expect(node.nextCalls).toBe(1)

    expect(calls).toHaveLength(0)
  })

  it('names neither address and adds no describedby link to its pages', async () => {
    const config = updatedSite()
    const page = await createFetchMiddleware(config)(
      makeRequest('/about', BROWSER_CHROME_HEADERS),
      async () => new Response('<h1>about</h1>', { headers: { 'content-type': 'text/html' } }),
    )
    expect(page.headers.get('link') ?? '').not.toContain('describedby')
    expect(llmsTxtLink(config, `${STORE_ORIGIN}/about`)).toBeNull()
    const ask = await (await handleRequest(makeRequest('/ask', PLAIN_AGENT), config))?.text()
    expect(ask).not.toContain('/mcp')
    expect(ask).not.toContain('llms.txt')
  })

  it('keeps what agents alone read: the invitation and the page at the ask address', async () => {
    const config = updatedSite({ sources: pathMatchedSources() })
    const copy = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config)
    expect(await copy?.text()).toContain(EXPECTED_INVITATION)
    const page = await handleRequest(makeRequest('/ask', PLAIN_AGENT), config)
    expect(page?.status).toBe(200)
    expect(await page?.text()).toBe(ASK_PAGE_WITHOUT_MCP)
  })
})

describe('/llms.txt', () => {
  it('is served with the ask section once the site turns it on', async () => {
    const res = await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), liveSite())
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res?.text()).toBe(`# store.example.com\n\n${EXPECTED_SECTION}\n`)
  })

  it('serves the site’s own file where the adapter sees it first, and makes one on a 404', async () => {
    const config = liveSite()
    const own = ownSite()
    const fetched = await createFetchMiddleware(config)(makeRequest('/llms.txt', PLAIN_AGENT), () => own())
    expect(await fetched.text()).toBe(OWN_LLMS_TXT)
    expect(own).toHaveBeenCalledTimes(1)
    const edge = await createGatewayFetchHandler(config, { fallback: () => own() })(
      makeRequest('/llms.txt', PLAIN_AGENT),
    )
    expect(await edge.text()).toBe(OWN_LLMS_TXT)
    expect(own).toHaveBeenCalledTimes(2)

    const missing = vi.fn(async () => new Response('not found', { status: 404 }))
    const made = await createFetchMiddleware(config)(makeRequest('/llms.txt', PLAIN_AGENT), missing)
    expect(await made.text()).toContain(EXPECTED_SECTION)
    const edgeMade = await createGatewayFetchHandler(config, { fallback: missing })(
      makeRequest('/llms.txt', PLAIN_AGENT),
    )
    expect(await edgeMade.text()).toContain(EXPECTED_SECTION)
    expect(missing).toHaveBeenCalledTimes(2)
  })

  // A client that holds the site's file asks again with its validator. The
  // site answers 304; the gateway's file there would replace the site's own in
  // that client's cache.
  it('passes on the site’s 304 to a client revalidating its copy of the site’s file', async () => {
    const config = liveSite()
    const site = vi.fn(async (req: Request) =>
      req.headers.get('if-none-match') === '"own-1"'
        ? new Response(null, { status: 304, headers: { etag: '"own-1"' } })
        : new Response(OWN_LLMS_TXT, {
            headers: { 'content-type': 'text/plain; charset=utf-8', etag: '"own-1"' },
          }),
    )
    const revalidate = () =>
      new Request(`${STORE_ORIGIN}/llms.txt`, {
        headers: { ...PLAIN_AGENT, 'if-none-match': '"own-1"' },
      })
    const fetched = await createFetchMiddleware(config)(revalidate(), () => site(revalidate()))
    const edge = await createGatewayFetchHandler(config, { fallback: (req) => site(req) })(
      revalidate(),
    )
    for (const res of [fetched, edge]) {
      expect(res.status).toBe(304)
      expect(res.headers.get('etag')).toBe('"own-1"')
      expect(await res.text()).toBe('')
    }
    expect(site).toHaveBeenCalledTimes(2)
  })

  // A host with a catch-all route (a single-page app, a rewrite of every path
  // to index.html) answers 200 with its HTML shell at /llms.txt. That page is
  // not the site's llms.txt: only a 2xx that is not HTML is.
  const typed = (type: string, init: ResponseInit = {}) => ({
    ...init,
    headers: { 'content-type': type },
  })
  const SITE_ANSWERS: Array<[string, 'own' | 'made', () => Response]> = [
    [
      '200 text/html',
      'made',
      () => new Response('<!doctype html><div id="root"></div>', typed('text/html; charset=utf-8')),
    ],
    [
      '200 application/xhtml+xml',
      'made',
      () => new Response('<html></html>', typed('application/xhtml+xml')),
    ],
    ['200 text/plain', 'own', () => new Response(OWN_LLMS_TXT, typed('text/plain; charset=utf-8'))],
    [
      '200 with no content type',
      'own',
      () => {
        const res = new Response(OWN_LLMS_TXT)
        res.headers.delete('content-type')
        return res
      },
    ],
    ['404', 'made', () => new Response('not found', typed('text/plain', { status: 404 }))],
    ['500', 'made', () => new Response('<h1>error</h1>', typed('text/html', { status: 500 }))],
    [
      '302',
      'made',
      () => new Response(null, { status: 302, headers: { location: `${STORE_ORIGIN}/` } }),
    ],
  ]

  it.each(SITE_ANSWERS)(
    'where the site answers %s, the fetch middleware and the edge handler serve the %s file',
    async (_label, expected, answer) => {
      const config = liveSite()
      const cancelled: string[] = []
      // The site's answer, with a body that records being cancelled.
      const site = (who: string) =>
        vi.fn(async () => {
          const res = answer()
          if (res.body === null) return res
          const reader = res.body.getReader()
          const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
              const { done, value } = await reader.read()
              if (done) controller.close()
              else controller.enqueue(value)
            },
            cancel: async () => {
              cancelled.push(who)
              await reader.cancel()
            },
          })
          return new Response(body, { status: res.status, headers: res.headers })
        })

      const fetchSite = site('fetch')
      const fetched = await createFetchMiddleware(config)(
        makeRequest('/llms.txt', PLAIN_AGENT),
        fetchSite,
      )
      const edgeSite = site('edge')
      const edge = await createGatewayFetchHandler(config, { fallback: edgeSite })(
        makeRequest('/llms.txt', PLAIN_AGENT),
      )
      expect(fetchSite).toHaveBeenCalledTimes(1)
      expect(edgeSite).toHaveBeenCalledTimes(1)

      for (const res of [fetched, edge]) {
        expect(res.status).toBe(200)
        if (expected === 'own') {
          expect(await res.text()).toBe(OWN_LLMS_TXT)
        } else {
          expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
          expect(await res.text()).toBe(`# store.example.com\n\n${EXPECTED_SECTION}\n`)
        }
      }
      // A site answer the gateway does not send has its body released.
      const withBody = answer().body !== null
      expect(cancelled.sort()).toEqual(expected === 'made' && withBody ? ['edge', 'fetch'] : [])
    },
  )

  it('is answered before the site’s routes by the Next proxy and the Node middleware', async () => {
    const config = liveSite()
    const own = ownSite()
    const proxied = await createGatewayProxy(config, () => own())(makeRequest('/llms.txt', PLAIN_AGENT))
    expect(await proxied.text()).toContain(EXPECTED_SECTION)
    const { res, nextCalls } = await runNode(config, nodeRequest('/llms.txt', PLAIN_AGENT), {
      trustProxy: true,
    })
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(EXPECTED_SECTION)
    expect(own).not.toHaveBeenCalled()
  })

  it('is off with llmsTxt unset or false', async () => {
    const plain = { storeId: 'store_test', sources: pathMatchedSources() }
    expect(await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), plain)).toBeNull()
    const off = liveSite({ llmsTxt: false })
    expect(await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), off)).toBeNull()
  })

  it('says only what is true: no section when the site serves none of it', async () => {
    const res = await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), {
      storeId: 'store_test',
      llmsTxt: {
        siteName: 'Acme Outdoors',
        description: 'Trail footwear and gear.',
        sections: [{ title: 'Guides', links: [{ title: 'Sizing', url: `${STORE_ORIGIN}/sizing` }] }],
      },
    })
    expect(await res?.text()).toBe(
      [
        '# Acme Outdoors',
        '',
        '> Trail footwear and gear.',
        '',
        '## Guides',
        '',
        `- [Sizing](${STORE_ORIGIN}/sizing)`,
        '',
      ].join('\n'),
    )
  })

  it('names markdown pages where the sources answer them and the owner says so', async () => {
    const res = await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), {
      storeId: 'store_test',
      sources: pathMatchedSources(),
      llmsTxt: { pagesAsMarkdown: true },
    })
    expect(await res?.text()).toBe(
      [
        '# store.example.com',
        '',
        '## Read this site',
        '',
        "- Pages as Markdown: request a page's own address with `Accept: text/markdown`.",
        '',
      ].join('\n'),
    )
    const not = await handleRequest(
      makeRequest('/llms.txt', PLAIN_AGENT),
      liveSite({ llmsTxt: { pagesAsMarkdown: false } }),
    )
    expect(await not?.text()).not.toContain('Pages as Markdown')
  })

  it('records each read as rebilder.com does: html-variant, not-applicable, 200, at its own address', async () => {
    const { events, onEvent } = collect()
    await handleRequest(makeRequest('/llms.txt?utm=x', PLAIN_AGENT), liveSite({ onEvent }))
    expect(events).toHaveLength(1)
    expect(events[0]!.response).toMatchObject({
      path: 'html-variant',
      source: 'llms-txt',
      coverage: 'not-applicable',
      status: 200,
    })
    expect(events[0]!.request.url).toBe(`${STORE_ORIGIN}/llms.txt`)
  })

  it('records the file at the address it is served at, under a mount and a configured origin', async () => {
    const { events, onEvent } = collect()
    // Behind a mount the gateway is handed the path without it, as under an
    // app proxy; the file's address is the public one.
    await handleRequest(
      new Request('https://internal.example/llms.txt', { headers: PLAIN_AGENT }),
      liveSite({ onEvent, mountPath: '/shop', pages: { origin: STORE_ORIGIN } }),
    )
    expect(events[0]!.request.url).toBe(`${STORE_ORIGIN}/shop/llms.txt`)
  })

  it('keeps the body for a minute and still records every read', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z') })
    try {
      const catalog = vi.fn(async () => null)
      const { events, onEvent } = collect()
      const config = liveSite({ onEvent, sources: { catalog } })
      const read = async () =>
        (await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), config))?.text()
      const first = await read()
      const second = await read()
      expect(second).toBe(first)
      expect(catalog).toHaveBeenCalledTimes(1)
      expect(events).toHaveLength(2)
      vi.setSystemTime(new Date('2026-12-10T12:01:01Z'))
      await read()
      expect(catalog).toHaveBeenCalledTimes(2)
      expect(events).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives Rebilder’s page reader the file without the section, never stored by a shared cache', async () => {
    const res = await handleRequest(
      makeRequest('/llms.txt', { 'user-agent': 'rebilder-index/1.0 (+https://rebilder.com)' }),
      liveSite(),
    )
    expect(await res?.text()).toBe('# store.example.com\n')
    expect(res?.headers.get('cache-control')).toBe('private, no-store')
    // Everyone else's copy may be kept, and is checked each time.
    const agent = await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), liveSite())
    expect(agent?.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
  })

  it('answers HEAD without a body, and keeps a denied agent denied', async () => {
    const head = await handleRequest(
      new Request(`${STORE_ORIGIN}/llms.txt`, { method: 'HEAD', headers: PLAIN_AGENT }),
      liveSite(),
    )
    expect(head?.status).toBe(200)
    expect(await head?.text()).toBe('')

    const denied = await handleRequest(
      makeRequest('/llms.txt', CLAUDE_CODE_HEADERS),
      liveSite({ access: { rules: [{ subject: '*', action: 'deny' }] } }),
    )
    expect(denied?.status).toBe(403)
  })
})

describe('Link: rel="describedby" on HTML pages', () => {
  const config = (overrides: Partial<GatewayConfig> = {}) =>
    liveSite({
      sources: {
        ...pathMatchedSources(),
        match: (url) => (url.pathname === PDP_PATH ? 'product' : null),
      },
      ...overrides,
    })
  const html = (headers: Record<string, string> = {}) => async () =>
    new Response('<h1>page</h1>', { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } })

  it('sits beside rel="alternate", with the type llms.txt is really served with', async () => {
    const res = await createFetchMiddleware(config())(makeRequest(PDP_PATH, BROWSER_CHROME_HEADERS), html())
    const link = res.headers.get('link') ?? ''
    expect(link).toContain(`<${STORE_ORIGIN}${PDP_PATH}>; rel="alternate"; type="text/markdown"`)
    expect(link).toContain(`<${STORE_ORIGIN}/llms.txt>; rel="describedby"; type="${LLMS_TXT_TYPE}"`)
    const served = await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), config())
    const servedType = (served?.headers.get('content-type') ?? '').split(';')[0]
    expect(link).toContain(`rel="describedby"; type="${servedType}"`)
  })

  it('goes on HTML only, never on a response whose type the adapter cannot see', async () => {
    const json = await createFetchMiddleware(config())(
      makeRequest('/api/thing', BROWSER_CHROME_HEADERS),
      async () => Response.json({ ok: true }),
    )
    expect(json.headers.get('link') ?? '').not.toContain('describedby')

    const proxied = await createGatewayProxy(config(), html())(makeRequest('/about', BROWSER_CHROME_HEADERS))
    expect(proxied.headers.get('link')).toBe(
      `<${STORE_ORIGIN}/llms.txt>; rel="describedby"; type="text/plain"`,
    )
    // NextResponse.next() carries no type: the page names llms.txt in its head.
    const untyped = await createGatewayProxy(config(), () => new Response(null))(
      makeRequest('/about', BROWSER_CHROME_HEADERS),
    )
    expect(untyped.headers.get('link')).toBeNull()

    const { res, nextCalls } = await runNode(config(), nodeRequest(PDP_PATH, BROWSER_CHROME_HEADERS))
    expect(nextCalls).toBe(1)
    expect(res.headers['link']).toContain('rel="alternate"')
    expect(res.headers['link']).not.toContain('rel="describedby"')
  })

  it('never adds a second one beside the site’s own', async () => {
    for (const own of [
      '</guide.txt>; rel="describedby"',
      '</guide.txt>; rel=describedby',
      '</guide.txt>; REL="alternate DescribedBy"; type="text/plain"',
    ]) {
      const res = await createFetchMiddleware(config())(
        makeRequest('/about', BROWSER_CHROME_HEADERS),
        html({ link: own }),
      )
      const link = res.headers.get('link') ?? ''
      expect(link).toContain(own)
      expect(link).not.toContain('/llms.txt')
    }
  })

  it('keeps the site’s other relations and adds its own after them', async () => {
    const res = await createFetchMiddleware(config())(
      makeRequest('/about', BROWSER_CHROME_HEADERS),
      html({ link: '</style.css>; rel="preload"; as="style"' }),
    )
    expect(res.headers.get('link')).toBe(
      `</style.css>; rel="preload"; as="style", <${STORE_ORIGIN}/llms.txt>; rel="describedby"; type="text/plain"`,
    )
  })

  it('is not claimed for a file the gateway does not serve', async () => {
    const res = await createFetchMiddleware(config({ llmsTxt: false }))(
      makeRequest(PDP_PATH, BROWSER_CHROME_HEADERS),
      html(),
    )
    expect(res.headers.get('link')).not.toContain('describedby')
  })

  it('has a matching <link> for the page head', () => {
    const expected = { rel: 'describedby', type: 'text/plain', href: `${STORE_ORIGIN}/llms.txt` }
    expect(llmsTxtLink(config(), `${STORE_ORIGIN}/about`)).toEqual(expected)
    expect(nextLlmsTxtLink(config(), `${STORE_ORIGIN}/about`)).toEqual(expected)
    expect(llmsTxtLink(config({ llmsTxt: false }), STORE_ORIGIN)).toBeNull()
    expect(llmsTxtLink(updatedSite(), STORE_ORIGIN)).toBeNull()
    expect(llmsTxtLink(config(), 'not a url')).toBeNull()
  })
})

describe('the addresses come from the site, never from a request’s Host', () => {
  const HOSTILE = 'https://shop.example";rel="evil",x.example'
  const sources = {
    ...pathMatchedSources(),
    match: (url: URL) => (url.pathname === PDP_PATH ? ('product' as const) : null),
  }

  it('builds every address on publicOrigin when it is set', async () => {
    const config = liveSite({ sources, publicOrigin: STORE_ORIGIN })
    const llms = await handleRequest(
      new Request('https://evil.example/llms.txt', { headers: PLAIN_AGENT }),
      config,
    )
    expect(await llms?.text()).toBe(`# store.example.com\n\n${EXPECTED_SECTION}\n`)
    const page = await handleRequest(
      new Request('https://evil.example/ask', { headers: PLAIN_AGENT }),
      config,
    )
    expect(await page?.text()).toBe(EXPECTED_ASK_PAGE)
    const copy = await handleRequest(
      new Request(`https://evil.example${PDP_PATH}`, { headers: CLAUDE_CODE_HEADERS }),
      config,
    )
    expect(await copy?.text()).toContain(EXPECTED_INVITATION)
    const html = await createFetchMiddleware(config)(
      new Request(`https://evil.example${PDP_PATH}`, { headers: BROWSER_CHROME_HEADERS }),
      async () => new Response('<h1>p</h1>', { headers: { 'content-type': 'text/html' } }),
    )
    // The alternate is the page's own address as requested; what the gateway
    // names for the site is on the site's address.
    expect(html.headers.get('link')).toContain(`<${STORE_ORIGIN}/llms.txt>; rel="describedby"`)
    expect(html.headers.get('link')).not.toContain('evil.example/llms.txt')
    expect(askThisSite(config, 'https://evil.example/')?.address).toBe(`${STORE_ORIGIN}/ask`)
  })

  it('ignores a publicOrigin that is not an https address', async () => {
    for (const publicOrigin of [
      'http://localhost:3000',
      'https://user:secret@www.example.com',
      'www.example.com',
    ]) {
      const llms = await handleRequest(
        makeRequest('/llms.txt', PLAIN_AGENT),
        liveSite({ publicOrigin }),
      )
      expect(await llms?.text(), publicOrigin).toContain('https://store.example.com/ask?q=')
    }
  })

  // `pages.origin` says where the gateway reads pages from. A site can point
  // it at an address agents should never be given: its platform's own host
  // behind a CDN, or a server on a private network.
  it('never gives agents the address pages are read from', async () => {
    const READ_FROM = 'https://app-7f3a.internal-host.example'
    const config = liveSite({ sources, pages: { origin: READ_FROM } })
    const llms = await (await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), config))?.text()
    expect(llms).toBe(`# store.example.com\n\n${EXPECTED_SECTION}\n`)
    const page = await (await handleRequest(makeRequest('/ask', PLAIN_AGENT), config))?.text()
    expect(page).toBe(EXPECTED_ASK_PAGE)
    const copy = await (
      await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config)
    )?.text()
    expect(copy).toContain(EXPECTED_INVITATION)
    const html = await createFetchMiddleware(config)(
      makeRequest(PDP_PATH, BROWSER_CHROME_HEADERS),
      async () => new Response('<h1>p</h1>', { headers: { 'content-type': 'text/html' } }),
    )
    expect(html.headers.get('link')).toContain(`<${STORE_ORIGIN}/llms.txt>; rel="describedby"`)
    expect(askThisSite(config, `${STORE_ORIGIN}/`)?.address).toBe(`${STORE_ORIGIN}/ask`)
    expect(llmsTxtLink(config, `${STORE_ORIGIN}/`)?.href).toBe(`${STORE_ORIGIN}/llms.txt`)
    for (const text of [llms, page, copy, html.headers.get('link')]) {
      expect(text).not.toContain('internal-host.example')
    }
    // With both set, each does its own job.
    const both = liveSite({
      sources,
      pages: { origin: READ_FROM },
      publicOrigin: 'https://www.acme.example',
    })
    const named = await (await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), both))?.text()
    expect(named).toContain('https://www.acme.example/ask?q={question}')
    expect(named).not.toContain('internal-host.example')
  })

  it('builds every address on the public address, ahead of pages.origin and the request', async () => {
    // Requests arrive under a name customers never see; the site says which
    // address they use.
    const config = liveSite({
      sources,
      publicOrigin: STORE_ORIGIN,
      pages: { origin: 'https://origin.example' },
    })
    const llms = await handleRequest(
      new Request('https://internal.example/llms.txt', { headers: PLAIN_AGENT }),
      config,
    )
    expect(await llms?.text()).toBe(`# store.example.com\n\n${EXPECTED_SECTION}\n`)
    const page = await handleRequest(
      new Request('https://internal.example/ask', { headers: PLAIN_AGENT }),
      config,
    )
    expect(await page?.text()).toBe(EXPECTED_ASK_PAGE)
    const copy = await handleRequest(
      new Request(`https://internal.example${PDP_PATH}`, { headers: CLAUDE_CODE_HEADERS }),
      config,
    )
    const body = await copy?.text()
    expect(body).toContain(EXPECTED_INVITATION)
    expect(body).not.toContain('origin.example/ask')
    const html = await createFetchMiddleware(config)(
      new Request(`https://internal.example${PDP_PATH}`, { headers: BROWSER_CHROME_HEADERS }),
      async () => new Response('<h1>p</h1>', { headers: { 'content-type': 'text/html' } }),
    )
    expect(html.headers.get('link')).toContain(`<${STORE_ORIGIN}/llms.txt>; rel="describedby"`)
    expect(askThisSite(config, 'https://internal.example/')?.address).toBe(`${STORE_ORIGIN}/ask`)
    expect(llmsTxtLink(config, 'https://internal.example/')?.href).toBe(`${STORE_ORIGIN}/llms.txt`)
  })

  it('takes only the origin of the public address, and only when it is https', async () => {
    const withPath = liveSite({ publicOrigin: 'https://acme.example/shop?x=1#top' })
    expect(askThisSite(withPath, `${STORE_ORIGIN}/`)?.address).toBe('https://acme.example/ask')

    for (const publicOrigin of [
      'http://acme.example',
      'acme.example',
      'javascript:alert(1)',
      'https://user:secret@acme.example',
      '',
    ]) {
      const config = liveSite({ publicOrigin })
      const llms = await (await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), config))?.text()
      expect(llms, publicOrigin).toContain('https://store.example.com/ask?q=')
      expect(llms, publicOrigin).not.toContain('acme.example')
    }
  })

  it('records a read of llms.txt where the request arrived, not on the public address', async () => {
    const { events, onEvent } = collect()
    const config = liveSite({
      onEvent,
      pages: false,
      mountPath: '/apps/rebilder',
      publicOrigin: 'https://acme.example',
    })
    const res = await handleRequest(
      new Request('https://acme.myshopify.com/llms.txt', { headers: PLAIN_AGENT }),
      config,
    )
    expect(await res?.text()).toContain('(https://acme.example/apps/rebilder/ask?q={question})')
    expect(events).toHaveLength(1)
    expect(events[0]!.request.url).toBe('https://acme.myshopify.com/apps/rebilder/llms.txt')
  })

  it('adds no Link header for a host holding a quote, semicolon or comma', async () => {
    for (const origin of [HOSTILE, 'https://a;b.example', 'https://a,b.example', 'https://a"b.example']) {
      const page = await createFetchMiddleware(liveSite({ sources }))(
        new Request(`${origin}${PDP_PATH}`, { headers: BROWSER_CHROME_HEADERS }),
        async () => new Response('<h1>p</h1>', { headers: { 'content-type': 'text/html' } }),
      )
      expect(page.headers.get('link')).toBeNull()
      expect(page.headers.get('vary')).toContain('Accept')
      const copy = await handleRequest(
        new Request(`${origin}${PDP_PATH}`, { headers: CLAUDE_CODE_HEADERS }),
        liveSite({ sources }),
      )
      expect(copy?.status).toBe(200)
      expect(copy?.headers.get('link') ?? '').not.toContain('rel="canonical"')
      expect(copy?.headers.get('link') ?? '').not.toContain('evil')
    }
  })

  it('percent-encodes the characters that end a markdown link or code span, as WordPress does', () => {
    expect(markdownAddress('https://a(b)c<d>e f`g.example/ask')).toBe(
      'https://a%28b%29c%3Cd%3Ee%20f%60g.example/ask',
    )
    expect(markdownAddress(markdownAddress('https://a(b).example/ask'))).toBe(
      'https://a%28b%29.example/ask',
    )
    expect(markdownAddress('https://shop.example/ask')).toBe('https://shop.example/ask')
  })

  // `(`, `)` and a backtick survive in a URL's host; `<`, `>` and a space do
  // not, so those cannot come from a request.
  it.each([
    ['(', '%28'],
    [')', '%29'],
    ['`', '%60'],
  ])('writes a host holding %s into markdown as %s', async (char, encoded) => {
    const raw = `https://sh${char}op.example`
    const safe = `https://sh${encoded}op.example`
    const host = `sh${char}op.example`
    const config = liveSite({ sources })
    const section = EXPECTED_SECTION.replaceAll(STORE_ORIGIN, safe)

    const llms = await handleRequest(new Request(`${raw}/llms.txt`, { headers: PLAIN_AGENT }), config)
    expect(await llms?.text()).toBe(`# ${host}\n\n${section}\n`)
    const page = await handleRequest(new Request(`${raw}/ask`, { headers: PLAIN_AGENT }), config)
    expect(await page?.text()).toBe(
      EXPECTED_ASK_PAGE.replaceAll(STORE_ORIGIN, safe).replace(
        '# Ask store.example.com',
        `# Ask ${host}`,
      ),
    )
    const copy = await handleRequest(
      new Request(`${raw}${PDP_PATH}`, { headers: CLAUDE_CODE_HEADERS }),
      config,
    )
    expect(await copy?.text()).toContain(EXPECTED_INVITATION.replace(STORE_ORIGIN, safe))

    // The Node middleware builds the request's address from its Host header.
    const { res } = await runNode(
      config,
      nodeRequest('/llms.txt', { ...PLAIN_AGENT, host }),
      { trustProxy: true },
    )
    expect(res.body).toBe(`# ${host}\n\n${section}\n`)
  })
})

describe('the invitation in the markdown copy', () => {
  const sources = pathMatchedSources()

  it('is there by default once the connector has a key, and gone when the owner turns it off', async () => {
    const on = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), liveSite({ sources }))
    const invited = await on?.text()
    expect(invited).toContain(EXPECTED_INVITATION)
    expect(invited).toContain('[What do you offer?](https://store.example.com/ask?q=What+do+you+offer%3F&format=md)')
    const off = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      liveSite({ sources, askInvitation: false }),
    )
    expect(await off?.text()).not.toContain('answers questions directly')
    // Only the markdown copy changes: a person gets the site's own page.
    expect(
      await handleRequest(makeRequest(PDP_PATH, BROWSER_CHROME_HEADERS), liveSite({ sources })),
    ).toBeNull()
  })

  it('is not added without a key', async () => {
    const res = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), {
      storeId: 'store_test',
      sources,
      ask: createRebilderAsk({ apiKey: undefined }),
    })
    expect(await res?.text()).not.toContain('answers questions directly')
  })

  // The line says the answer comes from the site's own pages. The connector
  // does that. What a hook of the site's own answers from, or a route behind
  // a bare askPath, is the site's to say, as for the page at the ask address.
  it('waits for the site to turn it on for a hook of its own or a bare askPath', async () => {
    const ownHook = {
      storeId: 'store_test',
      sources,
      ask: async () => new Response('{"answer":"from somewhere else"}'),
    } satisfies GatewayConfig
    const barePath = { storeId: 'store_test', sources, askPath: '/ask' } satisfies GatewayConfig
    for (const config of [ownHook, barePath]) {
      const quiet = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config)
      expect(quiet?.status).toBe(200)
      expect(await quiet?.text()).not.toContain('answers questions directly')
      // The address is still advertised to a client that reads headers.
      expect(quiet?.headers.get('link')).toContain('rel="service-desc"')
      const on = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), {
        ...config,
        askInvitation: true,
      })
      const copy = await on?.text()
      expect(copy).toContain(EXPECTED_INVITATION)
      expect(copy).not.toContain('&format=md')
    }
  })

  it('stays on for the connector when its own askPage option is off', async () => {
    const res = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), {
      storeId: 'store_test',
      sources,
      ask: createRebilderAsk({
        apiKey: KEY,
        askPage: false,
        fetch: stub(() => new Response('{}')).fetch,
      }),
    })
    expect(await res?.text()).toContain(EXPECTED_INVITATION)
  })
})

describe('the connector’s own page is the gateway’s page', () => {
  // The site this config describes: public at one address, served under a
  // mount, with MCP on, behind a host whose name needs escaping in markdown.
  const config = () =>
    liveSite({ mountPath: '/shop', publicOrigin: 'https://www.acme.example' })
  const through = new URL('https://app(1).platform.example/ask')

  it('hands the hook the addresses it names', async () => {
    const seen: unknown[] = []
    const own = {
      storeId: 'store_test',
      mountPath: '/shop',
      publicOrigin: 'https://www.acme.example',
      ask: async (_req: Request, _query: string, context?: unknown) => {
        seen.push(context)
        return new Response('ok')
      },
    } satisfies GatewayConfig
    await handleRequest(new Request(`${through.href}?q=hours`, { headers: PLAIN_AGENT }), own)
    expect(seen).toEqual([
      {
        askPath: '/ask',
        askPage: false,
        addresses: siteAgentAddresses(own, through),
      },
    ])
    expect((seen[0] as { addresses: { ask: string } }).addresses.ask).toBe(
      'https://www.acme.example/shop/ask',
    )
  })

  it('writes the gateway’s page from the addresses the gateway hands it', async () => {
    const site = config()
    const addresses = siteAgentAddresses(site, through)
    const fromGateway = await (
      await handleRequest(new Request(through, { headers: PLAIN_AGENT }), site)
    )?.text()
    const fromHook = await (
      await site.ask(new Request(through), '', { askPath: '/ask', askPage: true, addresses })
    )?.text()
    expect(fromHook).toBe(fromGateway)
    expect(fromHook).toBe(howToAskPage(addresses))
    // The public address, the mount and the MCP server, none of which the
    // request names.
    expect(fromHook).toContain('`GET https://www.acme.example/shop/ask?q={question}`')
    expect(fromHook).toContain('Connect to https://www.acme.example/shop/mcp and call')
    expect(fromHook).not.toContain('platform.example')
  })

  it('called from a route of the site’s own, names the request’s address, made safe for markdown', async () => {
    const res = await connector()(new Request('https://a(b)c`d.example/ask'), '')
    const body = (await res?.text()) ?? ''
    const safe = 'https://a%28b%29c%60d.example/ask'
    expect(body).toContain(`\`GET ${safe}?q={question}\``)
    expect(body).toContain(`Example: ${safe}?q=What+do+you+offer%3F`)
    expect(body).not.toContain('a(b)c`d.example/ask')
    // No config to read there: no mount, and no MCP address it cannot vouch for.
    expect(body).not.toContain('## MCP')
  })
})

describe('GET /ask without a question', () => {
  it('answers 200 with the page saying how to ask, sends nothing, and records a visit', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const { events, onEvent } = collect()
    const res = await handleRequest(makeRequest('/ask', PLAIN_AGENT), liveSite({ onEvent }, fetch))
    expect(res?.status).toBe(200)
    // The agent did not name text/markdown, so the page is labelled text/plain.
    expect(res?.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res?.headers.get('cache-control')).toBe('no-store')
    expect(await res?.text()).toBe(EXPECTED_ASK_PAGE)
    expect(calls).toHaveLength(0)
    expect(events).toHaveLength(1)
    // Recorded like a read of llms.txt, with its own tool, so a view of the
    // page is never counted as a question or an answer.
    expect(events[0]!.response).toMatchObject({
      path: 'html-variant',
      coverage: 'not-applicable',
      status: 200,
    })
    expect(events[0]!.request.intent_signals).toEqual({ tool: 'ask.page' })
  })

  it('leaves out MCP when the owner turns it off, and treats an empty q as no question', async () => {
    const res = await handleRequest(makeRequest('/ask?q=%20', PLAIN_AGENT), liveSite({ mcp: false }))
    expect(await res?.text()).toBe(
      ASK_PAGE_WITHOUT_MCP,
    )
  })

  it('still answers a posted empty question with 400, and still confirms a connection', async () => {
    const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
    const config = liveSite({}, fetch)
    const posted = await handleRequest(
      new Request(`${STORE_ORIGIN}/ask`, { method: 'POST', headers: PLAIN_AGENT, body: '{}' }),
      config,
    )
    expect(posted?.status).toBe(400)
    const shake = await handleRequest(
      new Request(`${STORE_ORIGIN}/ask`, { headers: { 'x-rebilder-connect': 'a'.repeat(32) } }),
      config,
    )
    expect(shake?.status).toBe(204)
    expect(calls.map((call) => call.url)).toEqual([`${SERVICE}/v1/ask/connect`])
  })

  it('leaves a hook of the site’s own its empty question unless the site asks for the page', async () => {
    const own = {
      storeId: 'store_test',
      ask: async (_req: Request, query: string) => new Response(`hook:${query}`),
      askPath: '/answers',
    }
    const passed = await handleRequest(makeRequest('/answers', PLAIN_AGENT), own)
    expect(await passed?.text()).toBe('hook:')
    const res = await handleRequest(makeRequest('/answers', PLAIN_AGENT), { ...own, askPage: true })
    const body = (await res?.text()) ?? ''
    expect(body).toContain('`GET https://store.example.com/answers?q={question}`')
    expect(body).not.toContain('## MCP')
  })

  it('askPage: false restores the 400, in the config and as a hook option', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const inConfig = await handleRequest(
      makeRequest('/ask', PLAIN_AGENT),
      liveSite({ askPage: false }, fetch),
    )
    expect(inConfig?.status).toBe(400)
    expect(await inConfig?.json()).toMatchObject({ error: 'missing_query' })

    const onHook = { storeId: 'store_test', ask: createRebilderAsk({ apiKey: KEY, fetch, askPage: false }) }
    const viaHook = await handleRequest(makeRequest('/ask', PLAIN_AGENT), onHook)
    expect(viaHook?.status).toBe(400)
    // The site's config decides over the hook's option when it is set.
    const overridden = await handleRequest(makeRequest('/ask', PLAIN_AGENT), { ...onHook, askPage: true })
    expect(overridden?.status).toBe(200)
    expect(calls).toHaveLength(0)
  })

  it.each([true, false, undefined])(
    'refuses a malformed connection nonce with 400 (askPage: %s)',
    async (askPage) => {
      const { fetch, calls } = stub(() => new Response(null, { status: 204 }))
      for (const nonce of ['short', 'G'.repeat(32), '']) {
        const res = await handleRequest(
          new Request(`${STORE_ORIGIN}/ask`, { headers: { 'x-rebilder-connect': nonce } }),
          liveSite(askPage === undefined ? {} : { askPage }, fetch),
        )
        expect(res?.status).toBe(400)
      }
      expect(calls).toHaveLength(0)
    },
  )
})

describe('/mcp is forwarded to Rebilder once the site turns it on', () => {
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const post = (headers: Record<string, string> = PROTOCOL_CLIENT_HEADERS, body = rpc) =>
    new Request(`${STORE_ORIGIN}/mcp`, { method: 'POST', headers, body })

  it('forwards the body with the site key, and records the visit without a question', async () => {
    const { fetch, calls } = stub(
      () =>
        new Response('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-1',
            'x-rebilder-intent-tool': 'mcp.tools/list',
            'set-cookie': 'a=b',
          },
        }),
    )
    const { events, onEvent } = collect()
    const res = await handleRequest(
      post({
        ...PROTOCOL_CLIENT_HEADERS,
        cookie: 'session=secret',
        authorization: 'Bearer visitor-token',
        'mcp-protocol-version': '2025-06-18',
      }),
      liveSite({ onEvent }, fetch),
    )
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res?.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
    expect(res?.headers.get('mcp-session-id')).toBe('sess-1')
    expect(res?.headers.get('set-cookie')).toBeNull()
    expect(res?.headers.get(INTENT_HEADER_TOOL)).toBeNull()

    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]!
    expect(url).toBe(`${SERVICE}/v1/mcp`)
    expect(init.method).toBe('POST')
    expect(init.body).toBe(rpc)
    const sent = init.headers as Record<string, string>
    expect(sent.authorization).toBe(`Bearer ${KEY}`)
    expect(sent['mcp-protocol-version']).toBe('2025-06-18')
    expect(sent.accept).toBe('application/json, text/event-stream')
    expect(Object.values(sent).join(' ')).not.toContain('secret')
    expect(Object.values(sent).join(' ')).not.toContain('visitor-token')

    expect(events).toHaveLength(1)
    expect(events[0]!.response.path).toBe('protocol')
    expect(events[0]!.request.intent_signals).toEqual({ tool: 'mcp.forwarded' })
  })

  it('is on with mcp: true in the config or on the connector, and false turns it off', async () => {
    const ok = () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { headers: { 'content-type': 'application/json' } })
    const { fetch, calls } = stub(ok)
    const onHook = {
      storeId: 'store_test',
      ask: createRebilderAsk({ apiKey: KEY, fetch, mcp: true }),
    }
    expect((await handleRequest(post(), onHook))?.status).toBe(200)
    expect(await handleRequest(post(), { ...onHook, mcp: false })).toBeNull()
    expect(await handleRequest(post(), liveSite({ mcp: false }, fetch))).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('passes /mcp to the site without a key, and names no MCP server there', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const noKey = {
      storeId: 'store_test',
      pages: true,
      llmsTxt: true,
      mcp: true,
      ask: createRebilderAsk({ apiKey: '', fetch }),
    }
    expect(await handleRequest(post(), noKey)).toBeNull()
    expect(calls).toHaveLength(0)
    const txt = await (await handleRequest(makeRequest('/llms.txt', PLAIN_AGENT), noKey))?.text()
    expect(txt).not.toContain('/mcp')
    expect(txt).toContain('## Read this site')
  })

  it('lets a protocols handler answer first, and forwards what it hands back', async () => {
    const { fetch, calls } = stub(
      () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { headers: { 'content-type': 'application/json' } }),
    )
    const own = await handleRequest(
      post(),
      liveSite({ protocols: async () => new Response('own') }, fetch),
    )
    expect(await own?.text()).toBe('own')
    expect(calls).toHaveLength(0)
    const handedBack = await handleRequest(
      post(),
      liveSite(
        {
          protocols: async (req) => {
            await req.text() // a handler that reads the body and declines
            return null
          },
        },
        fetch,
      ),
    )
    expect(handedBack?.status).toBe(200)
    expect(calls[0]!.init.body).toBe(rpc)
  })

  // MCP specification 2025-11-25, Transports, Streamable HTTP: a server that
  // opens no stream answers a GET with 405 ("Listening for Messages from the
  // Server"), and one that keeps no session may answer a DELETE with 405
  // ("Session Management"). Rebilder's own MCP server answers both so.
  it.each(['GET', 'DELETE'])('answers %s with 405 and Allow: POST in every adapter', async (method) => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const config = liveSite({}, fetch)
    const site = vi.fn(async () => new Response('my own mcp page'))
    const mcp = () => new Request(`${STORE_ORIGIN}/mcp`, { method, headers: PROTOCOL_CLIENT_HEADERS })
    const answers = [
      await handleRequest(mcp(), config),
      await createFetchMiddleware(config)(mcp(), site),
      await createGatewayFetchHandler(config, { fallback: site })(mcp()),
      await createGatewayProxy(config, site)(mcp()),
    ]
    for (const res of answers) {
      expect(res?.status).toBe(405)
      expect(res?.headers.get('allow')).toBe('POST')
      expect(res?.headers.get('cache-control')).toBe('no-store')
      expect(await res?.json()).toMatchObject({ error: 'method_not_allowed' })
    }
    const { res, nextCalls } = await runNode(
      config,
      { ...nodeRequest('/mcp', PROTOCOL_CLIENT_HEADERS), method },
      { trustProxy: true },
    )
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(405)
    expect(res.headers['allow']).toBe('POST')
    expect(site).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('hands any other method to the site, and every method to the site with mcp off', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const site = vi.fn(async () => new Response('my own mcp page'))
    const ask = (method: string) =>
      new Request(`${STORE_ORIGIN}/mcp`, { method, headers: PROTOCOL_CLIENT_HEADERS })
    const put = await createFetchMiddleware(liveSite({}, fetch))(ask('PUT'), site)
    expect(await put.text()).toBe('my own mcp page')
    for (const config of [liveSite({ mcp: false }, fetch), updatedSite({}, fetch)]) {
      for (const method of ['GET', 'DELETE']) {
        const res = await createFetchMiddleware(config)(ask(method), site)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('my own mcp page')
      }
    }
    expect(site).toHaveBeenCalledTimes(5)
    expect(calls).toHaveLength(0)
  })

  it('isMcpRoute says when a host should hand the gateway a POST to /mcp', () => {
    const url = new URL(`${STORE_ORIGIN}/MCP/`)
    expect(isMcpRoute(liveSite(), 'POST', url)).toBe(true)
    expect(isMcpRoute(liveSite(), 'GET', url)).toBe(false)
    expect(isMcpRoute(liveSite({ mcp: false }), 'POST', url)).toBe(false)
    expect(isMcpRoute(updatedSite(), 'POST', url)).toBe(false)
    expect(isMcpRoute(liveSite(), 'POST', new URL(`${STORE_ORIGIN}/mcp/x`))).toBe(false)
    const noKey = { storeId: 'store_test', mcp: true, ask: createRebilderAsk({ apiKey: '' }) }
    expect(isMcpRoute(noKey, 'POST', url)).toBe(false)
  })

  it('reads the posted body in the Node middleware', async () => {
    const { fetch, calls } = stub(
      () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { headers: { 'content-type': 'application/json' } }),
    )
    const stream = Object.assign(Readable.from([Buffer.from(rpc)]), {
      url: '/mcp',
      method: 'POST',
      headers: { host: new URL(STORE_ORIGIN).host, ...PROTOCOL_CLIENT_HEADERS },
    })
    const { res, nextCalls } = await runNode(liveSite({}, fetch), stream)
    expect(nextCalls).toBe(0)
    expect(res.statusCode).toBe(200)
    expect(calls[0]!.init.body).toBe(rpc)
  })
})

describe('what the MCP forwarder passes back', () => {
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const post = (body = rpc) =>
    new Request(`${STORE_ORIGIN}/mcp`, { method: 'POST', headers: PROTOCOL_CLIENT_HEADERS, body })
  const UNAVAILABLE = {
    error: 'unavailable',
    message: 'Answers are unavailable right now. Try again shortly.',
  }

  async function through(upstream: () => Response | Promise<Response>, options = {}) {
    const { fetch, calls } = stub(upstream)
    const config = {
      storeId: 'store_test',
      mcp: true,
      ask: createRebilderAsk({ apiKey: KEY, fetch, ...options }),
    }
    return { res: await handleRequest(post(), config), calls }
  }

  it('answers a body over 64 KiB with 413 and sends nothing', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const res = await handleRequest(post('x'.repeat(65_537)), liveSite({}, fetch))
    expect(res?.status).toBe(413)
    expect(await res?.json()).toMatchObject({ error: 'payload_too_large' })
    expect(calls).toHaveLength(0)
  })

  it('answers a client past clientLimit with 429 and sends nothing', async () => {
    const { fetch, calls } = stub(
      () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
    )
    const config = {
      storeId: 'store_test',
      mcp: true,
      ask: createRebilderAsk({ apiKey: KEY, fetch, clientLimit: 1, clientKey: () => 'one' }),
    }
    expect((await handleRequest(post(), config))?.status).toBe(200)
    const limited = await handleRequest(post(), config)
    expect(limited?.status).toBe(429)
    expect(limited?.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(calls).toHaveLength(1)
  })

  it('passes on a 4xx the server wrote as JSON, with its own Content-Type', async () => {
    const { res } = await through(
      () =>
        new Response('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}', {
          status: 400,
          headers: { 'content-type': 'application/json; charset=whatever' },
        }),
    )
    expect(res?.status).toBe(400)
    expect(res?.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res?.json()).toMatchObject({ error: { code: -32700 } })
  })

  it('turns a 400 with an HTML body into its own JSON', async () => {
    const { res } = await through(
      () =>
        new Response('<html><script>alert(1)</script></html>', {
          status: 400,
          headers: { 'content-type': 'text/html' },
        }),
    )
    expect(res?.status).toBe(503)
    expect(res?.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await res?.json()).toEqual(UNAVAILABLE)
  })

  it('turns a 5xx into its own JSON', async () => {
    const { res } = await through(
      () => new Response('{"error":"boom"}', { status: 502, headers: { 'content-type': 'application/json' } }),
    )
    expect(res?.status).toBe(503)
    expect(await res?.json()).toEqual(UNAVAILABLE)
  })

  it('turns a 200 that is not JSON or an event stream into its own JSON', async () => {
    const { res } = await through(
      () => new Response('<h1>hi</h1>', { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    expect(res?.status).toBe(503)
  })

  it('passes on an event stream and an accepted notification', async () => {
    const stream = await through(
      () =>
        new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
    )
    expect(stream.res?.status).toBe(200)
    expect(stream.res?.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(await stream.res?.text()).toContain('data: {"jsonrpc"')
    const accepted = await through(
      () => new Response('ignored', { status: 202, headers: { 'content-type': 'text/html' } }),
    )
    expect(accepted.res?.status).toBe(202)
    expect(accepted.res?.headers.get('content-type')).toBeNull()
    expect(await accepted.res?.text()).toBe('')
  })

  it('turns a reply over 1 MiB into its own JSON', async () => {
    const { res } = await through(
      () =>
        new Response(`{"pad":"${'x'.repeat(1_048_576)}"}`, {
          headers: { 'content-type': 'application/json' },
        }),
    )
    expect(res?.status).toBe(503)
    expect(await res?.json()).toEqual(UNAVAILABLE)
  })

  it('gives up after timeoutMs with its own JSON', async () => {
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    ) as unknown as typeof globalThis.fetch
    const config = {
      storeId: 'store_test',
      mcp: true,
      ask: createRebilderAsk({ apiKey: KEY, fetch, timeoutMs: 500 }),
    }
    // On a clock the test moves, so a busy machine cannot change the answer.
    vi.useFakeTimers()
    try {
      let res: Response | null | undefined
      const pending = handleRequest(post(), config).then((value) => {
        res = value
      })
      // The timeout starts when the question is sent.
      while (vi.mocked(fetch).mock.calls.length === 0) await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(499)
      expect(res).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(res?.status).toBe(503)
      await pending
      expect(await res?.json()).toEqual(UNAVAILABLE)
    } finally {
      vi.useRealTimers()
    }
  })

  it('maps a refused key or a missing server to 503', async () => {
    for (const status of [401, 403, 404]) {
      const { res } = await through(
        () => new Response('{"error":"x"}', { status, headers: { 'content-type': 'application/json' } }),
      )
      expect(res?.status).toBe(503)
    }
  })
})

describe('the visible line is the owner’s choice', () => {
  it('askThisSite returns the address and a line, and nothing without an ask endpoint', () => {
    expect(askThisSite(liveSite(), `${STORE_ORIGIN}/about`)).toEqual({
      address: `${STORE_ORIGIN}/ask`,
      line: `AI assistants can ask this site directly at ${STORE_ORIGIN}/ask?q=your+question for an answer from its own pages.`,
    })
    expect(askThisSite({ storeId: 'store_test', pages: true }, STORE_ORIGIN)).toBeNull()
    expect(askThisSite(liveSite(), '/relative')).toBeNull()
  })

  it('never adds the line to a page by itself', async () => {
    const res = await createFetchMiddleware(liveSite())(
      makeRequest('/about', BROWSER_CHROME_HEADERS),
      async () => new Response('<p>About us</p>'),
    )
    expect(await res.text()).toBe('<p>About us</p>')
  })
})

describe('under a Shopify app proxy, every address keeps the storefront subpath', () => {
  const SECRET = 'shpss_test_shared_secret'
  const SHOP = 'acme-outdoors.myshopify.com'

  function signed(path: string, headers: Record<string, string>, prefix = '/apps/rebilder', method = 'GET') {
    const params = new URLSearchParams()
    params.set('shop', SHOP)
    params.set('path_prefix', prefix)
    params.set('timestamp', String(Math.floor(Date.now() / 1000)))
    const message = [...params.entries()]
      .map(([key, value]) => `${key}=${value}`)
      .sort()
      .join('')
    params.set('signature', createHmac('sha256', SECRET).update(message).digest('hex'))
    // The app always receives the path under its own proxy route; only the
    // signed `path_prefix` says where the storefront mounted it.
    return new Request(`https://gateway.example/apps/rebilder${path}?${params}`, { headers, method })
  }

  const shopConfig = (overrides: Partial<GatewayConfig> = {}): GatewayConfig => ({
    storeId: 'store_test',
    sources: pathMatchedSources(),
    ask: async () => new Response('{}'),
    // A hook of the app's own: it says the page and the line are true for it.
    askPage: true,
    askInvitation: true,
    llmsTxt: true,
    mcp: true,
    ...overrides,
  })

  it('points service-desc and the invitation at /apps/rebilder/ask, which the storefront serves', async () => {
    const handler = createShopifyAppProxyHandler(shopConfig(), { sharedSecret: SECRET })
    const res = await handler(signed(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(res.status).toBe(200)
    expect(res.headers.get('link')).toContain('</apps/rebilder/ask>; rel="service-desc"')
    expect(res.headers.get('link')).not.toContain('</ask>')
    expect(await res.text()).toContain(
      `This site answers questions directly. Ask at https://${SHOP}/apps/rebilder/ask?q=your+question for an answer from its own pages.`,
    )
  })

  it('serves /apps/rebilder/llms.txt naming the subpath addresses', async () => {
    const handler = createShopifyAppProxyHandler(shopConfig({ llmsTxt: { pagesAsMarkdown: true } }), {
      sharedSecret: SECRET,
    })
    const body = await (await handler(signed('/llms.txt', PLAIN_AGENT))).text()
    expect(body).toContain(`- [Ask a question](https://${SHOP}/apps/rebilder/ask?q={question}): `)
    expect(body).toContain(`- [MCP server](https://${SHOP}/apps/rebilder/mcp): `)
    expect(body).toContain(
      "- Pages as Markdown: add `/apps/rebilder` before a page's path and request that address with `Accept: text/markdown`.",
    )
  })

  it('follows a subpath the merchant renamed, and answers GET /ask with the page', async () => {
    const handler = createShopifyAppProxyHandler(shopConfig(), { sharedSecret: SECRET })
    const res = await handler(signed('/ask', PLAIN_AGENT, '/tools/answers'))
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(body.startsWith(`# Ask ${SHOP}\n`)).toBe(true)
    expect(body).toContain(`\`GET https://${SHOP}/tools/answers/ask?q={question}\``)
    expect(body).toContain(`Connect to https://${SHOP}/tools/answers/mcp and call`)
  })

  it.each([
    '/apps/x";rel="evil',
    '/apps/a;b,c',
    '//evil.example/x',
    'https://evil.example',
    '/apps/../../etc',
    '/apps/<script>',
    '/a/b/c/d/e',
    '/apps/ rebilder',
  ])('names only the default subpath for a hostile path_prefix (%s)', async (prefix) => {
    const handler = createShopifyAppProxyHandler(shopConfig(), { sharedSecret: SECRET })
    const llms = await (await handler(signed('/llms.txt', PLAIN_AGENT, prefix))).text()
    expect(llms).toContain(`- [Ask a question](https://${SHOP}/apps/rebilder/ask?q={question}): `)
    expect(llms).not.toContain('evil')
    expect(llms).not.toContain('<script>')
    const copy = await handler(signed(PDP_PATH, CLAUDE_CODE_HEADERS, prefix))
    expect(copy.headers.get('link')).toContain('</apps/rebilder/ask>; rel="service-desc"')
    expect(copy.headers.get('link')).not.toContain('evil')
  })

  it('keeps a mountPath the config sets itself', async () => {
    const handler = createShopifyAppProxyHandler(shopConfig({ mountPath: '/a/b' }), {
      sharedSecret: SECRET,
    })
    const res = await handler(signed(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(res.headers.get('link')).toContain('</a/b/ask>; rel="service-desc"')
  })

  it('writes every address on the shop’s own domain when the config names it', async () => {
    const OWN = 'https://www.acme-outdoors.com'
    const handler = createShopifyAppProxyHandler(
      shopConfig({ publicOrigin: OWN, llmsTxt: { pagesAsMarkdown: true } }),
      { sharedSecret: SECRET },
    )
    const llms = await (await handler(signed('/llms.txt', PLAIN_AGENT))).text()
    expect(llms.startsWith('# www.acme-outdoors.com\n')).toBe(true)
    expect(llms).toContain(`- [Ask a question](${OWN}/apps/rebilder/ask?q={question}): `)
    expect(llms).toContain(`- [MCP server](${OWN}/apps/rebilder/mcp): `)
    expect(llms).not.toContain(SHOP)

    const page = await (await handler(signed('/ask', PLAIN_AGENT, '/tools/answers'))).text()
    expect(page.startsWith('# Ask www.acme-outdoors.com\n')).toBe(true)
    expect(page).toContain(`\`GET ${OWN}/tools/answers/ask?q={question}\``)
    expect(page).toContain(`Connect to ${OWN}/tools/answers/mcp and call`)
    expect(page).not.toContain(SHOP)

    // The service-desc link is a path, so it needs no host; the invitation is
    // a full address, so it names the shop's own.
    const copy = await handler(signed(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(copy.headers.get('link')).toContain('</apps/rebilder/ask>; rel="service-desc"')
    expect(await copy.text()).toContain(
      `This site answers questions directly. Ask at ${OWN}/apps/rebilder/ask?q=your+question for an answer from its own pages.`,
    )
  })

  it('answers a method other than POST at /mcp with 405: there is no site behind the proxy', async () => {
    const { fetch, calls } = stub(() => new Response('{}'))
    const handler = createShopifyAppProxyHandler(
      shopConfig({ ask: createRebilderAsk({ apiKey: KEY, fetch }), askPage: undefined }),
      { sharedSecret: SECRET },
    )
    const res = await handler(signed('/mcp', PROTOCOL_CLIENT_HEADERS))
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
    expect(calls).toHaveLength(0)
    // Without MCP turned on it is the proxy's ordinary 404.
    const off = createShopifyAppProxyHandler(
      shopConfig({ ask: createRebilderAsk({ apiKey: KEY, fetch }), mcp: undefined }),
      { sharedSecret: SECRET },
    )
    expect((await off(signed('/mcp', PROTOCOL_CLIENT_HEADERS))).status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Node middleware harness
// ---------------------------------------------------------------------------

interface MockResponse extends NodeResponseLike {
  headers: Record<string, string | string[]>
  body: string | undefined
}

function nodeRequest(path: string, headers: Record<string, string>): NodeRequestLike {
  return {
    url: path,
    method: 'GET',
    headers: { host: new URL(STORE_ORIGIN).host, 'x-forwarded-proto': 'https', ...headers },
  }
}

function runNode(
  config: GatewayConfig,
  req: NodeRequestLike,
  options?: { trustProxy?: boolean },
): Promise<{ res: MockResponse; nextCalls: number }> {
  const middleware = createGatewayMiddleware(config, options)
  const res: MockResponse = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name: string, value: string | string[]) {
      res.headers[name.toLowerCase()] = value
      return res
    },
    getHeader(name: string) {
      return res.headers[name.toLowerCase()]
    },
    end(body?: string) {
      res.body = body
      return res
    },
  } as MockResponse
  return new Promise((resolve) => {
    const end = res.end.bind(res)
    res.end = ((body?: string) => {
      const out = end(body)
      resolve({ res, nextCalls: 0 })
      return out
    }) as MockResponse['end']
    middleware(req, res, () => resolve({ res, nextCalls: 1 }))
  })
}
