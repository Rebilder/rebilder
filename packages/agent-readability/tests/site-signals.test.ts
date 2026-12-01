/**
 * site-signals.test.ts — the unscored observations: edge challenges, noindex,
 * canonical. Constructed responses only; nothing here touches the network.
 *
 * The probe half asserts that a challenge becomes the `challenge` probe error
 * and that `score()` then reports `unscored / blocked-at-edge` through its
 * EXISTING branch — the scorer itself is untouched by this feature.
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_RULESET,
  SAAS_QUOTA_UNITS,
  auditPricingAndLimits,
  challengeDetail,
  declaredPageFacts,
  detectEdgeChallenge,
  detectSpaJsDependency,
  edgeChallengeOf,
  indexSignalsOf,
  pageIndexSignals,
  parseChallengeDetail,
  parseContentSignals,
  parseRobots,
  robotsEdgeChallengeOf,
  rulesetHash,
  score,
} from '../src/index'
import { createLimiter } from '../src/probe/limiter'
import { fromWebResponse, probeStrict, strictPolicy, type ProbeTransport } from '../src/probe/index'
import type { HostResolver } from '../src/probe/ssrf'
import type { ArsHttpCapture } from '../src/types'

function cap(
  status: number,
  headers: Record<string, string[]>,
  body = '',
  extra: Partial<ArsHttpCapture> = {},
): ArsHttpCapture {
  return {
    requestedUrl: 'https://shop.example.com/p',
    finalUrl: 'https://shop.example.com/p',
    redirects: [],
    status,
    headers,
    bytes: body.length,
    bodySha256: '0',
    body,
    truncated: false,
    ...extra,
  }
}

describe('detectEdgeChallenge — documented fingerprints only', () => {
  it('Cloudflare: cf-mitigated: challenge, on any status including 200', () => {
    for (const status of [200, 403, 503]) {
      expect(detectEdgeChallenge(cap(status, { 'cf-mitigated': ['challenge'] }))).toEqual({
        vendor: 'cloudflare',
        signal: 'cf-mitigated: challenge',
        status,
      })
    }
  })

  it('Cloudflare markup needs server: cloudflare AND a 403/429/503', () => {
    const body = '<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script>'
    expect(detectEdgeChallenge(cap(403, { server: ['cloudflare'] }, body))?.vendor).toBe(
      'cloudflare',
    )
    // JavaScript Detections inject the same path into ordinary 200 pages.
    expect(detectEdgeChallenge(cap(200, { server: ['cloudflare'] }, body))).toBeNull()
    // The path without the Cloudflare server header is not enough.
    expect(detectEdgeChallenge(cap(403, { server: ['nginx'] }, body))).toBeNull()
  })

  it('Vercel: x-vercel-mitigated header, or the checkpoint page on a non-2xx', () => {
    expect(detectEdgeChallenge(cap(403, { 'x-vercel-mitigated': ['challenge'] }))?.vendor).toBe(
      'vercel',
    )
    expect(detectEdgeChallenge(cap(403, { 'x-vercel-mitigated': ['deny'] }))).toBeNull()
    const page = '<title>Vercel Security Checkpoint</title>'
    expect(detectEdgeChallenge(cap(429, { server: ['Vercel'] }, page))?.vendor).toBe('vercel')
    expect(detectEdgeChallenge(cap(200, { server: ['Vercel'] }, page))).toBeNull()
  })

  it('DataDome: x-datadome only with a 401 or 403', () => {
    expect(detectEdgeChallenge(cap(403, { 'x-datadome': ['protected'] }))?.vendor).toBe('datadome')
    expect(detectEdgeChallenge(cap(200, { 'x-datadome': ['protected'] }))).toBeNull()
  })

  it('HUMAN: both block-page markers with a 403 or 429', () => {
    const body = '<div id="px-captcha"></div><script>window._pxAppId = "PXabc";</script>'
    expect(detectEdgeChallenge(cap(403, {}, body))?.vendor).toBe('human')
    expect(detectEdgeChallenge(cap(403, {}, '<div id="px-captcha"></div>'))).toBeNull()
    expect(detectEdgeChallenge(cap(200, {}, body))).toBeNull()
  })

  it('an ordinary block or page is not a challenge', () => {
    expect(detectEdgeChallenge(cap(403, { server: ['cloudflare'] }, 'Forbidden'))).toBeNull()
    expect(detectEdgeChallenge(cap(200, {}, '<p>Just a page</p>'))).toBeNull()
  })

  it('the detail line round-trips', () => {
    const challenge = {
      vendor: 'datadome' as const,
      signal: 'x-datadome with HTTP 403',
      status: 403,
    }
    expect(parseChallengeDetail(challengeDetail(challenge))).toEqual(challenge)
    expect(parseChallengeDetail('challenge')).toBeNull()
    expect(parseChallengeDetail(undefined)).toBeNull()
  })

  it('handles /robots.txt responses cleanly (case-insensitive headers, HTML challenges, no plain-text false positives)', () => {
    const robotsUrl = 'https://shop.example.com/robots.txt'
    // Mixed-case cf-mitigated header on /robots.txt
    expect(
      detectEdgeChallenge(
        cap(403, { 'CF-Mitigated': ['challenge'] }, '<html>Just a moment</html>', {
          requestedUrl: robotsUrl,
          finalUrl: robotsUrl,
        }),
      ),
    ).toEqual({ vendor: 'cloudflare', signal: 'cf-mitigated: challenge', status: 403 })

    // 200 HTML challenge page served at /robots.txt
    expect(
      detectEdgeChallenge(
        cap(
          200,
          { Server: ['cloudflare'], 'Content-Type': ['text/html; charset=utf-8'] },
          '<!doctype html><html><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></html>',
          { requestedUrl: robotsUrl, finalUrl: robotsUrl },
        ),
      )?.vendor,
    ).toBe('cloudflare')

    // Plain-text robots.txt disallowing /cdn-cgi/challenge-platform/ is NOT a challenge
    expect(
      detectEdgeChallenge(
        cap(
          403,
          { server: ['cloudflare'], 'content-type': ['text/plain; charset=utf-8'] },
          'User-agent: *\nDisallow: /cdn-cgi/challenge-platform/\n',
          { requestedUrl: robotsUrl, finalUrl: robotsUrl },
        ),
      ),
    ).toBeNull()

    // robotsEdgeChallengeOf reads the captured robotsTxt probe
    const evidence = {
      probes: {
        robotsTxt: {
          result: {
            ok: true,
            capture: cap(
              403,
              { 'x-vercel-mitigated': ['challenge'] },
              '<html>Vercel Security Checkpoint</html>',
              { requestedUrl: robotsUrl, finalUrl: robotsUrl },
            ),
          },
        },
      },
    }
    expect(robotsEdgeChallengeOf(evidence)).toEqual({
      vendor: 'vercel',
      signal: 'x-vercel-mitigated: challenge',
      status: 403,
    })
  })
})

describe('probeStrict — a challenge becomes the `challenge` probe error', () => {
  const ORIGIN = 'https://shop.example.com'
  const PAGE = `${ORIGIN}/p`
  const resolver: HostResolver = {
    resolve: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
  }

  function transport(page: () => Response): ProbeTransport {
    return (url) => {
      if (url === `${ORIGIN}/robots.txt`)
        return Promise.resolve(fromWebResponse(new Response('User-agent: *\nAllow: /\n')))
      if (url === PAGE) return Promise.resolve(fromWebResponse(page()))
      return Promise.resolve(fromWebResponse(new Response('nf', { status: 404 })))
    }
  }

  it('a 200 Cloudflare challenge is unscored blocked-at-edge, not a thin page', async () => {
    const outcome = await probeStrict(
      PAGE,
      strictPolicy(createLimiter({ minIntervalPerHostMs: 0, maxProbesPerRun: 100 })),
      {
        resolver,
        transport: transport(
          () =>
            new Response('<html><title>Just a moment...</title></html>', {
              status: 200,
              headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
            }),
        ),
      },
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const agent = outcome.evidence.probes.agent.result
    expect(agent.ok).toBe(false)
    if (agent.ok) return
    expect(agent.error).toBe('challenge')
    expect(edgeChallengeOf(outcome.evidence)).toEqual({
      vendor: 'cloudflare',
      signal: 'cf-mitigated: challenge',
      status: 200,
    })
    const result = score(outcome.evidence)
    expect(result.outcome).toEqual({
      kind: 'unscored',
      reason: 'blocked-at-edge',
      detail: 'challenge',
    })
    expect(result.flags.map((flag) => flag.id)).toContain('scanner-blocked')
    // The scorer and ruleset are untouched: same hash as the shipped ruleset.
    expect(result.rulesetHash).toBe(rulesetHash(DEFAULT_RULESET))
  })

  it('an ordinary page is unaffected', async () => {
    const outcome = await probeStrict(
      PAGE,
      strictPolicy(createLimiter({ minIntervalPerHostMs: 0, maxProbesPerRun: 100 })),
      {
        resolver,
        transport: transport(
          () =>
            new Response('<html><title>Kettle</title><p>£29.00</p></html>', {
              status: 200,
              headers: { 'content-type': 'text/html', server: 'cloudflare' },
            }),
        ),
      },
    )
    expect(outcome.ok && outcome.evidence.probes.agent.result.ok).toBe(true)
  })
})

describe('Cloudflare Managed robots.txt (Content-signal:)', () => {
  const CF_ROBOTS = [
    '# BEGIN Cloudflare Managed content',
    'User-agent: *',
    'Content-signal: search=yes, ai-train=no',
    'Allow: /',
    '',
    'User-agent: GPTBot',
    'Disallow: /',
    '# END Cloudflare Managed content',
  ].join('\n')

  it('parseRobots ignores Content-signal without counting malformedLines or merging groups', () => {
    const parsed = parseRobots(CF_ROBOTS)
    expect(parsed.malformedLines).toBe(0)
    expect(parsed.orphanRules).toBe(0)
    expect(parsed.groups).toHaveLength(2)
    expect(parsed.groups[0]).toEqual({ agents: ['*'], allow: ['/'], disallow: [] })
    expect(parsed.groups[1]).toEqual({ agents: ['gptbot'], allow: [], disallow: ['/'] })
  })

  it('Content-signal without an Allow/Disallow line still closes the preceding User-agent group', () => {
    const robots = [
      'User-agent: *',
      'Content-signal: search=yes, ai-train=no',
      '',
      'User-agent: GPTBot',
      'Disallow: /',
    ].join('\n')
    const parsed = parseRobots(robots)
    expect(parsed.malformedLines).toBe(0)
    expect(parsed.groups).toHaveLength(2)
    expect(parsed.groups[0]?.agents).toEqual(['*'])
    expect(parsed.groups[0]?.disallow).toEqual([])
    expect(parsed.groups[1]?.agents).toEqual(['gptbot'])
    expect(parsed.groups[1]?.disallow).toEqual(['/'])
  })

  it('preserves deliberateOptOut when Cloudflare Content-signal coexists with explicit assistant Disallow', () => {
    const robots = [
      '# BEGIN Cloudflare Managed content',
      'User-agent: *',
      'Content-signal: search=yes, ai-train=no',
      'Allow: /',
      '',
      'User-agent: ChatGPT-User',
      'Disallow: /',
      '# END Cloudflare Managed content',
    ].join('\n')
    const page = cap(200, { 'content-type': ['text/html'] }, '<html><title>Test</title></html>')
    const robotsCap = cap(200, { 'content-type': ['text/plain'] }, robots, {
      requestedUrl: 'https://shop.example.com/robots.txt',
      finalUrl: 'https://shop.example.com/robots.txt',
    })
    const result = score({
      evidenceVersion: '0.1.0',
      target: { url: page.finalUrl, origin: 'https://shop.example.com' },
      probes: {
        agent: { requestHeaders: {}, result: { ok: true, capture: page } },
        browser: { requestHeaders: {}, result: { ok: true, capture: page } },
        parityConfirm: null,
        robotsTxt: { requestHeaders: {}, result: { ok: true, capture: robotsCap } },
        llmsTxt: null,
        wellKnownUcp: null,
      },
      vantage: 'public',
      capturedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(result.policy.deliberateOptOut).toBe(true)
    expect(result.outcome).toEqual({ kind: 'opt-out', audience: 'assistant', wellFormed: true })
  })

  it('parseContentSignals parses Cloudflare Managed marker and Content-signal rules', () => {
    const report = parseContentSignals(CF_ROBOTS)
    expect(report.present).toBe(true)
    expect(report.cloudflareManaged).toBe(true)
    expect(report.rules).toEqual([
      {
        agents: ['*'],
        raw: 'search=yes, ai-train=no',
        signals: { search: 'yes', 'ai-train': 'no' },
      },
    ])
    expect(report.summary).toEqual({
      search: 'yes',
      aiInput: null,
      aiTrain: 'no',
    })
  })

  it('parseContentSignals handles ai-input, multiple groups, and empty input', () => {
    const multi = [
      'User-agent: *',
      'Content-Signal: search=yes, ai-input=yes, ai-train=no # comment',
      'User-agent: ClaudeBot',
      'Content-signal: ai-train=no',
    ].join('\n')
    const report = parseContentSignals(multi)
    expect(report.cloudflareManaged).toBe(false)
    expect(report.rules).toHaveLength(2)
    expect(report.rules[0]?.agents).toEqual(['*'])
    expect(report.rules[1]?.agents).toEqual(['claudebot'])
    expect(report.summary).toEqual({ search: 'yes', aiInput: 'yes', aiTrain: 'no' })

    const empty = parseContentSignals('User-agent: *\nAllow: /\n')
    expect(empty.present).toBe(false)
    expect(empty.cloudflareManaged).toBe(false)
    expect(empty.rules).toEqual([])
    expect(empty.summary).toEqual({ search: null, aiInput: null, aiTrain: null })
  })
})

describe('indexSignalsOf & pageIndexSignals — noindex, restrictions, canonicals, and HTTP 402', () => {
  it('reads meta robots, agent meta names and X-Robots-Tag with agent prefixes', () => {
    const signals = indexSignalsOf(
      cap(
        200,
        {
          'content-type': ['text/html'],
          'x-robots-tag': ['GPTBot: noindex', 'unavailable_after: 2027-01-01', 'none'],
        },
        '<html><head><meta name="robots" content="noindex, follow"><meta name="claudebot" content="noindex"><meta name="description" content="noindex"></head></html>',
      ),
    )
    expect(signals.noindex).toEqual([
      { agent: 'gptbot', source: 'header', value: 'GPTBot: noindex' },
      { agent: 'robots', source: 'header', value: 'none' },
      { agent: 'robots', source: 'meta', value: 'noindex, follow' },
      { agent: 'claudebot', source: 'meta', value: 'noindex' },
    ])
  })

  it('detects nosnippet, max-snippet:0, noai, and noimageai in meta and X-Robots-Tag', () => {
    const signals = indexSignalsOf(
      cap(
        200,
        {
          'content-type': ['text/html'],
          'x-robots-tag': ['googlebot: max-snippet:0', 'noimageai'],
        },
        '<html><head><meta name="robots" content="nosnippet, noai"><meta name="bingbot" content="max-snippet:160"></head></html>',
      ),
    )
    expect(signals.nosnippet).toBe(true)
    expect(signals.maxSnippetZero).toBe(true)
    expect(signals.noai).toBe(true)
    expect(signals.noimageai).toBe(true)
    expect(signals.restrictions).toEqual([
      {
        agent: 'googlebot',
        source: 'header',
        directive: 'max-snippet:0',
        value: 'googlebot: max-snippet:0',
      },
      { agent: 'robots', source: 'header', directive: 'noimageai', value: 'noimageai' },
      { agent: 'robots', source: 'meta', directive: 'nosnippet', value: 'nosnippet, noai' },
      { agent: 'robots', source: 'meta', directive: 'noai', value: 'nosnippet, noai' },
    ])
  })

  it('does not flag max-snippet:-1 or positive max-snippet values as maxSnippetZero', () => {
    const signals = indexSignalsOf(
      cap(
        200,
        { 'content-type': ['text/html'], 'x-robots-tag': ['max-snippet:-1'] },
        '<html><head><meta name="robots" content="max-snippet:200"></head></html>',
      ),
    )
    expect(signals.maxSnippetZero).toBe(false)
    expect(signals.restrictions).toEqual([])
  })

  it('resolves the canonical: Link header first, then <link rel=canonical>, and detects duplicate/conflicting canonicals', () => {
    const headerVsHtmlConflict = indexSignalsOf(
      cap(
        200,
        { 'content-type': ['text/html'], link: ['</a>; rel="canonical"'] },
        '<link rel="canonical" href="/b">',
      ),
    )
    expect(headerVsHtmlConflict.canonical).toBe('https://shop.example.com/a')
    expect(headerVsHtmlConflict.conflictingCanonical).toBe(true)
    expect(headerVsHtmlConflict.duplicateCanonical).toBe(false)
    expect(headerVsHtmlConflict.canonicals).toHaveLength(2)

    const singleHtml = indexSignalsOf(
      cap(200, { 'content-type': ['text/html'] }, '<link rel="canonical" href="/b">'),
    )
    expect(singleHtml.canonical).toBe('https://shop.example.com/b')
    expect(singleHtml.duplicateCanonical).toBe(false)
    expect(singleHtml.conflictingCanonical).toBe(false)

    const duplicateSameHtml = indexSignalsOf(
      cap(
        200,
        { 'content-type': ['text/html'] },
        '<link rel="canonical" href="/b"><link rel="canonical" href="/b">',
      ),
    )
    expect(duplicateSameHtml.duplicateCanonical).toBe(true)
    expect(duplicateSameHtml.conflictingCanonical).toBe(false)

    const duplicateConflictHtml = indexSignalsOf(
      cap(
        200,
        { 'content-type': ['text/html'] },
        '<link rel="canonical" href="/a"><link rel="canonical" href="/b">',
      ),
    )
    expect(duplicateConflictHtml.duplicateCanonical).toBe(true)
    expect(duplicateConflictHtml.conflictingCanonical).toBe(true)

    const agreeingHeaderAndHtml = indexSignalsOf(
      cap(
        200,
        { 'content-type': ['text/html'], link: ['</b>; rel="canonical"'] },
        '<link rel="canonical" href="/b">',
      ),
    )
    expect(agreeingHeaderAndHtml.duplicateCanonical).toBe(false)
    expect(agreeingHeaderAndHtml.conflictingCanonical).toBe(false)
  })

  it('detects HTTP 402 Pay-Per-Crawl on direct captures and agent-only 402 in pageIndexSignals', () => {
    const direct402 = indexSignalsOf(cap(402, { 'content-type': ['text/plain'] }, 'Payment Required'))
    expect(direct402.payPerCrawl).toBe(true)

    const browserOk = cap(200, { 'content-type': ['text/html'] }, '<html><body><p>Hello</p></body></html>')
    const agent402 = cap(
      402,
      { 'content-type': ['text/plain'], 'x-robots-tag': ['noai'] },
      'Payment Required',
    )
    const merged = pageIndexSignals({
      evidenceVersion: '0.1.0',
      target: { url: browserOk.finalUrl, origin: 'https://shop.example.com' },
      probes: {
        agent: { requestHeaders: {}, result: { ok: true, capture: agent402 } },
        browser: { requestHeaders: {}, result: { ok: true, capture: browserOk } },
        parityConfirm: null,
        robotsTxt: null,
        llmsTxt: null,
        wellKnownUcp: null,
      },
      vantage: 'public',
      capturedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(merged?.payPerCrawl).toBe(true)
    expect(merged?.noai).toBe(true)
  })

  it('records the redirect and status', () => {
    const signals = indexSignalsOf(
      cap(200, {}, '', { redirects: [{ status: 301, location: 'https://shop.example.com/p' }] }),
    )
    expect(signals.redirected).toBe(true)
    expect(signals.noindex).toEqual([])
    expect(signals.canonical).toBeNull()
    expect(signals.payPerCrawl).toBe(false)
  })
})

describe('detectSpaJsDependency — static SPA/CSR shell heuristics', () => {
  it('flags a classic React/Vite empty #root shell with JS-required <noscript>', () => {
    const spaHtml = [
      '<!doctype html><html><head><title>Acme App</title></head><body>',
      '<noscript>You need to enable JavaScript to run this app.</noscript>',
      '<div id="root"></div>',
      '<script src="/assets/vendor.js"></script>',
      '<script src="/assets/index.js"></script>',
      '</body></html>',
    ].join('')
    const report = detectSpaJsDependency(spaHtml)
    expect(report.likelySpaShell).toBe(true)
    expect(report.emptyMountRoots).toEqual(['#root'])
    expect(report.jsRequiredNoscript).toBe(true)
    expect(report.noscriptSnippet).toContain('enable JavaScript')
    expect(report.visibleWordCount).toBe(0)
    expect(report.externalScriptCount).toBe(2)
    expect(report.reasons).toContain('empty-mount-root')
    expect(report.reasons).toContain('noscript-js-required')
  })

  it('flags Next.js unrendered __next_f / __NEXT_DATA__ payloads with thin visible HTML', () => {
    const payload = 'x'.repeat(2500)
    const nextFlightHtml = `<html><body><div id="__next"></div><script>self.__next_f.push([1,"${payload}"])</script></body></html>`
    const flightReport = detectSpaJsDependency(nextFlightHtml)
    expect(flightReport.hasNextFlight).toBe(true)
    expect(flightReport.unrenderedHydrationPayload).toBe(true)
    expect(flightReport.emptyMountRoots).toEqual(['#__next'])
    expect(flightReport.likelySpaShell).toBe(true)
    expect(flightReport.reasons).toContain('unrendered-next-payload')

    const nextDataHtml = `<html><body><div id="__next">Loading...</div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"body":"${payload}"}}}</script></body></html>`
    const dataReport = detectSpaJsDependency(nextDataHtml)
    expect(dataReport.hasNextData).toBe(true)
    expect(dataReport.unrenderedHydrationPayload).toBe(true)
    expect(dataReport.likelySpaShell).toBe(true)
  })

  it('does not flag a normal server-rendered Next.js page with substantial visible content', () => {
    const prose = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ')
    const ssrHtml = `<html><head><title>Docs</title></head><body><div id="__next"><main><h1>Documentation</h1><p>${prose}</p></main></div><script id="__NEXT_DATA__" type="application/json">{"page":"/docs"}</script></body></html>`
    const report = detectSpaJsDependency(ssrHtml)
    expect(report.likelySpaShell).toBe(false)
    expect(report.emptyMountRoots).toEqual([])
    expect(report.unrenderedHydrationPayload).toBe(false)
    expect(report.visibleWordCount).toBeGreaterThanOrEqual(120)
  })
})

describe('auditPricingAndLimits — multi-tier SaaS pricing & quota auditor', () => {
  it('audits JSON-LD offers, visible tiers, SVG icon-only matrix, single-period toggle, cadences, and all 14 quota units', () => {
    const html = `
      <html>
        <head>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "SoftwareApplication",
              "name": "Ledgerly",
              "offers": [
                { "@type": "Offer", "name": "Starter", "price": "19", "priceCurrency": "USD" }
              ]
            }
          </script>
        </head>
        <body>
          <div role="tablist" aria-label="Billing period">
            <button role="tab">Monthly</button>
            <button role="tab">Annual</button>
          </div>
          <div class="pricing-card" data-plan="free">
            <h2>Free</h2>
            <p>$0/mo</p>
            <p>1 seat, 2 users, 3 projects, 5 pages, 1 site</p>
          </div>
          <div class="pricing-card" data-plan="team">
            <h2>Team</h2>
            <p>$29/mo per seat</p>
            <p>10,000 requests, 500k tokens, 1,000 credits, 5,000 API calls</p>
          </div>
          <div class="pricing-card" data-plan="enterprise">
            <h2>Enterprise</h2>
            <p>Contact sales</p>
            <p>1M events, 50,000 contacts, 10 workspaces, 5 custom domains, unlimited rows</p>
          </div>
          <table>
            <thead>
              <tr><th>Feature</th><th>Free</th><th>Team</th><th>Enterprise</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>SSO</td>
                <td><svg viewBox="0 0 16 16"><path d="M2 2L14 14"/></svg></td>
                <td><svg viewBox="0 0 16 16"><path d="M2 8L6 12L14 4"/></svg></td>
                <td><svg viewBox="0 0 16 16"><path d="M2 8L6 12L14 4"/></svg></td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>
    `
    const audit = auditPricingAndLimits(html)
    expect(audit.jsonLdOfferCount).toBe(1)
    expect(audit.jsonLdPricedOfferCount).toBe(1)
    expect(audit.visibleTierCount).toBe(3)
    expect(audit.iconOnlyFeatureMatrix).toBe(true)
    expect(audit.iconOnlyCellCount).toBe(3)
    expect(audit.hasBillingToggleHint).toBe(true)
    expect(audit.billingToggleSinglePeriodOnly).toBe(true)
    expect(audit.billingCadences).toContain('/mo')
    expect(audit.billingCadences).toContain('per seat')
    expect(audit.detectedQuotaUnits).toEqual([...SAAS_QUOTA_UNITS])
    expect(audit.featureLimitCount).toBe(14)
  })

  it('recognizes annual-only "$24/mo billed annually" as single-period, and both periods rendered as non-single', () => {
    const annualOnly = `
      <html><body>
        <button>Monthly</button><button>Annual</button>
        <div class="plan"><h2>Pro</h2><p>$24/mo billed annually</p></div>
      </body></html>
    `
    const annualAudit = auditPricingAndLimits(annualOnly)
    expect(annualAudit.hasBillingToggleHint).toBe(true)
    expect(annualAudit.billingToggleSinglePeriodOnly).toBe(true)
    expect(annualAudit.billingCadences).toContain('/mo')
    expect(annualAudit.billingCadences).toContain('billed annually')

    const bothPeriods = `
      <html><body>
        <button>Monthly</button><button>Annual</button>
        <div class="plan"><h2>Pro</h2><p>$29/mo billed monthly or $290/yr billed annually</p></div>
      </body></html>
    `
    const bothAudit = auditPricingAndLimits(bothPeriods)
    expect(bothAudit.hasBillingToggleHint).toBe(true)
    expect(bothAudit.billingToggleSinglePeriodOnly).toBe(false)
    expect(bothAudit.billingCadences).toContain('/yr')
  })

  it('accepts explicit jsonLdNodes and does not flag text-labeled feature matrices', () => {
    const html = `
      <html><body>
        <table>
          <tr><th>Feature</th><th>Free</th><th>Pro</th></tr>
          <tr><td>Price</td><td>$0/mo</td><td>$49/mo</td></tr>
          <tr><td>Seats</td><td>1</td><td>25</td></tr>
          <tr><td>SSO</td><td>No</td><td>Yes</td></tr>
        </table>
      </body></html>
    `
    const audit = auditPricingAndLimits(html, [
      {
        types: ['SoftwareApplication'],
        value: {
          '@type': 'SoftwareApplication',
          offers: [
            { '@type': 'Offer', name: 'Free', price: '0', priceCurrency: 'USD' },
            { '@type': 'Offer', name: 'Pro', price: '49', priceCurrency: 'USD' },
          ],
        },
      },
    ])
    expect(audit.jsonLdOfferCount).toBe(2)
    expect(audit.jsonLdPricedOfferCount).toBe(2)
    expect(audit.visibleTierCount).toBe(2)
    expect(audit.iconOnlyFeatureMatrix).toBe(false)
    expect(audit.iconOnlyCellCount).toBe(0)
    expect(audit.featureLimitUnits.seats).toBe(2)
  })
})

describe('declaredPageFacts — the extractor, asked for updated and price only', () => {
  function evidenceWith(body: string) {
    const capture = cap(200, { 'content-type': ['text/html'] }, body)
    return {
      evidenceVersion: '0.1.0' as const,
      target: { url: capture.finalUrl, origin: 'https://shop.example.com' },
      probes: {
        agent: { requestHeaders: {}, result: { ok: true as const, capture } },
        browser: { requestHeaders: {}, result: { ok: true as const, capture } },
        parityConfirm: null,
        robotsTxt: null,
        llmsTxt: null,
        wellKnownUcp: null,
      },
      vantage: 'public' as const,
      capturedAt: '2026-11-01T00:00:00.000Z',
    }
  }

  it('reads dateModified and the price source from JSON-LD', () => {
    const facts = declaredPageFacts(
      evidenceWith(
        '<html><head><script type="application/ld+json">{"@type":"Product","name":"Plan","dateModified":"2025-01-02","offers":{"@type":"Offer","price":"29.00","priceCurrency":"USD"}}</script></head><body><p>Plan</p></body></html>',
      ),
    )
    expect(facts?.updated?.startsWith('2025-01-02')).toBe(true)
    expect(facts?.priceSources).toContain('json-ld')
  })

  it('reports no price when none is readable', () => {
    expect(
      declaredPageFacts(evidenceWith('<html><body><img src="/prices.png"></body></html>'))
        ?.priceSources,
    ).toEqual([])
  })
})
