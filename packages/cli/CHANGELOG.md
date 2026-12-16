# rebilder changelog

Notable changes to the `rebilder` command-line tool. Exit codes are a stable contract and are never renumbered. Dates are the day each version reached npm.

## 0.9.0 (2026-12-16)

- Honor `--json` consistently across all CLI commands and reject unsupported flags (`--concurrency` outside `check`, `--framework` outside `init`, and `--json` combined with a non-`json` `--format`).
- `rebilder init` now detects an existing `/ask` route alongside `/llms.txt` and `/mcp`, keeps your `/ask` route intact when present, and comments a free `askPath` example instead.
- Keep `rebilder init` keyless-friendly when reading optional environment credentials and document `pages: true` minimum-text behavior.

## 0.8.0 (2026-12-10)

- `rebilder init` writes `llmsTxt: true` and `mcp: true` beside the `ask` line. The gateway serves neither `/llms.txt` nor `/mcp` without them, so a site that updates keeps its own addresses, and one that wants both adds the two lines. `/llms.txt` names where to ask the site and how to read any page as Markdown, and `/mcp` answers agents that connect over MCP once the key is set. The notes say to remove a line when the site already serves that address. The Next.js scaffold's matcher already hands the proxy both addresses. The Shopify scaffold sets `llmsTxt: true`, which serves the file at `/apps/rebilder/llms.txt`. The Nuxt middleware hands the gateway a `POST` to `/mcp` when `isMcpRoute` says it takes one, as it does for the ask path with `isAskRoute`. Needs `@rebilder/gateway` 0.11.0 or later.
- `rebilder init` looks for an `/llms.txt` or `/mcp` your project already has, and leaves that line out of the config so yours keeps serving. It finds `public/llms.txt`, `static/llms.txt` or a route file for `/llms.txt`, and for `/mcp` a route or page file or an installed MCP server package such as `mcp-handler` or `@modelcontextprotocol/sdk`. A comment in the config says what was found, and the notes say which line to add to have the gateway serve that address. It looks with `--framework` too. The Shopify scaffold is unchanged, because it serves the file at `/apps/rebilder/llms.txt`.
- New exports: `detectOwnAddresses(runtime)` returns what `init` found, with the type `OwnAddresses`.

## 0.7.1 (2026-12-07)

- Write only the raw generated file contents when `rebilder init --out <path>` runs in default pretty output mode, rather than including CLI instructions in the saved file.
- Add `export const config = { matcher: ... }` to the Next.js proxy scaffold so middleware skips API and static asset routes, and fix the Shopify Remix App Proxy `loader` wrapper signature.

## 0.7.0 (2026-12-06)

- `rebilder init` writes a config with `pages: true`, so every page gets a Markdown copy made from the page your site already serves. Set your store id, mount the snippet and deploy. `sources` is now optional: add a resolver for a page whose copy should say more than the page does. Needs `@rebilder/gateway` 0.9.0 or later. The Shopify scaffold is unchanged.
- The generated config answers questions at `/ask` once `REBILDER_API_KEY` is set. The answers come from your own pages. Rebilder reads them after your site confirms the connection, and keeps its copy current. Remove the `ask` line to leave it off. The Shopify scaffold has no `ask` line.
- The Nuxt scaffold also hands the gateway a question posted to the ask path. It checks with `isAskRoute` first, so a `POST` anywhere else, or any `POST` while the key is unset, stays with your own routes and keeps its body.
- `--out` creates the folder it names when your project does not have it yet, so `rebilder init --out lib/gateway-config.ts` works in a project with no `lib/` folder.

## 0.6.0 (2026-11-30)

- Run `rebilder docs-check <url>` to find install, code sample, credential and readability issues that can stop a coding agent from following your docs. Use `--json --fail-on-blocking` to make the check part of CI.

## 0.5.0 (2026-10-17)

- `rebilder init` wires reporting into the generated config. It reports agent visits to your Rebilder Console once you set `REBILDER_API_KEY` and `REBILDER_STORE_ID`, which a free account provides. Without the key, nothing is sent. The CLI itself still makes no network request.

## 0.4.0 (2026-10-06)

- **Scores against ARS 0.3.** Weights and check ids are unchanged. When a page does not send a Markdown copy but links one on the same site, `check` fetches that one copy. A copy that loads earns 6 of the Markdown check's 9 points. More action words count as a page's main action, such as "shop", "free trial", "get a demo" and "talk to sales". Evidence lines and fixes are written in plain language.
- When a page's linked Markdown copy works, **Your next steps** says so and shows how to earn the rest: send the copy from the page address too. `diff` says when its parity check compared the linked copy rather than the two requests.
- `rebilder init` gives the Markdown check its real weight, 9 points. It said 10.
- The probe budget allows seven requests per URL instead of six, so a multi-URL run has room for linked copies.
- The source code is public at https://github.com/rebilder/rebilder/tree/main/packages/cli. `repository` and `bugs` point there, and issues and pull requests are welcome.

## 0.3.0 (2026-09-28)

- **Requires Node.js 22 or later.** `engines.node` moves from `>=20.11.0` to `>=22`; Node.js 20 reached end of life in April 2026.
- `rebilder init` detects SvelteKit, Nuxt, Astro, React Router, Remix, Hono, Bun, Deno, Netlify and Vercel as well as Next.js, Express, Fastify, Cloudflare Workers and Shopify. It checks the framework before the runtime it deploys to, and with no marker it scaffolds the framework-neutral fetch middleware instead of Express. Each scaffold links its guide on rebilder.com.
- The Next.js scaffold passes the fallthrough to `createGatewayProxy`, so your HTML responses carry `Vary: Accept`.
- The library entry ships as ESM only. The CommonJS files were unreachable through `exports`; Node.js 22.12 and later can `require()` the ESM entry. Unpacked size drops from about 750 KB to 510 KB.
- README: absolute links and no internal references. Better package description and keywords. This changelog now ships in the package.
- README: names the standard in full, the Rebilder Agent Readability Spec (ARS).

## 0.2.1 (2026-09-08)

- Terminal and Markdown reports open with **Your next steps**, written for a business owner, before the technical detail.
- `--help` and the README start from checking one important page and end with rechecking it.

## 0.2.0 (2026-08-26)

- Scores against ARS 0.2 through `@rebilder/agent-readability` 0.2.0. Scores are not comparable with ARS 0.1.
- Removes the conflict-of-interest notice from reports.

## 0.1.1 (2026-08-11)

- Package metadata points at rebilder.com for help instead of a private repository.

## 0.1.0 (2026-08-10)

First release: `rebilder check` (pretty, JSON, Markdown and JUnit output, `--fail-on` thresholds), `rebilder diff`, `rebilder init` and `rebilder badge`, with zero telemetry.
