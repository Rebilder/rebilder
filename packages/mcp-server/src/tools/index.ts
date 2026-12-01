/**
 * tools/index.ts — the registry. Eight tools, declaration order is `tools/list`
 * order: local scan, compare, docs, explain, public index lookup, install
 * snippet, and opt-in authenticated fix queue + live verification.
 */

import { checkDocsTool } from './check-docs'
import { compareAgentViewTool } from './compare-agent-view'
import { explainCheckTool } from './explain-check'
import { getIndexEntryTool } from './get-index-entry'
import { installSnippetTool } from './install-snippet'
import { listSiteFixesTool } from './list-site-fixes'
import { scanUrlTool } from './scan-url'
import { verifyFixTool } from './verify-fix'
import type { Tool } from './types'

export const TOOLS: readonly Tool[] = Object.freeze([
  scanUrlTool,
  compareAgentViewTool,
  checkDocsTool,
  explainCheckTool,
  getIndexEntryTool,
  installSnippetTool,
  listSiteFixesTool,
  verifyFixTool,
])

export function findTool(name: string): Tool | undefined {
  return TOOLS.find((tool) => tool.name === name)
}

export {
  checkDocsTool,
  compareAgentViewTool,
  explainCheckTool,
  getIndexEntryTool,
  installSnippetTool,
  listSiteFixesTool,
  scanUrlTool,
  verifyFixTool,
}
export * from './types'
