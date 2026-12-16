/**
 * `config.pages`: a markdown copy of every page, made from the page the site
 * serves. These pin four promises:
 *
 *  1. Off by default, and a source always wins.
 *  2. A page is read only from an address the gateway has a reason to trust,
 *     never from one a request names.
 *  3. The read is anonymous, cannot loop and cannot lift a denial.
 *  4. Anything that goes wrong serves the site's own response.
 *  5. A copy is kept only when it is the same for everyone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RebilderEventV0 } from '@rebilder/events'
import { handleRequest, inspectGatewayConfig, type GatewayConfig } from '../src/index'
import { createGatewayFetchHandler } from '../src/adapters/edge/index'
import { createFetchMiddleware } from '../src/adapters/fetch/index'
import { createGatewayProxy } from '../src/adapters/next/index'
import {
  createGatewayMiddleware,
  type NodeRequestLike,
  type NodeResponseLike,
} from '../src/adapters/node/index'
import {
  BROWSER_CHROME_HEADERS,
  CHATGPT_USER_HEADERS,
  CLAUDE_CODE_HEADERS,
  GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS,
  PDP_PATH,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
} from './fixtures'
import { APP_SHELL_HTML, NO_MAIN_HTML, SERVICE_PAGE_HTML } from './page-fixtures'

const PAGE_PATH = '/services/bike-fitting'
const PAGE_URL = `${STORE_ORIGIN}${PAGE_PATH}`

const htmlResponse = (body: string = SERVICE_PAGE_HTML, init: ResponseInit = {}): Response =>
  new Response(body, {
    status: 200,
    ...init,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers ?? {}) },
  })

/** A `pages.fetch` double that records every request it is handed. */
function pageFetch(
  respond: (request: Request) => Response | Promise<Response> = () => htmlResponse(),
) {
  const requests: Request[] = []
  const fetch = vi.fn(async (request: Request) => {
    requests.push(request)
    return respond(request)
  })
  return { fetch, requests }
}

function config(overrides: Partial<GatewayConfig> = {}): {
  config: GatewayConfig
  events: RebilderEventV0[]
} {
  const events: RebilderEventV0[] = []
  return {
    events,
    config: {
      storeId: 'store_test',
      sources: {},
      onEvent: (event) => void events.push(event),
      ...overrides,
    },
  }
}

const agent = (path: string = PAGE_PATH, headers: Record<string, string> = {}): Request =>
  makeRequest(path, { ...CLAUDE_CODE_HEADERS, ...headers })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('config.pages: off unless the site turns it on', () => {
  it('reads nothing and passes through, exactly as before the option existed', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const { config: cfg, events } = config()
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(network).not.toHaveBeenCalled()
    expect(events).toHaveLength(1)
    expect(events[0]!.response).toMatchObject({
      path: 'html-variant',
      coverage: 'unsourced',
      source: 'none',
    })
  })

  it('means nothing to a site that does not use it, header included', async () => {
    const { config: cfg, events } = config()
    const res = await handleRequest(agent(PAGE_PATH, { 'x-rebilder-page-read': '1' }), cfg)
    expect(res).toBeNull()
    expect(events).toHaveLength(1)
  })
})

describe('config.pages: the copy', () => {
  it('serves a markdown copy of the page to an agent no source answers', async () => {
    const { fetch, requests } = pageFetch()
    const { config: cfg, events } = config({ pages: { fetch } })
    const res = await handleRequest(agent(), cfg)

    expect(res?.status).toBe(200)
    expect(res!.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(res!.headers.get('vary')).toBe('Accept')
    expect(res!.headers.get('cache-control')).toBeNull()
    expect(res!.headers.get('x-rebilder-path')).toBe('markdown')
    expect(res!.headers.get('link')).toContain(`<${PAGE_URL}>; rel="canonical"`)
    expect(res!.headers.get('x-robots-tag')).toBeNull()
    const body = await res!.text()
    expect(body).toContain(`# [Bike fitting for riders of every level](${PAGE_URL})`)
    expect(body).toContain('- **Price:** $180.00')
    expect(body).toContain('## What is included')
    expect(requests).toHaveLength(1)
    // `pages.fetch` with no `pages.origin` is handed an address that resolves
    // nowhere, never the host the request named.
    expect(requests[0]!.url).toBe(`https://page.invalid${PAGE_PATH}`)

    expect(events).toHaveLength(1)
    expect(events[0]!.response).toMatchObject({
      path: 'markdown',
      coverage: 'sourced',
      source: 'page',
    })
  })

  it('is a complete config with no sources at all', async () => {
    const { fetch } = pageFetch()
    const res = await handleRequest(agent(), { storeId: 'store_test', pages: { fetch } })
    expect(res!.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await res!.text()).toContain('## What is included')
    // And the HTML half of the same config still passes through.
    expect(
      await handleRequest(makeRequest(PAGE_PATH, BROWSER_CHROME_HEADERS), {
        storeId: 'store_test',
        pages: { fetch },
      }),
    ).toBeNull()
  })

  it('serves it to an identified agent that did not ask for markdown, uncacheable by shared caches', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    const res = await handleRequest(makeRequest(PAGE_PATH, CHATGPT_USER_HEADERS), cfg)
    // ChatGPT refuses text/markdown, and did not ask for it: text/plain.
    expect(res!.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res!.headers.get('cache-control')).toBe('private, no-store')
  })

  it('lets a source win, and never reads the page it answers', async () => {
    const { fetch } = pageFetch()
    const { config: cfg, events } = config({ sources: pathMatchedSources(), pages: { fetch } })
    const res = await handleRequest(agent(PDP_PATH), cfg)
    expect(await res!.text()).toContain('Trail Runner 2')
    expect(fetch).not.toHaveBeenCalled()
    expect(events[0]!.response.source).toBe('product')
  })

  it('never reads a page for a person or a crawler, who get the site’s HTML', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    expect(await handleRequest(makeRequest(PAGE_PATH, BROWSER_CHROME_HEADERS), cfg)).toBeNull()
    expect(
      await handleRequest(makeRequest(PAGE_PATH, GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS), cfg),
    ).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('carries the page’s noindex onto its copy', async () => {
    const meta = pageFetch(() => htmlResponse(NO_MAIN_HTML))
    const first = await handleRequest(
      agent('/hours'),
      config({ pages: { fetch: meta.fetch } }).config,
    )
    expect(first!.headers.get('x-robots-tag')).toBe('noindex')

    const header = pageFetch(() =>
      htmlResponse(SERVICE_PAGE_HTML, { headers: { 'x-robots-tag': 'noindex, nofollow' } }),
    )
    const second = await handleRequest(agent(), config({ pages: { fetch: header.fetch } }).config)
    expect(second!.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('goes through the same byte budget, frontmatter, opening and ask line as a sourced copy', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({
      pages: { fetch, maxBytes: 700 },
      frontmatter: true,
      askPath: '/ask',
      askInvitation: true,
      opening: {
        heading: 'Ridgeline at a glance',
        about: 'A bike shop in Bend.',
        groups: [
          {
            heading: 'Customers ask most',
            lines: [{ label: 'Where are you?', value: 'Bend, Oregon.' }],
          },
        ],
      },
    })
    const res = await handleRequest(agent(), cfg)
    const body = await res!.text()
    expect(body.startsWith('---\n')).toBe(true)
    expect(body).toContain('title: ')
    expect(body).toContain(`canonical_url: ${PAGE_URL}`)
    expect(body).toContain('Ask at https://store.example.com/ask?q=your+question')
    expect(body).toContain('Ridgeline at a glance')
    expect(body).toContain('Truncated to fit size budget')
    expect(res!.headers.get('link')).toContain('rel="service-desc"')
  })

  it('names the configured ask address on a .md copy made from a page', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch }, markdownUrls: true, askPath: '/help' })
    const res = await handleRequest(makeRequest(`${PAGE_PATH}.md`, BROWSER_CHROME_HEADERS), cfg)
    expect(res?.headers.get('link')).toBe(
      `<${PAGE_URL}>; rel="canonical", </help>; rel="service-desc"; type="application/json"`,
    )
  })

  it('answers the .md address of a page too, for anyone', async () => {
    const { fetch, requests } = pageFetch()
    const { config: cfg, events } = config({ pages: { fetch }, markdownUrls: true })
    const res = await handleRequest(makeRequest(`${PAGE_PATH}.md`, BROWSER_CHROME_HEADERS), cfg)
    expect(res!.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res!.headers.get('link')).toContain(`<${PAGE_URL}>; rel="canonical"`)
    expect(requests[0]!.url).toBe(`https://page.invalid${PAGE_PATH}`)
    expect(events[0]!.response.source).toBe('page')
  })
})

describe('config.pages: which URLs', () => {
  it.each([
    '/logo.png',
    '/feed.xml',
    '/api/orders',
    '/_next/static/chunk.js',
    '/.well-known/security.txt',
    '/report.pdf',
  ])('leaves %s alone', async (path) => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    expect(await handleRequest(agent(path), cfg)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads a page whose address ends in .html', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    expect((await handleRequest(agent('/about.html'), cfg))?.status).toBe(200)
  })

  it('asks include, and treats a throw as no', async () => {
    const { fetch } = pageFetch()
    const include = vi.fn((url: URL) => {
      if (url.pathname === '/boom') throw new Error('predicate bug')
      return !url.pathname.startsWith('/account')
    })
    const { config: cfg } = config({ pages: { fetch, include } })
    expect(await handleRequest(agent('/account/orders'), cfg)).toBeNull()
    expect(await handleRequest(agent('/boom'), cfg)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect((await handleRequest(agent(), cfg))?.status).toBe(200)
  })

  it('only reads for GET and HEAD', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    const post = new Request(PAGE_URL, { method: 'POST', headers: CLAUDE_CODE_HEADERS, body: 'x' })
    expect(await handleRequest(post, cfg)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('config.pages: where a page is read from', () => {
  it('reads nothing when no address can be trusted, whatever host the request names', async () => {
    const network = vi.fn(async () => htmlResponse())
    vi.stubGlobal('fetch', network)
    const { config: cfg } = config({ pages: true })
    const spoofed = new Request('http://169.254.169.254/latest/meta-data', {
      headers: CLAUDE_CODE_HEADERS,
    })
    expect(await handleRequest(spoofed, cfg)).toBeNull()
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(network).not.toHaveBeenCalled()
  })

  it('reads from pages.origin, and ignores the host on the request', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    const { config: cfg } = config({ pages: { origin: 'https://www.ridgeline.example' } })
    const spoofed = new Request(`http://internal.corp${PAGE_PATH}?size=m`, {
      headers: CLAUDE_CODE_HEADERS,
    })
    const res = await handleRequest(spoofed, cfg)
    expect(res?.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(`https://www.ridgeline.example${PAGE_PATH}?size=m`)
    // The host the request named is not passed on in any form.
    expect(seen[0]!.headers.get('x-forwarded-host')).toBeNull()
  })

  it('reads nothing when pages.origin is not an http address', async () => {
    const network = vi.fn(async () => htmlResponse())
    vi.stubGlobal('fetch', network)
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('VERCEL_ENV', 'production')
    const { config: cfg } = config({ pages: { origin: 'file:///etc/passwd' } })
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(network).not.toHaveBeenCalled()
  })

  it('uses the request’s own host on Vercel, in production and previews only', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'store.example.com')
    vi.stubEnv('VERCEL_ENV', 'development')
    expect(await handleRequest(agent(), config({ pages: true }).config)).toBeNull()
    expect(seen).toHaveLength(0)

    vi.stubEnv('VERCEL_ENV', 'production')
    const res = await handleRequest(agent(), config({ pages: true }).config)
    expect(res?.status).toBe(200)
    expect(seen[0]!.url).toBe(PAGE_URL)
  })

  it('trusts a host on Vercel only when Vercel names it as the project’s own', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    // The variables alone are not proof of Vercel: they can be copied to a
    // server that accepts any host.
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('VERCEL_ENV', 'production')
    expect(await handleRequest(agent(), config({ pages: true }).config)).toBeNull()

    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'ridgeline.example')
    vi.stubEnv('VERCEL_URL', 'ridgeline-preview.example')
    const { config: cfg } = config({ pages: true })
    for (const host of ['internal.corp', '169.254.169.254', 'ridgeline.example.evil.test']) {
      const spoofed = new Request(`https://${host}${PAGE_PATH}`, { headers: CLAUDE_CODE_HEADERS })
      expect(await handleRequest(spoofed, cfg)).toBeNull()
    }
    // A port is not part of any name Vercel gives.
    const ported = new Request(`https://ridgeline.example:8443${PAGE_PATH}`, {
      headers: CLAUDE_CODE_HEADERS,
    })
    expect(await handleRequest(ported, cfg)).toBeNull()
    expect(seen).toHaveLength(0)

    for (const host of [
      'ridgeline.example',
      'www.ridgeline.example',
      'ridgeline-preview.example',
    ]) {
      const own = new Request(`https://${host}${PAGE_PATH}`, { headers: CLAUDE_CODE_HEADERS })
      expect((await handleRequest(own, cfg))?.status).toBe(200)
    }
    expect(seen.map((request) => request.url)).toEqual([
      `https://ridgeline.example${PAGE_PATH}`,
      `https://www.ridgeline.example${PAGE_PATH}`,
      `https://ridgeline-preview.example${PAGE_PATH}`,
    ])
  })

  it('never lets a path name another host', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    const { config: cfg } = config({
      pages: { origin: 'https://www.ridgeline.example' },
      markdownUrls: true,
    })
    for (const path of [
      '//attacker.test/x',
      '/\\attacker.test/x',
      '//169.254.169.254:8080/latest/meta-data/',
      '//attacker.test/x.md',
    ]) {
      const request = new Request(`${STORE_ORIGIN}${path}`, { headers: CLAUDE_CODE_HEADERS })
      expect(await handleRequest(request, cfg)).toBeNull()
    }
    expect(seen).toHaveLength(0)
  })

  it('hands pages.fetch the address the site wrote, or one that resolves nowhere', async () => {
    const spoofed = (): Request =>
      new Request(`http://internal.corp${PAGE_PATH}`, { headers: CLAUDE_CODE_HEADERS })
    const bare = pageFetch()
    await handleRequest(spoofed(), config({ pages: { fetch: bare.fetch } }).config)
    expect(bare.requests[0]!.url).toBe(`https://page.invalid${PAGE_PATH}`)

    const placed = pageFetch()
    await handleRequest(
      spoofed(),
      config({ pages: { fetch: placed.fetch, origin: 'https://www.ridgeline.example' } }).config,
    )
    expect(placed.requests[0]!.url).toBe(`https://www.ridgeline.example${PAGE_PATH}`)
  })

  it('reads the server’s own address the way a reverse proxy in front of it would', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    const { config: cfg } = config({ pages: true })
    const req = agent(PAGE_PATH, { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7' })
    const res = await handleRequest(req, cfg, { pages: { origin: 'http://127.0.0.1:3000' } })
    expect(res?.status).toBe(200)
    expect(seen[0]!.url).toBe(`http://127.0.0.1:3000${PAGE_PATH}`)
    expect(seen[0]!.headers.get('x-forwarded-host')).toBe('store.example.com')
    expect(seen[0]!.headers.get('x-forwarded-proto')).toBe('https')
    // Who asked rides along, so the application sees the visitor and not itself.
    expect(seen[0]!.headers.get('x-forwarded-for')).toBe('203.0.113.7')
    expect(seen[0]!.headers.get('x-real-ip')).toBe('203.0.113.7')
  })

  it('never follows a redirect from the server’s own address', async () => {
    const network = vi.fn(
      async () =>
        new Response(null, {
          status: 301,
          headers: { location: `https://evil.example${PAGE_PATH}` },
        }),
    )
    vi.stubGlobal('fetch', network)
    const { config: cfg } = config({ pages: true })
    const res = await handleRequest(agent(), cfg, { pages: { origin: 'http://127.0.0.1:3000' } })
    expect(res).toBeNull()
    expect(network).toHaveBeenCalledTimes(1)
  })

  it('prefers pages.origin over the address an adapter observed', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    const { config: cfg } = config({ pages: { origin: 'https://www.ridgeline.example' } })
    await handleRequest(agent(), cfg, { pages: { origin: 'http://127.0.0.1:3000' } })
    expect(new URL(seen[0]!.url).origin).toBe('https://www.ridgeline.example')
  })
})

describe('config.pages: redirects', () => {
  const redirectTo = (location: string) =>
    pageFetch((request) =>
      new URL(request.url).hostname === 'ridgeline.example'
        ? new Response(null, { status: 308, headers: { location } })
        : htmlResponse(),
    )

  it('follows the bare domain to www for the same page', async () => {
    const { fetch, requests } = redirectTo(`https://www.ridgeline.example${PAGE_PATH}`)
    const { config: cfg } = config({ pages: { fetch, origin: 'https://ridgeline.example' } })
    const res = await handleRequest(agent(), cfg)
    expect(res?.status).toBe(200)
    expect(requests.map((request) => request.url)).toEqual([
      `https://ridgeline.example${PAGE_PATH}`,
      `https://www.ridgeline.example${PAGE_PATH}`,
    ])
  })

  it.each([
    ['another page', 'https://ridgeline.example/login'],
    ['another site', `https://elsewhere.example${PAGE_PATH}`],
    ['a lookalike host', `https://www.ridgeline.example.evil.test${PAGE_PATH}`],
    ['another port', `https://ridgeline.example:8443${PAGE_PATH}`],
    ['a non-web address', 'file:///etc/passwd'],
  ])('does not follow a redirect to %s', async (_name, location) => {
    const { fetch } = redirectTo(location)
    const { config: cfg } = config({ pages: { fetch, origin: 'https://ridgeline.example' } })
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('gives up on a redirect loop', async () => {
    const { fetch } = pageFetch(
      (request) => new Response(null, { status: 302, headers: { location: request.url } }),
    )
    const { config: cfg } = config({ pages: { fetch } })
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3)
  })
})

describe('config.pages: the read itself', () => {
  it('is anonymous: no cookie, no authorization, nothing of the visitor’s', async () => {
    const { fetch, requests } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    await handleRequest(
      agent(PAGE_PATH, { cookie: 'session=abc', authorization: 'Bearer secret', 'x-api-key': 'k' }),
      cfg,
    )
    const sent = requests[0]!
    expect(sent.method).toBe('GET')
    expect(sent.redirect).toBe('manual')
    expect([...sent.headers.keys()].sort()).toEqual([
      'accept',
      'user-agent',
      'x-rebilder-page-read',
    ])
    expect(sent.headers.get('accept')).toBe('text/html,application/xhtml+xml')
  })

  it('passes straight through a gateway, with no event and no second read', async () => {
    const { fetch, requests } = pageFetch()
    const { config: cfg, events } = config({ pages: { fetch } })
    await handleRequest(agent(), cfg)
    events.length = 0
    fetch.mockClear()

    // The read arrives back at the same site: it must come out as HTML.
    expect(await handleRequest(requests[0]!, cfg)).toBeNull()
    expect(events).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('carries a token of this process’s own, not a fixed value', async () => {
    const { fetch, requests } = pageFetch()
    await handleRequest(agent(), config({ pages: { fetch } }).config)
    expect(requests[0]!.headers.get('x-rebilder-page-read')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('makes no copy for a request that only claims to be a read, and records it', async () => {
    const { fetch } = pageFetch()
    const { config: cfg, events } = config({ pages: { fetch } })
    // Anyone can send the header. It buys no copy, which is what rules out a
    // loop, and it does not keep the request out of the events.
    for (const value of ['1', '0'.repeat(32)]) {
      events.length = 0
      const claimed = agent(PAGE_PATH, { 'x-rebilder-page-read': value })
      expect(await handleRequest(claimed, cfg)).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]!.request.intent_signals).toMatchObject({ diagnostic: 'page-read' })
    }
  })

  it('cannot lift a denial', async () => {
    const { fetch } = pageFetch()
    const { config: cfg, events } = config({
      pages: { fetch },
      access: { rules: [{ subject: '*', action: 'deny' }] },
    })
    const res = await handleRequest(agent(PAGE_PATH, { 'x-rebilder-page-read': '1' }), cfg)
    expect(res?.status).toBe(403)
    expect(events[0]!.response.path).toBe('denied')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not read a page for an agent the site turned away', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({
      pages: { fetch },
      access: { rules: [{ subject: '*', action: 'deny' }] },
    })
    expect((await handleRequest(agent(), cfg))?.status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('config.pages: anything that goes wrong serves the site', () => {
  it.each([
    ['a server error', () => htmlResponse('<h1>Error</h1>', { status: 500 })],
    ['a sign-in wall', () => new Response('nope', { status: 401 })],
    ['JSON', () => new Response('{"a":1}', { headers: { 'content-type': 'application/json' } })],
    [
      'markdown of its own',
      () => new Response('# hi', { headers: { 'content-type': 'text/markdown' } }),
    ],
    ['a page filled in after it loads', () => htmlResponse(APP_SHELL_HTML)],
    ['an empty body', () => htmlResponse('')],
    [
      'a body over the size cap',
      () => htmlResponse(`<main><h1>Big</h1>${'<p>word word word</p>'.repeat(200_000)}</main>`),
    ],
    [
      'a declared length over the size cap',
      () => htmlResponse(SERVICE_PAGE_HTML, { headers: { 'content-length': '99999999' } }),
    ],
  ])('passes through for %s', async (_name, respond) => {
    const { fetch } = pageFetch(respond)
    const { config: cfg, events } = config({ pages: { fetch } })
    expect(await handleRequest(agent(), cfg)).toBeNull()
    expect(events[0]!.response).toMatchObject({
      path: 'html-variant',
      coverage: 'unsourced',
      source: 'none',
    })
  })

  it('passes through when the read throws', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const { config: cfg } = config({ pages: { fetch } })
    expect(await handleRequest(agent(), cfg)).toBeNull()
  })

  it('stops waiting at timeoutMs and cancels the read', async () => {
    // On a clock the test moves, so a busy machine cannot change the answer.
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const fetch = vi.fn((request: Request) => {
        signal = request.signal
        return new Promise<Response>(() => {})
      })
      const { config: cfg } = config({ pages: { fetch, timeoutMs: 20 } })
      let res: Response | null | undefined
      const pending = handleRequest(agent(), cfg).then((value) => {
        res = value
      })
      while (fetch.mock.calls.length === 0) await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(19)
      expect(res).toBeUndefined()
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(res).toBeNull()
      expect(signal?.aborted).toBe(true)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('config.pages: a page the site says is missing', () => {
  it('passes through without config.notFound', async () => {
    const { fetch } = pageFetch(() => htmlResponse('<h1>Not found</h1>', { status: 404 }))
    const { config: cfg } = config({ pages: { fetch } })
    expect(await handleRequest(agent('/nope'), cfg)).toBeNull()
  })

  it.each([404, 410] as const)(
    'answers with the markdown %i when config.notFound is set',
    async (status) => {
      const { fetch } = pageFetch(() => htmlResponse('<h1>Gone</h1>', { status }))
      const { config: cfg, events } = config({
        pages: { fetch },
        notFound: { links: [{ title: 'All pages', url: '/sitemap.md' }] },
      })
      const res = await handleRequest(agent('/nope'), cfg)
      expect(res?.status).toBe(status)
      expect(res!.headers.get('x-rebilder-path')).toBe('not-found')
      expect(await res!.text()).toContain('[All pages](https://store.example.com/sitemap.md)')
      expect(events[0]!.response).toMatchObject({ coverage: 'unsourced', source: 'none' })
    },
  )

  it.each([404, 410] as const)('serves a private %i only to its reader', async (status) => {
    const { fetch } = pageFetch(() =>
      htmlResponse('', { status, headers: { 'cache-control': 'private' } }),
    )
    const { config: cfg } = config({ pages: { fetch }, notFound: {} })
    for (const request of [agent('/nope'), agent('/nope')]) {
      const response = await handleRequest(request, cfg)
      expect(response?.status).toBe(status)
      expect(response?.headers.get('cache-control')).toBe('private, no-store')
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('config.pages: copies are kept', () => {
  it('reads a page once and serves the copy from memory after that', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    const first = await (await handleRequest(agent(), cfg))!.text()
    const second = await (await handleRequest(agent(), cfg))!.text()
    expect(second).toBe(first)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('shares one read between requests that arrive together', async () => {
    let release: (response: Response) => void = () => {}
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)))
    const { config: cfg } = config({ pages: { fetch } })
    const both = Promise.all([handleRequest(agent(), cfg), handleRequest(agent(), cfg)])
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    release(htmlResponse())
    const [a, b] = await both
    expect(a?.status).toBe(200)
    expect(b?.status).toBe(200)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps pages apart by path and query', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch } })
    await handleRequest(agent('/a'), cfg)
    await handleRequest(agent('/a?size=m'), cfg)
    await handleRequest(agent('/b'), cfg)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('reads every time with cacheSeconds: 0', async () => {
    const { fetch } = pageFetch()
    const { config: cfg } = config({ pages: { fetch, cacheSeconds: 0 } })
    await handleRequest(agent(), cfg)
    await handleRequest(agent(), cfg)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reads again once a copy is older than cacheSeconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { fetch } = pageFetch()
      const { config: cfg } = config({ pages: { fetch, cacheSeconds: 60 } })
      await handleRequest(agent(), cfg)
      vi.setSystemTime(Date.now() + 59_000)
      await handleRequest(agent(), cfg)
      expect(fetch).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 2_000)
      await handleRequest(agent(), cfg)
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers that a page is missing, and forgets a failure quickly', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const missing = pageFetch(() => htmlResponse('', { status: 404 }))
      const a = config({ pages: { fetch: missing.fetch } }).config
      await handleRequest(agent('/nope'), a)
      await handleRequest(agent('/nope'), a)
      expect(missing.fetch).toHaveBeenCalledTimes(1)

      const failing = pageFetch(() => htmlResponse('', { status: 503 }))
      const b = config({ pages: { fetch: failing.fetch } }).config
      await handleRequest(agent(), b)
      vi.setSystemTime(Date.now() + 31_000)
      await handleRequest(agent(), b)
      expect(failing.fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps two gateways’ copies apart', async () => {
    const one = pageFetch()
    const two = pageFetch()
    await handleRequest(agent(), config({ pages: { fetch: one.fetch } }).config)
    await handleRequest(agent(), config({ pages: { fetch: two.fetch } }).config)
    expect(one.fetch).toHaveBeenCalledTimes(1)
    expect(two.fetch).toHaveBeenCalledTimes(1)
  })
})

describe('config.pages: a copy is kept only when it is the same for everyone', () => {
  it('keeps a host’s copy for that host, so one host cannot write another’s links', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => htmlResponse()),
    )
    const { config: cfg } = config({ pages: { origin: 'https://www.ridgeline.example' } })
    const spoofed = new Request(`http://evil.test${PAGE_PATH}`, { headers: CLAUDE_CODE_HEADERS })
    expect(await (await handleRequest(spoofed, cfg))!.text()).toContain(
      `](http://evil.test${PAGE_PATH})`,
    )
    const body = await (await handleRequest(agent(), cfg))!.text()
    expect(body).toContain(`# [Bike fitting for riders of every level](${PAGE_URL})`)
    expect(body).not.toContain('evil.test')
  })

  it('does not keep a copy the site marked for one reader', async () => {
    const forOne: Array<Record<string, string>> = [
      { 'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate' },
      { 'cache-control': 'private' },
      { 'cache-control': 'max-age=60, no-store' },
      { 'set-cookie': 'session=abc; Path=/' },
      { vary: 'Accept-Encoding, *' },
    ]
    for (const headers of forOne) {
      const { fetch } = pageFetch(() => htmlResponse(SERVICE_PAGE_HTML, { headers }))
      const { config: cfg } = config({ pages: { fetch }, markdownUrls: true })
      for (const request of [agent(), makeRequest(`${PAGE_PATH}.md`, BROWSER_CHROME_HEADERS)]) {
        const response = await handleRequest(request, cfg)
        expect(response?.status).toBe(200)
        expect(response?.headers.get('cache-control')).toBe('private, no-store')
      }
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  })

  it('gives concurrent readers separate responses when the HTML is private', async () => {
    let releaseFirst: (response: Response) => void = () => {}
    const firstRead = new Promise<Response>((resolve) => (releaseFirst = resolve))
    const fetch = vi.fn(async () => htmlResponse()).mockImplementationOnce(() => firstRead)
    const { config: cfg } = config({ pages: { fetch } })
    const both = Promise.all([handleRequest(agent(), cfg), handleRequest(agent(), cfg)])
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    releaseFirst(htmlResponse(SERVICE_PAGE_HTML, { headers: { 'cache-control': 'private' } }))
    const [first, second] = await both
    expect(first?.headers.get('cache-control')).toBe('private, no-store')
    expect(second?.status).toBe(200)
    expect(second?.headers.get('cache-control')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps a copy whatever the site says about freshness, which is cacheSeconds’ job', async () => {
    const shared: Array<Record<string, string>> = [
      { 'cache-control': 'public, max-age=0, must-revalidate' },
      { 'cache-control': 's-maxage=31536000', vary: 'Accept-Encoding' },
      { 'cache-control': 'no-cache' },
    ]
    for (const headers of shared) {
      const { fetch } = pageFetch(() => htmlResponse(SERVICE_PAGE_HTML, { headers }))
      const { config: cfg } = config({ pages: { fetch } })
      await handleRequest(agent(), cfg)
      await handleRequest(agent(), cfg)
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  })

  it('does not keep a copy read from the server’s own address, which passes on who asked', async () => {
    const seen: Request[] = []
    // An application that shows one page inside the office and another outside.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        seen.push(request)
        const inside = request.headers.get('x-forwarded-for') === '10.0.0.5'
        return htmlResponse(
          inside ? SERVICE_PAGE_HTML.replace('What is included', 'Staff notes') : SERVICE_PAGE_HTML,
        )
      }),
    )
    const { config: cfg } = config({ pages: true })
    const runtime = { pages: { origin: 'http://127.0.0.1:3000' } }
    const staff = await handleRequest(
      agent(PAGE_PATH, { 'x-forwarded-for': '10.0.0.5' }),
      cfg,
      runtime,
    )
    expect(staff?.headers.get('cache-control')).toBe('private, no-store')
    expect(await staff!.text()).toContain('## Staff notes')
    const visitor = await handleRequest(
      agent(PAGE_PATH, { 'x-forwarded-for': '203.0.113.9' }),
      cfg,
      runtime,
    )
    const body = await visitor!.text()
    expect(body).toContain('## What is included')
    expect(body).not.toContain('Staff notes')
    expect(seen).toHaveLength(2)
  })

  it('does not share a read between readers when the read says who asked', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const network = vi.fn(async () => {
      await gate
      return htmlResponse()
    })
    vi.stubGlobal('fetch', network)
    const { config: cfg } = config({ pages: true })
    const runtime = { pages: { origin: 'http://127.0.0.1:3000' } }
    const first = handleRequest(agent(), cfg, runtime)
    const second = handleRequest(agent(), cfg, runtime)
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(2))
    release!()
    expect((await first)?.status).toBe(200)
    expect((await second)?.status).toBe(200)
  })

  it('does not keep a copy too large to be worth holding', async () => {
    const long = `<p>${'A sentence of the page, said once and never again. '.repeat(11_000)}</p>`
    const html = SERVICE_PAGE_HTML.replace('</main>', `${long}</main>`)
    const { fetch } = pageFetch(() => htmlResponse(html))
    const { config: cfg } = config({ pages: { fetch } })
    expect((await handleRequest(agent(), cfg))?.status).toBe(200)
    expect((await handleRequest(agent(), cfg))?.status).toBe(200)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('config.pages: the fetch middleware reads the page next() renders', () => {
  it('serves the copy, calls next exactly once, and fetches nothing', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const next = vi.fn(() => htmlResponse())
    const { config: cfg, events } = config({ pages: true })
    const gateway = createFetchMiddleware(cfg)

    const res = await gateway(agent(), next)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await res.text()).toContain('## What is included')
    expect(next).toHaveBeenCalledTimes(1)
    expect(network).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.response.source).toBe('page')

    // The copy was made from this visitor's own request, so it is theirs. The
    // next reader's page is rendered for them.
    const again = await gateway(agent(), next)
    expect(again.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('never serves one visitor’s copy to another', async () => {
    // An application that answers by a header of its own, with nothing in the
    // response to say so.
    const next = vi.fn(() => htmlResponse())
    const members = SERVICE_PAGE_HTML.replace('What is included', 'Members only')
    const gateway = createFetchMiddleware(config({ pages: true }).config)

    next.mockImplementationOnce(() => htmlResponse(members))
    const first = await gateway(agent(PAGE_PATH, { 'x-api-key': 'member-key' }), next)
    expect(await first.text()).toContain('## Members only')

    const second = await gateway(agent(), next)
    const body = await second.text()
    expect(body).toContain('## What is included')
    expect(body).not.toContain('Members only')
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('calls next with no argument, at once', async () => {
    const seen: unknown[][] = []
    let called = false
    const next = (...args: unknown[]): Response => {
      seen.push(args)
      called = true
      return htmlResponse()
    }
    const gateway = createFetchMiddleware(config().config)
    const pending = gateway(makeRequest(PAGE_PATH, BROWSER_CHROME_HEADERS), next)
    await pending
    expect(called).toBe(true)
    expect(seen).toEqual([[]])
  })

  it('returns the site’s own response, whole, when no copy can be made', async () => {
    const next = vi.fn(() => htmlResponse(APP_SHELL_HTML))
    const gateway = createFetchMiddleware(config({ pages: true }).config)
    const res = await gateway(agent(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe(APP_SHELL_HTML)
  })

  it('turns the site’s 404 into the markdown 404 when config.notFound is set', async () => {
    const next = vi.fn(() => htmlResponse('<h1>Not found</h1>', { status: 404 }))
    const gateway = createFetchMiddleware(config({ pages: true, notFound: {} }).config)
    const res = await gateway(agent('/nope'), next)
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('does not copy the page of a request that says who it is from', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const next = vi.fn(() => htmlResponse())
    const gateway = createFetchMiddleware(config({ pages: true }).config)
    const identified: Array<Record<string, string>> = [
      { cookie: 'session=abc' },
      { authorization: 'Bearer secret' },
    ]
    for (const headers of identified) {
      const res = await gateway(agent(PAGE_PATH, headers), next)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toBe(SERVICE_PAGE_HTML)
    }
    expect(next).toHaveBeenCalledTimes(2)
    expect(network).not.toHaveBeenCalled()
  })

  it('calls next once for a browser and leaves its page alone', async () => {
    const next = vi.fn(() => htmlResponse())
    const gateway = createFetchMiddleware(config({ pages: true }).config)
    const res = await gateway(makeRequest(PAGE_PATH, BROWSER_CHROME_HEADERS), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(await res.text()).toBe(SERVICE_PAGE_HTML)
  })

  it('lets an error from next() through, once', async () => {
    const next = vi.fn(() => {
      throw new Error('application bug')
    })
    const gateway = createFetchMiddleware(config({ pages: true }).config)
    await expect(gateway(agent(), next)).rejects.toThrow('application bug')
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('serves the page to a request that claims to be a read, and records it', async () => {
    const next = vi.fn(() => htmlResponse())
    const { config: cfg, events } = config({ pages: true })
    const gateway = createFetchMiddleware(cfg)
    const read = makeRequest(PAGE_PATH, { accept: 'text/html', 'x-rebilder-page-read': '1' })
    const res = await gateway(read, next)
    expect(await res.text()).toBe(SERVICE_PAGE_HTML)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]!.request.intent_signals).toMatchObject({ diagnostic: 'page-read' })
  })
})

describe('config.pages: the edge handler reads the page the way it passes through', () => {
  it('uses fallback for the read, with an anonymous request', async () => {
    const seen: Request[] = []
    const fallback = vi.fn((request: Request) => (seen.push(request), htmlResponse()))
    const handler = createGatewayFetchHandler(config({ pages: true }).config, { fallback })
    const res = await handler(agent(PAGE_PATH, { cookie: 'session=abc' }))
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(seen[0]!.url).toBe(PAGE_URL)
    expect(seen[0]!.headers.get('cookie')).toBeNull()
    expect(seen[0]!.headers.get('x-rebilder-page-read')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('uses fetch to the origin when there is no fallback', async () => {
    const network = vi.fn(async () => htmlResponse())
    vi.stubGlobal('fetch', network)
    const handler = createGatewayFetchHandler(config({ pages: true }).config)
    const res = await handler(agent())
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(network).toHaveBeenCalledTimes(1)
  })
})

describe('config.pages: the Next.js proxy', () => {
  it('reads from the address Next’s own server listens on', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    vi.stubEnv('__NEXT_PRIVATE_ORIGIN', 'http://localhost:3000')
    const proxy = createGatewayProxy(config({ pages: true }).config, () => htmlResponse())
    const res = await proxy(agent())
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(seen[0]!.url).toBe(`http://localhost:3000${PAGE_PATH}`)
    expect(seen[0]!.headers.get('x-forwarded-host')).toBe('store.example.com')
  })

  it('uses the request’s host on Vercel, not a local address', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    vi.stubEnv('__NEXT_PRIVATE_ORIGIN', 'http://localhost:3000')
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'store.example.com')
    const proxy = createGatewayProxy(config({ pages: true }).config, () => htmlResponse())
    await proxy(agent())
    expect(seen[0]!.url).toBe(PAGE_URL)
  })

  it('reads nothing with neither', async () => {
    const network = vi.fn(async () => htmlResponse())
    vi.stubGlobal('fetch', network)
    vi.stubEnv('__NEXT_PRIVATE_ORIGIN', '')
    const proxy = createGatewayProxy(config({ pages: true }).config, () => htmlResponse())
    const res = await proxy(agent())
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(network).not.toHaveBeenCalled()
  })
})

describe('config.pages: the Node middleware', () => {
  function run(
    socket: NodeRequestLike['socket'],
    headers: Record<string, string> = {},
  ): Promise<{
    res: { statusCode: number; headers: Record<string, string>; body?: string }
    passed: boolean
  }> {
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        body: undefined as string | undefined,
        setHeader(name: string, value: string) {
          this.headers[name.toLowerCase()] = value
        },
        end(body?: string) {
          this.body = body
          resolve({ res: this, passed: false })
        },
      } satisfies NodeResponseLike & { headers: Record<string, string>; body: string | undefined }
      const req: NodeRequestLike = {
        url: PAGE_PATH,
        method: 'GET',
        headers: { host: 'store.example.com', ...CLAUDE_CODE_HEADERS, ...headers },
        ...(socket !== undefined ? { socket } : {}),
      }
      createGatewayMiddleware(config({ pages: true }).config)(req, res, () =>
        resolve({ res, passed: true }),
      )
    })
  }

  it('reads from its own loopback address, naming the site the page is for', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    const { res, passed } = await run(
      { localAddress: '::ffff:127.0.0.1', localPort: 3000 },
      { 'x-forwarded-for': '203.0.113.7' },
    )
    expect(passed).toBe(false)
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(seen[0]!.url).toBe(`http://127.0.0.1:3000${PAGE_PATH}`)
    expect(seen[0]!.headers.get('x-forwarded-host')).toBe('store.example.com')
    expect(seen[0]!.headers.get('x-forwarded-for')).toBe('203.0.113.7')
  })

  it('reads from IPv6 loopback too', async () => {
    const seen: Request[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => (seen.push(request), htmlResponse())),
    )
    await run({ localAddress: '::1', localPort: 8080 })
    expect(seen[0]!.url).toBe(`http://[::1]:8080${PAGE_PATH}`)
  })

  it.each([
    ['a network address', { localAddress: '10.0.4.17', localPort: 3000 }],
    ['a public address', { localAddress: '203.0.113.20', localPort: 80 }],
    ['a TLS socket', { localAddress: '127.0.0.1', localPort: 443, encrypted: true }],
    ['a socket with no port', { localAddress: '127.0.0.1' }],
    [
      'an address that only looks like loopback',
      { localAddress: '127.0.0.1.evil.test', localPort: 80 },
    ],
    ['no socket at all', undefined],
  ])('reads nothing from %s, and passes through', async (_name, socket) => {
    const network = vi.fn(async () => htmlResponse())
    vi.stubGlobal('fetch', network)
    const { passed } = await run(socket)
    expect(passed).toBe(true)
    expect(network).not.toHaveBeenCalled()
  })
})

describe('config.pages: setup checks', () => {
  const codes = (cfg: GatewayConfig): string[] =>
    inspectGatewayConfig(cfg).checks.map((check) => check.code)

  it('says the pages are covered, and does not ask for sources', () => {
    const report = inspectGatewayConfig({
      storeId: 's',
      sources: {},
      pages: { origin: 'https://www.example.com' },
    })
    expect(report.valid).toBe(true)
    expect(report.checks.map((check) => check.code)).toContain('pages-configured')
    expect(report.checks.map((check) => check.code)).not.toContain('sources-missing')
    expect(report.checks.map((check) => check.code)).not.toContain('pages-origin-unset')
  })

  it('notes a missing address without failing the config', () => {
    const report = inspectGatewayConfig({ storeId: 's', sources: {}, pages: true })
    expect(report.valid).toBe(true)
    expect(report.checks.find((check) => check.code === 'pages-origin-unset')?.level).toBe('info')
  })

  it('needs no address on Vercel', () => {
    vi.stubEnv('VERCEL', '1')
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'store.example.com')
    expect(codes({ storeId: 's', sources: {}, pages: true })).not.toContain('pages-origin-unset')
  })

  it('rejects an address that is not http and numbers that make no sense', () => {
    const report = inspectGatewayConfig({
      storeId: 's',
      sources: {},
      pages: { origin: 'ftp://example.com', timeoutMs: -1, cacheSeconds: Number.NaN },
    })
    expect(report.valid).toBe(false)
    expect(report.checks.map((check) => check.code)).toEqual(
      expect.arrayContaining([
        'pages-origin-invalid',
        'pages-timeoutms-invalid',
        'pages-cacheseconds-invalid',
      ]),
    )
  })

  it('still asks for sources when pages is off', () => {
    expect(codes({ storeId: 's', sources: {} })).toContain('sources-missing')
  })
})
