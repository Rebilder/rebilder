/**
 * HTML → a small element tree, plus what the document says about itself
 * (`<title>`, `<meta>`, the canonical link, JSON-LD blocks).
 *
 * This is the first half of the page copy (`config.pages`): the gateway reads
 * the page the site already serves and turns it into a markdown document. It
 * is NOT a browser parser and does not try to be. It is one linear pass over
 * the text with no regular expression that can backtrack, a hard cap on input
 * size, depth and node count, and one failure mode: a page it cannot make
 * sense of produces a thin tree, which the caller treats as "no copy" and
 * serves the site's HTML instead. Nothing here can throw on hostile markup,
 * and nothing here executes or fetches anything.
 *
 * What never enters the tree: scripts, styles, `<noscript>`, templates, SVG,
 * frames, media and form controls. Their content is not prose a person reads
 * on the page.
 */

/** An element kept in the tree. Only the attributes the converter reads. */
export interface PageElement {
  name: string
  attrs: Record<string, string>
  children: PageNode[]
}

export type PageNode = PageElement | string

export interface ParsedPage {
  /** A synthetic root holding everything outside the dropped elements. */
  root: PageElement
  /** The first `<title>`, entities decoded. */
  title: string | null
  /** `<meta name|property>` → `content`, names in lower case, first one wins. */
  meta: Record<string, string>
  /** `<link rel="canonical">`, as written. */
  canonical: string | null
  /** The contents of each `<script type="application/ld+json">`. */
  jsonLd: string[]
  /** Every id an `aria-controls` names: the panels a button opens and closes. */
  controls: Set<string>
}

/** Larger than any real page a person reads; a bound, not a target. */
export const MAX_HTML_CHARS = 2_000_000
const MAX_DEPTH = 200
const MAX_NODES = 150_000
const MAX_JSON_LD_BLOCKS = 24
const MAX_JSON_LD_CHARS = 400_000

const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

/** Content is text up to the matching end tag, never markup. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'title',
  'textarea',
  'noscript',
  'xmp',
  'noembed',
  'noframes',
  'iframe',
])

/** Dropped with everything inside them. */
const DROPPED_ELEMENTS: ReadonlySet<string> = new Set([
  'svg',
  'math',
  'template',
  'canvas',
  'object',
  'video',
  'audio',
  'map',
  'select',
  'datalist',
  'dialog',
])

/** Void elements that carry nothing for a reader. */
const DROPPED_VOID: ReadonlySet<string> = new Set([
  'area',
  'base',
  'col',
  'embed',
  'input',
  'param',
  'source',
  'track',
  'wbr',
])

const KEPT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href',
  'alt',
  'role',
  'hidden',
  'aria-hidden',
  'aria-labelledby',
  'data-nosnippet',
  'data-rebilder-skip',
  'aria-expanded',
  'start',
])

/** Read to work out how an element is laid out, then dropped. */
const LAYOUT_ATTRIBUTES: ReadonlySet<string> = new Set(['class', 'style', 'id', 'aria-controls'])

/** What a `display` value makes of an element. */
const DISPLAY_VALUES: ReadonlyMap<string, PageDisplay> = new Map(
  Object.entries({
    block: 'block',
    'flow-root': 'block',
    flex: 'flex',
    grid: 'flex',
    'inline-flex': 'inline-flex',
    'inline-grid': 'inline-flex',
    'inline-block': 'inline-block',
    none: 'none',
  } satisfies Record<string, PageDisplay>),
)

const BREAKPOINTS: ReadonlySet<string> = new Set(['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'])

/**
 * How an element is laid out, where the markup says so in a way that needs no
 * stylesheet: the utility class names of the common CSS frameworks
 * (`block`, `flex`, `grid`, `hidden`, `d-flex`, `d-none`) and an inline
 * `display`.
 *
 *  - `block`: a box of its own, so its words start a new line.
 *  - `flex`: a row or grid whose children are each a box of their own.
 *  - `inline-flex` / `inline-block`: a box inside a line.
 *  - `none`: not shown as the page is served.
 *
 * This only ever decides where a line breaks or whether hidden text is read.
 * A class it does not know changes nothing.
 */
export type PageDisplay = 'block' | 'flex' | 'inline-flex' | 'inline-block' | 'none'

function displayOf(
  className: string | undefined,
  style: string | undefined,
): PageDisplay | undefined {
  if (style !== undefined) {
    for (const declaration of style.split(';')) {
      const colon = declaration.indexOf(':')
      if (colon === -1) continue
      const property = declaration.slice(0, colon).trim().toLowerCase()
      const value = declaration
        .slice(colon + 1)
        .trim()
        .toLowerCase()
      if (property === 'display') {
        const plain = value.endsWith('!important') ? value.slice(0, -10).trimEnd() : value
        const display = DISPLAY_VALUES.get(plain)
        if (display !== undefined) return display
      } else if (property === 'visibility' && value.startsWith('hidden')) {
        return 'none'
      }
    }
  }
  if (className === undefined) return undefined
  let display: PageDisplay | undefined
  let hidden = false
  let shownAtBreakpoint = false
  for (const cls of className.split(/[ \t\r\n\f]+/)) {
    if (cls === '') continue
    if (cls === 'hidden' || cls === 'd-none') {
      hidden = true
      continue
    }
    // Bootstrap's `d-flex` is Tailwind's `flex`.
    const bare = cls.startsWith('d-') ? cls.slice(2) : cls
    const known = bare === 'none' ? undefined : DISPLAY_VALUES.get(bare)
    if (known !== undefined) {
      if (display === undefined || known === 'flex') display = known
      continue
    }
    // `md:block`, `d-md-flex`: hidden on a phone, shown on a wider screen.
    const colon = cls.indexOf(':')
    if (colon > 0 && cls.indexOf(':', colon + 1) === -1) {
      const prefix = cls.slice(0, colon)
      const value = DISPLAY_VALUES.get(cls.slice(colon + 1))
      if (value !== undefined && value !== 'none' && BREAKPOINTS.has(prefix))
        shownAtBreakpoint = true
    } else if (cls.startsWith('d-')) {
      const dash = bare.indexOf('-')
      const value = dash > 0 ? DISPLAY_VALUES.get(bare.slice(dash + 1)) : undefined
      if (value !== undefined && value !== 'none' && BREAKPOINTS.has(bare.slice(0, dash))) {
        shownAtBreakpoint = true
      }
    }
  }
  if (hidden) return shownAtBreakpoint ? display : 'none'
  return display
}

/** A new block of one of these ends an open `<p>`. */
const CLOSES_PARAGRAPH: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
])

/**
 * An open element of the key's name is ended by a new element of the same
 * family, unless one of the listed containers sits between them.
 */
const IMPLIED_END: ReadonlyMap<string, { ends: readonly string[]; within: readonly string[] }> =
  new Map(
    Object.entries({
      li: { ends: ['li'], within: ['ul', 'ol', 'menu'] },
      dt: { ends: ['dt', 'dd'], within: ['dl'] },
      dd: { ends: ['dt', 'dd'], within: ['dl'] },
      tr: { ends: ['tr', 'td', 'th'], within: ['table'] },
      td: { ends: ['td', 'th'], within: ['tr', 'table'] },
      th: { ends: ['td', 'th'], within: ['tr', 'table'] },
      thead: { ends: ['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], within: ['table'] },
      tbody: { ends: ['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], within: ['table'] },
      tfoot: { ends: ['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], within: ['table'] },
      option: { ends: ['option'], within: ['select', 'datalist'] },
    }),
  )

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ensp: ' ',
    emsp: ' ',
    thinsp: ' ',
    copy: '©',
    reg: '®',
    trade: '™',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    sbquo: '‚',
    bdquo: '„',
    laquo: '«',
    raquo: '»',
    bull: '•',
    middot: '·',
    times: '×',
    divide: '÷',
    minus: '−',
    plusmn: '±',
    deg: '°',
    prime: '′',
    Prime: '″',
    euro: '€',
    pound: '£',
    yen: '¥',
    cent: '¢',
    sect: '§',
    para: '¶',
    frac12: '½',
    frac14: '¼',
    frac34: '¾',
    larr: '←',
    rarr: '→',
    uarr: '↑',
    darr: '↓',
    check: '✓',
    star: '☆',
    hearts: '♥',
    eacute: 'é',
    egrave: 'è',
    aacute: 'á',
    agrave: 'à',
    iacute: 'í',
    oacute: 'ó',
    uacute: 'ú',
    ntilde: 'ñ',
    uuml: 'ü',
    ouml: 'ö',
    auml: 'ä',
    ccedil: 'ç',
    szlig: 'ß',
    iexcl: '¡',
    iquest: '¿',
  }),
)

/** Decode character references. An unknown or malformed one stays as written. */
export function decodeEntities(text: string): string {
  let at = text.indexOf('&')
  if (at === -1) return text
  let out = ''
  let from = 0
  while (at !== -1) {
    // A reference is short. Looking no further than that for its `;` keeps a
    // page of bare ampersands from being read once per ampersand.
    let end = -1
    const limit = Math.min(text.length, at + 33)
    for (let i = at + 1; i < limit; i += 1) {
      if (text.charCodeAt(i) === 59 /* ; */) {
        end = i
        break
      }
    }
    let replacement: string | undefined
    if (end !== -1) {
      const body = text.slice(at + 1, end)
      if (body.charCodeAt(0) === 35 /* # */) {
        const hex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88 /* x X */
        const digits = body.slice(hex ? 2 : 1)
        const valid = hex ? /^[0-9a-fA-F]{1,6}$/.test(digits) : /^[0-9]{1,7}$/.test(digits)
        if (valid) {
          const code = Number.parseInt(digits, hex ? 16 : 10)
          if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
            replacement = code === 0xa0 ? ' ' : String.fromCodePoint(code)
          }
        }
      } else {
        replacement = NAMED_ENTITIES.get(body)
      }
    }
    if (replacement === undefined) {
      at = text.indexOf('&', at + 1)
      continue
    }
    out += text.slice(from, at) + replacement
    from = end + 1
    at = text.indexOf('&', from)
  }
  return out + text.slice(from)
}

function isSpace(code: number): boolean {
  return code === 32 || code === 10 || code === 9 || code === 13 || code === 12
}

function isNameStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
}

/** Index of `</name` at or after `from`, any letter case, or -1. */
function findEndTag(html: string, name: string, from: number): number {
  let at = html.indexOf('</', from)
  while (at !== -1) {
    const candidate = html.slice(at + 2, at + 2 + name.length)
    if (candidate.length === name.length && candidate.toLowerCase() === name) {
      const after = html.charCodeAt(at + 2 + name.length)
      if (Number.isNaN(after) || after === 62 /* > */ || after === 47 /* / */ || isSpace(after)) {
        return at
      }
    }
    at = html.indexOf('</', at + 2)
  }
  return -1
}

interface Tag {
  name: string
  attrs: Record<string, string>
  /** Written as `<name … />`. */
  selfClosing: boolean
  /** Index just past the closing `>`. */
  end: number
}

/** Read a start tag at `at` (which holds `<`), or null when it is not one. */
function readStartTag(html: string, at: number, wanted: ReadonlySet<string>): Tag | null {
  const length = html.length
  let i = at + 1
  if (!isNameStart(html.charCodeAt(i))) return null
  const nameStart = i
  while (i < length) {
    const code = html.charCodeAt(i)
    if (isSpace(code) || code === 62 || code === 47) break
    i += 1
  }
  const name = html.slice(nameStart, i).toLowerCase()
  const attrs: Record<string, string> = {}
  let selfClosing = false
  while (i < length) {
    while (i < length && isSpace(html.charCodeAt(i))) i += 1
    if (i >= length) break
    const code = html.charCodeAt(i)
    if (code === 62) {
      i += 1
      return { name, attrs, selfClosing, end: i }
    }
    if (code === 47) {
      selfClosing = html.charCodeAt(i + 1) === 62
      i += 1
      continue
    }
    const attrStart = i
    while (i < length) {
      const c = html.charCodeAt(i)
      if (isSpace(c) || c === 61 || c === 62 || c === 47) break
      i += 1
    }
    if (i === attrStart) {
      // A stray `=`: step over it so the scan always moves forward.
      i += 1
      continue
    }
    const attrName = html.slice(attrStart, i).toLowerCase()
    while (i < length && isSpace(html.charCodeAt(i))) i += 1
    let value = ''
    if (html.charCodeAt(i) === 61) {
      i += 1
      while (i < length && isSpace(html.charCodeAt(i))) i += 1
      const quote = html.charCodeAt(i)
      if (quote === 34 || quote === 39) {
        const close = html.indexOf(quote === 34 ? '"' : "'", i + 1)
        if (close === -1) return { name, attrs, selfClosing, end: length }
        value = html.slice(i + 1, close)
        i = close + 1
      } else {
        const valueStart = i
        while (i < length) {
          const c = html.charCodeAt(i)
          if (isSpace(c) || c === 62) break
          i += 1
        }
        value = html.slice(valueStart, i)
      }
    }
    if (wanted.has(attrName) && !Object.prototype.hasOwnProperty.call(attrs, attrName)) {
      attrs[attrName] = decodeEntities(value)
    }
  }
  return { name, attrs, selfClosing, end: length }
}

const HEAD_ATTRIBUTES: ReadonlySet<string> = new Set([
  'name',
  'property',
  'content',
  'rel',
  'href',
  'type',
])

const ALL_READ_ATTRIBUTES: ReadonlySet<string> = new Set([
  ...KEPT_ATTRIBUTES,
  ...LAYOUT_ATTRIBUTES,
  ...HEAD_ATTRIBUTES,
  'inert',
  'aria-disabled',
  'download',
  'onclick',
  'data-method',
  'data-turbo-method',
])

function collapse(text: string): string {
  return text.replace(/[ \t\r\n\f]+/g, ' ').trim()
}

/**
 * Parse a page. Returns null only for input over the size cap; everything
 * else produces a tree, however little is in it.
 */
export function parsePage(html: string): ParsedPage | null {
  if (html.length > MAX_HTML_CHARS) return null

  const root: PageElement = { name: '#root', attrs: {}, children: [] }
  const stack: PageElement[] = [root]
  const page: ParsedPage = {
    root,
    title: null,
    // No prototype: a `<meta name="constructor">` is a key like any other.
    meta: Object.create(null) as Record<string, string>,
    canonical: null,
    jsonLd: [],
    controls: new Set(),
  }
  let nodes = 0

  const top = (): PageElement => stack[stack.length - 1] as PageElement

  const addText = (raw: string): void => {
    if (raw === '' || nodes >= MAX_NODES) return
    nodes += 1
    top().children.push(decodeEntities(raw))
  }

  /** Close the nearest open `name`, when one is open. */
  const closeElement = (name: string): void => {
    for (let i = stack.length - 1; i > 0; i -= 1) {
      if ((stack[i] as PageElement).name === name) {
        stack.length = i
        return
      }
    }
  }

  /** End tags the HTML syntax lets an author leave out. */
  const applyImpliedEnds = (name: string): void => {
    if (CLOSES_PARAGRAPH.has(name)) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        const open = (stack[i] as PageElement).name
        if (open === 'p') {
          stack.length = i
          break
        }
        // A paragraph does not reach out of these.
        if (
          open === 'button' ||
          open === 'td' ||
          open === 'th' ||
          open === 'li' ||
          open === 'div'
        ) {
          break
        }
      }
    }
    const rule = IMPLIED_END.get(name)
    if (rule === undefined) return
    for (let i = stack.length - 1; i > 0; i -= 1) {
      const open = (stack[i] as PageElement).name
      if (rule.ends.includes(open)) {
        stack.length = i
        return
      }
      if (rule.within.includes(open)) return
    }
  }

  const length = html.length
  let i = 0
  let textStart = 0

  const flushText = (until: number): void => {
    if (until > textStart) addText(html.slice(textStart, until))
  }

  while (i < length) {
    // Past the node cap the rest of the page is left out. Stopping here keeps
    // the tree well formed; skipping single elements would not.
    if (nodes >= MAX_NODES) {
      textStart = length
      break
    }
    const lt = html.indexOf('<', i)
    if (lt === -1) break
    const next = html.charCodeAt(lt + 1)

    // Comment, doctype, processing instruction.
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      flushText(lt)
      let end: number
      if (html.startsWith('<!--', lt)) {
        const close = html.indexOf('-->', lt + 4)
        end = close === -1 ? length : close + 3
      } else {
        const close = html.indexOf('>', lt + 2)
        end = close === -1 ? length : close + 1
      }
      i = end
      textStart = end
      continue
    }

    // End tag.
    if (next === 47 /* / */) {
      if (!isNameStart(html.charCodeAt(lt + 2))) {
        i = lt + 1
        continue
      }
      flushText(lt)
      const close = html.indexOf('>', lt + 2)
      const end = close === -1 ? length : close + 1
      const name = html
        .slice(lt + 2, close === -1 ? length : close)
        .split(/[ \t\r\n\f/]/, 1)[0]
        ?.toLowerCase()
      if (name !== undefined && name !== '') closeElement(name)
      i = end
      textStart = end
      continue
    }

    const tag = readStartTag(html, lt, ALL_READ_ATTRIBUTES)
    if (tag === null) {
      // A literal `<` in text.
      i = lt + 1
      continue
    }
    flushText(lt)
    i = tag.end
    textStart = tag.end
    const { name, attrs } = tag

    if (RAW_TEXT_ELEMENTS.has(name)) {
      const close = tag.selfClosing ? -1 : findEndTag(html, name, tag.end)
      const contentEnd = close === -1 ? (tag.selfClosing ? tag.end : length) : close
      if (name === 'title' && page.title === null) {
        const text = collapse(decodeEntities(html.slice(tag.end, contentEnd)))
        if (text !== '') page.title = text
      } else if (
        name === 'script' &&
        (attrs['type'] ?? '').trim().toLowerCase() === 'application/ld+json' &&
        page.jsonLd.length < MAX_JSON_LD_BLOCKS &&
        contentEnd - tag.end <= MAX_JSON_LD_CHARS
      ) {
        page.jsonLd.push(html.slice(tag.end, contentEnd))
      }
      let end = contentEnd
      if (close !== -1) {
        const gt = html.indexOf('>', close)
        end = gt === -1 ? length : gt + 1
      }
      i = end
      textStart = end
      continue
    }

    if (DROPPED_ELEMENTS.has(name)) {
      if (!tag.selfClosing) {
        // Skip to the end tag that balances this one.
        let depth = 1
        let scan = tag.end
        while (depth > 0) {
          const open = html.indexOf('<', scan)
          if (open === -1) {
            scan = length
            break
          }
          if (html.charCodeAt(open + 1) === 47) {
            const candidate = html.slice(open + 2, open + 2 + name.length).toLowerCase()
            const after = html.charCodeAt(open + 2 + name.length)
            if (candidate === name && (after === 62 || isSpace(after) || Number.isNaN(after))) {
              depth -= 1
              const gt = html.indexOf('>', open)
              scan = gt === -1 ? length : gt + 1
              continue
            }
            scan = open + 2
            continue
          }
          const nested = readStartTag(html, open, HEAD_ATTRIBUTES)
          if (nested === null) {
            scan = open + 1
            continue
          }
          if (nested.name === name && !nested.selfClosing) depth += 1
          scan = nested.end
        }
        i = scan
        textStart = scan
      }
      continue
    }

    // `<head>` is walked, not entered: its `<title>`, `<meta>`, `<link>` and
    // JSON-LD are read wherever they appear, and it holds no prose.
    if (name === 'head') continue

    if (name === 'meta') {
      const key = (attrs['name'] ?? attrs['property'] ?? '').trim().toLowerCase()
      const content = attrs['content']
      if (key !== '' && content !== undefined && page.meta[key] === undefined) {
        page.meta[key] = collapse(content)
      }
      continue
    }
    if (name === 'link') {
      const rel = (attrs['rel'] ?? '').toLowerCase().split(/\s+/)
      if (rel.includes('canonical') && page.canonical === null && attrs['href'] !== undefined) {
        page.canonical = attrs['href'].trim()
      }
      continue
    }
    // Relative links would resolve against the document's <base>, not the
    // address we fetched. Leave the optional action list empty in that case.
    if (name === 'base' && attrs['href'] !== undefined) page.root.attrs['skip-action'] = ''
    if (DROPPED_VOID.has(name)) continue

    nodes += 1

    const kept: Record<string, string> = {}
    for (const key of Object.keys(attrs)) {
      if (KEPT_ATTRIBUTES.has(key)) kept[key] = attrs[key] as string
    }
    // Keep only a marker. In particular, never retain event-handler code.
    if (attrs['inert'] !== undefined || attrs['aria-disabled']?.trim().toLowerCase() === 'true' ||
        (name === 'a' && (attrs['download'] !== undefined || attrs['onclick'] !== undefined ||
          attrs['data-method'] !== undefined || attrs['data-turbo-method'] !== undefined ||
          /(?:^|\s)(?:nofollow|ugc|sponsored)(?:\s|$)/i.test(attrs['rel'] ?? '')))) {
      kept['skip-action'] = ''
    }
    const display = displayOf(attrs['class'], attrs['style'])
    if (display !== undefined) kept['display'] = display
    // An id matters only for telling a closed panel from other hidden markup.
    const id = attrs['id']
    if (id !== undefined && id !== '' && (display === 'none' || kept['hidden'] !== undefined)) {
      kept['id'] = id
    }
    const controls = attrs['aria-controls']
    if (controls !== undefined && page.controls.size < 2_000) {
      for (const target of controls.split(/[ \t\r\n\f]+/)) {
        if (target !== '') page.controls.add(target)
      }
    }
    const element: PageElement = { name, attrs: kept, children: [] }

    applyImpliedEnds(name)
    top().children.push(element)
    if (VOID_ELEMENTS.has(name)) continue
    // Past the depth cap an element is kept but not entered, so its children
    // join its parent. The words survive and the tree stays shallow.
    if (stack.length < MAX_DEPTH) stack.push(element)
  }
  if (length > textStart) addText(html.slice(textStart))

  return page
}

/** Depth-first search for the first element a predicate accepts. */
export function findElement(
  node: PageElement,
  accept: (element: PageElement) => boolean,
): PageElement | null {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (accept(child)) return child
    const inner = findElement(child, accept)
    if (inner !== null) return inner
  }
  return null
}
