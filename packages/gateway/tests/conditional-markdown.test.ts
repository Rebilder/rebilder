import { describe, expect, it } from 'vitest'
import { createGatewayRouteHandler } from '../src/adapters/next/index'
import { matchesIfNoneMatch } from '../src/core/render'
import { handleRequest, type GatewayConfig } from '../src/index'
import { CLAUDE_CODE_HEADERS, PDP_PATH, STORE_ORIGIN, makeRequest, pathMatchedSources } from './fixtures'

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    storeId: 'store_test',
    sources: pathMatchedSources(),
    ...overrides,
  }
}

describe('matchesIfNoneMatch', () => {
  it('matches weak, strong-equivalent, comma-listed, and wildcard entity tags', () => {
    const etag = 'W/"deadbeef12345678-1a0"'
    expect(matchesIfNoneMatch(etag, etag)).toBe(true)
    expect(matchesIfNoneMatch('"deadbeef12345678-1a0"', etag)).toBe(true)
    expect(matchesIfNoneMatch('"older", W/"deadbeef12345678-1a0", "other"', etag)).toBe(true)
    expect(matchesIfNoneMatch('*', etag)).toBe(true)
    expect(matchesIfNoneMatch('"different"', etag)).toBe(false)
    expect(matchesIfNoneMatch('', etag)).toBe(false)
    expect(matchesIfNoneMatch(null, etag)).toBe(false)
  })
})

describe('conditional GET (If-None-Match -> 304) and HEAD semantics', () => {
  it('returns 304 Not Modified on matching If-None-Match for negotiated markdown', async () => {
    const cfg = config({ askPath: '/ask' })
    const initial = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), cfg)
    expect(initial?.status).toBe(200)
    const etag = initial?.headers.get('etag')
    expect(etag).toMatch(/^W\/"[0-9a-f]{16}-[0-9a-f]+"$/)
    expect(await initial!.text()).toContain('Trail Runner 2')

    const revalidated = await handleRequest(
      makeRequest(PDP_PATH, { ...CLAUDE_CODE_HEADERS, 'if-none-match': etag! }),
      cfg,
    )
    expect(revalidated?.status).toBe(304)
    expect(await revalidated!.text()).toBe('')
    expect(revalidated?.headers.get('etag')).toBe(etag)
    expect(revalidated?.headers.get('vary')).toBe('Accept')
    expect(revalidated?.headers.get('x-rebilder-path')).toBe('markdown')
    expect(revalidated?.headers.get('link')).toContain('rel="canonical"')
    expect(revalidated?.headers.get('link')).toContain('</ask>; rel="service-desc"')

    // Strong-form tag in a comma list still matches via RFC 9110 weak comparison.
    const strongForm = etag!.slice(2)
    const multiTag = await handleRequest(
      makeRequest(PDP_PATH, { ...CLAUDE_CODE_HEADERS, 'if-none-match': `"stale", ${strongForm}` }),
      cfg,
    )
    expect(multiTag?.status).toBe(304)
    expect(await multiTag!.text()).toBe('')

    // Non-matching tag still gets 200 with full markdown body.
    const miss = await handleRequest(
      makeRequest(PDP_PATH, { ...CLAUDE_CODE_HEADERS, 'if-none-match': '"stale-etag"' }),
      cfg,
    )
    expect(miss?.status).toBe(200)
    expect(await miss!.text()).toContain('Trail Runner 2')
  })

  it('serves empty body on HEAD for .md URL variants and negotiated markdown', async () => {
    const cfg = config({ markdownUrls: true })
    const headVariant = await handleRequest(
      new Request(`${STORE_ORIGIN}${PDP_PATH}.md`, { method: 'HEAD' }),
      cfg,
    )
    expect(headVariant?.status).toBe(200)
    expect(await headVariant!.text()).toBe('')
    const etag = headVariant?.headers.get('etag')
    expect(etag).toMatch(/^W\/"/)
    expect(headVariant?.headers.get('x-rebilder-path')).toBe('markdown')
    expect(headVariant?.headers.get('vary')).toBe('Accept')

    const head304 = await handleRequest(
      new Request(`${STORE_ORIGIN}${PDP_PATH}.md`, {
        method: 'HEAD',
        headers: { 'if-none-match': etag! },
      }),
      cfg,
    )
    expect(head304?.status).toBe(304)
    expect(await head304!.text()).toBe('')
    expect(head304?.headers.get('etag')).toBe(etag)

    const headNegotiated = await handleRequest(
      new Request(`${STORE_ORIGIN}${PDP_PATH}`, {
        method: 'HEAD',
        headers: CLAUDE_CODE_HEADERS,
      }),
      cfg,
    )
    expect(headNegotiated?.status).toBe(200)
    expect(await headNegotiated!.text()).toBe('')
    expect(headNegotiated?.headers.get('etag')).toBe(etag)
    expect(headNegotiated?.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
  })

  it('honors If-None-Match and HEAD on the Next.js dedicated markdown route handler', async () => {
    const route = createGatewayRouteHandler(config())
    const initial = await route(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(initial.status).toBe(200)
    const etag = initial.headers.get('etag')!
    expect(etag).toMatch(/^W\/"/)

    const notModified = await route(
      makeRequest(PDP_PATH, { ...CLAUDE_CODE_HEADERS, 'if-none-match': etag }),
    )
    expect(notModified.status).toBe(304)
    expect(await notModified.text()).toBe('')
    expect(notModified.headers.get('etag')).toBe(etag)

    const head = await route(
      new Request(`${STORE_ORIGIN}${PDP_PATH}`, { method: 'HEAD', headers: CLAUDE_CODE_HEADERS }),
    )
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(head.headers.get('etag')).toBe(etag)
  })
})
