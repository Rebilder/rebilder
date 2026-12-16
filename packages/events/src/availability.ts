/**
 * Public, versioned shapes for the two service-business capabilities:
 * `availability.read` (a snapshot of services and open times) and
 * `booking.create` (a booking request and its result).
 *
 * Strict in both directions: a parser rejects unknown fields rather than
 * passing private data through. Nothing here grants authority to book.
 */
import { isPublicCapabilityDomain, normalizeCapabilityEndpoint } from './capabilities'

export const AVAILABILITY_SCHEMA_VERSION = 1 as const

export const AVAILABILITY_LIMITS = {
  services: 200,
  slots: 4000,
  horizonDays: 62,
  nameLength: 200,
  noteLength: 1000,
  messageLength: 500,
} as const

/**
 * What happens when an agent books:
 * - `instant`: the request can go directly to the booking system. Customer
 *   confirmation or provider approval may still be required.
 * - `request`: the business confirms each request.
 * - `none`: open times are published but no booking is taken here.
 */
export const AVAILABILITY_BOOKING_MODES = ['instant', 'request', 'none'] as const
export type AvailabilityBookingMode = (typeof AVAILABILITY_BOOKING_MODES)[number]

export interface AvailabilityServiceV1 {
  id: string
  name: string
  duration_minutes: number
  /** Minor units of `currency`. Both present or both absent. */
  price_minor?: number
  currency?: string
}

/** Half-open: `start` inclusive, `end` exclusive. UTC instants. */
export interface AvailabilitySlotV1 {
  service_id: string
  start: string
  end: string
}

export interface AvailabilitySnapshotV1 {
  schema_version: 1
  domain: string
  generated_at: string
  /** IANA zone the business works in, for showing times to a customer. */
  time_zone: string
  horizon_days: number
  booking: AvailabilityBookingMode
  /** Where a `BookingRequestV1` is sent. Present unless `booking` is `none`. */
  booking_endpoint?: string
  services: AvailabilityServiceV1[]
  slots: AvailabilitySlotV1[]
}

export interface BookingCustomerV1 {
  name: string
  /** At least one of `email` and `phone`. */
  email?: string
  phone?: string
}

export interface BookingRequestV1 {
  schema_version: 1
  service_id: string
  start: string
  customer: BookingCustomerV1
  note?: string
  /** The same key always names the same booking; a retry never makes a second one. */
  idempotency_key: string
}

/**
 * - `booked`: in the business's system now.
 * - `awaiting_owner`: sent to the business. Its decision may be known only there.
 * - `awaiting_customer`: the customer confirms from a message sent to them.
 * - `slot_taken`: the time went between the availability read and the booking.
 * - `rejected`: the request cannot be taken as sent (unknown service, bad contact).
 * - `unavailable`: booking or its result is unavailable. A provider may have
 *   created the booking. Follow the message before retrying.
 */
export const BOOKING_RESULT_STATUSES = [
  'booked',
  'awaiting_owner',
  'awaiting_customer',
  'slot_taken',
  'rejected',
  'unavailable',
] as const
export type BookingResultStatus = (typeof BOOKING_RESULT_STATUSES)[number]

export interface BookingResultV1 {
  schema_version: 1
  status: BookingResultStatus
  booking_id?: string
  service_id?: string
  start?: string
  end?: string
  /** One plain sentence an assistant can pass on to the customer. */
  message: string
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
const instant = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value)
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= max &&
  value === value.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
const wholeNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

/** True for a zone the runtime knows. `UTC` is accepted. */
export function isIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function parseService(value: unknown): AvailabilityServiceV1 | null {
  if (
    !record(value) ||
    !only(value, ['id', 'name', 'duration_minutes', 'price_minor', 'currency']) ||
    !identifier(value.id) ||
    !text(value.name, AVAILABILITY_LIMITS.nameLength) ||
    !wholeNumber(value.duration_minutes, 1, 24 * 60)
  )
    return null
  const priced = value.price_minor !== undefined || value.currency !== undefined
  if (
    priced &&
    (!wholeNumber(value.price_minor, 0, Number.MAX_SAFE_INTEGER) ||
      typeof value.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(value.currency))
  )
    return null
  return {
    id: value.id,
    name: value.name,
    duration_minutes: value.duration_minutes,
    ...(priced
      ? { price_minor: value.price_minor as number, currency: value.currency as string }
      : {}),
  }
}

/** Strict export boundary for `availability.read`. `null` for anything out of shape. */
export function parseAvailabilitySnapshot(value: unknown): AvailabilitySnapshotV1 | null {
  if (
    !record(value) ||
    !only(value, [
      'schema_version',
      'domain',
      'generated_at',
      'time_zone',
      'horizon_days',
      'booking',
      'booking_endpoint',
      'services',
      'slots',
    ]) ||
    value.schema_version !== 1 ||
    !isPublicCapabilityDomain(value.domain) ||
    !instant(value.generated_at) ||
    !isIanaTimeZone(value.time_zone) ||
    !wholeNumber(value.horizon_days, 1, AVAILABILITY_LIMITS.horizonDays) ||
    !(AVAILABILITY_BOOKING_MODES as readonly unknown[]).includes(value.booking) ||
    !Array.isArray(value.services) ||
    value.services.length > AVAILABILITY_LIMITS.services ||
    !Array.isArray(value.slots) ||
    value.slots.length > AVAILABILITY_LIMITS.slots
  )
    return null
  const booking = value.booking as AvailabilityBookingMode
  if (booking === 'none' ? value.booking_endpoint !== undefined : !value.booking_endpoint)
    return null
  if (
    value.booking_endpoint !== undefined &&
    normalizeCapabilityEndpoint(value.booking_endpoint) !== value.booking_endpoint
  )
    return null

  const services: AvailabilityServiceV1[] = []
  const durations = new Map<string, number>()
  for (const item of value.services) {
    const service = parseService(item)
    if (!service || durations.has(service.id)) return null
    durations.set(service.id, service.duration_minutes)
    services.push(service)
  }

  const slots: AvailabilitySlotV1[] = []
  for (const item of value.slots) {
    if (
      !record(item) ||
      !only(item, ['service_id', 'start', 'end']) ||
      !identifier(item.service_id) ||
      !instant(item.start) ||
      !instant(item.end)
    )
      return null
    const minutes = durations.get(item.service_id)
    if (minutes === undefined || Date.parse(item.end) - Date.parse(item.start) !== minutes * 60_000)
      return null
    slots.push({ service_id: item.service_id, start: item.start, end: item.end })
  }

  return {
    schema_version: 1,
    domain: value.domain,
    generated_at: value.generated_at,
    time_zone: value.time_zone,
    horizon_days: value.horizon_days,
    booking,
    ...(value.booking_endpoint !== undefined
      ? { booking_endpoint: value.booking_endpoint as string }
      : {}),
    services,
    slots,
  }
}

/** A deliverable-looking address: one @, a local part, and a dotted host of plain labels. */
function isEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254) return false
  const at = value.indexOf('@')
  if (at < 1 || at !== value.lastIndexOf('@')) return false
  const local = value.slice(0, at)
  const labels = value.slice(at + 1).split('.')
  return (
    local.length <= 64 &&
    /^[^\s<>"'\\]+$/.test(local) &&
    labels.length >= 2 &&
    labels.every((label) => /^[A-Za-z0-9-]{1,63}$/.test(label) && !/^-|-$/.test(label)) &&
    /^[A-Za-z]{2,24}$/.test(labels[labels.length - 1] ?? '')
  )
}
const PHONE = /^\+?[0-9][0-9 ().-]{5,22}[0-9]$/

/** Strict intake boundary for `booking.create`. `null` for anything out of shape. */
export function parseBookingRequest(value: unknown): BookingRequestV1 | null {
  if (
    !record(value) ||
    !only(value, [
      'schema_version',
      'service_id',
      'start',
      'customer',
      'note',
      'idempotency_key',
    ]) ||
    value.schema_version !== 1 ||
    !identifier(value.service_id) ||
    !instant(value.start) ||
    typeof value.idempotency_key !== 'string' ||
    !/^[A-Za-z0-9._:-]{8,128}$/.test(value.idempotency_key) ||
    (value.note !== undefined && !text(value.note, AVAILABILITY_LIMITS.noteLength))
  )
    return null
  const customer = value.customer
  if (
    !record(customer) ||
    !only(customer, ['name', 'email', 'phone']) ||
    !text(customer.name, AVAILABILITY_LIMITS.nameLength) ||
    (customer.email === undefined && customer.phone === undefined) ||
    (customer.email !== undefined && !isEmail(customer.email)) ||
    (customer.phone !== undefined &&
      (typeof customer.phone !== 'string' || !PHONE.test(customer.phone)))
  )
    return null
  return {
    schema_version: 1,
    service_id: value.service_id,
    start: value.start,
    customer: {
      name: customer.name,
      ...(customer.email !== undefined ? { email: customer.email as string } : {}),
      ...(customer.phone !== undefined ? { phone: customer.phone as string } : {}),
    },
    ...(value.note !== undefined ? { note: value.note as string } : {}),
    idempotency_key: value.idempotency_key,
  }
}

/** Strict boundary for a booking result read by another service. */
export function parseBookingResult(value: unknown): BookingResultV1 | null {
  if (
    !record(value) ||
    !only(value, [
      'schema_version',
      'status',
      'booking_id',
      'service_id',
      'start',
      'end',
      'message',
    ]) ||
    value.schema_version !== 1 ||
    !(BOOKING_RESULT_STATUSES as readonly unknown[]).includes(value.status) ||
    !text(value.message, AVAILABILITY_LIMITS.messageLength) ||
    (value.booking_id !== undefined && !identifier(value.booking_id)) ||
    (value.service_id !== undefined && !identifier(value.service_id)) ||
    (value.start !== undefined && !instant(value.start)) ||
    (value.end !== undefined && !instant(value.end))
  )
    return null
  return {
    schema_version: 1,
    status: value.status as BookingResultStatus,
    ...(value.booking_id !== undefined ? { booking_id: value.booking_id as string } : {}),
    ...(value.service_id !== undefined ? { service_id: value.service_id as string } : {}),
    ...(value.start !== undefined ? { start: value.start as string } : {}),
    ...(value.end !== undefined ? { end: value.end as string } : {}),
    message: value.message,
  }
}
