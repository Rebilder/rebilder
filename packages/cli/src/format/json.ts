/**
 * JSON reports preserve the ArsResult contract and include measurement context
 * in the notice field. Response bodies remain in the separate evidence bundle.
 * Consumers can present contextual help without repeating this exact sentence.
 */

import { ARS_NOTICE } from '../disclosure'
import { exitCodeForDocsCheck } from '../docs-check'
import type { Payload } from '../payload'
import { exitCodeFor, outcomeSummary, statusOf } from '../report'
import type { FormatContext } from './shared'
import { markdownCopyOf } from '../markdown-copy'

export function renderJson(payload: Payload, ctx: FormatContext): string {
  return JSON.stringify(jsonValue(payload, ctx), null, 2) + '\n'
}

function jsonValue(payload: Payload, ctx: FormatContext): unknown {
  const envelope = {
    tool: 'rebilder',
    toolVersion: ctx.cliVersion,
    generatedAt: ctx.generatedAt,
    notice: ARS_NOTICE,
  }

  switch (payload.command) {
    case 'check':
      return {
        ...envelope,
        command: 'check',
        failOn: payload.failOn,
        results: payload.reports.map((report) => ({
          url: report.url,
          status: statusOf(report),
          summary: outcomeSummary(report),
          exitCode: exitCodeFor(report, payload.failOn),
          ...(report.kind === 'rejected'
            ? { rejection: report.rejection, detail: report.detail, result: null }
            : { rejection: null, detail: null, result: report.result }),
        })),
      }
    case 'docs-check': {
      const { docsCheck } = payload
      const exitCode = exitCodeForDocsCheck(docsCheck)
      if (docsCheck.kind === 'rejected') {
        return {
          ...envelope,
          command: 'docs-check',
          url: docsCheck.url,
          failOnBlocking: docsCheck.failOnBlocking,
          status: 'rejected',
          exitCode,
          rejection: docsCheck.rejection,
          detail: docsCheck.detail,
          report: null,
        }
      }
      return {
        ...envelope,
        command: 'docs-check',
        url: docsCheck.url,
        failOnBlocking: docsCheck.failOnBlocking,
        status: docsCheck.probeStatus,
        exitCode,
        rejection: null,
        detail: docsCheck.probeDetail,
        report: docsCheck.report,
      }
    }
    case 'diff':
      return {
        ...envelope,
        command: 'diff',
        url: payload.diff.url,
        status: statusOf(payload.diff.report),
        agent: payload.diff.agent,
        browser: payload.diff.browser,
        substanceParity: payload.diff.parity,
        // Where the Markdown copy came from, so a consumer knows what the
        // parity check compared: `page-address` (negotiation), `linked` (the
        // copy the page links to, ARS 0.3), or `none`.
        markdownCopy: payload.diff.result === null ? null : markdownCopyOf(payload.diff.result),
        result: payload.diff.result,
      }
    case 'init':
      return { ...envelope, command: 'init', scaffold: payload.scaffold }
    case 'badge':
      return { ...envelope, command: 'badge', badge: payload.badge }
  }
}
