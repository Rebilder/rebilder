/**
 * tools/install-snippet.ts — the tool that makes this a distribution channel
 * rather than a toy.
 *
 * A scan that ends in a grade is a diagnosis. The conversion moment is the next
 * message, inside the user's own assistant, where they say "so how do I fix it"
 * and get working code for the framework they are actually using (design §5.6).
 *
 * GENERATED LOCALLY, WITH NO NETWORK. Every byte below is a template in this
 * file plus the caller's own arguments. That matters twice over: it works
 * offline and inside a firewall, and it means the snippet cannot be
 * server-controlled — nobody can make this tool emit different code for a
 * particular user, which is a property worth having in something that writes
 * code into other people's repositories.
 *
 * `store_id` is VALIDATED, not escaped. It is interpolated into source code we
 * hand to a person who is likely to paste it without reading every line; a
 * charset gate is the honest control there, and a rejected id is a better
 * outcome than a cleverly quoted one.
 */

import type { JsonObject, JsonValue } from '../json'
import { localFailure, type ToolReturn } from '../result'
import { INSTALL_SNIPPET_INPUT, INSTALL_SNIPPET_OUTPUT } from '../schema'
import {
  defineTool,
  invalidParams,
  isInvalidParams,
  optionalBoolean,
  optionalEnum,
  rejectUnknownKeys,
  requireString,
  type Tool,
} from './types'

export const GATEWAY_PACKAGE = '@rebilder/gateway'
export const EVENTS_PACKAGE = '@rebilder/events'
const ALLOWED_KEYS = ['framework', 'store_id', 'package_manager', 'include_events'] as const
export const FRAMEWORKS = [
  'next',
  'node',
  'edge',
  'shopify',
  'fetch',
  'sveltekit',
  'nuxt',
  'astro',
  'react-router',
  'remix',
  'hono',
  'bun',
  'deno',
  'netlify',
  'vercel',
] as const
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const
const DEFAULT_STORE_ID = 'store_replace_me'
const STORE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

type Framework = (typeof FRAMEWORKS)[number]
type PackageManager = (typeof PACKAGE_MANAGERS)[number]

interface InstallArgs {
  readonly framework: Framework
  readonly packageManager: PackageManager
  readonly storeId: string
  readonly includeEvents: boolean
}

interface SnippetFile {
  readonly path: string
  readonly language: string
  readonly contents: string
}

const INSTALL_VERB: Record<PackageManager, string> = {
  npm: 'npm install',
  pnpm: 'pnpm add',
  yarn: 'yarn add',
  bun: 'bun add',
}

const CONFIG_PATHS: Record<Framework, string> = {
  next: 'lib/gateway-config.ts',
  node: 'lib/gateway-config.ts',
  edge: 'lib/gateway-config.ts',
  shopify: 'lib/gateway-config.ts',
  'fetch': 'lib/gateway-config.ts',
  sveltekit: 'src/lib/gateway-config.ts',
  nuxt: 'server/utils/gateway-config.ts',
  astro: 'src/gateway-config.ts',
  'react-router': 'app/gateway-config.server.ts',
  remix: 'app/gateway-config.server.ts',
  hono: 'src/gateway-config.ts',
  bun: 'lib/gateway-config.ts',
  deno: 'lib/gateway-config.ts',
  netlify: 'lib/gateway-config.ts',
  vercel: 'lib/gateway-config.ts',
}

/** Wiring to the merchant's source of truth. Identical structure for every framework. */
function configFile(framework: Framework, storeId: string, includeEvents: boolean): SnippetFile {
  const path = CONFIG_PATHS[framework]
  const supportsPages = framework !== 'shopify'
  if (includeEvents) {
    return {
      path,
      language: 'typescript',
      contents: `import ${supportsPages ? `{ createRebilderAsk, type GatewayConfig }` : `type { GatewayConfig }`} from '${GATEWAY_PACKAGE}'
import { createHttpEventSink } from '${EVENTS_PACKAGE}'
import { getProduct, getPolicies, getDocument } from './your-catalog' // your code

// Optional Console reporting: set REBILDER_API_KEY from https://rebilder.com/console/install.
// Without REBILDER_API_KEY, nothing is sent.
const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name]
const apiKey = env('REBILDER_API_KEY')
const sink = apiKey ? createHttpEventSink({ url: 'https://api.rebilder.com', apiKey }) : null

// Every value an agent sees is INJECTED from your source of truth. Nothing here
// generates a price, a stock level, or a policy sentence — that is the whole
// contract, and it is why the markdown an agent gets and the HTML a human gets
// can never disagree about substance.
export const gatewayConfig: GatewayConfig = {
  storeId: '${storeId}',${
    supportsPages
      ? `
  // Every page gets a markdown copy made from the page your site already serves.
  pages: true,`
      : ''
  }
  sources: {
    product: (url) => getProduct(url.pathname), // null when the URL is not a PDP
    policies: (url) => getPolicies(url.pathname),
    document: (url) => getDocument(url.pathname), // any non-commerce page
  },${
    supportsPages
      ? `
  ask: createRebilderAsk({ apiKey }),`
      : ''
  }
  onEvent: (event) => sink?.emit(event),
}
`,
    }
  }

  return {
    path,
    language: 'typescript',
    contents: `import ${supportsPages ? `{ createRebilderAsk, type GatewayConfig }` : `type { GatewayConfig }`} from '${GATEWAY_PACKAGE}'
import { getProduct, getPolicies, getDocument } from './your-catalog' // your code

// Every value an agent sees is INJECTED from your source of truth. Nothing here
// generates a price, a stock level, or a policy sentence — that is the whole
// contract, and it is why the markdown an agent gets and the HTML a human gets
// can never disagree about substance.
export const gatewayConfig: GatewayConfig = {
  storeId: '${storeId}',${
    supportsPages
      ? `
  // Every page gets a markdown copy made from the page your site already serves.
  pages: true,`
      : ''
  }
  sources: {
    product: (url) => getProduct(url.pathname), // null when the URL is not a PDP
    policies: (url) => getPolicies(url.pathname),
    document: (url) => getDocument(url.pathname), // any non-commerce page
  },${
    supportsPages
      ? `
  // Answers questions at /ask once REBILDER_API_KEY is set.
  ask: createRebilderAsk({ apiKey: process.env.REBILDER_API_KEY }),`
      : ''
  }
  // Optional: install @rebilder/events (or pass include_events: true) and wire:
  // onEvent: (event) => sink.emit(event),
}
`,
  }
}

const ENTRY_FILES: Record<Framework, SnippetFile> = {
  next: {
    path: 'proxy.ts',
    language: 'typescript',
    contents: `// Next 16: proxy.ts. Next <= 15: rename this file to middleware.ts — the code
// is identical, and the adapter imports nothing from \`next\`.
import { NextResponse } from 'next/server'
import { createGatewayProxy } from '${GATEWAY_PACKAGE}/next'
import { gatewayConfig } from './lib/gateway-config'

// Passing the fallthrough adds Vary: Accept to your HTML responses too, so
// shared caches keep HTML and markdown separate.
export default createGatewayProxy(gatewayConfig, () => NextResponse.next())

// Skip API routes and Next's own static assets so middleware only runs on pages.
export const config = { matcher: ['/((?!api|_next/static|_next/image|favicon.ico).*)'] }
`,
  },
  node: {
    path: 'server.ts',
    language: 'typescript',
    contents: `import express from 'express'
import { createGatewayMiddleware } from '${GATEWAY_PACKAGE}/node'
import { gatewayConfig } from './lib/gateway-config'

const app = express()

// Mount it before your routes. Any failure inside the gateway calls next(),
// so a broken source can never blank a page.
app.use(createGatewayMiddleware(gatewayConfig))

// Fastify: wrap the same middleware in an onRequest hook —
//   const gateway = createGatewayMiddleware(gatewayConfig)
//   fastify.addHook('onRequest', (req, reply, done) => gateway(req.raw, reply.raw, done))
`,
  },
  edge: {
    path: 'worker.ts',
    language: 'typescript',
    contents: `import { createGatewayFetchHandler } from '${GATEWAY_PACKAGE}/edge'
import { gatewayConfig } from './lib/gateway-config'

// Route the worker at your origin (e.g. store.example.com/*). Non-agent
// requests pass straight through to the origin, so browsers and crawlers get
// the canonical HTML exactly as if the worker were not there.
export default { fetch: createGatewayFetchHandler(gatewayConfig) }
`,
  },
  shopify: {
    path: 'app/proxy/route.ts',
    language: 'typescript',
    contents: `import { createShopifyAppProxyHandler } from '${GATEWAY_PACKAGE}/shopify'
import { gatewayConfig } from '../../lib/gateway-config'

// Shopify App Proxy: configure the subpath prefix "apps" and subpath
// "rebilder" in your Partners app, pointing at this route.
//
// The handler verifies Shopify's HMAC signature with a constant-time compare
// and rejects anything older than 90 seconds before it looks at a source, so an
// unsigned or replayed request never reaches your catalog.
export const GET = createShopifyAppProxyHandler(gatewayConfig, {
  sharedSecret: process.env.SHOPIFY_APP_SECRET ?? '',
})
`,
  },
  'fetch': {
    path: 'middleware.ts',
    language: 'typescript',
    contents: `import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './lib/gateway-config'

// Framework-neutral middleware for any host that receives a Request and next().
const gateway = createFetchMiddleware(gatewayConfig)

export function handle(request: Request, next: () => Promise<Response> | Response) {
  return gateway(request, () => next())
}
`,
  },
  sveltekit: {
    path: 'src/hooks.server.ts',
    language: 'typescript',
    contents: `import type { Handle } from '@sveltejs/kit'
import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from '$lib/gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

export const handle: Handle = ({ event, resolve }) => gateway(event.request, () => resolve(event))
`,
  },
  nuxt: {
    path: 'server/middleware/rebilder.ts',
    language: 'typescript',
    contents: `// Nuxt and Nitro; h3 helpers are auto-imported.
import { handleRequest, negotiationHeaders } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from '../utils/gateway-config'

export default defineEventHandler(async (event) => {
  if (event.method !== 'GET' && event.method !== 'HEAD') return
  const served = await handleRequest(toWebRequest(event), gatewayConfig)
  if (served) return served
  for (const [name, value] of negotiationHeaders(gatewayConfig, getRequestURL(event))) {
    appendResponseHeader(event, name, value)
  }
})
`,
  },
  astro: {
    path: 'src/middleware.ts',
    language: 'typescript',
    contents: `import { defineMiddleware } from 'astro:middleware'
import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

export const onRequest = defineMiddleware((context, next) => gateway(context.request, () => next()))
`,
  },
  'react-router': {
    path: 'app/root.tsx',
    language: 'typescript',
    contents: `// React Router 8, or 7.9+ with future.v8_middleware enabled in react-router.config.ts.
import type { Route } from './+types/root'
import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './gateway-config.server'

const gateway = createFetchMiddleware(gatewayConfig)

export const middleware: Route.MiddlewareFunction[] = [({ request }, next) => gateway(request, next)]
`,
  },
  remix: {
    path: 'server.ts',
    language: 'typescript',
    contents: `// Remix v2 with a custom Express server.
import express from 'express'
import { createRequestHandler } from '@remix-run/express'
import { createGatewayMiddleware } from '${GATEWAY_PACKAGE}/node'
import { gatewayConfig } from './app/gateway-config.server'

const app = express()
app.use(createGatewayMiddleware(gatewayConfig)) // before Remix
app.all('*', createRequestHandler({ build: await import('./build/server/index.js') }))
`,
  },
  hono: {
    path: 'src/index.ts',
    language: 'typescript',
    contents: `import { Hono } from 'hono'
import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)
const app = new Hono()

app.use(async (c, next) => {
  let passed = false
  const res = await gateway(c.req.raw, async () => {
    passed = true
    await next()
    return c.res
  })
  if (!passed) return res // markdown, answered before any route ran
  c.res = undefined // clear first, so Hono does not copy the old headers over ours
  c.res = res
})
`,
  },
  bun: {
    path: 'server.ts',
    language: 'typescript',
    contents: `import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './lib/gateway-config'
import { app } from './app' // your existing (request) => Response handler

const gateway = createFetchMiddleware(gatewayConfig)

Bun.serve({ fetch: (request) => gateway(request, () => app(request)) })
`,
  },
  deno: {
    path: 'main.ts',
    language: 'typescript',
    contents: `import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './lib/gateway-config.ts'
import { app } from './app.ts' // your existing (request) => Response handler

const gateway = createFetchMiddleware(gatewayConfig)

Deno.serve((request) => gateway(request, () => app(request)))
`,
  },
  netlify: {
    path: 'netlify/edge-functions/rebilder.ts',
    language: 'typescript',
    contents: `import type { Config, Context } from '@netlify/edge-functions'
import { createFetchMiddleware } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from '../../lib/gateway-config.ts'

const gateway = createFetchMiddleware(gatewayConfig)

export default (request: Request, context: Context) => gateway(request, () => context.next())

export const config: Config = { path: '/*', excludedPath: ['/*.css', '/*.js'] }
`,
  },
  vercel: {
    path: 'middleware.ts',
    language: 'typescript',
    contents: `// Vercel Routing Middleware (outside Next.js). In Next.js, use framework: "next".
import { next } from '@vercel/functions'
import { handleRequest, negotiationHeaders } from '${GATEWAY_PACKAGE}/fetch'
import { gatewayConfig } from './lib/gateway-config'

export default async function middleware(request: Request) {
  const served = await handleRequest(request, gatewayConfig)
  return (
    served ??
    next({ headers: Object.fromEntries(negotiationHeaders(gatewayConfig, new URL(request.url))) })
  )
}
`,
  },
}

const STANDARD_VERIFY: string[] = [
  'curl -sSI -H "Accept: text/markdown" https://YOUR-DOMAIN/your-product-url | grep -i x-rebilder-path',
  'Expect: `x-rebilder-path: markdown` and `vary: accept`.',
  'Then run compare_agent_view on the same URL — the agent side should be markdown and much smaller.',
]

const VERIFY: Record<Framework, string[]> = {
  next: STANDARD_VERIFY,
  node: STANDARD_VERIFY,
  edge: [
    'Deploy the worker to the route, then: curl -sSI -H "Accept: text/markdown" https://YOUR-DOMAIN/your-product-url',
    'Expect: `x-rebilder-path: markdown`. A browser request to the same URL must still return your HTML.',
    'Then run compare_agent_view on the same URL.',
  ],
  shopify: [
    'curl -sS -H "Accept: text/markdown" "https://YOUR-SHOP.myshopify.com/apps/rebilder/products/your-handle"',
    'Expect markdown. An unsigned request straight to your app URL must return 401.',
    'Then run compare_agent_view on the storefront URL.',
  ],
  'fetch': STANDARD_VERIFY,
  sveltekit: STANDARD_VERIFY,
  nuxt: STANDARD_VERIFY,
  astro: STANDARD_VERIFY,
  'react-router': STANDARD_VERIFY,
  remix: STANDARD_VERIFY,
  hono: STANDARD_VERIFY,
  bun: STANDARD_VERIFY,
  deno: STANDARD_VERIFY,
  netlify: STANDARD_VERIFY,
  vercel: STANDARD_VERIFY,
}

const NOTES: string[] = [
  'Humans and search crawlers are untouched: Googlebot always receives your canonical HTML, even if it sends Accept: text/markdown.',
  'Markdown responses carry `Vary: Accept` — the same URL serves two representations and caches must key on the header.',
  'The Apache-2.0 SDK serves without a Rebilder account or subscription. Configure reporting separately via `onEvent` (pass `include_events: true` to scaffold `@rebilder/events`).',
  'Zero external runtime dependencies. The adapters import nothing from next, express, fastify or the Cloudflare runtime.',
  'This snippet was generated locally by the MCP server from a template. No network call was made to produce it, and nothing about your project left this machine.',
]

export const installSnippetTool: Tool = defineTool<InstallArgs>({
  name: 'install_snippet',
  title: 'Generate a Rebilder gateway install snippet',
  description: [
    'Generate ready-to-paste code that puts the Rebilder gateway in front of a site, for Next.js, Express/Fastify, Cloudflare Workers, Shopify App Proxy, SvelteKit, Nuxt, Astro, React Router, Remix, Hono, Bun, Deno, Netlify, Vercel, or any Web Fetch middleware.',
    "The gateway serves AI agents a clean markdown transformation of the same page a browser gets, rendered from the site's own source of truth, and leaves humans and search crawlers untouched.",
    'Generated entirely offline from templates in this server — no network call, and nothing about the project is sent anywhere.',
  ].join(' '),
  inputSchema: INSTALL_SNIPPET_INPUT,
  outputSchema: INSTALL_SNIPPET_OUTPUT,
  annotations: {
    title: 'Generate a Rebilder gateway install snippet',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  parse(args) {
    const unknown = rejectUnknownKeys(args, ALLOWED_KEYS)
    if (unknown !== null) return unknown
    const rawFramework = requireString(args, 'framework')
    if (isInvalidParams(rawFramework)) return rawFramework
    if (!(FRAMEWORKS as readonly string[]).includes(rawFramework)) {
      return invalidParams(`"framework" must be one of: ${FRAMEWORKS.join(', ')}.`)
    }
    const framework = rawFramework as Framework
    const packageManager = optionalEnum(args, 'package_manager', PACKAGE_MANAGERS, 'npm')
    if (isInvalidParams(packageManager)) return packageManager
    const includeEvents = optionalBoolean(args, 'include_events', false)
    if (isInvalidParams(includeEvents)) return includeEvents

    let storeId = DEFAULT_STORE_ID
    if (args['store_id'] !== undefined && args['store_id'] !== null) {
      const raw = requireString(args, 'store_id')
      if (isInvalidParams(raw)) return raw
      storeId = raw
    }
    return { framework, packageManager, storeId, includeEvents }
  },
  run(args): Promise<ToolReturn> {
    if (!STORE_ID_PATTERN.test(args.storeId)) {
      return Promise.resolve(
        localFailure(
          `"${args.storeId}" is not a usable store id. Use 1–64 characters from A–Z, a–z, 0–9, "_" and "-". The value is written verbatim into generated source code, so it is validated rather than escaped.`,
          { ok: false, error: 'invalid-store-id', requested: args.storeId },
        ),
      )
    }

    const packages = args.includeEvents ? `${GATEWAY_PACKAGE} ${EVENTS_PACKAGE}` : GATEWAY_PACKAGE
    const installCommand = `${INSTALL_VERB[args.packageManager]} ${packages}`
    const files: SnippetFile[] = [
      configFile(args.framework, args.storeId, args.includeEvents),
      ENTRY_FILES[args.framework],
    ]
    const verify = VERIFY[args.framework]

    const summary = [
      `Rebilder gateway install for ${args.framework}.`,
      `1. Install:\n\n    ${installCommand}`,
      ...files.map(
        (file, index) =>
          `${index + 2}. ${file.path}\n\n\`\`\`${file.language}\n${file.contents}\`\`\``,
      ),
      `${files.length + 2}. Verify:\n${verify.map((line) => `    ${line}`).join('\n')}`,
      `Notes:\n${NOTES.map((note) => `  - ${note}`).join('\n')}`,
    ].join('\n\n')

    const structured: JsonObject = {
      framework: args.framework,
      packageManager: args.packageManager,
      packageName: GATEWAY_PACKAGE,
      installCommand,
      storeId: args.storeId,
      files: files.map((file): JsonValue => ({ ...file })),
      verify: [...verify],
      notes: [...NOTES],
      generatedOffline: true,
    }

    return Promise.resolve({ origin: 'local', summary, structured })
  },
})
