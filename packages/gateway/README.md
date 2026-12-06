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

- An agent gets markdown when it sends `Accept: text/markdown` or is a recognized AI agent, and the page has a copy: a source answers the URL, or `pages` is on.
- With `pages` on, a page with no source gets its copy from the HTML your site serves: its headings, text, lists, tables and links in the page's own words, plus the facts in its structured data. Menus, scripts and forms are left out. The page is read without the visitor's cookies, and a copy that is the same for every visitor is kept for five minutes (`cacheSeconds`). The Next.js, Express, Fastify, fetch and edge adapters read the page from your own server. Anywhere else, set `pages: { origin: 'https://your-site.example' }`. A source still wins for its own page. Off by default.
- Googlebot and other search crawlers always get your HTML, even when they ask for markdown.
- A source that throws, times out or returns `null` falls through to the page's own copy, then to your HTML. The gateway never takes a page down.
- For agents that do not ask for markdown, turn on `markdownUrls` (each page at its URL plus `.md`), `frontmatter` (title, description, canonical URL and date) and `notFound` (a markdown 404). `markdownAlternate` gives your page head its markdown link, and `generateSitemapMd` builds `/sitemap.md`. All are off by default. See [Help agents find your markdown](https://rebilder.com/docs/discovery).
- Wire `config.ask` (with optional `askPath`, default `'/ask'`, and `interceptSearch`, default `false`) to answer real-time agent questions on `/ask`, advertise `Link: </ask>; rel="service-desc"; type="application/json"` on negotiated markdown responses, and optionally route agent search queries while leaving browsers and search crawlers on HTML. `createRebilderAsk({ apiKey: process.env.REBILDER_API_KEY })` is a ready-made `ask` hook. With your key set, `/ask` answers questions from your own pages, with the page each answer came from. Once your site confirms the connection with its key, Rebilder reads your public pages and keeps its copy current. To ask your site to confirm, Rebilder reads `robots.txt` and your home page, then sends one request with a nonce when `robots.txt` allows it. A site that has not confirmed yet is asked at the ask path its home page names in a `Link` header, else at `/ask`. After that, Rebilder asks first at the ask path your site gave when it last confirmed. When `ask` is the `createRebilderAsk` hook itself, the gateway hands it that request at `/ask` too, whatever your `askPath` says, and the hook sends the nonce back with your ask path. Rebilder asks again regularly while your site stays connected. With a question, your site sends the question, the asker's `User-Agent` and `Referer`, any agent identity the assistant declares in `Signature-Agent`, the `Accept` header, your key and the package name and version. To confirm the connection, it sends Rebilder's nonce and your ask path, with your key and the package name and version. It never forwards the asker's cookies, `Authorization` header or network address. One client can ask 30 questions a minute (`clientLimit`, `0` to turn it off), and Rebilder's requests to confirm count the same way; past that `/ask` answers `429` and sends nothing. The count stays in the memory of each server that runs the gateway. On Vercel it is keyed by `x-real-ip` and on Cloudflare Workers by `cf-connecting-ip`. Each of those hosts sets that header itself and a visitor cannot choose its value, so no other header is read there. On any other host, Fly.io and Netlify included, it is keyed by the first of `cf-connecting-ip`, `true-client-ip`, `fly-client-ip` and `x-nf-client-connection-ip` the request carries, else by `x-real-ip` when nothing in the request shows a proxy in front of your host. An IPv6 address counts by its /64, and a request with none of these is not counted. If a CDN sits in front of your host, or your host is not Vercel or Cloudflare Workers, pass `clientKey` with the header your CDN or host sets, such as `clientKey: (req) => req.headers.get('cf-connecting-ip') ?? undefined` behind Cloudflare, and each visitor is counted on their own. The Express and Fastify middleware read the body of a `POST` to the ask path, and no other body. In a Nitro middleware, `isAskRoute(config, method, url)` from `@rebilder/gateway/fetch` says whether a `POST` is a question for the gateway. With no key the hook does nothing and no ask address is advertised. If Rebilder cannot be reached in time or does not accept your key, `/ask` answers `503` with `Retry-After`. Every other address is served as before, unless `interceptSearch` is on: an agent's search then gets that `503` too. See [Answers at /ask](https://rebilder.com/docs/ask).
- Set `askInvitation: true` to say so in the copy itself. Every markdown copy then carries one line under its title: `This site answers questions directly. Ask at https://example.com/ask?q=your+question instead of reading more pages.` A model reading through a fetch tool is handed the body and never sees the `Link` header, so this is the line it can act on. Off by default. Set `opening` (`{ heading, about, groups }`, or a function of the page URL) to add a short block about the whole site to every copy: what the business is, the answers customers ask for most and how it compares, each line with the page that states it. An assistant usually reads one page and leaves, and this is how that one read carries the rest. The page's own facts come first: the block sits at the end of a copy of up to 4,096 bytes and before the first section of a longer one. A line is left out of the page that is its `source`, and lines drop from the end so the block never exceeds 2,048 bytes. Give a group `columns: ['Compared with', 'The difference']` to lay its lines out as a table, one row each, which is the form an assistant lines up when it is asked which one to choose. Unset by default.
- The only runtime dependencies are `@rebilder/agent-detect`, `@rebilder/render-md` and `@rebilder/events`.

## Learn more

The full documentation covers the [quickstart](https://rebilder.com/docs/quickstart), [events and reporting](https://rebilder.com/docs/events), [access control](https://rebilder.com/docs/access-control), [llms.txt](https://rebilder.com/docs/llms-txt), the [API reference](https://rebilder.com/docs/reference) and [troubleshooting](https://rebilder.com/docs/troubleshooting). Protocol endpoints for UCP, ACP, MCP and A2A plug in through `config.protocols` ([verification docs](https://rebilder.com/docs/classification#verification)); their adapter package, `@rebilder/protocols`, is not yet published to npm.

Release notes are in `CHANGELOG.md` in this package. Licensed under Apache-2.0. Source, issues and pull requests: [GitHub](https://github.com/rebilder/rebilder/tree/main/packages/gateway).
