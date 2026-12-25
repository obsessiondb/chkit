const utf8 = new TextEncoder()

export const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u

export function stringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

// Schema normalization collapses whitespace even in quotes. Escape the affected
// bytes after quoting so a literal backslash cannot introduce an escape.
export function escapeWhitespace(quoted: string): string {
  return quoted.replace(/ {2,}|[^\S ]|\p{Cc}/gu, (run) =>
    Array.from(utf8.encode(run), (byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('')
  )
}
