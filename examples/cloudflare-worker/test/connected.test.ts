import { afterEach, describe, expect, it, vi } from 'vitest'
import worker, { type Env } from '../src/index'

const domain = 'www.pine.example'
const site = 'https://' + domain
const api = 'https://api.rebilder.com'
const key = 'local-worker-test-key'
const linked = { REBILDER_DOMAIN: domain, REBILDER_API_KEY: key }
const html = `<!doctype html><html lang="en"><head><title>Pine House</title></head>
<body><nav><a href="/book">Book a room</a><a href="/quote">Request a quote</a></nav>
<main><h1>Pine House</h1><p>Our double room costs $220 including breakfast for two.</p>
<p>We have a garden with seating and free bike storage.</p></main></body></html>`
const chat = { 'user-agent': 'ChatGPT-User/1.0', accept: 'text/html' }
const serviceReply = `Double room $220. [Book a room](${site}/book)`
const question = '/ask?q=What+do+you+offer%3F&format=md'

function fixture(overrides: Env = {}, status = 200) {
  const requests: Request[] = []
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) }
  vi.stubGlobal('fetch', async (url: string | Request | URL, init?: RequestInit) => {
    const request = new Request(url, init)
    requests.push(request)
    if (request.url === api + '/v1/ask') {
      if ((await request.clone().json()).format === 'json')
        return Response.json({
          protocol: 'nlweb/0.5',
          status: 'partial',
          query: 'What do you offer?',
          answer: 'Double room $220.',
          results: [{ name: 'Rooms', url: site + '/rooms' }],
          actions: { links: [{ label: 'Book a room', url: site + '/book' }] },
        })
      return new Response(serviceReply, { status, headers: { 'content-type': 'text/plain' } })
    }
    if (request.url === api + '/v1/mcp') {
      const { id, method } = await request.clone().json()
      const result = method === 'tools/list'
        ? { tools: [{ name: 'ask_business' }] }
        : { content: [{ type: 'text', text: serviceReply }] }
      return Response.json({ jsonrpc: '2.0', id, result })
    }
    if (request.url === api + '/v1/events') return new Response(null, { status: 204 })
    return new Response(html, { headers: { 'content-type': 'text/html' } })
  })
  const read = (path: string, options: RequestInit = { headers: chat }) =>
    worker.fetch(new Request(new URL(path, site), options), { ...linked, ...overrides }, ctx)
  return { read, requests, pending }
}

afterEach(() => vi.unstubAllGlobals())

describe('on a proxied website', () => {
  it('serves the actual origin with an invitation, first question and matching review links', async () => {
    const { read, requests } = fixture()
    const response = await read('/', { headers: { ...chat, cookie: 'visitor=private' } })
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(response.headers.get('link')).toContain('</ask>; rel="service-desc"')
    expect(response.headers.get('cache-control')).toContain('no-store')
    const copy = await response.text()
    expect(copy).toContain('$220')
    expect(copy).toContain(site + '/book')
    expect(copy).toContain(site + '/quote')
    expect(copy).toContain(site + '/ask?q=')
    expect(copy).not.toContain(key)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe(site + '/')
    expect(requests[0]?.headers.get('cookie')).toBeNull()
    expect(requests[0]?.headers.get('authorization')).toBeNull()
  })

  it('only sends the question and format to the service and keeps its response out of caches', async () => {
    const { read, requests } = fixture()
    const result = await read(question + '&campaign=private', {
      headers: { ...chat, cookie: 'session=private', authorization: 'Basic private' },
    })
    expect(await result.text()).toBe(serviceReply)
    expect(result.headers.get('cache-control')).toContain('no-store')
    expect(requests).toHaveLength(1)
    const sent = requests[0]!
    expect(sent.url).toBe(api + '/v1/ask')
    expect(sent.method).toBe('POST')
    expect(sent.headers.get('authorization')).toBe('Bearer ' + key)
    expect(sent.headers.get('cookie')).toBeNull()
    expect(await sent.json()).toEqual({ query: 'What do you offer?', format: 'md' })
  })

  it('opens a chat link as a usable answer without calling a booking page', async () => {
    const { read, requests } = fixture({ REBILDER_ASK_PATH: '/ask-this-site' })
    const headers = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'document' }
    const blank = await read('/ask-this-site', { headers })
    expect(await blank.text()).toContain('<form method="get"')
    expect(requests).toHaveLength(0)
    for (const [url, init] of [
      ['/ask-this-site?q=What+do+you+offer%3F&utm_source=chatgpt.com', { headers }],
      ['/ask-this-site?q=What+do+you+offer%3F&format=html', { headers: { accept: '*/*' } }],
    ] as const) {
      const response = await read(url, init)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('cache-control')).toContain('no-store')
      const page = await response.text()
      expect(page).toContain('Double room $220.')
      expect(page).toContain('href="' + site + '/rooms"')
      expect(page).toContain('href="' + site + '/book"')
      expect(page).toContain('name="q"')
      expect(page).not.toMatch(/<script|utm_source|local-worker-test-key/i)
    }
    expect(requests).toHaveLength(2)
    for (const sent of requests) {
      expect(sent.url).toBe(api + '/v1/ask')
      expect(await sent.json()).toEqual({ query: 'What do you offer?', format: 'json' })
    }
  })

  it('leaves an existing ask page alone with no key or when the owner picks another path', async () => {
    for (const env of [
      { REBILDER_API_KEY: '' },
      { REBILDER_ASK_PATH: '/ask-this-site' },
      { REBILDER_ASK_PATH: '/cart' },
    ]) {
      const { read, requests } = fixture(env)
      expect(await (await read(question)).text()).toBe(html)
      expect(requests.map((req) => req.url)).toEqual([site + question])
      const page = await read('/')
      if (env.REBILDER_ASK_PATH === '/ask-this-site') {
        expect(page.headers.get('link')).toContain('</ask-this-site>')
        expect(await (await read(question.replace('/ask', '/ask-this-site'))).text()).toBe(
          serviceReply,
        )
      } else {
        expect(await page.text()).not.toContain('/ask?q=')
        expect(page.headers.get('link') ?? '').not.toContain('service-desc')
      }
    }
  })

  it('passes /ask straight to the origin untouched when REBILDER_ASK_PATH is customized (--keep-ask)', async () => {
    for (const [reqPath, init] of [
      ['/ask', { headers: chat }],
      ['/ask?q=What+do+you+offer%3F&format=md', { headers: chat }],
      [
        '/ask?token=private',
        { headers: { ...chat, authorization: 'Bearer visitor', cookie: 'session=private' } },
      ],
      [
        '/ask',
        {
          method: 'POST',
          headers: { ...chat, 'content-type': 'application/x-www-form-urlencoded', cookie: 'session=private' },
          body: 'question=hours',
        },
      ],
    ] as const) {
      const { read, requests, pending } = fixture({
        REBILDER_ASK_PATH: '/ask-this-site',
        REBILDER_STORE_ID: 'store-a',
        REBILDER_REPORT_VISITS: 'true',
      })
      const response = await read(reqPath, init)
      await Promise.all(pending)
      expect(await response.text()).toBe(html)
      expect(response.headers.get('link')).toBeNull()
      expect(response.headers.get('vary')).toBeNull()
      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe(site + reqPath)
      expect(pending).toHaveLength(0)
      if ('body' in init) expect(await requests[0]?.text()).toBe('question=hours')
      if ('authorization' in init.headers) {
        expect(requests[0]?.headers.get('authorization')).toBe('Bearer visitor')
      }
      if ('cookie' in init.headers) {
        expect(requests[0]?.headers.get('cookie')).toBe('session=private')
      }
    }
  })

  it('does not lose the original site to a disabled or mismatched Worker', async () => {
    for (const address of [
      'https://other.example/ask?q=hello',
      'http://www.pine.example/ask?q=hello',
      'https://www.pine.example:8081/ask?q=hello',
    ]) {
      const { read, requests } = fixture()
      expect(await (await read(address)).text()).toBe(html)
      expect(requests.map((req) => req.url)).toEqual([address])
      expect(requests[0]?.headers.get('authorization')).toBeNull()
    }
    const preview = fixture()
    expect((await preview.read('https://site.example.workers.dev/ask?q=hello')).status).toBe(404)
    expect(preview.requests).toHaveLength(0)
  })

  it('forwards forms, account pages, auth and signed links without an extra page read', async () => {
    for (const [path, init] of [
      ['/cart', { headers: chat }],
      ['/de/checkout/1', { headers: chat }],
      ['/ACCOUNT/', { headers: chat }],
      ['/%61dmin/', { headers: chat }],
      ['/url?token=private', { headers: chat }],
      ['/', { headers: { ...chat, authorization: 'Bearer visitor' } }],
      ['/contact', { method: 'POST', body: 'message=example', headers: chat }],
    ] as const) {
      const { read, requests } = fixture()
      expect(await (await read(path, init)).text()).toBe(html)
      expect(requests.map((request) => request.url)).toEqual([site + path])
      expect(requests[0]?.headers.has('x-rebilder-page-read')).toBe(false)
      if ('body' in init) expect(await requests[0]?.text()).toBe('message=example')
    }
  })

  it('keeps reporting off unless configured, and sends it only for a reader', async () => {
    const off = fixture({ REBILDER_STORE_ID: 'store-a' })
    await off.read('/')
    expect(off.requests).toHaveLength(1)
    expect(off.pending).toHaveLength(0)
    const on = fixture({ REBILDER_STORE_ID: 'store-a', REBILDER_REPORT_VISITS: 'true' })
    await on.read('/', {
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 Chrome/134.0 Safari/537.36' },
    })
    expect(on.pending).toHaveLength(0)
    await on.read('/')
    await Promise.all(on.pending)
    expect(on.pending).toHaveLength(1)
    const events = on.requests.filter((req) => req.url === api + '/v1/events')
    expect(events).toHaveLength(1)
    const batch = await events[0]!.json()
    expect(batch).toMatchObject({ events: [{ store_id: 'store-a' }] })
    expect(JSON.stringify(batch)).not.toContain(key)
  })

  it('retains the per-client question budget across fetch calls and accepts rotated keys', async () => {
    const { read, requests } = fixture()
    const options = { headers: { ...chat, 'cf-connecting-ip': '192.0.2.1' } }
    for (let i = 0; i < 30; i++) expect((await read(question, options)).status).toBe(200)
    expect((await read(question, options)).status).toBe(429)
    expect(requests).toHaveLength(30)
    const rotated = fixture({ REBILDER_API_KEY: 'rotated-test-key' })
    expect((await rotated.read(question, options)).status).toBe(200)
    expect(rotated.requests[0]?.headers.get('authorization')).toBe('Bearer rotated-test-key')
  })

  it('keeps the website up during a failed answer and never substitutes private errors for a reply', async () => {
    const { read } = fixture({}, 500)
    const failed = await read(question)
    expect(failed.status).toBe(503)
    expect(await failed.text()).not.toContain(serviceReply)
    expect(await (await read('/', { headers: { accept: 'text/html' } })).text()).toBe(html)
    expect(await (await read('/')).text()).toContain('$220')
  })
})

describe('optional MCP on the Worker', () => {
  const request = {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: 'Bearer private',
      cookie: 'visitor=private',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }

  it('publishes only the connected path and keeps visitor credentials out of MCP', async () => {
    const { read, requests } = fixture({ REBILDER_MCP: 'true', REBILDER_ASK_PATH: '/ask-this-site' })
    const directory = await (await read('/llms.txt')).text()
    expect(directory).toContain(site + '/mcp')
    expect(directory).toContain(site + '/ask-this-site?q=')
    expect(await (await read('/ask-this-site')).text()).toContain(site + '/mcp')
    requests.length = 0
    for (const method of ['GET', 'DELETE']) {
      const response = await read('/mcp', { method })
      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
    }
    const list = await read('/mcp', request)
    expect(list.headers.get('cache-control')).toContain('no-store')
    expect((await list.json()).result.tools).toEqual([{ name: 'ask_business' }])
    expect(requests).toHaveLength(1)
    const sent = requests[0]!
    expect(sent.url).toBe(api + '/v1/mcp')
    expect(sent.headers.get('authorization')).toBe('Bearer ' + key)
    expect(sent.headers.has('cookie')).toBe(false)
    expect(await sent.text()).toBe(request.body)
  })

  it('leaves existing site routes and unrelated requests untouched', async () => {
    for (const [env, path] of [
      [{}, '/mcp'],
      [{ REBILDER_MCP: 'false' }, '/mcp'],
      [{ REBILDER_MCP: 'true', REBILDER_API_KEY: '' }, '/mcp'],
      [{ REBILDER_MCP: 'true', REBILDER_ASK_PATH: '/cart' }, '/mcp'],
      [{ REBILDER_MCP: 'true' }, '/mcp?signature=private'],
      [{ REBILDER_MCP: 'true' }, '/other'],
    ] as const) {
      const { read, requests } = fixture(env)
      expect(await (await read(path, request)).text()).toBe(html)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe(site + path)
      expect(requests[0]?.headers.get('authorization')).toBe('Bearer private')
      if (path === '/mcp') expect(await (await read('/llms.txt')).text()).not.toContain(site + '/mcp')
    }
  })

  it('changes discovery immediately when the owner switches MCP off', async () => {
    const directory = async (value: string) =>
      (await fixture({ REBILDER_MCP: value }).read('/llms.txt')).text()
    expect(await directory('true')).toContain(site + '/mcp')
    expect(await directory('false')).not.toContain(site + '/mcp')
  })
})
