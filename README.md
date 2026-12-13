# Rebilder

Give AI assistants answers they can cite and links people can use. A developer
can find a sample webhook, a reader can download the data behind a chart and
an engineer can compare two models against a specification.

## Try a question

Paste this into a new chat with web access. You don’t need a plugin.

> Open https://rebilder.com/examples/api and tell me which event I can use
> to test a webhook. Link to the sample payload and the retry rules.

This fictional API uses `report.ready`. Check the answer against the
[sample payload](https://rebilder.com/examples/api/payload) and
[retry rules](https://rebilder.com/examples/api/retries).

You can also ask Rebilder about its own API from a terminal.

```sh
curl -fsS 'https://rebilder.com/ask?q=Where+are+your+API+docs%3F&format=md'
```

The response includes the answer, its source and a link to the
[API reference](https://rebilder.com/docs/reference).
[Try a question on your own public page](https://rebilder.com/tools/hear-your-site)
for free before installing anything.

## Connect your website

The open-source gateway serves a readable copy of your public pages to
assistants. Visitors and search crawlers keep the original HTML. You can
run the packages here on your infrastructure under Apache-2.0 without a
Rebilder account.

```sh
npm install @rebilder/gateway
```

Follow the [quickstart](https://rebilder.com/docs/quickstart). The
[framework](https://rebilder.com/docs/adapters/frameworks) and
[runtime](https://rebilder.com/docs/adapters/runtimes) guides cover SvelteKit,
Nuxt, Astro, Hono, Bun, Deno, Netlify and Vercel.
[`examples/cloudflare-worker`](examples/cloudflare-worker) is a Worker you can
deploy in front of an existing site.

To answer questions at `/ask`, connect your own answer handler or use
[Rebilder’s hosted answers](https://rebilder.com/docs/ask) with a site key.
Keep the key on the server. Link to the question page from your public site
so visitors and assistants can find it. Only use public details in questions
because they appear in the URL.

## Check a page

Check the API reference from the answer above. The Agent Readability Score
measures how well an assistant can read the page. For a second check, replace
the address with a public URL on your site.

```sh
npx rebilder check https://rebilder.com/docs/reference
```

In Claude Code, you can add the scanner as an optional MCP server.

```sh
claude mcp add rebilder -- npx -y @rebilder/mcp-server
```

## Packages

| Package | What it does | |
| --- | --- | --- |
| [`@rebilder/agent-detect`](packages/agent-detect) | Tell AI agents, search crawlers and people apart from request headers, and verify Web Bot Auth signatures. No dependencies; runs at the edge. | [npm](https://www.npmjs.com/package/@rebilder/agent-detect) |
| [`@rebilder/agent-readability`](packages/agent-readability) | Score how well AI agents can read a web page. The reference implementation of the Rebilder Agent Readability Spec (ARS): deterministic, no dependencies, with a safe fetcher for live pages. | [npm](https://www.npmjs.com/package/@rebilder/agent-readability) |
| [`rebilder`](packages/cli) | Check what AI agents can read on any web page: a readability score, the missing facts and a ranked fix list. Runs locally with no telemetry. | [npm](https://www.npmjs.com/package/rebilder) |
| [`@rebilder/events`](packages/events) | Typed request events and a batching HTTP sink for @rebilder/gateway: record which AI agents read your site and what they asked for. | [npm](https://www.npmjs.com/package/@rebilder/events) |
| [`@rebilder/gateway`](packages/gateway) | Serve clean markdown of your pages to AI agents that ask for it, while browsers keep your HTML. Middleware for Next.js, Express, Fastify, Cloudflare Workers, Shopify and any fetch-based framework. | [npm](https://www.npmjs.com/package/@rebilder/gateway) |
| [`@rebilder/mcp-server`](packages/mcp-server) | MCP server that lets your AI assistant check how well AI agents can read a web page. Runs locally over stdio with no telemetry. | [npm](https://www.npmjs.com/package/@rebilder/mcp-server) |
| [`@rebilder/profiles`](packages/profiles) | Open JSON lists of the facts each kind of web page should give AI agents: products, places, services, articles and more. | [npm](https://www.npmjs.com/package/@rebilder/profiles) |
| [`@rebilder/render-md`](packages/render-md) | Render product, policy and page data as clean markdown and schema.org JSON-LD for AI agents. Deterministic output, no dependencies. | [npm](https://www.npmjs.com/package/@rebilder/render-md) |

## Documentation

- [Documentation](https://rebilder.com/docs)
- [The Rebilder Agent Readability Spec (ARS)](https://rebilder.com/spec/ars). The conformance
  corpus in [`packages/agent-readability/conformance`](packages/agent-readability/conformance)
  is its normative test.
- [Crawler policy and opt-out](https://rebilder.com/bots)

## Develop

Use Node.js 24 and pnpm 9 to develop the packages and the Worker example.

```sh
pnpm install
pnpm build
pnpm test
```

`pnpm lint` and `pnpm typecheck` run the other checks CI runs. Each package has
its own `CONTRIBUTING.md` with the contracts its tests guard.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
explains how this repository is synced and how accepted changes land.

Report security issues privately. See [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). Copyright 2026 Rebilder LLC. The license does not grant
use of the Rebilder or ARS names.
