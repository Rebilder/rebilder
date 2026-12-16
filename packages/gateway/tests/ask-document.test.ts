import { describe, expect, it, vi } from 'vitest'
import { INTENT_HEADER_TOOL, type RebilderEventV0 } from '@rebilder/events'
import { askDocumentResponse, createRebilderAsk, handleRequest, wantsAskDocument } from '../src/index'

const host = 'garden.example'
const site = 'https://' + host
const buyer = 'Can I get a complimentary bottle of wine if I pay full price for the Garden Room'
const navigation = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-dest': 'document' }
const question = (params = '', headers = navigation, method = 'GET') =>
  new Request(site + '/ask?q=' + encodeURIComponent(buyer) + params, { headers, method })
const reply = {
  site, query: buyer, status: 'partial', protocol: 'nlweb/0.5',
  answer: 'At the full rate you can ask for a bottle of wine. The hotel confirms any change.',
  actions: { handoff: { label: 'Ask the hotel', kind: 'negotiate', url: site + '/requests' } },
  results: [{ name: 'Garden room', url: site + '/rooms' }, { name: 'Policy', url: site + '/requests' }],
}
function setup(payload: unknown = reply) {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    Response.json(payload, { headers: { 'set-cookie': 'never=share', 'x-debug': 'backend' } }))
  const ask = createRebilderAsk({ apiKey: 'test-secret', fetch })
  const events: RebilderEventV0[] = []
  const config = { ask, storeId: site, sources: {}, onEvent: (e: RebilderEventV0) => { events.push(e) } }
  return { ask, fetch, events, config }
}

describe('opening an answer in the browser', () => {
  it('keeps explicit formats, non-navigation requests, connection checks, HEAD and POST separate', () => {
    expect(wantsAskDocument(question())).toBe(true)
    expect(wantsAskDocument(new Request(site + '/ask?format=html'))).toBe(true)
    expect(wantsAskDocument(new Request(site + '/ask', { headers: { accept: 'text/html' } }))).toBe(false)
    expect(wantsAskDocument(new Request(site + '/ask?format=html', { headers: { 'x-rebilder-connect': 'a'.repeat(32) } }))).toBe(false)
    for (const method of ['HEAD', 'POST']) expect(wantsAskDocument(question('&format=html', navigation, method))).toBe(false)
    for (const accept of ['application/json', 'text/markdown', 'text/html,text/markdown', '*/*']) {
      expect(wantsAskDocument(question('', { ...navigation, accept }))).toBe(false)
    }
    for (const params of ['&format=md', '&format=json', '&mode=facts', '&format=markdown']) {
      expect(wantsAskDocument(question(params))).toBe(false)
    }
  })

  it('returns the same answer with a real action, source and editable form on a custom route', async () => {
    const { fetch, config, events } = setup()
    const req = new Request(site + '/ask-this-site?' + new URLSearchParams({ q: buyer, utm_source: 'chatgpt.com' }), {
      headers: { ...navigation, cookie: 'local=only' },
    })
    const res = await handleRequest(req, { ...config, askPath: '/ask-this-site' })
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toContain('text/html')
    expect(res?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res?.headers.get('cache-control')).toBe('private, no-store')
    expect(res?.headers.get('content-security-policy')).toContain("form-action 'self'")
    expect(res?.headers.get('x-robots-tag')).toBe('noindex')
    expect(res?.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res?.headers.get('vary')).toContain('Sec-Fetch-Dest')
    for (const name of ['set-cookie', 'x-debug', INTENT_HEADER_TOOL]) expect(res?.headers.has(name)).toBe(false)
    const html = await res!.text()
    expect(html).toContain(reply.answer)
    expect(html).toContain('href="' + site + '/requests">Ask the hotel</a>')
    expect(html.match(/\/requests/g)).toHaveLength(1)
    expect(html).toContain('href="' + site + '/rooms">Garden room</a>')
    expect(html).toContain('value="' + buyer + '"')
    expect(html).toContain('<form method="get"')
    expect(html).toContain('name="format" value="html"')
    expect(html).not.toMatch(/<script|<iframe|<form [^>]+action=|test-secret|utm_source|authorization|local=only|x-debug/i)
    expect(fetch).toHaveBeenCalledTimes(1)
    const init = fetch.mock.calls[0]![1]!
    expect(JSON.parse(String(init.body))).toEqual({ query: buyer, format: 'json' })
    expect(new Headers(init.headers).get('accept')).toBe('application/json')
    expect(new Headers(init.headers).has('cookie')).toBe(false)
    expect(events).toHaveLength(1)
  })

  it('opens an empty form without calling the service or counting a question', async () => {
    const { config, ask, fetch, events } = setup()
    const req = new Request(site + '/ask', { headers: navigation })
    for (const res of [await handleRequest(req, config), await ask(req, '')]) {
      const html = await res!.text()
      expect(html).toContain('<h1>Ask a question</h1>')
      expect(html).toContain('<input id="q"')
      expect(html).not.toContain('href="https://')
    }
    const off = await handleRequest(req, { ...config, askPage: false })
    expect(off?.status).toBe(400)
    expect(events[0]).toMatchObject({
      response: { path: 'html-variant' },
      request: { intent_signals: { tool: 'ask.page' } },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps hooks in control of their own responses', async () => {
    const { config } = setup()
    const res = await handleRequest(question(), { ...config, ask: async () => Response.json({ app: true }) })
    expect(await res?.json()).toEqual({ app: true })
  })

  it('escapes every field, ignores a suggested origin and declines non-public destinations', async () => {
    const value = {
      ...reply, site: 'https://other.example', query: '" autofocus x="', answer: 'Garden <b>room</b> & bath',
      actions: { links: [
        { url: site + '/request', label: 'Talk <b>now</b>' },
        { url: 'https://other.example/buy', label: 'External' },
        { url: site + '/checkout', label: 'Pay' },
        { url: site + '/redirect?to=elsewhere', label: 'Leave' },
      ] },
      results: [
        { url: 'https://www.garden.example/suite', name: 'Suite & spa' },
        ...['/cart/', '/%6C%6Fgin', '/wp-admin/', '/checkout', '/%252e', '/path#token', '/order?cancel=x'].map(
          (path) => ({ name: 'Not public', url: site + path }),
        ),
      ],
    }
    const text = await askDocumentResponse(host, value)!.text()
    expect(text).toContain('Talk &lt;b&gt;now&lt;/b&gt;')
    expect(text).toContain('Suite &amp; spa')
    expect(text).toContain('value="&quot; autofocus x=&quot;"')
    expect(text).toContain('Garden &lt;b&gt;room&lt;/b&gt; &amp; bath')
    expect(text).not.toMatch(/<b>|other\.example|Not public|checkout|redirect/)
    expect(askDocumentResponse(host, { answer: 'Yes.' })).toBeNull()
    expect(askDocumentResponse(host, null)).toBeNull()
  })

  it('displays a gap without inventing a source, and refuses unrecognized responses from a service', async () => {
    const { ask } = setup({ ...reply, answer: null, status: 'unanswered', actions: undefined, results: [] })
    const res = await ask(question('&format=html'), buyer)
    expect(await res!.text()).toContain('No answer yet')
    for (const fetch of [async () => Response.json({ answer: 'Yes' }), async () => new Response('Error', { headers: { 'content-type': 'text/html' } })]) {
      const hook = createRebilderAsk({ apiKey: 'test-secret', fetch })
      expect((await hook(question(), buyer))?.status).toBe(503)
    }
  })

  it('only links to the calendar review for the named service and time', async () => {
    const schedule = 'https://api.rebilder.com/v1/bookings/00000000-0000-4000-8000-000000000001/request'
    const start = '2026-12-14T15:00:00.000Z'
    const request = schedule + '?' + new URLSearchParams({ service: 'cut', start })
    const bad = [request.replace('cut', 'color'), request + '&extra=1', request.replace('15%', '16%'),
      request.replace('0001/request', '0002/request'), request.replace('/request', ''), request.replace('api.rebilder', 'other')]
    const data = {
      ...reply, query: 'When can I book?', answer: null, status: 'unanswered', actions: undefined, results: [],
      open_times: {
        booking: 'request', time_zone: 'America/New_York', schedule_url: schedule,
        services: [{ name: 'Haircut', id: 'cut', duration_minutes: 30, price_minor: 4000, currency: 'USD',
          times: [{ local: 'Mon, Dec 14, 10:00 AM', start, request_url: request }] }],
        how_to_book: { method: 'POST', body: { secret: 'not for display' } },
      },
    }
    const page = async () => askDocumentResponse(host, data)!.text()
    const text = await page()
    expect(text).toContain('Haircut · 30 min')
    expect(text).toContain('America/New_York')
    expect(text).toContain('href="' + request.replace('&', '&amp;') + '">Mon, Dec 14, 10:00 AM')
    expect(text).toContain('The business confirms each request.')
    expect(text).not.toMatch(/not for display|POST/)
    for (const raw of bad) {
      data.open_times.services[0]!.times[0]!.request_url = raw
      expect(await page()).not.toContain('?service=')
    }
    data.open_times.booking = 'none'
    expect(await page()).not.toContain('api.rebilder.com')
  })
})

describe('booking choices on a public answer', () => {
  const schedule = 'https://api.rebilder.com/v1/bookings/00000000-0000-4000-8000-000000000001/request'
  const other = schedule.replace('0001/request', '0002/request')
  const start = '2026-12-14T15:00:00.000Z'
  const request = schedule + '?' + new URLSearchParams({ service: 'cut', start })
  const times = {
    booking: 'request', time_zone: 'America/New_York', schedule_url: schedule,
    services: [{ name: 'Haircut', id: 'cut', duration_minutes: 30, price_minor: 4000, currency: 'USD',
      times: [{ local: 'Mon, Dec 14, 10:00 AM', start, request_url: request }] }],
  }
  const live = {
    ...reply, query: 'Can I book a haircut?', answer: 'Haircut duration: 30 minutes',
    results: [{ name: 'Haircut', url: site + '/haircut', facts: { 'Haircut duration': '30 minutes' } }],
    open_times: times,
    actions: { links: [
      ...Array.from({ length: 5 }, () => ({ label: 'Time', kind: 'book', url: request })),
      { label: 'View schedule', kind: 'book', url: schedule },
      { label: 'Other schedule', kind: 'book', url: other },
      { label: 'Contact us', kind: 'contact', url: site + '/contact' },
    ] },
  }

  it('leads a duration-only booking answer with a review step and a single matching schedule', async () => {
    const html = await askDocumentResponse(host, live)!.text()
    expect(html).toContain('<h1>Choose a time</h1>')
    expect(html).toContain('Review the details before you send a request.')
    expect(html).toContain('The business confirms each request.')
    expect(html).toContain('Haircut · 30 min')
    expect(html).toContain('$40.00')
    expect(html).toContain('href="' + site + '/haircut"')
    expect(html).toContain('Contact us')
    expect(html.split('href="' + schedule + '"')).toHaveLength(2)
    expect(html).not.toContain(other)
  })

  it('links the matching service page once when a directory also lists other appointments', async () => {
    const html = await askDocumentResponse(host, {
      ...live, results: [
        { ...live.results[0], url: site },
        { name: 'Haircut', url: site + '/haircut' },
        { name: 'Haircut elsewhere', url: site + '/other' },
      ],
    })!.text()
    expect(html).toContain('href="' + site + '/haircut">Haircut</a>')
    expect(html.match(/>Haircut<\/a>/g)).toHaveLength(1)
    expect(html).not.toContain('Haircut elsewhere')
    const fallback = await askDocumentResponse(host, {
      ...live, results: [{ ...live.results[0], url: site }, { name: 'Haircut', url: site + '/account' }],
    })!.text()
    expect(fallback).toContain('href="' + site + '/">Haircut</a>')
  })

  it('retains a written condition and distinguishes immediate booking from a request', async () => {
    const answer = 'Before the haircut, you need to fill out the visitor form.'
    const written = await askDocumentResponse(host, { ...live, answer })!.text()
    expect(written).toContain(answer)
    const condition = 'Haircut duration: 30 minutes for children only'
    const conditional = await askDocumentResponse(host, {
      ...live, answer: condition, results: [{ ...live.results[0], facts: { 'Haircut duration': '30 minutes for children only' } }],
    })!.text()
    expect(conditional).toContain(condition)
    const instant = await askDocumentResponse(host, { ...live, open_times: { ...times, booking: 'instant' } })!.text()
    expect(instant).toContain('Review the details before you book.')
    expect(instant).not.toContain('each request')
  })

  it.each([
    { ...times, booking: 'none' },
    { ...times, schedule_url: undefined },
    { ...times, schedule_url: 'https://unknown.example/invalid' },
  ])('does not keep a booking link when the review schedule cannot be verified', async (open_times) => {
    const html = await askDocumentResponse(host, { ...live, open_times })!.text()
    expect(html).not.toContain('api.rebilder.com')
    expect(html).not.toContain('Choose a time')
    expect(html).toContain('Contact us')
  })
})
