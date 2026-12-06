/**
 * Escapes for page text on its way into a markdown copy.
 *
 * Some of a page's text is written by its visitors (a review, a comment), and
 * some sits in places the page's author never thought of as markup (a meta
 * description, a JSON-LD name). On the page it is text. In the copy it has to
 * stay text: it must not be able to start a link, an image, raw HTML, a code
 * span or a heading of its own. Every piece of page text that reaches the
 * copy goes through one of these.
 */

/**
 * Escape the characters that would let text start markdown structure of its
 * own: a link or image (`[`), raw HTML or an autolink (`<`), a code span, and
 * the backslash that would otherwise undo these escapes.
 */
export function escapeText(text: string): string {
  return text.replace(/[\\`<[]/g, (c) => `\\${c}`)
}

/** A line of a paragraph that would read as a heading, a quote or a rule. */
export function escapeLineStart(line: string): string {
  return /^(?:#{1,6}(?:\s|$)|>|=+$|-{2,}$|~{3,})/.test(line) ? `\\${line}` : line
}

/** The length of the longest run of `char` in `text`. */
export function longestRun(text: string, char: string): number {
  const code = char.charCodeAt(0)
  let longest = 0
  let run = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === code) {
      run += 1
      if (run > longest) longest = run
    } else {
      run = 0
    }
  }
  return longest
}
