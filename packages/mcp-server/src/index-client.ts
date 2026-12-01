/**
 * index-client.ts — the Rebilder API client, and the only file in `src/` allowed
 * to reference `fetch` (see `eslint.config.mjs`).
 *
 * By default (no `REBILDER_API_KEY` set), the only call this module makes to
 * Rebilder is a READ of our public index: `GET /api/public/index/<domain>`.
 * It sends no scan, no URL the user asked about, no page content, no hostname
 * other than the domain the caller explicitly asked to look up, and no
 * identifier of any kind — and it NEVER attaches `Authorization` even when an
 * API key is configured.
 *
 * When `REBILDER_API_KEY` is explicitly configured, `listSiteFixes` and
 * `verifyFix` send Bearer-authenticated requests to `/v1/site-fixes` and
 * `/v1/site-fixes/verify` on `REBILDER_API_URL`. When `REBILDER_API_KEY` is
 * unset, both methods return `{ kind: 'unauthenticated' }` without touching
 * the network.
 */

import { isJsonObject, parseJson, type JsonObject, type JsonValue } from './json'
import { CLIENT_USER_AGENT } from './version'

export const DEFAULT_INDEX_BASE_URL = 'https://rebilder.com'
export const INDEX_BASE_URL_ENV = 'REBILDER_API_URL'
export const API_KEY_ENV = 'REBILDER_API_KEY'
export const DEFAULT_INDEX_TIMEOUT_MS = 5_000
export const DEFAULT_VERIFY_TIMEOUT_MS = 15_000

const CONTROL_CHARS_RE = /[\r\n\u0000-\u001F\u007F]/

/** Structural: the subset of `fetch` used here, so tests need no globals. */
export type FetchLike = (
  url: string,
  init: {
    method: 'GET' | 'POST'
    headers: Record<string, string>
    body?: string
    signal: AbortSignal
    redirect: 'error'
  },
) => Promise<{ status: number; text(): Promise<string> }>

export type IndexLookup =
  | { kind: 'found'; url: string; entry: JsonObject }
  | { kind: 'not-listed'; url: string }
  | { kind: 'failed'; url: string; detail: string }

export interface ListSiteFixesParams {
  readonly limit?: number
  readonly band?: string
  readonly platform?: string
}

export interface SiteFixItem {
  readonly fixId: string
  readonly rank: number
  readonly band: string
  readonly title: string
  readonly summary: string
  readonly tierRequired: string
  readonly status: string
  readonly targetUrl: string | null
  readonly prompt: string | null
  readonly acceptanceCriteria: readonly string[]
  readonly basis: string
}

export interface SiteFixesResponse {
  readonly storeId: string
  readonly domain: string
  readonly plan: string
  readonly totalCount: number
  readonly fixes: readonly SiteFixItem[]
}

export type ApiFailureCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'bad-request'
  | 'client-error'
  | 'server-error'
  | 'network-error'
  | 'invalid-response'

export type SiteFixesResult =
  | { readonly kind: 'ok'; readonly url: string; readonly data: SiteFixesResponse }
  | { readonly kind: 'unauthenticated' }
  | {
      readonly kind: 'failed'
      readonly url: string
      readonly status: number | null
      readonly code: ApiFailureCode
      readonly detail: string
    }

export interface VerifyFixParams {
  readonly fixId: string
  readonly url?: string
}

export interface VerifyFixCheck {
  readonly name: string
  readonly passed: boolean
  readonly detail: string
}

export interface VerifyFixIndexNow {
  readonly status: string
  readonly submittedCount: number
}

export interface VerifyFixResponse {
  readonly fixId: string
  readonly url: string
  readonly verified: boolean
  readonly checkedAt: string
  readonly checks: readonly VerifyFixCheck[]
  readonly indexNow?: VerifyFixIndexNow
}

export type VerifyFixResult =
  | { readonly kind: 'ok'; readonly url: string; readonly data: VerifyFixResponse }
  | { readonly kind: 'unauthenticated' }
  | {
      readonly kind: 'failed'
      readonly url: string
      readonly status: number | null
      readonly code: ApiFailureCode
      readonly detail: string
    }

export interface IndexClient {
  readonly baseUrl: string
  readonly hasApiKey: boolean
  lookup(domain: string): Promise<IndexLookup>
  listSiteFixes(params?: ListSiteFixesParams): Promise<SiteFixesResult>
  verifyFix(params: VerifyFixParams): Promise<VerifyFixResult>
}

/**
 * A registrable domain and nothing else: labels of 1–63 chars from
 * `[a-z0-9-]` (punycode included, which is how internationalised domains
 * arrive), at least two labels, 253 chars total, no leading/trailing hyphen, and
 * a TLD that is not all digits — the last clause is what rejects an IPv4 literal
 * without a second parser.
 */
export function isValidDomain(value: string): boolean {
  const domain = value.trim().toLowerCase().replace(/\.$/, '')
  if (domain.length === 0 || domain.length > 253) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false
    // Written as three linear checks rather than one anchored pattern with a
    // nested quantifier: same rule, and no backtracking to reason about on a
    // string that arrives from a tool argument.
    if (!/^[a-z0-9-]+$/.test(label)) return false
    if (label.startsWith('-') || label.endsWith('-')) return false
  }
  const tld = labels[labels.length - 1] ?? ''
  return !/^[0-9]+$/.test(tld)
}

export function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '')
}

/**
 * Resolves the API base. `REBILDER_API_URL` exists for our own staging and is
 * held to the same rules as anything else that decides where bytes go: https
 * only, no credentials in the URL, no query, no fragment. Anything else falls
 * back to production rather than being honoured quietly.
 */
export function resolveIndexBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_INDEX_BASE_URL
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return DEFAULT_INDEX_BASE_URL
  }
  if (parsed.protocol !== 'https:') return DEFAULT_INDEX_BASE_URL
  if (parsed.username !== '' || parsed.password !== '') return DEFAULT_INDEX_BASE_URL
  if (parsed.search !== '' || parsed.hash !== '') return DEFAULT_INDEX_BASE_URL
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
}

export function resolveApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || CONTROL_CHARS_RE.test(trimmed)) return undefined
  return trimmed
}

export function indexEntryUrl(baseUrl: string, domain: string): string {
  return `${baseUrl}/api/public/index/${encodeURIComponent(normalizeDomain(domain))}`
}

export function siteFixesUrl(baseUrl: string, params: ListSiteFixesParams = {}): string {
  const search = new URLSearchParams()
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  if (params.band !== undefined) search.set('band', params.band)
  if (params.platform !== undefined) search.set('platform', params.platform)
  const qs = search.toString()
  return qs === '' ? `${baseUrl}/v1/site-fixes` : `${baseUrl}/v1/site-fixes?${qs}`
}

export function verifyFixUrl(baseUrl: string): string {
  return `${baseUrl}/v1/site-fixes/verify`
}

export interface IndexClientOptions {
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly timeoutMs?: number
  readonly verifyTimeoutMs?: number
  /** Injected in tests. Defaults to the platform `fetch`. */
  readonly fetchImpl?: FetchLike
}

function scrubSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret === '') return text
  return text.split(secret).join('[REDACTED]')
}

function failureCodeForStatus(status: number): ApiFailureCode {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not-found'
  if (status === 400 || status === 422) return 'bad-request'
  if (status >= 500) return 'server-error'
  return 'client-error'
}

function extractErrorDetail(body: string, status: number, secret: string | undefined): string {
  const parsed = parseJson(body)
  if (parsed.ok && isJsonObject(parsed.value)) {
    const message = parsed.value['message']
    const error = parsed.value['error']
    const picked =
      typeof message === 'string' && message.trim() !== ''
        ? message.trim()
        : typeof error === 'string' && error.trim() !== ''
          ? error.trim()
          : null
    if (picked !== null) return scrubSecret(picked, secret)
  }
  return `Rebilder API answered HTTP ${status}`
}

function normalizeFixItem(raw: JsonValue, index: number): SiteFixItem | null {
  if (!isJsonObject(raw)) return null
  const rawFixId = raw['fixId']
  const rawId = raw['id']
  const fixId =
    typeof rawFixId === 'string' && rawFixId.trim() !== ''
      ? rawFixId.trim()
      : typeof rawId === 'string' && rawId.trim() !== ''
        ? rawId.trim()
        : null
  if (fixId === null) return null

  const rawRank = raw['rank']
  const rank =
    typeof rawRank === 'number' && Number.isFinite(rawRank) ? Math.trunc(rawRank) : index + 1

  const rawTargetUrl = raw['targetUrl']
  const targetUrl =
    typeof rawTargetUrl === 'string' && rawTargetUrl.trim() !== '' ? rawTargetUrl : null

  const rawPrompt = raw['prompt']
  const prompt = typeof rawPrompt === 'string' ? rawPrompt : null

  const rawCriteria = raw['acceptanceCriteria']
  const acceptanceCriteria = Array.isArray(rawCriteria)
    ? rawCriteria.filter((entry): entry is string => typeof entry === 'string')
    : []

  return {
    fixId,
    rank,
    band: typeof raw['band'] === 'string' ? raw['band'] : 'unmeasured',
    title: typeof raw['title'] === 'string' ? raw['title'] : fixId,
    summary: typeof raw['summary'] === 'string' ? raw['summary'] : '',
    tierRequired: typeof raw['tierRequired'] === 'string' ? raw['tierRequired'] : 'free',
    status: typeof raw['status'] === 'string' ? raw['status'] : 'open',
    targetUrl,
    prompt,
    acceptanceCriteria,
    basis: typeof raw['basis'] === 'string' ? raw['basis'] : 'measured',
  }
}

function normalizeVerifyCheck(raw: JsonValue): VerifyFixCheck | null {
  if (!isJsonObject(raw)) return null
  const name = raw['name']
  const passed = raw['passed']
  const detail = raw['detail']
  if (typeof name !== 'string' || typeof passed !== 'boolean' || typeof detail !== 'string') {
    return null
  }
  return { name, passed, detail }
}

export function createIndexClient(options: IndexClientOptions = {}): IndexClient {
  const baseUrl = resolveIndexBaseUrl(options.baseUrl)
  const apiKey = resolveApiKey(options.apiKey)
  const timeoutMs = options.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS
  const doFetch: FetchLike = options.fetchImpl ?? (fetch as unknown as FetchLike)

  return {
    baseUrl,
    hasApiKey: apiKey !== undefined,
    async lookup(domain: string): Promise<IndexLookup> {
      const url = indexEntryUrl(baseUrl, domain)
      let response: { status: number; text(): Promise<string> }
      try {
        response = await doFetch(url, {
          method: 'GET',
          headers: { accept: 'application/json', 'user-agent': CLIENT_USER_AGENT },
          signal: AbortSignal.timeout(timeoutMs),
          // A redirect off our own origin would be a request we did not intend
          // to make; there is nothing to follow here.
          redirect: 'error',
        })
      } catch (error) {
        return {
          kind: 'failed',
          url,
          detail: error instanceof Error ? error.message : String(error),
        }
      }

      if (response.status === 404) return { kind: 'not-listed', url }
      if (response.status !== 200) {
        return { kind: 'failed', url, detail: `the index API answered ${response.status}` }
      }

      let body: string
      try {
        body = await response.text()
      } catch (error) {
        return {
          kind: 'failed',
          url,
          detail: error instanceof Error ? error.message : String(error),
        }
      }

      const parsed = parseJson(body)
      if (!parsed.ok) return { kind: 'failed', url, detail: 'the index API returned invalid JSON' }
      const value: JsonValue = parsed.value
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { kind: 'failed', url, detail: 'the index API returned a non-object' }
      }
      return { kind: 'found', url, entry: value }
    },

    async listSiteFixes(params: ListSiteFixesParams = {}): Promise<SiteFixesResult> {
      if (!apiKey) return { kind: 'unauthenticated' }
      const url = siteFixesUrl(baseUrl, params)
      let response: { status: number; text(): Promise<string> }
      try {
        response = await doFetch(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${apiKey}`,
            'user-agent': CLIENT_USER_AGENT,
          },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          kind: 'failed',
          url,
          status: null,
          code: 'network-error',
          detail: scrubSecret(message, apiKey),
        }
      }

      let body: string
      try {
        body = await response.text()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'network-error',
          detail: scrubSecret(message, apiKey),
        }
      }

      if (response.status !== 200) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: failureCodeForStatus(response.status),
          detail: extractErrorDetail(body, response.status, apiKey),
        }
      }

      const parsed = parseJson(body)
      if (!parsed.ok || !isJsonObject(parsed.value)) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: 'Rebilder API returned invalid JSON for site fixes.',
        }
      }

      const value = parsed.value
      if (value['ok'] === false) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: extractErrorDetail(body, response.status, apiKey),
        }
      }

      const rawFixes = value['fixes']
      if (!Array.isArray(rawFixes)) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: 'Rebilder API response is missing a fixes array.',
        }
      }

      const fixes: SiteFixItem[] = []
      for (let i = 0; i < rawFixes.length; i++) {
        const normalized = normalizeFixItem(rawFixes[i] ?? null, i)
        if (normalized === null) {
          return {
            kind: 'failed',
            url,
            status: response.status,
            code: 'invalid-response',
            detail: 'Rebilder API returned a malformed fix item.',
          }
        }
        fixes.push(normalized)
      }

      const rawTotal = value['totalCount']
      const totalCount =
        typeof rawTotal === 'number' && Number.isFinite(rawTotal)
          ? Math.trunc(rawTotal)
          : fixes.length

      return {
        kind: 'ok',
        url,
        data: {
          storeId: typeof value['storeId'] === 'string' ? value['storeId'] : '',
          domain: typeof value['domain'] === 'string' ? value['domain'] : '',
          plan: typeof value['plan'] === 'string' ? value['plan'] : 'free',
          totalCount,
          fixes,
        },
      }
    },

    async verifyFix(params: VerifyFixParams): Promise<VerifyFixResult> {
      if (!apiKey) return { kind: 'unauthenticated' }
      const url = verifyFixUrl(baseUrl)
      const payload: { fixId: string; url?: string } =
        params.url !== undefined ? { fixId: params.fixId, url: params.url } : { fixId: params.fixId }

      let response: { status: number; text(): Promise<string> }
      try {
        response = await doFetch(url, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            'user-agent': CLIENT_USER_AGENT,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(verifyTimeoutMs),
          redirect: 'error',
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          kind: 'failed',
          url,
          status: null,
          code: 'network-error',
          detail: scrubSecret(message, apiKey),
        }
      }

      let body: string
      try {
        body = await response.text()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'network-error',
          detail: scrubSecret(message, apiKey),
        }
      }

      if (response.status !== 200) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: failureCodeForStatus(response.status),
          detail: extractErrorDetail(body, response.status, apiKey),
        }
      }

      const parsed = parseJson(body)
      if (!parsed.ok || !isJsonObject(parsed.value)) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: 'Rebilder API returned invalid JSON for fix verification.',
        }
      }

      const value = parsed.value
      if (value['ok'] === false) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: extractErrorDetail(body, response.status, apiKey),
        }
      }

      const verified = value['verified']
      const rawChecks = value['checks']
      if (typeof verified !== 'boolean' || !Array.isArray(rawChecks)) {
        return {
          kind: 'failed',
          url,
          status: response.status,
          code: 'invalid-response',
          detail: 'Rebilder API verification response is missing verified or checks.',
        }
      }

      const checks: VerifyFixCheck[] = []
      for (const entry of rawChecks) {
        const check = normalizeVerifyCheck(entry)
        if (check === null) {
          return {
            kind: 'failed',
            url,
            status: response.status,
            code: 'invalid-response',
            detail: 'Rebilder API returned a malformed verification check.',
          }
        }
        checks.push(check)
      }

      const rawIndexNow = value['indexNow']
      let indexNow: VerifyFixIndexNow | undefined
      if (
        isJsonObject(rawIndexNow) &&
        typeof rawIndexNow['status'] === 'string' &&
        typeof rawIndexNow['submittedCount'] === 'number' &&
        Number.isFinite(rawIndexNow['submittedCount'])
      ) {
        indexNow = {
          status: rawIndexNow['status'],
          submittedCount: Math.trunc(rawIndexNow['submittedCount']),
        }
      }

      const verifiedUrl =
        typeof value['url'] === 'string' && value['url'].trim() !== ''
          ? value['url']
          : (params.url ?? baseUrl)

      return {
        kind: 'ok',
        url,
        data: {
          fixId: typeof value['fixId'] === 'string' ? value['fixId'] : params.fixId,
          url: verifiedUrl,
          verified,
          checkedAt:
            typeof value['checkedAt'] === 'string'
              ? value['checkedAt']
              : new Date().toISOString(),
          checks,
          ...(indexNow !== undefined ? { indexNow } : {}),
        },
      }
    },
  }
}
