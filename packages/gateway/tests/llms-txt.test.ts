import { describe, expect, it } from 'vitest'
import { generateLlmsTxt, type GatewayConfig, type LlmsTxtOptions } from '../src/index'
import { createLlmsTxtRouteHandler } from '../src/adapters/next/index'
import {
  BROWSER_CHROME_HEADERS,
  STORE_ORIGIN,
  catalog,
  makeRequest,
  pathMatchedSources,
  policies,
  product,
} from './fixtures'

const BASE_OPTIONS: LlmsTxtOptions = {
  baseUrl: STORE_ORIGIN,
  siteName: 'Acme Outdoors',
  description: 'Trail footwear and gear, shipped from Bend, OR.',
}

/**
 * Site-wide enumerating sources, the wiring llms.txt generation expects: for
 * the base URL they return the whole catalog / policy list (the path-matched
 * sources used elsewhere return null for '/', which is ALSO a valid — empty —
 * wiring; see the tolerance tests).
 */
function enumeratingSources() {
  return {
    ...pathMatchedSources(),
    policies: () => policies,
    catalog: () => catalog,
  }
}

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { storeId: 'store_test', sources: enumeratingSources(), ...overrides }
}

describe('generateLlmsTxt — shape', () => {
  it('renders H1 site name, blockquote description, and auto sections', async () => {
    const txt = await generateLlmsTxt(config(), BASE_OPTIONS)
    const lines = txt.split('\n')
    expect(lines[0]).toBe('# Acme Outdoors')
    expect(lines[1]).toBe('')
    expect(lines[2]).toBe('> Trail footwear and gear, shipped from Bend, OR.')
    expect(txt).toContain('\n## Products\n')
    expect(txt).toContain('\n## Policies\n')
    expect(txt.endsWith('\n')).toBe(true)
  })

  it('lists catalog entries as links with injected price notes', async () => {
    const txt = await generateLlmsTxt(config(), BASE_OPTIONS)
    expect(txt).toContain(`- [Trail Runner 2](${product.url}): $89.00`)
    expect(txt).toContain(`- [Ridge Hiker](${STORE_ORIGIN}/products/ridge-hiker): $149.00`)
  })

  it('lists policy entries as plain links (no note)', async () => {
    const txt = await generateLlmsTxt(config(), BASE_OPTIONS)
    expect(txt).toContain(`- [Shipping policy](${STORE_ORIGIN}/policies/shipping)`)
    expect(txt).not.toContain(`- [Shipping policy](${STORE_ORIGIN}/policies/shipping):`)
  })

  it('calls enumerating sources with new URL(baseUrl)', async () => {
    const seen: URL[] = []
    await generateLlmsTxt(
      config({
        sources: {
          catalog: (url) => {
            seen.push(url)
            return catalog
          },
          policies: (url) => {
            seen.push(url)
            return policies
          },
        },
      }),
      BASE_OPTIONS,
    )
    expect(seen).toHaveLength(2)
    expect(seen.map((u) => u.href)).toEqual([`${STORE_ORIGIN}/`, `${STORE_ORIGIN}/`])
  })
})

describe('generateLlmsTxt — determinism and ordering', () => {
  it('is deterministic: same config + options → byte-identical output', async () => {
    const a = await generateLlmsTxt(config(), BASE_OPTIONS)
    const b = await generateLlmsTxt(config(), BASE_OPTIONS)
    expect(b).toBe(a)
  })

  it('orders sections: Products, Policies, then manual sections in given order', async () => {
    const txt = await generateLlmsTxt(config(), {
      ...BASE_OPTIONS,
      sections: [
        { title: 'Guides', links: [{ title: 'Sizing guide', url: `${STORE_ORIGIN}/pages/sizing` }] },
        {
          title: 'About',
          links: [{ title: 'Our story', url: `${STORE_ORIGIN}/pages/about`, note: 'Since 2019' }],
        },
      ],
    })
    const order = ['## Products', '## Policies', '## Guides', '## About'].map((h) =>
      txt.indexOf(h),
    )
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((x, y) => x - y)).toEqual(order)
    expect(txt).toContain(`- [Our story](${STORE_ORIGIN}/pages/about): Since 2019`)
  })

  it('omits a manual section with no links', async () => {
    const txt = await generateLlmsTxt(config(), {
      ...BASE_OPTIONS,
      sections: [{ title: 'Empty', links: [] }],
    })
    expect(txt).not.toContain('## Empty')
  })
})

describe('generateLlmsTxt — source tolerance', () => {
  it('handles unconfigured sources: header + manual sections only', async () => {
    const txt = await generateLlmsTxt(config({ sources: {} }), {
      ...BASE_OPTIONS,
      sections: [{ title: 'Docs', links: [{ title: 'FAQ', url: `${STORE_ORIGIN}/pages/faq` }] }],
    })
    expect(txt).toContain('# Acme Outdoors')
    expect(txt).not.toContain('## Products')
    expect(txt).not.toContain('## Policies')
    expect(txt).toContain('## Docs')
  })

  it('handles sources returning null for the base URL (no auto sections)', async () => {
    // The plain path-matched wiring returns null for '/'.
    const txt = await generateLlmsTxt(config({ sources: pathMatchedSources() }), BASE_OPTIONS)
    expect(txt).toBe('# Acme Outdoors\n\n> Trail footwear and gear, shipped from Bend, OR.\n')
  })

  it('handles a throwing source gracefully (never rejects)', async () => {
    const txt = await generateLlmsTxt(
      config({
        sources: {
          catalog: () => {
            throw new Error('merchant bug')
          },
          policies: () => Promise.reject(new Error('async merchant bug')),
        },
      }),
      BASE_OPTIONS,
    )
    expect(txt).toContain('# Acme Outdoors')
    expect(txt).not.toContain('## Products')
    expect(txt).not.toContain('## Policies')
  })

  it('treats empty catalog/policies arrays as nothing to list', async () => {
    const txt = await generateLlmsTxt(
      config({ sources: { catalog: () => [], policies: () => [] } }),
      BASE_OPTIONS,
    )
    expect(txt).not.toContain('## Products')
    expect(txt).not.toContain('## Policies')
  })

  it('omits the price note (never a wrong value) for a malformed price', async () => {
    const txt = await generateLlmsTxt(
      config({
        sources: {
          catalog: () => [
            { ...catalog[0]!, price: { amount: 89.5, currency: 'USD' } },
            catalog[1]!,
          ],
        },
      }),
      BASE_OPTIONS,
    )
    expect(txt).toContain(`- [Trail Runner 2](${product.url})\n`)
    expect(txt).not.toContain('89.5')
    expect(txt).toContain(': $149.00') // well-formed sibling keeps its note
  })
})

describe('createLlmsTxtRouteHandler', () => {
  it('serves text/plain with long shared-cache headers', async () => {
    const handler = createLlmsTxtRouteHandler(config(), BASE_OPTIONS)
    const res = await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('cache-control')).toContain('s-maxage=3600')
  })

  it('body is the generateLlmsTxt output when the site serves nothing the section would name', async () => {
    // No ask endpoint, no MCP server, and a page address returns HTML (no
    // `pages`, no `.md` URLs): the section would say nothing true, so there
    // is none and the file is exactly what it was.
    const handler = createLlmsTxtRouteHandler(config(), BASE_OPTIONS)
    const res = await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))
    expect(await res.text()).toBe(await generateLlmsTxt(config(), BASE_OPTIONS))
  })

  it('puts the section under the description, saying only what the site serves', async () => {
    const handler = createLlmsTxtRouteHandler(config({ pages: true }), BASE_OPTIONS)
    const body = await (await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    const generated = await generateLlmsTxt(config({ pages: true }), BASE_OPTIONS)
    const head = `# ${BASE_OPTIONS.siteName}\n\n> ${BASE_OPTIONS.description}\n`
    expect(generated.startsWith(head)).toBe(true)
    expect(body.startsWith(head)).toBe(true)
    // Everything generateLlmsTxt writes is still there, in the same order.
    expect(body.endsWith(generated.slice(head.length))).toBe(true)
    // No ask endpoint here, so the section only says how to read a page.
    expect(body.slice(head.length, body.length - generated.length + head.length)).toBe(
      "\n## Read this site\n\n- Pages as Markdown: request a page's own address with `Accept: text/markdown`.\n",
    )
  })

  it('leaves the section out when asked to', async () => {
    const options = { ...BASE_OPTIONS, askSection: false }
    const handler = createLlmsTxtRouteHandler(
      config({ askPath: '/ask', mcp: true, pages: true }),
      options,
    )
    const body = await (await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    expect(body).toBe(await generateLlmsTxt(config({ askPath: '/ask', pages: true }), BASE_OPTIONS))
    expect(body).not.toContain('## Ask this site')
  })

  it('names the ask address and the MCP server when the config serves them', async () => {
    const handler = createLlmsTxtRouteHandler(
      config({ askPath: '/ask', mcp: true, pages: true, markdownUrls: true }),
      BASE_OPTIONS,
    )
    const body = await (await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    const origin = new URL(BASE_OPTIONS.baseUrl).origin
    expect(body).toContain(`\n## Ask this site\n\n- [Ask a question](${origin}/ask?q={question}): `)
    expect(body).toContain(`- [MCP server](${origin}/mcp): Call the \`ask_business\` tool`)
    expect(body).toContain('or add `.md` to its path.')
  })

  it('names one origin in the whole file when publicOrigin and baseUrl differ', async () => {
    const SITE = 'https://www.acme.example'
    const seen: string[] = []
    // A source that lists its pages on the base URL it is handed.
    const listed = config({
      askPath: '/ask',
      mcp: true,
      publicOrigin: SITE,
      sources: {
        policies: (base) => {
          seen.push(base.href)
          return [{ title: 'Shipping policy', url: new URL('/policies/shipping', base).href, body: 'x' }]
        },
      },
    })
    const handler = createLlmsTxtRouteHandler(listed, { ...BASE_OPTIONS, baseUrl: STORE_ORIGIN })
    const body = await (await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    expect(body).toContain(`- [Ask a question](${SITE}/ask?q={question})`)
    expect(body).toContain(`- [MCP server](${SITE}/mcp)`)
    expect(body).toContain(`- [Shipping policy](${SITE}/policies/shipping)`)
    expect(body).not.toContain(STORE_ORIGIN)
    expect(seen).toEqual([`${SITE}/`])

    // Without the section the file is what it was: the sources on baseUrl.
    const plain = createLlmsTxtRouteHandler(listed, {
      ...BASE_OPTIONS,
      baseUrl: STORE_ORIGIN,
      askSection: false,
    })
    const before = await (await plain(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    expect(before).toContain(`- [Shipping policy](${STORE_ORIGIN}/policies/shipping)`)

    // pages.origin is where pages are read, never an address to give, and a
    // publicOrigin that is not https is ignored.
    for (const over of [
      { publicOrigin: undefined, pages: { origin: SITE } },
      { publicOrigin: 'http://localhost:3000' },
    ]) {
      const local = createLlmsTxtRouteHandler(
        { ...listed, ...over },
        { ...BASE_OPTIONS, baseUrl: STORE_ORIGIN },
      )
      const kept = await (await local(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
      expect(kept).toContain(`- [Ask a question](${STORE_ORIGIN}/ask?q={question})`)
      expect(kept).toContain(`- [Shipping policy](${STORE_ORIGIN}/policies/shipping)`)
      expect(kept).not.toContain(SITE)
    }
  })

  // `markdownUrls` adds `.md` for the pages that have a copy; without `pages`
  // a page with no source has none, so neither form is offered for every page.
  it('says pages can be read as markdown only where every page can be', async () => {
    const section = async (over: Partial<GatewayConfig>) => {
      const handler = createLlmsTxtRouteHandler(config({ askPath: '/ask', ...over }), BASE_OPTIONS)
      return (await handler(makeRequest('/llms.txt', BROWSER_CHROME_HEADERS))).text()
    }
    const urlsOnly = await section({ markdownUrls: true })
    expect(urlsOnly).toContain('## Ask this site')
    expect(urlsOnly).not.toContain('Pages as Markdown')
    expect(urlsOnly).not.toContain('`.md`')
    expect(await section({ pages: true })).toContain(
      "- Pages as Markdown: request a page's own address with `Accept: text/markdown`.\n",
    )
    expect(await section({ pages: true, markdownUrls: true })).toContain(
      "- Pages as Markdown: request a page's own address with `Accept: text/markdown`, or add `.md` to its path.\n",
    )
    expect(
      await section({ markdownUrls: true, llmsTxt: { pagesAsMarkdown: true } }),
    ).toContain('or add `.md` to its path.')
  })
})

describe('generateLlmsTxt — markdown link sanitization (R-20)', () => {
  it('escapes brackets and newlines in link titles and notes, encodes parens/angles/spaces in URLs, and drops unsafe schemes', async () => {
    const txt = await generateLlmsTxt(config({ sources: {} }), {
      ...BASE_OPTIONS,
      sections: [
        {
          title: 'Guides\n## Injected',
          links: [
            {
              title: 'Click [here]\r\nnow',
              url: 'https://store.example.com/path/(v1)/<x> a',
              note: 'line1\nline2',
            },
            { title: 'Mail', url: 'mailto:help@store.example.com' },
            { title: 'Call', url: 'tel:+15551234567' },
            { title: 'Relative', url: '/pages/faq' },
            { title: 'XSS', url: 'javascript:alert(1)' },
            { title: 'Data', url: 'data:text/html,<script>alert(1)</script>' },
            { title: 'ProtoRel', url: '//evil.example/phish' },
          ],
        },
        {
          title: 'OnlyBad',
          links: [{ title: 'Bad', url: 'javascript:void(0)' }],
        },
      ],
    })
    expect(txt).toContain('## Guides ## Injected')
    expect(txt).toContain(
      '- [Click \\[here\\] now](https://store.example.com/path/%28v1%29/%3Cx%3E%20a): line1 line2',
    )
    expect(txt).toContain('- [Mail](mailto:help@store.example.com)')
    expect(txt).toContain('- [Call](tel:+15551234567)')
    expect(txt).toContain('- [Relative](/pages/faq)')
    expect(txt).not.toContain('javascript:')
    expect(txt).not.toContain('data:')
    expect(txt).not.toContain('evil.example')
    expect(txt).not.toContain('## OnlyBad')
  })
})
