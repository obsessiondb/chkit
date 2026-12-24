import { parseIntegerLiteral } from './codec-integer.js'
import { findQuoteEnd } from './sql-scan.js'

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
