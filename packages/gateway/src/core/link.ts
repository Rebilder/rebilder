/**
 * Whether `href` can sit inside `<…>` in a `Link` header as it is.
 *
 * A URL's host can hold `"`, `;` and `,`: the URL parser keeps them, and a
 * request's `Host` header puts them there. A reader that splits the header on
 * them would take the rest for relations of the client's choosing, so a
 * target with such a host is left out of the header altogether. Whitespace,
 * `"`, `<`, `>` and `\` anywhere in the target are refused for the same
 * reason; the URL parser percent-encodes them everywhere but the host.
 */
export function safeLinkTarget(href: string): boolean {
  if (/[\s"<>\\]/.test(href)) return false
  try {
    return !/[";,]/.test(new URL(href).host)
  } catch {
    return false
  }
}
