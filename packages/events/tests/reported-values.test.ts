import { describe, expect, it } from 'vitest'
import {
  comparableReportedValues,
  formatReportedValue,
  groupReportedValues,
} from '../src/reported-values'

describe('reported order and goal values', () => {
  it('preserves the reported precision and groups only comparable amounts', () => {
    const grouped = groupReportedValues([
      { currency: 'usd', cents: 99, shopifyHundredths: true },
      { currency: 'USD', cents: 101 },
      { currency: 'JPY', cents: 1200 },
      { currency: 'JPY', cents: 10000, shopifyHundredths: true },
      { currency: 'KWD', cents: 100, shopifyHundredths: true },
      { currency: 'KWD', cents: 1001 },
      { currency: 'KWD', cents: 1 },
      { currency: 'BHD', cents: 0 },
    ])
    expect(comparableReportedValues(grouped)).toBe(false)
    expect(comparableReportedValues(grouped.slice(1, 3))).toBe(false)
    expect(comparableReportedValues(grouped.slice(0, 2))).toBe(true)
    expect(grouped.map(formatReportedValue)).toEqual([
      '0.000 BHD',
      '1,200 JPY',
      '100.00 JPY (Shopify, recorded to two decimal places)',
      '1.002 KWD',
      '1.00 KWD (Shopify, recorded to two decimal places)',
      '2.00 USD',
    ])
  })

  it('does not guess the precision of an unrecognized code or echo arbitrary text', () => {
    expect(formatReportedValue({ currency: 'ZZZ', cents: 240 })).toBe('240 minor units (ZZZ)')
    expect(formatReportedValue({ currency: 'USD\nspoof', cents: 99 })).toBe(
      'Value unavailable (unknown currency)',
    )
    expect(formatReportedValue({ currency: 'usd', cents: 2 ** 53 })).toBe('Value unavailable')
  })
})
