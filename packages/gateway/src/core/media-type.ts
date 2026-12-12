/**
 * The Content-Type a Markdown copy is sent with.
 *
 * Some readers understand plain text but reject a Markdown media type.
 * A 200 response alone cannot tell us which copy a chat used or whether a
 * reader passed a result to the model.
 *
 * The body is the same for everyone and only the label follows the
 * request: `text/markdown` when `Accept` names it (a client that asks for
 * Markdown by name can read it), `text/plain` otherwise. A wildcard does not
 * count as naming it, the same rule `acceptsMarkdownHeader` applies to the
 * serving decision. `X-Rebilder-Path: markdown` still marks the response as a
 * Markdown copy whatever its label (`isMarkdownCopy`).
 */
import { acceptsMarkdownHeader } from '@rebilder/agent-detect'

export const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'
export const PLAIN_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8'

/** The Content-Type for a Markdown body sent in answer to this `Accept` header. */
export function markdownContentType(accept: string | null | undefined): string {
  return acceptsMarkdownHeader(accept) ? MARKDOWN_CONTENT_TYPE : PLAIN_TEXT_CONTENT_TYPE
}

/** True for a Markdown copy the gateway made, whichever label it was sent with. */
export function isMarkdownCopy(response: Response): boolean {
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  return type.startsWith('text/markdown') || response.headers.get('x-rebilder-path') === 'markdown'
}

/**
 * `response` with the label its request can read: a `text/markdown` response
 * to a request whose `Accept` does not name `text/markdown` is relabelled
 * `text/plain`. Every other response is returned as it is.
 */
export function labelMarkdownFor(accept: string | null | undefined, response: Response): Response {
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!type.startsWith('text/markdown')) return response
  const label = markdownContentType(accept)
  if (label === MARKDOWN_CONTENT_TYPE) return response
  const headers = new Headers(response.headers)
  headers.set('content-type', label)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
