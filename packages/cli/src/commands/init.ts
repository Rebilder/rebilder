/**
 * commands/init.ts — a gateway config scaffold for the framework it found.
 *
 * ZERO NETWORK, and that is not incidental. `init` reads `package.json` and a
 * handful of well-known filenames in the working directory and writes a file.
 * Nothing about the user's dependency list, framework choice, or repository
 * leaves the machine — a scaffolding command that phoned home with "which
 * framework did they pick" would be exactly the telemetry the README says we do
 * not collect, wearing a helpful hat.
 *
 * REPORTING IS WIRED IN THE GENERATED FILE, NOT IN THE CLI. The scaffold sends
 * gateway events to the merchant's own Console from the merchant's server, and
 * only once they set REBILDER_API_KEY. Leaving `onEvent` commented out meant
 * free installs never reached a Console; the quickstart docs had the same bug.
 *
 * THE DETECTION IS PRINTED. Every scaffold says how it decided (`"next found in
 * package.json dependencies"`), because a wrong guess with a visible reason is a
 * thirty-second fix and a wrong guess with no reason is a bug report. `--framework`
 * overrides it.
 *
 * DETECTION ORDER: framework before runtime. A Hono app deployed with wrangler
 * wants Hono middleware, not a Worker that replaces the app, and a SvelteKit site
 * on Netlify wants the SvelteKit hook. So framework marker files come first, then
 * framework dependencies, then runtime markers (wrangler, Netlify, Vercel, Deno,
 * Bun). With no marker at all, the scaffold is the framework-neutral fetch
 * middleware, which any `(request, next)` host can mount.
 *
 * THE SCAFFOLD IS A SKELETON WITH A `TODO`, NOT A WORKING CONFIG, and it says so
 * in a comment inside the generated file. `GatewaySources` resolvers read the
 * merchant's source of truth; we cannot know what that is, and a scaffold that
 * looked complete would be a scaffold someone shipped. This is the same rule the
 * variant architecture runs on: substantive values come from source-of-truth
 * fields, never from something we generated (source validation).
 *
 * AN ADDRESS THE PROJECT ALREADY SERVES STAYS THE PROJECT'S. `ask`, `llmsTxt: true`
 * and `mcp: true` each hand the gateway an address on the site: `/ask`, `/llms.txt`,
 * which the Next proxy and the Node middleware answer before the site's own
 * routes, and `/mcp`, which every adapter does. So `init` looks for a file or
 * route the project already has at any of those addresses, leaves that line out of
 * the config, and prints what it found and the line that turns the gateway's
 * on. A route written in code (an Express `app.get('/llms.txt')`) has no file
 * name to find, which is why the generated file still says when to remove a
 * line.
 *
 * The mounting snippets mirror the recipes at rebilder.com/docs/adapters/*.
 */

import { DEFAULT_RULESET } from '@rebilder/agent-readability'
import { UsageError } from '../exit'
import type { InitCommand } from '../args'
import type { Scaffold } from '../payload'
import type { CliRuntime } from '../runtime'

export const FRAMEWORKS = [
  'next',
  'node',
  'edge',
  'shopify',
  'fetch',
  'sveltekit',
  'nuxt',
  'astro',
  'react-router',
  'remix',
  'hono',
  'bun',
  'deno',
  'netlify',
  'vercel',
] as const
export type Framework = (typeof FRAMEWORKS)[number]

interface Detection {
  framework: Framework
  reason: string
}

interface FileMarker {
  file: string
  framework: Framework
}

interface DependencyMarker {
  dependency: string
  framework: Framework
}

/** Step 1: config files a framework puts at the project root. */
const FRAMEWORK_FILES: readonly FileMarker[] = [
  { file: 'shopify.app.toml', framework: 'shopify' },
  { file: 'next.config.ts', framework: 'next' },
  { file: 'next.config.mjs', framework: 'next' },
  { file: 'next.config.js', framework: 'next' },
  { file: 'svelte.config.js', framework: 'sveltekit' },
  { file: 'svelte.config.ts', framework: 'sveltekit' },
  { file: 'nuxt.config.ts', framework: 'nuxt' },
  { file: 'nuxt.config.js', framework: 'nuxt' },
  { file: 'nuxt.config.mjs', framework: 'nuxt' },
  { file: 'astro.config.mjs', framework: 'astro' },
  { file: 'astro.config.ts', framework: 'astro' },
  { file: 'astro.config.js', framework: 'astro' },
  { file: 'react-router.config.ts', framework: 'react-router' },
  { file: 'react-router.config.js', framework: 'react-router' },
  { file: 'remix.config.js', framework: 'remix' },
]

/** Step 2: framework dependencies in package.json. Order matters: Shopify's Remix app is Shopify. */
const FRAMEWORK_DEPENDENCIES: readonly DependencyMarker[] = [
  { dependency: '@shopify/shopify-app-remix', framework: 'shopify' },
  { dependency: '@shopify/shopify-app-react-router', framework: 'shopify' },
  { dependency: '@shopify/shopify-api', framework: 'shopify' },
  { dependency: 'next', framework: 'next' },
  { dependency: '@sveltejs/kit', framework: 'sveltekit' },
  { dependency: 'nuxt', framework: 'nuxt' },
  { dependency: 'astro', framework: 'astro' },
  { dependency: '@react-router/dev', framework: 'react-router' },
  { dependency: '@react-router/node', framework: 'react-router' },
  { dependency: '@remix-run/node', framework: 'remix' },
  { dependency: '@remix-run/express', framework: 'remix' },
  { dependency: 'hono', framework: 'hono' },
  { dependency: 'express', framework: 'node' },
  { dependency: 'fastify', framework: 'node' },
]

/** Step 3: where the code runs, when no framework said so. */
const RUNTIME_FILES: readonly FileMarker[] = [
  { file: 'wrangler.toml', framework: 'edge' },
  { file: 'wrangler.jsonc', framework: 'edge' },
  { file: 'wrangler.json', framework: 'edge' },
  { file: 'netlify.toml', framework: 'netlify' },
  { file: 'vercel.json', framework: 'vercel' },
  { file: 'deno.json', framework: 'deno' },
  { file: 'deno.jsonc', framework: 'deno' },
  { file: 'bunfig.toml', framework: 'bun' },
  { file: 'bun.lock', framework: 'bun' },
  { file: 'bun.lockb', framework: 'bun' },
]

const RUNTIME_DEPENDENCIES: readonly DependencyMarker[] = [
  { dependency: 'wrangler', framework: 'edge' },
  { dependency: '@cloudflare/workers-types', framework: 'edge' },
  { dependency: '@netlify/edge-functions', framework: 'netlify' },
  { dependency: '@vercel/functions', framework: 'vercel' },
]

async function firstFile(
  runtime: CliRuntime,
  markers: readonly FileMarker[],
): Promise<Detection | null> {
  for (const marker of markers) {
    if ((await runtime.readFile(marker.file)) !== null) {
      return {
        framework: marker.framework,
        reason: `detected from ${marker.file} in the working directory`,
      }
    }
  }
  return null
}

function firstDependency(
  dependencies: Record<string, unknown>,
  markers: readonly DependencyMarker[],
): Detection | null {
  for (const marker of markers) {
    if (marker.dependency in dependencies) {
      return {
        framework: marker.framework,
        reason: `detected from "${marker.dependency}" in package.json`,
      }
    }
  }
  return null
}

async function readDependencies(runtime: CliRuntime): Promise<Record<string, unknown>> {
  const manifest = await runtime.readFile('package.json')
  if (manifest === null) return {}
  try {
    const parsed: unknown = JSON.parse(manifest)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const record = parsed as Record<string, unknown>
    return { ...asRecord(record['dependencies']), ...asRecord(record['devDependencies']) }
  } catch {
    // A package.json we cannot parse is not an error worth stopping for — it
    // is one signal of several, and the fallback below is honest about it.
    return {}
  }
}

export async function detectFramework(runtime: CliRuntime): Promise<Detection> {
  const dependencies = await readDependencies(runtime)
  return (
    (await firstFile(runtime, FRAMEWORK_FILES)) ??
    firstDependency(dependencies, FRAMEWORK_DEPENDENCIES) ??
    (await firstFile(runtime, RUNTIME_FILES)) ??
    firstDependency(dependencies, RUNTIME_DEPENDENCIES) ?? {
      framework: 'fetch',
      reason:
        'no framework marker found — scaffolding the framework-neutral fetch middleware. ' +
        `Pass --framework ${FRAMEWORKS.join('|')} to choose.`,
    }
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/** What the project already serves at an address the scaffold would turn on. */
export interface OwnAddresses {
  /** An existing page or handler at `/ask`. Absent when none was found. */
  ask?: string
  /** The file or route found for `/llms.txt`, as printed, or `null`. */
  llmsTxt: string | null
  /**
   * What was found for `/mcp`, or `null`: a route or page file at that
   * address, or a package the project installs to run an MCP server.
   */
  mcp: { by: 'file' | 'package'; found: string } | null
}

const NONE_OWN: OwnAddresses = { llmsTxt: null, mcp: null }

/** The extensions a route file is written with. */
const ROUTE_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mjs'] as const

/** Every file a route at one of these stems can be. */
const routeFiles = (stems: readonly string[]): string[] =>
  stems.flatMap((stem) => ROUTE_EXTENSIONS.map((extension) => `${stem}.${extension}`))

/**
 * Where a project keeps an llms.txt of its own: a file its host serves as it
 * is, or the route file a framework serves at `/llms.txt`.
 */
const OWN_LLMS_TXT_FILES: readonly string[] = [
  'public/llms.txt', // Next.js, Nuxt, Astro, Remix, React Router, Vite, express.static
  'static/llms.txt', // SvelteKit
  ...routeFiles([
    'app/llms.txt/route', // Next.js app router
    'src/app/llms.txt/route',
    'pages/llms.txt', // Next.js pages router
    'src/pages/llms.txt', // Astro, and Next.js pages under src/
    'src/routes/llms.txt/+server', // SvelteKit
    'server/routes/llms.txt', // Nuxt and Nitro
    'server/routes/llms.txt.get',
    'app/routes/llms[.]txt', // React Router and Remix
  ]),
]

/** The key activates GET and POST together, so either method needs the address. */
const OWN_ASK_FILES: readonly string[] = [
  ...routeFiles([
    'app/ask/route', 'src/app/ask/route',
    'app/ask/page', 'src/app/ask/page',
    'pages/ask', 'pages/ask/index',
    'src/pages/ask', 'src/pages/ask/index',
    'src/routes/ask/+server', 'src/routes/ask/+page', 'src/routes/ask/+page.server',
    'server/routes/ask', 'server/routes/ask.get', 'server/routes/ask.post',
    'server/routes/ask/index', 'server/routes/ask/index.get', 'server/routes/ask/index.post',
    'app/routes/ask', 'app/routes/ask/route',
  ]),
  'src/routes/ask/+page.svelte',
  'pages/ask.vue', 'pages/ask/index.vue', 'app/pages/ask.vue', 'app/pages/ask/index.vue',
  'src/pages/ask.astro', 'src/pages/ask/index.astro',
  'src/pages/ask.md', 'src/pages/ask.mdx',
  'public/ask', 'public/ask/index.html', 'static/ask', 'static/ask/index.html',
]

/**
 * Where a project keeps something of its own at `/mcp`: an MCP server route,
 * or a page people read. With `mcp: true` and a key the gateway forwards a
 * `POST` there and answers a `GET` with `405`, so either one would stop
 * serving.
 */
const OWN_MCP_FILES: readonly string[] = [
  ...routeFiles([
    'app/mcp/route', // Next.js app router
    'src/app/mcp/route',
    'app/[transport]/route', // the mcp-handler layout, which serves /mcp
    'src/app/[transport]/route',
    'app/mcp/page',
    'src/app/mcp/page',
    'pages/mcp', // Next.js pages router
    'src/pages/mcp', // Astro endpoints, and Next.js pages under src/
    'src/routes/mcp/+server', // SvelteKit
    'server/routes/mcp', // Nuxt and Nitro
    'server/routes/mcp.post',
    'app/routes/mcp', // React Router and Remix
  ]),
  'src/routes/mcp/+page.svelte',
  'pages/mcp.vue',
  'app/pages/mcp.vue',
  'src/pages/mcp.astro',
]

/**
 * Packages a project installs to run an MCP server of its own. Its route is
 * usually written in code, where no file name shows it, and `/mcp` is where
 * these packages' own guides mount it.
 */
const OWN_MCP_DEPENDENCIES: readonly string[] = [
  'mcp-handler',
  '@vercel/mcp-adapter',
  '@modelcontextprotocol/sdk',
  '@hono/mcp',
  'fastmcp',
]

async function firstExisting(runtime: CliRuntime, files: readonly string[]): Promise<string | null> {
  for (const file of files) {
    if ((await runtime.readFile(file)) !== null) return file
  }
  return null
}

/**
 * What the project in the working directory already serves at `/ask`, `/llms.txt`
 * and `/mcp`. Reads file names and `package.json`, like the framework
 * detection, and nothing else.
 */
export async function detectOwnAddresses(runtime: CliRuntime): Promise<OwnAddresses> {
  const dependencies = await readDependencies(runtime)
  const mcpPackage = OWN_MCP_DEPENDENCIES.find((name) => name in dependencies)
  const mcpFile = await firstExisting(runtime, OWN_MCP_FILES)
  const ask = await firstExisting(runtime, OWN_ASK_FILES)
  return {
    ...(ask === null ? {} : { ask }),
    llmsTxt: await firstExisting(runtime, OWN_LLMS_TXT_FILES),
    mcp:
      mcpFile !== null
        ? { by: 'file', found: mcpFile }
        : mcpPackage !== undefined
          ? { by: 'package', found: `"${mcpPackage}" in package.json` }
          : null,
  }
}

export async function runInit(command: InitCommand, runtime: CliRuntime): Promise<Scaffold> {
  let framework: Framework
  let detection: string

  if (command.framework !== null) {
    const match = FRAMEWORKS.find((name) => name === command.framework)
    if (match === undefined) {
      throw new UsageError(
        `--framework must be one of ${FRAMEWORKS.join(', ')} (received "${command.framework}")`,
      )
    }
    framework = match
    detection = 'chosen with --framework'
  } else {
    const detected = await detectFramework(runtime)
    framework = detected.framework
    detection = detected.reason
  }

  // Whichever way the framework was chosen: `--framework` names the adapter,
  // not what the project already serves.
  const own = await detectOwnAddresses(runtime)
  return { ...SCAFFOLDS[framework](own), framework, detection }
}

/**
 * Where the generated config sends events. It is text in the merchant's file,
 * used by the merchant's server once they set a key. The CLI never requests it.
 */
export const INGEST_ORIGIN = 'https://api.rebilder.com'

type Runtime = 'server' | 'worker' | 'deno' | 'netlify'

/** Credentials stay in the deployment environment, including on hosts without Node. */
function credentials(runtime: Runtime): string {
  switch (runtime) {
    case 'worker':
      return `const env = (name: string): string | undefined => {
  const value: unknown = Reflect.get(bindings, name)
  return typeof value === 'string' ? value : undefined
}`
    case 'deno':
      return `const env = (name: string): string | undefined => {
  // Reading optional credentials must not prompt or interrupt keyless serving.
  const permission = Deno.permissions.querySync({ name: 'env', variable: name })
  return permission.state === 'granted' ? Deno.env.get(name) : undefined
}`
    case 'netlify':
      return `const env = (name: string): string | undefined =>
  (globalThis as { Netlify?: { env: { get(key: string): string | undefined } } }).Netlify?.env.get(name)`
    case 'server':
      return `const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name]`
  }
}

/** A Worker request may finish before a shared batch timer fires. */
function eventSink(runtime: Runtime): string {
  if (runtime === 'worker') {
    return `// Keep each delivery in the current request's background work.
const sink = apiKey ? createHttpEventSink({ url: '${INGEST_ORIGIN}', apiKey, maxBatch: 1, waitUntil }) : null`
  }
  return `// Module scope, not per request: the sink batches (20 events, or every 2s).
const sink = apiKey ? createHttpEventSink({ url: '${INGEST_ORIGIN}', apiKey }) : null`
}

/** Where a free account copies its site id and key. Printed for a person to open. */
export const CONSOLE_INSTALL_URL = 'https://rebilder.com/console/install'

/** Says what `pages: true` in the generated config does. Left off the Shopify scaffold. */
const PAGES_NOTE =
  '`pages: true` makes Markdown from the HTML your site serves. A page needs a title and at least 80 characters of content in that HTML. If the text loads only after JavaScript runs, add a resolver under `sources`. Check the result with `rebilder diff <url>`.'

/** For hosts where the gateway needs to be told the site address to read pages from. */
const PAGES_ORIGIN_NOTE =
  'Pages are read from your own site. Behind a reverse proxy on the same machine that needs nothing more. In a container or on a hosting platform, set `pages: { origin: "https://www.example.com" }` to your site address.'

/** Says what the `ask` line in the generated config does. Left off the Shopify scaffold. */
const askNote = (own: OwnAddresses): string =>
  own.ask !== undefined
    ? `Your site already serves \`/ask\` (${own.ask}). The config leaves Ask and MCP forwarding off, even when you set a key. To enable answers, choose a free address for \`askPath\` and follow the comments in the file.`
    : `Answers are wired in too. With the key set, your site answers questions at \`/ask\` from its own pages${
        own.mcp === null ? ', and at `/mcp` for agents that connect over MCP' : ''
      }. Rebilder reads the pages once your site confirms the connection, and keeps its copy current. If your site already serves \`/ask\` in application code, set \`askPath\` to a free address. Remove \`ask\`${own.mcp === null ? ' and `mcp`' : ''} to leave answers off.`

const LLMS_TXT_LINE_NOTE =
  '`llmsTxt: true` serves `/llms.txt`. It tells agents where to ask your site and how to read any page as Markdown, and every HTML page links to it.'
const MCP_LINE_NOTE =
  '`mcp: true` forwards `/mcp` to the MCP server Rebilder runs for your site.'

/**
 * Says what `llmsTxt: true` and `mcp: true` do, for the lines the generated
 * config has, and what was found for a line it leaves out. Left off the
 * Shopify scaffold.
 */
function addressNotes(own: OwnAddresses): string[] {
  if (own.ask !== undefined) {
    return [
      own.llmsTxt === null
        ? '`llmsTxt: true` serves `/llms.txt` with instructions for reading pages as Markdown. Remove it if you serve your own file.'
        : `Your project has its own llms.txt (${own.llmsTxt}), so your file keeps serving.`,
      own.mcp === null
        ? 'Once Ask works, add `mcp: true` only if `/mcp` is free.'
        : `Your project already has ${own.mcp.found}. The gateway leaves \`/mcp\` alone.`,
    ]
  }
  if (own.llmsTxt === null && own.mcp === null) {
    return [
      `${LLMS_TXT_LINE_NOTE} ${MCP_LINE_NOTE} If your site already serves either address, remove that line; with the fetch middleware or the edge handler a \`/llms.txt\` your site serves wins anyway.`,
    ]
  }
  return [
    own.llmsTxt === null
      ? `${LLMS_TXT_LINE_NOTE} If your site already serves that address, remove the line; with the fetch middleware or the edge handler a \`/llms.txt\` your site serves wins anyway.`
      : `Your project has its own llms.txt (${own.llmsTxt}), so the config has no \`llmsTxt\` line and your file keeps serving. To have the gateway serve \`/llms.txt\`, with where to ask your site and how to read any page as Markdown, add \`llmsTxt: true\`, or \`llmsTxt: { sections }\` to keep your own sections in it.`,
    own.mcp === null
      ? `${MCP_LINE_NOTE} If your site already serves that address, remove the line.`
      : `${
          own.mcp.by === 'file'
            ? `Your project has something of its own at \`/mcp\` (${own.mcp.found}), so the config has no \`mcp\` line and it keeps serving.`
            : `Your project installs an MCP server package (${own.mcp.found}), so the config has no \`mcp\` line and \`/mcp\` stays yours.`
        } To forward \`POST /mcp\` to the MCP server Rebilder runs for your site, add \`mcp: true\`.`,
  ]
}

/** Says what `llmsTxt: true` does on the Shopify app proxy. */
const SHOPIFY_LLMS_TXT_NOTE =
  '`llmsTxt: true` serves your llms.txt at `/apps/rebilder/llms.txt` on your storefront, with what your sources list. Once your sources answer for every page, `llmsTxt: { pagesAsMarkdown: true }` also tells agents how to read one as Markdown.'

const SHARED_NOTES: readonly string[] = [
  'Add a resolver under `sources` for a page whose copy should say more than the page does. Every value a resolver states, such as a price, stock, hours or policy text, comes from the fields you return. The gateway never invents one.',
  'The Apache-2.0 SDK serves without a Rebilder account or subscription.',
  `Reporting is wired in. Install \`@rebilder/events\`, create a free account, then set REBILDER_STORE_ID and REBILDER_API_KEY from ${CONSOLE_INSTALL_URL}. Without the key, nothing is sent.`,
  `Run \`rebilder check <url>\` before and after to see what changed. Sending a Markdown copy from the page address is D2.1 (${DEFAULT_RULESET.weights['machine-representation.negotiated-response'] ?? 0} points) and unlocks D2.3 and D2.4.`,
]

/** The comment above the `ask` line, for the addresses the config turns on. */
function askComment(own: OwnAddresses): string {
  const mcp = own.mcp === null
  const llmsTxt = own.llmsTxt === null
  const first = mcp
    ? `  // With your key set, /ask answers questions from this site's own pages, and
  // /mcp does the same for agents that connect over MCP.${llmsTxt ? ' /llms.txt names both.' : ''}`
    : `  // With your key set, /ask answers questions from this site's own pages.${
        llmsTxt
          ? `
  // /llms.txt names the address.`
          : ''
      }`
  return `${first}
  // If your own code serves /ask, set askPath to an unused address.
  // Remove ${mcp ? 'ask and mcp' : 'ask'} to leave answers off.`
}

/** The `llmsTxt` line, or the comment that stands in for it. */
function llmsTxtLines(own: OwnAddresses): string {
  if (own.llmsTxt !== null) {
    return `  // No llmsTxt line: this project has its own llms.txt
  // (${own.llmsTxt}), and it keeps serving. To have the gateway
  // serve /llms.txt, with where to ask and how to read a page as Markdown,
  // add llmsTxt: true, or llmsTxt: { sections } to keep your own sections.`
  }
  return `  // /llms.txt tells agents where to ask and how to read a page as Markdown.
  // If your site serves its own, remove this line or move its sections into
  // llmsTxt: { sections }.
  llmsTxt: true,`
}

/** The `mcp` line, or the comment that stands in for it. */
function mcpLines(own: OwnAddresses): string {
  if (own.mcp !== null) {
    return own.mcp.by === 'file'
      ? `  // No mcp line: this project has something of its own at /mcp
  // (${own.mcp.found}), and it keeps serving. To forward POST /mcp to
  // Rebilder's MCP server for this site, add mcp: true.`
      : `  // No mcp line: this project installs an MCP server package
  // (${own.mcp.found}), and /mcp stays yours. To forward
  // POST /mcp to Rebilder's MCP server for this site, add mcp: true.`
  }
  return `  // Forwards POST /mcp to Rebilder's MCP server for this site. Remove this
  // line if your site serves something of its own at /mcp.
  mcp: true,`
}

/** A bare askPath or mcp option advertises a service even without a handler. */
function answerLines(own: OwnAddresses): string {
  if (own.ask === undefined) {
    return `${askComment(own)}
  ask: createRebilderAsk({ apiKey }),
${llmsTxtLines(own)}
${mcpLines(own)}`
  }
  const directory = own.llmsTxt === null
    ? '  llmsTxt: true,'
    : `  // Keep the existing directory at ${own.llmsTxt}.`
  const mcp = own.mcp === null
    ? '  // Once Ask works, add mcp: true only if /mcp is free.'
    : `  // Keep your existing MCP setup (${own.mcp.found}).`
  return `  // Keep /ask for ${own.ask}. To enable answers elsewhere, import
  // createRebilderAsk from '@rebilder/gateway', choose a free path and
  // uncomment both settings below.
  // askPath: '/ask-this-site',
  // ask: createRebilderAsk({ apiKey }),
${mcp}
${directory}`
}

const configBody = (
  runtime: Runtime,
  pages: boolean,
  own: OwnAddresses,
): string => `import ${pages && own.ask === undefined ? '{ createRebilderAsk, type GatewayConfig }' : 'type { GatewayConfig }'} from '@rebilder/gateway'
import { createHttpEventSink } from '@rebilder/events'
${runtime === 'worker' ? "import { env as bindings, waitUntil } from 'cloudflare:workers'\n" : ''}
// Reports agent visits to your Rebilder Console. Free accounts include it.
// Copy both values from ${CONSOLE_INSTALL_URL} into your environment.
// Without REBILDER_API_KEY, nothing is sent.
${credentials(runtime)}
const apiKey = env('REBILDER_API_KEY')

${eventSink(runtime)}

/**${
  pages
    ? `
 * \`pages: true\` makes Markdown from the HTML your site serves.
 * A page needs a title and at least 80 characters of content in that HTML.
 * If the page has too little text, the gateway leaves the HTML in place.
 * Check each important URL with rebilder diff <url>.
 *
 * \`sources\` is optional. Add a resolver for a page whose copy should say
 * more than the page does: it takes a URL and returns the fields for that
 * page, or null to use the page's own copy. A source always wins.`
    : `
 * Wiring to YOUR source of truth. Each resolver takes a URL and returns the
 * fields for that page, or null to fall through to your normal HTML.`
}
 *
 * Resolvers run on the request hot path: p95 < 50ms of compute, and no network
 * call except a cache. Anything slower belongs in a build step.
 */
export const gatewayConfig: GatewayConfig = {
  storeId: env('REBILDER_STORE_ID') ?? 'TODO-your-store-id',${
    pages
      ? `
  pages: true,
  sources: {
    // Optional: return your product fields to lead a product page with them.
    product: async (url) => {
      void url
      return null
    },
    // Optional: add policies, catalog, document or collection, whichever you have.
  },`
      : `
  sources: {
    // TODO: return your product fields, or null when the URL is not a PDP.
    product: async (url) => {
      void url
      return null
    },
    // TODO: policies, catalog, document, collection — add the ones you have.
  },
  // Serves llms.txt under the app proxy: /apps/rebilder/llms.txt.
  llmsTxt: true,`
  }${
    pages
      ? `
${answerLines(own)}`
      : ''
  }
  onEvent: (event) => sink?.emit(event),
}
`

type ScaffoldBody = Omit<Scaffold, 'framework' | 'detection'>

/**
 * A config file plus one mounting snippet, commented out below it: the
 * snippet belongs in a different file, and a scaffold that compiled it here
 * would import the framework into the config module. Returned as a function
 * of what the project already serves, which decides the `llmsTxt` and `mcp`
 * lines.
 */
function scaffold(
  suggestedPath: string,
  mount: string,
  notes: readonly string[],
  /**
   * `auto`: the adapter finds a safe address to read pages from. `origin`: it
   * may need to be told one. `off`: no `pages` line, and `llmsTxt: true` to
   * serve llms.txt without it (the Shopify app proxy serves a storefront it
   * does not render).
   */
  pages: 'auto' | 'origin' | 'off' = 'auto',
  runtime: Runtime = 'server',
): (own: OwnAddresses) => ScaffoldBody {
  const [header = '', ...body] = mount.trim().split('\n')
  const commented = body.map((line) => (line === '' ? '//' : `// ${line}`))
  const pageNotes =
    pages === 'off'
      ? [SHOPIFY_LLMS_TXT_NOTE]
      : pages === 'origin'
        ? [PAGES_NOTE, PAGES_ORIGIN_NOTE]
        : [PAGES_NOTE]
  return (found) => {
    // The Shopify app proxy serves its own subpath of a storefront it does
    // not render: nothing in the app's project is at either address.
    const own = pages === 'off' ? NONE_OWN : found
    const askNotes = pages === 'off' ? [] : [askNote(own), ...addressNotes(own)]
    return {
      suggestedPath,
      language: 'ts',
      notes: [...notes, ...pageNotes, ...SHARED_NOTES, ...askNotes],
      contents: `${configBody(runtime, pages !== 'off', own)}\n${header}\n//\n${commented.join('\n')}\n`,
    }
  }
}

const DOCS = 'https://rebilder.com/docs/adapters'

const SCAFFOLDS: Record<Framework, (own: OwnAddresses) => ScaffoldBody> = {
  next: scaffold(
    'lib/gateway-config.ts',
    `
/* ── proxy.ts (Next 16) or middleware.ts (Next ≤15) ───────────────────────── */
import { NextResponse } from 'next/server'
import { createGatewayProxy } from '@rebilder/gateway/next'
import { gatewayConfig } from './lib/gateway-config'

// Passing the fallthrough adds Vary: Accept to your HTML responses too.
export default createGatewayProxy(gatewayConfig, () => NextResponse.next())

// Skip API routes and Next's own static assets so middleware only runs on pages.
export const config = { matcher: ['/((?!api|_next/static|_next/image|favicon.ico).*)'] }
`,
    [
      'Then add the proxy: `createGatewayProxy(gatewayConfig, () => NextResponse.next())` in proxy.ts (Next 16) or middleware.ts (Next 15 and earlier).',
      `Full guide: ${DOCS}/nextjs`,
    ],
  ),
  node: scaffold(
    'gateway-config.ts',
    `
/* ── Express ──────────────────────────────────────────────────────────────── */
import express from 'express'
import { createGatewayMiddleware } from '@rebilder/gateway/node'
import { gatewayConfig } from './gateway-config'

const app = express()
app.use(createGatewayMiddleware(gatewayConfig)) // before your routes
`,
    [
      'Then mount it before your routes: `app.use(createGatewayMiddleware(gatewayConfig))`.',
      `Fastify and the full guide: ${DOCS}/node`,
    ],
    'origin',
  ),
  edge: scaffold(
    'gateway-config.ts',
    `
/* ── worker.ts (Cloudflare Workers) ───────────────────────────────────────── */
import { createGatewayFetchHandler } from '@rebilder/gateway/edge'
import { gatewayConfig } from './gateway-config'

export default { fetch: createGatewayFetchHandler(gatewayConfig) }
`,
    [
      'Then export the fetch handler: `export default { fetch: createGatewayFetchHandler(gatewayConfig) }`.',
      'On a route-mounted Worker, non-markdown requests pass through to your origin unchanged, so browsers and crawlers keep receiving the canonical HTML.',
      'Store REBILDER_API_KEY as a Worker secret and REBILDER_STORE_ID as a text binding. Run `npx wrangler types` to include the Worker runtime types.',
      `Full guide: ${DOCS}/cloudflare`,
    ],
    'auto',
    'worker',
  ),
  shopify: scaffold(
    'app/gateway-config.ts',
    `
/* ── Shopify app proxy ────────────────────────────────────────────────────── */
import { createShopifyAppProxyHandler } from '@rebilder/gateway/shopify'
import { gatewayConfig } from './gateway-config'

const proxy = createShopifyAppProxyHandler(gatewayConfig, {
  sharedSecret: process.env.SHOPIFY_APP_SECRET ?? '',
})

export const loader = ({ request }: { request: Request }) => proxy(request)
`,
    [
      'Then mount the app-proxy handler and give it your app’s shared secret; requests are signature-verified before anything is rendered.',
      `Full guide: ${DOCS}/shopify`,
    ],
    'off',
  ),
  fetch: scaffold(
    'gateway-config.ts',
    `
/* ── Any host whose middleware receives a Request and a next() ────────────── */
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

// In your middleware: return gateway(request, () => next())
`,
    [
      'Mount `createFetchMiddleware(gatewayConfig)` wherever your framework hands middleware a Request and a next().',
      `Recipes for SvelteKit, Nuxt, Astro, React Router, Remix and Hono: ${DOCS}/frameworks`,
    ],
  ),
  sveltekit: scaffold(
    'src/lib/gateway-config.ts',
    `
/* ── src/hooks.server.ts ──────────────────────────────────────────────────── */
import type { Handle } from '@sveltejs/kit'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from '$lib/gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

export const handle: Handle = ({ event, resolve }) => gateway(event.request, () => resolve(event))
`,
    [
      'Then add the `handle` hook in src/hooks.server.ts. If you already have one, combine them with `sequence` from @sveltejs/kit/hooks.',
      `Full guide: ${DOCS}/frameworks#sveltekit`,
    ],
  ),
  nuxt: scaffold(
    'server/utils/gateway-config.ts',
    `
/* ── server/middleware/rebilder.ts (Nuxt and Nitro; h3 helpers are auto-imported) ── */
import { handleRequest, isAskRoute, isMcpRoute, negotiationHeaders } from '@rebilder/gateway/fetch'
import { gatewayConfig } from '../utils/gateway-config'

export default defineEventHandler(async (event) => {
  const url = getRequestURL(event)
  // Pages are GET and HEAD. A POST goes to the gateway only when it is a
  // question for the ask path or an MCP request, so every other body stays
  // for your routes.
  const page = event.method === 'GET' || event.method === 'HEAD'
  const taken =
    isAskRoute(gatewayConfig, event.method, url) || isMcpRoute(gatewayConfig, event.method, url)
  if (!page && !taken) return
  const served = await handleRequest(toWebRequest(event), gatewayConfig)
  if (served) return served
  for (const [name, value] of negotiationHeaders(gatewayConfig, url)) {
    appendResponseHeader(event, name, value)
  }
})
`,
    [
      'Then add the server middleware. It returns markdown to agents and otherwise returns nothing, so Nuxt renders the page as usual.',
      `Full guide: ${DOCS}/frameworks#nuxt`,
    ],
    'origin',
  ),
  astro: scaffold(
    'src/gateway-config.ts',
    `
/* ── src/middleware.ts ────────────────────────────────────────────────────── */
import { defineMiddleware } from 'astro:middleware'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)

export const onRequest = defineMiddleware((context, next) => gateway(context.request, () => next()))
`,
    [
      'Then add src/middleware.ts. Astro runs middleware per request only on on-demand rendered pages (an adapter plus `output: "server"` or `export const prerender = false`).',
      `Full guide: ${DOCS}/frameworks#astro`,
    ],
  ),
  'react-router': scaffold(
    'app/gateway-config.server.ts',
    `
/* ── app/root.tsx (React Router 8, or 7.9+ with future.v8_middleware) ─────── */
import type { Route } from './+types/root'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config.server'

const gateway = createFetchMiddleware(gatewayConfig)

export const middleware: Route.MiddlewareFunction[] = [({ request }, next) => gateway(request, next)]
`,
    [
      'Then export `middleware` from app/root.tsx. On React Router 7, enable `future: { v8_middleware: true }` in react-router.config.ts first.',
      `Full guide: ${DOCS}/frameworks#react-router`,
    ],
  ),
  remix: scaffold(
    'app/gateway-config.server.ts',
    `
/* ── server.ts (Remix v2 with a custom Express server) ────────────────────── */
import express from 'express'
import { createRequestHandler } from '@remix-run/express'
import { createGatewayMiddleware } from '@rebilder/gateway/node'
import { gatewayConfig } from './app/gateway-config.server'

const app = express()
app.use(createGatewayMiddleware(gatewayConfig)) // before Remix
app.all('*', createRequestHandler({ build: await import('./build/server/index.js') }))
`,
    [
      'Remix v2 has no middleware, so the gateway runs as Express middleware in front of `createRequestHandler`.',
      `Full guide: ${DOCS}/frameworks#remix`,
    ],
    'origin',
  ),
  hono: scaffold(
    'src/gateway-config.ts',
    `
/* ── src/index.ts (Hono) ──────────────────────────────────────────────────── */
import { Hono } from 'hono'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'

const gateway = createFetchMiddleware(gatewayConfig)
const app = new Hono()

app.use(async (c, next) => {
  let passed = false
  const res = await gateway(c.req.raw, async () => {
    passed = true
    await next()
    return c.res
  })
  if (!passed) return res // markdown, answered before any route ran
  c.res = undefined // clear first, so Hono does not copy the old headers over ours
  c.res = res
})
`,
    [
      'Register the middleware before your routes. It works the same on Workers, Bun, Deno and Node.',
      `Full guide: ${DOCS}/frameworks#hono`,
    ],
  ),
  bun: scaffold(
    'gateway-config.ts',
    `
/* ── server.ts (Bun) ──────────────────────────────────────────────────────── */
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'
import { app } from './app' // TODO: your existing (request) => Response handler

const gateway = createFetchMiddleware(gatewayConfig)

Bun.serve({ fetch: (request) => gateway(request, () => app(request)) })
`,
    [
      'Wrap your existing fetch handler. Requests served by Bun.serve `routes` skip `fetch`, so wrap those handlers too.',
      `Full guide: ${DOCS}/runtimes#bun`,
    ],
  ),
  deno: scaffold(
    'gateway-config.ts',
    `
/* ── main.ts (Deno) ───────────────────────────────────────────────────────── */
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config.ts'
import { app } from './app.ts' // TODO: your existing (request) => Response handler

const gateway = createFetchMiddleware(gatewayConfig)

Deno.serve((request) => gateway(request, () => app(request)))
`,
    [
      'Wrap your existing handler in Deno.serve.',
      'To use a key, grant --allow-env=REBILDER_API_KEY,REBILDER_STORE_ID and include api.rebilder.com in your network permissions. Page copies work without those permissions.',
      `Full guide: ${DOCS}/runtimes#deno`,
    ],
    'auto',
    'deno',
  ),
  netlify: scaffold(
    'gateway-config.ts',
    `
/* ── netlify/edge-functions/rebilder.ts ───────────────────────────────────── */
import type { Config, Context } from '@netlify/edge-functions'
import { createFetchMiddleware } from '@rebilder/gateway/fetch'
import { gatewayConfig } from '../../gateway-config.ts'

const gateway = createFetchMiddleware(gatewayConfig)

export default (request: Request, context: Context) => gateway(request, () => context.next())

export const config: Config = { path: '/*', excludedPath: ['/*.css', '/*.js'] }
`,
    [
      'Then add the edge function. It answers agents at the edge and passes everything else to your site with `context.next()`.',
      'Set REBILDER_API_KEY and REBILDER_STORE_ID in the environment available to your edge function.',
      `Full guide: ${DOCS}/runtimes#netlify`,
    ],
    'auto',
    'netlify',
  ),
  vercel: scaffold(
    'gateway-config.ts',
    `
/* ── middleware.ts (Vercel Routing Middleware, outside Next.js) ───────────── */
import { next } from '@vercel/functions'
import { handleRequest, negotiationHeaders } from '@rebilder/gateway/fetch'
import { gatewayConfig } from './gateway-config'

export default async function middleware(request: Request) {
  const served = await handleRequest(request, gatewayConfig)
  return served ?? next({ headers: Object.fromEntries(negotiationHeaders(gatewayConfig, new URL(request.url))) })
}
`,
    [
      'Then add middleware.ts at the project root. In a Next.js project, run `rebilder init --framework next` instead.',
      `Full guide: ${DOCS}/runtimes#vercel`,
    ],
  ),
}
