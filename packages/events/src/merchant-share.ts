/**
 * Merchant sharing: the versioned shape Rebilder serves to a marketplace for
 * one business that switched sharing with it on, and the confirmation the
 * marketplace sends back after deleting its copy.
 *
 * What it carries, for that one store only: its listed services, its hours,
 * counts of AI-assistant requests by topic label, and counts of bookings by
 * service, by week and by part of day. What it never carries: customer names
 * or contact details, booking notes, question wording, credentials, calendar
 * connections or busy times, billing, or anything about another store.
 *
 * Strict in both directions: a parser rejects unknown fields, inconsistent
 * totals and anything over the limits, so private data cannot ride along in
 * an extra key. Topic labels are Rebilder's deterministic demand
 * classification (`classifyDemand`), a heuristic over the request, not a
 * reading of anyone's intent.
 */
import type { AvailabilityServiceV1 } from './availability'
import { AVAILABILITY_LIMITS, isIanaTimeZone } from './availability'
import { isPublicCapabilityDomain } from './capabilities'
import type { IntentCategory } from './demand'

export const MERCHANT_SHARE_SCHEMA_VERSION = 1 as const

/** Every demand topic except `unknown`, which is not a topic. */
export const MERCHANT_SHARE_TOPICS = [
  'discovery',
  'product-information',
  'availability',
  'price',
  'delivery',
  'booking',
  'comparison',
  'custom-terms',
  'cancellation',
  'support',
  'checkout',
] as const satisfies readonly Exclude<IntentCategory, 'unknown'>[]
export type MerchantShareTopic = (typeof MERCHANT_SHARE_TOPICS)[number]

/**
 * Local time of the appointment's start, in the business's own zone:
 * morning 05:00–11:59, afternoon 12:00–16:59, evening 17:00–21:59,
 * night 22:00–04:59.
 */
export const PARTS_OF_DAY = ['morning', 'afternoon', 'evening', 'night'] as const
export type PartOfDay = (typeof PARTS_OF_DAY)[number]

export const MERCHANT_SHARE_LIMITS = {
  services: AVAILABILITY_LIMITS.services,
  nameLength: AVAILABILITY_LIMITS.nameLength,
  intervalsPerDay: 12,
  hoursExceptions: 366,
  /** Booking rows grouped by service: every listed service plus removed ones. */
  bookingServices: AVAILABILITY_LIMITS.services + 50,
  bookingWeeks: 32,
  count: 100_000_000,
  demandWindowDays: 30,
  bookingWindowDays: 90,
  /** The largest response body a reader should accept, in bytes. */
  bytes: 256 * 1024,
} as const

const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const
export type MerchantShareWeekday = (typeof WEEKDAYS)[number]

/** 24-hour local times, 'HH:MM'; `closes` is after `opens`. */
export interface MerchantShareIntervalV1 {
  opens: string
  closes: string
}

/** Weekly hours and dated changes. A weekday with no intervals is closed. */
export interface MerchantShareHoursV1 {
  time_zone: string
  weekly: { day: MerchantShareWeekday; intervals: MerchantShareIntervalV1[] }[]
  /** From today on. `closed: true` or the day's own intervals, never both. */
  exceptions: { date: string; closed?: true; intervals?: MerchantShareIntervalV1[] }[]
}

export interface MerchantShareTopicV1 {
  topic: MerchantShareTopic
  /** Requests from AI assistants and agent protocols with this label. */
  asked: number
  /** Of those, the ones the business's sources could not answer. */
  unanswered: number
}

export interface MerchantShareDemandV1 {
  window_days: typeof MERCHANT_SHARE_LIMITS.demandWindowDays
  /** `DEMAND_CLASSIFICATION_VERSION` of the labels counted. */
  classification_version: number
  topics: MerchantShareTopicV1[]
}

/** Each breakdown is a separate total over the same bookings; they are never crossed. */
export interface MerchantShareBookingsV1 {
  window_days: typeof MERCHANT_SHARE_LIMITS.bookingWindowDays
  total: number
  /** `service_id` is null for a service the business has since removed. */
  by_service: { service_id: string | null; name: string; count: number }[]
  /** Monday of the appointment's week, 'YYYY-MM-DD', in the business's zone. */
  by_week: { week_start: string; count: number }[]
  by_part_of_day: { part: PartOfDay; count: number }[]
}

/** Served while sharing is on and no deletion is waiting. */
export interface MerchantShareV1 {
  schema_version: 1
  state: 'shared'
  grant_id: string
  domain: string
  generated_at: string
  services: AvailabilityServiceV1[]
  hours: MerchantShareHoursV1 | null
  demand: MerchantShareDemandV1
  bookings: MerchantShareBookingsV1
}

/** Served instead of data while the business's deletion request is unconfirmed. */
export interface MerchantShareDeletionV1 {
  schema_version: 1
  state: 'deletion_requested'
  grant_id: string
  generated_at: string
  deletion_requested_at: string
}

export type MerchantShareResponseV1 = MerchantShareV1 | MerchantShareDeletionV1

/** The marketplace's confirmation that it deleted everything shared before `deletion_requested_at`. */
export interface MerchantShareDeletionConfirmV1 {
  schema_version: 1
  deletion_requested_at: string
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
const day = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\d$/.test(value) &&
  new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value)
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= max &&
  value === value.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
const count = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MERCHANT_SHARE_LIMITS.count
const clock = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
const distinct = (values: readonly unknown[]) => new Set(values).size === values.length
const sum = (values: readonly { count: number }[]) =>
  values.reduce((total, item) => total + item.count, 0)

function parseService(value: unknown): AvailabilityServiceV1 | null {
  if (
    !record(value) ||
    !only(value, ['id', 'name', 'duration_minutes', 'price_minor', 'currency']) ||
    !identifier(value.id) ||
    !text(value.name, MERCHANT_SHARE_LIMITS.nameLength) ||
    typeof value.duration_minutes !== 'number' ||
    !Number.isSafeInteger(value.duration_minutes) ||
    value.duration_minutes < 1 ||
    value.duration_minutes > 24 * 60
  )
    return null
  const priced = value.price_minor !== undefined || value.currency !== undefined
  if (
    priced &&
    (typeof value.price_minor !== 'number' ||
      !Number.isSafeInteger(value.price_minor) ||
      value.price_minor < 0 ||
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

function parseIntervals(value: unknown): MerchantShareIntervalV1[] | null {
  if (!Array.isArray(value) || value.length > MERCHANT_SHARE_LIMITS.intervalsPerDay) return null
  const intervals: MerchantShareIntervalV1[] = []
  for (const item of value) {
    if (
      !record(item) ||
      !only(item, ['opens', 'closes']) ||
      !clock(item.opens) ||
      !clock(item.closes) ||
      item.closes <= item.opens
    )
      return null
    intervals.push({ opens: item.opens, closes: item.closes })
  }
  return intervals
}

function parseHours(value: unknown): MerchantShareHoursV1 | null | undefined {
  if (value === null) return null
  if (
    !record(value) ||
    !only(value, ['time_zone', 'weekly', 'exceptions']) ||
    !isIanaTimeZone(value.time_zone) ||
    !Array.isArray(value.weekly) ||
    value.weekly.length > WEEKDAYS.length ||
    !Array.isArray(value.exceptions) ||
    value.exceptions.length > MERCHANT_SHARE_LIMITS.hoursExceptions
  )
    return undefined
  const weekly: MerchantShareHoursV1['weekly'] = []
  for (const rule of value.weekly) {
    if (
      !record(rule) ||
      !only(rule, ['day', 'intervals']) ||
      !(WEEKDAYS as readonly unknown[]).includes(rule.day)
    )
      return undefined
    const intervals = parseIntervals(rule.intervals)
    if (intervals === null) return undefined
    weekly.push({ day: rule.day as MerchantShareWeekday, intervals })
  }
  if (!distinct(weekly.map((rule) => rule.day))) return undefined
  const exceptions: MerchantShareHoursV1['exceptions'] = []
  for (const item of value.exceptions) {
    if (!record(item) || !only(item, ['date', 'closed', 'intervals']) || !day(item.date))
      return undefined
    if (item.closed !== undefined) {
      if (item.closed !== true || item.intervals !== undefined) return undefined
      exceptions.push({ date: item.date, closed: true })
      continue
    }
    const intervals = parseIntervals(item.intervals)
    if (intervals === null || intervals.length === 0) return undefined
    exceptions.push({ date: item.date, intervals })
  }
  if (!distinct(exceptions.map((item) => item.date))) return undefined
  return { time_zone: value.time_zone, weekly, exceptions }
}

function parseDemand(value: unknown): MerchantShareDemandV1 | null {
  if (
    !record(value) ||
    !only(value, ['window_days', 'classification_version', 'topics']) ||
    value.window_days !== MERCHANT_SHARE_LIMITS.demandWindowDays ||
    typeof value.classification_version !== 'number' ||
    !Number.isSafeInteger(value.classification_version) ||
    value.classification_version < 1 ||
    value.classification_version > 1000 ||
    !Array.isArray(value.topics) ||
    value.topics.length > MERCHANT_SHARE_TOPICS.length
  )
    return null
  const topics: MerchantShareTopicV1[] = []
  for (const item of value.topics) {
    if (
      !record(item) ||
      !only(item, ['topic', 'asked', 'unanswered']) ||
      !(MERCHANT_SHARE_TOPICS as readonly unknown[]).includes(item.topic) ||
      !count(item.asked) ||
      !count(item.unanswered) ||
      item.unanswered > item.asked
    )
      return null
    topics.push({
      topic: item.topic as MerchantShareTopic,
      asked: item.asked,
      unanswered: item.unanswered,
    })
  }
  if (!distinct(topics.map((item) => item.topic))) return null
  return {
    window_days: MERCHANT_SHARE_LIMITS.demandWindowDays,
    classification_version: value.classification_version,
    topics,
  }
}

function parseBookings(value: unknown): MerchantShareBookingsV1 | null {
  if (
    !record(value) ||
    !only(value, ['window_days', 'total', 'by_service', 'by_week', 'by_part_of_day']) ||
    value.window_days !== MERCHANT_SHARE_LIMITS.bookingWindowDays ||
    !count(value.total) ||
    !Array.isArray(value.by_service) ||
    value.by_service.length > MERCHANT_SHARE_LIMITS.bookingServices ||
    !Array.isArray(value.by_week) ||
    value.by_week.length > MERCHANT_SHARE_LIMITS.bookingWeeks ||
    !Array.isArray(value.by_part_of_day) ||
    value.by_part_of_day.length > PARTS_OF_DAY.length
  )
    return null
  const byService: MerchantShareBookingsV1['by_service'] = []
  for (const item of value.by_service) {
    if (
      !record(item) ||
      !only(item, ['service_id', 'name', 'count']) ||
      !(item.service_id === null || identifier(item.service_id)) ||
      !text(item.name, MERCHANT_SHARE_LIMITS.nameLength) ||
      !count(item.count) ||
      item.count === 0
    )
      return null
    byService.push({
      service_id: item.service_id as string | null,
      name: item.name,
      count: item.count,
    })
  }
  const byWeek: MerchantShareBookingsV1['by_week'] = []
  for (const item of value.by_week) {
    if (
      !record(item) ||
      !only(item, ['week_start', 'count']) ||
      !day(item.week_start) ||
      new Date(`${item.week_start}T00:00:00.000Z`).getUTCDay() !== 1 ||
      !count(item.count) ||
      item.count === 0
    )
      return null
    byWeek.push({ week_start: item.week_start, count: item.count })
  }
  const byPart: MerchantShareBookingsV1['by_part_of_day'] = []
  for (const item of value.by_part_of_day) {
    if (
      !record(item) ||
      !only(item, ['part', 'count']) ||
      !(PARTS_OF_DAY as readonly unknown[]).includes(item.part) ||
      !count(item.count) ||
      item.count === 0
    )
      return null
    byPart.push({ part: item.part as PartOfDay, count: item.count })
  }
  const total = value.total
  if (
    !distinct(byService.map((item) => item.service_id ?? `removed:${item.name}`)) ||
    !distinct(byWeek.map((item) => item.week_start)) ||
    !distinct(byPart.map((item) => item.part)) ||
    sum(byService) !== total ||
    sum(byWeek) !== total ||
    sum(byPart) !== total
  )
    return null
  return {
    window_days: MERCHANT_SHARE_LIMITS.bookingWindowDays,
    total,
    by_service: byService,
    by_week: byWeek,
    by_part_of_day: byPart,
  }
}

/** Strict boundary for what Rebilder serves to the marketplace. `null` for anything out of shape. */
export function parseMerchantShareResponse(value: unknown): MerchantShareResponseV1 | null {
  if (!record(value) || value.schema_version !== 1) return null
  if (value.state === 'deletion_requested') {
    if (
      !only(value, [
        'schema_version',
        'state',
        'grant_id',
        'generated_at',
        'deletion_requested_at',
      ]) ||
      !uuid(value.grant_id) ||
      !instant(value.generated_at) ||
      !instant(value.deletion_requested_at)
    )
      return null
    return {
      schema_version: 1,
      state: 'deletion_requested',
      grant_id: value.grant_id,
      generated_at: value.generated_at,
      deletion_requested_at: value.deletion_requested_at,
    }
  }
  if (
    value.state !== 'shared' ||
    !only(value, [
      'schema_version',
      'state',
      'grant_id',
      'domain',
      'generated_at',
      'services',
      'hours',
      'demand',
      'bookings',
    ]) ||
    !uuid(value.grant_id) ||
    !isPublicCapabilityDomain(value.domain) ||
    !instant(value.generated_at) ||
    !Array.isArray(value.services) ||
    value.services.length > MERCHANT_SHARE_LIMITS.services
  )
    return null
  const services: AvailabilityServiceV1[] = []
  for (const item of value.services) {
    const service = parseService(item)
    if (service === null) return null
    services.push(service)
  }
  if (!distinct(services.map((service) => service.id))) return null
  const hours = parseHours(value.hours)
  const demand = parseDemand(value.demand)
  const bookings = parseBookings(value.bookings)
  if (hours === undefined || demand === null || bookings === null) return null
  return {
    schema_version: 1,
    state: 'shared',
    grant_id: value.grant_id,
    domain: value.domain,
    generated_at: value.generated_at,
    services,
    hours,
    demand,
    bookings,
  }
}

/** Strict boundary for the marketplace's deletion confirmation. */
export function parseMerchantShareDeletionConfirm(
  value: unknown,
): MerchantShareDeletionConfirmV1 | null {
  if (
    !record(value) ||
    !only(value, ['schema_version', 'deletion_requested_at']) ||
    value.schema_version !== 1 ||
    !instant(value.deletion_requested_at)
  )
    return null
  return { schema_version: 1, deletion_requested_at: value.deletion_requested_at }
}
