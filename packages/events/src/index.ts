/**
 * @rebilder/events — THE observation-layer contract. See README.md.
 *
 * v0 event schema (frozen, additive-only) + structural runtime validation +
 * the Phase 1 edge emission client (ROADMAP.md § Phase 1: "packages/events
 * schema + edge emission"). Zero runtime dependencies, edge-safe.
 *
 * Schema rules (project conventions):
 * - All emission uses these types exclusively. Never ad-hoc analytics calls.
 * - Changes are versioned and additive; removing a field requires a
 *   migration note in this package's CHANGELOG.
 */
export const EVENTS_PACKAGE_STATUS =
  'phase 1 — v0 contract + validation + emission sinks; schema changes are versioned and additive'

// The v0 type contract (frozen; additive-only).
export type {
  RequesterKindV0,
  RequesterPlatformV0,
  RequesterPurposeV0,
  ResponsePathV0,
  ResponseSourceV0,
  ResponseCoverageV0,
  RebilderEventRequesterV0,
  RebilderEventRequestV0,
  RebilderEventResponseV0,
  RebilderEventOutcomeV0,
  RebilderEventV0,
} from './types'

// Structural runtime validation.
export { EVENTS_SCHEMA_VERSION, validateEventV0, assertEventV0 } from './validate'

// Reported order and goal values, shared by Console and weekly summaries.
export {
  comparableReportedValues,
  currencyDecimals,
  formatReportedValue,
  groupReportedValues,
} from './reported-values'
export type { ReportedValue } from './reported-values'

// Intent-signal extraction (v0.4 + additive v0.5 ask signals) — the shared
// implementation every emitter uses to populate request.intent_signals with
// the well-known keys.
export {
  INTENT_QUERY_MAX_LENGTH,
  SEARCH_QUERY_PARAMS,
  ASK_SIGNAL_STATUSES,
  ASK_SIGNAL_CHANNELS,
  ASK_COMMERCIAL_INTENTS,
  INTENT_HEADER_TOOL,
  INTENT_HEADER_QUERY,
  INTENT_HEADER_RESULTS,
  INTENT_HEADER_CAPABILITY,
  INTENT_HEADER_MISSING,
  INTENT_HEADER_ACTION,
  scrubQueryText,
  classifyReferrerPlatform,
  extractUrlIntentSignals,
  buildProtocolIntentSignals,
  buildAskIntentSignals,
  stampIntentSignalHeaders,
  readIntentSignalHeaders,
  stripIntentSignalHeaders,
} from './intent'
export type {
  AskSignalStatus,
  AskSignalChannel,
  AskCommercialIntent,
  BuildAskIntentSignalsArgs,
} from './intent'

// Emission sinks (edge client + console fallback).
export type { EventSink, HttpEventSinkOptions } from './sink'
export { createHttpEventSink, createConsoleEventSink } from './sink'

// The Rebilder Tag wire contract (v0.5, additive) — a browser pageview
// beacon, a DIFFERENT observation from RebilderEventV0, which stays frozen.
export type { ClientEventV0 } from './client'

// Deterministic commercial-demand interpretation over the existing event contract.
export { DEMAND_CLASSIFICATION_VERSION, classifyDemand, demandSignals } from './demand'
export type { IntentCategory, DemandGap, DemandObservation, DemandClassification } from './demand'

export {
  CAPABILITY_SCHEMA_VERSION,
  CAPABILITIES,
  ACTION_STATUSES,
  isCapabilityId,
  isPublicCapabilityDomain,
  normalizeCapabilityEndpoint,
  parseCapabilitySnapshot,
  capabilitySignals,
} from './capabilities'
export type {
  CapabilityId,
  CapabilityStatus,
  CapabilityV1,
  CapabilitySnapshotV1,
  ActionStatus,
} from './capabilities'

// Service-business capabilities: the availability snapshot served for
// `availability.read` and the request/result pair for `booking.create`.
export {
  AVAILABILITY_SCHEMA_VERSION,
  AVAILABILITY_LIMITS,
  AVAILABILITY_BOOKING_MODES,
  BOOKING_RESULT_STATUSES,
  isIanaTimeZone,
  parseAvailabilitySnapshot,
  parseBookingRequest,
  parseBookingResult,
} from './availability'
export type {
  AvailabilityBookingMode,
  AvailabilityServiceV1,
  AvailabilitySlotV1,
  AvailabilitySnapshotV1,
  BookingCustomerV1,
  BookingRequestV1,
  BookingResultStatus,
  BookingResultV1,
} from './availability'

// Merchant sharing: what Rebilder serves to a marketplace for one business
// that switched sharing with it on, and the marketplace's confirmation after
// deleting its copy.
export {
  MERCHANT_SHARE_SCHEMA_VERSION,
  MERCHANT_SHARE_TOPICS,
  MERCHANT_SHARE_LIMITS,
  PARTS_OF_DAY,
  parseMerchantShareResponse,
  parseMerchantShareDeletionConfirm,
} from './merchant-share'
export type {
  MerchantShareTopic,
  PartOfDay,
  MerchantShareWeekday,
  MerchantShareIntervalV1,
  MerchantShareHoursV1,
  MerchantShareTopicV1,
  MerchantShareDemandV1,
  MerchantShareBookingsV1,
  MerchantShareV1,
  MerchantShareDeletionV1,
  MerchantShareResponseV1,
  MerchantShareDeletionConfirmV1,
} from './merchant-share'

export { isPersonalLookup, isServiceInformation } from './personal-lookup'
