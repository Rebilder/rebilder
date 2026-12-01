/** Coarse classification of who (or what) issued the request. */
export type RequesterKind = 'agent' | 'human' | 'crawler' | 'protocol'

/**
 * Known agent/crawler platforms. Grows as new agents are observed (add a
 * fixture too).
 *
 * **There is deliberately no `copilot` member.** Microsoft Copilot has no
 * distinct user agent: it is answered from Bing's index and its fetches arrive
 * as `bingbot`, which is why Microsoft's own guidance for reaching Copilot is
 * "allow bingbot". A `copilot` platform keyed on a UA token would be a rule
 * that never fires and a fixture that was never observed — and the fixture
 * corpus is only worth anything because every sample in it is real. Copilot
 * DOES exist as a referrer platform in `@rebilder/events`
 * (`copilot.microsoft.com`), because an AI-referred human genuinely does
 * arrive from it. Agent fetch attributed to `bingbot`, human arrival
 * attributed to `copilot`, and neither one invented.
 */
export type AgentPlatform =
  | 'claude-code'
  | 'opencode'
  | 'claude'
  | 'chatgpt'
  | 'gemini'
  | 'perplexity'
  | 'googlebot'
  | 'bingbot'
  /** Microsoft's product-preview fetcher (`MicrosoftPreview/2.0`) — not Bing. */
  | 'microsoft-preview'
  /** Apple's search crawler (`Applebot`). A crawler: always served canonical HTML. */
  | 'applebot'
  /** Meta's AI crawler, user-initiated fetcher and Meta AI search indexer (`meta-externalagent`, `meta-externalfetcher`, `meta-webindexer`). */
  | 'meta'
  /** Meta's link-preview fetcher (`facebookexternalhit`). A crawler: always served canonical HTML. */
  | 'meta-preview'
  /** Meta's advertising crawler (`meta-externalads`). A crawler: always served canonical HTML. */
  | 'meta-ads'
  /** ByteDance's AI crawler (`Bytespider`). */
  | 'bytedance'
  /** Amazon's crawler and browser-use agent (`Amazonbot`, `NovaAct`). */
  | 'amazon'
  /** DuckDuckGo's DuckAssist fetcher (`DuckAssistBot`). */
  | 'duckduckgo'
  /** Mistral's user-initiated fetcher (`MistralAI-User`). */
  | 'mistral'
  /** Google Cloud Vertex AI grounding crawler (`Google-CloudVertexBot`). */
  | 'google-vertex'
  /** Google's general non-search crawler (`GoogleOther`). */
  | 'google-other'
  /** You.com's AI search crawler (`YouBot`). */
  | 'you'
  /** xAI's Grok fetcher (`Grok`). */
  | 'grok'
  /** DeepSeek's AI crawler (`DeepSeek`). */
  | 'deepseek'
  /** Common Crawl's web archival / training corpus crawler (`CCBot`). */
  | 'commoncrawl'
  /** Allen Institute for AI's research/training crawler (`AI2Bot`). */
  | 'allenai'
  /** Diffbot's structured web crawler (`Diffbot`). */
  | 'diffbot'
  /** Cohere's AI crawler (`cohere-ai`). */
  | 'cohere'
  /** Cursor coding agent (`Cursor`). */
  | 'cursor'
  /** OpenAI Codex coding agent (`Codex`). */
  | 'codex'
  /** Cognition's Devin coding agent (`Devin`). */
  | 'devin'
  /** Windsurf coding agent (`Windsurf`). */
  | 'windsurf'
  | 'unknown'

/** Operational purpose of a recognised bot or agent. */
export type BotPurpose =
  | 'training'
  | 'search'
  | 'user'
  | 'coding-agent'
  | 'crawler'
  | 'unknown'

/** High-level bot category for reporting and scanner catalogs. */
export type BotCategory =
  | 'search-crawler'
  | 'preview-crawler'
  | 'ads-crawler'
  | 'ai-crawler'
  | 'ai-search'
  | 'ai-assistant'
  | 'ai-agent'
  | 'coding-agent'
  | 'crawler'

/** Canonical metadata entry in `KNOWN_BOT_CATALOG`. */
export interface KnownBotCatalogEntry {
  /** Canonical bot / robots.txt token (e.g. `'GPTBot'`, `'OAI-SearchBot'`, `'Claude-User'`). */
  readonly token: string
  /** Lowercased User-Agent substring pattern matched by `detect()`. */
  readonly pattern: string
  /** Coarse requester kind returned by `detect()` (`'crawler'` or `'agent'`). */
  readonly kind: 'crawler' | 'agent'
  /** Platform identifier returned by `detect()`. */
  readonly platform: AgentPlatform
  /** Operational purpose of the bot. */
  readonly purpose: BotPurpose
  /** Operator / vendor display name. */
  readonly vendor: string
  /** High-level category for grouping in scanners and reports. */
  readonly category: BotCategory
}

export interface DetectInput {
  /**
   * Request headers. Lookup is case-insensitive; multi-value headers may be
   * passed as arrays (they are treated as a comma-joined list, per RFC 9110).
   */
  headers: Record<string, string | string[] | undefined>
  /** Full URL or pathname; the pathname is used for protocol-route hits. */
  url?: string
  /** HTTP method. Accepted for contract stability; not yet used for classification. */
  method?: string
}

export interface DetectionResult {
  kind: RequesterKind
  platform: AgentPlatform | null
  /**
   * Canonical bot token when matched from User-Agent (e.g. `'GPTBot'`,
   * `'OAI-SearchBot'`, `'ChatGPT-User'`, `'Claude-Code'`). Omitted when no
   * known bot UA matched.
   */
  botToken?: string
  /**
   * Operational purpose of the matched bot or agent. Omitted for human
   * requests.
   */
  botPurpose?: BotPurpose
  /**
   * True only when a Web Bot Auth signature chain was cryptographically
   * verified. detect() itself NEVER verifies (it is synchronous, parse-only)
   * and always reports false here; verification is the separate async
   * verifyWebBotAuth() step (src/verify.ts) that the paths needing
   * cryptographic identity — preference payloads, protocol transactions —
   * run explicitly with an injected key registry.
   */
  verified: boolean
  /** The Accept header explicitly includes text/markdown (with q > 0). */
  acceptsMarkdown: boolean
  /**
   * Ordered list of checks that fired, in detection order, e.g.
   * ['accept:text/markdown', 'ua:claude-code'].
   */
  signals: string[]
  confidence: 'high' | 'medium' | 'low'
}
