/**
 * GatewayConfig.opening: the block about the whole site that every markdown
 * copy carries, so one read of any page still says what the business is, what
 * customers ask most and how it compares.
 *
 * Covers:
 * - Off by default, byte for byte
 * - Placement: at the end of a short copy, before the first section of a long one
 * - A line is left out of the copy of the page that is its source
 * - The ceiling: lines drop from the end, and the block never exceeds 2,048 bytes
 * - A group with `columns` is a table, with a shared source named once below it
 * - The function form, and a throw counting as no block
 * - `.md` URLs, frontmatter and the dedicated Next.js markdown route
 */

import { describe, expect, it } from 'vitest'
import { handleRequest, type GatewayConfig, type GatewayOpening } from '../src/index'
import { createGatewayRouteHandler } from '../src/adapters/next'
import {
  OPENING_AFTER_PAGE_BYTES,
  OPENING_MAX_BYTES,
  openingFor,
  renderOpening,
  withOpening,
} from '../src/core/opening'
import {
  BROWSER_CHROME_HEADERS,
  CLAUDE_CODE_HEADERS,
  GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS,
  PDP_PATH,
  POLICY_PATH,
  STORE_ORIGIN,
  makeRequest,
  pathMatchedSources,
  product,
} from './fixtures'

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { storeId: 'store_test', sources: pathMatchedSources(), ...overrides }
}

const OPENING: GatewayOpening = {
  heading: 'Acme Outdoors at a glance',
  about: 'Acme Outdoors sells trail running shoes online and ships from Denver.',
  groups: [
    {
      heading: 'Customers ask most',
      lines: [
        {
          label: 'Do you ship to Canada?',
          value: 'Yes. Orders reach Canada in 3 to 6 days.',
          source: POLICY_PATH,
          sourceTitle: 'Shipping',
        },
        { label: 'Returns', value: '30 days on unworn shoes.', source: '/policies/returns' },
        { label: 'Trail Runner 2 price', value: '$89.00', source: PDP_PATH },
      ],
    },
    {
      heading: 'How it compares',
      lines: [
        {
          label: 'Acme or a marketplace seller?',
          value: 'Acme ships from its own warehouse and handles its own returns.',
        },
      ],
    },
  ],
}

const BLOCK_ON_PDP = [
  '## Acme Outdoors at a glance',
  'Acme Outdoors sells trail running shoes online and ships from Denver.',
  '**Customers ask most**',
  [
    `- **Do you ship to Canada?** Yes. Orders reach Canada in 3 to 6 days. [Shipping](${STORE_ORIGIN}${POLICY_PATH})`,
    `- **Returns:** 30 days on unworn shoes. [Source](${STORE_ORIGIN}/policies/returns)`,
  ].join('\n'),
  '**How it compares**',
  '- **Acme or a marketplace seller?** Acme ships from its own warehouse and handles its own returns.',
].join('\n\n')

const bytes = (text: string): number => new TextEncoder().encode(text).length

/** The same product with a description long enough to make its copy a long one. */
function longPageConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const description = 'Built for long days on technical terrain. '.repeat(140)
  return config({
    sources: {
      ...pathMatchedSources(),
      product: (url: URL) => (url.pathname === PDP_PATH ? { ...product, description } : null),
    },
    maxBytesBySource: { product: 32_768 },
    ...overrides,
  })
}

describe('config.opening: the block every markdown copy carries', () => {
  it('leaves the copy byte-for-byte unchanged when the option is unset', async () => {
    const plain = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config())
    const body = (await plain?.text()) ?? ''
    expect(body).not.toContain('at a glance')
    const empty = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ opening: () => undefined }),
    )
    expect(await empty?.text()).toBe(body)
  })

  it('can lead with the same action even when a reader only gets the first section', async () => {
    const request = makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS)
    const res = await handleRequest(request, config({
      frontmatter: true,
      askPath: '/ask',
      askInvitation: true,
      opening: { ...OPENING, placement: 'after-summary' },
    }))
    const body = (await res?.text()) ?? ''
    expect(body.startsWith('---\n')).toBe(true)
    expect(body.indexOf(BLOCK_ON_PDP)).toBeGreaterThan(body.indexOf('\n# '))
    expect(body.indexOf('This site answers')).toBeGreaterThan(body.indexOf('\n# '))
      expect(body.indexOf(BLOCK_ON_PDP)).toBeGreaterThan(body.indexOf('This site answers'))
    expect(body.indexOf(BLOCK_ON_PDP)).toBeLessThan(body.indexOf('## Description'))
    expect(body.split(BLOCK_ON_PDP)).toHaveLength(2)
  })

  it('puts the block at the end of a short copy, after everything the page says', async () => {
    const plain = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config())
    const res = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ opening: OPENING }),
    )
    const before = (await plain?.text()) ?? ''
    const body = (await res?.text()) ?? ''
    expect(bytes(before)).toBeLessThanOrEqual(OPENING_AFTER_PAGE_BYTES)
    expect(body).toBe(
      `${before.replace(/\n+$/, '')}\n\n${BLOCK_ON_PDP}${before.endsWith('\n') ? '\n' : ''}`,
    )
    expect(body.indexOf('## Description')).toBeLessThan(
      body.indexOf('## Acme Outdoors at a glance'),
    )
    // The ETag covers the new body.
    expect(res?.headers.get('etag')).not.toBe(plain?.headers.get('etag'))
  })

  it('puts the block before the first section of a long copy, after the page facts', async () => {
    const plain = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), longPageConfig())
    const res = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      longPageConfig({ opening: OPENING }),
    )
    const before = (await plain?.text()) ?? ''
    const body = (await res?.text()) ?? ''
    expect(bytes(before)).toBeGreaterThan(OPENING_AFTER_PAGE_BYTES)
    expect(before).toContain('\n\n## Variants\n')
    expect(body).toBe(before.replace('\n\n## Variants\n', `\n\n${BLOCK_ON_PDP}\n\n## Variants\n`))
    // The page's own facts still lead.
    expect(body.indexOf('- **Price:**')).toBeLessThan(body.indexOf('## Acme Outdoors at a glance'))
    expect(body.indexOf('## Acme Outdoors at a glance')).toBeLessThan(body.indexOf('## Variants'))
  })

  it('leaves a line out of the copy of the page that is its source', async () => {
    const res = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ opening: OPENING }),
    )
    const onProduct = (await res?.text()) ?? ''
    expect(onProduct).not.toContain('Trail Runner 2 price')
    expect(onProduct).toContain('Do you ship to Canada?')

    const policy = await handleRequest(
      makeRequest(POLICY_PATH, CLAUDE_CODE_HEADERS),
      config({ opening: OPENING }),
    )
    const onPolicy = (await policy?.text()) ?? ''
    expect(onPolicy).toContain(
      `- **Trail Runner 2 price:** $89.00 [Source](${STORE_ORIGIN}${PDP_PATH})`,
    )
    expect(onPolicy).not.toContain('Do you ship to Canada?')
    // The block sits at the end of this short copy.
    expect(onPolicy.indexOf('## Acme Outdoors at a glance')).toBeGreaterThan(
      onPolicy.indexOf('Unworn shoes may be returned'),
    )
  })

  it('never serves the block to a search crawler', async () => {
    const res = await handleRequest(
      makeRequest(PDP_PATH, GOOGLEBOT_MARKDOWN_ACCEPT_HEADERS),
      config({ opening: OPENING }),
    )
    expect(res).toBeNull()
  })

  it('takes a function of the page, and serves the page as it was when that throws', async () => {
    const plain = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), config())
    const seen: string[] = []
    const res = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({
        opening: (page) => {
          seen.push(page.pathname)
          return OPENING
        },
      }),
    )
    expect(seen).toEqual([PDP_PATH])
    expect(await res?.text()).toContain(BLOCK_ON_PDP)

    const thrown = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({
        opening: () => {
          throw new Error('boom')
        },
      }),
    )
    expect(thrown?.status).toBe(200)
    expect(await thrown?.text()).toBe(await plain?.text())
  })

  it('carries the block on the .md URL of a page, judged by the page it stands for', async () => {
    const variant = await handleRequest(
      makeRequest(`${PDP_PATH}.md`, BROWSER_CHROME_HEADERS),
      config({ markdownUrls: true, opening: OPENING }),
    )
    const body = (await variant?.text()) ?? ''
    expect(body).toContain(BLOCK_ON_PDP)
    expect(body).not.toContain('Trail Runner 2 price')
  })

  it('keeps frontmatter first and sits below the ask invitation', async () => {
    const res = await handleRequest(
      makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS),
      config({ frontmatter: true, askPath: '/ask', askInvitation: true, opening: OPENING }),
    )
    const body = (await res?.text()) ?? ''
    expect(body.startsWith('---\n')).toBe(true)
    expect(body.indexOf('answers questions directly')).toBeLessThan(body.indexOf('- **Price:**'))
    expect(body.indexOf('- **Price:**')).toBeLessThan(body.indexOf('## Acme Outdoors at a glance'))
    expect(body.split('## Acme Outdoors at a glance')).toHaveLength(2)
  })

  it('carries the block on the dedicated Next.js markdown route', async () => {
    const handler = createGatewayRouteHandler(config({ opening: OPENING }))
    const res = await handler(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS))
    expect(await res.text()).toContain(BLOCK_ON_PDP)
  })
})

describe('config.opening and Rebilder’s page reader', () => {
  const READER = 'rebilder-index/0.1 (+https://rebilder.com/bots)'
  const reader = { accept: 'text/markdown', 'user-agent': READER }

  it('reads the block on the home page only, so its answers are stored once', () => {
    const cfg = config({ opening: OPENING })
    expect(openingFor(cfg, new URL(`${STORE_ORIGIN}/`), READER)).toContain(
      '## Acme Outdoors at a glance',
    )
    expect(openingFor(cfg, new URL(`${STORE_ORIGIN}${PDP_PATH}`), READER)).toBeUndefined()
    expect(openingFor(cfg, new URL(`${STORE_ORIGIN}${PDP_PATH}`), 'Claude-User/1.0')).toContain(
      '## Acme Outdoors at a glance',
    )
    expect(openingFor(cfg, new URL(`${STORE_ORIGIN}${PDP_PATH}`), null)).toContain(
      '## Acme Outdoors at a glance',
    )
  })

  it('serves the reader a page without the block or the line that points at /ask', async () => {
    const cfg = config({ opening: OPENING, askPath: '/ask', askInvitation: true })
    const res = await handleRequest(makeRequest(PDP_PATH, reader), cfg)
    expect(res?.status).toBe(200)
    const body = (await res?.text()) ?? ''
    expect(body).toContain('- **Price:**')
    expect(body).not.toContain('at a glance')
    expect(body).not.toContain('answers questions directly')
    // Everyone else still gets both.
    const agent = await handleRequest(makeRequest(PDP_PATH, CLAUDE_CODE_HEADERS), cfg)
    const full = (await agent?.text()) ?? ''
    expect(full).toContain('## Acme Outdoors at a glance')
    expect(full).toContain('answers questions directly')
  })

  it('does the same on the dedicated Next.js markdown route', async () => {
    const handler = createGatewayRouteHandler(
      config({ opening: OPENING, askPath: '/ask', askInvitation: true }),
    )
    const body = await (await handler(makeRequest(PDP_PATH, reader))).text()
    expect(body).not.toContain('at a glance')
    expect(body).not.toContain('answers questions directly')
  })

  // The reader's copy is picked by its User-Agent. A shared cache keys on the
  // URL and Accept at most, so a stored reader copy would be handed to every
  // other agent: it must never be stored.
  it('marks the reader’s copy private, no-store, and leaves everyone else’s cacheable', async () => {
    const cfg = config({
      opening: OPENING,
      askPath: '/ask',
      askInvitation: true,
      markdownUrls: true,
    })
    const readerCopies = [
      await handleRequest(makeRequest(PDP_PATH, reader), cfg),
      await handleRequest(makeRequest(`${PDP_PATH}.md`, reader), cfg),
      await createGatewayRouteHandler(cfg)(makeRequest(PDP_PATH, reader)),
    ]
    for (const res of readerCopies) {
      expect(res?.status).toBe(200)
      expect(res?.headers.get('cache-control')).toBe('private, no-store')
    }
    const agentCopies = [
      await handleRequest(makeRequest(PDP_PATH, { accept: 'text/markdown' }), cfg),
      await handleRequest(makeRequest(`${PDP_PATH}.md`, { accept: 'text/markdown' }), cfg),
      await createGatewayRouteHandler(cfg)(makeRequest(PDP_PATH, { accept: 'text/markdown' })),
    ]
    for (const res of agentCopies) {
      expect(res?.status).toBe(200)
      expect(res?.headers.has('cache-control')).toBe(false)
    }
  })

  it('reads the block on the page the reader names as the home page when / redirects there', async () => {
    const cfg = config({ opening: OPENING })
    const enHome = new URL(`${STORE_ORIGIN}/en/`)
    expect(openingFor(cfg, enHome, READER)).toBeUndefined()
    expect(openingFor(cfg, enHome, READER, true)).toContain('## Acme Outdoors at a glance')

    const named = await handleRequest(
      makeRequest(PDP_PATH, { ...reader, 'x-rebilder-index-home': '1' }),
      cfg,
    )
    expect(await named?.text()).toContain('## Acme Outdoors at a glance')
    const unnamed = await handleRequest(
      makeRequest(PDP_PATH, { ...reader, 'x-rebilder-index-home': 'yes' }),
      cfg,
    )
    expect(await unnamed?.text()).not.toContain('at a glance')
    const route = await createGatewayRouteHandler(cfg)(
      makeRequest(PDP_PATH, { ...reader, 'x-rebilder-index-home': '1' }),
    )
    expect(await route.text()).toContain('## Acme Outdoors at a glance')
  })
})

describe('renderOpening: the ceiling and the text rules', () => {
  const page = new URL(`${STORE_ORIGIN}/about`)

  const long = (count: number): GatewayOpening => ({
    heading: 'Acme at a glance',
    about: 'Acme sells shoes.',
    groups: [
      {
        heading: 'Customers ask most',
        lines: Array.from({ length: count }, (_, index) => ({
          label: `Question ${index + 1}?`,
          value: 'An answer of a steady length that takes up some room in the block.',
        })),
      },
      {
        heading: 'How it compares',
        lines: [{ label: 'Acme or the other shop?', value: 'Acme repairs what it sells.' }],
      },
    ],
  })

  it('drops lines from the end, last group first, until the block fits', () => {
    const block = renderOpening(long(40), page) ?? ''
    expect(bytes(block)).toBeLessThanOrEqual(OPENING_MAX_BYTES)
    expect(block).toContain('**Question 1?**')
    expect(block).not.toContain('**Question 40?**')
    // The comparison group went first, heading and all.
    expect(block).not.toContain('How it compares')
    const kept = block.split('\n').filter((line) => line.startsWith('- ')).length
    expect(kept).toBeGreaterThan(5)
    expect(kept).toBeLessThan(40)
  })

  it('honours a lower ceiling and cannot be raised past 2,048 bytes', () => {
    const small = renderOpening({ ...long(40), maxBytes: 400 }, page) ?? ''
    expect(bytes(small)).toBeLessThanOrEqual(400)
    expect(small).toContain('**Question 1?**')
    const raised = renderOpening({ ...long(80), maxBytes: 1_000_000 }, page) ?? ''
    expect(OPENING_MAX_BYTES).toBe(2048)
    expect(bytes(raised)).toBeLessThanOrEqual(OPENING_MAX_BYTES)
  })

  it('adds nothing when no line fits or none is left', () => {
    expect(renderOpening({ ...long(3), maxBytes: 20 }, page)).toBeUndefined()
    expect(
      renderOpening({ heading: 'Acme', about: 'Acme sells shoes.', groups: [] }, page),
    ).toBeUndefined()
    expect(renderOpening({ heading: '  ', groups: long(1).groups }, page)).toBeUndefined()
  })

  it('keeps every value on one line so it cannot start a heading or a list', () => {
    const block =
      renderOpening(
        {
          heading: 'Acme\n# at a glance',
          groups: [
            {
              heading: 'Customers ask most',
              lines: [
                { label: 'Returns', value: '30 days.\n\n## Injected\n- item', sourceTitle: 'x' },
                { label: '', value: 'no label' },
                { label: 'Blank value', value: '   ' },
                { label: 'Odd source', value: 'Kept.', source: 'javascript:alert(1)' },
                { label: 'Bracket', value: 'Kept.', source: '/a', sourceTitle: 'A [b] c' },
              ],
            },
          ],
        },
        page,
      ) ?? ''
    expect(block.split('\n')).toEqual([
      '## Acme # at a glance',
      '',
      '**Customers ask most**',
      '',
      '- **Returns:** 30 days. ## Injected - item',
      '- **Odd source:** Kept.',
      `- **Bracket:** Kept. [A b c](${STORE_ORIGIN}/a)`,
    ])
  })

  it('treats a trailing slash and letter case as the same page', () => {
    const opening: GatewayOpening = {
      heading: 'Acme',
      groups: [
        {
          heading: 'Answers',
          lines: [
            { label: 'Here', value: 'Stated on this page.', source: '/About/' },
            { label: 'There', value: 'Stated elsewhere.', source: 'https://other.example/about' },
          ],
        },
      ],
    }
    const block = renderOpening(opening, page) ?? ''
    expect(block).not.toContain('Here')
    expect(block).toContain('[Source](https://other.example/about)')
  })
})

describe('renderOpening: a group laid out as a table', () => {
  const page = new URL(`${STORE_ORIGIN}/pages/about`)
  const compared = (lines: GatewayOpening['groups'][number]['lines']): GatewayOpening => ({
    heading: 'Acme Outdoors at a glance',
    groups: [{ heading: 'How it compares', lines, columns: ['Compared with', 'The difference'] }],
  })

  it('gives each line a row, and names a source every row shares once below', () => {
    const block = renderOpening(
      compared([
        {
          label: 'Marketplace sellers',
          value: 'Acme ships from its own warehouse.',
          source: '/compare',
          sourceTitle: 'Compare',
        },
        {
          label: 'Big-box stores',
          value: 'Acme fits every shoe by video call.',
          source: '/compare',
          sourceTitle: 'Compare',
        },
        {
          label: 'Other trail brands',
          value: 'Acme resoles any pair for $40.',
          source: '/compare',
          sourceTitle: 'Compare',
        },
      ]),
      page,
    )
    expect(block).toBe(
      [
        '## Acme Outdoors at a glance',
        '**How it compares**',
        [
          '| Compared with | The difference |',
          '| --- | --- |',
          '| Marketplace sellers | Acme ships from its own warehouse. |',
          '| Big-box stores | Acme fits every shoe by video call. |',
          '| Other trail brands | Acme resoles any pair for $40. |',
        ].join('\n'),
        `Source: [Compare](${STORE_ORIGIN}/compare)`,
      ].join('\n\n'),
    )
  })

  it('keeps each source in its own row when the rows differ', () => {
    const block = renderOpening(
      compared([
        {
          label: 'Marketplace sellers',
          value: 'Acme ships from its own warehouse.',
          source: '/shipping',
          sourceTitle: 'Shipping',
        },
        { label: 'Big-box stores', value: 'Acme fits every shoe by video call.' },
      ]),
      page,
    )
    expect(block).toContain(
      `| Marketplace sellers | Acme ships from its own warehouse. [Shipping](${STORE_ORIGIN}/shipping) |`,
    )
    expect(block).toContain('| Big-box stores | Acme fits every shoe by video call. |')
    expect(block).not.toContain('Source:')
  })

  it('keeps a cell closed and on one line', () => {
    const block = renderOpening(
      compared([{ label: 'A | B', value: 'One\n\n## Two | three' }]),
      page,
    )
    expect(block).toContain('| A \\| B | One ## Two \\| three |')
    expect(block?.split('\n').filter((line) => line.startsWith('#'))).toEqual([
      '## Acme Outdoors at a glance',
    ])
  })

  it('leaves out a row whose source is this page, and the table when no row is left', () => {
    const lines = [
      {
        label: 'Marketplace sellers',
        value: 'Acme ships from its own warehouse.',
        source: '/pages/about',
      },
      { label: 'Big-box stores', value: 'Acme fits every shoe by video call.', source: '/compare' },
    ]
    const block = renderOpening(compared(lines), page)
    expect(block).not.toContain('Marketplace sellers')
    expect(block).toContain('| Big-box stores | Acme fits every shoe by video call. |')
    expect(renderOpening(compared(lines.slice(0, 1)), page)).toBeUndefined()
  })

  it('drops rows from the end to fit the ceiling', () => {
    const lines = Array.from({ length: 40 }, (_, index) => ({
      label: `Option ${index + 1}`,
      value: 'Acme ships from its own warehouse and handles its own returns.',
      source: '/compare',
    }))
    const block = renderOpening(compared(lines), page) ?? ''
    expect(bytes(block)).toBeLessThanOrEqual(OPENING_MAX_BYTES)
    expect(block).toContain('| Option 1 |')
    expect(block).not.toContain('| Option 40 |')
    expect(block.endsWith(`Source: [Source](${STORE_ORIGIN}/compare)`)).toBe(true)
  })
})

describe('withOpening: where the block goes', () => {
  /** Enough prose to make a copy longer than a short one. */
  const LONG_BODY = 'Body sentence. '.repeat(400)

  it('goes at the end of a short copy, sections or not, keeping its final newline', () => {
    expect(withOpening('# Title\n\n- fact\n\n## First\n\nBody.\n', 'BLOCK')).toBe(
      '# Title\n\n- fact\n\n## First\n\nBody.\n\nBLOCK\n',
    )
    expect(withOpening('# Title\n\nBody.', 'BLOCK')).toBe('# Title\n\nBody.\n\nBLOCK')
  })

  it('goes before the first section of a long copy and after everything above it', () => {
    const copy = `# Title\n\n> Summary.\n\n- fact\n\n## First\n\n${LONG_BODY}\n`
    expect(bytes(copy)).toBeGreaterThan(OPENING_AFTER_PAGE_BYTES)
    expect(withOpening(copy, 'BLOCK')).toBe(
      `# Title\n\n> Summary.\n\n- fact\n\nBLOCK\n\n## First\n\n${LONG_BODY}\n`,
    )
  })

  it('goes at the end of a long copy with no section', () => {
    expect(withOpening(`# Title\n\n${LONG_BODY}\n`, 'BLOCK')).toBe(
      `# Title\n\n${LONG_BODY}\n\nBLOCK\n`,
    )
  })

  it('does not mistake frontmatter or a fenced heading for a section', () => {
    const copy = `---\ntitle: T\n---\n\n# Title\n\n\`\`\`md\n## Not a section\n\`\`\`\n\n### Real\n\n${LONG_BODY}`
    expect(withOpening(copy, 'BLOCK')).toBe(
      `---\ntitle: T\n---\n\n# Title\n\n\`\`\`md\n## Not a section\n\`\`\`\n\nBLOCK\n\n### Real\n\n${LONG_BODY}`,
    )
  })

  it('returns the copy untouched with no block', () => {
    expect(withOpening('# Title\n\n## First', undefined)).toBe('# Title\n\n## First')
  })
})
