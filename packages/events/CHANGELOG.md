# @rebilder/events changelog

Notable changes to `@rebilder/events`. Schema changes are versioned and additive: a removed field needs a new schema version and a migration note here. Dates are the day each version reached npm.

Versions 0.3.0 and 0.4.0 were never published. Their changes first reached npm in 0.5.0 and are listed there.

## 0.13.0 (2026-12-16)

- Export `isPersonalLookup` and `isServiceInformation` and screen personal account or order lookups out of `scrubQueryText` so private lookup prompts are excluded from recorded demand queries.
- Export `comparableReportedValues`, `currencyDecimals`, `formatReportedValue`, `groupReportedValues`, and `ReportedValue` for currency-safe reported order and goal summaries.
- Enforce a 256 KiB JSON payload ceiling per HTTP batch in `createHttpEventSink`, and isolate async rejections in `onError` and `waitUntil` callbacks so telemetry never interrupts serving.
- Restrict `ClientEventV0.ref` to the external HTTP(S) origin only (no credentials, path, query, or fragment) and clarify `BookingResultV1` statuses when provider confirmation is required.

## 0.12.0 (2026-12-10)

- Add the public `AvailabilitySnapshotV1` shape and strict parser for `availability.read`: services, open times as UTC instants, the business's time zone and how booking works. Snapshots reject unknown fields, slots for unknown services and slots whose length differs from the service.
- Add `BookingRequestV1` and `BookingResultV1` with strict parsers for `booking.create`. A request carries one service, one start, the customer's name with an email or phone, and an idempotency key. Existing events remain valid.
- `buildProtocolIntentSignals` names the capability of the MCP booking tools: `mcp.check_availability` records `requested_capability: 'availability.read'` and `mcp.book_appointment` records `'booking.create'`. Existing events remain valid.
- Add `MerchantShareResponseV1` and `MerchantShareDeletionConfirmV1` with strict parsers, the shape a Rebilder business shares with a marketplace when it turns sharing with it on: its services, hours, request counts by demand topic and booking counts by service, week and part of day. It carries no customer details or question wording. Parsers reject unknown fields, totals that do not add up and anything over `MERCHANT_SHARE_LIMITS`. Existing events remain valid.

## 0.11.0 (2026-12-07)

- Add optional `HttpEventSinkOptions` fields for serverless and high-traffic deployments: `timeoutMs` (default 5,000 ms via `AbortSignal.timeout`), `waitUntil` (background lifetime hook for Workers/Next.js), `agentsOnly` (drop human events locally), and `sampleHumanRate` (sample `[0, 1]` of human events while always emitting agent, crawler, and protocol traffic).
- Split flushed HTTP batches into chunks of at most 500 events to match `/v1/events` ingest limits and cancel response bodies after reading status.
- Fix the `sources.document` snippet in `README.md`.

## 0.10.0 (2026-12-02)

- Add `buildAskIntentSignals` (plus `ASK_SIGNAL_STATUSES`, `ASK_SIGNAL_CHANNELS`, `ASK_COMMERCIAL_INTENTS`, and their TypeScript types) for additive ask intent reporting across `/ask`, MCP `ask_business`, A2A `ask-business`, and search interception.
- Reuses `scrubQueryText` fail-closed PII screening and records only bounded public-safe demand fields (`ask_status`, `ask_channel`, `commercial_intent_hint`, `tool`, `query`, `query_param`, `result_count`). Existing events remain valid.

## 0.9.0 (2026-11-30)

- Agent events can include a requester bot token and purpose, and the observed HTTP response status.
- Classifies referrals from `copilot.com` as `copilot`. Microsoft's Copilot moved there from `copilot.microsoft.com`, which still counts.

## 0.8.0 (2026-10-07)

- Add `classifyDemand` and `demandSignals`: deterministic commercial-interest and observed-gap classification from requester, query, tool, source and coverage. Classification version 2 also accepts explicit requested/missing capabilities and failed or unsupported actions. Installation diagnostics, policy denials, human visits and crawler traffic do not count as unfulfilled commercial demand.
- Add the public `CapabilitySnapshotV1` vocabulary and strict parser. Ten information/action identifiers carry declared, verified, unavailable or unknown evidence. Snapshots reject unknown fields and unsafe endpoint addresses; declarations never grant authority to act.
- Add optional capability/action fields to the intent header channel, with finite-value validation. Existing events remain valid.
- Add optional `outcome.booking`, `outcome.quote`, `outcome.action_completed`, and paired `outcome.order_value_minor`/`currency` fields. Minor-unit values must be non-negative safe integers. Legacy `order_value` remains accepted without normalization or inferred currency conversion.

## 0.7.1 (2026-10-06)

- The source code is public at https://github.com/rebilder/rebilder/tree/main/packages/events. `repository` and `bugs` point there, and issues and pull requests are welcome.

## 0.7.0 (2026-09-28)

- **Requires Node.js 22 or later.** `engines.node` moves from `>=20.11.0` to `>=22`; Node.js 20 reached end of life in April 2026. Edge runtimes are unaffected.
- The README now says plainly that `@rebilder/gateway` calls this package at runtime, not only for its types. Better package description and keywords. This changelog now ships in the package and has been corrected to match what npm actually published.

## 0.6.0 (2026-09-13)

- Additive, optional `response.profile_id`, `response.profile_version` and `response.compatibility_runtime` record the markdown presentation the gateway actually served. Existing events stay valid. They identify the presentation, not a downstream model.

## 0.5.0 (2026-08-26)

Additive. No field removed, made required or narrowed; every earlier event stays valid.

- **`'denied'` on `ResponsePathV0`.** The site's own agent access policy refused the request with `403`, or `429` for a rate limit. It is its own path so a policy's effect is visible rather than folded into `html-variant`. An exhaustive `switch` over `ResponsePathV0` stops compiling until it handles `'denied'`, which is the intended way to find out.
- **Intent signals.** Well-known keys for `request.intent_signals` (`query`, `query_param`, `referrer_platform`, `utm_source`, `utm_medium`, `tool`, `result_count`) and the helpers that produce them: `scrubQueryText` (drops any query that could carry personal data, never partially redacts), `classifyReferrerPlatform`, `extractUrlIntentSignals`, `buildProtocolIntentSignals`, and the intent header helpers. `request.url` stays filtered to a short parameter allowlist.
- **`ClientEventV0`**, the wire type of the Rebilder Tag page-view beacon: `{ store, path, ref?, wd? }`. It is a separate type from `RebilderEventV0`, because a page view in a browser is a different observation from a request the gateway served.

## 0.2.1 (2026-08-11)

- Package metadata points at rebilder.com for help instead of a private repository. No code change.

## 0.2.0 (2026-08-10)

First release.

- `RebilderEventV0`: who asked (`requester`), what they asked for (`request`), how the gateway answered (`response`), and an optional later `outcome`.
- `response.source` names the source that answered, and `response.coverage` (`sourced`, `unsourced`, `not-applicable`) separates "an agent asked and no source had the page" from a person getting HTML.
- `validateEventV0` and `assertEventV0`: hand-written structural validation that accepts unknown extra keys.
- `createHttpEventSink`: batches (20 events or 2 seconds), a 1,000-event queue, one retry on network errors and 5xx, and it never throws. `createConsoleEventSink` writes one line per event.
- No runtime dependencies; runs on edge runtimes.
