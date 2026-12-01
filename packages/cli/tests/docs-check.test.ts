import { describe, expect, it } from 'vitest'
import type { ArsEvidence } from '@rebilder/agent-readability'
import type { ProbeOutcome } from '@rebilder/agent-readability/probe'
import { parseCommandLine } from '../src/args'
import { runCli } from '../src/cli'
import { analyzeDocsEvidence, analyzeDocsFacts, type DocsFetchFacts } from '../src/docs-check'
import { EXIT, UsageError } from '../src/exit'
import { createFakeRuntime, rejection } from './support'

const NOW = new Date('2026-11-28T00:00:00.000Z')
const DOCS_URL = 'https://docs.example.com/quickstart'

const CLEAN_MARKDOWN = `---
last_updated: 2026-11-20
---

# Quickstart

Create an API key in your dashboard under Settings -> API keys and export it:

\`\`\`bash
export ACME_API_KEY="acme_live_example"
npm install @acme/sdk
\`\`\`

## Minimal example

\`\`\`ts
import { AcmeClient } from '@acme/sdk'

const client = new AcmeClient({ apiKey: process.env.ACME_API_KEY })
const status = await client.ping()
console.log(status)
\`\`\`

You should see \`{ ok: true }\` printed to stdout.
`

const CLEAN_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Quickstart</title>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"TechArticle","dateModified":"2026-11-20"}</script>
</head>
<body>
  <main>
    <h1>Quickstart</h1>
    <p>Create an API key in your dashboard under Settings and export ACME_API_KEY.</p>
    <pre><code class="language-bash">export ACME_API_KEY="acme_live_example"
npm install @acme/sdk</code></pre>
    <pre><code class="language-ts">import { AcmeClient } from '@acme/sdk'
const client = new AcmeClient({ apiKey: process.env.ACME_API_KEY })
console.log(await client.ping())</code></pre>
    <p>You should see { ok: true } in the terminal.</p>
  </main>
</body>
</html>`

const BROKEN_HTML = `<!doctype html>
<html lang="en">
<head><title>Broken Quickstart</title></head>
<body>
  <main>
    <h1>Setup</h1>
    <p>Run the command below:</p>
    <pre><code>$ npm install @acme/old-sdk
installed 1 package in 2s</code></pre>
    <pre><code>export ACME_TOKEN="YOUR_SECRET_TOKEN"</code></pre>
    <pre><code>import { Client } from '@acme/new-sdk'
const client = new Client({ key: process.env.ACME_API_KEY })
// ...
console.log(client)</code></pre>
  </main>
</body>
</html>`

function makeEvidence(overrides: {
  url?: string
  browserHtml?: string | null
  browserStatus?: number
  agentBody?: string | null
  agentContentType?: string
  agentStatus?: number
  markdownAlternate?: { url: string; body: string } | null
  llmsTxt?: string | null
  llmsStatus?: number
  probeError?: 'timeout' | 'policy-rejected'
}): ArsEvidence {
  const url = overrides.url ?? DOCS_URL
  const origin = new URL(url).origin
  const makeCap = (
    requestedUrl: string,
    status: number,
    contentType: string,
    body: string,
  ) => ({
    requestedUrl,
    finalUrl: requestedUrl,
    redirects: [],
    status,
    headers: { 'content-type': [contentType] },
    bytes: Buffer.byteLength(body, 'utf8'),
    bodySha256: '0'.repeat(64),
    body,
    truncated: false,
  })

  if (overrides.probeError !== undefined) {
    return {
      evidenceVersion: '0.1.0',
      target: { url, origin },
      vantage: 'public',
      capturedAt: NOW.toISOString(),
      probes: {
        agent: {
          requestHeaders: { accept: 'text/markdown' },
          result: {
            ok: false,
            error: overrides.probeError,
            detail:
              overrides.probeError === 'policy-rejected'
                ? 'robots.txt disallows rebilder-ars'
                : 'No response within 5000ms.',
          },
        },
        browser: {
          requestHeaders: { accept: 'text/html' },
          result: {
            ok: false,
            error: overrides.probeError,
            detail:
              overrides.probeError === 'policy-rejected'
                ? 'robots.txt disallows rebilder-ars'
                : 'No response within 5000ms.',
          },
        },
        parityConfirm: null,
        robotsTxt: {
          requestHeaders: {},
          result: { ok: true, capture: makeCap(`${origin}/robots.txt`, 200, 'text/plain', '') },
        },
        llmsTxt: null,
        wellKnownUcp: null,
      },
    }
  }

  const browserBody = overrides.browserHtml === undefined ? CLEAN_HTML : overrides.browserHtml
  const agentBody = overrides.agentBody === undefined ? CLEAN_MARKDOWN : overrides.agentBody
  const agentContentType =
    overrides.agentContentType ??
    (agentBody !== null && !agentBody.trimStart().startsWith('<')
      ? 'text/markdown; charset=utf-8'
      : 'text/html; charset=utf-8')

  return {
    evidenceVersion: '0.1.0',
    target: { url, origin },
    vantage: 'public',
    capturedAt: NOW.toISOString(),
    probes: {
      agent: {
        requestHeaders: { accept: 'text/markdown, text/html;q=0.9' },
        result:
          agentBody === null
            ? { ok: false, error: 'unreachable', detail: 'connection reset' }
            : {
                ok: true,
                capture: makeCap(url, overrides.agentStatus ?? 200, agentContentType, agentBody),
              },
      },
      browser: {
        requestHeaders: { accept: 'text/html' },
        result:
          browserBody === null
            ? { ok: false, error: 'unreachable', detail: 'connection reset' }
            : {
                ok: true,
                capture: makeCap(
                  url,
                  overrides.browserStatus ?? 200,
                  'text/html; charset=utf-8',
                  browserBody,
                ),
              },
      },
      ...(overrides.markdownAlternate
        ? {
            markdownAlternate: {
              requestHeaders: { accept: 'text/markdown' },
              result: {
                ok: true,
                capture: makeCap(
                  overrides.markdownAlternate.url,
                  200,
                  'text/markdown; charset=utf-8',
                  overrides.markdownAlternate.body,
                ),
              },
            },
          }
        : {}),
      parityConfirm: null,
      robotsTxt: {
        requestHeaders: {},
        result: {
          ok: true,
          capture: makeCap(`${origin}/robots.txt`, 200, 'text/plain', 'User-agent: *\nAllow: /\n'),
        },
      },
      llmsTxt: {
        requestHeaders: {},
        result: {
          ok: true,
          capture: makeCap(
            `${origin}/llms.txt`,
            overrides.llmsStatus ?? (overrides.llmsTxt === null ? 404 : 200),
            'text/plain; charset=utf-8',
            overrides.llmsTxt ??
              `# Example Docs\n\n- [Quickstart](${DOCS_URL})\n`,
          ),
        },
      },
      wellKnownUcp: null,
    },
  }
}

describe('docs-check argument parsing', () => {
  it('parses docs-check with --json, --fail-on-blocking and --allow-private', () => {
    const parsed = parseCommandLine([
      'docs-check',
      'http://localhost:3000/docs/quickstart',
      '--json',
      '--fail-on-blocking',
      '--allow-private',
    ])
    expect(parsed).toEqual({
      kind: 'command',
      command: {
        name: 'docs-check',
        url: 'http://localhost:3000/docs/quickstart',
        format: 'json',
        failOnBlocking: true,
        out: null,
        allowPrivate: true,
        allowHttp: true,
      },
    })
  })

  it('rejects missing URL, extra URLs, --fail-on, and conflicting --json/--format', () => {
    expect(() => parseCommandLine(['docs-check'])).toThrow(UsageError)
    expect(() => parseCommandLine(['docs-check', DOCS_URL, 'https://b.example'])).toThrow(UsageError)
    expect(() => parseCommandLine(['docs-check', DOCS_URL, '--fail-on', 'B'])).toThrow(UsageError)
    expect(() =>
      parseCommandLine(['docs-check', DOCS_URL, '--json', '--format', 'pretty']),
    ).toThrow(UsageError)
    expect(() => parseCommandLine(['check', DOCS_URL, '--fail-on-blocking'])).toThrow(UsageError)
  })
})

describe('analyzeDocsEvidence', () => {
  it('reports can-follow with zero blocking findings on clean Markdown-negotiated docs', () => {
    const report = analyzeDocsEvidence(makeEvidence({}), NOW)
    expect(report.verdict).toBe('can-follow')
    expect(report.blocking).toEqual([])
    expect(report.shouldFix).toEqual([])
    expect(report.analyzedSource).toBe('markdown')
    expect(report.fetch.markdown).toBe('negotiated')
    expect(report.fetch.llmsTxt).toBe('links-page')
    expect(report.installManagers).toEqual(['npm'])

    const passedIds = report.passed.map((f) => f.id)
    expect(passedIds).toEqual(
      expect.arrayContaining([
        'markdown-negotiated',
        'server-html-has-code',
        'llms-txt-links-page',
        'install-found',
        'install-import-match',
        'code-labeled',
        'credential-source',
        'env-names-match',
        'runnable-example',
        'verification',
        'updated-date',
      ]),
    )
  })

  it('catches install-import mismatch, env-var mismatch, unexplained placeholders, prompts, elisions, unlabeled blocks, missing markdown & missing llms.txt', () => {
    const report = analyzeDocsEvidence(
      makeEvidence({
        browserHtml: BROKEN_HTML,
        agentBody: BROKEN_HTML,
        agentContentType: 'text/html; charset=utf-8',
        llmsTxt: null,
        llmsStatus: 404,
      }),
      NOW,
    )
    expect(report.verdict).toBe('likely-stuck')
    const blockingIds = report.blocking.map((f) => f.id)
    const shouldFixIds = report.shouldFix.map((f) => f.id)

    expect(blockingIds).toEqual(
      expect.arrayContaining([
        'install-import-mismatch',
        'placeholder-unexplained',
        'credential-source-missing',
        'env-name-mismatch',
      ]),
    )
    expect(shouldFixIds).toEqual(
      expect.arrayContaining([
        'markdown-missing',
        'llms-txt-missing',
        'code-unlabeled',
        'shell-mixes-output',
        'code-elisions',
        'runnable-example-missing',
        'verification-missing',
        'updated-date-missing',
      ]),
    )
    expect(report.stuckAt).toEqual(report.blocking.map((f) => f.title))
  })

  it('flags JS-dependent empty HTML shell as blocking', () => {
    const spaShell = '<!doctype html><html><body><div id="root">Loading...</div></body></html>'
    const report = analyzeDocsEvidence(
      makeEvidence({
        browserHtml: spaShell,
        agentBody: spaShell,
        agentContentType: 'text/html; charset=utf-8',
      }),
      NOW,
    )
    expect(report.verdict).toBe('likely-stuck')
    expect(report.blocking.map((f) => f.id)).toContain('content-needs-javascript')
  })

  it('recognizes linked Markdown alternate when page does not negotiate on Accept', () => {
    const report = analyzeDocsEvidence(
      makeEvidence({
        browserHtml: CLEAN_HTML,
        agentBody: CLEAN_HTML,
        agentContentType: 'text/html; charset=utf-8',
        markdownAlternate: { url: `${DOCS_URL}.md`, body: CLEAN_MARKDOWN },
      }),
      NOW,
    )
    expect(report.verdict).toBe('can-follow')
    expect(report.fetch.markdown).toBe('alternate')
    expect(report.fetch.markdownUrl).toBe(`${DOCS_URL}.md`)
    expect(report.passed.map((f) => f.id)).toContain('markdown-alternate')
  })

  it('handles HTTP 404 page as page-unreadable blocking finding', () => {
    const facts: DocsFetchFacts = {
      url: DOCS_URL,
      browser: { status: 404, contentType: 'text/html', body: 'Not Found', finalUrl: DOCS_URL },
      agent: { status: 404, contentType: 'text/html', body: 'Not Found', finalUrl: DOCS_URL },
      markdown: null,
      llmsTxt: { state: 'missing', body: null, url: 'https://docs.example.com/llms.txt' },
    }
    const report = analyzeDocsFacts(facts, NOW)
    expect(report.verdict).toBe('likely-stuck')
    expect(report.blocking[0]?.id).toBe('page-unreadable')
  })
})

describe('runCli docs-check end-to-end', () => {
  it('exits 0 by default even when blocking issues exist, and exits 1 with --fail-on-blocking', async () => {
    const brokenOutcome: ProbeOutcome = {
      ok: true,
      evidence: makeEvidence({
        browserHtml: BROKEN_HTML,
        agentBody: BROKEN_HTML,
        agentContentType: 'text/html; charset=utf-8',
        llmsTxt: null,
      }),
    }

    const noGate = createFakeRuntime({ outcomes: [brokenOutcome] })
    expect(await runCli(['docs-check', DOCS_URL], noGate.runtime)).toBe(EXIT.OK)
    expect(noGate.stdout()).toContain('LIKELY STUCK')

    const gated = createFakeRuntime({ outcomes: [brokenOutcome] })
    expect(await runCli(['docs-check', DOCS_URL, '--fail-on-blocking', '--json'], gated.runtime)).toBe(
      EXIT.THRESHOLD,
    )
    const parsed = JSON.parse(gated.stdout()) as {
      command: string
      exitCode: number
      report: { verdict: string; blocking: unknown[] }
    }
    expect(parsed.command).toBe('docs-check')
    expect(parsed.exitCode).toBe(EXIT.THRESHOLD)
    expect(parsed.report.verdict).toBe('likely-stuck')
    expect(parsed.report.blocking.length).toBeGreaterThan(0)
  })

  it('exits 0 with --fail-on-blocking when clean docs have zero blocking issues', async () => {
    const fake = createFakeRuntime({ outcomes: [{ ok: true, evidence: makeEvidence({}) }] })
    expect(await runCli(['docs-check', DOCS_URL, '--fail-on-blocking', '--json'], fake.runtime)).toBe(
      EXIT.OK,
    )
    const parsed = JSON.parse(fake.stdout()) as { report: { verdict: string; blocking: unknown[] } }
    expect(parsed.report.verdict).toBe('can-follow')
    expect(parsed.report.blocking).toEqual([])
  })

  it('passes --allow-private through per invocation and renders markdown and junit cleanly', async () => {
    const cleanOutcome: ProbeOutcome = { ok: true, evidence: makeEvidence({}) }

    const priv = createFakeRuntime({ outcomes: [cleanOutcome] })
    expect(
      await runCli(['docs-check', 'http://localhost:3000/docs', '--allow-private'], priv.runtime),
    ).toBe(EXIT.OK)
    expect(priv.probeSetups[0]).toEqual({ allowPrivate: true, allowHttp: true, urlCount: 1 })

    const md = createFakeRuntime({ outcomes: [cleanOutcome] })
    expect(await runCli(['docs-check', DOCS_URL, '--format', 'markdown'], md.runtime)).toBe(EXIT.OK)
    expect(md.stdout()).toContain('## https://docs.example.com/quickstart — docs check')
    expect(md.stdout()).toContain('**Can follow**')

    const junit = createFakeRuntime({ outcomes: [cleanOutcome] })
    expect(await runCli(['docs-check', DOCS_URL, '--format', 'junit'], junit.runtime)).toBe(EXIT.OK)
    expect(junit.stdout()).toContain('<testsuites name="rebilder.ars"')
    expect(junit.stdout()).toContain('verdict" value="can-follow"')
  })

  it('never exits 1 on probe timeout or policy refusal even when --fail-on-blocking is set', async () => {
    const timedOut = createFakeRuntime({
      outcomes: [{ ok: true, evidence: makeEvidence({ probeError: 'timeout' }) }],
    })
    expect(await runCli(['docs-check', DOCS_URL, '--fail-on-blocking'], timedOut.runtime)).toBe(
      EXIT.PROBE,
    )

    const robotsBlocked = createFakeRuntime({
      outcomes: [{ ok: true, evidence: makeEvidence({ probeError: 'policy-rejected' }) }],
    })
    expect(
      await runCli(['docs-check', DOCS_URL, '--fail-on-blocking'], robotsBlocked.runtime),
    ).toBe(EXIT.POLICY)

    const ssrfRejected = createFakeRuntime({
      outcomes: [rejection('policy-rejected', 'reserved address')],
    })
    expect(
      await runCli(['docs-check', 'https://internal.example/docs', '--fail-on-blocking'], ssrfRejected.runtime),
    ).toBe(EXIT.POLICY)
  })
})
