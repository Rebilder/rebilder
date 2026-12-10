import { describe, expect, it } from 'vitest'
import {
  AVAILABILITY_LIMITS,
  isIanaTimeZone,
  parseAvailabilitySnapshot,
  parseBookingRequest,
  parseBookingResult,
} from '../src/index'

// A loosened copy of a fixture, so a case can break it in ways the types forbid.
type Loose = Record<string, unknown> & {
  services: Record<string, unknown>[]
  slots: Record<string, unknown>[]
  customer: Record<string, unknown>
  booking_endpoint: string
}
const loose = (value: unknown) => value as Loose

const snapshot = () => ({
  schema_version: 1,
  domain: 'salon.com',
  generated_at: '2026-12-09T15:00:00.000Z',
  time_zone: 'America/New_York',
  horizon_days: 14,
  booking: 'instant',
  booking_endpoint: 'https://api.rebilder.com/v1/bookings/salon.com',
  services: [
    { id: 'cut', name: 'Haircut', duration_minutes: 45, price_minor: 6500, currency: 'USD' },
    { id: 'consult', name: 'Consultation', duration_minutes: 15 },
  ],
  slots: [
    { service_id: 'cut', start: '2026-12-15T19:00:00.000Z', end: '2026-12-15T19:45:00.000Z' },
    { service_id: 'consult', start: '2026-12-15T19:00:00.000Z', end: '2026-12-15T19:15:00.000Z' },
  ],
})

const request = () => ({
  schema_version: 1,
  service_id: 'cut',
  start: '2026-12-15T19:00:00.000Z',
  customer: { name: 'Dana Reyes', email: 'dana@example.org', phone: '+1 910 555 0134' },
  note: 'First visit.',
  idempotency_key: 'chat-7f3a9c21',
})

describe('availability snapshot boundary', () => {
  it('accepts a well-formed snapshot unchanged', () => {
    expect(parseAvailabilitySnapshot(snapshot())).toEqual(snapshot())
  })

  it('accepts a snapshot that publishes times without taking bookings', () => {
    const timesOnly: Record<string, unknown> = { ...snapshot(), booking: 'none' }
    delete timesOnly.booking_endpoint
    expect(parseAvailabilitySnapshot(timesOnly)).not.toBeNull()
  })

  it.each([
    ['an unknown top-level field', (s: Loose) => ({ ...s, private_floor: 4000 })],
    [
      'an unknown service field',
      (s: Loose) => ({ ...s, services: [{ ...s.services[0], floor: 1 }] }),
    ],
    ['an unknown slot field', (s: Loose) => ({ ...s, slots: [{ ...s.slots[0], staff: 'x' }] })],
    ['a later schema version', (s: Loose) => ({ ...s, schema_version: 2 })],
    ['a private domain', (s: Loose) => ({ ...s, domain: 'salon.internal' })],
    ['an unknown time zone', (s: Loose) => ({ ...s, time_zone: 'Mars/Olympus' })],
    ['a booking mode with no endpoint', (s: Loose) => ({ ...s, booking_endpoint: undefined })],
    [
      'an endpoint with a query string',
      (s: Loose) => ({ ...s, booking_endpoint: `${s.booking_endpoint}?a=1` }),
    ],
    ['an endpoint when booking is none', (s: Loose) => ({ ...s, booking: 'none' })],
    [
      'a price without a currency',
      (s: Loose) => ({
        ...s,
        services: [{ id: 'cut', name: 'Cut', duration_minutes: 45, price_minor: 1 }],
      }),
    ],
    ['a duplicate service id', (s: Loose) => ({ ...s, services: [s.services[0], s.services[0]] })],
    [
      'a slot for an unknown service',
      (s: Loose) => ({ ...s, slots: [{ ...s.slots[0], service_id: 'colour' }] }),
    ],
    [
      'a slot whose length is not the service length',
      (s: Loose) => ({ ...s, slots: [{ ...s.slots[0], end: '2026-12-15T20:00:00.000Z' }] }),
    ],
    [
      'a slot time that is not a UTC instant',
      (s: Loose) => ({ ...s, slots: [{ ...s.slots[0], start: '2026-12-15T14:00:00-05:00' }] }),
    ],
    [
      'a horizon past the limit',
      (s: Loose) => ({ ...s, horizon_days: AVAILABILITY_LIMITS.horizonDays + 1 }),
    ],
  ])('rejects %s', (_label, change) => {
    expect(parseAvailabilitySnapshot(change(loose(snapshot())))).toBeNull()
  })
})

describe('booking request boundary', () => {
  it('accepts a well-formed request unchanged', () => {
    expect(parseBookingRequest(request())).toEqual(request())
  })

  it('accepts a phone-only or an email-only customer', () => {
    const base = request()
    expect(
      parseBookingRequest({ ...base, customer: { name: 'Dana', phone: '9105550134' } }),
    ).not.toBeNull()
    expect(
      parseBookingRequest({ ...base, customer: { name: 'Dana', email: 'd@example.org' } }),
    ).not.toBeNull()
  })

  it.each([
    ['no contact at all', (r: Loose) => ({ ...r, customer: { name: 'Dana' } })],
    [
      'an unknown customer field',
      (r: Loose) => ({ ...r, customer: { ...r.customer, card: '4242' } }),
    ],
    ['an unknown top-level field', (r: Loose) => ({ ...r, price_cap: 5000 })],
    ['a malformed email', (r: Loose) => ({ ...r, customer: { name: 'Dana', email: 'dana@' } })],
    ['a malformed phone', (r: Loose) => ({ ...r, customer: { name: 'Dana', phone: 'call me' } })],
    ['a short idempotency key', (r: Loose) => ({ ...r, idempotency_key: 'abc' })],
    ['a local start time', (r: Loose) => ({ ...r, start: '2026-12-15 14:00' })],
    [
      'an overlong note',
      (r: Loose) => ({ ...r, note: 'x'.repeat(AVAILABILITY_LIMITS.noteLength + 1) }),
    ],
    [
      'a name with control characters',
      (r: Loose) => ({ ...r, customer: { ...r.customer, name: 'Dana\u0000' } }),
    ],
  ])('rejects %s', (_label, change) => {
    expect(parseBookingRequest(change(loose(request())))).toBeNull()
  })
})

describe('booking result boundary', () => {
  it('round-trips each kind of result', () => {
    const booked = {
      schema_version: 1,
      status: 'booked',
      booking_id: 'bk_01',
      service_id: 'cut',
      start: '2026-12-15T19:00:00.000Z',
      end: '2026-12-15T19:45:00.000Z',
      message: 'Booked: Haircut on Tuesday, December 15 at 2:00 PM.',
    }
    expect(parseBookingResult(booked)).toEqual(booked)
    const taken = { schema_version: 1, status: 'slot_taken', message: 'That time was just taken.' }
    expect(parseBookingResult(taken)).toEqual(taken)
  })

  it('rejects an unknown status and extra fields', () => {
    expect(parseBookingResult({ schema_version: 1, status: 'maybe', message: 'x' })).toBeNull()
    expect(
      parseBookingResult({
        schema_version: 1,
        status: 'booked',
        message: 'x',
        customer_email: 'a@example.com',
      }),
    ).toBeNull()
  })
})

describe('isIanaTimeZone', () => {
  it('knows real zones and refuses made-up ones', () => {
    expect(isIanaTimeZone('Europe/London')).toBe(true)
    expect(isIanaTimeZone('UTC')).toBe(true)
    expect(isIanaTimeZone('Not/AZone')).toBe(false)
    expect(isIanaTimeZone('')).toBe(false)
  })
})
