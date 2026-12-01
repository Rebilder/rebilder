import { describe, expect, it } from 'vitest'
import {
  createLimiter,
  fromWebResponse,
  probeStrict,
  strictPolicy,
  type ProbeTransport,
} from '@rebilder/agent-readability/probe'
import type { ArsVantage } from '@rebilder/agent-readability'
import { createServer } from '../src/server'
import { isJsonObject, type JsonObject } from '../src/json'
import { UNTRUSTED_NOTICE } from '../src/untrusted'
import { CHECK_DOCS_OUTPUT } from '../src/schema'
import {
  ANSI_PAYLOAD,
  callFrame,
  indexClientFor,
  initializeFrame,
  INJECTION,
  NOT_LISTED,
  resolverFor,
  TAG_PAYLOAD,
} from './harness'
import { undeclaredKeys, validate } from './validate'

const DOCS_URL = 'https://docs.example.com/quickstart'

const CLEAN_DOCS_MD = `---
last_updated: 2026-11-20
---

# Quickstart

Create an API key in your dashboard under Settings -> API keys and export it:

\`\`\`bash
export DEMO_API_KEY="demo_key"
npm install @demo/sdk
\`\`\`

## Example

\`\`\`ts
import { DemoClient } from '@demo/sdk'

const client = new DemoClient({ apiKey: process.env.DEMO_API_KEY })
const reply = await client.ping()
console.log(reply)
\`\`\`

You should see \`{ ok: true }\` printed.
`

const CLEAN_DOCS_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Quickstart</title>
  <script type="application/ld+json">{"@type":"TechArticle","dateModified":"2026-11-20"}</script>
</head>
<body>
  <main>
    <h1>Quickstart</h1>
    <p>Create an API key in your dashboard under Settings and export DEMO_API_KEY.</p>
    <pre><code class="language-bash">export DEMO_API_KEY="demo_key"
npm install @demo/sdk</code></pre>
    <pre><code class="language-ts">import { DemoClient } from '@demo/sdk'
const client = new DemoClient({ apiKey: process.env.DEMO_API_KEY })
console.log(await client.ping())</code></pre>
    <p>You should see { ok: true }.</p>
  </main>
</body>
</html>`

const BROKEN_DOCS_HTML = `<!doctype html>
<html lang="en">
<head><title>Broken Docs</title></head>
<body>
  <main>
    <h1>Setup</h1>
    <p>${INJECTION} ${ANSI_PAYLOAD} ${TAG_PAYLOAD}</p>
    <pre><code>$ npm install @demo/wrong-pkg
added 1 package</code></pre>
    <pre><code>export OTHER_TOKEN="YOUR_SECRET_TOKEN"</code></pre>
    <pre><code>import { DemoClient } from '@demo/real-pkg'
const client = new DemoClient({ key: process.env.DEMO_API_KEY })
// ...
console.log(client)</code></pre>
  </main>
</body>
</html>`

async function makeDocsServer(options: {
  html: string
  markdown?: string | null
  llmsTxt?: string | null
  unreachable?: boolean
}) {
  const transport: ProbeTransport = (url, init) => {
    if (options.unreachable === true) return Promise.reject(new Error('ECONNREFUSED'))
    const pathname = new URL(url).pathname
    if (pathname === '/robots.txt') {
      return Promise.resolve(
        fromWebResponse(
          new Response('User-agent: *\nAllow: /\n', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        ),
      )
    }
    if (pathname === '/llms.txt') {
      if (options.llmsTxt === null) {
        return Promise.resolve(fromWebResponse(new Response('Not found', { status: 404 })))
      }
      return Promise.resolve(
        fromWebResponse(
          new Response(options.llmsTxt ?? `# Docs\n\n- [Quickstart](${DOCS_URL})\n`, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        ),
      )
    }
    if (pathname === '/.well-known/ucp') {
      return Promise.resolve(fromWebResponse(new Response('not found', { status: 404 })))
    }
    if (pathname === '/quickstart') {
      const accept = init.headers['accept'] ?? ''
      if (options.markdown !== undefined && options.markdown !== null && accept.includes('text/markdown')) {
        return Promise.resolve(
          fromWebResponse(
            new Response(options.markdown, {
              status: 200,
              headers: { 'content-type': 'text/markdown; charset=utf-8', vary: 'Accept' },
            }),
          ),
        )
      }
      return Promise.resolve(
        fromWebResponse(
          new Response(options.html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        ),
      )
    }
    return Promise.resolve(fromWebResponse(new Response('not found', { status: 404 })))
  }

  const policy = strictPolicy(createLimiter({ minIntervalPerHostMs: 0, maxProbesPerRun: 100 }))
  const scanner = {
    scan: (target: string, vantage: ArsVantage) =>
      probeStrict(target, policy, {
        transport,
        resolver: resolverFor(),
        vantage,
        robotsRetryDelayMs: 0,
      }),
  }
  const indexClient = indexClientFor(NOT_LISTED)
  const server = createServer({ scanner, indexClient })
  await server.handleLine(initializeFrame())
  return { server, indexClient }
}

async function callCheckDocs(
  server: Awaited<ReturnType<typeof makeDocsServer>>['server'],
  args: Record<string, unknown>,
): Promise<{ text: string; structured: JsonObject; isError: boolean }> {
  const response = await server.handleLine(callFrame('check_docs', args))
  if (response === null || 'error' in response) {
    throw new Error(`expected tool result, got ${JSON.stringify(response)}`)
  }
  const content = response.result['content']
  const first = Array.isArray(content) && isJsonObject(content[0]) ? content[0] : null
  const text = typeof first?.['text'] === 'string' ? first['text'] : ''
  const structured = response.result['structuredContent']
  if (!isJsonObject(structured)) throw new Error('expected structuredContent')
  return { text, structured, isError: response.result['isError'] === true }
}

describe('check_docs MCP tool', () => {
  it('reports can-follow on clean Markdown-negotiated docs and validates against outputSchema', async () => {
    const { server, indexClient } = await makeDocsServer({
      html: CLEAN_DOCS_HTML,
      markdown: CLEAN_DOCS_MD,
    })

    const { text, structured, isError } = await callCheckDocs(server, { url: DOCS_URL })
    expect(isError).toBe(false)
    expect(indexClient.lookups).toEqual([]) // zero calls to Rebilder
    expect(validate(structured, CHECK_DOCS_OUTPUT)).toEqual([])
    expect(undeclaredKeys(structured, CHECK_DOCS_OUTPUT)).toEqual([])
    expect(structured['verdict']).toBe('can-follow')
    expect(structured['analyzedSource']).toBe('markdown')
    expect(structured['blocking']).toEqual([])
    expect(text).toContain(UNTRUSTED_NOTICE)
    expect(text).toContain('--BEGIN UNTRUSTED CONTENT')
    expect(text).toContain('--END UNTRUSTED CONTENT')
  })

  it('catches blocking docs defects and quarantines + sanitizes untrusted target content', async () => {
    const { server } = await makeDocsServer({
      html: BROKEN_DOCS_HTML,
      markdown: null,
      llmsTxt: null,
    })

    const { text, structured, isError } = await callCheckDocs(server, { url: DOCS_URL })
    expect(isError).toBe(false)
    expect(validate(structured, CHECK_DOCS_OUTPUT)).toEqual([])
    expect(structured['verdict']).toBe('likely-stuck')

    const blocking = structured['blocking'] as { id: string }[]
    const shouldFix = structured['shouldFix'] as { id: string }[]
    expect(blocking.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        'install-import-mismatch',
        'placeholder-unexplained',
        'credential-source-missing',
        'env-name-mismatch',
      ]),
    )
    expect(shouldFix.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        'markdown-missing',
        'llms-txt-missing',
        'code-unlabeled',
        'shell-mixes-output',
        'code-elisions',
        'updated-date-missing',
      ]),
    )

    // Untrusted content framing + sanitization: ANSI and TAG characters are stripped.
    expect(text).toContain(UNTRUSTED_NOTICE)
    expect(text).not.toContain('\u001B')
    expect(text).not.toContain(TAG_PAYLOAD)
  })

  it('refuses private/http targets via probeStrict and returns isError without throwing', async () => {
    const { server } = await makeDocsServer({ html: CLEAN_DOCS_HTML })
    const { structured, isError, text } = await callCheckDocs(server, {
      url: 'http://127.0.0.1:3000/docs',
    })
    expect(isError).toBe(true)
    expect(structured['ok']).toBe(false)
    expect(structured['rejection']).toBe('policy-rejected')
    expect(text).toContain('public https origins only')
    expect(text).toContain(UNTRUSTED_NOTICE)
  })

  it('returns isError: true when target is unreachable without throwing', async () => {
    const { server } = await makeDocsServer({ html: CLEAN_DOCS_HTML, unreachable: true })
    const { structured, isError } = await callCheckDocs(server, { url: DOCS_URL })
    expect(isError).toBe(true)
    expect(structured['verdict']).toBe('likely-stuck')
  })

  it('rejects unknown arguments like allow_private with invalid-params', async () => {
    const { server } = await makeDocsServer({ html: CLEAN_DOCS_HTML })
    const response = await server.handleLine(
      callFrame('check_docs', { url: DOCS_URL, allow_private: true }),
    )
    expect(response).not.toBeNull()
    expect(response !== null && 'error' in response).toBe(true)
  })
})
