/**
 * deps.ts — the wiring, in one place, reading the environment exactly once.
 *
 * The rest of `src/` never touches `process`: dependencies arrive as arguments,
 * which is what lets the whole protocol surface be tested with a fake scanner
 * and a fake index client and no globals. This file is the seam, and `bin.ts`
 * is its only caller in production.
 *
 * THREE ENVIRONMENT VARIABLES, ALL READ ONCE AT STARTUP:
 *  - `REBILDER_MCP_PROBE_BUDGET` — the politeness soft cap. An env var and not a
 *    tool argument on purpose: the person who launched the process gets to raise
 *    it, a model reading a web page does not (design §5.2).
 *  - `REBILDER_API_URL` — the Rebilder API base, for staging. Validated to
 *    https with no credentials, query, or fragment, and ignored otherwise.
 *  - `REBILDER_API_KEY` — optional store API key for authenticated fix-loop
 *    tools (`list_site_fixes`, `verify_fix`). When unset, local tools and
 *    `get_index_entry` remain credential-free.
 *
 * There is no environment variable that allows private hosts, plaintext http,
 * a bigger body cap, or skipping robots.txt. That is not an oversight.
 */

import {
  API_KEY_ENV,
  createIndexClient,
  INDEX_BASE_URL_ENV,
  resolveApiKey,
  type IndexClient,
} from './index-client'
import { createDefaultScanner, probeBudgetFromEnv, PROBE_BUDGET_ENV, type Scanner } from './scanner'

export interface Environment {
  readonly [key: string]: string | undefined
}

export interface ServerDependencies {
  readonly scanner: Scanner
  readonly indexClient: IndexClient
}

export function createDependencies(env: Environment = {}): ServerDependencies {
  return {
    scanner: createDefaultScanner({ maxProbesPerRun: probeBudgetFromEnv(env[PROBE_BUDGET_ENV]) }),
    indexClient: createIndexClient({
      baseUrl: env[INDEX_BASE_URL_ENV],
      apiKey: resolveApiKey(env[API_KEY_ENV]),
    }),
  }
}
