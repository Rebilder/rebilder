/**
 * Cloudflare route for an existing origin. Each domain has its own Worker.
 * No example content, visitor cookies or API keys go into a page copy.
 */
import { createHttpEventSink, createRebilderAsk, type GatewayConfig } from '@rebilder/gateway'
import { createGatewayFetchHandler } from '@rebilder/gateway/edge'

export interface Env {
  REBILDER_DOMAIN?: string
  REBILDER_API_KEY?: string
  REBILDER_ASK_PATH?: string
  REBILDER_MCP?: string
  REBILDER_STORE_ID?: string
  REBILDER_REPORT_VISITS?: string
}

interface Context {
  waitUntil(promise: Promise<unknown>): void
}

// The question limiter belongs to a site, not a single request. Do not keep
// a Request or its execution context across calls. Rotate with the binding.
let connector:
  { domain: string; key: string; ask: ReturnType<typeof createRebilderAsk> } | undefined
function questionHook(domain: string, key: string) {
  if (connector?.domain !== domain || connector.key !== key) {
    connector = {
      domain,
      key,
      ask: createRebilderAsk({
        apiKey: key,
        clientKey: (req) => req.headers.get('cf-connecting-ip') ?? undefined,
      }),
    }
  }
  return connector.ask
}

function publicPage(url: URL) {
  // Only marketing parameters on an ordinary page. Forward private addresses,
  // signed links and actions directly to the original site.
  for (const name of url.searchParams.keys()) {
    if (!/^utm_(?:source|medium|campaign|term|content)$/i.test(name)) return false
  }
  let path
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    return false
  }
  return (
    !/%|\\/.test(path) &&
    !/(?:^|\/)(?:admin|api|account|my-account|orders?|login|logout|sign-in|sign-out|auth|cart|checkout|payments?|password|preview|wp-admin|wp-login\.php|wp-json)(?:\/|$)/i.test(
      path,
    )
  )
}

export default {
  async fetch(req: Request, env: Env, ctx: Context): Promise<Response> {
    const url = new URL(req.url)
    const host = env.REBILDER_DOMAIN?.trim().toLowerCase()
    const local = !host && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    // The key can answer only on the exact HTTPS hostname the owner named.
    if (!local && (!host || url.protocol !== 'https:' || host !== url.hostname || url.port)) {
      if (url.hostname.endsWith('.workers.dev'))
        return new Response('Use the configured site address.', { status: 404 })
      return fetch(req)
    }
    const key = !local && env.REBILDER_API_KEY?.trim()
    const path = env.REBILDER_ASK_PATH?.trim() || '/ask'
    const connected = key && (path === '/ask' || path === '/ask-this-site')
    const questionRoute = connected && url.pathname === path
    const mcp = Boolean(connected && env.REBILDER_MCP === 'true')
    // Reserve this address only after a site owner has chosen it. Existing
    // MCP servers, signed URLs and unrelated HTTP methods stay at the origin.
    const mcpPath = url.pathname === '/mcp' || url.pathname === '/mcp/'
    if (mcpPath && (!mcp || url.search || !['GET', 'POST', 'DELETE'].includes(req.method))) {
      return fetch(req)
    }
    if (
      !mcpPath &&
      !questionRoute &&
      ((req.method !== 'GET' && req.method !== 'HEAD') ||
        !publicPage(url) ||
        req.headers.has('authorization') ||
        url.pathname === '/ask' ||
        url.pathname === '/ask-this-site')
    )
      return fetch(req)

    const storeId = env.REBILDER_STORE_ID?.trim()
    const config: GatewayConfig = {
      storeId: storeId || url.hostname,
      pages: {
        cacheSeconds: 0,
        include: (page) =>
          publicPage(page) && page.pathname !== '/ask' && page.pathname !== '/ask-this-site',
      },
      ...(connected
        ? {
            ask: questionHook(url.hostname, key),
            askPath: path,
            mcp,
            llmsTxt: true,
          }
        : {}),
    }

    // Optional agent reporting is separate from answering questions. This
    // closure lives only for this fetch and cannot capture the next request.
    if (key && storeId && env.REBILDER_REPORT_VISITS === 'true') {
      config.onEvent = (event) => {
        const sink = createHttpEventSink({
          url: 'https://api.rebilder.com',
          apiKey: key,
          agentsOnly: true,
          maxBatch: 1,
          waitUntil: (promise) => ctx.waitUntil(promise),
          onError: () => {},
        })
        sink.emit(event)
      }
    }

    return createGatewayFetchHandler(config)(req)
  },
}
