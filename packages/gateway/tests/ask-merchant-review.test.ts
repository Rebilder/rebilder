import { describe, expect, it, vi } from 'vitest'
import { askDocumentResponse, createRebilderAsk, handleRequest } from '../src'

const host = 'supply.example'
const site = 'https://' + host
const name = 'Trail & town pack'
const query = 'I want two pine packs. Can I check out?'
const product = {
  '@type': 'Product',
  name,
  url: site + '/products/pack',
  source: { quote: 'Pine, $30.00, in stock.' },
  facts: { Variant: 'Pine', Price: '$30.00', Availability: 'In stock' },
}
const reply = {
  protocol: 'nlweb/0.5',
  site,
  query,
  status: 'partial',
  answer: 'Pine, $30.00, in stock.',
  results: [product],
}
async function open(fields: Record<string, unknown> = {}, sourceHost?: string) {
  return askDocumentResponse(host, { ...reply, ...fields }, { sourceHost })!.text()
}

describe('opening a merchant page from a product answer', () => {
  it('says exactly what opens, including on a custom SDK route', async () => {
    const fetch = vi.fn(async () => Response.json(reply))
    const ask = createRebilderAsk({ apiKey: 'test-key', fetch })
    const response = await handleRequest(
      new Request(site + '/help?' + new URLSearchParams({ q: query, format: 'html' })),
      { ask, askPath: '/help', storeId: site, sources: {} },
    )
    const html = await response!.text()
    expect(html).toContain('href="' + product.url + '">Review Trail &amp; town pack on ' + host)
    expect(html).toContain('This opens the product page.')
    expect(html).toContain('quantity')
    expect(html).toContain('delivery')
    expect(html).toContain('total')
    expect(html).toContain('This answer hasn’t added anything to your cart or placed an order.')
    expect(html).not.toMatch(/href="[^"]*(?:cart|checkout|payment)|test-key/)
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('uses only a current public source, even when a reply proposes another payment action', async () => {
    const html = await open({
      actions: {
        handoff: { kind: 'checkout', label: 'Reserved', url: site + '/review-order' },
        links: [
          { label: 'Buy now', url: site + '/quick' },
          { label: 'Pay now', url: site + '/checkouts/abc' },
          { label: 'Contact the store', url: site + '/contact' },
        ],
      },
    })
    expect(html).not.toMatch(/Reserved|review-order|Buy now|quick|Pay now|checkouts/)
    expect(html).toContain('Contact the store')
    expect(html).toContain('This opens the product page.')
  })

  it('accepts a verified storefront alias from the router but not from the answer', async () => {
    const alias = 'supply.myshopify.com'
    const url = 'https://' + alias + '/products/pack'
    const fields = { site: 'https://' + alias, results: [{ ...product, url }] }
    expect(await open(fields)).not.toContain(alias)
    expect(await open(fields, alias)).toContain('on ' + alias + '</a>')
  })

  it.each([
    { results: [product, { ...product, url: site + '/products/another' }] },
    { results: [{ ...product, facts: undefined }] },
    { results: [{ ...product, facts: { ...product.facts, Availability: 'Out of stock' } }] },
    { results: [{ ...product, facts: { ...product.facts, Availability: 'Preorder' } }] },
    { results: [{ ...product, source: null }] },
    { results: [{ ...product, url: site + '/cart' }] },
    { results: [{ ...product, url: site + '/products/pack?variant=private' }] },
    { results: [{ ...product, url: 'https://unrelated.example/products/pack' }] },
  ])('does not pick a product or offer a transaction for $results', async (fields) => {
    const html = await open(fields)
    expect(html).toContain('This answer has no checkout link for that selection.')
    expect(html).not.toMatch(/Review Trail|private"|unrelated\.example/)
  })

  it.each([
    { status: 'unanswered' },
    { query: 'How much does it cost?' },
    { query: 'What time is checkout?' },
    { query: 'Can I return a pack after I buy it?' },
  ])('keeps other public answers free of shopping prompts', async (fields) => {
    expect(await open(fields)).not.toMatch(/Review Trail|This opens the product page|no checkout link/)
  })

  it.each(['quote', 'negotiate'])('explains an approved %s page before the customer leaves', async (kind) => {
    const handoff = { kind, url: site + '/request', label: 'Ask the store' }
    const html = await open({ actions: { handoff } })
    expect(html).toContain('Ask the store')
    expect(html).toContain('You choose what to send.')
    expect(html).not.toContain('Review Trail')
    const external = await open({
      actions: { handoff: { ...handoff, url: 'https://elsewhere.example/request' } },
    })
    expect(external).not.toContain('You choose what to send.')
  })
})
