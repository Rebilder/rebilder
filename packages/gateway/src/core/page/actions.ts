import type { ActionSource } from '@rebilder/render-md'
import { MAX_HTML_CHARS, parsePage, type PageElement, type PageNode } from './html'

/**
 * Preserve a few destinations that a visitor sees in the site's navigation.
 * Match both the visible label and the entire public path. An action is only
 * a link to a page. Never turn a form, a command URL or JS into an action.
 */
const labels = {
  'docs': /^(?:docs|documentation|developer docs|developer documentation|product documentation|developer guides?|read (?:the )?docs|view (?:the )?docs|getting started|quick ?start|developers|developer portal)$/i,
  'api-reference': /^(?:(?:read |view )?(?:the )?api (?:docs|documentation|reference|guide)|reference|api reference guide)$/i,
  'release-notes': /^(?:change ?log|release notes|product updates)$/i,
  'research': /^(?:research|our research|research reports|publications|research publications|published studies|studies|reports|datasets|data sets)$/i,
  'specifications': /^(?:(?:product |technical )?(?:specifications|specs|data sheets?|datasheets?)|spec sheets?)$/i,
  book: /^(?:book|schedule|reserve)(?: now| online)?$|^(?:book|schedule|reserve) (?:a |an |your )?(?:call|demo|visit|room|table|tour|service|appointment|consultation)$|^(?:reservations?|check availability|view (?:open times|availability)|find a time)$/i,
  quote:
    /^(?:get|request|ask for) (?:a |an |your )?(?:free |custom )?(?:quote|estimate|proposal)$|^(?:quote|estimate|proposal|custom orders|special requests)$/i,
  contact:
    /^(?:contact(?: us| sales| the team)?|talk to (?:us|sales|our team)|get in touch|enquire|inquire)$/i,
  help: /^(?:help|support|(?:help|support) cent(?:er|re)|get help|get support|help and support)$/i,
  visit: /^(?:visit(?: us)?|plan (?:a|your) visit|visitor information)$/i,
  volunteer: /^(?:volunteer(?: with us| opportunities)?|volunteering|become a volunteer|ways to volunteer)$/i,
  admissions: /^(?:admissions?|how to apply|admissions information|apply for admission)$/i,
  accessibility: /^(?:accessibility|accessibility information|accessible entrance)$/i,
  'library-card': /^(?:get |get a |get your |apply for |apply for a |apply for your |)library cards?$|^get a card$/i,
  browse:
    /^(?:shop(?: now| all)|(?:view |view our |see |see our )(?:pricing|prices|plans|rates|menu|rooms|services|products|catalog))$/i,
}

const paths = {
  book: /^(?:book(?:ing|ings|-(?:now|online|a-call|a-demo|a-room|a-table|a-visit|a-tour|a-consultation|an-appointment))?|schedule(?:-a-(?:call|demo|visit))?|appointments?|reserve|reservations?|availability|check-availability|consultation|demo)$/,
  quote:
    /^(?:(?:request-a-|get-a-|get-an-|request-an-)?(?:quote|estimate|proposal)|special-requests|custom-orders|contact|contact-us|rfq)$/,
  contact: /^(?:contact(?:-us|-sales)?|talk-to-sales|get-in-touch|enquire|inquire)$/,
  browse:
    /^(?:shop|shop-all|pricing|prices|plans|rates|menu|rooms|services|products|catalog|collections\/all)$/,
}

const kinds = Object.keys(paths) as (keyof typeof paths)[]

// The preview, homepage link and installed gateway use one list. A matched
// path alone never authorizes a read. Callers also check the visible link,
// origin, access rules and page content.
const guides = {
  'docs': /^(?:docs|documentation|developers?|developer-portal|developer-docs|quickstart|getting-started|(?:docs|developers|documentation)\/(?:quickstart|getting-started|introduction|guides))$/,
  'api-reference': /^(?:api-docs|api-documentation|api-reference|(?:developers|docs|documentation)\/(?:api|api-reference|api-docs|reference|api\/reference))$/,
  'release-notes': /^(?:docs\/)?(?:release-notes|changelog|product-updates)$/,
  'research': /^(?:research|publications|studies|reports|research-reports|datasets|research\/(?:publications|reports|datasets))$/,
  'specifications': /^(?:(?:product-|technical-)?(?:specs|specifications|data-sheets|datasheets)|spec-sheets|products\/(?:specifications|specs|datasheets))$/,
  help: /^(?:help|support|(?:help|support)-cent(?:er|re)|get-help|get-support)$/,
  visit: /^(?:visit(?:-us)?|plan-your-visit|visitor-information|visit\/plan-your-visit)$/,
  volunteer: /^(?:get-involved\/)?(?:volunteer|volunteer-opportunities|volunteering)$/,
  admissions: /^(?:admissions?|how-to-apply|admissions\/how-to-apply)$/,
  accessibility: /^(?:visit\/|about\/)?(?:accessibility|accessible-entrance)$/,
  'library-card': /^(?:library\/|services\/|using-the-library\/)?(?:library-cards?|get-a-library-card|get-a-card)$/,
}
type Guide = keyof typeof guides
const guideKinds = Object.keys(guides) as Guide[]

export function publicGuideKind(pathname: string): Guide | undefined {
  if (!pathname.startsWith('/') || pathname.includes('//')) return undefined
  const path = pathname.slice(1).toLowerCase().replace(/\/$/, '')
    .replace(/^en\/|^en-[a-z]{2}\//, '').replace(/^pages\//, '')
  return guideKinds.find((key) => guides[key].test(path))
}

/** Only links back to this origin, with no state or credentials. */
export function publicPageAction(text: string, href: string, base: URL): ActionSource | null {
  if (!href || href.length > 500 || text.length > 80) return null
  const label = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ *[→↗›»]$/, '')
    .trim()
  if (!label || !/^[a-z ]+$/i.test(label)) return null
  const raw = href.trim()
  if (!raw || /[?#%\\\s@]/.test(raw) || raw.startsWith('//') || raw.includes('..')) return null
  let target: URL
  try {
    target = new URL(raw, base)
  } catch {
    return null
  }
  if (
    target.protocol !== 'https:' ||
    target.origin !== base.origin ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    target.pathname.replace(/\/$/, '') === base.pathname.replace(/\/$/, '') ||
    target.pathname.includes('//')
  )
    return null
  const path = target.pathname
    .toLowerCase()
    .slice(1)
    .replace(/\/$/, '')
    .replace(/^pages\//, '')
  const guide = publicGuideKind(target.pathname)
  const kind = guide ?? kinds.find((key) => labels[key].test(label) && paths[key].test(path))
  if (guide && (!labels[guide].test(label) ||
    (guide === 'library-card' && !/library/i.test(label + ' ' + target.pathname)))) return null
  if (!kind) return null
  return { label, url: target.href, kind: kind === 'browse' ? 'other' : kind }
}

function collector(base: URL, requested?: Guide) {
  const links: ActionSource[] = []
  const seen = new Set<string>()
  return {
    links,
    add(text: string, href: string) {
      if (links.length === 4) return
      const link = publicPageAction(text, href, base)
      if (!link || (requested && link.kind !== requested)) return
      const key = link.url.replace(/\/$/, '')
      if (seen.has(key)) return
      seen.add(key)
      links.push(link)
    },
  }
}

function excluded({ name, attrs }: PageElement) {
  return (
    name === 'article' ||
    name === 'blockquote' ||
    name === 'pre' ||
    name === 'code' ||
    name === 'form' ||
    attrs['hidden'] !== undefined ||
    attrs['skip-action'] !== undefined ||
    attrs['display'] === 'none' ||
    attrs['aria-hidden']?.trim().toLowerCase() === 'true' ||
    attrs['data-rebilder-skip'] !== undefined ||
    attrs['data-nosnippet'] !== undefined
  )
}

function visibleLabel(nodes: PageNode[]): string {
  let out = ''
  function append(children: PageNode[]) {
    for (const child of children) {
      if (out.length > 80) return
      if (typeof child === 'string') out += child.slice(0, 81)
      else if (!excluded(child)) append(child.children)
    }
  }
  append(nodes)
  return out
}

export function navigationActions(root: PageElement, base: URL, requested?: Guide): ActionSource[] {
  const found = collector(base, requested)
  function walk(element: PageElement, inNav: boolean) {
    if (excluded(element) || found.links.length === 4) return
    const { name, attrs } = element
    const role = attrs['role']?.trim().toLowerCase()
    if (name === 'a') {
      if (inNav && attrs['href']) {
        found.add(visibleLabel(element.children), attrs['href'])
      }
      return
    }
    const nav =
      inNav ||
      name === 'header' ||
      name === 'nav' ||
      name === 'footer' ||
      role === 'navigation' ||
      role === 'banner' ||
      role === 'contentinfo'
    for (const child of element.children) {
      if (typeof child !== 'string') walk(child, nav)
    }
  }
  walk(root, false)
  return found.links
}

/** Recover the gateway's own Actions section when indexing a served copy. */
function markdownActions(body: string, base: URL, requested?: Guide): ActionSource[] {
  const found = collector(base, requested)
  let section = false
  let mayHaveNote = false
  for (const line of body.slice(0, 64_000).split(/\r?\n/)) {
    // Only the front of a generated document. Ignore examples in prose and code.
    if (line.startsWith('```') || line.startsWith('~~~')) break
    if (line === '## Actions' && !section) {
      section = true
      continue
    }
    if (!section) continue
    // renderDocumentMarkdown can put one indented note under any link.
    // The note is prose, never another destination or a code sample.
    const isNote = mayHaveNote && line.startsWith('  - ')
    mayHaveNote = false
    if (isNote) {
      if (/^  - \s*(?:```|~~~)/.test(line)) break
      continue
    }
    if (!line) continue
    if (!line.startsWith('- [') || line.length > 600) break
    const close = line.indexOf('](')
    if (close < 4 || !line.endsWith(')')) continue
    mayHaveNote = true
    found.add(line.slice(3, close), line.slice(close + 2, -1))
    if (found.links.length === 4) break
  }
  return found.links
}

/**
 * Same-origin review links for a page index. No network I/O or submission.
 * Accept the page’s public HTML or a Markdown copy made by the gateway.
 * For a specific question, apply the guide filter before the four-link cap.
 */
export function publicPageActions(
  body: string,
  pageUrl: string | URL,
  format: 'html' | 'markdown' = 'html',
  requested?: Guide,
): ActionSource[] {
  try {
    if (body.length > MAX_HTML_CHARS) return []
    const base = new URL(pageUrl)
    if (format === 'markdown') return markdownActions(body, base, requested)
    const page = parsePage(body)
    return page ? navigationActions(page.root, base, requested) : []
  } catch {
    return []
  }
}
