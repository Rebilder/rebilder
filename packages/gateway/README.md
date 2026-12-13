# @rebilder/gateway

Serve a clean markdown version of your pages to AI agents that ask for one. Browsers, search crawlers and everyone else keep getting your HTML at the same URL. Turn on `pages` and every page gets a copy made from the page your site already serves, in its own words. Connect your own product, service and policy data where a copy should say more. The gateway never invents a value. It is free to self-host under Apache-2.0, with no Rebilder account.

## Install

```sh
npm install @rebilder/gateway
```

It runs on Node.js 22 or later and on any runtime with web-standard `Request` and `Response`, including Cloudflare Workers, Deno and Bun.

## Configure

This config serves every page. `pages: true` copies each one from the HTML your site already serves, and the source adds facts to one of them:

```ts
// gateway-config.ts
import type { DocumentSource, GatewayConfig } from '@rebilder/gateway'

// Your source of truth. Here it is a Map; in your app it is your CMS, database or catalog.
const pages = new Map<string, DocumentSource>([
  [
    '/services/bike-fitting',
    {
      url: 'https://example.com/services/bike-fitting',
      title: 'Bike fitting',
      summary: 'A 90-minute fit on your own bike, with a written report.',
      facts: [
        { label: 'Price', value: { type: 'money', value: { amount: 18000, currency: 'GBP' } } },
        { label: 'Booking required', value: { type: 'boolean', value: true } },
      ],
    },
  ],
])

export const gatewayConfig: GatewayConfig = {
  storeId: 'my-site',
  pages: true, // every page gets a copy made from the page your site already serves
  sources: {
    // Return facts for a page that should say more, or null to use the page's own copy.
    document: (url) => pages.get(url.pathname) ?? null,
  },
}
```

Sources are optional with `pages` on. There are five kinds: `product`, `policies` and `catalog` for stores, and `document` and `collection` for every other page. See [Automatic pages](https://rebilder.com/docs/pages) and [Sources](https://rebilder.com/docs/sources).

## Mount it

Next.js ([guide](https://rebilder.com/docs/adapters/nextjs)):

```ts
// proxy.ts on Next 16, middleware.ts on Next 15 and earlier
import { NextResponse } from 'next/server'
import { createGatewayProxy } from '@rebilder/gateway/next'
import { gatewayConfig } from './gateway-config'

export default createGatewayProxy(gatewayConfig, () => NextResponse.next())
```

Express ([guide, with Fastify](https://rebilder.com/docs/adapters/node)):

```ts
import express from 'express'
import { createGatewayMiddleware } from '@rebilder/gateway/node'
import { gatewayConfig } from './gateway-config'   // same GatewayConfig as every adapter

const app = express()
app.use(createGatewayMiddleware(gatewayConfig))    // before your routes
// ... your existing routes serve HTML exactly as before
```

Cloudflare Workers ([guide](https://rebilder.com/docs/adapters/cloudflare)):

```ts
// worker.ts: deploy on a route in front of your site, e.g. example.com/*
import { createGatewayFetchHandler } from '@rebilder/gateway/edge'
import { gatewayConfig } from './gateway-config'

export default { fetch: createGatewayFetchHandler(gatewayConfig) }
```

SvelteKit, Astro, Nuxt, React Router, Remix, Hono and other fetch-based frameworks ([guide](https://rebilder.com/docs/adapters/frameworks)):

```ts
// src/hooks.server.ts in SvelteKit. Astro, React Router, Hono and Netlify mount it the same way.
import type { Handle } from '@sveltejs/kit'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

export const handle: Handle = ({ event, resolve }) => gateway(event.request, () => resolve(event))
```

Bun, Deno, Netlify Edge Functions and Vercel have [runtime recipes](https://rebilder.com/docs/adapters/runtimes). Shopify stores use the [app proxy adapter](https://rebilder.com/docs/adapters/shopify).

## Check it

```sh
curl -H "Accept: text/markdown" https://your-site.example/services/bike-fitting
curl -I https://your-site.example/services/bike-fitting
```

The first returns markdown with your facts at the top. The second returns your HTML with `Vary: Accept`, so shared caches keep the two apart. Then run `npx rebilder check <url>` to score the page.

Next.js App Router pages are the exception. Next replaces the page's `Vary` header after the proxy runs, so their HTML arrives without `Accept`. If a CDN or reverse proxy caches your pages, add `Accept` to its cache key. On Vercel the proxy runs before the cache, so agents still get markdown. [Details](https://rebilder.com/docs/adapters/nextjs#cache-headers).

## How it behaves

- **Page copies.** Recognized assistants and requests for `Accept: text/markdown` can get a copy when a source matches or `pages` is on. The same body is served as `text/markdown` when requested by name and `text/plain` for readers that only accept plain text. Both carry `X-Rebilder-Path: markdown`. Search crawlers such as Googlebot get HTML. If a source fails, times out or returns `null`, the gateway tries the page copy and then your HTML.
- **What the copy keeps.** With `pages: true` the gateway reads public HTML without visitor cookies and caches shared copies for five minutes (`cacheSeconds`). It keeps headings, text, lists, tables, links and structured facts. It strips scripts, forms and menus, keeping up to four public navigation links when the label and same-origin path both identify a booking, quote, contact or browsing page or a public guide. Guides cover documentation, API references, release notes, research and specifications, as well as visits, accessibility, volunteering, admissions, library cards and help. For example, “Documentation” pointing to `/docs` or “API reference” pointing to `/docs/api-reference` appears under Actions. Set `pages.origin` to your content server if the adapter cannot read the page directly.
- **Questions.** Set `ask: createRebilderAsk({ apiKey: process.env.REBILDER_API_KEY })`. After your site confirms the connection, share `https://example.com/ask?q=What+do+you+offer%3F&format=md` with your domain in a web-enabled chat. It can read the answer and sources without setting headers. Omit `format` for normal content negotiation. With no key, the hook stays off. An unavailable service or refused key returns `503` and `Retry-After` on the ask route. This also applies to agent searches if you enable `interceptSearch`.
- **Question links.** A visitor opening `/ask` gets a form. Use `/ask?q=What+do+you+offer%3F&format=html` to link to an answer with sources. `createRebilderAsk` renders the result locally. A customer can review a time or ask the business for a change. Keep private details out of the address. POST, explicit Markdown and JSON keep their formats. A GET that only accepts HTML without navigating still gets data. A custom handler can check `wantsAskDocument(request)` and return `askDocumentResponse(host, reply)` with its own hostname and public NLWeb reply. It returns `null` for an unrecognized reply. Omit `reply` for a blank form.
- **Connection and privacy.** Rebilder checks `robots.txt` and, where permitted, your homepage. Your connector answers a challenge with your key, a nonce and your ask path. Rebilder asks again regularly while your site stays connected. Each question sends the query, optional format, `Accept`, `User-Agent`, `Referer`, `Signature-Agent`, package version and your server key. Visitor cookies, credentials and network addresses stay out. The in-memory limit defaults to 30 requests per minute per client per server, including confirmations. Behind a proxy, configure `clientKey` with a header your host controls. See [Answers at /ask](https://rebilder.com/docs/ask).
- **Discovery.** The connector advertises `/ask` with a `service-desc` link and a question in each Markdown copy. Use `askInvitation: false` to remove the invitation. Set `publicOrigin` to your public HTTPS address and `mountPath` for a subpath. Add `llmsTxt: true` for `/llms.txt` or `markdownUrls: true` for `.md` addresses. The Next proxy and Node middleware serve `/llms.txt` before your routes. Fetch and edge prefer a valid file from your site. A site can also serve `/mcp` with `mcp: true` and a key. See [Help agents find your Markdown](https://rebilder.com/docs/discovery).
- **What a visitor sees.** Your HTML stays yours. To add a visible question link use the `address` from `askThisSite(gatewayConfig, pageUrl)` as the destination of an ordinary link such as “Ask us a question”. For structured data use `businessJsonLd({ name, url, hours, services })` and `jsonLdScript(block)`. For a short introduction in Markdown, set `opening` with a heading, a description in `about` and groups of facts linked to their sources. Set `placement: 'after-summary'` to put timely links near the top. The block is capped at 2,048 bytes.
- The only runtime dependencies are `@rebilder/agent-detect`, `@rebilder/render-md` and `@rebilder/events`.

## Learn more

The full documentation covers the [quickstart](https://rebilder.com/docs/quickstart), [events and reporting](https://rebilder.com/docs/events), [access control](https://rebilder.com/docs/access-control), [llms.txt](https://rebilder.com/docs/llms-txt), the [API reference](https://rebilder.com/docs/reference) and [troubleshooting](https://rebilder.com/docs/troubleshooting). Protocol endpoints for UCP, ACP, MCP and A2A plug in through `config.protocols` ([verification docs](https://rebilder.com/docs/classification#verification)); their adapter package, `@rebilder/protocols`, is not yet published to npm.

Release notes are in `CHANGELOG.md` in this package. Licensed under Apache-2.0. Source, issues and pull requests: [GitHub](https://github.com/rebilder/rebilder/tree/main/packages/gateway).
