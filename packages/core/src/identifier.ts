import { isPlainColumnReference } from './key-clause.js'
import { unescapeQuoted } from './sql-lexer.js'
import { findQuoteEnd } from './sql-scan.js'

// ClickHouse cannot round-trip control characters in a name reliably.
function hasControlCharacter(name: string): boolean {
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function quoteIdentifier(name: string): string {
  return `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``
}

/** Plain identifiers stay bare so generated SQL is unchanged for existing schemas. */
export function renderIdentifier(name: string): string {
  return isPlainColumnReference(name) ? name : quoteIdentifier(name)
}

export function renderQualifiedName(database: string, name: string): string {
  return `${renderIdentifier(database)}.${renderIdentifier(name)}`
}

export function describeInvalidIdentifier(name: string): string | undefined {
  if (name.length === 0) return 'is empty'
  if (hasControlCharacter(name)) return 'contains a control character'
  return undefined
}

export function unquoteIdentifiers(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const char = sql[i]
    if (char === "'") {
      const end = findQuoteEnd(sql, i, "'")
      out += sql.slice(i, end + 1)
      i = end + 1
      continue
    }
    if (char === '`') {
      const end = findQuoteEnd(sql, i, '`')
      out += unescapeQuoted(sql.slice(i + 1, end))
      i = end + 1
      continue
    }
    out += char
    i += 1
  }
  return out
}
