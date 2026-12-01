import { describe, expect, it } from 'vitest'
import type { CollectionSource } from '../src/index'
import { renderPricingJsonLd } from '../src/index'
import { saasPlans } from './fixtures/documents'

describe('renderPricingJsonLd — multi-tier SaaS pricing JSON-LD', () => {
  it('renders SoftwareApplication + Offer[] + UnitPriceSpecification from saasPlans', () => {
    const ld = renderPricingJsonLd(saasPlans, {
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
    })
    expect(ld['@context']).toBe('https://schema.org')
    expect(ld['@type']).toBe('SoftwareApplication')
    expect(ld.url).toBe('https://ledgerly.example.com/pricing')
    expect(ld.name).toBe('Plans')
    expect(ld.applicationCategory).toBe('BusinessApplication')
    expect(ld.operatingSystem).toBe('Web')

    const offers = ld.offers as Record<string, unknown>[]
    expect(offers).toHaveLength(3)

    // Free tier ($0.00 per month)
    expect(offers[0]).toEqual({
      '@type': 'Offer',
      name: 'Free',
      url: 'https://ledgerly.example.com/pricing/free',
      description: 'For solo bookkeeping.',
      price: '0.00',
      priceCurrency: 'USD',
      priceSpecification: {
        '@type': 'UnitPriceSpecification',
        price: '0.00',
        priceCurrency: 'USD',
        unitCode: 'MON',
        unitText: 'month',
      },
      itemOffered: {
        '@type': 'Service',
        name: 'Free',
        additionalProperty: [
          { '@type': 'PropertyValue', name: 'Seats', value: 1 },
          { '@type': 'PropertyValue', name: 'SSO', value: false },
        ],
      },
    })

    // Team tier ($29.00 per month per seat)
    expect(offers[1]).toEqual({
      '@type': 'Offer',
      name: 'Team',
      url: 'https://ledgerly.example.com/pricing/team',
      price: '29.00',
      priceCurrency: 'USD',
      priceSpecification: {
        '@type': 'UnitPriceSpecification',
        price: '29.00',
        priceCurrency: 'USD',
        unitCode: 'MON',
        unitText: 'month',
        referenceQuantity: {
          '@type': 'QuantitativeValue',
          value: 1,
          unitText: 'per seat',
        },
      },
      itemOffered: {
        '@type': 'Service',
        name: 'Team',
        additionalProperty: [
          { '@type': 'PropertyValue', name: 'Seats', value: 25 },
          { '@type': 'PropertyValue', name: 'SSO', value: true },
          { '@type': 'PropertyValue', name: 'Support', value: 'Email, 1 business day' },
        ],
      },
    })

    // Enterprise tier ($900.00-$2,500.00 per year range)
    expect(offers[2]).toEqual({
      '@type': 'Offer',
      name: 'Enterprise',
      url: 'https://ledgerly.example.com/pricing/enterprise',
      priceCurrency: 'USD',
      priceSpecification: {
        '@type': 'UnitPriceSpecification',
        minPrice: '900.00',
        maxPrice: '2500.00',
        priceCurrency: 'USD',
        unitCode: 'ANN',
        unitText: 'year',
      },
      itemOffered: {
        '@type': 'Service',
        name: 'Enterprise',
        additionalProperty: [
          { '@type': 'PropertyValue', name: 'SSO', value: true },
          { '@type': 'PropertyValue', name: 'Support', value: 'Named contact' },
        ],
      },
    })
  })

  it('supports Product and Service entityType options and omits app-only properties for them', () => {
    const product = renderPricingJsonLd(saasPlans, {
      entityType: 'Product',
      applicationCategory: 'ShouldNotAppear',
    })
    expect(product['@type']).toBe('Product')
    expect('applicationCategory' in product).toBe(false)

    const service = renderPricingJsonLd(saasPlans, { entityType: 'Service' })
    expect(service['@type']).toBe('Service')
  })

  it('supports multiple money facts per plan (monthly + annual) and numeric quota units', () => {
    const dualBilling: CollectionSource = {
      url: 'https://acme.example.com/pricing',
      title: 'Acme Plans',
      updated: '2026-11-28',
      language: 'en-US',
      items: [
        {
          url: 'https://acme.example.com/pricing/pro',
          title: 'Pro',
          facts: [
            {
              label: 'Monthly price',
              value: {
                type: 'money',
                value: { amount: 4900, currency: 'USD' },
                period: 'month',
                per: 'per seat',
              },
            },
            {
              label: 'Annual price',
              value: {
                type: 'money',
                value: { amount: 46800, currency: 'USD' },
                period: 'year',
                per: 'per seat',
              },
            },
            {
              label: 'API requests',
              value: { type: 'number', value: 100000, unit: 'requests/month' },
            },
          ],
        },
        {
          url: 'https://acme.example.com/pricing/custom',
          title: 'Custom',
          summary: 'Tailored enterprise volume.',
          facts: [{ label: 'Workspaces', value: { type: 'text', value: 'Unlimited' } }],
        },
      ],
    }

    const ld = renderPricingJsonLd(dualBilling)
    expect(ld.dateModified).toBe('2026-11-28')
    expect(ld.inLanguage).toBe('en-US')
    const offers = ld.offers as Record<string, unknown>[]
    expect(offers).toHaveLength(2)

    const pro = offers[0]!
    expect(pro.price).toBe('49.00')
    expect(pro.priceSpecification).toEqual([
      {
        '@type': 'UnitPriceSpecification',
        name: 'Monthly price',
        price: '49.00',
        priceCurrency: 'USD',
        unitCode: 'MON',
        unitText: 'month',
        referenceQuantity: { '@type': 'QuantitativeValue', value: 1, unitText: 'per seat' },
      },
      {
        '@type': 'UnitPriceSpecification',
        name: 'Annual price',
        price: '468.00',
        priceCurrency: 'USD',
        unitCode: 'ANN',
        unitText: 'year',
        referenceQuantity: { '@type': 'QuantitativeValue', value: 1, unitText: 'per seat' },
      },
    ])
    expect(pro.itemOffered).toEqual({
      '@type': 'Service',
      name: 'Pro',
      additionalProperty: [
        {
          '@type': 'PropertyValue',
          name: 'API requests',
          value: 100000,
          unitText: 'requests/month',
        },
      ],
    })

    // Custom tier with no money fact still emits an Offer cleanly
    expect(offers[1]).toEqual({
      '@type': 'Offer',
      name: 'Custom',
      url: 'https://acme.example.com/pricing/custom',
      description: 'Tailored enterprise volume.',
      itemOffered: {
        '@type': 'Service',
        name: 'Custom',
        additionalProperty: [{ '@type': 'PropertyValue', name: 'Workspaces', value: 'Unlimited' }],
      },
    })
  })

  it('enforces URL allowlist, never invents name, and fails closed on invalid money', () => {
    const hostile: CollectionSource = {
      url: 'javascript:alert(1)',
      items: [
        {
          url: 'javascript:alert(2)',
          title: 'Starter',
          facts: [
            { label: 'Price', value: { type: 'money', value: { amount: 1000, currency: 'USD' } } },
            { label: 'Bad link', value: { type: 'url', value: 'javascript:alert(3)' } },
          ],
        },
      ],
    }
    const ld = renderPricingJsonLd(hostile)
    expect('url' in ld).toBe(false)
    expect('name' in ld).toBe(false)
    expect(JSON.stringify(ld)).not.toContain('javascript:')

    // Mismatched currency range throws
    expect(() =>
      renderPricingJsonLd({
        url: 'https://acme.example.com/pricing',
        items: [
          {
            url: 'https://acme.example.com/pricing/bad',
            title: 'Bad',
            facts: [
              {
                label: 'Price',
                value: {
                  type: 'money',
                  value: { amount: 1000, currency: 'USD' },
                  maxValue: { amount: 2000, currency: 'EUR' },
                },
              },
            ],
          },
        ],
      }),
    ).toThrow(TypeError)

    // Non-integer minor units throws
    expect(() =>
      renderPricingJsonLd({
        url: 'https://acme.example.com/pricing',
        items: [
          {
            url: 'https://acme.example.com/pricing/bad',
            title: 'Bad',
            facts: [
              {
                label: 'Price',
                value: { type: 'money', value: { amount: 19.99, currency: 'USD' } },
              },
            ],
          },
        ],
      }),
    ).toThrow(TypeError)
  })
})
