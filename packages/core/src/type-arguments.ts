import { parseIntegerLiteral } from './codec-integer.js'
import { identifierName, isTrivia, tokenizeSQL } from './sql-lexer.js'
import { findMatchingParen, findQuoteEnd } from './sql-scan.js'

export function parseTypeInteger(raw: string): bigint | undefined {
  return parseIntegerLiteral(raw.trim().replace(/^([+-])\s+/, '$1'))
}

interface EnumMember {
  label: string
  value: bigint
  implicit: boolean
}

export function parseEnum(entries: string[]): { width: 1 | 2; members: EnumMember[] } | undefined {
  let previous = 0n
  let fitsInt8 = true
  const members: EnumMember[] = []
  if (entries.length === 0) return undefined
  for (const entry of entries) {
    // A quoted label, then nothing or `= value`. Scanned, not matched with a
    // regex, so a long run of whitespace cannot backtrack.
    if (!entry.startsWith("'")) return undefined
    const labelEnd = findQuoteEnd(entry, 0, "'")
    if (labelEnd >= entry.length) return undefined
    const rest = entry.slice(labelEnd + 1).trim()
    if (rest !== '' && !rest.startsWith('=')) return undefined
    const literal = rest === '' ? previous + 1n : parseTypeInteger(rest.slice(1))
    if (literal === undefined) return undefined
    members.push({ label: entry.slice(0, labelEnd + 1), value: literal, implicit: rest === '' })
    // Preserve codec width inference for wrapped UInt64 literals.
    const value = BigInt.asIntN(64, literal)
    fitsInt8 = fitsInt8 && value >= -128n && value <= 127n
    previous = value
  }
  return { width: fitsInt8 ? 1 : 2, members }
}

// Only uniq and its combinators inherit the uniq state version. uniqExact,
// uniqCombined and the other distinct-count functions have their own formats.
const UNIQ_STATE = /^uniq(?:If|OrNull|OrDefault|Array|ForEach|Map|Tuple|Distinct|State|Merge|ArgMin|ArgMax|Resample)*$/

export function pinUniqVersion(type: string, version: 0 | 1): string {
  if (!type.includes('AggregateFunction') || !type.includes('uniq')) return type
  const tokens = tokenizeSQL(type).filter((token) => !isTrivia(token))
  let result = ''
  let start = 0
  let end = 0
  for (const [i, token] of tokens.entries()) {
    if (token.start < end || token.text !== 'AggregateFunction') continue
    const open = tokens[i + 1]
    const fn = tokens[i + 2]
    if (open?.text !== '(' || !fn) continue
    // The default applies to the outer state, not states inside its argument types.
    const close = findMatchingParen(type, open.start)
    if (close === undefined) return type
    end = close
    if (!UNIQ_STATE.test(identifierName(fn) ?? '')) continue
    result += `${type.slice(start, fn.start)}${version}, `
    start = fn.start
  }
  return result + type.slice(start)
}
