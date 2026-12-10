/**
 * A business's hours and services as structured data for the page head.
 *
 * The gateway does not touch the site's HTML, so the owner calls
 * `businessJsonLd` while rendering and places each block with `jsonLdScript`.
 * Both are pinned here: the blocks state only what was passed in, and the
 * script text cannot close its element whatever a service is called.
 */
import { describe, expect, it } from 'vitest'
import {
  renderBusinessJsonLd,
  renderLocalBusinessJsonLd,
  renderServiceJsonLd,
} from '@rebilder/render-md'
import { businessJsonLd, jsonLdScript, type DocumentSource, type HoursSpec } from '../src/index'

const hours: HoursSpec = {
  timeZone: 'America/New_York',
  weekly: [
    { day: 'tuesday', intervals: [{ opens: '09:00', closes: '17:00' }] },
    { day: 'sunday', intervals: [] },
  ],
  exceptions: [{ date: '2026-12-25', closed: true, note: 'Christmas Day' }],
}

const haircut: DocumentSource = {
  url: 'https://bloom.example/services/haircut',
  title: 'Haircut',
  kind: 'service',
  summary: 'Wash, cut and style.',
  facts: [
    { label: 'Duration', value: { type: 'number', value: 45, unit: 'minutes' } },
    { label: 'Price', value: { type: 'money', value: { amount: 6500, currency: 'USD' } } },
  ],
}

const business = { name: 'Bloom Salon', url: 'https://bloom.example' }

describe('businessJsonLd', () => {
  it('renders the hours as one LocalBusiness and each service as a Service', () => {
    const blocks = businessJsonLd({ ...business, hours, services: [haircut] })
    expect(blocks).toEqual([
      renderLocalBusinessJsonLd({ ...business, hours }),
      renderServiceJsonLd(haircut, { provider: business }),
    ])
    expect(blocks[0]).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'LocalBusiness',
      name: 'Bloom Salon',
      openingHoursSpecification: [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: 'https://schema.org/Tuesday',
          opens: '09:00',
          closes: '17:00',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: 'https://schema.org/Sunday',
          opens: '00:00',
          closes: '00:00',
        },
      ],
      specialOpeningHoursSpecification: [
        {
          '@type': 'OpeningHoursSpecification',
          validFrom: '2026-12-25',
          validThrough: '2026-12-25',
          opens: '00:00',
          closes: '00:00',
          description: 'Christmas Day',
        },
      ],
    })
    expect(blocks[1]).toMatchObject({
      '@type': 'Service',
      name: 'Haircut',
      offers: { '@type': 'Offer', price: '65.00', priceCurrency: 'USD' },
    })
  })

  it('is the renderer the hosted paths and the WordPress plugin print', () => {
    const source = { ...business, hours, services: [haircut] }
    expect(businessJsonLd(source)).toEqual(renderBusinessJsonLd(source))
  })

  it('states nothing that was not passed in', () => {
    expect(businessJsonLd({})).toEqual([])
    expect(businessJsonLd(business)).toEqual([])
    const [service] = businessJsonLd({
      services: [{ url: 'https://bloom.example', title: 'Colour' }],
    })
    expect(service).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Service',
      url: 'https://bloom.example',
      name: 'Colour',
    })
  })
})

describe('jsonLdScript', () => {
  it('writes a block as JSON that reads back to the same value', () => {
    const [block] = businessJsonLd({ ...business, hours })
    const text = jsonLdScript(block)
    expect(text).not.toBeNull()
    expect(JSON.parse(text!)).toEqual(block)
  })

  it('leaves nothing in the text that can close the script element', () => {
    const hostile = '</script><script>alert(1)</script> & <!-- \u2028\u2029'
    const [block] = businessJsonLd({
      services: [{ url: 'https://bloom.example', title: hostile, summary: hostile }],
    })
    const text = jsonLdScript(block)!
    expect(text).not.toMatch(/[<>&\u2028\u2029]/)
    expect(text).toContain('\\u003C/script\\u003E')
    expect(text).toContain('\\u0026')
    expect(JSON.parse(text)).toEqual(block)
  })

  it('returns null for a value that is not JSON', () => {
    const loop: Record<string, unknown> = {}
    loop.self = loop
    expect(jsonLdScript(loop)).toBeNull()
    expect(jsonLdScript(undefined)).toBeNull()
  })
})
