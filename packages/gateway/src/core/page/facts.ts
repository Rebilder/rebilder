/**
 * The facts a page states in its own structured data (JSON-LD), as the fact
 * lines at the top of its markdown copy.
 *
 * Nothing is worked out here. A price is the page's digits with the page's
 * currency, written once; a date is the page's date; a name is the page's
 * name. A value in a shape this file does not recognise is left out, never
 * repaired: a missing line costs a reader nothing, a guessed price costs the
 * business a customer.
 *
 * Only facts about the page's own subject are read. A page that describes one
 * thing with a price gets that price. A page that lists many (a category, a
 * catalog) gets none from here, because no single price is the page's.
 */

import type { Fact } from '@rebilder/render-md'
import { escapeText } from './escape'

type JsonNode = Record<string, unknown>

const MAX_NODES = 400

/** Things a page can be about that carry an offer. */
const OFFERED_TYPES: ReadonlySet<string> = new Set([
  'Product',
  'ProductGroup',
  'IndividualProduct',
  'Service',
  'SoftwareApplication',
  'WebApplication',
  'MobileApplication',
  'VideoGame',
  'Course',
  'Event',
  'Book',
  'Vehicle',
  'Car',
  'MenuItem',
])

const ARTICLE_TYPES: ReadonlySet<string> = new Set([
  'Article',
  'BlogPosting',
  'NewsArticle',
  'TechArticle',
  'Report',
  'ScholarlyArticle',
])

/** The same four labels the product renderer uses. Other states are left out. */
const AVAILABILITY_LABELS: ReadonlyMap<string, string> = new Map([
  ['instock', 'In stock'],
  ['outofstock', 'Out of stock'],
  ['soldout', 'Out of stock'],
  ['preorder', 'Preorder'],
  ['backorder', 'Backorder'],
])

/** Symbols that name exactly one currency. Anything else is written by code. */
const CURRENCY_SYMBOLS: ReadonlyMap<string, string> = new Map([
  ['USD', '$'],
  ['EUR', '€'],
  ['GBP', '£'],
])

function isNode(value: unknown): value is JsonNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
}

function typesOf(node: JsonNode): string[] {
  return asList(node['@type'])
    .filter((type): type is string => typeof type === 'string')
    .map((type) => type.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, ''))
}

/**
 * A short string from the page's data, escaped: it is the page's text, and in
 * the copy it must not be able to start a link or markup of its own.
 */
function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim()
    return trimmed === '' || trimmed.length > 300 ? undefined : escapeText(trimmed)
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** A name written as a string or as `{ name }`. */
function named(value: unknown): string | undefined {
  return isNode(value) ? text(value['name']) : text(value)
}

/** The top-level nodes of every block, with `@graph` opened up. */
function topNodes(blocks: readonly string[]): JsonNode[] {
  const nodes: JsonNode[] = []
  const add = (value: unknown): void => {
    if (nodes.length >= MAX_NODES) return
    if (Array.isArray(value)) {
      for (const entry of value) add(entry)
      return
    }
    if (!isNode(value)) return
    if (Array.isArray(value['@graph'])) {
      add(value['@graph'])
      return
    }
    nodes.push(value)
  }
  for (const block of blocks) {
    try {
      add(JSON.parse(block))
    } catch {
      /* A block that does not parse states nothing. */
    }
  }
  return nodes
}

/** Plain decimal digits: `17.99`, `1299`, `0.5`. No signs, commas or exponents. */
function decimal(value: unknown): string | undefined {
  const raw =
    typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  const [whole = '', fraction, ...more] = raw.split('.')
  if (more.length > 0 || !/^\d{1,12}$/.test(whole)) return undefined
  if (fraction !== undefined && !/^\d{1,4}$/.test(fraction)) return undefined
  return raw
}

function currencyCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value.trim()) ? value.trim() : undefined
}

function money(amount: string, currency: string): string {
  const symbol = CURRENCY_SYMBOLS.get(currency)
  return symbol === undefined ? `${currency} ${amount}` : `${symbol}${amount}`
}

interface Priced {
  low: string
  high: string
  currency: string
}

/**
 * The page's price or price range, when every offer states one in the same
 * currency. Mixed currencies, or an offer whose price is not plain digits,
 * means no price line.
 */
function priceOf(offers: readonly JsonNode[]): Priced | undefined {
  let currency: string | undefined
  let low: string | undefined
  let high: string | undefined
  for (const offer of offers) {
    const code = currencyCode(offer['priceCurrency'])
    if (code === undefined) return undefined
    if (currency !== undefined && currency !== code) return undefined
    currency = code
    const aggregate = typesOf(offer).includes('AggregateOffer')
    const from = decimal(aggregate ? offer['lowPrice'] : offer['price'])
    const to = aggregate ? (decimal(offer['highPrice']) ?? from) : from
    if (from === undefined || to === undefined) return undefined
    if (low === undefined || Number(from) < Number(low)) low = from
    if (high === undefined || Number(to) > Number(high)) high = to
  }
  if (currency === undefined || low === undefined || high === undefined) return undefined
  return { low, high, currency }
}

function availabilityOf(offers: readonly JsonNode[]): string | undefined {
  let label: string | undefined
  for (const offer of offers) {
    const raw = typeof offer['availability'] === 'string' ? offer['availability'] : ''
    const key = raw
      .replace(/^https?:\/\/schema\.org\//i, '')
      .trim()
      .toLowerCase()
    const next = AVAILABILITY_LABELS.get(key)
    if (next === undefined) return undefined
    if (label !== undefined && label !== next) return undefined
    label = next
  }
  return label
}

function offeredFacts(node: JsonNode): Fact[] {
  const facts: Fact[] = []
  const offers = asList(node['offers']).filter(isNode).slice(0, 60)
  if (offers.length > 0) {
    const price = priceOf(offers)
    if (price !== undefined) {
      const value =
        price.low === price.high
          ? money(price.low, price.currency)
          : `${money(price.low, price.currency)}-${money(price.high, price.currency)}`
      facts.push({ label: 'Price', value: { type: 'text', value } })
    }
    const availability = availabilityOf(offers)
    if (availability !== undefined) {
      facts.push({ label: 'Availability', value: { type: 'text', value: availability } })
    }
  }
  const brand = named(node['brand'])
  if (brand !== undefined) facts.push({ label: 'Brand', value: { type: 'text', value: brand } })
  const sku = text(node['sku'])
  if (sku !== undefined) facts.push({ label: 'SKU', value: { type: 'text', value: sku } })

  const rating = node['aggregateRating']
  if (isNode(rating)) {
    const score = decimal(rating['ratingValue'])
    const best = decimal(rating['bestRating'])
    if (score !== undefined) {
      facts.push({
        label: 'Rating',
        value: { type: 'text', value: best === undefined ? score : `${score} out of ${best}` },
      })
    }
    const count = decimal(rating['reviewCount'] ?? rating['ratingCount'])
    if (count !== undefined && /^\d+$/.test(count)) {
      facts.push({ label: 'Reviews', value: { type: 'text', value: count } })
    }
  }
  return facts
}

function articleFacts(node: JsonNode): Fact[] {
  const facts: Fact[] = []
  const authors = asList(node['author'])
    .map(named)
    .filter((name): name is string => name !== undefined)
    .slice(0, 6)
  if (authors.length > 0) {
    facts.push({ label: 'Author', value: { type: 'text', value: authors.join(', ') } })
  }
  const published = text(node['datePublished'])
  // The renderer checks the date and leaves the line out when it is not one.
  if (published !== undefined)
    facts.push({ label: 'Published', value: { type: 'date', value: published } })
  return facts
}

export interface PageFacts {
  facts: Fact[]
  /** The page's own `dateModified`, as written. The renderer validates it. */
  updated?: string
}

/** Read the fact lines out of a page's JSON-LD blocks. */
export function pageFacts(jsonLd: readonly string[]): PageFacts {
  if (jsonLd.length === 0) return { facts: [] }
  const nodes = topNodes(jsonLd)

  const offered = nodes.filter(
    (node) => node['offers'] !== undefined && typesOf(node).some((type) => OFFERED_TYPES.has(type)),
  )
  const articles = nodes.filter((node) => typesOf(node).some((type) => ARTICLE_TYPES.has(type)))

  const facts: Fact[] = []
  let subject: JsonNode | undefined
  // Exactly one priced thing: the page is about it. Two or more: it is a list.
  if (offered.length === 1) {
    subject = offered[0] as JsonNode
    facts.push(...offeredFacts(subject))
  } else if (offered.length === 0 && articles.length === 1) {
    subject = articles[0] as JsonNode
    facts.push(...articleFacts(subject))
  }

  const page = nodes.find((node) => typesOf(node).some((type) => type.endsWith('Page')))
  const updated = text(subject?.['dateModified']) ?? text(page?.['dateModified'])
  return updated === undefined ? { facts } : { facts, updated }
}
