import { describe, expect, it } from 'vitest'
import { detect, KNOWN_BOT_CATALOG } from '../src/index'

const GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

describe('header handling', () => {
  it('looks up headers case-insensitively', () => {
    const result = detect({ headers: { ACCEPT: 'text/markdown', 'User-Agent': 'claude-code/1.0.58' } })
    expect(result.acceptsMarkdown).toBe(true)
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('claude-code')
  })

  it('handles array header values as a joined list', () => {
    const result = detect({ headers: { accept: ['text/html;q=0.9', 'text/markdown'] } })
    expect(result.acceptsMarkdown).toBe(true)
    expect(result.kind).toBe('agent')
  })

  it('ignores undefined header values', () => {
    const result = detect({ headers: { accept: undefined, 'user-agent': undefined } })
    expect(result.kind).toBe('human')
    expect(result.confidence).toBe('low')
  })
})

describe('Accept parsing (q-values)', () => {
  it('detects text/markdown with an explicit q-value', () => {
    const result = detect({ headers: { accept: 'text/html;q=0.9, text/markdown;q=0.8, */*;q=0.1' } })
    expect(result.acceptsMarkdown).toBe(true)
    expect(result.signals[0]).toBe('accept:text/markdown')
  })

  it('treats q=0 as not acceptable', () => {
    const result = detect({ headers: { accept: 'text/markdown;q=0, text/html' } })
    expect(result.acceptsMarkdown).toBe(false)
    expect(result.kind).toBe('human')
  })

  it('does not count wildcard */* as explicit markdown', () => {
    const result = detect({ headers: { accept: '*/*' } })
    expect(result.acceptsMarkdown).toBe(false)
    expect(result.kind).toBe('human')
  })

  it('is case-insensitive on the media type', () => {
    const result = detect({ headers: { accept: 'Text/Markdown' } })
    expect(result.acceptsMarkdown).toBe(true)
  })
})

describe('precedence order', () => {
  it('accept beats UA: markdown Accept classifies before UA heuristics', () => {
    const result = detect({
      headers: { accept: 'text/markdown', 'user-agent': 'opencode/0.5.29' },
    })
    expect(result.kind).toBe('agent')
    expect(result.confidence).toBe('high')
    expect(result.signals).toEqual(['accept:text/markdown', 'ua:opencode'])
    expect(result.platform).toBe('opencode')
  })

  it('accept beats protocol route', () => {
    const result = detect({ headers: { accept: 'text/markdown' }, url: '/mcp' })
    expect(result.kind).toBe('agent')
    expect(result.signals).toEqual(['accept:text/markdown', 'protocol:/mcp'])
  })

  it('signature-agent beats protocol route and UA', () => {
    const result = detect({
      headers: {
        'signature-agent': '"https://chatgpt.com"',
        'user-agent': 'Mozilla/5.0; compatible; ChatGPT-User/1.0',
      },
      url: '/mcp',
    })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('chatgpt')
    expect(result.signals[0]).toBe('signature-agent:chatgpt.com')
  })
})

describe('Web Bot Auth signals (parse only, never verified in Phase 0)', () => {
  it('identifies the platform from Signature-Agent', () => {
    const result = detect({ headers: { 'Signature-Agent': '"https://chatgpt.com"' } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('chatgpt')
    expect(result.verified).toBe(false)
    expect(result.confidence).toBe('high')
  })

  it('maps subdomains of known signature-agent hosts', () => {
    const result = detect({ headers: { 'signature-agent': '"https://operator.chatgpt.com"' } })
    expect(result.platform).toBe('chatgpt')
  })

  it('classifies unknown signature-agent hosts as agent/unknown', () => {
    const result = detect({ headers: { 'signature-agent': '"https://agent.example.dev"' } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('unknown')
    expect(result.signals).toEqual(['signature-agent:agent.example.dev'])
  })

  it('treats a bare Signature + Signature-Input pair as an agent signal (medium confidence)', () => {
    const result = detect({
      headers: {
        signature: 'sig1=:dGVzdA==:',
        'signature-input': 'sig1=("@authority");created=1754265600;tag="web-bot-auth"',
      },
    })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('unknown')
    expect(result.confidence).toBe('medium')
    expect(result.signals).toEqual(['web-bot-auth:signature'])
  })
})

describe('protocol routes', () => {
  it.each([
    ['/.well-known/ucp', '/.well-known/ucp'],
    ['/.well-known/ucp/catalog', '/.well-known/ucp'],
    ['/.well-known/acp', '/.well-known/acp'],
    ['/mcp', '/mcp'],
    ['/mcp/', '/mcp'],
    ['/mcp/tools/list', '/mcp'],
    ['/acp/checkout', '/acp'],
    ['/.well-known/agent-card.json', '/.well-known/agent-card.json'],
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource'],
    ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
    ['https://store.example.com/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
    ['/a2a', '/a2a'],
    ['https://store.example.com/a2a?A2A-Version=1.0', '/a2a'],
    ['https://store.example.com/mcp', '/mcp'],
    ['https://store.example.com/mcp?session=abc', '/mcp'],
  ])('classifies %s as protocol (%s)', (url, route) => {
    const result = detect({ headers: {}, url, method: 'POST' })
    expect(result.kind).toBe('protocol')
    expect(result.signals).toEqual([`protocol:${route}`])
    expect(result.confidence).toBe('high')
  })

  it.each(['/mcpx', '/acpeek', '/products/mcp-widget', '/.well-known/oauth-protected-resourcex', '/'])('does not match %s', (url) => {
    const result = detect({ headers: {}, url })
    expect(result.kind).toBe('human')
  })
})

describe('crawlers (cloaking guardrail)', () => {
  it('classifies Googlebot as crawler, never agent', () => {
    const result = detect({ headers: { 'user-agent': GOOGLEBOT_UA, accept: 'text/html,*/*;q=0.8' } })
    expect(result.kind).toBe('crawler')
    expect(result.platform).toBe('googlebot')
  })

  it('keeps Googlebot a crawler even with Accept: text/markdown', () => {
    const result = detect({ headers: { 'user-agent': GOOGLEBOT_UA, accept: 'text/markdown' } })
    expect(result.kind).toBe('crawler')
    expect(result.platform).toBe('googlebot')
    // acceptsMarkdown reports the header fact, but kind pins the serving path.
    expect(result.acceptsMarkdown).toBe(true)
  })

  it('keeps Googlebot a crawler on a protocol route', () => {
    const result = detect({ headers: { 'user-agent': GOOGLEBOT_UA }, url: '/mcp' })
    expect(result.kind).toBe('crawler')
  })

  it('classifies bingbot as crawler', () => {
    const result = detect({
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      },
    })
    expect(result.kind).toBe('crawler')
    expect(result.platform).toBe('bingbot')
  })

  it('classifies Meta link previews and Meta advertising crawls as crawlers on their own platforms', () => {
    const cases: [string, string][] = [
      ['facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', 'meta-preview'],
      ['facebookexternalhit/1.1', 'meta-preview'],
      ['meta-externalads/1.1 (+/documentation/sharing/webmasters/web-crawlers)', 'meta-ads'],
      ['meta-externalads/1.1', 'meta-ads'],
    ]
    for (const [ua, platform] of cases) {
      const result = detect({ headers: { 'user-agent': ua, accept: '*/*' } })
      expect(result.kind, ua).toBe('crawler')
      expect(result.platform, ua).toBe(platform)
      expect(result.confidence, ua).toBe('medium')
    }
  })

  it('keeps facebookexternalhit a crawler even with Accept: text/markdown', () => {
    // Link previews are built from the canonical page's tags.
    const result = detect({
      headers: { 'user-agent': 'facebookexternalhit/1.1', accept: 'text/markdown' },
    })
    expect(result.kind).toBe('crawler')
    expect(result.platform).toBe('meta-preview')
    expect(result.signals).toEqual(['accept:text/markdown', 'ua:facebookexternalhit'])
  })
})

describe('UA heuristics (fallback only)', () => {
  it('identifies known agent UAs at medium confidence', () => {
    const result = detect({
      headers: { 'user-agent': 'Mozilla/5.0; compatible; ChatGPT-User/1.0; +https://openai.com/bot' },
    })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('chatgpt')
    expect(result.confidence).toBe('medium')
    expect(result.signals).toEqual(['ua:chatgpt-user'])
  })

  it('identifies Google-Extended as gemini', () => {
    const result = detect({ headers: { 'user-agent': 'Mozilla/5.0 (compatible; Google-Extended)' } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('gemini')
  })

  it('identifies anthropic claude-web as claude', () => {
    const result = detect({ headers: { 'user-agent': 'Mozilla/5.0 (compatible; anthropic-ai/claude-web)' } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('claude')
  })

  it('identifies Claude-SearchBot and Claude-Agent as claude', () => {
    const agentUa =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-Agent/1.0) Chrome/154.0.0.0 Safari/537.36'
    for (const ua of ['Mozilla/5.0 (compatible; Claude-SearchBot/1.0)', agentUa]) {
      const result = detect({ headers: { 'user-agent': ua } })
      expect(result.kind, ua).toBe('agent')
      expect(result.platform, ua).toBe('claude')
    }
  })
})

describe('Meta and ByteDance AI crawlers', () => {
  it('identifies meta-webindexer as an agent on the meta platform', () => {
    for (const ua of [
      'meta-webindexer/1.1 (+/documentation/sharing/webmasters/web-crawlers)',
      'meta-webindexer/1.1',
    ]) {
      const result = detect({ headers: { 'user-agent': ua, accept: '*/*' } })
      expect(result.kind, ua).toBe('agent')
      expect(result.platform, ua).toBe('meta')
      expect(result.confidence, ua).toBe('medium')
      expect(result.signals, ua).toEqual(['ua:meta-webindexer'])
    }
  })

  it('keeps meta-externalagent and meta-externalfetcher on the meta platform', () => {
    for (const ua of ['meta-externalagent/1.1', 'meta-externalfetcher/1.1']) {
      const result = detect({ headers: { 'user-agent': ua } })
      expect(result.kind, ua).toBe('agent')
      expect(result.platform, ua).toBe('meta')
    }
  })

  it('identifies Bytespider as an agent on the bytedance platform, like GPTBot', () => {
    const bytespider = detect({
      headers: {
        'user-agent':
          'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; https://zhanzhang.toutiao.com/)',
      },
    })
    expect(bytespider.kind).toBe('agent')
    expect(bytespider.platform).toBe('bytedance')
    expect(bytespider.confidence).toBe('medium')
    expect(bytespider.signals).toEqual(['ua:bytespider'])

    const gptbot = detect({ headers: { 'user-agent': 'Mozilla/5.0; compatible; GPTBot/1.2; +https://openai.com/gptbot' } })
    expect(gptbot.kind).toBe(bytespider.kind)
    expect(gptbot.confidence).toBe(bytespider.confidence)
  })

  it('takes the markdown path for Bytespider when it asks for markdown', () => {
    const result = detect({ headers: { 'user-agent': 'Bytespider', accept: 'text/markdown' } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe('bytedance')
    expect(result.confidence).toBe('high')
  })
})

describe('default: human', () => {
  it('classifies a browserish request as human with high confidence', () => {
    const result = detect({
      headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'user-agent': CHROME_UA },
    })
    expect(result.kind).toBe('human')
    expect(result.platform).toBe(null)
    expect(result.confidence).toBe('high')
    expect(result.signals).toEqual(['accept:text/html'])
  })

  it('classifies empty headers as human with low confidence and no signals', () => {
    const result = detect({ headers: {} })
    expect(result).toEqual({
      kind: 'human',
      platform: null,
      verified: false,
      acceptsMarkdown: false,
      signals: [],
      confidence: 'low',
    })
  })

  it('classifies garbage headers as human with low confidence', () => {
    const result = detect({
      headers: { 'x-total-nonsense': '???', accept: ';;;,,,', 'user-agent': 'curl/8.5.0' },
    })
    expect(result.kind).toBe('human')
    expect(result.confidence).toBe('low')
    expect(result.acceptsMarkdown).toBe(false)
    expect(result.botToken).toBeUndefined()
    expect(result.botPurpose).toBeUndefined()
  })
})

describe('2026 bot registry, botToken, botPurpose, and KNOWN_BOT_CATALOG', () => {
  it.each([
    ['Mozilla/5.0 (compatible; GPTBot/1.2)', 'chatgpt', 'GPTBot', 'training'],
    ['Mozilla/5.0 (compatible; OAI-SearchBot/1.0)', 'chatgpt', 'OAI-SearchBot', 'search'],
    ['Mozilla/5.0; compatible; ChatGPT-User/1.0', 'chatgpt', 'ChatGPT-User', 'user'],
    ['Mozilla/5.0 (compatible; ClaudeBot/1.0)', 'claude', 'ClaudeBot', 'training'],
    ['Mozilla/5.0 (compatible; Claude-SearchBot/1.0)', 'claude', 'Claude-SearchBot', 'search'],
    ['Mozilla/5.0 (compatible; Claude-User/1.0)', 'claude', 'Claude-User', 'user'],
    ['Mozilla/5.0 (compatible; PerplexityBot/1.0)', 'perplexity', 'PerplexityBot', 'search'],
    ['Mozilla/5.0 (compatible; Perplexity-User/1.0)', 'perplexity', 'Perplexity-User', 'user'],
    ['claude-code/1.0.58', 'claude-code', 'Claude-Code', 'coding-agent'],
    ['Mozilla/5.0 (compatible; Google-CloudVertexBot/1.0)', 'google-vertex', 'Google-CloudVertexBot', 'search'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GoogleOther)', 'google-other', 'GoogleOther', 'crawler'],
    ['Mozilla/5.0 (compatible; YouBot/1.0; +https://about.you.com/youbot/)', 'you', 'YouBot', 'search'],
    ['Mozilla/5.0 (compatible; Grok/1.0)', 'grok', 'Grok', 'user'],
    ['Mozilla/5.0 (compatible; DeepSeek/1.0)', 'deepseek', 'DeepSeek', 'training'],
    ['Mozilla/5.0 (compatible; NovaAct/1.0)', 'amazon', 'NovaAct', 'user'],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'commoncrawl', 'CCBot', 'training'],
    ['Mozilla/5.0 (compatible; AI2Bot/1.0; +https://allenai.org/crawler)', 'allenai', 'AI2Bot', 'training'],
    ['Mozilla/5.0 (compatible; Diffbot/0.1; +http://www.diffbot.com)', 'diffbot', 'Diffbot', 'crawler'],
    ['Mozilla/5.0 (compatible; cohere-ai)', 'cohere', 'cohere-ai', 'training'],
    ['Cursor/0.48.0', 'cursor', 'Cursor', 'coding-agent'],
    ['Codex/1.0', 'codex', 'Codex', 'coding-agent'],
    ['Devin/1.0', 'devin', 'Devin', 'coding-agent'],
    ['Windsurf/1.0', 'windsurf', 'Windsurf', 'coding-agent'],
  ] as const)('classifies %s with platform=%s token=%s purpose=%s', (ua, platform, token, purpose) => {
    const result = detect({ headers: { 'user-agent': ua } })
    expect(result.kind).toBe('agent')
    expect(result.platform).toBe(platform)
    expect(result.botToken).toBe(token)
    expect(result.botPurpose).toBe(purpose)
  })

  it('attributes botToken and botPurpose on crawlers and preserves botPurpose="unknown" on Accept-only agents', () => {
    const gbot = detect({ headers: { 'user-agent': GOOGLEBOT_UA } })
    expect(gbot.kind).toBe('crawler')
    expect(gbot.botToken).toBe('Googlebot')
    expect(gbot.botPurpose).toBe('search')

    const preview = detect({ headers: { 'user-agent': 'facebookexternalhit/1.1' } })
    expect(preview.kind).toBe('crawler')
    expect(preview.botToken).toBe('facebookexternalhit')
    expect(preview.botPurpose).toBe('crawler')

    const acceptOnly = detect({ headers: { accept: 'text/markdown' } })
    expect(acceptOnly.kind).toBe('agent')
    expect(acceptOnly.platform).toBe('unknown')
    expect(acceptOnly.botToken).toBeUndefined()
    expect(acceptOnly.botPurpose).toBe('unknown')

    const acceptWithUa = detect({
      headers: { accept: 'text/markdown', 'user-agent': 'Cursor/0.48.0' },
    })
    expect(acceptWithUa.kind).toBe('agent')
    expect(acceptWithUa.platform).toBe('cursor')
    expect(acceptWithUa.botToken).toBe('Cursor')
    expect(acceptWithUa.botPurpose).toBe('coding-agent')
  })

  it('KNOWN_BOT_CATALOG is canonical, unique by pattern, and consistent with detect()', () => {
    expect(KNOWN_BOT_CATALOG.length).toBeGreaterThanOrEqual(43)
    const patterns = KNOWN_BOT_CATALOG.map((entry) => entry.pattern)
    expect(new Set(patterns).size).toBe(patterns.length)

    for (const entry of KNOWN_BOT_CATALOG) {
      const detected = detect({ headers: { 'user-agent': entry.token } })
      expect(detected.kind, entry.token).toBe(entry.kind)
      expect(detected.platform, entry.token).toBe(entry.platform)
      expect(detected.botToken, entry.token).toBe(entry.token)
      expect(detected.botPurpose, entry.token).toBe(entry.purpose)
      expect(entry.vendor.length, entry.token).toBeGreaterThan(0)
      expect(entry.category.length, entry.token).toBeGreaterThan(0)
    }
  })
})
