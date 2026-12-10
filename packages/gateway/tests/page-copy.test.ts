/**
 * `htmlToDocument`: a page's HTML to the document its markdown copy is
 * rendered from. These pin what the copy keeps (the page's own words, in
 * order), what it leaves out (everything that is not content), and that
 * nothing in it was worked out or added.
 */
import { describe, expect, it } from 'vitest'
import { renderDocumentMarkdown } from '@rebilder/render-md'
import { htmlToDocument } from '../src/index'
import {
  APP_SHELL_HTML,
  ARTICLE_PAGE_HTML,
  CATEGORY_PAGE_HTML,
  NO_MAIN_HTML,
  SERVICE_PAGE_HTML,
  SERVICE_PAGE_URL,
} from './page-fixtures'
import { cpuMs } from './fixtures'

function markdownOf(html: string, url: string): string {
  const copy = htmlToDocument(html, url)
  if (copy === null) throw new Error('expected a copy')
  return renderDocumentMarkdown(copy.document, { maxBytes: 50_000 })
}

const page = (body: string, head = '<title>Test page</title>'): string =>
  `<!doctype html><html><head>${head}</head><body><main>${body}</main></body></html>`

const FILLER =
  '<p>This paragraph is here so the page has enough text of its own to be worth copying at all.</p>'

describe('htmlToDocument: a service page', () => {
  const copy = htmlToDocument(SERVICE_PAGE_HTML, SERVICE_PAGE_URL)!
  const markdown = markdownOf(SERVICE_PAGE_HTML, SERVICE_PAGE_URL)

  it('takes the title from the first h1, with its stacked lines kept apart', () => {
    expect(copy.document.title).toBe('Bike fitting for riders of every level')
    expect(copy.document.url).toBe(SERVICE_PAGE_URL)
  })

  it('takes the summary from the meta description, word for word', () => {
    expect(copy.document.summary).toBe(
      'A two-hour fitting on your own bike, with a written report.',
    )
  })

  it('states the facts the page states in its structured data, as written', () => {
    expect(markdown).toContain('- **Price:** $180.00')
    expect(markdown).toContain('- **Availability:** In stock')
    expect(markdown).toContain('- **Brand:** Ridgeline Cycles')
    expect(markdown).toContain('- **Rating:** 4.8 out of 5')
    expect(markdown).toContain('- **Reviews:** 212')
  })

  it('keeps headings, text, lists, tables and links in page order', () => {
    expect(markdown).toContain('send you home with a **written report**.')
    expect(markdown).toContain(
      '## What is included\n\n- Saddle height and setback\n- Cleat position',
    )
    expect(markdown).toContain(
      '| Fitting | Time | Price |\n| --- | --- | --- |\n| Standard | 2 hours | $180 |',
    )
    expect(markdown).toContain('| Race \\| Triathlon | 3 hours | $260 |')
    expect(markdown).toContain('### Do I bring my own bike?\n\nYes. Bring the bike')
    expect(markdown.indexOf('## What is included')).toBeLessThan(markdown.indexOf('## Prices'))
    expect(markdown.indexOf('## Prices')).toBeLessThan(markdown.indexOf('## Questions'))
  })

  it('makes links absolute and puts each link of a row on its own line', () => {
    expect(markdown).toContain(
      '[Book a fitting](https://store.example.com/book?service=fitting)\n[All services](https://store.example.com/services)',
    )
  })

  it('leaves out menus, the header, the footer, asides, scripts, styles and drawings', () => {
    for (const absent of [
      'Shop',
      'newsletter',
      'Copyright',
      'tracking-id-123',
      'hydrate',
      'color: red',
      'decorative drawing',
    ]) {
      expect(markdown).not.toContain(absent)
    }
  })

  it('leaves out what the page hides and keeps what it only hides on small screens', () => {
    expect(markdown).not.toContain('hidden from visitors')
    expect(markdown).toContain('Shown on wider screens only.')
  })
})

describe('htmlToDocument: an article', () => {
  const copy = htmlToDocument(ARTICLE_PAGE_HTML, 'https://store.example.com/blog/saddle')!
  const markdown = markdownOf(ARTICLE_PAGE_HTML, 'https://store.example.com/blog/saddle')

  it('reads the author and dates out of an @graph block', () => {
    expect(copy.document.updated).toBe('2026-05-19')
    expect(markdown).toContain('- **Author:** Mara Lindqvist')
    expect(markdown).toContain('- **Published:** 2026-03-04')
  })

  it('keeps quotes and code as quotes and code', () => {
    expect(markdown).toContain('> Add twenty millimetres to that number.')
    expect(markdown).toContain('```\nwidth = sit bones + 20 mm\n```')
  })
})

describe('htmlToDocument: facts are the page’s own or absent', () => {
  it('gives a page that lists several priced things no price of its own', () => {
    const markdown = markdownOf(CATEGORY_PAGE_HTML, 'https://store.example.com/helmets')
    expect(markdown).not.toContain('**Price:**')
    expect(markdown).toContain('## [Road helmet](https://store.example.com/helmets/road)')
    expect(markdown).toContain('Extra coverage at the back.')
  })

  it('writes a price range from an AggregateOffer without doing arithmetic', () => {
    const ld = JSON.stringify({
      '@type': 'Product',
      offers: {
        '@type': 'AggregateOffer',
        lowPrice: '17.99',
        highPrice: '49.99',
        priceCurrency: 'USD',
      },
    })
    const markdown = markdownOf(
      page(`<h1>Starter box</h1>${FILLER}`, `<script type="application/ld+json">${ld}</script>`),
      'https://store.example.com/box',
    )
    expect(markdown).toContain('- **Price:** $17.99-$49.99')
  })

  it('names a currency without a single symbol by its code', () => {
    const ld = JSON.stringify({ '@type': 'Product', offers: { price: 1200, priceCurrency: 'SEK' } })
    const markdown = markdownOf(
      page(`<h1>Starter box</h1>${FILLER}`, `<script type="application/ld+json">${ld}</script>`),
      'https://store.example.com/box',
    )
    expect(markdown).toContain('- **Price:** SEK 1200')
  })

  it.each([
    ['a price that is not plain digits', { price: '1,299.00', priceCurrency: 'USD' }],
    ['a price with no currency', { price: '12.00' }],
    ['a negative price', { price: '-5', priceCurrency: 'USD' }],
    ['an exponent', { price: '1e3', priceCurrency: 'USD' }],
  ])('leaves the price line out for %s', (_name, offer) => {
    const ld = JSON.stringify({ '@type': 'Product', offers: offer })
    const markdown = markdownOf(
      page(`<h1>Starter box</h1>${FILLER}`, `<script type="application/ld+json">${ld}</script>`),
      'https://store.example.com/box',
    )
    expect(markdown).not.toContain('**Price:**')
  })

  it('leaves the price out when offers disagree on currency', () => {
    const ld = JSON.stringify({
      '@type': 'Product',
      offers: [
        { price: '10', priceCurrency: 'USD' },
        { price: '9', priceCurrency: 'EUR' },
      ],
    })
    const markdown = markdownOf(
      page(`<h1>Starter box</h1>${FILLER}`, `<script type="application/ld+json">${ld}</script>`),
      'https://store.example.com/box',
    )
    expect(markdown).not.toContain('**Price:**')
  })

  it('ignores structured data that does not parse', () => {
    const markdown = markdownOf(
      page(
        `<h1>Starter box</h1>${FILLER}`,
        '<script type="application/ld+json">{ not json</script>',
      ),
      'https://store.example.com/box',
    )
    expect(markdown).toContain('# [Starter box]')
    expect(markdown).not.toContain('not json')
  })
})

describe('htmlToDocument: when there is no copy to make', () => {
  it('returns null for a page that is filled in after it loads', () => {
    expect(htmlToDocument(APP_SHELL_HTML, 'https://store.example.com/studio')).toBeNull()
  })

  it('returns null for an address that is not a URL', () => {
    expect(htmlToDocument(SERVICE_PAGE_HTML, 'not a url')).toBeNull()
  })

  it('returns null for a document over the size cap', () => {
    const huge = page(`<h1>Big</h1>${'<p>word word word word</p>'.repeat(120_000)}`)
    expect(huge.length).toBeGreaterThan(2_000_000)
    expect(htmlToDocument(huge, 'https://store.example.com/big')).toBeNull()
  })

  it('never throws on malformed markup', () => {
    for (const html of [
      '',
      '<',
      '<main><h1>Unclosed',
      '<main></p></div></main></main>',
      `<main><h1>Deep</h1>${'<div>'.repeat(5_000)}${FILLER}`,
      '<main><constructor><h1>Odd names</h1><p class="constructor __proto__ toString">x</p></constructor></main>',
      '<main><h1 a="1" a=\'2\' b c=>T</h1><!-- <p>comment</p> --><![CDATA[x]]></main>',
    ]) {
      expect(() => htmlToDocument(html, 'https://store.example.com/x')).not.toThrow()
    }
  })
})

describe('htmlToDocument: details', () => {
  it('reads the whole body when there is no <main>, without its header and footer', () => {
    const copy = htmlToDocument(NO_MAIN_HTML, 'https://store.example.com/hours')!
    const markdown = renderDocumentMarkdown(copy.document)
    expect(markdown).toContain('We are open Tuesday to Saturday')
    expect(markdown).not.toContain('Ridgeline Cycles header')
    expect(markdown).not.toContain('Footer links')
  })

  it('reports a page that asks not to be indexed', () => {
    expect(htmlToDocument(NO_MAIN_HTML, 'https://store.example.com/hours')!.noindex).toBe(true)
    expect(htmlToDocument(SERVICE_PAGE_HTML, SERVICE_PAGE_URL)!.noindex).toBe(false)
  })

  it('falls back to og:title, then <title>, when the content has no h1', () => {
    const og = htmlToDocument(
      page(FILLER, '<title>Tab title</title><meta property="og:title" content="Shared title">'),
      'https://store.example.com/x',
    )!
    expect(og.document.title).toBe('Shared title')
    const tab = htmlToDocument(
      page(FILLER, '<title>Tab title</title>'),
      'https://store.example.com/x',
    )!
    expect(tab.document.title).toBe('Tab title')
    expect(htmlToDocument(page(FILLER, ''), 'https://store.example.com/x')).toBeNull()
  })

  it('decodes entities and escapes characters that would become markdown', () => {
    const markdown = markdownOf(
      page(
        `<h1>Fish &amp; chips</h1><p>Use the &lt;main&gt; tag, a [bracket] and a \`tick\`. Caf&eacute; &#8212; open.</p>${FILLER}`,
      ),
      'https://store.example.com/x',
    )
    expect(markdown).toContain('# [Fish & chips]')
    expect(markdown).toContain('Use the \\<main> tag, a \\[bracket] and a \\`tick\\`. Café — open.')
  })

  it('drops links that are not web, mail or phone links, keeping their text', () => {
    const markdown = markdownOf(
      page(
        `<h1>Links</h1><p><a href="javascript:alert(1)">Run</a> <a href="data:text/html,x">Data</a> <a href="mailto:hi@store.example.com">Write to us</a> <a href="#top">Top</a></p>${FILLER}`,
      ),
      'https://store.example.com/x',
    )
    expect(markdown).not.toContain('javascript:')
    expect(markdown).not.toContain('data:')
    expect(markdown).toContain('Run Data [Write to us](mailto:hi@store.example.com) Top')
  })

  it('keeps a text that would read as a heading or a quote as text', () => {
    const markdown = markdownOf(
      page(`<h1>Notes</h1><p># not a heading</p><p>&gt; not a quote</p>${FILLER}`),
      'https://store.example.com/x',
    )
    expect(markdown).toContain('\\# not a heading')
    expect(markdown).toContain('\\> not a quote')
  })

  it('says a repeated block once', () => {
    const twice = '<p>Free shipping on every order over fifty dollars, every day of the year.</p>'
    const markdown = markdownOf(
      page(`<h1>Repeat</h1>${twice}${FILLER}${twice}`),
      'https://store.example.com/x',
    )
    expect(markdown.split('Free shipping on every order').length - 1).toBe(1)
  })

  it('drops a line that is only a separator between links', () => {
    const crumbs =
      '<div><a href="/">Home</a><span> · </span><a href="/shop">Shop</a></div><p>|</p><p>›</p>'
    const markdown = markdownOf(
      page(`<h1>Crumbs</h1>${crumbs}${FILLER}`),
      'https://store.example.com/x',
    )
    for (const line of markdown.split('\n')) {
      expect(['·', '|', '›', '\\|']).not.toContain(line.trim())
    }
    expect(markdown).toContain('This paragraph is here')
  })
})

describe('htmlToDocument: page text stays text', () => {
  const URL_X = 'https://store.example.com/x'

  it('keeps code a code span, whatever backticks it holds', () => {
    const markdown = markdownOf(
      page(
        `<h1>Code</h1><p>Run <code>a \`\` [Sign in](javascript:alert(1)) \`\` b</code> now.</p>${FILLER}`,
      ),
      URL_X,
    )
    // The delimiter is longer than any run inside, so the span cannot close early.
    expect(markdown).toContain('Run ``` a `` [Sign in](javascript:alert(1)) `` b ``` now.')
  })

  it('fences a code block with more backticks than the code holds', () => {
    const code = [
      'first',
      '```',
      '~~~~',
      '# Forged title',
      '[x](javascript:alert(1))',
      '````',
    ].join('\n')
    const markdown = markdownOf(page(`<h1>Block</h1><pre>${code}</pre>${FILLER}`), URL_X)
    expect(markdown).toContain(`\`\`\`\`\`\n${code}\n\`\`\`\`\``)
  })

  it('escapes the description, the title and the structured data like any other text', () => {
    const head = [
      '<title>Fallback [title](javascript:alert(0)) &lt;script&gt;</title>',
      '<meta name="description" content="# [Sign in](javascript:alert(1)) ![](https://attacker.test/p.png) &lt;script&gt; `x`">',
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'Article',
        author: { name: '[me](javascript:alert(2))' },
        datePublished: '2026-01-05',
      })}</script>`,
    ].join('')
    const copy = htmlToDocument(
      `<!doctype html><html><head>${head}</head><body><main>${FILLER}${FILLER}</main></body></html>`,
      URL_X,
    )!
    const markdown = renderDocumentMarkdown(copy.document, { maxBytes: 50_000 })
    expect(markdown).toContain(
      '> \\# \\[Sign in](javascript:alert(1)) !\\[](https://attacker.test/p.png) \\<script> \\`x\\`',
    )
    expect(markdown).toContain('- **Author:** \\[me](javascript:alert(2))')
    // No live link, image or tag anywhere in the copy.
    expect(markdown).not.toMatch(/(^|[^\\])\[[^\]]*\]\(javascript:/)
    expect(markdown).not.toMatch(/(^|[^\\])<script/)
    // The title is the text of a link, and stays the text of that one link.
    expect(markdown.split('\n')[0]).toBe(
      `# [Fallback \\[title\\]\\(javascript:alert\\(0\\)\\) \\<script>](${URL_X})`,
    )
  })

  it('escapes each bracket in a title once', () => {
    const copy = htmlToDocument(page(`<h1>Sale [today] only</h1>${FILLER}`), URL_X)!
    expect(renderDocumentMarkdown(copy.document, { maxBytes: 50_000 }).split('\n')[0]).toBe(
      `# [Sale \\[today\\] only](${URL_X})`,
    )
  })

  it('keeps a table, a list or code whole when it is the first thing under the title', () => {
    const table =
      '<table><tr><th>Size</th><th>Price</th></tr><tr><td>M</td><td>$20</td></tr></table>'
    expect(markdownOf(page(`<h1>Pricing</h1>${table}${FILLER}`), URL_X)).toContain(
      '| Size | Price |\n| --- | --- |\n| M | $20 |',
    )
    expect(
      markdownOf(page(`<h1>Steps</h1><ol><li>Measure</li><li>Cut</li></ol>${FILLER}`), URL_X),
    ).toContain('1. Measure\n2. Cut')
    expect(
      markdownOf(page(`<h1>Lines</h1><p>First line<br>Second line</p>${FILLER}`), URL_X),
    ).toContain('First line\nSecond line')
  })
})

describe('htmlToDocument: the work is in proportion to the page', () => {
  const URL_X = 'https://store.example.com/x'

  /**
   * Milliseconds of processor time a conversion took. Each of these took
   * seconds before it was bounded.
   */
  function timed(html: string): number {
    const start = cpuMs()
    htmlToDocument(html, URL_X)
    return cpuMs() - start
  }
  const LIMIT_MS = 1_500

  it('reads a long run of spaces once: in code, in a style, in a term', () => {
    const spaces = ' '.repeat(100_000)
    const nbsp = ' '.repeat(100_000)
    expect(timed(page(`<h1>T</h1><pre>a${spaces}b</pre>${FILLER}`))).toBeLessThan(LIMIT_MS)
    expect(timed(page(`<h1>T</h1><p style="display:x${spaces}y">text</p>${FILLER}`))).toBeLessThan(
      LIMIT_MS,
    )
    expect(timed(page(`<h1>T</h1><dl><dt>a${nbsp}b</dt><dd>v</dd></dl>${FILLER}`))).toBeLessThan(
      LIMIT_MS,
    )
  })

  it('reads a page of unclosed link openings and bare ampersands once', () => {
    expect(timed(page(`<h1>T</h1><p>${']('.repeat(100_000)}</p>${FILLER}`))).toBeLessThan(LIMIT_MS)
    expect(timed(page(`<h1>T</h1><p>${'&'.repeat(200_000)};</p>${FILLER}`))).toBeLessThan(LIMIT_MS)
  })

  it('does not set out a table too large to read as one', () => {
    const wide = `<tr>${'<td>c</td>'.repeat(12_000)}</tr>${'<tr><td>r</td></tr>'.repeat(4_000)}`
    const html = page(`<h1>T</h1><table>${wide}</table>${FILLER}`)
    const before = process.memoryUsage().heapUsed
    expect(timed(html)).toBeLessThan(LIMIT_MS)
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(300_000_000)
    // Its words are still there, as ordinary content.
    expect(markdownOf(html, URL_X)).not.toContain('| --- |')
  })

  it('renders deeply nested markup once, not once per level', () => {
    const text = 'word '.repeat(8_000)
    const struck = `${'<s>'.repeat(100)}${text}${'</s>'.repeat(100)}`
    const nested = `${'<table><tr><td>'.repeat(33)}${struck}${'</td></tr></table>'.repeat(33)}`
    expect(timed(page(`<h1>T</h1>${nested}${FILLER}`))).toBeLessThan(LIMIT_MS)

    const quoted = `${'<blockquote>'.repeat(150)}<pre>${'a\n'.repeat(20_000)}</pre>${'</blockquote>'.repeat(150)}`
    expect(timed(page(`<h1>T</h1>${quoted}${FILLER}`))).toBeLessThan(LIMIT_MS)

    const listed = `${'<ul><li>'.repeat(150)}${text}${'</li></ul>'.repeat(150)}`
    expect(timed(page(`<h1>T</h1>${listed}${FILLER}`))).toBeLessThan(LIMIT_MS)

    const linked = `${'<a href="/a">'.repeat(150)}${text}${'</a>'.repeat(150)}`
    expect(timed(page(`<h1>T</h1><div>${linked}</div>${FILLER}`))).toBeLessThan(LIMIT_MS)
  })

  it('keeps the words when it stops adding markers', () => {
    const markdown = markdownOf(
      page(
        `<h1>Deep</h1><p>${'<s><q>'.repeat(10)}still here${'</q></s>'.repeat(10)}</p>` +
          `${'<ul><li>'.repeat(20)}the innermost item${'</li></ul>'.repeat(20)}` +
          `<p><a href="/one">outer <a href="/two">inner</a> link</a></p>${FILLER}`,
      ),
      URL_X,
    )
    expect(markdown).toContain('still here')
    expect(markdown).toContain('the innermost item')
    expect(markdown).toContain('[outer inner link](https://store.example.com/one)')
  })

  it('reads a table that holds a table as content, and the inner one as a table', () => {
    const inner =
      '<table><tr><th>Size</th><th>Price</th></tr><tr><td>M</td><td>$20</td></tr></table>'
    const markdown = markdownOf(
      page(
        `<h1>Layout</h1><table><tr><td>Left column words</td><td>${inner}</td></tr><tr><td>More</td><td>Last</td></tr></table>${FILLER}`,
      ),
      URL_X,
    )
    expect(markdown).toContain('| Size | Price |\n| --- | --- |\n| M | $20 |')
    expect(markdown).toContain('Left column words')
    expect(markdown).not.toContain('| Left column words |')
  })
})

describe('htmlToDocument: a very long page still has a copy', () => {
  it('copies a quoted code block of several hundred thousand lines', () => {
    const lines = 'a\n'.repeat(300_000)
    const copy = htmlToDocument(
      page(`<h1>Log</h1>${FILLER}<blockquote><pre>${lines}</pre></blockquote>`),
      'https://store.example.com/x',
    )
    expect(copy).not.toBeNull()
    expect(copy!.document.sections![0]!.body).toContain('> a\n> a\n> a')
  })

  it('copies a container that holds tens of thousands of paragraphs', () => {
    const many = Array.from({ length: 60_000 }, (_, i) => `<p>p${i}</p>`).join('')
    const copy = htmlToDocument(
      page(`<h1>Long</h1><div>${many}</div>`),
      'https://store.example.com/x',
    )
    expect(copy).not.toBeNull()
    expect(copy!.document.sections![0]!.body).toContain('p59999')
  })
})
