/**
 * site-signals.ts — observations about a page that are NOT part of ARS.
 *
 * Nothing in this file is read by `score()`, and nothing here changes a check,
 * a weight, a flag in `ArsResult`, or the ruleset hash. These are the unscored
 * site-report findings that ride alongside a score: a CDN bot challenge served
 * instead of the page, `noindex` directives, the canonical address a page
 * names. Pure, no clock, no network, so the probe, the API and a second
 * implementation can all read a capture the same way.
 *
 * ── EDGE CHALLENGE FINGERPRINTS ─────────────────────────────────────────────
 * A fingerprint ships only when the vendor's own documentation confirms it.
 * Sources, checked November 2026:
 *
 *  - Cloudflare, header. "cf-mitigated" present and set to "challenge" on every
 *    Challenge Page type, any status:
 *    https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/
 *  - Cloudflare, markup. Challenge scripts load from paths starting
 *    "/cdn-cgi/challenge-platform/":
 *    https://developers.cloudflare.com/cloudflare-challenges/challenge-types/javascript-detections/
 *    Cloudflare also injects that path into ORDINARY pages (JavaScript
 *    Detections), so the markup alone never counts: it needs `server:
 *    cloudflare` AND a 403, 429 or 503. A 200 challenge is caught by the
 *    header, which Cloudflare sets on all challenge types.
 *  - Vercel. A challenged visitor sees the "Vercel Security Checkpoint" screen:
 *    https://vercel.com/docs/vercel-firewall/firewall-concepts#challenge
 *    The page is localised, so the English title is a supplementary signal and
 *    needs a non-2xx status and `server: Vercel`. The `x-vercel-mitigated:
 *    challenge` header is not in Vercel's reference docs; it is what Vercel's
 *    own community forum shows on challenged responses
 *    (https://community.vercel.com/t/all-non-browser-requests-challenged-on-hobby-account-ddos-mitigation-false-positive/1000000130).
 *  - DataDome. A blocking response carries the status DataDome's API returned
 *    plus the mapped `X-DataDome` header:
 *    https://docs.datadome.co/reference/validate-request
 *    The header alone also appears on allowed responses, so it counts only
 *    with a 401 or 403.
 *  - HUMAN (PerimeterX). The block page renders a `px-captcha` element and sets
 *    `window._pxAppId`:
 *    https://docs.humansecurity.com/applications/advanced-blocking-response
 *    Both markers are required, with a 403 or 429.
 *
 * NOT SHIPPED, because no vendor documentation confirmed a fingerprint:
 * Akamai Bot Manager (the `sec-cpt`/428 behaviour is described only by third
 * parties) and Imperva (the "Incapsula incident ID" page and `x-iinfo` header
 * are described only by third parties and Imperva's community forum). Those
 * still surface as an HTTP 403 block, exactly as before.
 */
import type { ArsEvidence, ArsFactKind, ArsFactProfile, ArsHttpCapture } from './types'
import {
  absoluteUrl,
  buildRepresentation,
  extractFacts,
  headerAll,
  parseJsonLd,
  utf8Length,
  type ArsFactSource,
} from './extract'
import { elementText, tokenizeHtml, type HtmlDocument, type HtmlElement } from './html'
import { parseLinkHeaders } from './score'
import { DEFAULT_RULESET } from './ruleset'

/* ── edge challenges ──────────────────────────────────────────────────────── */

export type EdgeChallengeVendor = 'cloudflare' | 'vercel' | 'datadome' | 'human'

export const EDGE_CHALLENGE_VENDOR_LABEL: Readonly<Record<EdgeChallengeVendor, string>> = {
  cloudflare: 'Cloudflare',
  vercel: 'Vercel',
  datadome: 'DataDome',
  human: 'HUMAN',
}

export interface EdgeChallenge {
  vendor: EdgeChallengeVendor
  /** The observation that matched, e.g. `cf-mitigated: challenge`. */
  signal: string
  status: number
}

/** The slice of a response the detector reads. `ArsHttpCapture` satisfies it. */
export interface ChallengeInput {
  status: number
  headers: Readonly<Record<string, readonly string[]>>
  body?: string | null
  requestedUrl?: string
  finalUrl?: string
}

/** Markers sit in the first part of every documented challenge page. */
const BODY_SCAN_CHARS = 256 * 1024

function headerValues(input: ChallengeInput, name: string): string[] {
  const direct = input.headers[name]
  if (direct !== undefined) return direct.map((value) => value.toLowerCase())
  const target = name.toLowerCase()
  const out: string[] = []
  for (const [key, values] of Object.entries(input.headers)) {
    if (key.toLowerCase() === target) {
      for (const value of values) out.push(value.toLowerCase())
    }
  }
  return out
}

function hasToken(values: readonly string[], token: string): boolean {
  return values.some((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .includes(token),
  )
}

function isRobotsTxtTarget(input: ChallengeInput): boolean {
  for (const raw of [input.requestedUrl, input.finalUrl]) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    try {
      if (new URL(raw).pathname.toLowerCase() === '/robots.txt') return true
    } catch {
      const path = (raw.split('#')[0]?.split('?')[0] ?? '').toLowerCase()
      if (path === '/robots.txt' || path.endsWith('/robots.txt')) return true
    }
  }
  return false
}

/**
 * The documented challenge fingerprints, most specific first. Returns null for
 * an ordinary response, including an ordinary 403: a block without a
 * recognised challenge stays a block. Also handles `/robots.txt` responses
 * cleanly (case-insensitive headers, never flagging plain-text `Disallow:`
 * lines, and recognising HTML challenge pages served at `/robots.txt`).
 */
export function detectEdgeChallenge(input: ChallengeInput): EdgeChallenge | null {
  const status = input.status
  const body = typeof input.body === 'string' ? input.body.slice(0, BODY_SCAN_CHARS) : ''
  const server = headerValues(input, 'server')
  const contentTypes = headerValues(input, 'content-type')
  const isHtmlContent = contentTypes.some(
    (value) => value.includes('text/html') || value.includes('application/xhtml+xml'),
  )
  const lowerBodyHead = body.slice(0, 4096).toLowerCase()
  const isPlainTextWithoutMarkup =
    contentTypes.some((value) => value.includes('text/plain')) &&
    !lowerBodyHead.includes('<html') &&
    !lowerBodyHead.includes('<script') &&
    !lowerBodyHead.includes('<!doctype html')
  const isRobotsHtmlChallenge = isRobotsTxtTarget(input) && isHtmlContent

  if (hasToken(headerValues(input, 'cf-mitigated'), 'challenge')) {
    return { vendor: 'cloudflare', signal: 'cf-mitigated: challenge', status }
  }
  if (
    (status === 403 || status === 429 || status === 503 || (isRobotsHtmlChallenge && status === 200)) &&
    !isPlainTextWithoutMarkup &&
    server.some((value) => value.includes('cloudflare')) &&
    body.includes('/cdn-cgi/challenge-platform/')
  ) {
    return { vendor: 'cloudflare', signal: 'Cloudflare challenge page', status }
  }

  if (hasToken(headerValues(input, 'x-vercel-mitigated'), 'challenge')) {
    return { vendor: 'vercel', signal: 'x-vercel-mitigated: challenge', status }
  }
  if (
    (status < 200 || status >= 300 || (isRobotsHtmlChallenge && status === 200)) &&
    !isPlainTextWithoutMarkup &&
    server.some((value) => value.includes('vercel')) &&
    body.includes('Vercel Security Checkpoint')
  ) {
    return { vendor: 'vercel', signal: 'Vercel Security Checkpoint page', status }
  }

  if ((status === 401 || status === 403) && headerValues(input, 'x-datadome').length > 0) {
    return { vendor: 'datadome', signal: `x-datadome with HTTP ${status}`, status }
  }

  if (
    (status === 403 || status === 429 || (isRobotsHtmlChallenge && status === 200)) &&
    !isPlainTextWithoutMarkup &&
    body.includes('px-captcha') &&
    body.includes('_pxAppId')
  ) {
    return { vendor: 'human', signal: 'HUMAN block page', status }
  }

  return null
}

const DETAIL_PREFIX = 'edge-challenge'
const DETAIL_PATTERN = /^edge-challenge; vendor=([a-z]+); status=(\d{3}); signal=(.{1,120})$/

/**
 * The probe records a challenge as `{ ok: false, error: 'challenge', detail }`.
 * `detail` is this fixed, parseable line, so a consumer can name the vendor
 * without the bundle carrying the challenge page itself.
 */
export function challengeDetail(challenge: EdgeChallenge): string {
  return `${DETAIL_PREFIX}; vendor=${challenge.vendor}; status=${challenge.status}; signal=${challenge.signal.slice(0, 120)}`
}

export function parseChallengeDetail(detail: unknown): EdgeChallenge | null {
  if (typeof detail !== 'string') return null
  const match = DETAIL_PATTERN.exec(detail)
  if (match === null) return null
  const vendor = match[1] as EdgeChallengeVendor
  if (!(vendor in EDGE_CHALLENGE_VENDOR_LABEL)) return null
  return { vendor, status: Number(match[2]), signal: match[3] ?? '' }
}

/**
 * The challenge the AGENT probe met, if any. Accepts `unknown` so callers that
 * only hold a structural slice of the bundle (the API's seam types) can ask.
 */
export function edgeChallengeOf(evidence: unknown): EdgeChallenge | null {
  if (typeof evidence !== 'object' || evidence === null) return null
  const agent = (evidence as { probes?: { agent?: { result?: unknown } } }).probes?.agent?.result
  if (typeof agent !== 'object' || agent === null) return null
  const result = agent as { ok?: unknown; error?: unknown; detail?: unknown }
  if (result.ok !== false || result.error !== 'challenge') return null
  return parseChallengeDetail(result.detail)
}

/**
 * The challenge the `/robots.txt` probe met, if any — inspecting either a
 * recorded `challenge` probe error or the captured `/robots.txt` response.
 */
export function robotsEdgeChallengeOf(evidence: unknown): EdgeChallenge | null {
  if (typeof evidence !== 'object' || evidence === null) return null
  const robots = (evidence as { probes?: { robotsTxt?: { result?: unknown } | null } }).probes
    ?.robotsTxt?.result
  if (typeof robots !== 'object' || robots === null) return null
  const result = robots as {
    ok?: unknown
    error?: unknown
    detail?: unknown
    capture?: ChallengeInput
  }
  if (result.ok === false && result.error === 'challenge') {
    return parseChallengeDetail(result.detail)
  }
  if (result.ok === true && result.capture !== undefined && typeof result.capture === 'object') {
    return detectEdgeChallenge(result.capture)
  }
  return null
}

/* ── Cloudflare / robots.txt Content-signal directives ────────────────────── */

export type ContentSignalValue = 'yes' | 'no' | (string & {})

export interface ContentSignalRule {
  /** User-agent tokens in the enclosing group (lowercased); empty if global. */
  readonly agents: readonly string[]
  /** Raw trimmed value after `Content-signal:`. */
  readonly raw: string
  /** Parsed lowercased `key=value` pairs (e.g. `{ search: 'yes', 'ai-train': 'no' }`). */
  readonly signals: Readonly<Record<string, ContentSignalValue>>
}

export interface ContentSignalsReport {
  /** True when at least one `Content-signal:` directive was found. */
  readonly present: boolean
  /** True when `# BEGIN Cloudflare Managed content` appears in robots.txt. */
  readonly cloudflareManaged: boolean
  /** All parsed `Content-signal:` rules in source order. */
  readonly rules: readonly ContentSignalRule[]
  /** Effective wildcard (`*`) or global summary for the three standard signals. */
  readonly summary: {
    readonly search: ContentSignalValue | null
    readonly aiInput: ContentSignalValue | null
    readonly aiTrain: ContentSignalValue | null
  }
}

const CLOUDFLARE_MANAGED_MARKER = '# begin cloudflare managed content'

/**
 * Parses `Content-signal:` directives (e.g. Cloudflare Managed `robots.txt`
 * `Content-signal: search=yes, ai-train=no`) and detects the Cloudflare
 * Managed content block marker. Pure, unscored, never read by `score()`.
 */
export function parseContentSignals(robotsTxt: string): ContentSignalsReport {
  let cloudflareManaged = false
  const rules: ContentSignalRule[] = []
  let currentAgents: string[] = []
  let openingGroup = false

  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const trimmedRaw = rawLine.trim()
    if (trimmedRaw.toLowerCase().includes(CLOUDFLARE_MANAGED_MARKER)) {
      cloudflareManaged = true
    }

    const withoutComment = rawLine.split('#')[0] ?? ''
    const line = withoutComment.trim()
    if (line.length === 0) continue

    const colon = line.indexOf(':')
    if (colon <= 0) continue

    const field = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()

    if (field === 'user-agent') {
      if (!openingGroup) {
        currentAgents = []
        openingGroup = true
      }
      if (value.length > 0) currentAgents.push(value.toLowerCase())
      continue
    }

    if (field === 'allow' || field === 'disallow') {
      openingGroup = false
      continue
    }

    if (field === 'content-signal') {
      if (currentAgents.length > 0) openingGroup = false
      const parsed: Record<string, ContentSignalValue> = {}
      for (const part of value.split(',')) {
        const eq = part.indexOf('=')
        if (eq <= 0) continue
        const key = part.slice(0, eq).trim().toLowerCase()
        const val = part.slice(eq + 1).trim().toLowerCase()
        if (key.length > 0 && val.length > 0) {
          parsed[key] = val
        }
      }
      rules.push({
        agents: [...currentAgents],
        raw: value,
        signals: parsed,
      })
    }
  }

  let search: ContentSignalValue | null = null
  let aiInput: ContentSignalValue | null = null
  let aiTrain: ContentSignalValue | null = null

  const wildcardRules = rules.filter((rule) => rule.agents.includes('*'))
  const summarySource =
    wildcardRules.length > 0
      ? wildcardRules
      : rules.filter((rule) => rule.agents.length === 0)

  for (const rule of summarySource) {
    if (rule.signals['search'] !== undefined) search = rule.signals['search']
    if (rule.signals['ai-input'] !== undefined) aiInput = rule.signals['ai-input']
    if (rule.signals['ai-train'] !== undefined) aiTrain = rule.signals['ai-train']
  }

  return {
    present: rules.length > 0,
    cloudflareManaged,
    rules,
    summary: { search, aiInput, aiTrain },
  }
}

/* ── indexability ─────────────────────────────────────────────────────────── */

export interface NoindexDirective {
  /** `robots` for the generic directive, otherwise the crawler token named. */
  agent: string
  source: 'meta' | 'header'
  value: string
}

export type RestrictedRobotsDirectiveKind = 'nosnippet' | 'max-snippet:0' | 'noai' | 'noimageai'

export interface RobotsRestrictionDirective {
  /** `robots` for the generic directive, otherwise the crawler token named. */
  agent: string
  source: 'meta' | 'header'
  directive: RestrictedRobotsDirectiveKind
  value: string
}

export interface CanonicalDeclaration {
  source: 'header' | 'html'
  url: string
}

export interface PageIndexSignals {
  status: number
  finalUrl: string
  redirected: boolean
  /** Every `noindex`/`none` directive found, generic and agent-specific. */
  noindex: NoindexDirective[]
  /** Absolute canonical address the page declares, or null. */
  canonical: string | null
  /** Every `nosnippet`, `max-snippet:0`, `noai`, or `noimageai` directive found. */
  restrictions: RobotsRestrictionDirective[]
  /** True when any `nosnippet` directive was found. */
  nosnippet: boolean
  /** True when any `max-snippet:0` directive was found. */
  maxSnippetZero: boolean
  /** True when any `noai` directive was found. */
  noai: boolean
  /** True when any `noimageai` directive was found. */
  noimageai: boolean
  /** Every resolved canonical declaration across HTTP `Link` headers and HTML `<link>` tags. */
  canonicals: CanonicalDeclaration[]
  /** True when more than one HTML `<link rel="canonical">` or HTTP `Link` canonical header was sent. */
  duplicateCanonical: boolean
  /** True when canonical declarations disagree on their resolved URL (HTML vs HTML or HTTP vs HTML). */
  conflictingCanonical: boolean
  /** True when HTTP 402 Payment Required (e.g. Pay-Per-Crawl) was observed. */
  payPerCrawl: boolean
}

/** Directive names that may carry a colon themselves (`unavailable_after: …`). */
const ROBOTS_DIRECTIVES = new Set([
  'all',
  'noindex',
  'nofollow',
  'none',
  'noarchive',
  'nosnippet',
  'notranslate',
  'noimageindex',
  'unavailable_after',
  'max-snippet',
  'max-image-preview',
  'max-video-preview',
  'indexifembedded',
  'noai',
  'noimageai',
])

/** Crawler names a page may address by meta name: the ruleset's own tokens plus the two search majors. */
const AGENT_META_NAMES: ReadonlySet<string> = new Set(
  [
    ...DEFAULT_RULESET.audienceTokens.assistant,
    ...DEFAULT_RULESET.audienceTokens.training,
    ...DEFAULT_RULESET.audienceTokens.search,
    'googlebot',
    'bingbot',
  ].map((token) => token.toLowerCase()),
)

function splitRobotTokens(directives: string): string[] {
  return directives
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function blocksIndexing(directives: string): boolean {
  return splitRobotTokens(directives).some((part) => part === 'noindex' || part === 'none')
}

function extractRestrictions(directives: string): RestrictedRobotsDirectiveKind[] {
  const found: RestrictedRobotsDirectiveKind[] = []
  for (const part of splitRobotTokens(directives)) {
    if (part === 'nosnippet') found.push('nosnippet')
    else if (/^max-snippet\s*:\s*0$/.test(part)) found.push('max-snippet:0')
    else if (part === 'noai') found.push('noai')
    else if (part === 'noimageai') found.push('noimageai')
  }
  return found
}

interface ParsedHeaderRobots {
  noindex: NoindexDirective[]
  restrictions: RobotsRestrictionDirective[]
}

/** `X-Robots-Tag` values → noindex and restriction directives, splitting the optional `agent:` prefix. */
function parseHeaderRobots(values: readonly string[]): ParsedHeaderRobots {
  const noindex: NoindexDirective[] = []
  const restrictions: RobotsRestrictionDirective[] = []
  for (const value of values) {
    const trimmed = value.trim()
    const prefixed = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(value)
    const prefix = prefixed?.[1]?.toLowerCase()
    let agent = 'robots'
    let directiveBody = value
    if (prefixed !== null && prefix !== undefined && !ROBOTS_DIRECTIVES.has(prefix)) {
      agent = prefix
      directiveBody = prefixed[2] ?? ''
    }
    if (blocksIndexing(directiveBody)) {
      noindex.push({ agent, source: 'header', value: trimmed })
    }
    for (const directive of extractRestrictions(directiveBody)) {
      restrictions.push({ agent, source: 'header', directive, value: trimmed })
    }
  }
  return { noindex, restrictions }
}

function summarizeCanonicals(canonicals: readonly CanonicalDeclaration[]): {
  duplicateCanonical: boolean
  conflictingCanonical: boolean
} {
  let htmlCount = 0
  let headerCount = 0
  const distinct = new Set<string>()
  for (const entry of canonicals) {
    if (entry.source === 'html') htmlCount++
    else headerCount++
    distinct.add(entry.url)
  }
  return {
    duplicateCanonical: htmlCount > 1 || headerCount > 1,
    conflictingCanonical: distinct.size > 1,
  }
}

/** Index signals of one response. Pure; reads headers and, when present, the HTML. */
export function indexSignalsOf(capture: ArsHttpCapture): PageIndexSignals {
  const parsedHeaders = parseHeaderRobots(headerAll(capture.headers, 'x-robots-tag'))
  const noindex = [...parsedHeaders.noindex]
  const restrictions = [...parsedHeaders.restrictions]
  const canonicals: CanonicalDeclaration[] = []

  let canonical: string | null = null
  for (const link of parseLinkHeaders(headerAll(capture.headers, 'link'))) {
    if (link.rel.includes('canonical')) {
      const resolved = absoluteUrl(link.url, capture.finalUrl)
      if (resolved !== null) {
        canonicals.push({ source: 'header', url: resolved })
        if (canonical === null) canonical = resolved
      }
    }
  }

  const representation = buildRepresentation(capture)
  const doc = representation?.doc ?? null
  if (doc !== null) {
    for (const meta of doc.metas) {
      const name = meta.name
      if (name === null || meta.content === null) continue
      const targetAgent = name === 'robots' ? 'robots' : AGENT_META_NAMES.has(name) ? name : null
      if (targetAgent === null) continue
      if (blocksIndexing(meta.content)) {
        noindex.push({ agent: targetAgent, source: 'meta', value: meta.content })
      }
      for (const directive of extractRestrictions(meta.content)) {
        restrictions.push({
          agent: targetAgent,
          source: 'meta',
          directive,
          value: meta.content,
        })
      }
    }
    for (const link of doc.links) {
      if (link.rel.includes('canonical') && link.href !== null) {
        const resolved = absoluteUrl(link.href, capture.finalUrl)
        if (resolved !== null) {
          canonicals.push({ source: 'html', url: resolved })
          if (canonical === null) canonical = resolved
        }
      }
    }
  }

  const { duplicateCanonical, conflictingCanonical } = summarizeCanonicals(canonicals)

  return {
    status: capture.status,
    finalUrl: capture.finalUrl,
    redirected: capture.redirects.length > 0,
    noindex,
    canonical,
    restrictions,
    nosnippet: restrictions.some((r) => r.directive === 'nosnippet'),
    maxSnippetZero: restrictions.some((r) => r.directive === 'max-snippet:0'),
    noai: restrictions.some((r) => r.directive === 'noai'),
    noimageai: restrictions.some((r) => r.directive === 'noimageai'),
    canonicals,
    duplicateCanonical,
    conflictingCanonical,
    payPerCrawl: capture.status === 402,
  }
}

/**
 * The page's index signals from a probe bundle: the browser control first (it
 * asked for HTML, which is where `<meta name="robots">` lives), the agent probe
 * otherwise. Null when neither probe returned a response.
 */
export function pageIndexSignals(evidence: ArsEvidence): PageIndexSignals | null {
  const browser = evidence.probes.browser.result
  const agent = evidence.probes.agent.result
  const capture = browser.ok ? browser.capture : agent.ok ? agent.capture : null
  if (capture === null) return null
  const signals = indexSignalsOf(capture)
  // The HTML probe can miss a header-only directive, canonical, or 402 Pay-Per-Crawl
  // status that the agent probe received.
  if (browser.ok && agent.ok) {
    const agentRobots = parseHeaderRobots(headerAll(agent.capture.headers, 'x-robots-tag'))
    const seenNoindex = new Set(signals.noindex.map((d) => `${d.agent}|${d.source}|${d.value}`))
    for (const directive of agentRobots.noindex) {
      const key = `${directive.agent}|${directive.source}|${directive.value}`
      if (!seenNoindex.has(key)) {
        seenNoindex.add(key)
        signals.noindex.push(directive)
      }
    }

    const seenRestrictions = new Set(
      signals.restrictions.map((d) => `${d.agent}|${d.source}|${d.directive}|${d.value}`),
    )
    for (const directive of agentRobots.restrictions) {
      const key = `${directive.agent}|${directive.source}|${directive.directive}|${directive.value}`
      if (!seenRestrictions.has(key)) {
        seenRestrictions.add(key)
        signals.restrictions.push(directive)
      }
    }
    signals.nosnippet = signals.restrictions.some((r) => r.directive === 'nosnippet')
    signals.maxSnippetZero = signals.restrictions.some((r) => r.directive === 'max-snippet:0')
    signals.noai = signals.restrictions.some((r) => r.directive === 'noai')
    signals.noimageai = signals.restrictions.some((r) => r.directive === 'noimageai')

    const seenCanonicals = new Set(signals.canonicals.map((c) => `${c.source}|${c.url}`))
    let canonicalsAdded = false
    for (const link of parseLinkHeaders(headerAll(agent.capture.headers, 'link'))) {
      if (!link.rel.includes('canonical')) continue
      const resolved = absoluteUrl(link.url, agent.capture.finalUrl)
      if (resolved === null) continue
      const key = `header|${resolved}`
      if (!seenCanonicals.has(key)) {
        seenCanonicals.add(key)
        signals.canonicals.push({ source: 'header', url: resolved })
        if (signals.canonical === null) signals.canonical = resolved
        canonicalsAdded = true
      }
    }
    if (canonicalsAdded) {
      const summary = summarizeCanonicals(signals.canonicals)
      signals.duplicateCanonical = summary.duplicateCanonical
      signals.conflictingCanonical = summary.conflictingCanonical
    }

    if (agent.capture.status === 402) {
      signals.payPerCrawl = true
    }
  }
  return signals
}

/* ── SPA / JS-dependency static heuristics (unscored) ─────────────────────── */

export type SpaJsDependencyReason =
  | 'empty-mount-root'
  | 'noscript-js-required'
  | 'unrendered-next-payload'
  | 'low-text-vs-script'

export interface SpaJsDependencyReport {
  /** True when static HTML heuristics indicate a JS-dependent SPA shell. */
  readonly likelySpaShell: boolean
  /** Specific heuristic signals that fired. */
  readonly reasons: readonly SpaJsDependencyReason[]
  /** Empty SPA mount roots found (e.g. `['#root']`, `['#__next']`). */
  readonly emptyMountRoots: readonly string[]
  /** True when `<noscript>` carries a boilerplate JavaScript-required message. */
  readonly jsRequiredNoscript: boolean
  /** Matched `<noscript>` text snippet, or null. */
  readonly noscriptSnippet: string | null
  /** True when `<script id="__NEXT_DATA__">` is present. */
  readonly hasNextData: boolean
  /** True when Next.js RSC flight chunks (`__next_f`) appear in inline scripts. */
  readonly hasNextFlight: boolean
  /** Combined UTF-8 bytes of Next.js hydration payloads (`__NEXT_DATA__` / `__next_f`). */
  readonly hydrationPayloadBytes: number
  /** True when Next.js hydration payload appears to carry unrendered page content. */
  readonly unrenderedHydrationPayload: boolean
  /** Visible body word count (excluding `<title>`, `<noscript>`, `<script>`, `<style>`, hidden). */
  readonly visibleWordCount: number
  /** UTF-8 byte length of visible body text. */
  readonly visibleTextBytes: number
  /** Total UTF-8 byte length of non-JSON-LD inline `<script>` contents. */
  readonly scriptBytes: number
  /** Number of external `<script src="...">` tags. */
  readonly externalScriptCount: number
  /** Ratio of inline script bytes to visible text bytes, or `null` when visible text is empty and scripts exist. */
  readonly scriptToTextRatio: number | null
  /** True when visible word count is low relative to script payload. */
  readonly lowTextToScriptRatio: boolean
}

const SPA_MOUNT_ROOT_IDS = new Set(['root', 'app', '__next', '__nuxt'])

const NOSCRIPT_JS_PATTERNS: readonly RegExp[] = [
  /\benable\s+javascript\b/i,
  /\bjavascript\s+(?:is\s+required|must\s+be\s+enabled|is\s+disabled)\b/i,
  /\brequires?\s+javascript\b/i,
  /\bturn\s+on\s+javascript\b/i,
  /\bwithout\s+javascript\b/i,
  /\bdoes\s+not\s+support\s+javascript\b/i,
  /\bneed\s+javascript\b/i,
]

function hasAncestorTag(doc: HtmlDocument, startIndex: number, tags: ReadonlySet<string>): boolean {
  let current = startIndex
  for (let hops = 0; hops < 128 && current >= 0; hops++) {
    const el = doc.elements[current]
    if (el === undefined) break
    if (tags.has(el.tag)) return true
    current = el.parent
  }
  return false
}

const NON_BODY_TEXT_TAGS = new Set(['title', 'noscript'])

/**
 * Static HTML heuristics for client-side SPA shells and JS-only rendering:
 * empty `#root`/`#app`/`#__next` mount roots, boilerplate JS-required
 * `<noscript>` notices, Next.js `__NEXT_DATA__`/`__next_f` unrendered payload
 * clues, and low visible word count relative to script bytes. Pure, non-executing,
 * unscored.
 */
export function detectSpaJsDependency(html: string): SpaJsDependencyReport {
  const doc = tokenizeHtml(html)

  // 1. Empty mount roots
  const emptyMountRoots: string[] = []
  for (const el of doc.elements) {
    const id = el.attrs['id']?.trim().toLowerCase()
    if (id === undefined || !SPA_MOUNT_ROOT_IDS.has(id)) continue
    const text = elementText(doc, el.index)
    if (text.length === 0) {
      const selector = `#${el.attrs['id']?.trim() ?? id}`
      if (!emptyMountRoots.includes(selector)) emptyMountRoots.push(selector)
    }
  }

  // 2. Boilerplate JS-required <noscript>
  let jsRequiredNoscript = false
  let noscriptSnippet: string | null = null
  for (const el of doc.elements) {
    if (el.tag !== 'noscript') continue
    const text = elementText(doc, el.index)
    if (text.length === 0) continue
    if (NOSCRIPT_JS_PATTERNS.some((pattern) => pattern.test(text))) {
      jsRequiredNoscript = true
      if (noscriptSnippet === null) noscriptSnippet = text.slice(0, 200)
    }
  }

  // 3. Visible body text (excluding <title> and <noscript>)
  const visibleParts: string[] = []
  for (const node of doc.texts) {
    if (node.excludedBy !== null) continue
    if (hasAncestorTag(doc, node.parent, NON_BODY_TEXT_TAGS)) continue
    visibleParts.push(node.text)
  }
  const visibleBodyText = visibleParts.join(' ').replace(/\s+/g, ' ').trim()
  const visibleWordCount =
    visibleBodyText.length === 0 ? 0 : visibleBodyText.split(/\s+/).filter(Boolean).length
  const visibleTextBytes = utf8Length(visibleBodyText)

  // 4. Inline JS bytes, external scripts, and Next.js hydration payloads
  let scriptBytes = 0
  let externalScriptCount = 0
  let hasNextData = false
  let hasNextFlight = false
  let hydrationPayloadBytes = 0

  const nextDataElements = new Set<number>()
  for (const el of doc.elements) {
    if (el.tag !== 'script') continue
    const typeAttr = el.attrs['type']?.trim().toLowerCase() ?? ''
    if (typeAttr === 'application/ld+json') continue
    if (typeof el.attrs['src'] === 'string' && el.attrs['src'].trim().length > 0) {
      externalScriptCount++
    }
    if (el.attrs['id']?.trim().toLowerCase() === '__next_data__') {
      hasNextData = true
      nextDataElements.add(el.index)
    }
  }

  for (const node of doc.texts) {
    if (node.excludedBy !== 'script') continue
    scriptBytes += node.bytes
    if (nextDataElements.has(node.parent)) {
      hydrationPayloadBytes += node.bytes
    } else if (node.text.includes('__next_f')) {
      hasNextFlight = true
      hydrationPayloadBytes += node.bytes
    }
  }

  const unrenderedHydrationPayload =
    (hasNextData || hasNextFlight) &&
    hydrationPayloadBytes >= 1024 &&
    (visibleWordCount < 50 ||
      (visibleWordCount < 100 && visibleTextBytes > 0 && hydrationPayloadBytes / visibleTextBytes >= 4))

  const scriptToTextRatio =
    visibleTextBytes > 0
      ? Number((scriptBytes / visibleTextBytes).toFixed(2))
      : scriptBytes > 0
        ? null
        : 0

  const lowTextToScriptRatio =
    (visibleWordCount < 40 && (scriptBytes >= 2048 || externalScriptCount >= 2)) ||
    (visibleWordCount < 80 && visibleTextBytes > 0 && scriptBytes / visibleTextBytes >= 20)

  const reasons: SpaJsDependencyReason[] = []
  if (emptyMountRoots.length > 0) reasons.push('empty-mount-root')
  if (jsRequiredNoscript) reasons.push('noscript-js-required')
  if (unrenderedHydrationPayload) reasons.push('unrendered-next-payload')
  if (lowTextToScriptRatio) reasons.push('low-text-vs-script')

  const likelySpaShell =
    (emptyMountRoots.length > 0 && visibleWordCount < 50) ||
    (jsRequiredNoscript && visibleWordCount < 80) ||
    unrenderedHydrationPayload ||
    reasons.length >= 2

  return {
    likelySpaShell,
    reasons,
    emptyMountRoots,
    jsRequiredNoscript,
    noscriptSnippet,
    hasNextData,
    hasNextFlight,
    hydrationPayloadBytes,
    unrenderedHydrationPayload,
    visibleWordCount,
    visibleTextBytes,
    scriptBytes,
    externalScriptCount,
    scriptToTextRatio,
    lowTextToScriptRatio,
  }
}

/* ── multi-tier SaaS pricing & feature-limit auditor (unscored) ───────────── */

export const SAAS_QUOTA_UNITS = [
  'seats',
  'users',
  'projects',
  'pages',
  'sites',
  'requests',
  'tokens',
  'credits',
  'calls',
  'events',
  'contacts',
  'workspaces',
  'domains',
  'rows',
] as const

export type SaasQuotaUnit = (typeof SAAS_QUOTA_UNITS)[number]

const QUOTA_UNIT_CANONICAL: Readonly<Record<string, SaasQuotaUnit>> = {
  seat: 'seats',
  seats: 'seats',
  user: 'users',
  users: 'users',
  project: 'projects',
  projects: 'projects',
  page: 'pages',
  pages: 'pages',
  site: 'sites',
  sites: 'sites',
  request: 'requests',
  requests: 'requests',
  token: 'tokens',
  tokens: 'tokens',
  credit: 'credits',
  credits: 'credits',
  call: 'calls',
  calls: 'calls',
  event: 'events',
  events: 'events',
  contact: 'contacts',
  contacts: 'contacts',
  workspace: 'workspaces',
  workspaces: 'workspaces',
  domain: 'domains',
  domains: 'domains',
  row: 'rows',
  rows: 'rows',
}

export interface PricingAuditJsonLdNode {
  readonly types: readonly string[]
  readonly value: Readonly<Record<string, unknown>>
}

export interface PricingAndLimitsAudit {
  /** Number of schema.org `Offer` nodes found in JSON-LD. */
  readonly jsonLdOfferCount: number
  /** Number of schema.org `Offer` nodes declaring a price or priceSpecification. */
  readonly jsonLdPricedOfferCount: number
  /** Estimated number of visible pricing tiers in server HTML. */
  readonly visibleTierCount: number
  /** Total visible currency price occurrences found in server HTML. */
  readonly visiblePriceCount: number
  /** True when a feature comparison table contains icon-only SVG/empty-text cells. */
  readonly iconOnlyFeatureMatrix: boolean
  /** Count of icon-only / empty-text cells inside comparison tables. */
  readonly iconOnlyCellCount: number
  /** True when server HTML includes a monthly/annual billing toggle hint. */
  readonly hasBillingToggleHint: boolean
  /** True when a billing toggle hint is present but only one billing period appears in server HTML. */
  readonly billingToggleSinglePeriodOnly: boolean
  /** Distinct billing cadences extracted from visible text (e.g. '/mo', '/yr', 'per seat', 'billed annually'). */
  readonly billingCadences: readonly string[]
  /** Total quantified SaaS feature-limit mentions across the 14 canonical quota units. */
  readonly featureLimitCount: number
  /** Per-unit counts for detected SaaS feature-limit quotas. */
  readonly featureLimitUnits: Readonly<Partial<Record<SaasQuotaUnit, number>>>
  /** Distinct canonical quota units detected. */
  readonly detectedQuotaUnits: readonly SaasQuotaUnit[]
}

const PRICE_TOKEN_PATTERN = /(?:[$€£¥] ?\d[\d,.]*|\b(?:USD|EUR|GBP|CAD|AUD) \d[\d,.]*)/gi

const TIER_CONTAINER_TAGS = new Set(['article', 'section', 'div', 'li'])
const TIER_ATTR_HINT = /(?:^|[-_\s])(plan|tier|pricing[-_]?card|price[-_]?card|package)(?:$|[-_\s])/i
const TIER_TEXT_HINT = /\b(?:free|custom pricing|custom|contact sales|enterprise|talk to sales)\b/i

const ICON_CLASS_HINT = /(?:icon|check|tick|cross|dash|minus|yes|no|fa-|lucide|heroicon|badge)/i

const TOGGLE_ELEMENT_TAGS = new Set(['button', 'input', 'label', 'select', 'div', 'span', 'fieldset'])
const ANNUAL_PRICE_CONTEXT = /\b(?:billed (?:annually|yearly)|annual billing|per year|annually|yearly)\b|\/(?:yr|year)\b/i
const MONTHLY_PRICE_CONTEXT = /\b(?:billed monthly|monthly billing|per month|monthly)\b|\/(?:mo|month)\b/i

const CADENCE_PATTERNS: readonly RegExp[] = [
  /\/(?:mo|month|yr|year|quarter|week|day|seat|user|member)\b/gi,
  /\bper (?:month|mo|year|yr|quarter|week|day|hour|seat|user|member|workspace|project|site|domain|request|call|credit|token|contact|unit)\b/gi,
  /\bbilled (?:annually|yearly|monthly|quarterly)\b/gi,
  /\bone-time\b/gi,
]

const QUOTA_MODIFIER_WORDS = new Set([
  'active',
  'custom',
  'monthly',
  'annual',
  'api',
  'team',
  'tracked',
  'monitored',
  'included',
  'free',
  'extra',
  'total',
  'concurrent',
  'unique',
])

const QUOTA_QUANTITY_TOKEN = /^(?:unlimited|\d[\d,.]*[kmb]?\+?)$/i

const QUOTA_VALUE_CELL = /^(?:unlimited|up to \d[\d,.]*[kmb]?|\d[\d,.]*[kmb]?\+?)$/i

function isAncestorOf(doc: HtmlDocument, ancestor: number, descendant: number): boolean {
  let current = descendant
  for (let hops = 0; hops < 128 && current >= 0; hops++) {
    if (current === ancestor) return true
    current = doc.elements[current]?.parent ?? -1
  }
  return false
}

function collectOfferRecords(
  nodes: readonly PricingAuditJsonLdNode[],
): Readonly<Record<string, unknown>>[] {
  const offers: Readonly<Record<string, unknown>>[] = []
  const seen = new Set<object>()

  const visit = (obj: unknown, depth: number): void => {
    if (depth > 8 || obj === null || typeof obj !== 'object') return
    if (Array.isArray(obj)) {
      for (const item of obj) visit(item, depth + 1)
      return
    }
    if (seen.has(obj)) return
    seen.add(obj)
    const rec = obj as Record<string, unknown>
    const rawType = rec['@type']
    const types =
      typeof rawType === 'string'
        ? [rawType.replace(/^https?:\/\/schema\.org\//, '')]
        : Array.isArray(rawType)
          ? rawType
              .filter((t): t is string => typeof t === 'string')
              .map((t) => t.replace(/^https?:\/\/schema\.org\//, ''))
          : []
    if (types.includes('Offer')) offers.push(rec)
    if (rec['offers'] !== undefined) visit(rec['offers'], depth + 1)
  }

  for (const node of nodes) {
    if (!seen.has(node.value)) {
      seen.add(node.value)
      if (node.types.includes('Offer')) offers.push(node.value)
    }
    if (node.value['offers'] !== undefined) visit(node.value['offers'], 1)
  }
  return offers
}

function hasOfferPrice(offer: Readonly<Record<string, unknown>>): boolean {
  if (offer['price'] !== undefined && offer['price'] !== null && String(offer['price']).trim() !== '') {
    return true
  }
  const spec = offer['priceSpecification']
  const specs = Array.isArray(spec) ? spec : spec !== undefined && spec !== null ? [spec] : []
  return specs.some((entry) => {
    if (entry === null || typeof entry !== 'object') return false
    const record = entry as Record<string, unknown>
    return (
      (record['price'] !== undefined && String(record['price']).trim() !== '') ||
      (record['minPrice'] !== undefined && String(record['minPrice']).trim() !== '')
    )
  })
}

function normalizePriceMatch(raw: string): string {
  return raw.replace(/[.,]+$/, '').replace(/\s+/g, '').toUpperCase()
}

function directChildrenOfTag(doc: HtmlDocument, parentIndex: number, tag: string): HtmlElement[] {
  const out: HtmlElement[] = []
  for (const el of doc.elements) {
    if (el.parent === parentIndex && el.tag === tag) out.push(el)
  }
  return out
}

function descendantsOf(doc: HtmlDocument, ancestorIndex: number): HtmlElement[] {
  const out: HtmlElement[] = []
  for (let i = ancestorIndex + 1; i < doc.elements.length; i++) {
    const el = doc.elements[i]
    if (el === undefined) continue
    if (el.depth <= (doc.elements[ancestorIndex]?.depth ?? 0)) break
    if (isAncestorOf(doc, ancestorIndex, el.index)) out.push(el)
  }
  return out
}

function quotaUnitFromLabel(label: string): SaasQuotaUnit | null {
  const words = label
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  for (const word of words) {
    const mapped = QUOTA_UNIT_CANONICAL[word]
    if (mapped !== undefined) return mapped
  }
  return null
}

/**
 * Multi-tier SaaS pricing & feature-limit auditor over server HTML and JSON-LD.
 * Pure, non-executing, unscored: inspects Offer coverage, visible tiers,
 * icon-only comparison matrix cells, single-period billing toggle hints,
 * billing cadences, and quantified SaaS feature-limit quota units.
 */
export function auditPricingAndLimits(
  html: string,
  jsonLdNodes?: readonly PricingAuditJsonLdNode[],
): PricingAndLimitsAudit {
  const doc = tokenizeHtml(html)
  const nodes: readonly PricingAuditJsonLdNode[] =
    jsonLdNodes !== undefined ? jsonLdNodes : parseJsonLd(doc.jsonLd).nodes

  // 1. JSON-LD Offers
  const offerRecords = collectOfferRecords(nodes)
  const jsonLdOfferCount = offerRecords.length
  const jsonLdPricedOfferCount = offerRecords.filter(hasOfferPrice).length

  // 2. Visible text & prices
  const visibleParts: string[] = []
  for (const node of doc.texts) {
    if (node.excludedBy !== null) continue
    if (hasAncestorTag(doc, node.parent, NON_BODY_TEXT_TAGS)) continue
    visibleParts.push(node.text)
  }
  const visibleText = visibleParts.join(' ').replace(/\s+/g, ' ').trim()

  const priceMatches: { raw: string; index: number }[] = []
  PRICE_TOKEN_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PRICE_TOKEN_PATTERN.exec(visibleText)) !== null) {
    priceMatches.push({ raw: match[0], index: match.index })
  }
  const visiblePriceCount = priceMatches.length
  const distinctVisiblePriceCount = new Set(priceMatches.map((m) => normalizePriceMatch(m.raw))).size

  // 3. Pricing card containers (leaf-most card elements)
  const candidateCards: HtmlElement[] = []
  for (const el of doc.elements) {
    if (!TIER_CONTAINER_TAGS.has(el.tag) || el.excludedBy !== null) continue
    const hasDataPlan =
      el.attrs['data-plan'] !== undefined ||
      el.attrs['data-tier'] !== undefined ||
      el.attrs['data-pricing-tier'] !== undefined
    const hintStr = `${el.attrs['class'] ?? ''} ${el.attrs['id'] ?? ''}`
    if (!hasDataPlan && !TIER_ATTR_HINT.test(hintStr)) continue
    const text = elementText(doc, el.index)
    if (text.length === 0) continue
    PRICE_TOKEN_PATTERN.lastIndex = 0
    if (PRICE_TOKEN_PATTERN.test(text) || TIER_TEXT_HINT.test(text)) {
      candidateCards.push(el)
    }
  }
  const leafCards = candidateCards.filter(
    (card) => !candidateCards.some((other) => other.index !== card.index && isAncestorOf(doc, card.index, other.index)),
  )

  // 4. Tables: icon-only feature matrix cells, pricing table tier columns, and quota rows
  let iconOnlyCellCount = 0
  let pricingTableTierCount = 0
  const unitCounts: Partial<Record<SaasQuotaUnit, number>> = {}

  const incrementUnit = (unit: SaasQuotaUnit): void => {
    unitCounts[unit] = (unitCounts[unit] ?? 0) + 1
  }

  for (const el of doc.elements) {
    if (el.tag !== 'table' || el.excludedBy !== null) continue
    const tableDescendants = descendantsOf(doc, el.index)
    const rows = tableDescendants.filter((child) => child.tag === 'tr')
    if (rows.length === 0) continue

    const tableText = elementText(doc, el.index)
    PRICE_TOKEN_PATTERN.lastIndex = 0
    const tableHasPrices = PRICE_TOKEN_PATTERN.test(tableText)

    for (const row of rows) {
      const cells = [
        ...directChildrenOfTag(doc, row.index, 'th'),
        ...directChildrenOfTag(doc, row.index, 'td'),
      ].sort((a, b) => a.index - b.index)

      if (cells.length >= 3 && tableHasPrices) {
        const thCount = cells.filter((c) => c.tag === 'th').length
        if (thCount >= 3) {
          pricingTableTierCount = Math.max(pricingTableTierCount, thCount - 1)
        }
      }

      // Check row-label quota cells: `<tr><td>Seats</td><td>1</td><td>25</td></tr>`
      const firstCell = cells[0]
      const rowQuotaUnit =
        firstCell !== undefined && cells.length >= 2
          ? quotaUnitFromLabel(elementText(doc, firstCell.index))
          : null

      for (let cellIdx = 0; cellIdx < cells.length; cellIdx++) {
        const cell = cells[cellIdx]
        if (cell === undefined || cell.tag !== 'td') continue
        const cellText = elementText(doc, cell.index)

        if (cellIdx > 0 && rowQuotaUnit !== null && QUOTA_VALUE_CELL.test(cellText)) {
          incrementUnit(rowQuotaUnit)
        }

        if (cells.length >= 2 && cellText.length === 0) {
          const cellDescendants = descendantsOf(doc, cell.index)
          const hasIconOnly = cellDescendants.some((desc) => {
            if (desc.tag === 'svg') return true
            if (desc.tag === 'img' && (desc.attrs['alt'] ?? '').trim().length === 0) return true
            if (
              (desc.tag === 'i' || desc.tag === 'span') &&
              ICON_CLASS_HINT.test(desc.attrs['class'] ?? '')
            ) {
              return true
            }
            return false
          })
          if (hasIconOnly) iconOnlyCellCount++
        }
      }
    }
  }

  const visibleTierCount = Math.max(leafCards.length, pricingTableTierCount, distinctVisiblePriceCount)
  const iconOnlyFeatureMatrix = iconOnlyCellCount > 0

  // 5. Billing toggle hints & single-period detection
  let hasBillingToggleHint = false
  let sawMonthlyControl = false
  let sawAnnualControl = false

  for (const el of doc.elements) {
    if (!TOGGLE_ELEMENT_TAGS.has(el.tag) || el.excludedBy !== null) continue
    const role = el.attrs['role']?.toLowerCase() ?? ''
    const isInteractive =
      el.tag === 'button' ||
      el.tag === 'input' ||
      el.tag === 'label' ||
      el.tag === 'select' ||
      role === 'switch' ||
      role === 'tab' ||
      role === 'tablist' ||
      role === 'radiogroup'
    if (!isInteractive) continue

    const labelText = [
      elementText(doc, el.index),
      el.attrs['aria-label'] ?? '',
      el.attrs['name'] ?? '',
      el.attrs['id'] ?? '',
      el.attrs['data-billing'] ?? '',
      el.attrs['data-period'] ?? '',
    ]
      .join(' ')
      .toLowerCase()

    const hasMonthly = /\b(?:monthly|month)\b/.test(labelText)
    const hasAnnual = /\b(?:annual(?:ly)?|yearly|year)\b/.test(labelText)
    if (hasMonthly && hasAnnual) {
      hasBillingToggleHint = true
      break
    }
    if (hasMonthly) sawMonthlyControl = true
    if (hasAnnual) sawAnnualControl = true
  }
  if (sawMonthlyControl && sawAnnualControl) hasBillingToggleHint = true

  let monthlyPricePresent = false
  let annualPricePresent = false
  for (let i = 0; i < priceMatches.length; i++) {
    const pm = priceMatches[i]
    if (pm === undefined) continue
    const nextPriceIndex = priceMatches[i + 1]?.index ?? visibleText.length
    const contextEnd = Math.min(nextPriceIndex, pm.index + 48)
    const context = visibleText.slice(pm.index, contextEnd)
    if (ANNUAL_PRICE_CONTEXT.test(context)) {
      annualPricePresent = true
    } else if (MONTHLY_PRICE_CONTEXT.test(context)) {
      monthlyPricePresent = true
    }
  }

  const billingToggleSinglePeriodOnly =
    hasBillingToggleHint && monthlyPricePresent !== annualPricePresent

  // 6. Billing cadences
  const billingCadences: string[] = []
  const seenCadences = new Set<string>()
  for (const pattern of CADENCE_PATTERNS) {
    pattern.lastIndex = 0
    let cadenceMatch: RegExpExecArray | null
    while ((cadenceMatch = pattern.exec(visibleText)) !== null) {
      const normalized = cadenceMatch[0].replace(/\s+/g, ' ').trim().toLowerCase()
      if (normalized.length > 0 && !seenCadences.has(normalized)) {
        seenCadences.add(normalized)
        billingCadences.push(normalized)
      }
    }
  }

  // 7. Inline quantified SaaS feature-limit quota units (linear token scan)
  const words = visibleText
    .toLowerCase()
    .split(/[^a-z0-9.,+]+/)
    .map((token) => token.replace(/^[.,]+/, '').replace(/[.,]+$/, ''))
    .filter((token) => token.length > 0)
  for (let i = 0; i + 1 < words.length; i++) {
    const qty = words[i]
    if (qty === undefined || !QUOTA_QUANTITY_TOKEN.test(qty)) continue
    const next = words[i + 1]
    if (next === undefined) continue
    const direct = QUOTA_UNIT_CANONICAL[next]
    if (direct !== undefined) {
      incrementUnit(direct)
      i += 1
      continue
    }
    if (QUOTA_MODIFIER_WORDS.has(next)) {
      const after = words[i + 2]
      const modified = after !== undefined ? QUOTA_UNIT_CANONICAL[after] : undefined
      if (modified !== undefined) {
        incrementUnit(modified)
        i += 2
      }
    }
  }

  const detectedQuotaUnits = SAAS_QUOTA_UNITS.filter((unit) => (unitCounts[unit] ?? 0) > 0)
  const featureLimitCount = detectedQuotaUnits.reduce((sum, unit) => sum + (unitCounts[unit] ?? 0), 0)

  return {
    jsonLdOfferCount,
    jsonLdPricedOfferCount,
    visibleTierCount,
    visiblePriceCount,
    iconOnlyFeatureMatrix,
    iconOnlyCellCount,
    hasBillingToggleHint,
    billingToggleSinglePeriodOnly,
    billingCadences,
    featureLimitCount,
    featureLimitUnits: unitCounts,
    detectedQuotaUnits,
  }
}

/* ── declared facts, read for the site report ─────────────────────────────── */

export interface DeclaredPageFacts {
  /** The modified date the page itself states (ISO 8601), or null. */
  updated: string | null
  /** Where each price the page states was found; empty when no price was readable. */
  priceSources: ArsFactSource[]
}

/**
 * The extractor's own `updated` and `price` facts, read with a profile that asks
 * for exactly those two, whatever kind the page was classified as. `score()`
 * extracts against the page kind's profile (an `unknown` page never yields a
 * price), so these values are taken separately and never feed a score.
 */
export function declaredPageFacts(evidence: ArsEvidence): DeclaredPageFacts | null {
  const browser = evidence.probes.browser.result
  const agent = evidence.probes.agent.result
  const capture = browser.ok ? browser.capture : agent.ok ? agent.capture : null
  if (capture === null) return null
  const representation = buildRepresentation(capture)
  if (representation === null) return null
  const extract = (kinds: ArsFactKind[], currencyHint: string | undefined) => {
    const profile: ArsFactProfile = {
      pageKind: 'unknown',
      core: kinds,
      extended: [],
      byteReference: DEFAULT_RULESET.maxBodyBytes,
    }
    return extractFacts(representation, {
      profile,
      ruleset: DEFAULT_RULESET,
      baseUrl: capture.finalUrl,
      origin: evidence.target.origin,
      currencyHint,
    })
  }
  // The currency the page declares disambiguates a bare `29.00`, as in score().
  const currency = extract(['currency'], undefined).find((fact) => fact.kind === 'currency')
  const facts = extract(['updated', 'price'], currency?.normalized)
  let updated: string | null = null
  const priceSources: ArsFactSource[] = []
  for (const fact of facts) {
    if (fact.kind === 'updated' && updated === null) updated = fact.normalized
    if (fact.kind === 'price' && !priceSources.includes(fact.source)) priceSources.push(fact.source)
  }
  return { updated, priceSources }
}
