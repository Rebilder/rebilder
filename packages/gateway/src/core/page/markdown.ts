/**
 * A page's element tree → the title and the markdown sections of its copy.
 *
 * The rule the whole file follows: the words are the page's. Text is copied in
 * document order and never reworded, summarised or reordered. What the copy
 * leaves out is page furniture a reader does not read as content: navigation,
 * the site header and footer, scripts, images, form controls, and anything the
 * page marks as not for reading aloud or quoting (`aria-hidden`,
 * `data-nosnippet`, `data-rebilder-skip`).
 *
 * Structure becomes markdown structure and nothing else: headings, paragraphs,
 * lists, tables, links, bold, struck-through text, code and quotes. Characters
 * that would let page text forge markdown structure (a link, a heading, raw
 * HTML) are escaped, because some of that text is written by a site's
 * visitors, not by the site.
 *
 * The work is in proportion to the page, whatever the page holds. Some of a
 * page is written by strangers, so nothing here may cost more than a small
 * multiple of its size: no pattern that rescans (a trailing `\s+$`), no
 * element rendered once per level it is nested under, and a cap on how deep
 * markers, lists and quotes nest and on how many cells a table may have.
 */

import type { DocumentSectionSource } from '@rebilder/render-md'
import { escapeLineStart, escapeText, longestRun } from './escape'
import { findElement, type PageElement, type PageNode, type ParsedPage } from './html'

type Block =
  | { type: 'heading'; level: number; text: string }
  /** `prose` blocks are paragraphs; the rest are lists, tables, code, quotes. */
  | { type: 'text'; text: string; prose: boolean }

export interface PageBody {
  /** The first `<h1>` in the content, or null when the page has none. */
  title: string | null
  sections: DocumentSectionSource[]
  /** Characters of text in the sections, the measure of "is there a page here". */
  textLength: number
}

const INLINE_ELEMENTS: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'big',
  'br',
  'button',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'font',
  'i',
  'img',
  'ins',
  'kbd',
  'label',
  'mark',
  'nobr',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'sup',
  'time',
  'tt',
  'u',
  'var',
])

/** Landmarks and widgets that are not the page's content. */
const SKIPPED_ROLES: ReadonlySet<string> = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'search',
  'dialog',
  'alertdialog',
  'menu',
  'menubar',
  'tooltip',
])

const ALLOWED_LINK_SCHEMES: ReadonlySet<string> = new Set(['https:', 'http:', 'mailto:', 'tel:'])

/**
 * How many markers (bold, struck through, a link, a quote) may wrap one piece
 * of text. Each one re-reads the text inside it; past this the words are kept
 * and the marker is not.
 */
const MAX_WRAPS = 6
/** How deep lists and quotes nest. Deeper ones are read as plain content. */
const MAX_NEST = 8
/** Rows times columns. A larger table is read as plain content. */
const MAX_TABLE_CELLS = 20_000

interface Context {
  /** The page's own address; relative links resolve against it. */
  base: URL
  /** The content came from `<body>`, not `<main>`: drop its header and footer. */
  wholeBody: boolean
  /** Inside an `<article>`, whose own header and footer are content. */
  inArticle: boolean
  /** Inside bold text, so a nested `<b>` adds no second pair of markers. */
  inStrong: boolean
  /** Text only: no link, bold or code markers (headings, table of terms). */
  plain: boolean
  /** Inside a link, so a link nested in it is read as its words. */
  inLink: boolean
  /** Markers already wrapped around this text. See MAX_WRAPS. */
  wraps: number
  /** Lists and quotes already open around this content. See MAX_NEST. */
  nest: number
  /** Ids of the panels a button on the page opens and closes. */
  controls: ReadonlySet<string>
}

/** Roles of a panel that is closed until a reader opens it. */
const PANEL_ROLES: ReadonlySet<string> = new Set(['region', 'tabpanel'])

function hasAttr(element: PageElement, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(element.attrs, name)
}

function isSkipped(element: PageElement, ctx: Context): boolean {
  const { name } = element
  if (name === 'nav') return true
  if (hasAttr(element, 'data-nosnippet') || hasAttr(element, 'data-rebilder-skip')) return true
  const role = (element.attrs['role'] ?? '').trim().toLowerCase()
  if (role !== '' && SKIPPED_ROLES.has(role)) return true
  // Not shown on the page as served: left out, unless it is the closed panel
  // of an accordion or a tab. That is an answer a reader opens with one click,
  // and the question above it would otherwise stand alone.
  const hidden =
    element.attrs['display'] === 'none' ||
    (element.attrs['aria-hidden'] ?? '').trim().toLowerCase() === 'true' ||
    (hasAttr(element, 'hidden') && element.attrs['hidden']?.trim().toLowerCase() !== 'until-found')
  if (hidden) {
    const id = element.attrs['id']
    const panel =
      PANEL_ROLES.has(role) ||
      hasAttr(element, 'aria-labelledby') ||
      (id !== undefined && ctx.controls.has(id))
    if (!panel) return true
  }
  if (!ctx.inArticle) {
    // The site's own footer, and with no `<main>` its header and sidebars too.
    // Inside an article or a quote these belong to the content.
    if (name === 'footer') return true
    if (ctx.wholeBody && (name === 'header' || name === 'aside')) return true
  }
  return false
}

const blockCache = new WeakMap<PageElement, boolean>()

/** True when an element holds a block somewhere inside it. */
function holdsBlock(element: PageElement): boolean {
  const cached = blockCache.get(element)
  if (cached !== undefined) return cached
  let found = false
  for (const child of element.children) {
    if (typeof child === 'string') continue
    if (!INLINE_ELEMENTS.has(child.name) || isBox(child) || holdsBlock(child)) {
      found = true
      break
    }
  }
  blockCache.set(element, found)
  return found
}

/** Laid out as a box of its own, whatever its tag: `<span class="block">`. */
function isBox(element: PageElement): boolean {
  const display = element.attrs['display']
  return display === 'block' || display === 'flex'
}

/** A row or grid: each child is a box of its own. */
function holdsItems(element: PageElement): boolean {
  const display = element.attrs['display']
  return display === 'flex' || display === 'inline-flex'
}

function isInline(node: PageNode): boolean {
  if (typeof node === 'string') return true
  return INLINE_ELEMENTS.has(node.name) && !isBox(node) && !holdsBlock(node)
}

function tidy(text: string): string {
  return text
    .replace(/[ \t\f\r]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n')
}

function oneLine(text: string): string {
  return tidy(text).replace(/\n/g, ' ')
}

/** Wrap the text in markers, keeping the spaces around it outside them. */
function wrap(inner: string, open: string, close: string): string {
  const trimmed = oneLine(inner)
  if (trimmed === '') return inner
  const lead = /^\s/.test(inner) ? ' ' : ''
  const trail = /\s$/.test(inner) ? ' ' : ''
  return `${lead}${open}${trimmed}${close}${trail}`
}

function resolveLink(href: string | undefined, base: URL): string | null {
  if (href === undefined) return null
  const raw = href.trim()
  // A link to a spot on the same page has no address worth carrying.
  if (raw === '' || raw.startsWith('#')) return null
  let url: URL
  try {
    url = new URL(raw, base)
  } catch {
    return null
  }
  if (!ALLOWED_LINK_SCHEMES.has(url.protocol)) return null
  // The delimiters that would close the link early are percent-encoded.
  return url.href.replace(
    /[()<>\s]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  )
}

function link(label: string, url: string): string {
  return `[${oneLine(label).replace(/\]/g, '\\]')}](${url})`
}

/** The text inside an element, as written: for code. */
function rawText(nodes: readonly PageNode[]): string {
  let out = ''
  for (const node of nodes) {
    out += typeof node === 'string' ? node : node.name === 'br' ? '\n' : rawText(node.children)
  }
  return out
}

/** The `alt` of the first image inside, for a link that is only an image. */
function imageAlt(nodes: readonly PageNode[]): string {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.name === 'img') {
      const alt = (node.attrs['alt'] ?? '').trim()
      if (alt !== '') return alt
      continue
    }
    const inner = imageAlt(node.children)
    if (inner !== '') return inner
  }
  return ''
}

/**
 * A code span. Its delimiter is one backtick longer than any run inside it,
 * so nothing in the code can close the span early.
 */
function codeSpan(text: string): string {
  const body = text.replace(/[ \t\r\n\f]+/g, ' ').trim()
  if (body === '') return ''
  const run = longestRun(body, '`')
  if (run === 0) return `\`${body}\``
  const fence = '`'.repeat(run + 1)
  return `${fence} ${body} ${fence}`
}

/** An element's inline content inside a pair of markers, up to MAX_WRAPS deep. */
function wrapped(node: PageElement, ctx: Context, open: string, close: string): string {
  if (ctx.wraps >= MAX_WRAPS) return inlineOf(node, ctx)
  return wrap(inlineOf(node, { ...ctx, wraps: ctx.wraps + 1 }), open, close)
}

/**
 * Inline content as one run of markdown text. `\n` marks a line break: a
 * `<br>`, the edge of a box, or the gap between the items of a row.
 */
function renderInline(nodes: readonly PageNode[], ctx: Context, items = false): string {
  let out = ''
  for (const node of nodes) {
    if (typeof node === 'string') {
      const text = escapeText(node.replace(/[ \t\r\n\f]+/g, ' '))
      out += items && text.trim() !== '' ? `\n${text}\n` : text
      continue
    }
    if (isSkipped(node, ctx)) continue
    const piece = renderInlineElement(node, ctx)
    const display = node.attrs['display']
    if (items || display === 'block' || display === 'flex') out += `\n${piece}\n`
    else if (display === 'inline-flex' || display === 'inline-block') out += ` ${piece} `
    else out += piece
  }
  return out
}

/** An element's inline content, its children split into lines when it is a row. */
function inlineOf(element: PageElement, ctx: Context): string {
  return renderInline(element.children, ctx, holdsItems(element))
}

function renderInlineElement(node: PageElement, ctx: Context): string {
  switch (node.name) {
    case 'br':
      return '\n'
    case 'img':
    case 'hr':
      return ''
    case 'a': {
      if (ctx.inLink || ctx.wraps >= MAX_WRAPS) return inlineOf(node, ctx)
      const inner = inlineOf(node, { ...ctx, inLink: true, wraps: ctx.wraps + 1 })
      const text = oneLine(inner) === '' ? escapeText(imageAlt(node.children)) : inner
      const url = ctx.plain ? null : resolveLink(node.attrs['href'], ctx.base)
      if (url === null || oneLine(text) === '') return text
      return wrap(text.replace(/\]/g, '\\]'), '[', `](${url})`)
    }
    case 'strong':
    case 'b':
      if (ctx.plain || ctx.inStrong) return inlineOf(node, ctx)
      return wrapped(node, { ...ctx, inStrong: true }, '**', '**')
    case 'del':
    case 's':
    case 'strike':
      // Struck-through text stays struck through: a crossed-out price is not
      // the price.
      return wrapped(node, ctx, '~~', '~~')
    case 'sup':
    case 'sub': {
      // Raised text is marked, so `$17` and a raised `99` never read as 1799.
      if (ctx.wraps >= MAX_WRAPS) return inlineOf(node, ctx)
      const inner = inlineOf(node, { ...ctx, wraps: ctx.wraps + 1 })
      if (inner.length > 200 || oneLine(inner).length > 24) return inner
      return node.name === 'sup' ? wrap(inner, '^', '^') : wrap(inner, '~', '~')
    }
    case 'code':
    case 'kbd':
    case 'samp':
    case 'tt':
      return ctx.plain ? escapeText(rawText(node.children)) : codeSpan(rawText(node.children))
    case 'q':
      return wrapped(node, ctx, '"', '"')
    case 'button': {
      // A button's words are on the page. One that opens and closes a panel is
      // the question above an answer, so it is set in bold like a `<summary>`.
      const opens = hasAttr(node, 'aria-expanded') && !ctx.plain && !ctx.inStrong
      return ` ${opens ? wrapped(node, ctx, '**', '**') : inlineOf(node, ctx)} `
    }
    default: {
      const inner = inlineOf(node, ctx)
      // A block met inside a line (a cell, a term) keeps its words apart from
      // its neighbours.
      return INLINE_ELEMENTS.has(node.name) ? inner : ` ${inner} `
    }
  }
}

/**
 * Add every item to the end of a list. A loop, not `push(...items)`: a page
 * can hold more blocks or lines than a call can take arguments.
 */
function append<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item)
}

function paragraph(text: string): Block | null {
  const lines = tidy(text)
  if (lines === '') return null
  return { type: 'text', text: lines.split('\n').map(escapeLineStart).join('\n'), prose: true }
}

/** Blocks as the lines of a list item or a quote: no blank lines between. */
function blockLines(blocks: readonly Block[]): string[] {
  const lines: string[] = []
  for (const block of blocks) {
    if (block.type === 'heading') lines.push(`**${block.text}**`)
    else append(lines, block.text.split('\n'))
  }
  return lines
}

function renderList(element: PageElement, ctx: Context): Block[] {
  if (ctx.nest >= MAX_NEST) return renderChildren(element, ctx)
  const inside: Context = { ...ctx, nest: ctx.nest + 1 }
  const ordered = element.name === 'ol'
  const start = Number.parseInt(element.attrs['start'] ?? '', 10)
  let number = ordered && Number.isFinite(start) ? start : 1
  const lines: string[] = []
  for (const child of element.children) {
    if (typeof child === 'string') continue
    if (isSkipped(child, ctx)) continue
    const blocks =
      child.name === 'li' ? renderChildren(child, inside) : renderBlocks([child], inside)
    const item = blockLines(blocks)
    const first = item[0]
    if (first === undefined) continue
    const marker = ordered ? `${number}. ` : '- '
    number += 1
    const pad = ' '.repeat(marker.length)
    lines.push(`${marker}${first}`)
    for (const line of item.slice(1)) lines.push(`${pad}${line}`)
  }
  return lines.length === 0 ? [] : [{ type: 'text', text: lines.join('\n'), prose: false }]
}

function tableRows(element: PageElement, rows: PageElement[]): void {
  for (const child of element.children) {
    if (typeof child === 'string') continue
    if (child.name === 'tr') rows.push(child)
    else if (child.name === 'thead' || child.name === 'tbody' || child.name === 'tfoot') {
      tableRows(child, rows)
    }
  }
}

const tableCache = new WeakMap<PageElement, boolean>()

/** True when a table sits somewhere inside an element. */
function holdsTable(element: PageElement): boolean {
  const cached = tableCache.get(element)
  if (cached !== undefined) return cached
  let found = false
  for (const child of element.children) {
    if (typeof child === 'string') continue
    if (child.name === 'table' || holdsTable(child)) {
      found = true
      break
    }
  }
  tableCache.set(element, found)
  return found
}

function isCell(node: PageNode): node is PageElement {
  return typeof node !== 'string' && (node.name === 'td' || node.name === 'th')
}

function renderTable(element: PageElement, ctx: Context): Block[] {
  const role = (element.attrs['role'] ?? '').trim().toLowerCase()
  const rowElements: PageElement[] = []
  tableRows(element, rowElements)
  /** The cells read as ordinary content, one after another. */
  const asContent = (): Block[] => {
    const blocks: Block[] = []
    for (const row of rowElements) {
      for (const cell of row.children) {
        if (typeof cell !== 'string') append(blocks, renderChildren(cell, ctx))
      }
    }
    return blocks
  }
  // The shape is read off the markup before any cell is rendered, so a table
  // that is not one costs a single pass. A layout table, a single column, a
  // table that holds tables, and one too large to set out are all content.
  let widest = 0
  for (const row of rowElements) {
    let count = 0
    for (const cell of row.children) if (isCell(cell)) count += 1
    if (count > widest) widest = count
  }
  if (
    role === 'presentation' ||
    role === 'none' ||
    widest < 2 ||
    rowElements.length < 2 ||
    rowElements.length * widest > MAX_TABLE_CELLS ||
    holdsTable(element)
  ) {
    return asContent()
  }
  const rows: string[][] = []
  for (const row of rowElements) {
    const cells: string[] = []
    for (const cell of row.children) {
      if (isCell(cell)) cells.push(oneLine(inlineOf(cell, ctx)).replace(/\|/g, '\\|'))
    }
    if (cells.some((cell) => cell !== '')) rows.push(cells)
  }
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
  // With its empty rows gone it may be one column or one row after all.
  if (width < 2 || rows.length < 2) return asContent()
  const line = (cells: readonly string[]): string => {
    const padded = [...cells]
    while (padded.length < width) padded.push('')
    return `| ${padded.join(' | ')} |`
  }
  const [head, ...body] = rows as [string[], ...string[][]]
  const lines = [line(head), line(Array.from({ length: width }, () => '---')), ...body.map(line)]
  return [{ type: 'text', text: lines.join('\n'), prose: false }]
}

function renderDefinitions(element: PageElement, ctx: Context, lines: string[]): void {
  let term: string | null = null
  const flushTerm = (): void => {
    if (term !== null && term !== '') lines.push(`- **${term}**`)
    term = null
  }
  for (const child of element.children) {
    if (typeof child === 'string' || isSkipped(child, ctx)) continue
    if (child.name === 'dt') {
      flushTerm()
      term = oneLine(inlineOf(child, { ...ctx, plain: true }))
    } else if (child.name === 'dd') {
      const value = oneLine(inlineOf(child, ctx))
      if (value === '') continue
      if (term !== null && term !== '') {
        // The page's own colon is not written twice.
        const label = term.endsWith(':') ? term.slice(0, -1).trimEnd() : term
        lines.push(`- **${label}:** ${value}`)
        term = null
      } else {
        lines.push(`- ${value}`)
      }
    } else {
      // `<div>` groups inside a `<dl>` are valid HTML.
      flushTerm()
      renderDefinitions(child, ctx, lines)
    }
  }
  flushTerm()
}

/**
 * A fenced block. The fence is one backtick longer than any run inside the
 * code, so no line of the code can close it.
 */
function renderPre(element: PageElement): Block[] {
  const text = rawText(element.children).replace(/\r\n?/g, '\n').trimEnd()
  let start = 0
  while (text.charCodeAt(start) === 10) start += 1
  const code = text.slice(start)
  if (code === '') return []
  const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1))
  return [{ type: 'text', text: `${fence}\n${code}\n${fence}`, prose: false }]
}

/** Make the first line of text inside a linked card the link. */
function linkFirst(blocks: Block[], url: string): void {
  // The link is the card's first line or two; it is not searched for further.
  for (const block of blocks.slice(0, 8)) {
    if (block.text.includes('\n') || block.text.includes('](')) continue
    if (block.type === 'text' && !block.prose) continue
    block.text = link(block.text, url)
    return
  }
}

function renderBlockElement(element: PageElement, ctx: Context): Block[] {
  const { name } = element
  switch (name) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const text = oneLine(inlineOf(element, { ...ctx, plain: true }))
      return text === '' ? [] : [{ type: 'heading', level: Number(name.charAt(1)), text }]
    }
    case 'ul':
    case 'ol':
    case 'menu':
      return renderList(element, ctx)
    case 'table':
      return renderTable(element, ctx)
    case 'pre':
      return renderPre(element)
    case 'dl': {
      const lines: string[] = []
      renderDefinitions(element, ctx, lines)
      return lines.length === 0 ? [] : [{ type: 'text', text: lines.join('\n'), prose: false }]
    }
    case 'blockquote': {
      if (ctx.nest >= MAX_NEST) return renderChildren(element, { ...ctx, inArticle: true })
      const lines = blockLines(
        renderChildren(element, { ...ctx, inArticle: true, nest: ctx.nest + 1 }),
      )
      if (lines.length === 0) return []
      return [{ type: 'text', text: lines.map((l) => `> ${l}`).join('\n'), prose: false }]
    }
    case 'summary': {
      // The line a reader clicks to open the answer under it.
      if (holdsBlock(element)) return renderChildren(element, ctx)
      const text = oneLine(inlineOf(element, { ...ctx, plain: true }))
      return text === '' ? [] : [{ type: 'text', text: `**${text}**`, prose: false }]
    }
    case 'a': {
      if (ctx.inLink) return renderChildren(element, ctx)
      const url = resolveLink(element.attrs['href'], ctx.base)
      if (url === null) return renderChildren(element, ctx)
      const blocks = renderChildren(element, { ...ctx, inLink: true })
      linkFirst(blocks, url)
      return blocks
    }
    case 'article':
      return renderChildren(element, { ...ctx, inArticle: true })
    case 'hr':
      return []
    default:
      return renderChildren(element, ctx)
  }
}

/** An element's children as blocks. */
function renderChildren(element: PageElement, ctx: Context): Block[] {
  return renderBlocks(element.children, ctx, holdsItems(element))
}

/**
 * A run of nodes as blocks: inline runs become paragraphs. With `items`, the
 * nodes are the children of a row or grid, and each inline one is a line of
 * its own.
 */
function renderBlocks(nodes: readonly PageNode[], ctx: Context, items = false): Block[] {
  const blocks: Block[] = []
  let run: PageNode[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const block = paragraph(renderInline(run, ctx, items))
    if (block !== null) blocks.push(block)
    run = []
  }
  for (const node of nodes) {
    if (isInline(node)) {
      run.push(node)
      continue
    }
    const element = node as PageElement
    flush()
    if (isSkipped(element, ctx)) continue
    append(blocks, renderBlockElement(element, ctx))
  }
  flush()
  return blocks
}

/** A line that is only one of these is a divider drawn between two items. */
const SEPARATORS: ReadonlySet<string> = new Set([
  '·',
  '•',
  '|',
  '/',
  '—',
  '–',
  '-',
  '›',
  '»',
  '\\>',
])

/**
 * Drop a paragraph that repeats an earlier one word for word. Pages often
 * carry the same block twice, once for small screens and once for large, and
 * show one of them with CSS the gateway cannot see.
 */
function withoutRepeats(blocks: readonly Block[]): Block[] {
  const seen = new Set<string>()
  const kept: Block[] = []
  let lastHeading: string | null = null
  for (const block of blocks) {
    if (block.type === 'heading') {
      if (block.text === lastHeading) continue
      lastHeading = block.text
      kept.push(block)
      continue
    }
    if (block.prose) {
      // A dot or a bar between two items of a row is decoration, not a line.
      block.text = block.text
        .split('\n')
        .filter((line) => !SEPARATORS.has(line.trim()))
        .join('\n')
      if (block.text === '') continue
    }
    lastHeading = null
    if (block.text.length >= 32) {
      if (seen.has(block.text)) continue
      seen.add(block.text)
    }
    kept.push(block)
  }
  return kept
}

/** How much of a block is words: link addresses and markers are not. */
function plainLength(text: string): number {
  let words = ''
  let from = 0
  let at = text.indexOf('](')
  while (at !== -1) {
    const close = text.indexOf(')', at + 2)
    if (close === -1) break
    words += text.slice(from, at)
    from = close + 1
    at = text.indexOf('](', from)
  }
  words += text.slice(from)
  return words.replace(/[*_`>#|[\]\\~^-]/g, '').replace(/\s+/g, ' ').length
}

/** The element that holds the page's content: `<main>`, else `<body>`. */
function contentRoot(root: PageElement): { element: PageElement; wholeBody: boolean } {
  const main = findElement(
    root,
    (element) =>
      element.name === 'main' || (element.attrs['role'] ?? '').trim().toLowerCase() === 'main',
  )
  if (main !== null) return { element: main, wholeBody: false }
  const body = findElement(root, (element) => element.name === 'body')
  return { element: body ?? root, wholeBody: true }
}

/**
 * Turn the page's content into a title and sections.
 *
 * The first `<h1>` is the title. The shallowest heading level under it starts
 * a section; deeper headings stay inside the section they sit in.
 */
export function pageBody(page: ParsedPage, base: URL): PageBody {
  const { element, wholeBody } = contentRoot(page.root)
  const ctx: Context = {
    base,
    wholeBody,
    inArticle: false,
    inStrong: false,
    plain: false,
    inLink: false,
    wraps: 0,
    nest: 0,
    controls: page.controls,
  }
  const blocks = withoutRepeats(renderChildren(element, ctx))

  let title: string | null = null
  const rest: Block[] = []
  for (const block of blocks) {
    if (title === null && block.type === 'heading' && block.level === 1) {
      title = block.text
      continue
    }
    rest.push(block)
  }

  let top = 7
  for (const block of rest) {
    if (block.type === 'heading') top = Math.min(top, Math.max(block.level, 2))
  }

  const sections: DocumentSectionSource[] = []
  let heading: string | undefined
  let body: string[] = []
  let textLength = 0
  const close = (): void => {
    if (heading === undefined && body.length === 0) return
    const text = body.join('\n\n')
    if (heading === undefined) {
      // The renderer sets a section with no heading by its first line and puts
      // a blank line after it. A first block that runs over several lines (a
      // table, a list, code) would be cut in two there, so it is given an
      // empty first line to take that place.
      const firstBreak = text.indexOf('\n')
      const cut = firstBreak !== -1 && text.charAt(firstBreak + 1) !== '\n'
      sections.push({ body: cut ? `\n${text}` : text })
    } else {
      sections.push({ heading, body: text })
    }
    heading = undefined
    body = []
  }
  for (const block of rest) {
    textLength += plainLength(block.text)
    if (block.type === 'heading') {
      const level = Math.max(block.level, 2)
      if (level === top) {
        close()
        heading = block.text
      } else {
        body.push(`${'#'.repeat(Math.min(3 + (level - top - 1), 6))} ${block.text}`)
      }
      continue
    }
    body.push(block.text)
  }
  close()

  return { title, sections, textLength }
}
