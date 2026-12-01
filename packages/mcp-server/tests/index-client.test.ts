/**
 * index-client.test.ts — the one network call, with the network injected.
 *
 * No test here reaches rebilder.com. What is asserted is the shape of the
 * request we would make (path, headers, redirect policy) and that every failure
 * mode comes back as a value rather than an exception, because the tool above it
 * has to turn each one into a readable answer.
 */

import { describe, expect, it } from 'vitest'

import {
  createIndexClient,
  indexEntryUrl,
  resolveApiKey,
  siteFixesUrl,
  verifyFixUrl,
  type FetchLike,
} from '../src/index-client'
import { CLIENT_USER_AGENT } from '../src/version'

interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  redirect: string
}

function fetcher(
  answer: (url: string, init: { method: string; body?: string }) => { status: number; body: string } | Error,
): {
  fetchImpl: FetchLike
  calls: Recorded[]
} {
  const calls: Recorded[] = []
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: init.redirect,
    })
    const result = answer(url, { method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) })
    if (result instanceof Error) return Promise.reject(result)
    return Promise.resolve({
      status: result.status,
      text: () => Promise.resolve(result.body),
    })
  }
  return { fetchImpl, calls }
}

describe('indexEntryUrl', () => {
  it('builds the documented path and encodes the segment', () => {
    expect(indexEntryUrl('https://rebilder.com', 'Example.COM')).toBe(
      'https://rebilder.com/api/public/index/example.com',
    )
  })
})

describe('createIndexClient', () => {
  it('sends a plain GET with our user agent and refuses to follow redirects', async () => {
    const { fetchImpl, calls } = fetcher(() => ({ status: 200, body: '{"host":"example.com"}' }))
    const client = createIndexClient({ fetchImpl })
    await client.lookup('example.com')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://rebilder.com/api/public/index/example.com')
    expect(calls[0]?.headers['user-agent']).toBe(CLIENT_USER_AGENT)
    expect(calls[0]?.headers['accept']).toBe('application/json')
    // A redirect off our own origin would be a request we did not intend to make.
    expect(calls[0]?.redirect).toBe('error')
  })

  it('returns the entry on 200', async () => {
    const { fetchImpl } = fetcher(() => ({
      status: 200,
      body: '{"host":"example.com","grade":"A"}',
    }))
    const lookup = await createIndexClient({ fetchImpl }).lookup('example.com')
    expect(lookup.kind).toBe('found')
    if (lookup.kind !== 'found') throw new Error('unreachable')
    expect(lookup.entry['grade']).toBe('A')
  })

  it('treats 404 as "not listed", which is a legitimate answer', async () => {
    const { fetchImpl } = fetcher(() => ({ status: 404, body: 'not found' }))
    expect((await createIndexClient({ fetchImpl }).lookup('example.com')).kind).toBe('not-listed')
  })

  it('reports any other status as a failure rather than guessing', async () => {
    const { fetchImpl } = fetcher(() => ({ status: 503, body: '' }))
    const lookup = await createIndexClient({ fetchImpl }).lookup('example.com')
    expect(lookup.kind).toBe('failed')
    if (lookup.kind !== 'failed') throw new Error('unreachable')
    expect(lookup.detail).toContain('503')
  })

  it('reports invalid JSON and non-objects as failures', async () => {
    const invalid = fetcher(() => ({ status: 200, body: 'not json' }))
    expect((await createIndexClient({ fetchImpl: invalid.fetchImpl }).lookup('a.com')).kind).toBe(
      'failed',
    )
    const array = fetcher(() => ({ status: 200, body: '[]' }))
    expect((await createIndexClient({ fetchImpl: array.fetchImpl }).lookup('a.com')).kind).toBe(
      'failed',
    )
  })

  it('turns a transport error into a value, never a rejection', async () => {
    const { fetchImpl } = fetcher(() => new Error('getaddrinfo ENOTFOUND'))
    const lookup = await createIndexClient({ fetchImpl }).lookup('example.com')
    expect(lookup.kind).toBe('failed')
    if (lookup.kind !== 'failed') throw new Error('unreachable')
    expect(lookup.detail).toContain('ENOTFOUND')
  })

  it('honours a validated base URL override', async () => {
    const { fetchImpl, calls } = fetcher(() => ({ status: 404, body: '' }))
    const client = createIndexClient({ fetchImpl, baseUrl: 'https://index.example.com/' })
    expect(client.baseUrl).toBe('https://index.example.com')
    await client.lookup('example.com')
    expect(calls[0]?.url).toBe('https://index.example.com/api/public/index/example.com')
  })

  it('never attaches Authorization to public index lookups even when apiKey is configured', async () => {
    const { fetchImpl, calls } = fetcher(() => ({ status: 404, body: '' }))
    const client = createIndexClient({ fetchImpl, apiKey: 'rk_test_key' })
    expect(client.hasApiKey).toBe(true)
    await client.lookup('example.com')
    expect(calls[0]?.headers['authorization']).toBeUndefined()
  })
})

describe('resolveApiKey', () => {
  it('trims valid keys and rejects empty or control-character strings', () => {
    expect(resolveApiKey(undefined)).toBeUndefined()
    expect(resolveApiKey('')).toBeUndefined()
    expect(resolveApiKey('  \t  ')).toBeUndefined()
    expect(resolveApiKey('rk_bad\nX-Inject: 1')).toBeUndefined()
    expect(resolveApiKey('rk_bad\r\nX-Inject: 1')).toBeUndefined()
    expect(resolveApiKey('rk_bad\u0007')).toBeUndefined()
    expect(resolveApiKey('  rk_live_123  ')).toBe('rk_live_123')
  })
})

describe('siteFixesUrl and verifyFixUrl', () => {
  it('encodes optional query parameters cleanly', () => {
    expect(siteFixesUrl('https://rebilder.com')).toBe('https://rebilder.com/v1/site-fixes')
    expect(
      siteFixesUrl('https://rebilder.com', { limit: 10, band: 'readability', platform: 'next' }),
    ).toBe('https://rebilder.com/v1/site-fixes?limit=10&band=readability&platform=next')
    expect(verifyFixUrl('https://rebilder.com')).toBe('https://rebilder.com/v1/site-fixes/verify')
  })
})

describe('listSiteFixes', () => {
  it('returns unauthenticated without calling fetch when apiKey is missing', async () => {
    const { fetchImpl, calls } = fetcher(() => ({ status: 200, body: '{}' }))
    const client = createIndexClient({ fetchImpl })
    expect(client.hasApiKey).toBe(false)
    expect(await client.listSiteFixes({ limit: 5 })).toEqual({ kind: 'unauthenticated' })
    expect(calls).toHaveLength(0)
  })

  it('sends Bearer auth, redirect error, and normalizes id -> fixId and nullables', async () => {
    const { fetchImpl, calls } = fetcher(() => ({
      status: 200,
      body: JSON.stringify({
        ok: true,
        storeId: 'store_1',
        domain: 'shop.example',
        plan: 'pro',
        totalCount: 1,
        fixes: [
          {
            id: 'fix_legacy_id',
            rank: 1,
            band: 'blocked',
            title: 'Allow AI agents in robots.txt',
            summary: 'robots.txt disallows OAI-SearchBot.',
            tierRequired: 'solo',
            status: 'open',
            basis: 'measured',
          },
        ],
      }),
    }))

    const client = createIndexClient({
      fetchImpl,
      baseUrl: 'https://127.0.0.1:8443',
      apiKey: 'rk_test_abc',
    })
    const res = await client.listSiteFixes({ limit: 15, band: 'blocked', platform: 'shopify' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('GET')
    expect(calls[0]?.url).toBe(
      'https://127.0.0.1:8443/v1/site-fixes?limit=15&band=blocked&platform=shopify',
    )
    expect(calls[0]?.headers['authorization']).toBe('Bearer rk_test_abc')
    expect(calls[0]?.redirect).toBe('error')

    expect(res.kind).toBe('ok')
    if (res.kind !== 'ok') throw new Error('unreachable')
    expect(res.data.fixes[0]).toEqual({
      fixId: 'fix_legacy_id',
      rank: 1,
      band: 'blocked',
      title: 'Allow AI agents in robots.txt',
      summary: 'robots.txt disallows OAI-SearchBot.',
      tierRequired: 'solo',
      status: 'open',
      targetUrl: null,
      prompt: null,
      acceptanceCriteria: [],
      basis: 'measured',
    })
  })

  it('maps 401, 403, 500 ({ error } and { ok: false, error, message }), invalid JSON, and network errors without leaking apiKey', async () => {
    for (const [status, body, expectedCode] of [
      [401, '{"ok":false,"error":"unauthorized","message":"Invalid token rk_secret_1"}', 'unauthorized'],
      [403, '{"error":"forbidden"}', 'forbidden'],
      [502, '{"error":"upstream timeout"}', 'server-error'],
      [200, 'not-json', 'invalid-response'],
      [200, '{"ok":true,"fixes":"bad"}', 'invalid-response'],
    ] as const) {
      const { fetchImpl } = fetcher(() => ({ status, body }))
      const client = createIndexClient({ fetchImpl, apiKey: 'rk_secret_1' })
      const res = await client.listSiteFixes()
      expect(res.kind).toBe('failed')
      if (res.kind !== 'failed') throw new Error('unreachable')
      expect(res.code).toBe(expectedCode)
      expect(res.detail).not.toContain('rk_secret_1')
    }

    const net = fetcher(() => new Error('connect ETIMEDOUT rk_secret_1'))
    const netClient = createIndexClient({ fetchImpl: net.fetchImpl, apiKey: 'rk_secret_1' })
    const netRes = await netClient.listSiteFixes()
    expect(netRes.kind).toBe('failed')
    if (netRes.kind === 'failed') {
      expect(netRes.code).toBe('network-error')
      expect(netRes.detail).not.toContain('rk_secret_1')
    }
  })
})

describe('verifyFix', () => {
  it('returns unauthenticated without calling fetch when apiKey is missing', async () => {
    const { fetchImpl, calls } = fetcher(() => ({ status: 200, body: '{}' }))
    const client = createIndexClient({ fetchImpl })
    expect(await client.verifyFix({ fixId: 'fix_1' })).toEqual({ kind: 'unauthenticated' })
    expect(calls).toHaveLength(0)
  })

  it('sends POST JSON body with Bearer auth and parses checks + optional indexNow', async () => {
    const { fetchImpl, calls } = fetcher(() => ({
      status: 200,
      body: JSON.stringify({
        ok: true,
        fixId: 'fix_1',
        url: 'https://shop.example/products/kettle',
        verified: true,
        checkedAt: '2026-11-30T12:00:00Z',
        checks: [{ name: 'markdown', passed: true, detail: '200 text/markdown' }],
        indexNow: { status: 'submitted', submittedCount: 1 },
      }),
    }))

    const client = createIndexClient({ fetchImpl, apiKey: 'rk_verify_1' })
    const res = await client.verifyFix({
      fixId: 'fix_1',
      url: 'https://shop.example/products/kettle',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.url).toBe('https://rebilder.com/v1/site-fixes/verify')
    expect(calls[0]?.headers['authorization']).toBe('Bearer rk_verify_1')
    expect(calls[0]?.headers['content-type']).toBe('application/json')
    expect(calls[0]?.redirect).toBe('error')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      fixId: 'fix_1',
      url: 'https://shop.example/products/kettle',
    })

    expect(res.kind).toBe('ok')
    if (res.kind !== 'ok') throw new Error('unreachable')
    expect(res.data.verified).toBe(true)
    expect(res.data.indexNow).toEqual({ status: 'submitted', submittedCount: 1 })
  })

  it('handles 404, 422, invalid JSON, and malformed checks cleanly', async () => {
    for (const [status, body, expectedCode] of [
      [404, '{"ok":false,"error":"fix not found"}', 'not-found'],
      [422, '{"error":"url host does not match store domain"}', 'bad-request'],
      [200, '{"ok":true,"verified":"yes","checks":[]}', 'invalid-response'],
      [200, '{"ok":true,"verified":true,"checks":[{"name":1}]}', 'invalid-response'],
    ] as const) {
      const { fetchImpl } = fetcher(() => ({ status, body }))
      const client = createIndexClient({ fetchImpl, apiKey: 'rk_verify_1' })
      const res = await client.verifyFix({ fixId: 'fix_1' })
      expect(res.kind).toBe('failed')
      if (res.kind !== 'failed') throw new Error('unreachable')
      expect(res.code).toBe(expectedCode)
    }
  })
})
