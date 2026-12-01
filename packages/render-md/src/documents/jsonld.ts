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
  Fact,
  FactValue,
} from './types'
import { isAllowedUrl } from './facts'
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

function pricingOffer(item: CollectionItemSource): Record<string, unknown> {
  const out: Record<string, unknown> = {
    '@type': 'Offer',
    name: item.title,
  }
  if (isAllowedUrl(item.url)) out.url = item.url
  if (item.summary !== undefined && item.summary.trim().length > 0) {
    out.description = item.summary
  }

  const facts = item.facts ?? []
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

  if (moneyFacts.length > 0) {
    const specs = moneyFacts.map((mf) =>
      unitPriceSpec(mf.value, mf.label, moneyFacts.length > 1),
    )
    const primary = moneyFacts[0]!
    if (primary.value.maxValue === undefined) {
      out.price = toDecimalString(primary.value.value)
    }
    out.priceCurrency = primary.value.value.currency.toUpperCase()
    out.priceSpecification = specs.length === 1 ? specs[0] : specs
  }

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
