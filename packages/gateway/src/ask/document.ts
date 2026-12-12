import { formatMoney } from '@rebilder/render-md'

/** Ordinary GETs from software often accept HTML too. Only switch on a
 * document navigation or an explicit format. POST and HEAD stay untouched. */
export function wantsAskDocument(request: Request): boolean {
  if (request.method !== 'GET' || request.headers.has('x-rebilder-connect')) return false
  const params = new URL(request.url).searchParams
  if (params.has('mode')) return false
  const format = params.get('format')
  if (format !== null) return format.trim().toLowerCase() === 'html'
  const accept = request.headers.get('accept')?.trim() ?? ''
  return request.headers.get('sec-fetch-dest') === 'document' &&
    /^text\/html\b/i.test(accept) && !/\b(?:application\/json|text\/markdown)\b/i.test(accept)
}

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

type Item = Record<string, unknown>
function record(item: unknown): item is Item {
  return !!item && typeof item === 'object' && !Array.isArray(item)
}
function list(items: unknown, limit: number): Item[] {
  return Array.isArray(items) ? items.slice(0, limit).filter(record) : []
}

function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw) ||
      /[\\\s]/.test(raw)) return null
  try {
    const url = new URL(raw)
    return url.port || url.password || url.username || url.hash ? null : url
  } catch {
    return null
  }
}

function hostKey(host: string): string {
  return host.toLowerCase().replace(/^www\./, '')
}

/** A public page on this business's site. No checkout, API, session,
 * arbitrary URL parameters or third-party redirect as a next step. */
function page(raw: unknown, hosts: string[]): URL | null {
  const url = safeUrl(raw)
  if (!url || url.search || !hosts.includes(hostKey(url.hostname))) return null
  try {
    const path = decodeURIComponent(url.pathname)
    if (/[%\\]|\/\//.test(path) ||
      /\/(?:api|ask|mcp|auth|admin|(?:my-)?accounts?|checkout|cart|confirm|delete|login|log-?out|orders?|pay|redirect|sign-?out|unsubscribe|wp-admin|wp-json|wp-login\.php)(?:\/|$)/i.test(path)) return null
    return url
  } catch {
    return null
  }
}

/** The only off-site destination is a public review page, never the API
 * endpoint for sending a reservation. Keep times bound to their service. */
function review(raw: unknown, service?: unknown, start?: unknown): URL | null {
  const url = safeUrl(raw)
  if (!url || url.origin !== 'https://api.rebilder.com' ||
    !/^\/v1\/bookings\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\/request$/i.test(url.pathname)) return null
  if (service === undefined || start === undefined) return url.search ? null : url
  const params = url.searchParams
  return params.size === 2 && params.get('service') === service && params.get('start') === start
    ? url : null
}

function link(url: URL, label: string): string {
  return `<a rel="noreferrer" href="${escape(url.href)}">${escape(label)}</a>`
}

function calendar(times: Item): string {
  const blocks: string[] = []
  const enabled = times.booking === 'request' || times.booking === 'instant'
  const schedule = enabled && review(times.schedule_url)
  for (const item of list(times.services, 3)) {
    if (typeof item.name !== 'string') continue
    const labels = [item.name]
    if (typeof item.duration_minutes === 'number') labels.push(`${item.duration_minutes} min`)
    if (typeof item.price_minor === 'number' && typeof item.currency === 'string') {
      try {
        labels.push(formatMoney({ amount: item.price_minor, currency: item.currency }))
      } catch { /* An invalid amount or currency cannot be quoted. */ }
    }
    const slots: string[] = []
    for (const time of list(item.times, 5)) {
      if (typeof time.local !== 'string') continue
      const dest = enabled && typeof item.id === 'string' && typeof time.start === 'string'
        ? review(time.request_url, item.id, time.start) : null
      const exact = dest && (!schedule || dest.pathname === schedule.pathname)
      slots.push(exact ? link(dest, time.local) : `<span>${escape(time.local)}</span>`)
    }
    if (slots.length) blocks.push(`<p>${escape(labels.join(' · '))}</p><div class="actions">${slots.join('')}</div>`)
  }
  const zone = typeof times.time_zone === 'string' ? ' · ' + escape(times.time_zone) : ''
  const note = times.booking === 'request' ? 'The business confirms each request.'
    : enabled ? 'Opening a time lets you review it before booking.' : 'These times are for reference.'
  return `<section><h2>Open times${zone}</h2>
${blocks.join('') || '<p>No matching times right now.</p>'}
<small>${note}</small>${schedule ? '<p>' + link(schedule, 'Check the full schedule') + '</p>' : ''}</section>`
}

const style = `*{box-sizing:border-box}
body{margin:0;background:#f5f6f0;color:#172e2a;font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
main{width:min(100% - 2rem,40rem);margin:clamp(1.5rem,7vw,5.5rem) auto}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.6rem;padding:0 .4rem 1.2rem;font-weight:650}
article{border:1px solid #d7dfd7;border-radius:1.45rem;background:#fff;padding:clamp(1.15rem,5vw,2.35rem);box-shadow:0 .6rem 2.5rem #112d230a}
h1,h2,p{margin:0}h1{font-size:clamp(1.6rem,4vw,2rem);letter-spacing:-.04em;line-height:1.18}h2,label{font-size:1rem;font-weight:650}h1+p{font-size:1.1rem;white-space:pre-line;margin-top:1rem}
section{border-top:1px solid #dfe4db;margin-top:1.5rem;padding-top:1.25rem}
small,footer{display:block;color:#50645c;font-size:.85rem;font-weight:400}section small,footer,p+p{margin-top:.65rem}
a{color:#124f44;text-underline-offset:.21em}a,button{touch-action:manipulation}
form,.actions{display:flex;flex-wrap:wrap;gap:.65rem;margin-top:.8rem}
input,button,.actions a{font:inherit;min-height:2.9rem;padding:.65rem 1rem;border-radius:.9rem;border:1px solid #8ca198}
input{flex:1 1 15rem;min-width:0;width:100%;color:inherit}
button,.actions a{display:inline-flex;justify-content:center;align-items:center;border:none;background:#154d41;color:white;cursor:pointer;font-weight:600;text-decoration:none}
button{flex:1 0 auto}button:hover,.actions a:hover{background:#0c372e}
:focus-visible{outline:3px solid #be631b;outline-offset:3px}ul{padding-left:1.3rem;margin:.65rem 0 0}li+li{margin-top:.6rem}
section h2+p,.actions+p,small+p{margin-top:.85rem}`

/** Render only the public fields of one NLWeb answer. The host and any
 * additional verified storefront hostname come from the caller's routing
 * context. The answer cannot choose its own allowed domains.
 * Omit the answer for an empty question form. The current URL keeps the
 * configured route (including a proxy prefix) without copying its parameters. */
export function askDocumentResponse(
  host: string,
  answer?: unknown,
  options: { sourceHost?: string; attribution?: boolean } = {},
): Response | null {
  if (answer !== undefined && (!record(answer) || answer.protocol !== 'nlweb/0.5' ||
      typeof answer.query !== 'string' || !Array.isArray(answer.results) ||
      typeof answer.status !== 'string' || !['answered', 'partial', 'unanswered'].includes(answer.status))) return null

  const reply = record(answer) ? answer : undefined
  const question = typeof reply?.query === 'string' ? reply.query.slice(0, 500) : ''
  const hosts = [hostKey(host)]
  if (options.sourceHost) hosts.push(hostKey(options.sourceHost))
  const seen = new Set<string>()
  const actions: string[] = []
  const sources: string[] = []
  const times = record(reply?.open_times) ? reply.open_times : null
  const destinations = record(reply?.actions) ? reply.actions : {}
  for (const item of [destinations.handoff, ...list(destinations.links, 4)]) {
    if (!record(item) || typeof item.label !== 'string' || !item.label.trim()) continue
    const url = page(item.url, hosts) ?? (item.kind === 'book' && review(item.url))
    if (!url || seen.has(url.href)) continue
    seen.add(url.href)
    actions.push(link(url, item.label))
  }
  for (const source of list(reply?.results, 8)) {
    const url = page(source.url, hosts)
    if (!url || seen.has(url.href) || typeof source.name !== 'string' || !source.name.trim()) continue
    seen.add(url.href)
    sources.push('<li>' + link(url, source.name) + '</li>')
  }

  const message = typeof reply?.answer === 'string' && reply.status !== 'unanswered' ? reply.answer.trim() : ''
  const title = !reply ? 'Ask a question' : !message && times ? 'Check availability'
    : !message ? 'No answer yet' : reply.status === 'partial' ? 'What we know so far' : 'Your answer'
  const intro = !reply ? 'Ask about a service, a price or where to book.'
    : message || (times ? '' : 'This site has no published answer to that question. Try asking about a specific product or service.')
  const label = question ? 'Edit your question or ask another' : 'Your question'
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${escape(host)}</title><style>${style}</style></head><body>
<main><header><a href="/" rel="noreferrer">${escape(host)}</a><small>Public answers</small></header>
<article><h1>${title}</h1>${intro ? '<p>' + escape(intro) + '</p>' : ''}
${times ? calendar(times) : ''}
${actions.length ? '<div class="actions">' + actions.join('') + '</div>' : ''}
<section><label for="q">${label}</label>
<form method="get" autocomplete="off">
<input id="q" type="search" name="q" maxlength="500" required aria-describedby="privacy" value="${escape(question)}">
<input type="hidden" name="format" value="html"><button type="submit">Ask</button></form>
<small id="privacy">Questions appear in the address and may be shown to the business. Leave out private details.</small></section>
${sources.length ? '<section><h2>Sources</h2><ul>' + sources.join('') + '</ul></section>' : ''}
</article>
${options.attribution ? '<footer>Verified answers via <a href="https://rebilder.com" rel="noreferrer">Rebilder</a></footer>' : ''}
</main></body></html>`
  return new Response(body, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
    'x-content-type-options': 'nosniff',
    vary: 'Accept, Sec-Fetch-Dest',
  } })
}
