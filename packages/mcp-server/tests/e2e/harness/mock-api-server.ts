import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { generateSelfSignedCert } from './self-signed-cert'

export interface RecordedMcpApiRequest {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: string
  json<T = unknown>(): T
}

export interface MockApiServerOptions {
  readonly expectedApiKey?: string
}

export interface MockFixItem {
  id: string
  rank: number
  band: string
  title: string
  summary: string
  tierRequired: string
  status: string
  targetUrl: string
  prompt: string
  acceptanceCriteria: string[]
  basis: string
}

export interface MockVerifyResult {
  ok: boolean
  fixId: string
  url: string
  verified: boolean
  checkedAt: string
  checks: Array<{ name: string; passed: boolean; detail: string }>
  indexNow?: { status: string; submittedCount: number }
}

export interface MockApiServer {
  readonly baseUrl: string
  readonly port: number
  readonly caCertPath: string
  readonly requests: RecordedMcpApiRequest[]
  setIndexEntry(domain: string, entry: Record<string, unknown> | null): void
  setFixQueue(fixes: MockFixItem[], meta?: { storeId?: string; domain?: string; plan?: string }): void
  setVerifyHandler(handler: (body: { fixId: string; url?: string }) => MockVerifyResult): void
  clearRequests(): void
  close(): Promise<void>
}

function readStream(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function startMockApiServer(
  options: MockApiServerOptions = {},
): Promise<MockApiServer> {
  const cert = generateSelfSignedCert('127.0.0.1')
  const requests: RecordedMcpApiRequest[] = []
  const indexEntries = new Map<string, Record<string, unknown> | null>([
    [
      'shop.example',
      {
        domain: 'shop.example',
        score: 88,
        band: 'B',
        specVersion: '0.3',
        verifiedAt: '2026-11-30T00:00:00Z',
      },
    ],
  ])

  let fixQueue: MockFixItem[] = []
  let fixMeta = { storeId: 'store_e2e_1', domain: 'shop.example', plan: 'pro' }
  let verifyHandler: (body: { fixId: string; url?: string }) => MockVerifyResult = (body) => ({
    ok: true,
    fixId: body.fixId,
    url: body.url ?? `https://${fixMeta.domain}/`,
    verified: true,
    checkedAt: '2026-11-30T12:00:00Z',
    checks: [{ name: 'reachability', passed: true, detail: '200 OK' }],
    indexNow: { status: 'submitted', submittedCount: 1 },
  })

  function checkBearerAuth(req: IncomingMessage): boolean {
    if (!options.expectedApiKey) return true
    const auth = req.headers.authorization
    return auth === `Bearer ${options.expectedApiKey}`
  }

  const server = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    void readStream(req)
      .then((body) => {
        const method = (req.method ?? 'GET').toUpperCase()
        const url = new URL(req.url ?? '/', 'https://127.0.0.1')
        const query: Record<string, string> = {}
        url.searchParams.forEach((value, key) => {
          query[key] = value
        })

        requests.push({
          method,
          path: url.pathname,
          query,
          headers: { ...req.headers },
          body,
          json<T = unknown>(): T {
            return JSON.parse(body) as T
          },
        })

        res.setHeader('content-type', 'application/json')

        if (method === 'GET' && url.pathname.startsWith('/api/public/index/')) {
          const domain = decodeURIComponent(
            url.pathname.slice('/api/public/index/'.length),
          ).toLowerCase()
          const entry = indexEntries.get(domain)
          if (!entry) {
            res.statusCode = 404
            res.end(JSON.stringify({ ok: false, error: 'not-listed' }))
            return
          }
          res.statusCode = 200
          res.end(JSON.stringify(entry))
          return
        }

        if (method === 'GET' && url.pathname === '/v1/site-fixes') {
          if (!checkBearerAuth(req)) {
            res.statusCode = 401
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
            return
          }
          let filtered = [...fixQueue]
          if (query.band) {
            filtered = filtered.filter((item) => item.band === query.band)
          }
          if (query.limit) {
            const parsed = Number.parseInt(query.limit, 10)
            if (Number.isFinite(parsed) && parsed > 0) {
              filtered = filtered.slice(0, parsed)
            }
          }
          res.statusCode = 200
          res.end(
            JSON.stringify({
              ok: true,
              storeId: fixMeta.storeId,
              domain: fixMeta.domain,
              plan: fixMeta.plan,
              totalCount: filtered.length,
              fixes: filtered,
            }),
          )
          return
        }

        if (method === 'POST' && url.pathname === '/v1/site-fixes/verify') {
          if (!checkBearerAuth(req)) {
            res.statusCode = 401
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
            return
          }
          const payload = JSON.parse(body) as { fixId: string; url?: string }
          res.statusCode = 200
          res.end(JSON.stringify(verifyHandler(payload)))
          return
        }

        res.statusCode = 404
        res.end(JSON.stringify({ ok: false, error: `Unknown mock path: ${method} ${url.pathname}` }))
      })
      .catch((err: unknown) => {
        res.statusCode = 500
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      })
  })

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address() as AddressInfo | null
  if (!address) {
    cert.cleanup()
    throw new Error('Failed to bind ephemeral HTTPS mock API server')
  }

  return {
    baseUrl: `https://127.0.0.1:${address.port}`,
    port: address.port,
    caCertPath: cert.caCertPath,
    requests,
    setIndexEntry(domain: string, entry: Record<string, unknown> | null) {
      indexEntries.set(domain.trim().toLowerCase(), entry)
    },
    setFixQueue(fixes: MockFixItem[], meta?: { storeId?: string; domain?: string; plan?: string }) {
      fixQueue = fixes
      if (meta) {
        fixMeta = { ...fixMeta, ...meta }
      }
    },
    setVerifyHandler(handler: (body: { fixId: string; url?: string }) => MockVerifyResult) {
      verifyHandler = handler
    },
    clearRequests() {
      requests.length = 0
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
      cert.cleanup()
    },
  }
}

export interface MockTargetPage {
  status?: number
  headers?: Record<string, string>
  body?: string
}

export interface MockTargetOrigin {
  readonly port: number
  readonly hosts: readonly string[]
  readonly requests: RecordedMcpApiRequest[]
  setPage(host: string, pathname: string, page: MockTargetPage): void
  clear(): void
  close(): Promise<void>
}

export async function startMockTargetOrigin(
  hosts: readonly string[] = ['shop.example'],
): Promise<MockTargetOrigin> {
  const registeredHosts = new Set(hosts.map((h) => h.trim().toLowerCase()))
  const pages = new Map<string, MockTargetPage>()
  const requests: RecordedMcpApiRequest[] = []

  const server = http.createServer((req, res) => {
    void readStream(req)
      .then((body) => {
        const rawHost = typeof req.headers.host === 'string' ? req.headers.host : ''
        const host = rawHost.split(':')[0]?.toLowerCase() ?? ''
        const url = new URL(req.url ?? '/', 'http://target.local')
        const query: Record<string, string> = {}
        url.searchParams.forEach((v, k) => {
          query[k] = v
        })

        requests.push({
          method: (req.method ?? 'GET').toUpperCase(),
          path: url.pathname,
          query,
          headers: { ...req.headers },
          body,
          json<T = unknown>(): T {
            return JSON.parse(body) as T
          },
        })

        const page = pages.get(`${host}${url.pathname}`)
        if (!page) {
          res.statusCode = 404
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end(`Not found: ${host}${url.pathname}`)
          return
        }

        res.statusCode = page.status ?? 200
        for (const [k, v] of Object.entries(page.headers ?? {})) {
          res.setHeader(k, v)
        }
        res.end(page.body ?? '')
      })
      .catch((err: unknown) => {
        res.statusCode = 500
        res.end(String(err))
      })
  })

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address() as AddressInfo | null
  if (!address) {
    throw new Error('Failed to bind ephemeral HTTP target origin server')
  }

  return {
    port: address.port,
    get hosts() {
      return [...registeredHosts]
    },
    requests,
    setPage(host: string, pathname: string, page: MockTargetPage) {
      const cleanHost = host.trim().toLowerCase()
      registeredHosts.add(cleanHost)
      const normalized = pathname.startsWith('/') ? pathname : `/${pathname}`
      pages.set(`${cleanHost}${normalized}`, page)
    },
    clear() {
      pages.clear()
      requests.length = 0
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}
