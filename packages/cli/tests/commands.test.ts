/**
 * commands.test.ts — `diff`, `init`, `badge`, and the concurrency pool.
 *
 * `diff` gets the most attention because it is the command with the strongest
 * temptation to be wrong: showing "here is your HTML, here is your markdown" is
 * a great demo and a copyright problem, and the assertion that no body text
 * reaches the output is what keeps it honest.
 */

import { describe, expect, it } from 'vitest'
import { runCli } from '../src/cli'
import { mapWithConcurrency } from '../src/commands/check'
import { runBadge } from '../src/commands/badge'
import { detectFramework, detectOwnAddresses, FRAMEWORKS, runInit } from '../src/commands/init'
import { LINKED_PARITY_NOTE } from '../src/markdown-copy'
import { createFakeRuntime, evidenceOutcome, FIXTURES, loadEvidence } from './support'

const URL = 'https://basecamp-supply.example/products/alpine-trail-pack-28l'
const UTF8 = { NO_COLOR: '1', LANG: 'en_US.UTF-8' }

describe('diff', () => {
  it('shows both sides of the one bundle a check would have produced', async () => {
    const fake = createFakeRuntime({ outcomes: [evidenceOutcome(FIXTURES.gatewayMd)], env: UTF8 })
    await runCli(['diff', URL], fake.runtime)
    const text = fake.stdout()
    expect(fake.probedUrls).toEqual([URL]) // one probe, two views
    expect(text).toContain('text/markdown')
    expect(text).toContain('text/html')
    expect(text).toContain('Substance parity')
  })

  it('says when the parity check compared a linked Markdown copy, not the two columns', async () => {
    for (const format of ['pretty', 'markdown']) {
      const linked = createFakeRuntime({
        outcomes: [evidenceOutcome(FIXTURES.linkedCopy)],
        env: UTF8,
      })
      await runCli(['diff', URL, '--format', format], linked.runtime)
      expect(linked.stdout(), format).toContain(LINKED_PARITY_NOTE)

      for (const fixture of [FIXTURES.gatewayMd, FIXTURES.linkedCopyBroken]) {
        const other = createFakeRuntime({ outcomes: [evidenceOutcome(fixture)], env: UTF8 })
        await runCli(['diff', URL, '--format', format], other.runtime)
        expect(other.stdout(), `${format} ${fixture}`).not.toContain(LINKED_PARITY_NOTE)
      }
    }
  })

  it('names the Markdown copy the parity check used in JSON output', async () => {
    const cases: [string, string][] = [
      [FIXTURES.gatewayMd, 'page-address'],
      [FIXTURES.linkedCopy, 'linked'],
      [FIXTURES.linkedCopyBroken, 'none'],
    ]
    for (const [fixture, expected] of cases) {
      const fake = createFakeRuntime({ outcomes: [evidenceOutcome(fixture)], env: UTF8 })
      await runCli(['diff', URL, '--format', 'json'], fake.runtime)
      expect((JSON.parse(fake.stdout()) as { markdownCopy: string }).markdownCopy, fixture).toBe(
        expected,
      )
    }
  })

  it('reports the two Accept headers and asserts they are the only difference', async () => {
    const fake = createFakeRuntime({ outcomes: [evidenceOutcome(FIXTURES.gatewayMd)], env: UTF8 })
    await runCli(['diff', URL], fake.runtime)
    const evidence = loadEvidence(FIXTURES.gatewayMd)
    const agentUa = evidence.probes.agent.requestHeaders['user-agent']
    const browserUa = evidence.probes.browser.requestHeaders['user-agent']
    expect(agentUa).toBe(browserUa)
    expect(fake.stdout()).toContain('differ in the Accept header and in nothing else')
  })

  it('shows the byte and token difference the gateway makes', async () => {
    const fake = createFakeRuntime({ outcomes: [evidenceOutcome(FIXTURES.gatewayMd)], env: UTF8 })
    await runCli(['diff', URL, '--format', 'json'], fake.runtime)
    const parsed = JSON.parse(fake.stdout()) as {
      agent: { bytes: number; approxTokens: number; contentType: string }
      browser: { bytes: number; approxTokens: number; contentType: string }
    }
    expect(parsed.agent.contentType).toContain('text/markdown')
    expect(parsed.browser.contentType).toContain('text/html')
    expect(parsed.agent.bytes).toBeLessThan(parsed.browser.bytes)
    expect(parsed.agent.approxTokens).toBeLessThan(parsed.browser.approxTokens)
  })

  it('never prints an excerpt of either representation', async () => {
    const evidence = loadEvidence(FIXTURES.gatewayMd)
    const bodies = [evidence.probes.agent, evidence.probes.browser]
      .flatMap((record) => (record.result.ok ? [record.result.capture.body ?? ''] : []))
      .filter((body) => body.length > 200)
    expect(bodies.length).toBe(2)

    for (const format of ['pretty', 'json', 'markdown']) {
      const fake = createFakeRuntime({ outcomes: [evidenceOutcome(FIXTURES.gatewayMd)], env: UTF8 })
      await runCli(['diff', URL, '--format', format], fake.runtime)
      for (const body of bodies) {
        expect(fake.stdout().includes(body.slice(100, 180)), format).toBe(false)
      }
    }
  })

  it('a rejected target renders without a crash and carries the notice', async () => {
    const fake = createFakeRuntime({
      probe: () => Promise.resolve({ ok: false, rejection: 'policy-rejected', detail: 'reserved' }),
      env: UTF8,
    })
    await runCli(['diff', URL], fake.runtime)
    expect(fake.stdout()).toContain('REJECTED')
    expect(fake.stdout()).toContain('ARS measures format and retrievability')
  })
})

describe('init', () => {
  it.each([
    ['next.config.ts', 'next'],
    ['shopify.app.toml', 'shopify'],
    ['svelte.config.js', 'sveltekit'],
    ['nuxt.config.ts', 'nuxt'],
    ['astro.config.mjs', 'astro'],
    ['react-router.config.ts', 'react-router'],
    ['remix.config.js', 'remix'],
    ['wrangler.toml', 'edge'],
    ['wrangler.jsonc', 'edge'],
    ['netlify.toml', 'netlify'],
    ['vercel.json', 'vercel'],
    ['deno.json', 'deno'],
    ['bun.lock', 'bun'],
  ])('detects from the marker file %s as %s', async (file, expected) => {
    const fake = createFakeRuntime({ files: { [file]: '' } })
    const detected = await detectFramework(fake.runtime)
    expect(detected.framework).toBe(expected)
    expect(detected.reason).toContain(file)
  })

  it.each([
    ['next', 'next'],
    ['express', 'node'],
    ['fastify', 'node'],
    ['hono', 'hono'],
    ['@sveltejs/kit', 'sveltekit'],
    ['nuxt', 'nuxt'],
    ['astro', 'astro'],
    ['@react-router/dev', 'react-router'],
    ['@remix-run/node', 'remix'],
    ['@shopify/shopify-api', 'shopify'],
    ['@shopify/shopify-app-remix', 'shopify'],
    ['wrangler', 'edge'],
    ['@netlify/edge-functions', 'netlify'],
    ['@vercel/functions', 'vercel'],
  ])('detects "%s" in package.json as %s', async (dependency, expected) => {
    const fake = createFakeRuntime({
      files: { 'package.json': JSON.stringify({ dependencies: { [dependency]: '1' } }) },
    })
    const detected = await detectFramework(fake.runtime)
    expect(detected.framework).toBe(expected)
    expect(detected.reason).toContain(dependency)
  })

  it('prefers the framework over the runtime it deploys to', async () => {
    // A Hono app on Workers wants Hono middleware, not a Worker that replaces
    // the app; a SvelteKit site on Netlify wants the SvelteKit hook.
    const hono = createFakeRuntime({
      files: {
        'wrangler.toml': '',
        'package.json': JSON.stringify({
          dependencies: { hono: '4' },
          devDependencies: { wrangler: '4' },
        }),
      },
    })
    expect((await detectFramework(hono.runtime)).framework).toBe('hono')

    const svelte = createFakeRuntime({
      files: {
        'netlify.toml': '',
        'package.json': JSON.stringify({ devDependencies: { '@sveltejs/kit': '2' } }),
      },
    })
    expect((await detectFramework(svelte.runtime)).framework).toBe('sveltekit')
  })

  it('falls back to the fetch middleware and SAYS SO — a guess with a visible reason is a 30-second fix', async () => {
    const fake = createFakeRuntime({ files: {} })
    const detected = await detectFramework(fake.runtime)
    expect(detected.framework).toBe('fetch')
    expect(detected.reason).toContain('no framework marker found')
    expect(detected.reason).toContain('--framework')
  })

  it('survives an unparseable package.json', async () => {
    const fake = createFakeRuntime({ files: { 'package.json': '{ not json' } })
    const detected = await detectFramework(fake.runtime)
    expect(detected.framework).toBe('fetch')
  })

  it.each([
    ['fetch', 'createFetchMiddleware', '@rebilder/gateway/fetch'],
    ['sveltekit', 'export const handle: Handle', 'src/hooks.server.ts'],
    ['nuxt', 'negotiationHeaders', 'server/middleware/rebilder.ts'],
    ['astro', 'defineMiddleware', 'src/middleware.ts'],
    ['react-router', 'Route.MiddlewareFunction[]', 'app/root.tsx'],
    ['remix', 'createGatewayMiddleware', '@remix-run/express'],
    ['hono', 'c.req.raw', 'new Hono()'],
    ['bun', 'Bun.serve', 'createFetchMiddleware'],
    ['deno', 'Deno.serve', 'createFetchMiddleware'],
    ['netlify', 'context.next()', 'netlify/edge-functions/rebilder.ts'],
    ['vercel', "from '@vercel/functions'", 'negotiationHeaders'],
  ])('--framework %s scaffolds its own mounting snippet', async (framework, marker, where) => {
    const fake = createFakeRuntime({ files: {} })
    const scaffold = await runInit(
      { name: 'init', framework, format: 'pretty', out: null },
      fake.runtime,
    )
    expect(scaffold.framework).toBe(framework)
    expect(scaffold.contents).toContain('TODO')
    expect(scaffold.contents).toContain(marker)
    expect(scaffold.contents).toContain(where)
    // The mounting snippet is commented out: it belongs in another file, and
    // compiling it here would import the framework into the config module.
    const lines = scaffold.contents.trimEnd().split('\n')
    const header = lines.findIndex((line) => line.startsWith('/* ──'))
    expect(header).toBeGreaterThan(-1)
    for (const line of lines.slice(header + 1)) expect(line.startsWith('//'), line).toBe(true)
    // Every scaffold points at the full guide for its framework.
    expect(
      scaffold.notes.some((note) => note.includes('https://rebilder.com/docs/adapters/')),
    ).toBe(true)
  })

  it('uses SHOPIFY_APP_SECRET (not SHOPIFY_API_SECRET) in the shopify scaffold', async () => {
    const fake = createFakeRuntime({ files: {} })
    const scaffold = await runInit(
      { name: 'init', framework: 'shopify', format: 'pretty', out: null },
      fake.runtime,
    )
    expect(scaffold.contents).toContain('process.env.SHOPIFY_APP_SECRET')
    expect(scaffold.contents).not.toContain('SHOPIFY_API_SECRET')
  })

  it('states D2.1 at the weight the ruleset gives it', async () => {
    const fake = createFakeRuntime({ files: {} })
    const scaffold = await runInit(
      { name: 'init', framework: 'next', format: 'pretty', out: null },
      fake.runtime,
    )
    const note = scaffold.notes.find((entry) => entry.includes('D2.1'))
    expect(note).toContain('D2.1 (9 points)')
  })

  it('refuses an unknown framework and lists the supported ones', async () => {
    const fake = createFakeRuntime({ files: {} })
    const code = await runCli(['init', '--framework', 'rails'], fake.runtime)
    expect(code).toBe(2)
    expect(fake.stderr()).toContain('sveltekit')
  })

  it('--framework overrides detection', async () => {
    const fake = createFakeRuntime({ files: { 'next.config.ts': '' } })
    await runCli(['init', '--framework', 'edge'], fake.runtime)
    expect(fake.stdout()).toContain('chosen with --framework')
    expect(fake.stdout()).toContain('createGatewayFetchHandler')
  })

  it.each(FRAMEWORKS)('the %s scaffold reports to the Console once a key is set', async (framework) => {
    const scaffold = await runInit(
      { name: 'init', framework, format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    // Live code, not a comment: a commented-out onEvent is how free installs
    // used to reach no Console at all.
    expect(scaffold.contents).toMatch(/^ {2}onEvent: \(event\) => sink\?\.emit\(event\),$/m)
    expect(scaffold.contents).toContain("import { createHttpEventSink } from '@rebilder/events'")
    // No key, no sink: the guard is in the generated file.
    expect(scaffold.contents).toContain("const sink = apiKey ? createHttpEventSink(")
    expect(scaffold.contents).toContain("env('REBILDER_API_KEY')")
    // Never a literal key, and the sink lives at module scope above the config.
    expect(scaffold.contents).not.toMatch(/rblr_[0-9a-f]/i)
    expect(scaffold.contents.indexOf('const sink =')).toBeLessThan(
      scaffold.contents.indexOf('export const gatewayConfig'),
    )
    expect(scaffold.notes.join(' ')).toContain('Without the key, nothing is sent.')
  })

  it('reads Worker bindings without requiring Node compatibility', async () => {
    const { contents, notes } = await runInit(
      { name: 'init', framework: 'edge', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(contents).toContain("import { env as bindings, waitUntil } from 'cloudflare:workers'")
    expect(contents).toContain('Reflect.get(bindings, name)')
    expect(contents).not.toContain('.process')
    expect(contents).toContain('maxBatch: 1, waitUntil')
    expect(notes.join(' ')).toContain('Worker secret')
  })

  it('lets Deno serve without permission to read environment variables', async () => {
    const { contents, notes } = await runInit(
      { name: 'init', framework: 'deno', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(contents).toContain("Deno.permissions.querySync({ name: 'env', variable: name })")
    expect(contents).toContain("permission.state === 'granted' ? Deno.env.get(name) : undefined")
    expect(notes.join(' ')).toContain('--allow-env=REBILDER_API_KEY,REBILDER_STORE_ID')
  })

  it('uses the Netlify runtime API at the edge', async () => {
    const { contents } = await runInit(
      { name: 'init', framework: 'netlify', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(contents).toContain('Netlify?.env.get(name)')
    expect(contents).not.toContain('.process')
  })

  it.each(FRAMEWORKS.filter((framework) => framework !== 'shopify'))('the %s scaffold wires answers at /ask to the key', async (framework) => {
    const scaffold = await runInit(
      { name: 'init', framework, format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(scaffold.contents).toContain(
      "import { createRebilderAsk, type GatewayConfig } from '@rebilder/gateway'",
    )
    expect(scaffold.contents).toMatch(
      /^ {2}ask: createRebilderAsk\(\{ apiKey \}\),$/m,
    )
    expect(scaffold.notes.join('\n')).toContain('your site answers questions at `/ask`')
    expect(scaffold.notes.join('\n')).toContain('at `/mcp` for agents that connect over MCP')
  })

  it.each(FRAMEWORKS.filter((framework) => framework !== 'shopify'))('the %s scaffold turns on /llms.txt and /mcp, and says how to keep your own', async (framework) => {
    const scaffold = await runInit(
      { name: 'init', framework, format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    const notes = scaffold.notes.join('\n')
    expect(notes).toContain('`llmsTxt: true` serves `/llms.txt`.')
    expect(notes).toContain('`mcp: true` forwards `/mcp`')
    expect(notes).toContain('If your site already serves either address, remove that line')
    // Both are off in the gateway until a config says so: a site that updates
    // keeps its own addresses. A new install says so here.
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.contents).toMatch(/^ {2}mcp: true,$/m)
  })

  it('the next scaffold’s matcher hands the proxy /llms.txt, /ask and /mcp', async () => {
    const scaffold = await runInit(
      { name: 'init', framework: 'next', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    const source = /matcher: \['([^']+)'\]/.exec(scaffold.contents)?.[1]
    expect(source).toBeDefined()
    // eslint-disable-next-line security/detect-non-literal-regexp -- the scaffold's own fixed matcher
    const matcher = new RegExp(`^${source}$`)
    for (const path of ['/llms.txt', '/ask', '/mcp', '/products/pack', '/']) {
      expect(matcher.test(path)).toBe(true)
    }
    for (const path of ['/api/thing', '/_next/static/chunk.js', '/favicon.ico']) {
      expect(matcher.test(path)).toBe(false)
    }
  })

  it('the shopify scaffold serves llms.txt under the app proxy', async () => {
    const scaffold = await runInit(
      { name: 'init', framework: 'shopify', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.contents).not.toMatch(/^ {2}mcp:/m)
    expect(scaffold.notes.join('\n')).toContain('`/apps/rebilder/llms.txt`')
  })

  it('the shopify scaffold has no ask line, as it has no pages line', async () => {
    const scaffold = await runInit(
      { name: 'init', framework: 'shopify', format: 'pretty', out: null },
      createFakeRuntime().runtime,
    )
    expect(scaffold.contents).toContain("import type { GatewayConfig } from '@rebilder/gateway'")
    expect(scaffold.contents).not.toContain('createRebilderAsk')
    expect(scaffold.contents).not.toContain('pages: true')
    expect(scaffold.notes.join('\n')).not.toContain('/ask')
  })

  it('the scaffold enables Markdown and explains when the original HTML stays in place', async () => {
    const fake = createFakeRuntime({ files: { 'next.config.ts': '' } })
    await runCli(['init', '--out', 'lib/gateway-config.ts'], fake.runtime)
    const written = fake.written.get('lib/gateway-config.ts') ?? ''
    expect(written).toMatch(/^ {2}pages: true,$/m)
    // The store id is still the merchant's to set.
    expect(written).toContain('TODO-your-store-id')
    expect(written).toContain('createGatewayProxy')
    expect(written).toContain('GatewayConfig')
    expect(fake.stdout()).toContain('makes Markdown from the HTML')
    expect(written).toContain('the gateway leaves the HTML in place')
    // self-hosted serving, restated in the file the merchant is about to read.
    expect(fake.stdout()).toContain('SDK serves without a Rebilder account or subscription')
  })
})

describe('init: an address the project already serves stays the project’s', () => {
  const init = (framework: string | null, files: Record<string, string>) =>
    runInit({ name: 'init', framework, format: 'pretty', out: null }, createFakeRuntime({ files }).runtime)

  it.each([
    ['next', 'public/llms.txt'],
    ['next', 'app/llms.txt/route.ts'],
    ['next', 'src/app/llms.txt/route.js'],
    ['next', 'pages/llms.txt.tsx'],
    ['node', 'public/llms.txt'],
    ['remix', 'app/routes/llms[.]txt.ts'],
    ['react-router', 'app/routes/llms[.]txt.tsx'],
    ['sveltekit', 'static/llms.txt'],
    ['sveltekit', 'src/routes/llms.txt/+server.ts'],
    ['nuxt', 'server/routes/llms.txt.ts'],
    ['nuxt', 'server/routes/llms.txt.get.ts'],
    ['astro', 'src/pages/llms.txt.ts'],
  ])('the %s scaffold leaves llmsTxt out when the project has %s', async (framework, file) => {
    const scaffold = await init(framework, { [file]: '# Acme\n' })
    // No live `llmsTxt` line: the gateway serves /llms.txt only when it is set.
    expect(scaffold.contents).not.toMatch(/^\s*llmsTxt:/m)
    // The file says why, where the line would have been, and how to add it.
    expect(scaffold.contents).toContain('// No llmsTxt line: this project has its own llms.txt')
    expect(scaffold.contents).toContain(`// (${file}), and it keeps serving.`)
    expect(scaffold.contents).not.toContain('/llms.txt names')
    const notes = scaffold.notes.join('\n')
    expect(notes).toContain(`Your project has its own llms.txt (${file})`)
    expect(notes).toContain('your file keeps serving')
    expect(notes).toContain('add `llmsTxt: true`')
    expect(notes).not.toContain('`llmsTxt: true` serves `/llms.txt`.')
    // Everything else is as it was: answers and MCP are still wired in.
    expect(scaffold.contents).toMatch(/^ {2}ask: createRebilderAsk\(\{ apiKey \}\),$/m)
    expect(scaffold.contents).toMatch(/^ {2}mcp: true,$/m)
    expect(notes).toContain('`mcp: true` forwards `/mcp`')
  })

  it.each([
    ['next', 'app/mcp/route.ts', 'app/mcp/route.ts'],
    ['next', 'app/[transport]/route.ts', 'app/[transport]/route.ts'],
    ['next', 'src/app/mcp/page.tsx', 'src/app/mcp/page.tsx'],
    ['sveltekit', 'src/routes/mcp/+server.ts', 'src/routes/mcp/+server.ts'],
    ['sveltekit', 'src/routes/mcp/+page.svelte', 'src/routes/mcp/+page.svelte'],
    ['nuxt', 'server/routes/mcp.post.ts', 'server/routes/mcp.post.ts'],
    ['astro', 'src/pages/mcp.astro', 'src/pages/mcp.astro'],
    ['react-router', 'app/routes/mcp.tsx', 'app/routes/mcp.tsx'],
    [
      'node',
      'package.json',
      '"@modelcontextprotocol/sdk" in package.json',
      '{"dependencies":{"express":"5.0.0","@modelcontextprotocol/sdk":"1.0.0"}}',
    ],
    [
      'hono',
      'package.json',
      '"@hono/mcp" in package.json',
      '{"dependencies":{"hono":"4.0.0"},"devDependencies":{"@hono/mcp":"0.1.0"}}',
    ],
  ])('the %s scaffold leaves mcp out when the project has %s', async (framework, file, found, body = '') => {
    const scaffold = await init(framework, { [file]: body })
    expect(scaffold.contents).not.toMatch(/^\s*mcp:/m)
    const byPackage = file === 'package.json'
    expect(scaffold.contents).toContain(
      byPackage
        ? '// No mcp line: this project installs an MCP server package'
        : '// No mcp line: this project has something of its own at /mcp',
    )
    expect(scaffold.contents).toContain(
      byPackage ? `// (${found}), and /mcp stays yours.` : `// (${found}), and it keeps serving.`,
    )
    // Nothing in the file or the notes says /mcp answers for this site.
    expect(scaffold.contents).not.toContain('/mcp does the same')
    const notes = scaffold.notes.join('\n')
    expect(notes).not.toContain('at `/mcp` for agents that connect over MCP')
    expect(notes).toContain(
      byPackage
        ? `Your project installs an MCP server package (${found})`
        : `Your project has something of its own at \`/mcp\` (${found})`,
    )
    expect(notes).toContain('add `mcp: true`')
    // /llms.txt is still turned on, and now names the ask address alone.
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.contents).toContain('// /llms.txt names the address.')
    expect(notes).toContain('your site answers questions at `/ask` from its own pages.')
  })

  it.each([
    ['next', 'app/ask/route.ts'],
    ['next', 'src/app/ask/page.tsx'],
    ['next', 'pages/ask/index.js'],
    ['node', 'public/ask/index.html'],
    ['sveltekit', 'src/routes/ask/+server.ts'],
    ['sveltekit', 'src/routes/ask/+page.svelte'],
    ['nuxt', 'server/routes/ask.post.ts'],
    ['nuxt', 'server/routes/ask.get.ts'],
    ['nuxt', 'app/pages/ask.vue'],
    ['astro', 'src/pages/ask/index.astro'],
    ['astro', 'src/pages/ask.ts'],
    ['remix', 'app/routes/ask.tsx'],
    ['react-router', 'app/routes/ask/route.tsx'],
  ])('the %s scaffold keeps the site’s own /ask at %s', async (framework, file) => {
    const files = { [file]: '' }
    const scaffold = await init(framework, files)
    expect(await detectOwnAddresses(createFakeRuntime({ files }).runtime)).toMatchObject({ ask: file })
    // A live askPath or mcp line without a hook would still advertise an address.
    expect(scaffold.contents).not.toMatch(/^\s*(ask|askPath|mcp):/m)
    expect(scaffold.contents).not.toMatch(/^import .*createRebilderAsk/m)
    expect(scaffold.contents).toContain(file)
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.contents).toMatch(/^ {2}pages: true,$/m)
    expect(scaffold.contents).toContain('sink?.emit(event)')
    const notes = scaffold.notes.join(' ')
    expect(notes).toContain(file)
    expect(notes).toContain('askPath')
    expect(notes).not.toMatch(/your site answers questions|tells agents where to ask|forwards .*mcp/)
  })

  it('reports each conflict and leaves all three routes alone on automatic detection', async () => {
    const files = { 'next.config.ts': '', 'app/ask/page.tsx': '', 'app/mcp/route.ts': '', 'public/llms.txt': '' }
    const scaffold = await init(null, files)
    expect(scaffold.contents).not.toMatch(/^\s*(ask|askPath|mcp|llmsTxt):/m)
    for (const file of Object.keys(files).slice(1)) {
      expect(scaffold.notes.join(' ')).toContain(file)
    }
  })

  it('explains how to protect a route that lives in application code', async () => {
    const scaffold = await init('node', {})
    expect(scaffold.notes.join(' ')).toContain('If your site already serves `/ask`')
    expect(scaffold.contents).toContain('askPath')
  })

  it('leaves both out when the project has both, whichever way the framework was chosen', async () => {
    const files = { 'next.config.ts': '', 'public/llms.txt': '# Acme\n', 'app/mcp/route.ts': '' }
    for (const framework of [null, 'next', 'fetch']) {
      const scaffold = await init(framework, files)
      expect(scaffold.contents, String(framework)).not.toMatch(/^\s*(llmsTxt|mcp):/m)
      expect(scaffold.contents).toMatch(/^ {2}ask: createRebilderAsk\(\{ apiKey \}\),$/m)
      expect(scaffold.contents).toMatch(/^ {2}pages: true,$/m)
      // The generated file is still a config that compiles: every line that
      // stands in for a setting is a comment.
      const config = scaffold.contents.slice(
        scaffold.contents.indexOf('export const gatewayConfig'),
        scaffold.contents.indexOf('  onEvent:'),
      )
      for (const line of config.split('\n').filter((entry) => /llmsTxt|mcp/i.test(entry))) {
        expect(line.trimStart().startsWith('//'), line).toBe(true)
      }
    }
  })

  it('prints what it found, so a wrong guess is a line to add', async () => {
    const fake = createFakeRuntime({
      files: { 'next.config.ts': '', 'public/llms.txt': '# Acme\n' },
      env: UTF8,
    })
    await runCli(['init'], fake.runtime)
    expect(fake.stdout()).toContain('Your project has its own llms.txt (public/llms.txt)')
  })

  it('writes both lines for a project with neither, as before', async () => {
    const empty = createFakeRuntime({ files: { 'next.config.ts': '', 'public/robots.txt': '' } })
    expect(await detectOwnAddresses(empty.runtime)).toEqual({ llmsTxt: null, mcp: null })
    const scaffold = await init('next', { 'public/robots.txt': '', 'app/page.tsx': '' })
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.contents).toMatch(/^ {2}mcp: true,$/m)
    expect(scaffold.contents).toContain('/llms.txt names both.')
  })

  it('the shopify scaffold keeps its llms.txt line: the app proxy serves its own subpath', async () => {
    const scaffold = await init('shopify', { 'public/llms.txt': '# App\n', 'app/mcp/route.ts': '' })
    expect(scaffold.contents).toMatch(/^ {2}llmsTxt: true,$/m)
    expect(scaffold.notes.join('\n')).toContain('`/apps/rebilder/llms.txt`')
    expect(scaffold.notes.join('\n')).not.toContain('Your project has')
  })
})

describe('init: pages', () => {
  const scaffoldFor = (framework: string) =>
    runInit({ name: 'init', framework, format: 'pretty', out: null }, createFakeRuntime().runtime)

  it.each(FRAMEWORKS.filter((name) => name !== 'shopify'))(
    'the %s scaffold names the page requirements and verification command',
    async (framework) => {
      const scaffold = await scaffoldFor(framework)
      expect(scaffold.contents).toMatch(/^ {2}pages: true,$/m)
      for (const copy of [scaffold.contents, scaffold.notes.join(' ')]) {
        expect(copy).toContain('a title and at least 80 characters of content')
        expect(copy).toContain('rebilder diff <url>')
        expect(copy).not.toContain('gives every page a Markdown copy')
      }
    },
  )

  it('the shopify scaffold has no pages line: the app proxy does not render the storefront', async () => {
    const scaffold = await scaffoldFor('shopify')
    expect(scaffold.contents).not.toContain('pages:')
    expect(scaffold.notes.join(' ')).not.toContain('pages: true')
  })

  it.each(['node', 'remix', 'nuxt'])('the %s scaffold says when to set the site address', async (framework) => {
    const scaffold = await scaffoldFor(framework)
    expect(scaffold.notes.join(' ')).toContain('pages: { origin: "https://www.example.com" }')
  })

  it('the nuxt scaffold passes a POST to the gateway only when the ask path takes it', async () => {
    const scaffold = await scaffoldFor('nuxt')
    // The gateway's own matcher: the configured askPath, any letter case, a
    // trailing slash, and nothing at all without a live `ask` hook.
    expect(scaffold.contents).toContain(
      "// import { handleRequest, isAskRoute, isMcpRoute, negotiationHeaders } from '@rebilder/gateway/fetch'",
    )
    expect(scaffold.contents).toContain(
      '//     isAskRoute(gatewayConfig, event.method, url) || isMcpRoute(gatewayConfig, event.method, url)',
    )
    expect(scaffold.contents).toContain('//   if (!page && !taken) return')
    expect(scaffold.contents).not.toContain("url.pathname === '/ask'")
  })

  it('the next scaffold needs no site address', async () => {
    const scaffold = await scaffoldFor('next')
    expect(scaffold.notes.join(' ')).not.toContain('origin')
  })
})

describe('badge', () => {
  it('always names its subject — a domain-less badge is misappropriable', () => {
    const snippet = runBadge({ name: 'badge', domain: 'example.com', format: 'pretty', out: null })
    expect(snippet.markdown).toContain('example.com')
    expect(snippet.html).toContain('example.com')
    expect(snippet.svgUrl).toBe('https://rebilder.com/badge/example.com.svg')
    expect(snippet.html).toContain('alt="Agent Readability Score for example.com"')
  })

  it('never puts a score in the query string', () => {
    const snippet = runBadge({ name: 'badge', domain: 'example.com', format: 'pretty', out: null })
    expect(snippet.svgUrl).not.toContain('?')
    expect(snippet.markdown).not.toMatch(/score=|grade=/)
  })

  it('states the opt-in, the neutral fallback, and the 30-day decay', () => {
    const snippet = runBadge({ name: 'badge', domain: 'example.com', format: 'pretty', out: null })
    const notes = snippet.notes.join(' ')
    expect(notes).toContain('verified opted-in')
    expect(notes).toContain('not rated')
    expect(notes).toContain('30 days')
    expect(notes).toContain('never purchasable')
  })
})

describe('the concurrency pool', () => {
  it('preserves input order regardless of completion order', async () => {
    const delays = [30, 1, 15, 2]
    const result = await mapWithConcurrency(delays, 4, async (delay, index) => {
      await new Promise((resolve) => setTimeout(resolve, delay))
      return index
    })
    expect(result).toEqual([0, 1, 2, 3])
  })

  it('never runs more lanes than requested', async () => {
    let inFlight = 0
    let peak = 0
    await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return null
    })
    expect(peak).toBe(2)
  })

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([])
  })
})
