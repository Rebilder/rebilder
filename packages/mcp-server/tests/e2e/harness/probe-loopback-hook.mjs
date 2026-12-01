import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

const targetPortRaw = process.env.REBILDER_E2E_TARGET_PORT
const targetHostsRaw = process.env.REBILDER_E2E_TARGET_HOSTS ?? ''
const targetPort = targetPortRaw ? Number.parseInt(targetPortRaw, 10) : NaN
const allowedHosts = new Set(
  targetHostsRaw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
)

function normalizeHost(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
}

if (Number.isFinite(targetPort) && allowedHosts.size > 0) {
  const originalPromisesLookup = dns.promises.lookup.bind(dns.promises)

  dns.promises.lookup = async (hostname, options) => {
    const clean = normalizeHost(hostname)
    if (allowedHosts.has(clean)) {
      const entry = { address: '93.184.216.34', family: 4 }
      if (typeof options === 'object' && options !== null && options.all) {
        return [entry]
      }
      return entry
    }
    return originalPromisesLookup(hostname, options)
  }

  const originalHttpsRequest = https.request.bind(https)

  const patchedRequest = (input, optionsOrCb, maybeCb) => {
    let reqOpts
    let cb

    if (typeof input === 'string' || input instanceof URL) {
      const url = typeof input === 'string' ? new URL(input) : input
      const opts = typeof optionsOrCb === 'function' || optionsOrCb === undefined ? {} : optionsOrCb
      cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
      reqOpts = {
        ...opts,
        hostname: url.hostname,
        port: url.port === '' ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
      }
    } else {
      reqOpts = input
      cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
    }

    const cleanHost = normalizeHost(reqOpts.hostname ?? reqOpts.host ?? reqOpts.servername)
    const port = Number(reqOpts.port ?? 443)

    if (allowedHosts.has(cleanHost) && port === 443) {
      const headers = { ...(reqOpts.headers ?? {}) }
      if (!headers.host && !headers.Host) {
        headers.host = cleanHost
      }
      return http.request(
        {
          protocol: 'http:',
          hostname: '127.0.0.1',
          port: targetPort,
          path: reqOpts.path ?? '/',
          method: reqOpts.method ?? 'GET',
          headers,
          signal: reqOpts.signal,
        },
        cb,
      )
    }

    if (cleanHost && cleanHost !== '127.0.0.1' && cleanHost !== 'localhost') {
      const fakeReq = new EventEmitter()
      fakeReq.write = () => true
      fakeReq.end = () => {
        queueMicrotask(() => {
          fakeReq.emit('error', new Error(`E2E subprocess blocked unmocked host: ${cleanHost}`))
        })
        return fakeReq
      }
      fakeReq.destroy = () => fakeReq
      return fakeReq
    }

    return originalHttpsRequest(input, optionsOrCb, maybeCb)
  }

  https.request = patchedRequest
  syncBuiltinESMExports()
}
