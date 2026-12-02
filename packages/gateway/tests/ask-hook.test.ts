/**
 * GatewayConfig.ask, askPath, and interceptSearch tests.
 *
 * Covers:
 * - GET/POST routing on askPath (default '/ask' and custom path)
 * - Access control runs before config.ask (denied/limited agents cost nothing)
 * - Throw / rejection containment to null fallthrough
 * - Single event emission with scrubbed query intent signals + stripping of
 *   internal x-rebilder-intent-* headers
 * - Agent-only search interception (humans and crawlers NEVER intercepted)
 * - Discovery Link: </ask>; rel="service-desc"; type="application/json" on
 *   negotiated markdown responses only (and omitted when unset)
 */

import { describe, expect, it, vi } from 'vitest'
import {
  INTENT_HEADER_QUERY,
  INTENT_HEADER_RESULTS,
  INTENT_HEADER_TOOL,
  type RebilderEventV0,
} from '@rebilder/events'
import { handleRequest, type GatewayConfig } from '../src/index'
import { DEFAULT_ASK_PATH } from '../src/core/ask'
import {
  BROWSER_CHROME_HEADERS,
  CLAUDE_CODE_HEADERS,
  GOOGLEBOT_HEADERS,
  GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS,
  PDP_PATH,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
} from './fixtures'

function askResponse(body: Record<string, unknown>, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  })
}

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { storeId: 'store_test', sources: pathMatchedSources(), ...overrides }
}

describe('GatewayConfig.ask — GET/POST routing on askPath', () => {
  it('exports DEFAULT_ASK_PATH as /ask', () => {
    expect(DEFAULT_ASK_PATH).toBe('/ask')
  })

  it('routes GET /ask?q=... and GET /ask?query=... to config.ask', async () => {
    const seen: string[] = []
    const cfg = config({
      ask: async (_req, query) => {
        seen.push(query)
        return askResponse({ status: 'answered', answer: `Answer for ${query}`, results: [] })
      },
    })

    const resQ = await handleRequest(
      makeRequest('/ask?q=return%20policy', CLAUDE_CODE_HEADERS),
      cfg,
    )
    expect(resQ?.status).toBe(200)
    expect(await resQ?.json()).toMatchObject({ answer: 'Answer for return policy' })

    const resQuery = await handleRequest(
      makeRequest('/ask?query=shipping%20cost', { accept: 'application/json' }),
      cfg,
    )
    expect(resQuery?.status).toBe(200)
    expect(await resQuery?.json()).toMatchObject({ answer: 'Answer for shipping cost' })
    expect(seen).toEqual(['return policy', 'shipping cost'])
  })

  it('routes POST /ask with JSON { query } without consuming req.body', async () => {
    let seenQuery = ''
    let bodyStillReadable = ''
    const cfg = config({
      ask: async (req, query) => {
        seenQuery = query
        bodyStillReadable = await req.text()
        return askResponse({ status: 'answered', answer: 'Free shipping over $50.', results: [] })
      },
    })

    const payload = JSON.stringify({ query: 'free shipping threshold' })
    const res = await handleRequest(
      new Request(`${STORE_ORIGIN}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'ChatGPT-User/1.0' },
        body: payload,
      }),
      cfg,
    )
    expect(res?.status).toBe(200)
    expect(seenQuery).toBe('free shipping threshold')
    expect(bodyStillReadable).toBe(payload)
  })

  it('keeps the original POST req.body unconsumed on null fallthrough (including with spoofed verification headers)', async () => {
    const payload = JSON.stringify({ query: 'bulk pricing' })
    const seenDownstream: { body: string; verified: string | null }[] = []
    const cfg = config({
      ask: async (downstream) => {
        seenDownstream.push({
          body: await downstream.text(),
          verified: downstream.headers.get('x-rebilder-agent-verified'),
        })
        return null
      },
    })

    const plainReq = new Request(`${STORE_ORIGIN}/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...CLAUDE_CODE_HEADERS },
      body: payload,
    })
    expect(await handleRequest(plainReq, cfg)).toBeNull()
    expect(await plainReq.text()).toBe(payload)

    const spoofedReq = new Request(`${STORE_ORIGIN}/ask`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...CLAUDE_CODE_HEADERS,
        'x-rebilder-agent-verified': 'true',
      },
      body: payload,
    })
    expect(await handleRequest(spoofedReq, cfg)).toBeNull()
    expect(await spoofedReq.text()).toBe(payload)
    expect(seenDownstream).toEqual([
      { body: payload, verified: null },
      { body: payload, verified: null },
    ])
  })

  it('supports a custom askPath and falls back safely on malformed askPath values', async () => {
    const ask = vi.fn(async (_req: Request, query: string) => askResponse({ query }))
    const custom = config({ ask, askPath: '/api/ask/' })

    expect(await handleRequest(makeRequest('/ask?q=hours', CLAUDE_CODE_HEADERS), custom)).toBeNull()
    const hit = await handleRequest(makeRequest('/API/ASK?q=hours', CLAUDE_CODE_HEADERS), custom)
    expect(hit?.status).toBe(200)
    expect(ask).toHaveBeenCalledTimes(1)

    for (const badPath of ['/', 'relative', '/ask\r\nX-Evil: 1', '/ask;rel=evil', '/../etc']) {
      const md = await handleRequest(
        makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
        config({ askPath: badPath }),
      )
      expect(md?.headers.get('link')).toBe(
        `<${STORE_ORIGIN}${PDP_PATH}>; rel="canonical", </ask>; rel="service-desc"; type="application/json"`,
      )
    }
  })

  it('enforces config.access BEFORE invoking config.ask so denied agents cost nothing', async () => {
    const ask = vi.fn(async () => askResponse({ status: 'answered' }))
    const events: RebilderEventV0[] = []
    const cfg = config({
      ask,
      access: { default: 'deny' },
      onEvent: (event) => void events.push(event),
    })

    // Identified agent denied
    const agentDenied = await handleRequest(makeRequest('/ask?q=price', CLAUDE_CODE_HEADERS), cfg)
    expect(agentDenied?.status).toBe(403)
    expect(ask).not.toHaveBeenCalled()

    // Unidentified caller hitting /ask cannot bypass default-deny by spoofing browser UA
    const spoofedDenied = await handleRequest(
      makeRequest('/ask?q=price', BROWSER_CHROME_HEADERS),
      cfg,
    )
    expect(spoofedDenied?.status).toBe(403)
    expect(ask).not.toHaveBeenCalled()

    expect(events).toHaveLength(2)
    expect(events.every((e) => e.response.path === 'denied')).toBe(true)
  })

  it('strips spoofed x-rebilder-agent-verified headers before calling config.ask', async () => {
    let seenVerified: string | null = 'unset'
    const cfg = config({
      ask: async (req) => {
        seenVerified = req.headers.get('x-rebilder-agent-verified')
        return askResponse({ ok: true })
      },
    })
    await handleRequest(
      makeRequest('/ask?q=hours', {
        ...CLAUDE_CODE_HEADERS,
        'x-rebilder-agent-verified': 'true',
      }),
      cfg,
    )
    expect(seenVerified).toBeNull()
  })

  it('contains throws and null returns to null fallthrough and still emits one event', async () => {
    const events: RebilderEventV0[] = []
    const throwing = await handleRequest(
      makeRequest('/ask?q=hours', CLAUDE_CODE_HEADERS),
      config({
        ask: async () => {
          throw new Error('ask backend failed')
        },
        onEvent: (event) => void events.push(event),
      }),
    )
    expect(throwing).toBeNull()

    const nullish = await handleRequest(
      makeRequest('/ask?q=hours', CLAUDE_CODE_HEADERS),
      config({
        ask: async () => null,
        onEvent: (event) => void events.push(event),
      }),
    )
    expect(nullish).toBeNull()
    expect(events).toHaveLength(2)
    expect(events[0]?.response.path).toBe('protocol')
    expect(events[0]?.request.intent_signals).toMatchObject({ tool: 'ask', query: 'hours' })
  })

  it('reads and strips x-rebilder-intent-* headers and scrubs PII queries fail-closed', async () => {
    const events: RebilderEventV0[] = []
    const cfg = config({
      ask: async () =>
        askResponse(
          { status: 'answered', answer: '30 days.', results: [{ name: 'Returns' }] },
          {
            [INTENT_HEADER_TOOL]: 'nlweb.ask',
            [INTENT_HEADER_QUERY]: encodeURIComponent('return window'),
            [INTENT_HEADER_RESULTS]: '1',
          },
        ),
      onEvent: (event) => void events.push(event),
    })

    const res = await handleRequest(makeRequest('/ask?q=return%20window', CLAUDE_CODE_HEADERS), cfg)
    expect(res?.headers.get(INTENT_HEADER_TOOL)).toBeNull()
    expect(res?.headers.get(INTENT_HEADER_QUERY)).toBeNull()
    expect(res?.headers.get(INTENT_HEADER_RESULTS)).toBeNull()
    expect(events).toHaveLength(1)
    expect(events[0]?.request.intent_signals).toMatchObject({
      tool: 'nlweb.ask',
      query: 'return window',
      result_count: 1,
    })

    // PII query via POST body is dropped fail-closed
    const piiEvents: RebilderEventV0[] = []
    await handleRequest(
      new Request(`${STORE_ORIGIN}/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...CLAUDE_CODE_HEADERS },
        body: JSON.stringify({ query: 'order for alice@example.com phone 555-123-4567' }),
      }),
      config({
        ask: async () => askResponse({ status: 'unanswered', answer: null, results: [] }),
        onEvent: (event) => void piiEvents.push(event),
      }),
    )
    expect(piiEvents).toHaveLength(1)
    expect(piiEvents[0]?.request.intent_signals.tool).toBe('ask')
    expect(piiEvents[0]?.request.intent_signals.query).toBeUndefined()
  })
})

describe('GatewayConfig.interceptSearch — agent-only search interception', () => {
  it('intercepts ?q=, ?s=, ?search=, ?query= for agents and markdown requesters when enabled', async () => {
    const seen: string[] = []
    const cfg = config({
      interceptSearch: true,
      ask: async (_req, query) => {
        seen.push(query)
        return askResponse({ status: 'answered', answer: `Found ${query}`, results: [] })
      },
    })

    for (const url of ['/?q=boots', '/search?s=jackets', '/find?search=tents', '/shop?query=packs']) {
      const res = await handleRequest(makeRequest(url, CLAUDE_CODE_HEADERS), cfg)
      expect(res?.status).toBe(200)
      expect(res?.headers.get('content-type')).toContain('application/json')
    }
    expect(seen).toEqual(['boots', 'jackets', 'tents', 'packs'])

    // Explicit Accept: text/markdown also qualifies
    const mdAccept = await handleRequest(
      makeRequest('/?q=gloves', { accept: 'text/markdown', 'user-agent': 'Mozilla/5.0' }),
      cfg,
    )
    expect(mdAccept?.status).toBe(200)
    expect(seen).toContain('gloves')
  })

  it('NEVER intercepts humans or search crawlers (Googlebot even with Accept: text/markdown)', async () => {
    const ask = vi.fn(async () => askResponse({ status: 'answered' }))
    const cfg = config({ interceptSearch: true, ask })

    expect(await handleRequest(makeRequest('/?q=boots', BROWSER_CHROME_HEADERS), cfg)).toBeNull()
    expect(await handleRequest(makeRequest('/?q=boots', GOOGLEBOT_HEADERS), cfg)).toBeNull()
    expect(
      await handleRequest(makeRequest('/?q=boots', GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS), cfg),
    ).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('does not intercept when interceptSearch is false/unset, and falls back to markdown on null/throw', async () => {
    const ask = vi.fn(async () => askResponse({ status: 'answered' }))
    const disabled = config({ ask })
    const md = await handleRequest(makeRequest(`${PDP_PATH}?q=trail`, CLAUDE_CODE_HEADERS), disabled)
    expect(md?.headers.get('content-type')).toContain('text/markdown')
    expect(ask).not.toHaveBeenCalled()

    const fallbackMd = await handleRequest(
      makeRequest(`${PDP_PATH}?q=trail`, CLAUDE_CODE_HEADERS),
      config({
        interceptSearch: true,
        ask: async () => {
          throw new Error('boom')
        },
      }),
    )
    expect(fallbackMd?.headers.get('content-type')).toContain('text/markdown')
  })
})

describe('discovery Link header on negotiated markdown responses', () => {
  it('preserves existing Link header byte-for-byte when neither ask nor askPath is set', async () => {
    const res = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config())
    expect(res?.headers.get('link')).toBe(`<${STORE_ORIGIN}${PDP_PATH}>; rel="canonical"`)
  })

  it('appends service-desc Link on negotiated markdown when ask or askPath is configured', async () => {
    const withHook = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ ask: async () => null }),
    )
    expect(withHook?.headers.get('link')).toBe(
      `<${STORE_ORIGIN}${PDP_PATH}>; rel="canonical", </ask>; rel="service-desc"; type="application/json"`,
    )

    const withPathOnly = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ askPath: '/api/ask' }),
    )
    expect(withPathOnly?.headers.get('link')).toBe(
      `<${STORE_ORIGIN}${PDP_PATH}>; rel="canonical", </api/ask>; rel="service-desc"; type="application/json"`,
    )
  })

  it('keeps .md URL variant Link header untouched for backward compatibility', async () => {
    const variant = await handleRequest(
      makeRequest(`${PDP_PATH}.md`, BROWSER_CHROME_HEADERS),
      config({ markdownUrls: true, askPath: '/ask' }),
    )
    expect(variant?.headers.get('link')).toBe(`<${STORE_ORIGIN}${PDP_PATH}>; rel="canonical"`)
  })
})
