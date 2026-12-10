import { describe, expect, it } from 'vitest'
import type { DocumentSource, HoursSpec } from '../src/index'
import {
  MAX_BUSINESS_JSONLD_SERVICES,
  renderBusinessJsonLd,
  renderDocumentMarkdown,
  renderLocalBusinessJsonLd,
  renderOpeningHoursJsonLd,
  renderServiceJsonLd,
} from '../src/index'

const hours: HoursSpec = {
  timeZone: 'America/New_York',
  weekly: [
    { day: 'tuesday', intervals: [{ opens: '09:00', closes: '17:00' }] },
    {
      day: 'saturday',
      intervals: [
        { opens: '09:00', closes: '12:00' },
        { opens: '13:00', closes: '16:00' },
      ],
    },
    { day: 'sunday', intervals: [] },
  ],
  exceptions: [
    { date: '2026-12-25', closed: true, note: 'Christmas Day' },
    { date: '2026-12-24', intervals: [{ opens: '09:00', closes: '13:00' }] },
  ],
}

const haircut: DocumentSource = {
  url: 'https://salon.example.com',
  title: 'Haircut',
  kind: 'service',
  summary: 'Wash, cut and style.',
  updated: '2026-12-01T10:00:00Z',
  facts: [
    { label: 'Duration', value: { type: 'number', value: 45, unit: 'minutes' } },
    { label: 'Price', value: { type: 'money', value: { amount: 6500, currency: 'USD' } } },
    { label: 'Opening hours', value: { type: 'hours', value: hours } },
  ],
}

const day = (name: string) => `https://schema.org/${name}`

describe('renderOpeningHoursJsonLd', () => {
  it('emits weekly intervals, a closed weekday as 00:00-00:00, and nothing for an unstated day', () => {
    const out = renderOpeningHoursJsonLd(hours)
    expect(out?.openingHoursSpecification).toEqual([
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: day('Tuesday'),
        opens: '09:00',
        closes: '17:00',
      },
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: day('Saturday'),
        opens: '09:00',
        closes: '12:00',
      },
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: day('Saturday'),
        opens: '13:00',
        closes: '16:00',
      },
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: day('Sunday'),
        opens: '00:00',
        closes: '00:00',
      },
    ])
  })

  it('emits a dated closure and special hours, each valid on its own date', () => {
    expect(renderOpeningHoursJsonLd(hours)?.specialOpeningHoursSpecification).toEqual([
      {
        '@type': 'OpeningHoursSpecification',
        validFrom: '2026-12-25',
        validThrough: '2026-12-25',
        opens: '00:00',
        closes: '00:00',
        description: 'Christmas Day',
      },
      {
        '@type': 'OpeningHoursSpecification',
        validFrom: '2026-12-24',
        validThrough: '2026-12-24',
        opens: '09:00',
        closes: '13:00',
      },
    ])
  })

  it('treats an exception with an empty interval list as closed and one with neither as not stated', () => {
    const out = renderOpeningHoursJsonLd({
      timeZone: 'Europe/London',
      weekly: [],
      exceptions: [
        { date: '2026-01-01', intervals: [] },
        { date: '2026-01-02', note: 'Call first' },
      ],
    })
    expect(out?.specialOpeningHoursSpecification).toEqual([
      {
        '@type': 'OpeningHoursSpecification',
        validFrom: '2026-01-01',
        validThrough: '2026-01-01',
        opens: '00:00',
        closes: '00:00',
      },
    ])
  })

  it('drops an exception with a day that does not exist or a wrapping interval, and keeps the rest', () => {
    const out = renderOpeningHoursJsonLd({
      timeZone: 'Europe/London',
      weekly: [],
      exceptions: [
        { date: '2026-02-31', closed: true },
        { date: '2026-03-01', intervals: [{ opens: '22:00', closes: '02:00' }] },
        { date: '2026-03-02', closed: true },
      ],
    })
    expect(out?.specialOpeningHoursSpecification.map((entry) => entry.validFrom)).toEqual([
      '2026-03-02',
    ])
  })

  it('drops the whole spec when the zone is missing or a weekly interval is malformed', () => {
    expect(renderOpeningHoursJsonLd({ ...hours, timeZone: ' ' })).toBeNull()
    expect(
      renderOpeningHoursJsonLd({
        timeZone: 'Europe/London',
        weekly: [{ day: 'monday', intervals: [{ opens: '9:00', closes: '17:00' }] }],
      }),
    ).toBeNull()
  })
})

describe('renderLocalBusinessJsonLd', () => {
  it('carries name, url, weekly hours and dated hours', () => {
    const out = renderLocalBusinessJsonLd({
      name: 'Main Street Salon',
      url: 'https://salon.example.com',
      hours,
    })
    expect(Object.keys(out)).toEqual([
      '@context',
      '@type',
      'name',
      'url',
      'openingHoursSpecification',
      'specialOpeningHoursSpecification',
    ])
    expect(out['@type']).toBe('LocalBusiness')
    expect(out.openingHoursSpecification).toHaveLength(4)
    expect(out.specialOpeningHoursSpecification).toHaveLength(2)
  })

  it('leaves out a URL outside the scheme allowlist and hours that do not validate', () => {
    expect(
      renderLocalBusinessJsonLd({
        name: 'Salon',
        url: 'javascript:alert(1)',
        hours: { ...hours, timeZone: '' },
      }),
    ).toEqual({ '@context': 'https://schema.org', '@type': 'LocalBusiness', name: 'Salon' })
  })
})

describe('renderServiceJsonLd', () => {
  it('renders a priced service with its offer, hours, duration and provider', () => {
    const out = renderServiceJsonLd(haircut, {
      provider: { name: 'Main Street Salon', url: 'https://salon.example.com' },
    })
    expect(out).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Service',
      url: 'https://salon.example.com',
      name: 'Haircut',
      description: 'Wash, cut and style.',
      provider: {
        '@type': 'LocalBusiness',
        name: 'Main Street Salon',
        url: 'https://salon.example.com',
      },
      offers: {
        '@type': 'Offer',
        price: '65.00',
        priceCurrency: 'USD',
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          price: '65.00',
          priceCurrency: 'USD',
        },
      },
      hoursAvailable: [
        ...renderOpeningHoursJsonLd(hours)!.openingHoursSpecification,
        ...renderOpeningHoursJsonLd(hours)!.specialOpeningHoursSpecification,
      ],
      additionalProperty: [
        { '@type': 'PropertyValue', name: 'Duration', value: 45, unitText: 'minutes' },
      ],
      dateModified: '2026-12-01T10:00:00Z',
    })
  })

  it('emits no offer for a service without a price', () => {
    const out = renderServiceJsonLd({
      ...haircut,
      facts: haircut.facts!.filter((fact) => fact.value.type !== 'money'),
    })
    expect(out.offers).toBeUndefined()
    expect(out.provider).toBeUndefined()
    expect(out.hoursAvailable).toBeDefined()
  })

  it('never emits a price for a range', () => {
    const out = renderServiceJsonLd({
      url: 'https://salon.example.com',
      title: 'Colour',
      facts: [
        {
          label: 'Price',
          value: {
            type: 'money',
            value: { amount: 8000, currency: 'USD' },
            maxValue: { amount: 15000, currency: 'USD' },
          },
        },
      ],
    })
    expect(out.offers).toEqual({
      '@type': 'Offer',
      priceCurrency: 'USD',
      priceSpecification: {
        '@type': 'UnitPriceSpecification',
        minPrice: '80.00',
        maxPrice: '150.00',
        priceCurrency: 'USD',
      },
    })
  })

  it('drops a URL outside the scheme allowlist, an invalid date and invalid hours', () => {
    const out = renderServiceJsonLd({
      url: 'javascript:alert(1)',
      title: 'Haircut',
      updated: '2026-02-31',
      facts: [
        { label: 'Opening hours', value: { type: 'hours', value: { ...hours, timeZone: '' } } },
      ],
    })
    expect(out).toEqual({ '@context': 'https://schema.org', '@type': 'Service', name: 'Haircut' })
  })
})

describe('hours markdown and JSON-LD agree on dates', () => {
  it('drops a dated exception for a day that does not exist from the markdown too', () => {
    const markdown = renderDocumentMarkdown({
      url: 'https://salon.example.com',
      title: 'Salon',
      facts: [
        {
          label: 'Opening hours',
          value: {
            type: 'hours',
            value: {
              timeZone: 'Europe/London',
              weekly: [],
              exceptions: [
                { date: '2026-02-31', closed: true },
                { date: '2026-03-02', closed: true },
              ],
            },
          },
        },
      ],
    })
    expect(markdown).not.toContain('2026-02-31')
    expect(markdown).toContain('| 2026-03-02 | Closed |  |')
  })
})

describe('renderBusinessJsonLd', () => {
  const colour: DocumentSource = {
    url: 'https://salon.example.com',
    title: 'Colour',
    kind: 'service',
    facts: [{ label: 'Colour duration', value: { type: 'number', value: 90, unit: 'minutes' } }],
  }
  const business = { name: 'Bloom Salon', url: 'https://salon.example.com' }

  it('puts the hours on one LocalBusiness, then one Service per service with the business as provider', () => {
    const blocks = renderBusinessJsonLd({ ...business, hours, services: [colour, haircut] })
    expect(blocks).toEqual([
      renderLocalBusinessJsonLd({ ...business, hours }),
      renderServiceJsonLd(colour, { provider: business }),
      renderServiceJsonLd(haircut, { provider: business }),
    ])
    expect(blocks[0]!['@type']).toBe('LocalBusiness')
    expect(blocks[1]).toMatchObject({
      '@type': 'Service',
      name: 'Colour',
      provider: { '@type': 'LocalBusiness', name: 'Bloom Salon', url: 'https://salon.example.com' },
    })
    // The business's hours are stated once; a service keeps only its own.
    expect(blocks[1]).not.toHaveProperty('hoursAvailable')
    expect(blocks[2]).toHaveProperty('hoursAvailable')
  })

  it('has no LocalBusiness block without hours, and none for hours the renderer drops', () => {
    expect(
      renderBusinessJsonLd({ ...business, services: [colour] }).map((b) => b['@type']),
    ).toEqual(['Service'])
    expect(
      renderBusinessJsonLd({
        ...business,
        hours: { ...hours, timeZone: '' },
        services: [colour],
      }).map((b) => b['@type']),
    ).toEqual(['Service'])
    expect(
      renderBusinessJsonLd({ ...business, hours: { timeZone: 'Europe/London', weekly: [] } }),
    ).toEqual([])
  })

  it('states nothing the business did not: no name, no provider, no blocks', () => {
    expect(renderBusinessJsonLd({})).toEqual([])
    expect(renderBusinessJsonLd({ name: 'Bloom Salon', url: 'https://salon.example.com' })).toEqual(
      [],
    )
    const [service] = renderBusinessJsonLd({
      name: '  ',
      url: 'javascript:alert(1)',
      services: [colour],
    })
    expect(service).not.toHaveProperty('provider')
    const [hoursOnly] = renderBusinessJsonLd({ hours })
    expect(hoursOnly).not.toHaveProperty('name')
    expect(hoursOnly).not.toHaveProperty('url')
  })

  it('leaves out a service with a contradictory price range and keeps the rest', () => {
    const broken: DocumentSource = {
      url: 'https://salon.example.com',
      title: 'Broken',
      facts: [
        {
          label: 'Price',
          value: {
            type: 'money',
            value: { amount: 9000, currency: 'USD' },
            maxValue: { amount: 1000, currency: 'USD' },
          },
        },
      ],
    }
    expect(renderBusinessJsonLd({ services: [broken, colour] }).map((b) => b.name)).toEqual([
      'Colour',
    ])
  })

  it('cuts a long list of services, in order', () => {
    const many = Array.from({ length: MAX_BUSINESS_JSONLD_SERVICES + 5 }, (_, i) => ({
      url: 'https://salon.example.com',
      title: `Service ${String(i + 1)}`,
    }))
    const blocks = renderBusinessJsonLd({ services: many })
    expect(blocks).toHaveLength(MAX_BUSINESS_JSONLD_SERVICES)
    expect(blocks.at(-1)!.name).toBe(`Service ${String(MAX_BUSINESS_JSONLD_SERVICES)}`)
  })
})
