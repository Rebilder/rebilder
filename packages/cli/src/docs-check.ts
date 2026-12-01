/**
 * docs-check.ts — local, zero-telemetry coding-agent documentation analyzer.
 *
 * Reads the `ArsEvidence` bundle produced by `@rebilder/agent-readability/probe`
 * (browser request, agent `Accept: text/markdown` request, declared Markdown
 * alternate, and `/llms.txt`) and reports where a coding agent following the
 * documentation would succeed or get stuck.
 *
 * Pure analysis: no network calls of its own, no telemetry, never installs
 * packages or executes code. Every regex is linear-time with bounded input.
 */

import type { ArsEvidence, ArsHttpCapture, ArsProbeRecord } from '@rebilder/agent-readability'
import type { ProbeRejection } from '@rebilder/agent-readability/probe'
import type { DocsCheckCommand } from './args'
import { EXIT, type ExitCode } from './exit'
import type { ProbeRunner } from './runtime'

/* ════════════════════════════════════════════════════════════════════════════
 * 1. Report contract
 * ════════════════════════════════════════════════════════════════════════════ */

export type DocsFindingSeverity = 'blocking' | 'should-fix' | 'passed'
export type DocsFindingCheck = 'fetch' | 'install' | 'code' | 'auth' | 'freshness'

export interface DocsFinding {
  /** Stable machine id, e.g. `placeholder-unexplained`. */
  id: string
  check: DocsFindingCheck
  severity: DocsFindingSeverity
  title: string
  detail: string
  /** Quoted snippets or lines from the page (at most three). */
  evidence: string[]
  /** Actionable fix; null for a passed finding. */
  fix: string | null
}

export interface DocsCheckFetchSummary {
  browserStatus: number | null
  agentStatus: number | null
  agentContentType: string | null
  markdown: 'negotiated' | 'alternate' | 'none'
  markdownUrl: string | null
  serverHtmlCodeBlocks: number
  llmsTxt: 'links-page' | 'links-section' | 'no-link' | 'missing' | 'unavailable'
}

export interface DocsCheckReport {
  url: string
  finalUrl: string
  checkedAt: string
  verdict: 'can-follow' | 'likely-stuck'
  /** Titles of the blocking findings, in the order an agent hits them. */
  stuckAt: string[]
  /** Which representation the content checks read: Markdown when served, else server HTML. */
  analyzedSource: 'markdown' | 'html'
  fetch: DocsCheckFetchSummary
  installManagers: string[]
  blocking: DocsFinding[]
  shouldFix: DocsFinding[]
  passed: DocsFinding[]
  findings: DocsFinding[]
  scope: string
}

export type DocsProbeStatus = 'ok' | 'unreachable' | 'policy'

export type DocsCheckPayload =
  | {
      kind: 'rejected'
      url: string
      failOnBlocking: boolean
      rejection: ProbeRejection
      detail: string
    }
  | {
      kind: 'probed'
      url: string
      failOnBlocking: boolean
      probeStatus: DocsProbeStatus
      probeDetail: string | null
      report: DocsCheckReport
    }

export const DOCS_CHECK_SCOPE =
  'This check reads the fetched page locally on your machine. It sends no data to Rebilder, does not install packages, and runs no code.'

/* ════════════════════════════════════════════════════════════════════════════
 * 2. Fetch facts extraction from ArsEvidence
 * ════════════════════════════════════════════════════════════════════════════ */

export interface FetchedRepresentation {
  status: number
  contentType: string | null
  body: string | null
  finalUrl: string
}

export interface DocsFetchFacts {
  url: string
  browser: FetchedRepresentation | null
  agent: FetchedRepresentation | null
  markdown: { source: 'negotiated' | 'alternate'; url: string; body: string } | null
  llmsTxt: { state: 'found' | 'missing' | 'unavailable'; body: string | null; url: string }
}

export function mediaTypeOf(contentType: string | null): string | null {
  if (contentType === null) return null
  return (contentType.split(';')[0] ?? '').trim().toLowerCase() || null
}

/** A Markdown (or plain text) body that is not HTML in disguise. */
export function isMarkdownResponse(contentType: string | null, body: string | null): boolean {
  const type = mediaTypeOf(contentType)
  if (type !== 'text/markdown' && type !== 'text/x-markdown' && type !== 'text/plain') return false
  if (body === null) return false
  return !/^\s*(?:<!doctype html|<html\b)/i.test(body.slice(0, 2000))
}

function captureToRep(capture: ArsHttpCapture): FetchedRepresentation {
  return {
    status: capture.status,
    contentType: capture.headers['content-type']?.[0] ?? null,
    body: capture.body ?? null,
    finalUrl: capture.finalUrl,
  }
}

function recordToRep(record: ArsProbeRecord | null | undefined): FetchedRepresentation | null {
  if (record === null || record === undefined || !record.result.ok) return null
  return captureToRep(record.result.capture)
}

function is2xx(rep: FetchedRepresentation | null): rep is FetchedRepresentation & { body: string } {
  return rep !== null && rep.status >= 200 && rep.status < 300 && rep.body !== null
}

export function factsFromEvidence(evidence: ArsEvidence): DocsFetchFacts {
  const browser = recordToRep(evidence.probes.browser)
  const agent = recordToRep(evidence.probes.agent)
  const alt = recordToRep(evidence.probes.markdownAlternate)

  let markdown: DocsFetchFacts['markdown'] = null
  if (is2xx(agent) && isMarkdownResponse(agent.contentType, agent.body)) {
    markdown = { source: 'negotiated', url: agent.finalUrl, body: agent.body }
  } else if (is2xx(alt) && isMarkdownResponse(alt.contentType, alt.body)) {
    markdown = { source: 'alternate', url: alt.finalUrl, body: alt.body }
  }

  const llmsUrl = `${evidence.target.origin}/llms.txt`
  const llmsRecord = evidence.probes.llmsTxt
  let llmsTxt: DocsFetchFacts['llmsTxt'] = { state: 'unavailable', body: null, url: llmsUrl }
  if (llmsRecord !== null && llmsRecord.result.ok) {
    const cap = llmsRecord.result.capture
    const body = cap.body ?? ''
    const ct = cap.headers['content-type']?.[0] ?? null
    const looksHtml = /^\s*(?:<!doctype html|<html\b)/i.test(body.slice(0, 1000))
    if (cap.status >= 200 && cap.status < 300 && body.trim() !== '' && !looksHtml) {
      llmsTxt = { state: 'found', body, url: llmsUrl }
    } else if (cap.status === 404 || cap.status === 410 || looksHtml || mediaTypeOf(ct) === 'text/html') {
      llmsTxt = { state: 'missing', body: null, url: llmsUrl }
    }
  }

  return {
    url: evidence.target.url,
    browser,
    agent,
    markdown,
    llmsTxt,
  }
}

function classifyEvidenceStatus(evidence: ArsEvidence): {
  status: DocsProbeStatus
  detail: string | null
} {
  const agent = evidence.probes.agent.result
  const browser = evidence.probes.browser.result
  if (agent.ok || browser.ok) return { status: 'ok', detail: null }

  if (agent.error === 'policy-rejected' || browser.error === 'policy-rejected') {
    const detail =
      agent.error === 'policy-rejected'
        ? (agent.detail ?? 'Blocked by robots.txt or probe policy.')
        : (browser.detail ?? 'Blocked by robots.txt or probe policy.')
    return { status: 'policy', detail }
  }

  const detail = browser.detail ?? agent.detail ?? `Probe failed (${browser.error})`
  return { status: 'unreachable', detail }
}

/* ════════════════════════════════════════════════════════════════════════════
 * 3. Document model & parsing
 * ════════════════════════════════════════════════════════════════════════════ */

export interface CodeBlock {
  index: number
  lang: string | null
  code: string
  section: string | null
  before: string
  after: string
}

export type DocNode =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'code'; block: CodeBlock }
  | { kind: 'image'; alt: string; src: string }

export interface DocModel {
  source: 'html' | 'markdown'
  nodes: DocNode[]
  blocks: CodeBlock[]
  prose: string
}

const MAX_CODE_BLOCKS = 80
const MAX_BLOCK_CHARS = 20_000
const CONTEXT_CHARS = 600

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  copy: '©',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code =
        ref[1] === 'x' || ref[1] === 'X'
          ? Number.parseInt(ref.slice(2), 16)
          : Number.parseInt(ref.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole
  })
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, '')
}

function htmlProse(html: string): string[] {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/?(?:p|div|li|ul|ol|tr|td|th|table|section|article|header|footer|aside|nav|blockquote|dd|dt|dl|figure|figcaption|details|summary)\b[^>]*>/gi,
      '\n',
    )
  return decodeEntities(stripTags(withBreaks))
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line !== '')
}

function attrValue(
  tag: string,
  name: 'class' | 'data-language' | 'data-lang' | 'alt' | 'src',
): string | null {
  const patterns: Record<typeof name, RegExp> = {
    class: /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    'data-language': /\sdata-language\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    'data-lang': /\sdata-lang\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    alt: /\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    src: /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  }
  const match = patterns[name].exec(tag)
  if (!match) return null
  return decodeEntities(match[1] ?? match[2] ?? '')
}

const LANG_ALIASES: Readonly<Record<string, string>> = {
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shell: 'shell',
  shellscript: 'shell',
  'shell-session': 'console',
  shellsession: 'console',
  terminal: 'shell',
  console: 'console',
  powershell: 'powershell',
  ps1: 'powershell',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  javascript: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  py: 'python',
  python: 'python',
  python3: 'python',
  plaintext: 'text',
  plain: 'text',
  txt: 'text',
  text: 'text',
  none: 'text',
  yml: 'yaml',
  dotenv: 'env',
  env: 'env',
}

export function normalizeLang(raw: string): string | null {
  const lang = raw
    .trim()
    .toLowerCase()
    .replace(/^\{?\.?/, '')
    .replace(/[{}]/g, '')
    .split(/[\s,:{]/)[0]
  if (lang === undefined || lang === '') return null
  return LANG_ALIASES[lang] ?? lang
}

function languageFromTag(tag: string): string | null {
  const data = attrValue(tag, 'data-language') ?? attrValue(tag, 'data-lang')
  if (data !== null && data.trim() !== '') return normalizeLang(data)
  const classes = attrValue(tag, 'class')
  if (classes === null) return null
  for (const token of classes.split(/\s+/)) {
    const match = /^(?:language|lang|highlight-source|highlight)-([a-z0-9+#._-]{1,30})$/i.exec(
      token,
    )
    if (match?.[1]) return normalizeLang(match[1])
  }
  return null
}

function linkContext(nodes: DocNode[], source: 'html' | 'markdown'): DocModel {
  const blocks: CodeBlock[] = []
  let section: string | null = null
  for (const node of nodes) {
    if (node.kind === 'heading') section = node.text
    if (node.kind === 'code') {
      node.block.section = section
      blocks.push(node.block)
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (node?.kind !== 'code') continue
    let before = ''
    for (let j = i - 1; j >= 0 && before.length < CONTEXT_CHARS; j--) {
      const prev = nodes[j]
      if (prev === undefined || prev.kind === 'code') break
      if (prev.kind === 'text' || prev.kind === 'heading') before = `${prev.text}\n${before}`
    }
    let after = ''
    for (let j = i + 1; j < nodes.length && after.length < CONTEXT_CHARS; j++) {
      const next = nodes[j]
      if (next === undefined || next.kind === 'code' || next.kind === 'heading') break
      if (next.kind === 'text') after = `${after}${next.text}\n`
    }
    node.block.before = before.slice(-CONTEXT_CHARS)
    node.block.after = after.slice(0, CONTEXT_CHARS)
  }
  const prose = nodes
    .flatMap((node) => (node.kind === 'text' || node.kind === 'heading' ? [node.text] : []))
    .join('\n')
  return { source, nodes, blocks, prose }
}

function contentRegion(html: string): string {
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(html)
  if (main?.[1] !== undefined) return main[1]
  const article = /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(html)
  if (article?.[1] !== undefined) return article[1]
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)
  return body?.[1] ?? html
}

export function stripInvisible(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ')
}

export function parseHtmlDocument(html: string): DocModel {
  const region = stripInvisible(contentRegion(stripInvisible(html)))
  const nodes: DocNode[] = []
  const pattern =
    /<pre\b[^>]*>[\s\S]*?<\/pre\s*>|<h([1-6])\b[^>]*>[\s\S]*?<\/h\1\s*>|<img\b[^>]*>/gi
  let last = 0
  let blockIndex = 0
  const pushText = (chunk: string): void => {
    for (const line of htmlProse(chunk)) nodes.push({ kind: 'text', text: line })
  }
  for (let match = pattern.exec(region); match !== null; match = pattern.exec(region)) {
    pushText(region.slice(last, match.index))
    last = match.index + match[0].length
    const whole = match[0]
    if (/^<pre\b/i.test(whole)) {
      if (blockIndex >= MAX_CODE_BLOCKS) continue
      const openPre = /^<pre\b[^>]*>/i.exec(whole)?.[0] ?? ''
      const openCode = /<code\b[^>]*>/i.exec(whole)?.[0] ?? ''
      const wrapper = region.slice(Math.max(0, match.index - 300), match.index)
      const wrapperTags = wrapper.match(/<[a-z][^>]*>/gi) ?? []
      const lang =
        languageFromTag(openPre) ??
        languageFromTag(openCode) ??
        (wrapperTags.length > 0 ? languageFromTag(wrapperTags[wrapperTags.length - 1] ?? '') : null)
      const inner = whole
        .replace(/^<pre\b[^>]*>/i, '')
        .replace(/<\/pre\s*>$/i, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/div>\s*<div\b[^>]*>/gi, '\n')
      const codeText = decodeEntities(stripTags(inner)).replace(/\n$/, '').slice(0, MAX_BLOCK_CHARS)
      nodes.push({
        kind: 'code',
        block: { index: blockIndex++, lang, code: codeText, section: null, before: '', after: '' },
      })
    } else if (/^<h[1-6]\b/i.test(whole)) {
      const level = Number(match[1] ?? '2')
      const text = decodeEntities(stripTags(whole)).replace(/\s+/g, ' ').trim()
      if (text !== '') nodes.push({ kind: 'heading', level, text })
    } else {
      nodes.push({
        kind: 'image',
        alt: (attrValue(whole, 'alt') ?? '').trim(),
        src: (attrValue(whole, 'src') ?? '').trim(),
      })
    }
  }
  pushText(region.slice(last))
  return linkContext(nodes, 'html')
}

export function parseMarkdownDocument(markdown: string): DocModel {
  const nodes: DocNode[] = []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, n) => n > 0 && line.trim() === '---')
    if (end > 0) i = end + 1
  }
  let blockIndex = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      const marker = fence[1] ?? '```'
      const info = (fence[2] ?? '').trim()
      const body: string[] = []
      i++
      while (i < lines.length) {
        const candidate = (lines[i] ?? '').trim()
        const closes =
          candidate.length >= marker.length &&
          candidate[0] === marker[0] &&
          /^(?:`+|~+)$/.test(candidate)
        if (closes) break
        body.push(lines[i] ?? '')
        i++
      }
      i++
      if (blockIndex < MAX_CODE_BLOCKS) {
        nodes.push({
          kind: 'code',
          block: {
            index: blockIndex++,
            lang: info === '' ? null : normalizeLang(info),
            code: body.join('\n').slice(0, MAX_BLOCK_CHARS),
            section: null,
            before: '',
            after: '',
          },
        })
      }
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const text = (heading[2] ?? '').replace(/\s+#+\s*$/, '').trim()
      if (text !== '') nodes.push({ kind: 'heading', level: heading[1]?.length ?? 2, text })
      i++
      continue
    }
    const imagePattern = /!\[([^\]]{0,300})\]\(\s*([^)\s]{1,2048})[^)]{0,300}\)/g
    let rest = line
    for (let image = imagePattern.exec(line); image !== null; image = imagePattern.exec(line)) {
      nodes.push({ kind: 'image', alt: image[1] ?? '', src: image[2] ?? '' })
      rest = rest.replace(image[0], ' ')
    }
    const text = rest.trim()
    if (text !== '') nodes.push({ kind: 'text', text })
    i++
  }
  return linkContext(nodes, 'markdown')
}

/* ════════════════════════════════════════════════════════════════════════════
 * 4. Code, placeholder, install, import, auth & freshness extractors
 * ════════════════════════════════════════════════════════════════════════════ */

const SHELL_LANGS: ReadonlySet<string> = new Set(['shell', 'console', 'powershell', 'cmd', 'bat'])
const JS_LANGS: ReadonlySet<string> = new Set(['javascript', 'typescript', 'jsx', 'tsx'])
const PY_LANGS: ReadonlySet<string> = new Set(['python'])
const NON_RUNNABLE_LANGS: ReadonlySet<string> = new Set(['text', 'output', 'log', 'console', 'diff'])
const MARKUP_LANGS: ReadonlySet<string> = new Set([
  'html',
  'xml',
  'jsx',
  'tsx',
  'vue',
  'svelte',
  'markup',
  'astro',
])
const PROGRAM_LANGS: ReadonlySet<string> = new Set([
  'javascript',
  'typescript',
  'jsx',
  'tsx',
  'python',
  'go',
  'ruby',
  'rust',
  'java',
  'kotlin',
  'csharp',
  'cs',
  'c#',
  'php',
  'swift',
  'dart',
  'elixir',
  'scala',
])

const SHELL_START =
  /^\s*(?:\$|%|>)?\s*(?:npm|npx|pnpm|yarn|bun|pip3?|python3?|uv|poetry|pipenv|curl|wget|git|cd|export|go|cargo|gem|bundle|composer|dotnet|brew|docker|kubectl|mkdir|echo|source)\b/

const PROGRAM_LINE =
  /^\s*(?:import\s+[\w*{'"]|from\s+[\w.]+\s+import\s|(?:const|let|var)\s+[\w${}\s,]+=\s*require\(|export\s+(?:default|const|function|class)\s|package\s+\w+\s*;?\s*$|#include\s*[<"]|using\s+[\w.]+\s*;)/m

const PROMPT = /^\s*(?:\$|%|PS [^>\n]{0,80}>|[A-Za-z]:\\[^>\n]{0,80}>)\s/

function isShellBlock(block: CodeBlock): boolean {
  if (block.lang !== null) return SHELL_LANGS.has(block.lang)
  const first =
    block.code.split('\n').find((line) => line.trim() !== '' && !/^\s*#/.test(line)) ?? ''
  return SHELL_START.test(first)
}

function isProgramBlock(block: CodeBlock): boolean {
  if (block.lang !== null) return PROGRAM_LANGS.has(block.lang)
  return !isShellBlock(block) && PROGRAM_LINE.test(block.code)
}

function stripPrompt(line: string): string {
  return line.replace(PROMPT, '')
}

function promptUse(block: CodeBlock): { promptLines: string[]; outputLines: string[] } {
  const lines = block.code.split('\n')
  const promptLines = lines.filter((line) => PROMPT.test(line))
  if (promptLines.length === 0) return { promptLines, outputLines: [] }
  const outputLines: string[] = []
  let continued = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') {
      continued = false
      continue
    }
    if (PROMPT.test(line)) {
      continued = trimmed.endsWith('\\')
      continue
    }
    if (continued) {
      continued = trimmed.endsWith('\\')
      continue
    }
    if (trimmed.startsWith('#')) continue
    outputLines.push(line)
  }
  return { promptLines, outputLines }
}

function elisionLines(block: CodeBlock): string[] {
  if (block.lang !== null && NON_RUNNABLE_LANGS.has(block.lang)) return []
  return block.code.split('\n').filter((line) => {
    const trimmed = line.trim()
    if (trimmed === '...' || trimmed === '…') return true
    if (/^(?:\/\/|#|--|\/\*|<!--)\s*(?:\.\.\.|…)/.test(trimmed)) return true
    if (trimmed.includes('…')) return true
    return /(?:^|[^\w.])\.\.\.(?![\w$[({'"`.])/.test(line)
  })
}

interface PlaceholderUse {
  token: string
  block: CodeBlock
  line: string
  explained: boolean
}

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\b(?:YOUR|MY)_[A-Z0-9_]{2,40}\b/g,
  /\b(?:your|my)[-_][a-z0-9][a-z0-9_-]{1,40}\b/g,
  /\b(?:REPLACE_ME|CHANGE_?ME|INSERT_[A-Z0-9_]{2,40})\b/g,
  /(?<![\w-])[xX]{3,}(?![\w-])/g,
]
const ANGLE_PLACEHOLDER = /<([A-Za-z][\w -]{0,30})>/g
const ANGLE_KEYWORDS =
  /(?:key|token|secret|password|passwd|id|name|project|org|account|value|url|domain|host|region|user|email|your|workspace|tenant)/i
const EXPLAINS_VALUE =
  /\b(?:replace|substitute|dashboard|settings|console|portal|account page|keys? page|generate|create (?:an?|your|the)|obtain|copy (?:it|your|the)|found (?:in|under|on)|get (?:an?|your)|sign up|you(?:'|’)ll need|retrieve)\b/i

function angleAllowed(block: CodeBlock, line: string, index: number, length: number): boolean {
  const before = line[index - 1]
  const after = line[index + length]
  const quoted = (before === '"' || before === "'") && (after === '"' || after === "'")
  if (quoted) return true
  if (block.lang !== null && MARKUP_LANGS.has(block.lang)) return false
  if (block.lang === null || isShellBlock(block)) return true
  return ['env', 'yaml', 'toml', 'json', 'ini', 'http', 'text', 'properties'].includes(block.lang)
}

function findPlaceholders(blocks: readonly CodeBlock[]): PlaceholderUse[] {
  const seen = new Set<string>()
  const out: PlaceholderUse[] = []
  for (const block of blocks) {
    const context = `${block.before}\n${block.after}`
    for (const line of block.code.split('\n')) {
      const tokens: string[] = []
      for (const pattern of PLACEHOLDER_PATTERNS) {
        for (const match of line.matchAll(pattern)) tokens.push(match[0])
      }
      for (const match of line.matchAll(ANGLE_PLACEHOLDER)) {
        const inner = match[1] ?? ''
        if (!ANGLE_KEYWORDS.test(inner)) continue
        if (!angleAllowed(block, line, match.index ?? 0, match[0].length)) continue
        tokens.push(match[0])
      }
      for (const token of tokens) {
        const key = token.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const bare = token.replace(/^<|>$/g, '').toLowerCase()
        const explained = context.toLowerCase().includes(bare) || EXPLAINS_VALUE.test(context)
        out.push({ token, block, line: line.trim(), explained })
        if (out.length >= 20) return out
      }
    }
  }
  return out
}

type Ecosystem = 'npm' | 'pypi'

interface PackageRef {
  ecosystem: Ecosystem
  name: string
  evidence: string
}

interface InstallCommand {
  manager: string
  ecosystem: Ecosystem | 'other'
  line: string
  packages: PackageRef[]
}

const NPM_SEGMENT = /^[a-z0-9][a-z0-9._~-]{0,213}$/
const PYPI_CHARS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

function isNpmName(name: string): boolean {
  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    if (slash <= 1 || slash !== name.lastIndexOf('/')) return false
    const scope = name.slice(1, slash)
    const pkg = name.slice(slash + 1)
    return scope.length <= 101 && NPM_SEGMENT.test(scope) && NPM_SEGMENT.test(pkg)
  }
  return NPM_SEGMENT.test(name)
}

function isPypiName(name: string): boolean {
  if (name.length === 0 || name.length > 100) return false
  if (!PYPI_CHARS.test(name)) return false
  return /[A-Za-z0-9]$/.test(name)
}

function npmSpec(token: string, line: string): PackageRef | null {
  const cleaned = token.replace(/^['"]|['"]$/g, '')
  if (
    cleaned === '' ||
    /^(?:\.|\/|~|git|https?:|file:|npm:|github:|link:|workspace:)/.test(cleaned)
  ) {
    return null
  }
  const at = cleaned.startsWith('@') ? cleaned.indexOf('@', 1) : cleaned.indexOf('@')
  const name = at > 0 ? cleaned.slice(0, at) : cleaned
  if (!isNpmName(name)) return null
  return { ecosystem: 'npm', name, evidence: line }
}

function pypiSpec(token: string, line: string): PackageRef | null {
  const cleaned = token.replace(/^['"]|['"],?$/g, '').trim()
  if (
    cleaned === '' ||
    cleaned.includes('/') ||
    cleaned.endsWith('.whl') ||
    cleaned.startsWith('.')
  ) {
    return null
  }
  const opIndex = cleaned.search(/===|==|~=|>=|<=|!=|>|</)
  const head = (opIndex >= 0 ? cleaned.slice(0, opIndex) : cleaned).trim()
  const bracket = head.indexOf('[')
  const name = (bracket >= 0 ? head.slice(0, bracket) : head).trim()
  if (!isPypiName(name)) return null
  return { ecosystem: 'pypi', name, evidence: line }
}

interface ManagerRule {
  manager: string
  ecosystem: Ecosystem | 'other'
  pattern: RegExp
}

const MANAGER_RULES: readonly ManagerRule[] = [
  { manager: 'npm', ecosystem: 'npm', pattern: /^npm\s+(?:install|i|add)(?=\s|$)/ },
  { manager: 'pnpm', ecosystem: 'npm', pattern: /^pnpm\s+(?:add|install|i)(?=\s|$)/ },
  { manager: 'yarn', ecosystem: 'npm', pattern: /^yarn\s+(?:global\s+add|add)(?=\s|$)/ },
  { manager: 'bun', ecosystem: 'npm', pattern: /^bun\s+(?:add|install|i)(?=\s|$)/ },
  {
    manager: 'pip',
    ecosystem: 'pypi',
    pattern: /^(?:python3?\s+-m\s+pip3?|pip3?)\s+install(?=\s|$)/,
  },
  { manager: 'uv', ecosystem: 'pypi', pattern: /^uv\s+(?:pip\s+install|add)(?=\s|$)/ },
  { manager: 'poetry', ecosystem: 'pypi', pattern: /^poetry\s+add(?=\s|$)/ },
  { manager: 'pipenv', ecosystem: 'pypi', pattern: /^pipenv\s+install(?=\s|$)/ },
  { manager: 'go', ecosystem: 'other', pattern: /^go\s+(?:get|install)(?=\s|$)/ },
  { manager: 'cargo', ecosystem: 'other', pattern: /^cargo\s+(?:add|install)(?=\s|$)/ },
  { manager: 'gem', ecosystem: 'other', pattern: /^(?:gem\s+install|bundle\s+add)(?=\s|$)/ },
  { manager: 'composer', ecosystem: 'other', pattern: /^composer\s+require(?=\s|$)/ },
  { manager: 'dotnet', ecosystem: 'other', pattern: /^dotnet\s+add\s+package(?=\s|$)/ },
  { manager: 'brew', ecosystem: 'other', pattern: /^brew\s+install(?=\s|$)/ },
]

const ARG_FLAGS: ReadonlySet<string> = new Set([
  '-r',
  '--requirement',
  '-e',
  '--editable',
  '-c',
  '--constraint',
  '-i',
  '--index-url',
  '--extra-index-url',
  '--registry',
  '--filter',
  '-w',
  '--workspace',
  '-C',
  '--cwd',
])

function parseInstallLine(raw: string): InstallCommand | null {
  const line = stripPrompt(raw).trim().replace(/^sudo\s+/, '')
  for (const rule of MANAGER_RULES) {
    const head = rule.pattern.exec(line)
    if (!head) continue
    const tail = line.slice(head[0].length).split(/\s(?:&&|\|\||;|\||#)\s?|[;|]/)[0] ?? ''
    const tokens = tail.split(/\s+/).filter((token) => token !== '' && token !== '\\')
    const packages: PackageRef[] = []
    for (let n = 0; n < tokens.length; n++) {
      const token = tokens[n] ?? ''
      if (token.startsWith('-')) {
        if (ARG_FLAGS.has(token)) n++
        continue
      }
      if (rule.ecosystem === 'npm') {
        const ref = npmSpec(token, line)
        if (ref) packages.push(ref)
      } else if (rule.ecosystem === 'pypi') {
        const ref = pypiSpec(token, line)
        if (ref) packages.push(ref)
      }
    }
    return { manager: rule.manager, ecosystem: rule.ecosystem, line, packages }
  }
  return null
}

function findInstallCommands(doc: DocModel): InstallCommand[] {
  const out: InstallCommand[] = []
  const seen = new Set<string>()
  const add = (command: InstallCommand | null): void => {
    if (command === null || seen.has(command.line) || out.length >= 30) return
    seen.add(command.line)
    out.push(command)
  }
  for (const block of doc.blocks) {
    if (!(isShellBlock(block) || block.lang === null || block.lang === 'text')) continue
    for (const line of block.code.split('\n')) add(parseInstallLine(line))
  }
  for (const node of doc.nodes) {
    if (node.kind !== 'text') continue
    const inline =
      /\b((?:npm|pnpm|yarn|bun|pip3?|python3? -m pip|uv|poetry|pipenv|go|cargo|gem|composer|dotnet|brew)\s+(?:install|i|add|get|require|pip install)\b[^`\n]{0,160})/.exec(
        node.text,
      )
    if (inline?.[1]) add(parseInstallLine(inline[1].replace(/[.,)]+$/, '')))
  }
  return out
}

const NODE_BUILTINS: ReadonlySet<string> = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
])

const PY_STDLIB: ReadonlySet<string> = new Set([
  '__future__',
  'abc',
  'argparse',
  'asyncio',
  'base64',
  'collections',
  'contextlib',
  'copy',
  'csv',
  'dataclasses',
  'datetime',
  'decimal',
  'enum',
  'functools',
  'glob',
  'hashlib',
  'hmac',
  'http',
  'importlib',
  'io',
  'itertools',
  'json',
  'logging',
  'math',
  'os',
  'pathlib',
  'pickle',
  'pprint',
  'random',
  're',
  'shutil',
  'signal',
  'socket',
  'sqlite3',
  'ssl',
  'string',
  'subprocess',
  'sys',
  'tempfile',
  'textwrap',
  'threading',
  'time',
  'traceback',
  'typing',
  'unittest',
  'urllib',
  'uuid',
  'warnings',
  'xml',
  'zipfile',
])

interface ImportRef {
  ecosystem: Ecosystem
  name: string
  line: string
}

function npmPackageOf(specifier: string): string | null {
  if (/^(?:\.|\/|node:|#|https?:|~|@\/|bun:|deno:|jsr:|npm:)/.test(specifier)) return null
  const parts = specifier.split('/')
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')
  if (!isNpmName(name) || NODE_BUILTINS.has(name)) return null
  return name
}

function findImports(doc: DocModel): ImportRef[] {
  const out: ImportRef[] = []
  const seen = new Set<string>()
  const add = (ref: ImportRef): void => {
    const key = `${ref.ecosystem}:${ref.name}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(ref)
  }
  for (const block of doc.blocks) {
    const lang = block.lang
    const js = lang !== null && JS_LANGS.has(lang)
    const py = lang !== null && PY_LANGS.has(lang)
    if (!js && !py && lang !== null) continue
    for (const line of block.code.split('\n')) {
      if (js || lang === null) {
        for (const match of line.matchAll(
          /\b(?:from|import|require\(|import\()\s*['"]([^'"\s]{1,214})['"]/g,
        )) {
          const name = npmPackageOf(match[1] ?? '')
          if (name !== null) add({ ecosystem: 'npm', name, line: line.trim() })
        }
      }
      if (py || lang === null) {
        const fromImport = /^\s*from\s+([A-Za-z_][\w.]{0,100})\s+import\b/.exec(line)
        const plainImport = /^\s*import\s+([A-Za-z_][\w., ]{0,200})$/.exec(line)
        const modules = fromImport
          ? [fromImport[1] ?? '']
          : plainImport
            ? (plainImport[1] ?? '').split(',').map((part) => part.trim().split(/\s+/)[0] ?? '')
            : []
        for (const moduleName of modules) {
          const top = moduleName.split('.')[0] ?? ''
          if (top === '' || PY_STDLIB.has(top) || /['"]/.test(line)) continue
          if (lang === null && /\bfrom\s+['"]/.test(line)) continue
          add({ ecosystem: 'pypi', name: top, line: line.trim() })
        }
      }
    }
  }
  return out.slice(0, 40)
}

const PY_IMPORT_ALIASES: Readonly<Record<string, string>> = {
  bs4: 'beautifulsoup4',
  PIL: 'pillow',
  yaml: 'pyyaml',
  cv2: 'opencv-python',
  sklearn: 'scikit-learn',
  dotenv: 'python-dotenv',
  dateutil: 'python-dateutil',
  jwt: 'pyjwt',
  magic: 'python-magic',
  OpenSSL: 'pyopenssl',
}

function normalizePy(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '_')
}

function installProvides(installed: PackageRef, imported: ImportRef): boolean {
  if (installed.ecosystem !== imported.ecosystem) return false
  if (installed.ecosystem === 'npm') return installed.name === imported.name
  const dist = normalizePy(installed.name)
  const importedModule = normalizePy(imported.name)
  const alias = PY_IMPORT_ALIASES[imported.name]
  if (alias !== undefined && normalizePy(alias) === dist) return true
  const stripped = dist.replace(/^(?:python|py)_/, '').replace(/_(?:python|py|sdk|client)$/, '')
  return (
    dist === importedModule ||
    stripped === importedModule ||
    dist.startsWith(`${importedModule}_`) ||
    importedModule.startsWith(`${stripped}_`)
  )
}

const CREDENTIAL_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|AUTH|API)/

function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name)
}

function envNamesReadByCode(blocks: readonly CodeBlock[]): string[] {
  const names = new Set<string>()
  const readers: readonly RegExp[] = [
    /process\.env\.([A-Z][A-Z0-9_]{1,80})/g,
    /process\.env\[\s*['"]([A-Z][A-Z0-9_]{1,80})['"]\s*\]/g,
    /import\.meta\.env\.([A-Z][A-Z0-9_]{1,80})/g,
    /os\.environ\[\s*['"]([A-Z][A-Z0-9_]{1,80})['"]\s*\]/g,
    /os\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]/g,
    /os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]/g,
    /Deno\.env\.get\(\s*['"]([A-Z][A-Z0-9_]{1,80})['"]/g,
    /\bENV\[\s*['"]([A-Z][A-Z0-9_]{1,80})['"]\s*\]/g,
    /os\.Getenv\(\s*"([A-Z][A-Z0-9_]{1,80})"/g,
    /System\.getenv\(\s*"([A-Z][A-Z0-9_]{1,80})"/g,
    /Environment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]{1,80})"/g,
  ]
  for (const block of blocks) {
    for (const reader of readers) {
      for (const match of block.code.matchAll(reader)) if (match[1]) names.add(match[1])
    }
    if (isShellBlock(block)) {
      for (const line of block.code.split('\n')) {
        const trimmed = stripPrompt(line).trim().replace(/^export\s+/, '')
        if (/^[A-Z][A-Z0-9_]*=/.test(trimmed)) continue
        for (const match of line.matchAll(/\$\{?([A-Z][A-Z0-9]*_[A-Z0-9_]{1,80})\}?/g)) {
          if (match[1]) names.add(match[1])
        }
      }
    }
  }
  return [...names].filter(isCredentialName).slice(0, 20)
}

function envNamesInSetup(doc: DocModel): string[] {
  const names = new Set<string>()
  for (const block of doc.blocks) {
    const setupBlock =
      isShellBlock(block) || block.lang === 'env' || block.lang === null || block.lang === 'text'
    if (!setupBlock) continue
    for (const line of block.code.split('\n')) {
      const cleaned = stripPrompt(line)
        .trim()
        .replace(/^(?:export\s+|set\s+|\$env:)/, '')
      const assignment = /^([A-Z][A-Z0-9]*_[A-Z0-9_]{1,80})\s*=/.exec(cleaned)
      if (assignment?.[1]) names.add(assignment[1])
    }
  }
  for (const match of doc.prose.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]{1,80})\b/g)) {
    if (match[1]) names.add(match[1])
  }
  return [...names].filter(isCredentialName).slice(0, 20)
}

const CREDENTIAL_SOURCE: readonly RegExp[] = [
  /\b(?:api[ -]?keys?|tokens?|secrets?|credentials?|access keys?)\b[^.\n]{0,100}\b(?:dashboard|settings|console|portal|account|create|generate|get|obtain|sign up|copy|issued|from)\b/i,
  /\b(?:dashboard|settings|console|portal|create|generate|get|obtain|copy|sign up)\b[^.\n]{0,100}\b(?:api[ -]?keys?|tokens?|secrets?|credentials?|access keys?)\b/i,
]

function credentialSourceSentence(prose: string): string | null {
  for (const line of prose.split('\n')) {
    for (const pattern of CREDENTIAL_SOURCE) {
      if (pattern.exec(line)) return line.length > 240 ? `${line.slice(0, 237)}…` : line
    }
  }
  return null
}

function examplesNeedCredential(
  blocks: readonly CodeBlock[],
  placeholders: readonly PlaceholderUse[],
): string | null {
  const envName = envNamesReadByCode(blocks)[0]
  if (envName !== undefined) return envName
  const keyPlaceholder = placeholders.find((use) =>
    /key|token|secret|password|credential/i.test(use.token),
  )
  if (keyPlaceholder !== undefined) return keyPlaceholder.token
  for (const block of blocks) {
    const auth = /\b(?:Authorization|X-Api-Key|api[_-]?key|apiKey)\b/i.exec(block.code)
    if (auth) return auth[0]
  }
  return null
}

function runnableExample(blocks: readonly CodeBlock[]): CodeBlock | null {
  for (const block of blocks) {
    if (elisionLines(block).length > 0) continue
    if (isProgramBlock(block)) {
      const lines = block.code.split('\n').filter((line) => line.trim() !== '')
      if (lines.length >= 3 || /\b(?:import|require|from|package|using|use)\b/.test(block.code)) {
        return block
      }
    }
    if (isShellBlock(block) && /\bcurl\b[^\n]*https?:\/\//.test(block.code)) return block
  }
  return null
}

const VERIFY_TEXT =
  /\b(?:you should see|expected output|should (?:print|return|output|log|see|respond)|prints?|outputs?|returns?|responds? with|verify|confirm|check that|to test|succeeded|success(?:fully)?|if (?:it|everything) (?:works|worked))\b/i

function verificationSignal(doc: DocModel, example: CodeBlock | null): string | null {
  for (const block of doc.blocks) {
    if (
      block.lang === 'output' ||
      block.lang === 'console' ||
      /^(?:output|response|result)\b/i.test(block.section ?? '')
    ) {
      return `An output block${block.section ? ` under “${block.section}”` : ''}`
    }
    const comment =
      /(?:\/\/|#)\s*(?:=>|→|output:|prints?:?|returns?:?|expected:?)[^\n]{0,120}/i.exec(block.code)
    if (comment) return comment[0].trim()
  }
  const lines =
    example === null ? doc.prose.split('\n') : `${example.after}\n${doc.prose}`.split('\n')
  for (const line of lines) {
    if (VERIFY_TEXT.test(line)) return line.length > 240 ? `${line.slice(0, 237)}…` : line
  }
  return null
}

const DATE_TEXT =
  /\b(?:last (?:updated|modified|edited|reviewed)|updated(?: on)?|modified)\s*:?\s*((?:[A-Z][a-z]{2,8}\.? \d{1,2},? \d{4})|(?:\d{1,2} [A-Z][a-z]{2,8}\.? \d{4})|(?:\d{4}-\d{2}-\d{2})|(?:\d{1,2}\/\d{1,2}\/\d{4}))/i

function statedUpdatedDate(
  html: string | null,
  markdown: string | null,
): { date: string; where: string } | null {
  if (html !== null) {
    const meta =
      /<meta\b[^>]*(?:property|name|itemprop)\s*=\s*["'](?:article:modified_time|og:updated_time|last-modified|dateModified|revised)["'][^>]*>/i.exec(
        html,
      )
    if (meta) {
      const content = /\scontent\s*=\s*["']([^"']{4,40})["']/i.exec(meta[0])
      if (content?.[1]) return { date: content[1], where: 'page metadata' }
    }
    const jsonLd = /"dateModified"\s*:\s*"([^"]{4,40})"/.exec(html)
    if (jsonLd?.[1]) return { date: jsonLd[1], where: 'structured data (dateModified)' }
  }
  if (markdown !== null && markdown.startsWith('---')) {
    const front =
      /^(?:last_?updated|lastUpdated|updated|last_modified|date_modified|modified)\s*:\s*["']?([^"'\n]{4,40})/im.exec(
        markdown.slice(0, 2000),
      )
    if (front?.[1]) return { date: front[1].trim(), where: 'front matter' }
  }
  const visible = [
    html === null ? '' : htmlProse(stripInvisible(html)).join('\n'),
    markdown ?? '',
  ].join('\n')
  const prose = DATE_TEXT.exec(visible)
  if (prose?.[1]) return { date: prose[1], where: 'page text' }
  if (html !== null) {
    const time = /<time\b[^>]*\sdatetime\s*=\s*["']([^"']{4,40})["']/i.exec(html)
    if (time?.[1]) return { date: time[1], where: 'a <time> element' }
  }
  return null
}

function excerpt(text: string, maxLines = 4, maxChars = 280): string {
  const lines = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(0, maxLines)
  const joined = lines.join('\n')
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
}

/* ════════════════════════════════════════════════════════════════════════════
 * 5. llms.txt & finding builders
 * ════════════════════════════════════════════════════════════════════════════ */

function comparablePath(href: string): string | null {
  try {
    const url = new URL(href)
    return `${url.host}${url.pathname
      .replace(/\/index(?:\.html|\.htm|\.md)?$/, '')
      .replace(/\.(?:md|html?)$/, '')
      .replace(/\/$/, '')}`
  } catch {
    return null
  }
}

export function llmsTxtCoverage(
  body: string,
  pageUrl: string,
): 'links-page' | 'links-section' | 'no-link' {
  const page = comparablePath(pageUrl)
  if (page === null) return 'no-link'
  const parent = page.includes('/') ? page.slice(0, page.lastIndexOf('/')) : page
  let section = false
  for (const match of body.matchAll(
    /\]\(\s*([^)\s]{1,2048})\s*\)|(https?:\/\/[^\s)>\]]{1,2048})/g,
  )) {
    const raw = match[1] ?? match[2] ?? ''
    let href: string
    try {
      href = new URL(raw, pageUrl).href
    } catch {
      continue
    }
    const linked = comparablePath(href)
    if (linked === null) continue
    if (linked === page) return 'links-page'
    if (parent.includes('/') && (linked === parent || linked.startsWith(`${parent}/`))) {
      section = true
    }
  }
  return section ? 'links-section' : 'no-link'
}

function codeInline(text: string): string {
  return `\`${text.replace(/`/g, '')}\``
}

function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

function namedInProse(name: string, prose: string): boolean {
  const hay = prose.toLowerCase()
  const needle = name.toLowerCase()
  if (needle === '') return false
  const plainWord = /^[a-z]+$/.test(needle)
  const outside = (ch: string | undefined) => ch === undefined || !/[\w@/-]/.test(ch)
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    if (!outside(hay[at - 1])) continue
    const end = at + needle.length
    if (hay.startsWith('.js', end) && outside(hay[end + 3])) return true
    if (!outside(hay[end])) continue
    if (!plainWord) return true
    if (/^\s+(?:v?\d|apps?\b|projects?\b|applications?\b)/.test(hay.slice(end, end + 16))) {
      return true
    }
  }
  return false
}

function fetchFindings(
  facts: DocsFetchFacts,
  html: DocModel | null,
  content: DocModel | null,
): DocsFinding[] {
  const out: DocsFinding[] = []
  const agentType = mediaTypeOf(facts.agent?.contentType ?? null)

  if (facts.markdown?.source === 'negotiated') {
    out.push({
      id: 'markdown-negotiated',
      check: 'fetch',
      severity: 'passed',
      title: 'Serves Markdown to agents that ask for it',
      detail: `A request with \`Accept: text/markdown\` received \`${agentType ?? 'text/markdown'}\`.`,
      evidence: [excerpt(facts.markdown.body.replace(/^---\n[\s\S]*?\n---\n/, ''), 3)],
      fix: null,
    })
  } else if (facts.markdown?.source === 'alternate') {
    out.push({
      id: 'markdown-alternate',
      check: 'fetch',
      severity: 'passed',
      title: 'Links a Markdown copy of the page',
      detail: `The page declares a Markdown alternate at ${facts.markdown.url}, and it returned Markdown.`,
      evidence: [facts.markdown.url],
      fix: null,
    })
  } else {
    out.push({
      id: 'markdown-missing',
      check: 'fetch',
      severity: 'should-fix',
      title: 'No Markdown version of the page',
      detail: `A request with \`Accept: text/markdown\` received ${agentType === null ? 'no content type' : `\`${agentType}\``}, and the page declares no Markdown alternate. Coding agents then read the HTML, navigation and all.`,
      evidence: [`Content-Type: ${facts.agent?.contentType ?? 'not sent'}`],
      fix: 'Serve `text/markdown` when the Accept header prefers it, or link a copy with `<link rel="alternate" type="text/markdown" href="…">`.',
    })
  }

  const htmlBlocks = html?.blocks.length ?? 0
  const contentBlocks = content?.blocks.length ?? 0
  if (html !== null && htmlBlocks > 0) {
    out.push({
      id: 'server-html-has-code',
      check: 'fetch',
      severity: 'passed',
      title: 'Instructions are in the server HTML',
      detail: `The HTML response contains ${htmlBlocks} code ${htmlBlocks === 1 ? 'block' : 'blocks'} before any JavaScript runs.`,
      evidence: [excerpt(html.blocks[0]?.code ?? '', 2)],
      fix: null,
    })
  } else if (html !== null && facts.markdown !== null && contentBlocks > 0) {
    out.push({
      id: 'code-needs-javascript',
      check: 'fetch',
      severity: 'should-fix',
      title: 'Code examples appear only after JavaScript runs',
      detail: `The Markdown copy has ${contentBlocks} code ${contentBlocks === 1 ? 'block' : 'blocks'}, but the HTML response has none. Agents that fetch the HTML without running JavaScript see no commands.`,
      evidence: [`${html.prose.length} characters of text and 0 code blocks in the HTML response`],
      fix: 'Render code examples on the server, or prerender the docs pages.',
    })
  } else if (html !== null && contentBlocks === 0 && html.prose.length < 400) {
    out.push({
      id: 'content-needs-javascript',
      check: 'fetch',
      severity: 'blocking',
      title: 'The page content needs JavaScript to appear',
      detail: `The HTML response holds only ${html.prose.length} characters of text and no code blocks, so an agent that reads the response sees no instructions.`,
      evidence: [excerpt(html.prose, 3) || '(no visible text)'],
      fix: 'Render the docs on the server or prerender them, and serve a Markdown copy to agents.',
    })
  }

  if (facts.llmsTxt.state === 'missing') {
    out.push({
      id: 'llms-txt-missing',
      check: 'fetch',
      severity: 'should-fix',
      title: 'No /llms.txt on this site',
      detail: `${facts.llmsTxt.url} did not return a file. An llms.txt gives agents a map of the docs, with links to the pages that matter.`,
      evidence: [facts.llmsTxt.url],
      fix: 'Publish /llms.txt with a link to this page under its section.',
    })
  } else if (facts.llmsTxt.state === 'found' && facts.llmsTxt.body !== null) {
    const coverage = llmsTxtCoverage(facts.llmsTxt.body, facts.url)
    if (coverage === 'no-link') {
      out.push({
        id: 'llms-txt-no-link',
        check: 'fetch',
        severity: 'should-fix',
        title: '/llms.txt does not link this page',
        detail: 'The site has an llms.txt, but no link in it points at this page or its section.',
        evidence: [facts.llmsTxt.url],
        fix: `Add a link to ${facts.url} under the matching section of /llms.txt.`,
      })
    } else {
      out.push({
        id: coverage === 'links-page' ? 'llms-txt-links-page' : 'llms-txt-links-section',
        check: 'fetch',
        severity: 'passed',
        title:
          coverage === 'links-page' ? '/llms.txt links this page' : '/llms.txt links this section',
        detail:
          coverage === 'links-page'
            ? 'An agent starting from /llms.txt can find this page.'
            : 'An agent starting from /llms.txt can find pages next to this one.',
        evidence: [facts.llmsTxt.url],
        fix: null,
      })
    }
  }
  return out
}

function codeFindings(doc: DocModel): DocsFinding[] {
  const out: DocsFinding[] = []
  const blocks = doc.blocks
  if (blocks.length === 0) {
    out.push({
      id: 'no-code',
      check: 'code',
      severity: 'blocking',
      title: 'No code examples on this page',
      detail: 'The page has no code blocks, so an agent has no command or snippet to copy.',
      evidence: [excerpt(doc.prose, 2) || '(no visible text)'],
      fix: 'Show the install command and a minimal example as code blocks.',
    })
    return out
  }

  const unlabeled = blocks.filter((block) => block.lang === null)
  if (unlabeled.length > 0) {
    out.push({
      id: 'code-unlabeled',
      check: 'code',
      severity: 'should-fix',
      title: `${unlabeled.length} of ${blocks.length} code ${blocks.length === 1 ? 'block' : 'blocks'} ${unlabeled.length === 1 ? 'has' : 'have'} no language label`,
      detail:
        'Without a label an agent has to guess which blocks are terminal commands and which are source files.',
      evidence: unlabeled.slice(0, 3).map((block) => excerpt(block.code, 2)),
      fix: 'Label every block (```bash, ```ts, ```python) and use `text` for output.',
    })
  } else {
    out.push({
      id: 'code-labeled',
      check: 'code',
      severity: 'passed',
      title: 'Every code block has a language label',
      detail: `${blocks.length} code ${blocks.length === 1 ? 'block' : 'blocks'}, all labeled.`,
      evidence: [],
      fix: null,
    })
  }

  const prompted: { block: CodeBlock; prompts: string[]; output: string[] }[] = []
  for (const block of blocks) {
    if (!isShellBlock(block)) continue
    const use = promptUse(block)
    if (use.promptLines.length > 0) {
      prompted.push({ block, prompts: use.promptLines, output: use.outputLines })
    }
  }
  const mixed = prompted.filter((entry) => entry.output.length > 0)
  if (mixed.length > 0) {
    out.push({
      id: 'shell-mixes-output',
      check: 'code',
      severity: 'should-fix',
      title: 'Shell examples mix commands with their output',
      detail: `${mixed.length} terminal ${mixed.length === 1 ? 'block puts' : 'blocks put'} \`$\`-prompted commands and output lines together. Copied whole, the output lines run as commands.`,
      evidence: mixed.slice(0, 3).map((entry) => excerpt(entry.block.code, 4)),
      fix: 'Put commands in their own block with no prompt, and show expected output in a separate `text` block.',
    })
  } else if (prompted.length > 0) {
    out.push({
      id: 'shell-prompts',
      check: 'code',
      severity: 'should-fix',
      title: 'Shell commands start with a prompt',
      detail: 'Copied as written, `$ npm install` fails with “command not found: $”.',
      evidence: prompted.slice(0, 3).map((entry) => entry.prompts[0]?.trim() ?? ''),
      fix: 'Remove the `$` prompts from command blocks.',
    })
  }

  const placeholders = findPlaceholders(blocks)
  const unexplained = placeholders.filter((use) => !use.explained)
  for (const use of unexplained.slice(0, 3)) {
    out.push({
      id: 'placeholder-unexplained',
      check: 'code',
      severity: 'blocking',
      title: `Placeholder ${codeInline(use.token)} has no explanation`,
      detail: `The text around this block does not say what to put in ${codeInline(use.token)} or where that value comes from, so an agent cannot fill it in.`,
      evidence: [use.line],
      fix: `Say where ${codeInline(use.token)} comes from next to the block (for example, “Create a key under Settings → API keys”), or read it from an environment variable the setup step names.`,
    })
  }
  if (placeholders.length > 0 && unexplained.length === 0) {
    out.push({
      id: 'placeholders-explained',
      check: 'code',
      severity: 'passed',
      title: 'Placeholders are explained',
      detail: `${listWords(placeholders.slice(0, 4).map((use) => codeInline(use.token)))} ${placeholders.length === 1 ? 'is' : 'are'} explained next to the code.`,
      evidence: [],
      fix: null,
    })
  }

  const elided = blocks
    .map((block) => ({ block, lines: elisionLines(block) }))
    .filter((entry) => entry.lines.length > 0)
  if (elided.length > 0) {
    out.push({
      id: 'code-elisions',
      check: 'code',
      severity: 'should-fix',
      title: 'Code meant to be run has “...” gaps',
      detail: `${elided.length} code ${elided.length === 1 ? 'block leaves' : 'blocks leave'} out part of the code with \`...\`. An agent copying the block gets code that does not parse or run.`,
      evidence: elided.slice(0, 3).map((entry) => entry.lines[0]?.trim() ?? ''),
      fix: 'Show the complete snippet, or mark the block as a fragment and link the full example.',
    })
  }

  const installHeading =
    /\b(?:install|installation|set ?up|getting started|quick ?start|configure|configuration|prerequisites?|step \d+)\b/i
  let section: string | null = null
  let sectionHasCode = false
  let sectionImages: { alt: string; src: string }[] = []
  const imageOnly: string[] = []
  const flush = (): void => {
    if (
      section !== null &&
      installHeading.test(section) &&
      !sectionHasCode &&
      sectionImages.length > 0
    ) {
      const image = sectionImages[0]
      imageOnly.push(
        `“${section}”: ${image?.alt ? `image “${image.alt}”` : `image ${image?.src ?? ''}`}`,
      )
    }
  }
  for (const node of doc.nodes) {
    if (node.kind === 'heading') {
      flush()
      section = node.text
      sectionHasCode = false
      sectionImages = []
    } else if (node.kind === 'code') sectionHasCode = true
    else if (node.kind === 'image') sectionImages.push(node)
  }
  flush()
  if (imageOnly.length > 0) {
    out.push({
      id: 'screenshot-only-step',
      check: 'code',
      severity: 'should-fix',
      title: 'A setup step is shown only as an image',
      detail:
        'These setup sections have a screenshot and no command or code. An agent cannot read the step from the image.',
      evidence: imageOnly.slice(0, 3),
      fix: 'Write the step as text, with the exact command, setting name or value, and keep the screenshot as a supplement.',
    })
  }
  return out
}

function installFindings(
  commands: readonly InstallCommand[],
  imports: readonly ImportRef[],
  prose: string,
): DocsFinding[] {
  const out: DocsFinding[] = []
  if (commands.length === 0) {
    const first = imports[0]
    out.push(
      first !== undefined
        ? {
            id: 'install-missing',
            check: 'install',
            severity: 'blocking',
            title: `The examples import ${codeInline(first.name)}, but the page never installs it`,
            detail:
              'There is no install command on the page, so an agent has to guess the package name and manager.',
            evidence: [first.line],
            fix: `Add the install command for each package manager you support, for example ${codeInline(first.ecosystem === 'npm' ? `npm install ${first.name}` : `pip install ${first.name}`)}.`,
          }
        : {
            id: 'install-none',
            check: 'install',
            severity: 'should-fix',
            title: 'No install command on this page',
            detail:
              'If this page is where a developer starts, an agent needs the exact install command here.',
            evidence: [],
            fix: 'Add the install command near the top, in a labeled terminal block.',
          },
    )
    return out
  }

  const managers = [...new Set(commands.map((command) => command.manager))]
  out.push({
    id: 'install-found',
    check: 'install',
    severity: 'passed',
    title: `Install command for ${listWords(managers)}`,
    detail: `The page shows ${commands.length === 1 ? 'an install command' : `${commands.length} install commands`}.`,
    evidence: commands.slice(0, 3).map((command) => command.line),
    fix: null,
  })

  for (const ecosystem of ['npm', 'pypi'] as const) {
    const installed = commands
      .flatMap((command) => command.packages)
      .filter((ref) => ref.ecosystem === ecosystem)
    const imported = imports.filter((ref) => ref.ecosystem === ecosystem)
    if (installed.length === 0 || imported.length === 0) continue
    const provided = imported.filter((ref) => installed.some((pkg) => installProvides(pkg, ref)))
    if (provided.length === 0) {
      const importedRef = imported[0]
      out.push({
        id: 'install-import-mismatch',
        check: 'install',
        severity: 'blocking',
        title: 'The install command and the import name different packages',
        detail: `The page installs ${listWords(installed.slice(0, 3).map((ref) => codeInline(ref.name)))} but the example imports ${codeInline(importedRef?.name ?? '')}. An agent following both gets a “module not found” error.`,
        evidence: [installed[0]?.evidence ?? '', importedRef?.line ?? ''],
        fix: 'Make the install command and the import use the same package name.',
      })
      continue
    }
    const missing = imported.filter(
      (ref) =>
        !installed.some((pkg) => installProvides(pkg, ref)) && !namedInProse(ref.name, prose),
    )
    if (missing.length > 0) {
      out.push({
        id: 'import-not-installed',
        check: 'install',
        severity: 'should-fix',
        title: `The examples import ${listWords(missing.slice(0, 3).map((ref) => codeInline(ref.name)))}, which the install step does not install`,
        detail: 'If the example needs these packages, an agent has to discover that from an error.',
        evidence: missing.slice(0, 3).map((ref) => ref.line),
        fix: 'Add the packages to the install command, or say that they are already expected in the project.',
      })
    } else {
      out.push({
        id: 'install-import-match',
        check: 'install',
        severity: 'passed',
        title: 'Install and import names match',
        detail: `${listWords(provided.slice(0, 3).map((ref) => codeInline(ref.name)))} ${provided.length === 1 ? 'is' : 'are'} installed and imported under the same name.`,
        evidence: [],
        fix: null,
      })
    }
  }
  return out
}

function authFindings(doc: DocModel): DocsFinding[] {
  const out: DocsFinding[] = []
  const placeholders = findPlaceholders(doc.blocks)
  const needs = examplesNeedCredential(doc.blocks, placeholders)
  if (needs !== null) {
    const source = credentialSourceSentence(doc.prose)
    out.push(
      source === null
        ? {
            id: 'credential-source-missing',
            check: 'auth',
            severity: 'blocking',
            title: 'The page does not say where the credential comes from',
            detail: `The examples use ${codeInline(needs)}, but no step says where to create or copy it.`,
            evidence: [needs],
            fix: 'Add a step before the example: where to create the key (the exact page or command) and which environment variable to put it in.',
          }
        : {
            id: 'credential-source',
            check: 'auth',
            severity: 'passed',
            title: 'Says where the credential comes from',
            detail: 'The setup text names where to get the credential the examples use.',
            evidence: [source],
            fix: null,
          },
    )
  }

  const readByCode = envNamesReadByCode(doc.blocks)
  const inSetup = envNamesInSetup(doc)
  if (readByCode.length > 0) {
    const unset = readByCode.filter((name) => !inSetup.includes(name))
    const unused = inSetup.filter((name) => !readByCode.includes(name))
    if (unset.length > 0 && unused.length > 0) {
      out.push({
        id: 'env-name-mismatch',
        check: 'auth',
        severity: 'blocking',
        title: `The setup sets ${codeInline(unused[0] ?? '')} but the code reads ${codeInline(unset[0] ?? '')}`,
        detail:
          'An agent that follows the setup step exactly ends up with an empty credential in the example.',
        evidence: [...unused.slice(0, 2), ...unset.slice(0, 2)],
        fix: 'Use one environment variable name in the setup text and in every example.',
      })
    } else if (unset.length > 0) {
      out.push({
        id: 'env-name-unexplained',
        check: 'auth',
        severity: 'should-fix',
        title: `The code reads ${listWords(unset.slice(0, 3).map(codeInline))}, which the setup never mentions`,
        detail:
          'Name the variable in the setup step so an agent sets it before running the example.',
        evidence: unset.slice(0, 3),
        fix: `Add a setup step such as ${codeInline(`export ${unset[0] ?? 'API_KEY'}=…`)} with where the value comes from.`,
      })
    } else {
      out.push({
        id: 'env-names-match',
        check: 'auth',
        severity: 'passed',
        title: 'Environment variable names match',
        detail: `${listWords(readByCode.slice(0, 3).map(codeInline))} ${readByCode.length === 1 ? 'is' : 'are'} named in the setup and read by the code.`,
        evidence: [],
        fix: null,
      })
    }
  }

  const example = runnableExample(doc.blocks)
  if (example === null) {
    out.push({
      id: 'runnable-example-missing',
      check: 'auth',
      severity: 'should-fix',
      title: 'No complete example to run',
      detail:
        'No code block is a complete program or request: each is either a fragment, has `...` gaps, or is only an install command.',
      evidence: [],
      fix: 'Add one minimal, complete example that runs as written after the install and setup steps.',
    })
  } else {
    out.push({
      id: 'runnable-example',
      check: 'auth',
      severity: 'passed',
      title: 'Has a minimal example to run',
      detail: `${example.section ? `Under “${example.section}”, a` : 'A'} ${example.lang ?? 'terminal'} block reads as a complete example.`,
      evidence: [excerpt(example.code, 3)],
      fix: null,
    })
  }

  const verification = verificationSignal(doc, example)
  out.push(
    verification === null
      ? {
          id: 'verification-missing',
          check: 'auth',
          severity: 'should-fix',
          title: 'No way to confirm the example worked',
          detail:
            'The page shows no expected output and no check command, so an agent cannot tell success from a silent failure.',
          evidence: [],
          fix: 'Show the expected output after the example, or a command that confirms the setup (for example, one that prints the SDK version or a test response).',
        }
      : {
          id: 'verification',
          check: 'auth',
          severity: 'passed',
          title: 'States how to confirm it worked',
          detail: 'The page shows expected output or a check.',
          evidence: [verification],
          fix: null,
        },
  )
  return out
}

function freshnessFindings(facts: DocsFetchFacts): DocsFinding[] {
  const html =
    facts.browser !== null &&
    facts.browser.body !== null &&
    !isMarkdownResponse(facts.browser.contentType, facts.browser.body)
      ? facts.browser.body
      : null
  const stated = statedUpdatedDate(html, facts.markdown?.body ?? null)
  return [
    stated === null
      ? {
          id: 'updated-date-missing',
          check: 'freshness',
          severity: 'should-fix',
          title: 'No last-updated date on the page',
          detail:
            'A stated date tells an agent, and the developer reviewing its work, how current the instructions are.',
          evidence: [],
          fix: 'Show a “Last updated” date, and include `dateModified` in the page’s structured data.',
        }
      : {
          id: 'updated-date',
          check: 'freshness',
          severity: 'passed',
          title: `States a last-updated date: ${stated.date}`,
          detail: `Found in ${stated.where}.`,
          evidence: [stated.date],
          fix: null,
        },
  ]
}

/* ════════════════════════════════════════════════════════════════════════════
 * 6. Report assembly & CLI runner
 * ════════════════════════════════════════════════════════════════════════════ */

const STEP_ORDER: Readonly<Record<DocsFindingCheck, number>> = {
  fetch: 0,
  install: 1,
  code: 2,
  auth: 3,
  freshness: 4,
}

const SEVERITY_ORDER: Readonly<Record<DocsFindingSeverity, number>> = {
  blocking: 0,
  'should-fix': 1,
  passed: 2,
}

export function analyzeDocsFacts(facts: DocsFetchFacts, checkedAt: Date): DocsCheckReport {
  const htmlBody =
    is2xx(facts.browser) && !isMarkdownResponse(facts.browser.contentType, facts.browser.body)
      ? facts.browser.body
      : null
  const html = htmlBody === null ? null : parseHtmlDocument(htmlBody)
  const markdown = facts.markdown === null ? null : parseMarkdownDocument(facts.markdown.body)
  const content = markdown ?? html

  const findings: DocsFinding[] = []
  const finalUrl = facts.browser?.finalUrl ?? facts.agent?.finalUrl ?? facts.url
  const browserStatus = facts.browser?.status ?? null

  if (content === null) {
    findings.push({
      id: 'page-unreadable',
      check: 'fetch',
      severity: 'blocking',
      title:
        browserStatus === null
          ? 'The page could not be fetched'
          : `The page returned HTTP ${browserStatus}`,
      detail:
        browserStatus === null
          ? 'Neither request reached the page, so an agent cannot read it either.'
          : 'An agent requesting this address gets an error instead of the instructions.',
      evidence: [finalUrl],
      fix: 'Make the page publicly reachable at this address with a 200 response.',
    })
  } else {
    findings.push(...fetchFindings(facts, html, content))
    findings.push(...codeFindings(content))
    const commands = findInstallCommands(content)
    findings.push(...installFindings(commands, findImports(content), content.prose))
    findings.push(...authFindings(content))
    findings.push(...freshnessFindings(facts))
  }

  const ordered = findings
    .map((finding, position) => ({ finding, position }))
    .sort(
      (a, b) =>
        SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b.finding.severity] ||
        STEP_ORDER[a.finding.check] - STEP_ORDER[b.finding.check] ||
        a.position - b.position,
    )
    .map((entry) => ({
      ...entry.finding,
      evidence: entry.finding.evidence.filter((item) => item !== '').slice(0, 3),
    }))

  const blocking = ordered.filter((finding) => finding.severity === 'blocking')
  const shouldFix = ordered.filter((finding) => finding.severity === 'should-fix')
  const passed = ordered.filter((finding) => finding.severity === 'passed')

  return {
    url: facts.url,
    finalUrl,
    checkedAt: checkedAt.toISOString(),
    verdict: blocking.length === 0 ? 'can-follow' : 'likely-stuck',
    stuckAt: blocking.map((finding) => finding.title),
    analyzedSource: facts.markdown !== null ? 'markdown' : 'html',
    fetch: {
      browserStatus,
      agentStatus: facts.agent?.status ?? null,
      agentContentType: facts.agent?.contentType ?? null,
      markdown: facts.markdown?.source ?? 'none',
      markdownUrl: facts.markdown?.url ?? null,
      serverHtmlCodeBlocks: html?.blocks.length ?? 0,
      llmsTxt:
        facts.llmsTxt.state === 'found' && facts.llmsTxt.body !== null
          ? llmsTxtCoverage(facts.llmsTxt.body, facts.url)
          : facts.llmsTxt.state === 'found'
            ? 'no-link'
            : facts.llmsTxt.state,
    },
    installManagers:
      content === null
        ? []
        : [...new Set(findInstallCommands(content).map((command) => command.manager))],
    blocking,
    shouldFix,
    passed,
    findings: ordered,
    scope: DOCS_CHECK_SCOPE,
  }
}

export function analyzeDocsEvidence(evidence: ArsEvidence, checkedAt: Date): DocsCheckReport {
  return analyzeDocsFacts(factsFromEvidence(evidence), checkedAt)
}

export async function runDocsCheck(
  command: DocsCheckCommand,
  probe: ProbeRunner,
  now: Date,
): Promise<DocsCheckPayload> {
  const outcome = await probe(command.url)
  if (!outcome.ok) {
    return {
      kind: 'rejected',
      url: command.url,
      failOnBlocking: command.failOnBlocking,
      rejection: outcome.rejection,
      detail: outcome.detail,
    }
  }
  const { status, detail } = classifyEvidenceStatus(outcome.evidence)
  const report = analyzeDocsEvidence(outcome.evidence, now)
  return {
    kind: 'probed',
    url: command.url,
    failOnBlocking: command.failOnBlocking,
    probeStatus: status,
    probeDetail: detail,
    report,
  }
}

export function exitCodeForDocsCheck(payload: DocsCheckPayload): ExitCode {
  if (payload.kind === 'rejected') {
    return payload.rejection === 'invalid-url' ? EXIT.USAGE : EXIT.POLICY
  }
  if (payload.probeStatus === 'policy') return EXIT.POLICY
  if (payload.probeStatus === 'unreachable') return EXIT.PROBE
  if (payload.failOnBlocking && payload.report.blocking.length > 0) return EXIT.THRESHOLD
  return EXIT.OK
}
