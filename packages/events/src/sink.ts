/**
 * Event sinks — the Phase 1 edge emission client (ROADMAP.md § Phase 1:
 * "packages/events schema + edge emission").
 *
 * Design rules:
 * - Observation must never break serving: emit() never throws, flush()/close()
 *   never reject, failed batches are DROPPED (reported via onError), and the
 *   queue is capped so memory is bounded.
 * - Edge-safe: web-standard fetch/setTimeout only, zero dependencies, no
 *   Node-only APIs.
 */
import type { RebilderEventV0 } from './types'
import { explainEventV0 } from './validate'

export interface HttpEventSinkOptions {
  /** Ingest base URL, e.g. `https://api.rebilder.com` — the sink POSTs to `${url}/v1/events`. */
  url: string
  /** Sent as `Authorization: Bearer <apiKey>`. */
  apiKey: string
  /** Flush as soon as the queue reaches this many events. Default 20. */
  maxBatch?: number
  /** Flush timer interval while the queue is non-empty. Default 2000. */
  flushIntervalMs?: number
  /** Per-request timeout in milliseconds for ingest POSTs. Default 5000. */
  timeoutMs?: number
  /** Fetch implementation, injectable for tests. Default `globalThis.fetch`. */
  fetchImpl?: typeof fetch
  /**
   * Optional background lifetime hook (e.g. Cloudflare Workers `ctx.waitUntil`
   * or Next.js `after`) so auto-flushes complete after a serverless response.
   */
  waitUntil?: (promise: Promise<unknown>) => void
  /**
   * When true, drop human events locally and only transmit agent/crawler/protocol
   * telemetry to cut ingest volume on high-traffic human sites.
   */
  agentsOnly?: boolean
  /**
   * Optional sampling rate in `[0, 1]` applied only to `requester.kind === 'human'`
   * events. Agent, crawler, and protocol events are always emitted at 100%.
   */
  sampleHumanRate?: number
  /**
   * Called whenever an event or batch is dropped (invalid event, transport
   * failure after retry, 4xx rejection, queue overflow, emit after close).
   * Default logs via `console.warn`. Synchronous errors and rejected promises
   * from this callback never interrupt serving or trigger a second report.
   */
  onError?: (err: unknown) => void
}

export interface EventSink {
  /** Synchronous enqueue. Invalid events are dropped via onError, never thrown. */
  emit(event: RebilderEventV0): void
  /** Send the queue now. Resolves even on failure (failed batches are dropped). */
  flush(): Promise<void>
  /** Flush remaining events and stop the timer. Later emit() calls are dropped. */
  close(): Promise<void>
}

/** Hard queue bound — beyond this, the oldest event is dropped (via onError). */
const QUEUE_CAP = 1000
/** Maximum events per POST matching POST /v1/events MAX_BATCH (500). */
const MAX_HTTP_BATCH = 500
/** Includes the JSON envelope, separators and escaped UTF-8 values. */
const MAX_BODY_BYTES = 262_144
/** Default per-request fetch timeout so a stalled socket cannot wedge flush(). */
const DEFAULT_TIMEOUT_MS = 5000
/** One retry after this delay for network errors / 5xx; then the batch is dropped. */
const RETRY_DELAY_MS = 500

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// A callback typed as returning void can still be async. Observe failures
// without waiting for a logger or an edge host to finish its own work.
function containRejection(result: unknown): void {
  if (result !== undefined) void Promise.resolve(result).catch(() => {})
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {})
  } catch {
    /* ignore body cancellation errors on synthetic test responses */
  }
}

/**
 * The edge emission client. Batches events and POSTs them to
 * `${url}/v1/events` (wire protocol: see README.md § Wire protocol).
 *
 * Compatible with the gateway's fire-and-forget `onEvent` hook:
 * `onEvent: (event) => sink.emit(event)`.
 */
export function createHttpEventSink(options: HttpEventSinkOptions): EventSink {
  const maxBatch = options.maxBatch ?? 20
  const flushIntervalMs = options.flushIntervalMs ?? 2000
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const agentsOnly = options.agentsOnly === true
  const sampleHumanRate =
    options.sampleHumanRate === undefined
      ? undefined
      : Math.max(0, Math.min(1, options.sampleHumanRate))
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const onError = options.onError ?? ((err: unknown) => console.warn('[rebilder-events]', err))
  const endpoint = `${options.url.replace(/\/+$/, '')}/v1/events`

  let queue: RebilderEventV0[] = []
  let scheduled: {
    timer: ReturnType<typeof setTimeout>
    done: Promise<void>
    resolve: (work: Promise<void>) => void
  } | null = null
  let closed = false
  /** Serializes sends: each flush chains behind the previous one. Never rejects. */
  let chain: Promise<void> = Promise.resolve()

  function report(err: unknown): void {
    try {
      containRejection(onError(err))
    } catch {
      /* the sink never rethrows into the caller */
    }
  }

  function keepAlive(promise: Promise<unknown>): void {
    if (options.waitUntil === undefined) return
    try {
      containRejection(options.waitUntil(promise))
    } catch {
      /* waitUntil must never break serving */
    }
  }

  function scheduleFlush(): void {
    if (scheduled === null) {
      let resolve!: (work: Promise<void>) => void
      const done = new Promise<void>((finish) => {
        resolve = finish
      })
      const timer = setTimeout(() => {
        void flush()
      }, flushIntervalMs)
      scheduled = { timer, done, resolve }
    }
    // Register in the caller's request context before it can return.
    keepAlive(scheduled.done)
  }

  /** Sends one HTTP chunk (<= MAX_HTTP_BATCH). Never throws: every failure ends in report() + drop. */
  async function sendChunk(batch: string[]): Promise<void> {
    const body = `{"events":[${batch.join(',')}]}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await delay(RETRY_DELAY_MS)
      let response: Response
      try {
        const signal =
          timeoutMs > 0 &&
          typeof AbortSignal !== 'undefined' &&
          typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(timeoutMs)
            : undefined
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            'Content-Type': 'application/json',
          },
          body,
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (err) {
        // Network error: one retry, then drop.
        if (attempt === 0) continue
        report(
          new Error(
            `event batch dropped (${batch.length} events): network error after retry: ${String(err)}`,
          ),
        )
        return
      }
      cancelBody(response)
      // Success contract: 202 { "accepted": n }. Any 2xx is treated as accepted.
      if (response.ok) return
      // 5xx: one retry, then drop.
      if (response.status >= 500 && attempt === 0) continue
      // 4xx (bad key / bad payload): drop immediately, no retry.
      report(
        new Error(
          `event batch dropped (${batch.length} events): ingest responded ${response.status}${
            response.status >= 500 ? ' after retry' : ''
          }`,
        ),
      )
      return
    }
  }

  async function sendBatch(batch: RebilderEventV0[]): Promise<void> {
    const encoder = new TextEncoder()
    const envelope = '{"events":[]}'.length
    let bytes = envelope
    let chunk: string[] = []
    for (const event of batch) {
      let encoded: string | undefined
      try {
        encoded = JSON.stringify(event)
      } catch {
        // A circular reference or a BigInt should not discard its neighbors.
      }
      if (encoded === undefined) {
        report(new Error('event dropped: unserializable'))
        continue
      }
      const size = encoder.encode(encoded).byteLength
      if (size + envelope > MAX_BODY_BYTES) {
        report(new Error(`event dropped: exceeds the ${MAX_BODY_BYTES}-byte ingest limit`))
        continue
      }
      if (chunk.length && (chunk.length === MAX_HTTP_BATCH || bytes + 1 + size > MAX_BODY_BYTES)) {
        await sendChunk(chunk)
        chunk = []
        bytes = envelope
      }
      bytes += size + (chunk.length ? 1 : 0)
      chunk.push(encoded)
    }
    if (chunk.length) await sendChunk(chunk)
  }

  function flush(): Promise<void> {
    const pending = scheduled
    if (pending !== null) {
      clearTimeout(pending.timer)
      scheduled = null
    }
    const run = chain.then(async () => {
      if (queue.length === 0) return
      const batch = queue
      queue = []
      try {
        await sendBatch(batch)
      } catch (err) {
        // sendBatch never throws; belt-and-braces so flush() always resolves.
        report(err)
      }
    })
    chain = run
    pending?.resolve(run)
    return run
  }

  return {
    emit(event: RebilderEventV0): void {
      if (closed) {
        report(new Error('event dropped: emit() after close()'))
        return
      }
      if (event?.requester?.kind === 'human' && event?.response?.path !== 'protocol') {
        if (agentsOnly) return
        if (sampleHumanRate !== undefined && Math.random() >= sampleHumanRate) return
      }
      const problem = explainEventV0(event)
      if (problem !== null) {
        report(new Error(`event dropped: invalid RebilderEventV0: ${problem}`))
        return
      }
      if (queue.length >= QUEUE_CAP) {
        queue.shift()
        report(new Error(`event queue full (cap ${QUEUE_CAP}): oldest event dropped`))
      }
      queue.push(event)
      if (queue.length >= maxBatch) {
        keepAlive(flush())
      } else {
        scheduleFlush()
      }
    },
    flush,
    async close(): Promise<void> {
      closed = true
      await flush()
    },
  }
}

/**
 * Console sink: logs each event as one structured line via `console.info`
 * (`[rebilder-event] {json}`), for a host whose log drain already collects
 * structured lines. Upgrade path: swap for createHttpEventSink when you want
 * events delivered to an ingest endpoint; the event shape is identical.
 */
export function createConsoleEventSink(): EventSink {
  return {
    emit(event: RebilderEventV0): void {
      try {
        console.info(`[rebilder-event] ${JSON.stringify(event)}`)
      } catch {
        /* observation must never break the caller */
      }
    },
    flush(): Promise<void> {
      return Promise.resolve()
    },
    close(): Promise<void> {
      return Promise.resolve()
    },
  }
}
