/**
 * The opening block: what a reader that opens one page and leaves still learns
 * about the whole site.
 *
 * An assistant usually reads a single page of a site, and rarely the one the
 * site would have picked. The page's own facts answer for that page. This block
 * carries the rest: what the business is, the answers customers ask for most,
 * and how it compares, each with the page that states it.
 *
 * It is the site's own text, placed by the gateway. The gateway writes none of
 * it and drops what does not fit, so it can never grow past its ceiling.
 */
import { insertAfterSummary, withAskInvitation } from './ask'
import { ownRequestMark } from './events'
import type { GatewayConfig, GatewayOpening, OpeningLine } from './types'

/**
 * The most an opening block may add to a copy, in UTF-8 bytes. A site can set
 * a lower `maxBytes`; it cannot raise this one. A block is read on every page
 * of the site, so every byte in it is paid for on every visit.
 */
export const OPENING_MAX_BYTES = 2_048

/**
 * A copy this short is read whole, so the page's own content comes first and
 * the block follows it. A longer copy gets the block ahead of its first
 * section, where a reader that keeps only the start of a page still sees it.
 */
export const OPENING_AFTER_PAGE_BYTES = 4_096

const encoder = new TextEncoder()

function byteLength(text: string): number {
  return encoder.encode(text).length
}

/** One line of text. A value can never start a heading, a list or a new block. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Link text cannot close its own brackets. */
function linkText(text: string): string {
  return oneLine(text).replace(/[[\]]/g, '')
}

function comparablePath(pathname: string): string {
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  return (trimmed === '' ? '/' : trimmed).toLowerCase()
}

function resolveSource(source: string, page: URL): URL | null {
  try {
    const url = new URL(source, page)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** True when a line's source is the page being served: the page says it already. */
function statedOnThisPage(line: OpeningLine, page: URL): boolean {
  if (line.source === undefined) return false
  const source = resolveSource(line.source, page)
  if (source === null) return false
  return (
    source.origin === page.origin &&
    comparablePath(source.pathname) === comparablePath(page.pathname)
  )
}

/** The link to the page that states a line, or '' when it names none. */
function sourceLink(line: OpeningLine, page: URL): string {
  const source = line.source === undefined ? null : resolveSource(line.source, page)
  if (source === null) return ''
  const text = line.sourceTitle === undefined ? '' : linkText(line.sourceTitle)
  return `[${text === '' ? 'Source' : text}](${source.href})`
}

function renderLine(line: OpeningLine, page: URL): string | null {
  const label = oneLine(line.label)
  const value = oneLine(line.value)
  if (label === '' || value === '') return null
  // A question keeps its own mark; anything else reads as a labelled fact.
  const lead = /[?:]$/.test(label) ? `**${label}**` : `**${label}:**`
  const link = sourceLink(line, page)
  return `- ${lead} ${value}${link === '' ? '' : ` ${link}`}`
}

/** Text inside a table cell cannot close the cell. */
function cell(text: string): string {
  return oneLine(text).replace(/\|/g, '\\|')
}

interface RenderedRow {
  label: string
  value: string
  link: string
}

function renderRow(line: OpeningLine, page: URL): RenderedRow | null {
  const label = cell(line.label)
  const value = cell(line.value)
  if (label === '' || value === '') return null
  return { label, value, link: sourceLink(line, page) }
}

interface RenderedGroup {
  heading: string
  /** Bullet lines, or `rows` when the group is a table. */
  lines: string[]
  rows?: RenderedRow[]
  columns?: readonly [string, string]
}

function size(group: RenderedGroup): number {
  return group.rows === undefined ? group.lines.length : group.rows.length
}

/**
 * A table of the group's rows. A source every row shares is named once under
 * the table; otherwise each row carries its own.
 */
function renderTable(columns: readonly [string, string], rows: readonly RenderedRow[]): string {
  const first = rows[0]?.link ?? ''
  const shared = first !== '' && rows.every((row) => row.link === first)
  const table = [
    `| ${cell(columns[0])} | ${cell(columns[1])} |`,
    '| --- | --- |',
    ...rows.map((row) => {
      const link = shared || row.link === '' ? '' : ` ${row.link}`
      return `| ${row.label} | ${row.value}${link} |`
    }),
  ].join('\n')
  // A blank line ends the table: the source is a paragraph, never a row.
  return shared ? `${table}\n\nSource: ${first}` : table
}

function assemble(heading: string, about: string, groups: readonly RenderedGroup[]): string {
  const parts = [`## ${heading}`]
  if (about !== '') parts.push(about)
  for (const group of groups) {
    if (size(group) === 0) continue
    if (group.heading !== '') parts.push(`**${group.heading}**`)
    parts.push(
      group.rows === undefined || group.columns === undefined
        ? group.lines.join('\n')
        : renderTable(group.columns, group.rows),
    )
  }
  return parts.join('\n\n')
}

/**
 * Render a site's opening block for one page, or `undefined` when there is
 * nothing to add.
 *
 * - A line whose `source` is the page being served is left out.
 * - A group with `columns` is a table, one row a line.
 * - Lines are dropped from the end, last group first, until the block fits its
 *   ceiling. Order in the config is priority.
 * - A block with no lines left is not added at all.
 */
export function renderOpening(opening: GatewayOpening, page: URL): string | undefined {
  const heading = oneLine(opening.heading)
  if (heading === '') return undefined
  const about = opening.about === undefined ? '' : oneLine(opening.about)
  const groups: RenderedGroup[] = opening.groups.map((group) => {
    const kept = group.lines.filter((line) => !statedOnThisPage(line, page))
    const heading = oneLine(group.heading)
    if (group.columns !== undefined) {
      const rows = kept
        .map((line) => renderRow(line, page))
        .filter((row): row is RenderedRow => row !== null)
      return { heading, lines: [], rows, columns: group.columns }
    }
    const lines = kept
      .map((line) => renderLine(line, page))
      .filter((line): line is string => line !== null)
    return { heading, lines }
  })

  const requested = opening.maxBytes ?? OPENING_MAX_BYTES
  const ceiling = Number.isFinite(requested)
    ? Math.max(0, Math.min(Math.floor(requested), OPENING_MAX_BYTES))
    : OPENING_MAX_BYTES

  const totalLines = groups.reduce((sum, group) => sum + size(group), 0)
  if (totalLines === 0) return undefined

  const full = assemble(heading, about, groups)
  if (byteLength(full) <= ceiling) return full

  const sliceGroups = (keep: number): RenderedGroup[] => {
    let remaining = keep
    return groups.map((group) => {
      const count = size(group)
      const take = Math.max(0, Math.min(count, remaining))
      remaining -= take
      return group.rows !== undefined
        ? { ...group, rows: group.rows.slice(0, take) }
        : { ...group, lines: group.lines.slice(0, take) }
    })
  }

  let lo = 0
  let hi = totalLines - 1
  let best: string | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (mid === 0) {
      lo = 1
      continue
    }
    const candidate = assemble(heading, about, sliceGroups(mid))
    if (byteLength(candidate) <= ceiling) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

type OpeningBlock = string | { afterSummary: string }

/**
 * The opening block `config.opening` adds to the copy of `page`, or
 * `undefined` when the option is unset or yields nothing. A function that
 * throws counts as no block: the page is served as it was.
 */
export function openingBlock(config: GatewayConfig, page: URL): OpeningBlock | undefined {
  const option = config.opening
  if (option === undefined) return undefined
  try {
    const opening = typeof option === 'function' ? option(page) : option
    if (!opening) return undefined
    const block = renderOpening(opening, page)
    return block && opening.placement === 'after-summary' ? { afterSummary: block } : block
  } catch {
    return undefined
  }
}

/**
 * Rebilder's page reader sends this header, with the value `1`, when it reads
 * the page a site's home address leads to: `/` itself, or the page `/`
 * redirects to on a site whose home page lives at `/en/` or `/home`.
 */
export const SITE_INDEX_HOME_HEADER = 'x-rebilder-index-home'

/** Whether a request says it is the reader's read of the site's home page. */
export function isHomePageRead(req: Request): boolean {
  return req.headers.get(SITE_INDEX_HOME_HEADER) === '1'
}

/**
 * The opening block for one request. Rebilder's page reader (`rebilder-index/`)
 * reads every page to answer questions at the site's `/ask`. The block repeats
 * on every page, so the reader gets it on the home page only, and its answers
 * are stored once, citing that page. The home page is `/`, or the page the
 * reader names as the home page with `SITE_INDEX_HOME_HEADER` when `/`
 * redirects there. Any other requester gets the block on every page.
 */
export function openingFor(
  config: GatewayConfig,
  page: URL,
  userAgent: string | null,
  homePageRead = false,
): OpeningBlock | undefined {
  if (ownRequestMark(userAgent).siteIndex && page.pathname !== '/' && !homePageRead) {
    return undefined
  }
  return openingBlock(config, page)
}

function atEnd(markdown: string, block: string): string {
  const body = markdown.replace(/\n+$/, '')
  const tail = markdown.endsWith('\n') ? '\n' : ''
  return body === '' ? `${block}${tail}` : `${body}\n\n${block}${tail}`
}

/**
 * By default, the page's own facts come first. A site can place a short
 * action immediately after the summary instead.
 *
 * - A short copy (up to `OPENING_AFTER_PAGE_BYTES`) is read whole: the block
 *   goes at its end, after everything the page says.
 * - A longer copy gets the block after the title, the summary and the page's
 *   leading facts, and before its first section, so it stays near the top.
 * - A copy with no section heading gets the block at its end.
 *
 * Headings inside a fenced code block are not sections. With no block, only the
 * optional invitation is inserted.
 */
export function withOpening(
  copy: string,
  block: OpeningBlock | undefined,
  invitation?: string,
): string {
  // Keep the question address next to the title, even on a page with an
  // early action. Preserve the original short/long cut-off for default sites.
  if (typeof block === 'object') {
    return insertAfterSummary(copy, [invitation, block.afterSummary].filter(Boolean).join('\n\n'))
  }
  const markdown = withAskInvitation(copy, invitation)
  if (block === undefined) return markdown
  if (byteLength(markdown) <= OPENING_AFTER_PAGE_BYTES) return atEnd(markdown, block)
  const lines = markdown.split('\n')
  let start = 0
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1)
    if (close !== -1) start = close + 1
  }
  let fence: string | null = null
  let at = -1
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]?.[0]
    if (marker !== undefined) {
      if (fence === null) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence === null && /^#{2,6} /.test(line)) {
      at = index
      break
    }
  }
  if (at === -1) return atEnd(markdown, block)
  const head = lines.slice(0, at).join('\n').replace(/\n+$/, '')
  const rest = lines.slice(at).join('\n')
  return [head, block, rest].filter((part) => part !== '').join('\n\n')
}
