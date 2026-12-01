/**
 * Access control as it behaves through `handleRequest` — the properties that
 * only exist once enforcement is wired into the request path.
 *
 * The important one is that a denial costs the merchant NOTHING: no source
 * resolver runs, no protocol handler is invoked, no markdown is rendered. A
 * denial that still paid for the work it refused to serve would make an abusive
 * client cheaper to serve, not more expensive, which is backwards.
 *
 * The second is that the event still fires. A merchant who cannot see what
 * their policy turned away cannot tell a working policy from one quietly
 * blocking their best traffic — and "agents that reached your site" would
 * silently keep counting the ones that did not.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { RebilderEventV0 } from '@rebilder/events'
import type { AgentKeyRegistry } from '@rebilder/agent-detect'
import { handleRequest } from '../src/core/handle'
import { createGatewayRouteHandler, createGatewayProxy } from '../src/adapters/next/index'
import type { GatewayConfig } from '../src/core/types'

function markdownRequest(url = 'https://shop.example.com/products/x'): Request {
  return new Request(url, { headers: { accept: 'text/markdown' } })
}

function browserRequest(url = 'https://shop.example.com/products/x'): Request {
  return new Request(url, { headers: { accept: 'text/html' } })
}

function googlebotRequest(url = 'https://shop.example.com/products/x'): Request {
  return new Request(url, {
    headers: {
      accept: 'text/html',
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    },
  })
}

const DOCUMENT = {
  url: 'https://shop.example.com/products/x',
  title: 'A product page',
  facts: [{ label: 'Price', value: { type: 'text' as const, value: 'ten pounds' } }],
}

function config(overrides: Partial<GatewayConfig> = {}): {
  config: GatewayConfig
  events: RebilderEventV0[]
  documentResolver: ReturnType<typeof vi.fn>
} {
  const events: RebilderEventV0[] = []
  const documentResolver = vi.fn(() => DOCUMENT)
  return {
    events,
    documentResolver,
    config: {
      storeId: 'store_test',
      sources: { document: documentResolver as never },
      onEvent: (event) => {
        events.push(event)
      },
      ...overrides,
    },
  }
}

// ---------------------------------------------------------------------------

describe('a denial costs the merchant nothing', () => {
  it('never calls a source resolver', async () => {
    const { config: cfg, documentResolver } = config({
      access: { rules: [{ subject: '*', action: 'deny' }] },
    })
    const response = await handleRequest(markdownRequest(), cfg)

    expect(response?.status).toBe(403)
    expect(documentResolver).not.toHaveBeenCalled()
  })

  it('never invokes the protocol handler', async () => {
    const protocols = vi.fn(async () => new Response('protocol'))
    const { config: cfg } = config({
      access: { rules: [{ subject: '*', action: 'deny' }] },
      protocols,
    })
    const response = await handleRequest(
      new Request('https://shop.example.com/.well-known/ucp', {
        headers: { accept: 'application/json', 'user-agent': 'ChatGPT-User/1.0' },
      }),
      cfg,
    )

    expect(response?.status).toBe(403)
    expect(protocols).not.toHaveBeenCalled()
  })
})

describe('a denial is still observed', () => {
  it('emits exactly one event, on the denied path', async () => {
    const { config: cfg, events } = config({
      access: { rules: [{ subject: '*', action: 'deny' }] },
    })
    await handleRequest(markdownRequest(), cfg)

    expect(events).toHaveLength(1)
    expect(events[0]?.response.path).toBe('denied')
    // No source was consulted, so this is not an Agent Miss — the site did not
    // fail to answer, it declined to.
    expect(events[0]?.response.coverage).toBe('not-applicable')
  })

  it('records the requester, so a merchant can see who they turned away', async () => {
    const { config: cfg, events } = config({
      access: { rules: [{ subject: '*', action: 'deny' }] },
    })
    await handleRequest(markdownRequest(), cfg)
    expect(events[0]?.requester.kind).toBe('agent')
  })

  it('emits a rate-limited denial too', async () => {
    const { config: cfg, events } = config({
      access: {
        rules: [{ subject: '*', action: 'limit', limit: { requests: 1, windowSeconds: 60 } }],
      },
    })
    await handleRequest(markdownRequest(), cfg)
    const second = await handleRequest(markdownRequest(), cfg)

    expect(second?.status).toBe(429)
    expect(second?.headers.get('retry-after')).not.toBeNull()
    expect(events).toHaveLength(2)
    expect(events[1]?.response.path).toBe('denied')
  })
})

describe('what a policy cannot reach', () => {
  it('serves a browser under a deny-all policy', async () => {
    const { config: cfg } = config({
      access: { default: 'deny', rules: [{ subject: '*', action: 'deny' }] },
    })
    // null = "serve your normal HTML", which is what a human must always get.
    await expect(handleRequest(browserRequest(), cfg)).resolves.toBeNull()
  })

  it('serves Googlebot under a deny-all policy', async () => {
    // consistent source content. An access policy that can deindex the merchant's site is one
    // that eventually will, and no merchant means that when they tick a box.
    const { config: cfg } = config({
      access: { default: 'deny', rules: [{ subject: '*', action: 'deny' }] },
    })
    await expect(handleRequest(googlebotRequest(), cfg)).resolves.toBeNull()
  })
})

describe('when no policy is configured', () => {
  it('behaves exactly as it did before the field existed', async () => {
    const { config: cfg, events, documentResolver } = config()
    const response = await handleRequest(markdownRequest(), cfg)

    expect(response?.headers.get('content-type')).toContain('text/markdown')
    expect(documentResolver).toHaveBeenCalled()
    expect(events[0]?.response.path).toBe('markdown')
  })

  it('serves an agent under an allow policy, unchanged', async () => {
    const { config: cfg, events } = config({
      access: { rules: [{ subject: '*', action: 'allow' }] },
    })
    const response = await handleRequest(markdownRequest(), cfg)
    expect(response?.headers.get('content-type')).toContain('text/markdown')
    expect(events[0]?.response.path).toBe('markdown')
  })
})

describe('the rate-limit budget is per gateway, not per process', () => {
  it('does not let one config throttle another', async () => {
    // A process can host more than one gateway — a monorepo dev server, a
    // multi-tenant host — and one tenant's traffic must not spend another's
    // budget. That is why the runtime is keyed on the config object.
    const limit = { requests: 1, windowSeconds: 60 }
    const a = config({ access: { rules: [{ subject: '*', action: 'limit', limit }] } })
    const b = config({ access: { rules: [{ subject: '*', action: 'limit', limit }] } })

    expect((await handleRequest(markdownRequest(), a.config))?.status).not.toBe(429)
    expect((await handleRequest(markdownRequest(), a.config))?.status).toBe(429)
    // b's budget is untouched.
    expect((await handleRequest(markdownRequest(), b.config))?.status).not.toBe(429)
  })

  it('follows the policy OBJECT: one policy shared across configs is one budget', async () => {
    // The runtime is keyed on `config.access`, not the config wrapper — a
    // multi-tenant host builds a fresh config per request and must still get
    // one limiter per tenant, or a `limit` rule never fires. Reusing the same
    // policy object is the opt-in; the distinct-literals test above still
    // holds because distinct objects stay distinct budgets.
    const shared = {
      rules: [
        {
          subject: '*' as const,
          action: 'limit' as const,
          limit: { requests: 1, windowSeconds: 60 },
        },
      ],
    }
    const a = config({ access: shared })
    const b = config({ access: shared })
    expect((await handleRequest(markdownRequest(), a.config))?.status).not.toBe(429)
    expect((await handleRequest(markdownRequest(), b.config))?.status).toBe(429)
  })

  it('keeps counting across requests to the same config', async () => {
    const { config: cfg } = config({
      access: {
        rules: [{ subject: '*', action: 'limit', limit: { requests: 2, windowSeconds: 60 } }],
      },
    })
    expect((await handleRequest(markdownRequest(), cfg))?.status).not.toBe(429)
    expect((await handleRequest(markdownRequest(), cfg))?.status).not.toBe(429)
    expect((await handleRequest(markdownRequest(), cfg))?.status).toBe(429)
  })
})

describe('a policy naming a platform, without verification wired', () => {
  it('is not enforced — and the request is served', async () => {
    // The rule was rejected at compile time because `verification` is unset, so
    // the default (allow) applies. A deny anyone can walk past by editing a
    // header would read as a control in the Console and not be one.
    const { config: cfg } = config({
      access: { rules: [{ subject: 'chatgpt', action: 'deny' }] },
    })
    const response = await handleRequest(
      new Request('https://shop.example.com/products/x', {
        headers: { accept: 'text/markdown', 'user-agent': 'ChatGPT-User/1.0' },
      }),
      cfg,
    )
    expect(response?.status).not.toBe(403)
  })
})

describe('verified agent access control ordering (R-04)', () => {
  const AGENT_ORIGIN = 'https://agent.example'
  const KEYID = 'access-test-key'
  let privateKey: CryptoKey
  let registry: AgentKeyRegistry

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    privateKey = pair.privateKey
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { x?: string }
    registry = {
      [AGENT_ORIGIN]: {
        platform: 'chatgpt',
        keys: [
          {
            keyid: KEYID,
            alg: 'ed25519',
            publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x as string },
          },
        ],
      },
    }
  })

  async function signedAgentRequest(
    urlStr = 'https://shop.example.com/products/x',
    extraHeaders: Record<string, string> = {},
  ): Promise<Request> {
    const url = new URL(urlStr)
    const nowSec = Math.floor(Date.now() / 1000)
    const params =
      `("@authority" "signature-agent")` +
      `;created=${nowSec - 30};expires=${nowSec + 270};keyid="${KEYID}";alg="ed25519";tag="web-bot-auth"`
    const signatureAgent = `"${AGENT_ORIGIN}"`
    const base = [
      `"@authority": ${url.host}`,
      `"signature-agent": ${signatureAgent}`,
      `"@signature-params": ${params}`,
    ].join('\n')
    const signature = new Uint8Array(
      await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(base)),
    )
    return new Request(urlStr, {
      headers: {
        accept: 'text/markdown',
        'signature-agent': signatureAgent,
        'signature-input': `sig1=${params}`,
        signature: `sig1=:${btoa(String.fromCharCode(...signature))}:`,
        ...extraHeaders,
      },
    })
  }

  it('blocks a verified agent matching a per-platform deny rule (markdown + protocol + Next route)', async () => {
    const protocols = vi.fn(async () => new Response('ok'))
    const { config: cfg, documentResolver, events } = config({
      verification: { keys: registry },
      access: { rules: [{ subject: 'chatgpt', action: 'deny' }] },
      protocols,
    })

    const mdRes = await handleRequest(await signedAgentRequest(), cfg)
    expect(mdRes?.status).toBe(403)
    expect(documentResolver).not.toHaveBeenCalled()
    expect(events[0]?.requester.verified).toBe(true)
    expect(events[0]?.requester.platform).toBe('chatgpt')

    // Even if the verified chatgpt key sends a spoofed ClaudeBot UA, the
    // verified platform ('chatgpt') governs and is still denied.
    const spoofedUa = await handleRequest(
      await signedAgentRequest('https://shop.example.com/products/x', {
        'user-agent': 'ClaudeBot/1.0',
      }),
      cfg,
    )
    expect(spoofedUa?.status).toBe(403)

    const protoRes = await handleRequest(
      await signedAgentRequest('https://shop.example.com/.well-known/ucp', {
        accept: 'application/json',
      }),
      cfg,
    )
    expect(protoRes?.status).toBe(403)
    expect(protocols).not.toHaveBeenCalled()

    const routeHandler = createGatewayRouteHandler(cfg)
    const nextRouteRes = await routeHandler(await signedAgentRequest())
    expect(nextRouteRes.status).toBe(403)
  })

  it('rate-limits a verified agent matching a per-platform limit rule', async () => {
    const { config: cfg } = config({
      verification: { keys: registry },
      access: {
        rules: [
          { subject: 'chatgpt', action: 'limit', limit: { requests: 1, windowSeconds: 60 } },
        ],
      },
    })
    const first = await handleRequest(await signedAgentRequest(), cfg)
    const second = await handleRequest(await signedAgentRequest(), cfg)
    expect(first?.status).toBe(200)
    expect(second?.status).toBe(429)
  })

  it('allows a verified agent under a default-deny allowlist while denying unverified claims', async () => {
    const { config: cfg } = config({
      verification: { keys: registry },
      access: {
        default: 'deny',
        rules: [{ subject: 'chatgpt', action: 'allow' }],
      },
    })

    const allowed = await handleRequest(await signedAgentRequest(), cfg)
    expect(allowed?.status).toBe(200)

    // Unverified request claiming ChatGPT UA must be denied under default: 'deny'.
    const unverified = await handleRequest(
      new Request('https://shop.example.com/products/x', {
        headers: { accept: 'text/markdown', 'user-agent': 'ChatGPT-User/1.0' },
      }),
      cfg,
    )
    expect(unverified?.status).toBe(403)

    // Next.js dedicated route handler enforces the same allowlist.
    const routeHandler = createGatewayRouteHandler(cfg)
    expect((await routeHandler(await signedAgentRequest())).status).toBe(200)
    expect(
      (
        await routeHandler(
          new Request('https://shop.example.com/products/x', {
            headers: { accept: 'text/markdown', 'user-agent': 'ChatGPT-User/1.0' },
          }),
        )
      ).status,
    ).toBe(403)
  })

  it('verifies Ed25519 only once per protocol request when both access and verification are configured', async () => {
    const verifySpy = vi.spyOn(crypto.subtle, 'verify')
    const seen: Request[] = []
    const { config: cfg } = config({
      verification: { keys: registry },
      access: {
        default: 'deny',
        rules: [{ subject: 'chatgpt', action: 'allow' }],
      },
      protocols: async (req) => {
        seen.push(req)
        return new Response('ok', { status: 200 })
      },
    })

    try {
      const res = await handleRequest(
        await signedAgentRequest('https://shop.example.com/.well-known/ucp', {
          accept: 'application/json',
        }),
        cfg,
      )
      expect(res?.status).toBe(200)
      expect(seen[0]?.headers.get('x-rebilder-agent-verified')).toBe('true')
      expect(verifySpy).toHaveBeenCalledTimes(1)
    } finally {
      verifySpy.mockRestore()
    }
  })
})

describe('shared-cache safety when representation disagrees with Accept (R-12)', () => {
  it('emits Cache-Control: private, no-store when markdown is served without Accept: text/markdown', async () => {
    const { config: cfg } = config()
    // Identified agent UA sending browser-like Accept: */* receives markdown.
    const uaOnly = await handleRequest(
      new Request('https://shop.example.com/products/x', {
        headers: { accept: '*/*', 'user-agent': 'ChatGPT-User/1.0' },
      }),
      cfg,
    )
    expect(uaOnly?.status).toBe(200)
    expect(uaOnly?.headers.get('cache-control')).toBe('private, no-store')

    // Explicit Accept: text/markdown agrees with Vary: Accept — no forced no-store.
    const explicit = await handleRequest(markdownRequest(), cfg)
    expect(explicit?.status).toBe(200)
    expect(explicit?.headers.get('cache-control')).toBeNull()
  })

  it('emits Cache-Control: private, no-store on markdown 404 served without Accept: text/markdown', async () => {
    const { config: cfg } = config({
      sources: {},
      notFound: { isMissing: () => true },
    })
    const res = await handleRequest(
      new Request('https://shop.example.com/missing', {
        headers: { accept: '*/*', 'user-agent': 'ChatGPT-User/1.0' },
      }),
      cfg,
    )
    expect(res?.status).toBe(404)
    expect(res?.headers.get('cache-control')).toBe('private, no-store')
  })

  it('emits Cache-Control: private, no-store when HTML is served to a crawler sending Accept: text/markdown', async () => {
    const { config: cfg } = config()
    const proxy = createGatewayProxy(cfg, () => new Response('<html>canonical</html>'))
    const res = await proxy(
      new Request('https://shop.example.com/products/x', {
        headers: {
          accept: 'text/markdown',
          'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        },
      }),
    )
    expect(res.headers.get('vary')).toContain('Accept')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })
})
