/** Integer minor units supplied by the reporter. No exchange rates or conversion. */
export interface ReportedValue {
  currency: string
  cents: number
  /** Older Shopify orders used hundredths even for currencies with a different scale. */
  shopifyHundredths?: true
}

// Match the platform connector's integer unit contract, including IQD.
// Intl display precision can differ from the storage precision (e.g. 0 vs 3).
// The API test checks parity without adding dependencies to the edge package.
const wholeUnits = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
])
const thousandths = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'])
let currencies: Set<string> | undefined

/** Unknown codes are reported in raw units. Never assume they are cents. */
export function currencyDecimals(currency: string): number | null {
  if (!/^[A-Za-z]{3}$/.test(currency)) return null
  const code = currency.toUpperCase()
  if (wholeUnits.has(code)) return 0
  if (thousandths.has(code)) return 3
  currencies ??= new Set(Intl.supportedValuesOf('currency'))
  return currencies.has(code) ? 2 : null
}

/** Merge only like units. Keep older Shopify precision visible when it differs. */
export function groupReportedValues(rows: readonly ReportedValue[]): ReportedValue[] {
  const groups = new Map<string, ReportedValue>()
  for (const row of rows) {
    const currency = /^[A-Za-z]{3}$/.test(row.currency) ? row.currency.toUpperCase() : 'UNKNOWN'
    const legacy = row.shopifyHundredths && currencyDecimals(currency) !== 2
    const key = legacy ? currency + '-hundredths' : currency
    const group = groups.get(key)
    if (group) group.cents += row.cents
    else groups.set(key, { currency, cents: row.cents, ...(legacy && { shopifyHundredths: true }) })
  }
  return [...groups.values()].sort(
    (a, b) =>
      a.currency.localeCompare(b.currency) ||
      Number(!!a.shopifyHundredths) - Number(!!b.shopifyHundredths),
  )
}

export function formatReportedValue(value: ReportedValue): string {
  const { cents } = value
  if (!Number.isSafeInteger(cents) || cents < 0) return 'Value unavailable'
  if (!/^[A-Za-z]{3}$/.test(value.currency)) return 'Value unavailable (unknown currency)'
  const code = value.currency.toUpperCase()
  const decimals = currencyDecimals(code)
  if (value.shopifyHundredths && decimals !== 2) {
    return formatDecimal(cents, 2) + ' ' + code + ' (Shopify, recorded to two decimal places)'
  }
  if (decimals === null) return cents.toLocaleString('en-US') + ' minor units (' + code + ')'
  return formatDecimal(cents, decimals) + ' ' + code
}

function formatDecimal(cents: number, places: number): string {
  const divisor = 10 ** places
  const whole = Math.floor(cents / divisor).toLocaleString('en-US')
  return places ? whole + '.' + String(cents % divisor).padStart(places, '0') : whole
}

/** A single decision for a whole ranking prevents inconsistent pairwise comparisons. */
export function comparableReportedValues(rows: readonly ReportedValue[]): boolean {
  const positive = rows.filter((row) => row.cents > 0)
  if (!positive.length) return true
  const groups = groupReportedValues(positive)
  return groups.length === 1 && currencyDecimals(groups[0]!.currency) !== null
}
