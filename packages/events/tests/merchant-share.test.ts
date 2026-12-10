import { describe, expect, it } from 'vitest'
import {
  MERCHANT_SHARE_LIMITS,
  MERCHANT_SHARE_TOPICS,
  parseMerchantShareDeletionConfirm,
  parseMerchantShareResponse,
} from '../src/index'

// Fixtures are reshaped freely to build malformed inputs for the parser.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>

const shared = (): Loose => ({
  schema_version: 1,
  state: 'shared',
  grant_id: '0b7b9d6e-1d5a-4f0e-9c0e-8f3f3a1f2b10',
  domain: 'salon.com',
  generated_at: '2026-12-10T12:00:00.000Z',
  services: [
    { id: 'svc-cut', name: 'Haircut', duration_minutes: 45, price_minor: 6500, currency: 'USD' },
    { id: 'svc-consult', name: 'Consultation', duration_minutes: 15 },
  ],
  hours: {
    time_zone: 'America/New_York',
    weekly: [
      { day: 'monday', intervals: [{ opens: '09:00', closes: '17:00' }] },
      { day: 'sunday', intervals: [] },
    ],
    exceptions: [
      { date: '2026-12-25', closed: true },
      { date: '2026-12-31', intervals: [{ opens: '09:00', closes: '12:00' }] },
    ],
  },
  demand: {
    window_days: 30,
    classification_version: 2,
    topics: [
      { topic: 'booking', asked: 12, unanswered: 3 },
      { topic: 'price', asked: 4, unanswered: 0 },
    ],
  },
  bookings: {
    window_days: 90,
    total: 3,
    by_service: [
      { service_id: 'svc-cut', name: 'Haircut', count: 2 },
      { service_id: null, name: 'Beard trim', count: 1 },
    ],
    by_week: [
      { week_start: '2026-11-30', count: 1 },
      { week_start: '2026-12-07', count: 2 },
    ],
    by_part_of_day: [
      { part: 'morning', count: 2 },
      { part: 'evening', count: 1 },
    ],
  },
})

const deletion = (): Loose => ({
  schema_version: 1,
  state: 'deletion_requested',
  grant_id: '0b7b9d6e-1d5a-4f0e-9c0e-8f3f3a1f2b10',
  generated_at: '2026-12-10T12:00:00.000Z',
  deletion_requested_at: '2026-12-10T11:59:00.000Z',
})

describe('parseMerchantShareResponse', () => {
  it('accepts a shared set and returns an equal copy', () => {
    const value = shared()
    expect(parseMerchantShareResponse(value)).toEqual(value)
    expect(parseMerchantShareResponse({ ...value, hours: null })).toEqual({ ...value, hours: null })
  })

  it('accepts a deletion notice', () => {
    expect(parseMerchantShareResponse(deletion())).toEqual(deletion())
  })

  it('covers every demand topic except unknown', () => {
    expect(MERCHANT_SHARE_TOPICS).not.toContain('unknown')
    expect(MERCHANT_SHARE_TOPICS).toHaveLength(11)
  })

  const broken: [string, (value: Loose) => void][] = [
    ['an unknown top-level field', (v) => (v.customers = [])],
    ['a customer on a booking group', (v) => (v.bookings.by_service[0].customer_email = 'a@example.com')],
    ['question wording on a topic', (v) => (v.demand.topics[0].query = 'can I book at 5')],
    ['an unknown topic', (v) => (v.demand.topics[0].topic = 'unknown')],
    ['a repeated topic', (v) => (v.demand.topics[1].topic = 'booking')],
    ['more unanswered than asked', (v) => (v.demand.topics[1].unanswered = 5)],
    ['another demand window', (v) => (v.demand.window_days = 7)],
    ['a negative count', (v) => (v.demand.topics[0].asked = -1)],
    ['a fractional count', (v) => (v.demand.topics[0].asked = 1.5)],
    ['a total that the services do not add up to', (v) => (v.bookings.total = 4)],
    ['weeks that do not add up', (v) => (v.bookings.by_week[0].count = 2)],
    ['parts of day that do not add up', (v) => v.bookings.by_part_of_day.pop()],
    ['a week that does not start on Monday', (v) => (v.bookings.by_week[0].week_start = '2026-12-01')],
    ['a zero-count group', (v) => (v.bookings.by_week.push({ week_start: '2026-12-14', count: 0 }))],
    ['an unknown part of day', (v) => (v.bookings.by_part_of_day[0].part = 'dawn')],
    ['a service with an unknown field', (v) => (v.services[0].description = 'Private note')],
    ['a price without a currency', (v) => delete v.services[0].currency],
    ['a repeated service', (v) => (v.services[1].id = 'svc-cut')],
    ['hours with a note', (v) => (v.hours.note = 'Ring the bell')],
    ['hours in an unknown zone', (v) => (v.hours.time_zone = 'Mars/Olympus')],
    ['an interval that closes before it opens', (v) => (v.hours.weekly[0].intervals[0].closes = '08:00')],
    ['a closed exception with intervals', (v) => (v.hours.exceptions[0].intervals = [{ opens: '09:00', closes: '10:00' }])],
    ['a repeated weekday', (v) => (v.hours.weekly[1].day = 'monday')],
    ['an invalid date', (v) => (v.hours.exceptions[0].date = '2026-02-30')],
    ['a grant id that is not a uuid', (v) => (v.grant_id = 'grant-1')],
    ['a private domain', (v) => (v.domain = 'salon.local')],
    ['another schema version', (v) => (v.schema_version = 2)],
    ['another state', (v) => (v.state = 'paused')],
    ['a local time for generated_at', (v) => (v.generated_at = '2026-12-10T12:00:00+01:00')],
  ]
  for (const [name, breakIt] of broken) {
    it(`rejects ${name}`, () => {
      const value = shared()
      breakIt(value)
      expect(parseMerchantShareResponse(value)).toBeNull()
    })
  }

  it('rejects lists over the limits', () => {
    const many = shared()
    many.services = Array.from({ length: MERCHANT_SHARE_LIMITS.services + 1 }, (_, i) => ({
      id: `svc-${i}`,
      name: `Service ${i}`,
      duration_minutes: 30,
    }))
    expect(parseMerchantShareResponse(many)).toBeNull()
    const weeks = shared()
    weeks.bookings.by_week = Array.from({ length: MERCHANT_SHARE_LIMITS.bookingWeeks + 1 }, () => ({
      week_start: '2026-11-30',
      count: 1,
    }))
    expect(parseMerchantShareResponse(weeks)).toBeNull()
  })

  it('rejects a deletion notice that carries data', () => {
    expect(parseMerchantShareResponse({ ...deletion(), services: [] })).toBeNull()
    expect(parseMerchantShareResponse({ ...deletion(), deletion_requested_at: null })).toBeNull()
  })

  it('rejects anything that is not an object', () => {
    for (const value of [null, undefined, 'shared', 1, [], [shared()]])
      expect(parseMerchantShareResponse(value)).toBeNull()
  })
})

describe('parseMerchantShareDeletionConfirm', () => {
  it('accepts the request time it confirms', () => {
    const value = { schema_version: 1, deletion_requested_at: '2026-12-10T11:59:00.000Z' }
    expect(parseMerchantShareDeletionConfirm(value)).toEqual(value)
  })

  it('rejects anything else', () => {
    for (const value of [
      {},
      { schema_version: 1 },
      { schema_version: 2, deletion_requested_at: '2026-12-10T11:59:00.000Z' },
      { schema_version: 1, deletion_requested_at: '2026-12-10' },
      { schema_version: 1, deletion_requested_at: '2026-12-10T11:59:00.000Z', grant_id: 'x' },
    ])
      expect(parseMerchantShareDeletionConfirm(value)).toBeNull()
  })
})
