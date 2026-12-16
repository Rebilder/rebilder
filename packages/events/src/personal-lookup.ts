/** Shared by public Ask and every intent emitter. A question about an
 * existing transaction must not look like demand for a new one. */
const RECORD =
  /\b(?:appointments?|bookings?|reservations?|sessions?|class|classes|orders?|purchases?|checkout|deliver(?:y|ies)|shipping|shipments?|parcels?|packages?|payments?|invoices?|receipts?|deposits?|refunds?|charges?|transactions?|cards?|balances?|subscriptions?|accounts?)\b/

function statusWords(text: string) {
  return text
    .toLowerCase()
    .replace(/['’]s\b/g, ' is')
    .replace(/[^\p{L}\d#]+/gu, ' ')
    .trim()
}

function asksForInstructions(q: string) {
  return /\b(?:how|where) (?:can|do|would|should|could) (?:i|we|you|customers?) (?:find|view|get my|get our|get a copy|access|check|track|download|look up|verify|confirm|manage|change|cancel|reschedule|update|pay|print|request)\b/.test(
    q,
  )
}

/** A request to look up the caller's record cannot be fulfilled from
 * public fact cards. A request for instructions or published terms can. */
export function isPersonalLookup(question: string): boolean {
  const q = statusWords(question)
  if (asksForInstructions(q) || /\b(?:policy|policies|usually|generally|typically)\b/.test(q))
    return false
  // A hypothetical change or a policy about future charges is public.
  // A question about what actually happened needs the personal record.
  if (
    /^when (?:will|would|do) you (?:charge|debit) (?:my|our) (?:credit |debit |prepaid )?card\b/.test(
      q,
    )
  )
    return false
  if (/^(?:if |what if |what happens if |what happens to .+ if )/.test(q)) return false
  if (
    /^(?:can|could|may) (?:i|we) (?:have|get) (?:my|our) (?:order|package|parcel) (?:shipped|sent|delivered)\b/.test(
      q,
    )
  )
    return false
  if (
    /^when (?:is|will) (?:my|our) (?:credit |debit |prepaid )?card (?:be )?(?:charged|debited)\b/.test(
      q,
    )
  )
    return false

  if (
    /\b(?:did (?:i|we) (?:book|reserve|schedule|order|purchase|buy|pay|spend)|have (?:i|we) (?:paid|booked|ordered|reserved)|(?:am i|are we) (?:booked|scheduled|confirmed)|(?:was i|were we|have i been|have we been) (?:billed|charged|refunded)|(?:did|have) you (?:charge|bill|refund) (?:me|us))\b/.test(
      q,
    )
  )
    return true
  if (
    /\bdo (?:i|we) have (?:a |an |any )?(?:appointment|booking|reservation|order|session)\b/.test(q)
  )
    return true
  if (
    /\b(?:check|confirm|show|find|tell me) (?:what|when|how much) (?:i|we) (?:ordered|paid|booked|bought)\b/.test(
      q,
    )
  )
    return true

  if (/\bwill (?:my|our) .+ if (?:i|we) (?:order|buy|pay|place|check out)\b/.test(q)) return false
  // Customers also name the item itself. Only a past or expected
  // dispatch for a particular owner needs a private shipment record.
  // Requests to arrange shipping and public mailing policies stay public.
  if (
    (/\b(?:did|have|has|had|were|was|will) (?:my|our) .+ (?:sent|mailed|posted|shipped|dispatched|delivered|arrived|arrive|ship)\b/.test(
      q,
    ) &&
      !/\b(?:i|we) sent\b/.test(q)) ||
    /\b(?:did|have|had) you (?:already )?(?:send|sent|mail|mailed|post|posted|ship|shipped|dispatch|dispatched|deliver|delivered) (?:my|our) \w/.test(
      q,
    )
  )
    return true

  // "When does my appointment start?" refers to the caller's existing
  // visit. Keep general prices, booking deadlines and arrival instructions
  // available by requiring both a personal subject and a specific outcome.
  const timing = /\b(?:when|(?:what|which) (?:time|day|date)) (?:do|does|did) (.+)$/.exec(q)?.[1]
  if (timing) {
    const own = /^(?:my|our) /.test(timing)
    const numbered =
      /\b(?:appointment|booking|reservation|order) (?:number |id |reference )?#?\d/.test(timing)
    const subject = numbered ? timing.replace(/ (?:number |id |reference )?#?\d+\b/g, '') : timing
    if (
      (own || numbered) &&
      /\b(?:appointments?|bookings?|reservations?|lessons?|sessions?|class|classes|orders?|deliver(?:y|ies)|shipments?|parcels?|packages?) (?:start|begin|end|finish|take place|arrive|ship|leave)\b/.test(
        subject,
      )
    )
      return true
  }
  if (
    /\bhow much did (?:my|our) /.test(q) &&
    /\b(?:appointments?|bookings?|reservations?|lessons?|sessions?|class|classes|orders?|purchases?|deliver(?:y|ies)) cost\b/.test(
      q,
    )
  )
    return true

  if (!RECORD.test(q)) return false
  const reference =
    /\b(?:appointment|booking|reservation|order|payment|invoice|transaction) (?:number |id |reference )?#?\d/.test(
      q,
    )
  if (!reference && !/\b(?:my|our|mine|ours)\b/.test(q)) return false
  return (
    /\b(?:status|confirmed|cancelled|canceled|approved|declined|received|shipped|dispatched|delivered|refunded|charged|debited|paid|sent|completed?|processed|scheduled|pending|go through|went through|gone through)\b/.test(
      q,
    ) ||
    /\b(?:where|when|what time|which day|what day|what date|how much) (?:is|are|was|were|will)\b/.test(
      q,
    ) ||
    /\bwhat is (?:my|our) (?:current |outstanding |remaining )?(?:balance|(?:booking|order|invoice|payment|reservation) (?:reference|total|number|id))\b/.test(
      q,
    ) ||
    /\b(?:check(?! in\b| out\b)|look up|pull up|find|show|track|locate|confirm|verify|did you|have you|has my|has our)\b/.test(
      q,
    )
  )
}

/** A visitor looking for a receipt or a price does not need a second
 * checkout or a new appointment. Keep explicit requests for a new one. */
export function isServiceInformation(question: string) {
  if (isPersonalLookup(question)) return true
  const q = statusWords(question)
  if (!RECORD.test(q)) return false
  if (
    /\b(?:book me|can (?:i|we) (?:book|get an appointment)|take me to checkout|buy now)\b/.test(q)
  )
    return false
  return (
    asksForInstructions(q) ||
    (/^(?:what|which|how|is|are|do|does)\b/.test(q) &&
      /\b(?:policy|policies|price|costs?|fees?|what happens if)\b/.test(q))
  )
}
