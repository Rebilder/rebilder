/** Check code shape only. Eligibility belongs to the merchant's delivery system. */
export function isShippingCountryList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.length) return false
  for (const code of value) {
    if (typeof code !== 'string' || !/^[A-Z]{2}$/.test(code)) return false
  }
  return true
}
