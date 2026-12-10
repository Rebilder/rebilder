/**
 * `CollectionSource` → schema.org `ItemList` JSON-LD.
 *
 * The listing counterpart to `src/jsonld.ts`'s `Product`. Before this existed,
 * a collection served through the universal gateway carried a markdown table
 * and no structured data at all, so a caller that reads JSON-LD first — and a
 * scorer looking for a recognised type — found nothing on a page whose entire
 * purpose is enumerating things.
 *
 * Injection-only, on the same terms as every other renderer here:
 *
 * - `name` is emitted ONLY when the source supplies a title. The markdown
 *   renderer falls back to the fixed `Contents` heading because a document
 *   needs a heading for structure; JSON-LD does not, and emitting the fallback
 *   would make this package assert a name the merchant never wrote.
 * - URLs pass the same scheme allowlist the markdown path uses. A `ListItem`
 *   whose URL is rejected still renders with its name — the item exists, we
 *   just decline to publish a link to it. Skipping this check would make the
 *   JSON-LD a `javascript:` sink that the markdown renderer already blocks.
 * - `numberOfItems` counts the elements ACTUALLY EMITTED, not `items.length`.
 *   A 900-item listing truncates to `MAX_COLLECTION_ROWS`, and a document that
 *   announced 900 while listing 500 would be internally inconsistent — an
 *   agent trusting the count would page for items that are not there.
 * - Item facts are not projected into the list. `ListItem` has no honest slot
 *   for an arbitrary labelled fact, and inventing property names for merchant
 *   labels is exactly the inference this package does not do. The facts are in
 *   the markdown table, which is where the renderer's contract puts them.
 */

import type {
  BillingPeriod,
  CollectionItemSource,
  CollectionSource,
  DocumentSource,
  Fact,
  FactValue,
  HoursException,
  HoursInterval,
  HoursSpec,
  Weekday,
} from './types'
import { WEEKDAY_LABELS, WEEKDAY_ORDER, isAllowedUrl, isIsoDay, isValidHoursInterval } from './facts'
import { MAX_COLLECTION_ROWS } from './markdown'
import { toDecimalString } from '../money'
import { isIsoDate, isLanguageTag } from '../internal/validate'

function listItem(item: CollectionItemSource, position: number): Record<string, unknown> {
  const out: Record<string, unknown> = { '@type': 'ListItem', position }
  if (isAllowedUrl(item.url)) out.url = item.url
  out.name = item.title
  return out
}

/**
 * Render a schema.org ItemList from a collection source. Pure, deterministic,
 * and fixed in key order for snapshot stability — same contract as
 * `renderProductJsonLd`.
 */
export function renderCollectionJsonLd(collection: CollectionSource): Record<string, unknown> {
  const out: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
  }
  if (isAllowedUrl(collection.url)) out.url = collection.url
  if (collection.title !== undefined) out.name = collection.title
  if (collection.language !== undefined && isLanguageTag(collection.language)) {
    out.inLanguage = collection.language
  }

  const elements = collection.items
    .slice(0, MAX_COLLECTION_ROWS)
    .map((item, index) => listItem(item, index + 1))

  out.numberOfItems = elements.length
  out.itemListElement = elements
  if (collection.updated !== undefined && isIsoDate(collection.updated)) {
    out.dateModified = collection.updated
  }
  return out
}

/* -------------------------------------------------------------------- *
 * Multi-tier pricing JSON-LD (SoftwareApplication / Product / Service)
 * -------------------------------------------------------------------- */

export type PricingEntityType = 'SoftwareApplication' | 'Product' | 'Service'

export interface RenderPricingJsonLdOptions {
  /**
   * Schema.org top-level type for the priced offering.
   * Defaults to `'SoftwareApplication'`; callers may also pass `'Product'` or `'Service'`.
   */
  entityType?: PricingEntityType
  /** Optional schema.org `applicationCategory` (emitted only when `entityType` is `'SoftwareApplication'`). */
  applicationCategory?: string
  /** Optional schema.org `operatingSystem` (emitted only when `entityType` is `'SoftwareApplication'`). */
  operatingSystem?: string
}

/** UN/CEFACT unit codes for recurring billing periods. */
const PERIOD_UNIT_CODE: Partial<Record<BillingPeriod, string>> = {
  hour: 'HUR',
  day: 'DAY',
  week: 'WEE',
  month: 'MON',
  quarter: 'QAN',
  year: 'ANN',
}

const PERIOD_UNIT_TEXT: Record<BillingPeriod, string> = {
  one_time: 'one-time',
  hour: 'hour',
  day: 'day',
  week: 'week',
  month: 'month',
  quarter: 'quarter',
  year: 'year',
}

type MoneyFactValue = Extract<FactValue, { type: 'money' }>

function unitPriceSpec(
  v: MoneyFactValue,
  label: string,
  includeName: boolean,
): Record<string, unknown> {
  const currency = v.value.currency.toUpperCase()
  const minPrice = toDecimalString(v.value)
  const spec: Record<string, unknown> = {
    '@type': 'UnitPriceSpecification',
  }
  if (includeName && label.trim().length > 0) {
    spec.name = label.trim()
  }
  if (v.maxValue !== undefined) {
    if (v.maxValue.currency.toUpperCase() !== currency) {
      throw new TypeError(
        `Money range currencies must match, got: ${v.value.currency} and ${v.maxValue.currency}`,
      )
    }
    if (v.maxValue.amount < v.value.amount) {
      throw new TypeError(
        `Money range maxValue must not be below value, got: ${String(v.value.amount)} and ${String(v.maxValue.amount)}`,
      )
    }
    spec.minPrice = minPrice
    spec.maxPrice = toDecimalString(v.maxValue)
  } else {
    spec.price = minPrice
  }
  spec.priceCurrency = currency

  const perText = v.per?.trim()
  if (v.period !== undefined) {
    const unitCode = PERIOD_UNIT_CODE[v.period]
    if (unitCode !== undefined) spec.unitCode = unitCode
    spec.unitText = PERIOD_UNIT_TEXT[v.period]
  } else if (perText !== undefined && perText.length > 0) {
    spec.unitText = perText
  }

  if (perText !== undefined && perText.length > 0) {
    spec.referenceQuantity = {
      '@type': 'QuantitativeValue',
      value: 1,
      unitText: perText,
    }
  }
  return spec
}

function propertyValueFor(fact: Fact): Record<string, unknown> | null {
  const name = fact.label.trim()
  if (name.length === 0) return null
  switch (fact.value.type) {
    case 'number': {
      if (!Number.isFinite(fact.value.value)) return null
      const text = String(fact.value.value)
      if (text.includes('e') || text.includes('E')) return null
      const prop: Record<string, unknown> = {
        '@type': 'PropertyValue',
        name,
        value: fact.value.value,
      }
      const unit = fact.value.unit?.trim()
      if (unit !== undefined && unit.length > 0) prop.unitText = unit
      return prop
    }
    case 'boolean':
      return { '@type': 'PropertyValue', name, value: fact.value.value }
    case 'text': {
      const value = fact.value.value.trim()
      return value.length > 0 ? { '@type': 'PropertyValue', name, value } : null
    }
    case 'list':
      return fact.value.value.length > 0
        ? { '@type': 'PropertyValue', name, value: fact.value.value.join(', ') }
        : null
    case 'date':
      return isIsoDate(fact.value.value)
        ? { '@type': 'PropertyValue', name, value: fact.value.value }
        : null
    case 'url':
      return isAllowedUrl(fact.value.value)
        ? { '@type': 'PropertyValue', name, value: fact.value.value }
        : null
    case 'money':
    case 'hours':
      return null
  }
}

/** Money facts become the offer's price; every other scalar fact a `PropertyValue`. */
function splitFacts(facts: readonly Fact[]): {
  moneyFacts: { label: string; value: MoneyFactValue }[]
  additionalProperties: Record<string, unknown>[]
} {
  const moneyFacts: { label: string; value: MoneyFactValue }[] = []
  const additionalProperties: Record<string, unknown>[] = []
  for (const fact of facts) {
    if (fact.value.type === 'money') {
      moneyFacts.push({ label: fact.label, value: fact.value })
    } else {
      const prop = propertyValueFor(fact)
      if (prop !== null) additionalProperties.push(prop)
    }
  }
  return { moneyFacts, additionalProperties }
}

/**
 * `price`, `priceCurrency` and `priceSpecification` for an `Offer`, in that key
 * order. `price` is the first money fact's amount and is left out when that
 * fact is a range: a single price for a range would be a number the merchant
 * never stated.
 */
function offerPricing(
  moneyFacts: readonly { label: string; value: MoneyFactValue }[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const specs = moneyFacts.map((mf) => unitPriceSpec(mf.value, mf.label, moneyFacts.length > 1))
  const primary = moneyFacts[0]!
  if (primary.value.maxValue === undefined) {
    out.price = toDecimalString(primary.value.value)
  }
  out.priceCurrency = primary.value.value.currency.toUpperCase()
  out.priceSpecification = specs.length === 1 ? specs[0] : specs
  return out
}

function pricingOffer(item: CollectionItemSource): Record<string, unknown> {
  const out: Record<string, unknown> = {
    '@type': 'Offer',
    name: item.title,
  }
  if (isAllowedUrl(item.url)) out.url = item.url
  if (item.summary !== undefined && item.summary.trim().length > 0) {
    out.description = item.summary
  }

  const { moneyFacts, additionalProperties } = splitFacts(item.facts ?? [])
  if (moneyFacts.length > 0) Object.assign(out, offerPricing(moneyFacts))

  if (additionalProperties.length > 0) {
    out.itemOffered = {
      '@type': 'Service',
      name: item.title,
      additionalProperty: additionalProperties,
    }
  }

  return out
}

/**
 * Render multi-tier pricing JSON-LD (`SoftwareApplication` / `Product` /
 * `Service` with `Offer[]` + `UnitPriceSpecification` + numeric quota
 * `PropertyValue`s) from a `CollectionSource` of plan items.
 *
 * Pure, deterministic, injection-only: every price, currency, billing period,
 * unit, and URL comes verbatim from the source object. Throws on non-integer
 * minor units or contradictory money ranges, matching `formatMoney`.
 */
export function renderPricingJsonLd(
  collection: CollectionSource,
  options: RenderPricingJsonLdOptions = {},
): Record<string, unknown> {
  const entityType: PricingEntityType = options.entityType ?? 'SoftwareApplication'
  const out: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': entityType,
  }
  if (isAllowedUrl(collection.url)) out.url = collection.url
  if (collection.title !== undefined) out.name = collection.title
  if (collection.language !== undefined && isLanguageTag(collection.language)) {
    out.inLanguage = collection.language
  }
  if (entityType === 'SoftwareApplication') {
    if (options.applicationCategory !== undefined && options.applicationCategory.trim().length > 0) {
      out.applicationCategory = options.applicationCategory.trim()
    }
    if (options.operatingSystem !== undefined && options.operatingSystem.trim().length > 0) {
      out.operatingSystem = options.operatingSystem.trim()
    }
  }

  out.offers = collection.items.slice(0, MAX_COLLECTION_ROWS).map(pricingOffer)

  if (collection.updated !== undefined && isIsoDate(collection.updated)) {
    out.dateModified = collection.updated
  }
  return out
}

/* -------------------------------------------------------------------- *
 * Opening hours, LocalBusiness and Service JSON-LD
 * -------------------------------------------------------------------- */

/** schema.org `DayOfWeek` members, keyed by our weekday. */
const SCHEMA_DAY_OF_WEEK: Record<Weekday, string> = Object.fromEntries(
  WEEKDAY_ORDER.map((day) => [day, `https://schema.org/${WEEKDAY_LABELS[day]}`]),
) as Record<Weekday, string>

/**
 * `opens` and `closes` for a stated closure. schema.org has no "closed"
 * value; `00:00` to `00:00` is the form search engines read as closed all day.
 */
const CLOSED_ALL_DAY = { opens: '00:00', closes: '00:00' } as const

export interface OpeningHoursJsonLd {
  /** One entry per weekday interval; a stated-closed weekday is `00:00`-`00:00`. */
  openingHoursSpecification: Record<string, unknown>[]
  /** Dated closures and special hours, each valid on its own date only. */
  specialOpeningHoursSpecification: Record<string, unknown>[]
}

function weeklyEntries(spec: HoursSpec): Record<string, unknown>[] | null {
  const byDay = new Map<Weekday, HoursInterval[]>()
  for (const rule of spec.weekly) {
    if (!Array.isArray(rule.intervals) || !rule.intervals.every(isValidHoursInterval)) return null
    byDay.set(rule.day, rule.intervals)
  }
  const out: Record<string, unknown>[] = []
  for (const day of WEEKDAY_ORDER) {
    const intervals = byDay.get(day)
    // Absent is "not stated": nothing is asserted about that day.
    if (intervals === undefined) continue
    const spans = intervals.length === 0 ? [CLOSED_ALL_DAY] : intervals
    for (const span of spans) {
      out.push({
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: SCHEMA_DAY_OF_WEEK[day],
        opens: span.opens,
        closes: span.closes,
      })
    }
  }
  return out
}

function exceptionEntries(e: HoursException): Record<string, unknown>[] {
  if (typeof e.date !== 'string' || !isIsoDay(e.date)) return []
  let spans: readonly { opens: string; closes: string }[]
  if (e.closed === true || (e.intervals !== undefined && e.intervals.length === 0)) {
    spans = [CLOSED_ALL_DAY]
  } else if (e.intervals !== undefined) {
    if (!e.intervals.every(isValidHoursInterval)) return []
    spans = e.intervals
  } else {
    // The markdown table shows "Not stated" for this date; there are no hours
    // to put in structured data.
    return []
  }
  const note = typeof e.note === 'string' ? e.note.trim() : ''
  return spans.map((span) => {
    const out: Record<string, unknown> = {
      '@type': 'OpeningHoursSpecification',
      validFrom: e.date,
      validThrough: e.date,
      opens: span.opens,
      closes: span.closes,
    }
    if (note.length > 0) out.description = e.note
    return out
  })
}

/**
 * schema.org `OpeningHoursSpecification` entries for an `HoursSpec`, split the
 * way `LocalBusiness` carries them: weekly hours, and dated closures and
 * special hours.
 *
 * Accepts and drops exactly what the markdown hours block does: `null` when
 * the time zone is missing or any weekly interval is malformed (partial weekly
 * hours read as authoritative and are not), and a dated exception with a bad
 * date or interval is left out on its own. A weekday absent from `weekly` is
 * "not stated" and emits nothing; a weekday with no intervals is closed.
 * Times are local to `spec.timeZone`, which schema.org has no property for.
 */
export function renderOpeningHoursJsonLd(spec: HoursSpec): OpeningHoursJsonLd | null {
  if (typeof spec.timeZone !== 'string' || spec.timeZone.trim() === '') return null
  if (!Array.isArray(spec.weekly)) return null
  const weekly = weeklyEntries(spec)
  if (weekly === null) return null
  return {
    openingHoursSpecification: weekly,
    specialOpeningHoursSpecification: (spec.exceptions ?? []).flatMap(exceptionEntries),
  }
}

/** The business a service belongs to. Every field is verbatim and optional. */
export interface LocalBusinessSource {
  name?: string
  /** The business's own site. Scheme allowlist enforced. */
  url?: string
  hours?: HoursSpec
}

function localBusiness(business: LocalBusinessSource): Record<string, unknown> {
  const out: Record<string, unknown> = { '@type': 'LocalBusiness' }
  if (business.name !== undefined && business.name.trim().length > 0) out.name = business.name
  if (business.url !== undefined && isAllowedUrl(business.url)) out.url = business.url
  const hours = business.hours === undefined ? null : renderOpeningHoursJsonLd(business.hours)
  if (hours !== null) {
    if (hours.openingHoursSpecification.length > 0) {
      out.openingHoursSpecification = hours.openingHoursSpecification
    }
    if (hours.specialOpeningHoursSpecification.length > 0) {
      out.specialOpeningHoursSpecification = hours.specialOpeningHoursSpecification
    }
  }
  return out
}

/**
 * Render a schema.org `LocalBusiness` with its weekly hours and its dated
 * closures and special hours. Injection-only and fixed in key order, like
 * every renderer here; malformed hours are dropped whole, as in markdown.
 */
export function renderLocalBusinessJsonLd(business: LocalBusinessSource): Record<string, unknown> {
  return { '@context': 'https://schema.org', ...localBusiness(business) }
}

export interface RenderServiceJsonLdOptions {
  /** Emitted as `provider`. Nothing about the provider is read off the document. */
  provider?: LocalBusinessSource
}

/**
 * Render a `DocumentSource` the caller knows is a service as a schema.org
 * `Service`.
 *
 * The caller picks this renderer; the package does not infer `@type` from
 * `DocumentKind`, which is an open union of merchant strings.
 *
 * - `offers` is emitted only when the document has a `money` fact, priced
 *   exactly as `renderPricingJsonLd` prices a plan. No price, no offer.
 * - The first valid `hours` fact becomes `hoursAvailable`: weekly hours, then
 *   dated closures and special hours, each limited to its date.
 * - Every other scalar fact is an `additionalProperty`, as on a priced plan.
 * - `description` is the summary, verbatim; `dateModified` is `updated` when
 *   it is a real date.
 *
 * Throws only for contradictory money ranges, like `formatMoney`.
 */
export function renderServiceJsonLd(
  doc: DocumentSource,
  options: RenderServiceJsonLdOptions = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Service',
  }
  if (isAllowedUrl(doc.url)) out.url = doc.url
  out.name = doc.title
  if (doc.summary !== undefined && doc.summary.trim().length > 0) out.description = doc.summary
  if (options.provider !== undefined) out.provider = localBusiness(options.provider)

  const facts = doc.facts ?? []
  const { moneyFacts, additionalProperties } = splitFacts(facts)
  if (moneyFacts.length > 0) out.offers = { '@type': 'Offer', ...offerPricing(moneyFacts) }

  for (const fact of facts) {
    if (fact.value.type !== 'hours') continue
    const hours = renderOpeningHoursJsonLd(fact.value.value)
    if (hours === null) continue
    const entries = [...hours.openingHoursSpecification, ...hours.specialOpeningHoursSpecification]
    if (entries.length > 0) out.hoursAvailable = entries
    break
  }

  if (additionalProperties.length > 0) out.additionalProperty = additionalProperties
  if (doc.updated !== undefined && isIsoDate(doc.updated)) out.dateModified = doc.updated
  return out
}

/* -------------------------------------------------------------------- *
 * A business's own page: its hours and its services together
 * -------------------------------------------------------------------- */

/** The most `Service` blocks one page carries. A longer list is cut, in order. */
export const MAX_BUSINESS_JSONLD_SERVICES = 50

/**
 * What a business stated about itself. Every field is optional and verbatim;
 * nothing is read off one field to fill another.
 */
export interface BusinessJsonLdSource {
  /** The business's name, as it gave it. */
  name?: string
  /** The business's own site. Scheme allowlist enforced. */
  url?: string
  /** The business's opening hours. */
  hours?: HoursSpec
  /** Documents the caller knows are the business's services, in page order. */
  services?: readonly DocumentSource[]
}

/**
 * The structured data for a business's page: one `LocalBusiness` when the
 * business stated its hours, then one `Service` per service. One script
 * element each.
 *
 * - The `LocalBusiness` block exists to carry the hours. With no hours, or
 *   hours the markdown block would also drop, there is no block: a name and an
 *   address alone are not a statement about opening.
 * - Each service is rendered by `renderServiceJsonLd` with the business's name
 *   and site as `provider`, when either was given. A service document that
 *   carries its own `hours` fact keeps it as `hoursAvailable`; the business's
 *   hours are not copied onto every service.
 * - A service whose price range contradicts itself is left out on its own, so
 *   one bad row does not take the page's other blocks with it.
 * - An empty list means the business stated nothing this renders; print
 *   nothing.
 */
export function renderBusinessJsonLd(source: BusinessJsonLdSource): Record<string, unknown>[] {
  const identity: LocalBusinessSource = {}
  if (source.name !== undefined && source.name.trim().length > 0) identity.name = source.name
  if (source.url !== undefined && isAllowedUrl(source.url)) identity.url = source.url
  const hasIdentity = identity.name !== undefined || identity.url !== undefined

  const blocks: Record<string, unknown>[] = []
  if (source.hours !== undefined) {
    const business = renderLocalBusinessJsonLd({ ...identity, hours: source.hours })
    if (
      business.openingHoursSpecification !== undefined ||
      business.specialOpeningHoursSpecification !== undefined
    ) {
      blocks.push(business)
    }
  }
  for (const doc of (source.services ?? []).slice(0, MAX_BUSINESS_JSONLD_SERVICES)) {
    try {
      blocks.push(renderServiceJsonLd(doc, hasIdentity ? { provider: identity } : {}))
    } catch {
      // `renderServiceJsonLd` throws only for a contradictory price range.
    }
  }
  return blocks
}
