/**
 * The label on a Markdown copy (src/core/media-type.ts): `text/markdown` for a
 * request that names it, `text/plain` for everyone else, the same bytes either
 * way. ChatGPT's fetcher refuses `text/markdown` and never asks for it.
 */
import { describe, expect, it } from 'vitest'
import {
  MARKDOWN_CONTENT_TYPE,
  PLAIN_TEXT_CONTENT_TYPE,
  handleRequest,
  isMarkdownCopy,
  labelMarkdownFor,
  markdownContentType,
  type GatewayConfig,
} from '../src/index'

const CHATGPT_USER =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot'
const CHROME_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9'

const config: GatewayConfig = {
  storeId: 'media-type-test',
  sources: {
    match: (url) => (url.pathname === '/doc' ? 'document' : null),
    document: async () => ({
      url: 'https://shop.example/doc',
      title: 'A document',
      summary: 'What the document says.',
      kind: 'page',
    }),
  },
}

async function fetchDoc(headers: Record<string, string>): Promise<Response | null> {
  return handleRequest(new Request('https://shop.example/doc', { headers }), config)
}

describe('the label on a Markdown copy', () => {
  it('names text/markdown only when Accept names it', () => {
    expect(markdownContentType('text/markdown')).toBe(MARKDOWN_CONTENT_TYPE)
    expect(markdownContentType('text/markdown, text/html;q=0.5')).toBe(MARKDOWN_CONTENT_TYPE)
    for (const accept of [
      CHROME_ACCEPT,
      'text/html',
      '*/*',
      'text/*',
      '',
      null,
      'text/markdown;q=0',
    ]) {
      expect(markdownContentType(accept), String(accept)).toBe(PLAIN_TEXT_CONTENT_TYPE)
    }
  })

  it('sends ChatGPT the copy as text/plain, whatever Accept it sends', async () => {
    for (const accept of [CHROME_ACCEPT, 'text/html', '*/*']) {
      const res = await fetchDoc({ 'user-agent': CHATGPT_USER, accept })
      expect(res?.status, accept).toBe(200)
      expect(res?.headers.get('content-type'), accept).toBe(PLAIN_TEXT_CONTENT_TYPE)
      expect(res?.headers.get('x-rebilder-path')).toBe('markdown')
      expect(res?.headers.get('vary')).toContain('Accept')
      expect(isMarkdownCopy(res!)).toBe(true)
    }
  })

  it('sends the same bytes as text/markdown to a client that asks for it', async () => {
    const plain = await fetchDoc({ 'user-agent': CHATGPT_USER, accept: CHROME_ACCEPT })
    const named = await fetchDoc({ 'user-agent': 'ClaudeBot/1.0', accept: 'text/markdown' })
    expect(named?.headers.get('content-type')).toBe(MARKDOWN_CONTENT_TYPE)
    expect(await named?.text()).toBe(await plain?.text())
    expect(named?.headers.get('etag')).toBe(plain?.headers.get('etag'))
  })

  it('leaves every other response as it is', () => {
    const json = new Response('{}', { headers: { 'content-type': 'application/json' } })
    expect(labelMarkdownFor('text/html', json)).toBe(json)
    const html = new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } })
    expect(labelMarkdownFor('*/*', html)).toBe(html)
    expect(isMarkdownCopy(html)).toBe(false)
  })
})
