import { parseIntegerLiteral } from './codec-integer.js'
import { splitTopLevelComma } from './key-clause.js'
import { identifierName, isTrivia, stringLiteralValue, tokenizeSQL, type SQLToken } from './sql-lexer.js'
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

export type AggregateVersions = Record<'uniq' | 'groupConcat' | 'quantile' | 'mappedArrays', number>

export function aggregateFunctionNames(fn: string) {
  const canonical = fn.replace(/^(?:group_concat|string_agg)/i, 'groupConcat')
    .replace(/^medianDeterministic/, 'quantileDeterministic')
    .replace(/^(sum|min|max)MappedArrays/, '$1Map')
  // Tuple resolves direct aliases but keeps inner names such as string_aggIf and sumMappedArrays.
  const inner = /^(\w+)Tuple/.exec(canonical)?.[1]
  const stored = inner && inner !== 'groupConcat' && inner !== 'quantileDeterministic' ? fn : canonical
  return { canonical, stored }
}

const STATE = /^(?:uniq|groupConcat|quantiles?Deterministic|sumMap(?:Filtered)?(?:WithOverflow)?|minMap|maxMap)/
const COMBINATORS = /^(?:If|OrNull|OrDefault|Array|ForEach|Map|Tuple|Distinct|State|SimpleState|Merge|ArgMin|ArgMax|Resample)*$/

function stateFamily(type: string, tokens: SQLToken[], index: number, close: number): keyof AggregateVersions | undefined {
  const fn = tokens[index]
  const fullName = fn ? aggregateFunctionNames(identifierName(fn) ?? '').canonical : ''
  const name = STATE.exec(fullName)?.[0]
  if (!name) return undefined
  const suffix = fullName.slice(name.length)
  if (!COMBINATORS.test(suffix)) return undefined
  if (name === 'uniq') return name
  if (name.startsWith('quantile')) return 'quantile'
  if (name === 'groupConcat') {
    const open = tokens[index + 1]
    const delimiter = tokens[index + 2]
    if (open?.text !== '(' || !delimiter || !stringLiteralValue(delimiter)) return undefined
    const end = findMatchingParen(type, open.start)
    if (end === undefined) return undefined
    // Each Resample adds start, stop and step. Any extra argument is a groupConcat limit.
    const resamples = suffix.match(/Resample/g)?.length ?? 0
    return splitTopLevelComma(type.slice(open.end, end)).length === 1 + 3 * resamples ? name : undefined
  }
  // Skip outer combinators' containers. The first input decides between mapped
  // arrays and the Map combinator, regardless of a later ArgMax ordering key.
  let wrappers = suffix.match(/Array|ForEach|Map/g)?.length ?? 0
  for (let i = index + 1; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.start >= close) break
    if (tokens[i + 1]?.text !== '(' || (token.text !== 'Map' && token.text !== 'Array')) continue
    if (wrappers-- === 0) return token.text === 'Array' ? 'mappedArrays' : undefined
  }
  return undefined
}

export function pinAggregateVersions(type: string, versions: AggregateVersions | 'stored'): string {
  if (!type.includes('AggregateFunction')) return type
  const tokens = tokenizeSQL(type).filter((token) => !isTrivia(token))
  let result = ''
  let start = 0
  let end = 0
  for (const [i, token] of tokens.entries()) {
    if (token.text !== 'AggregateFunction') continue
    const open = tokens[i + 1]
    const fn = tokens[i + 2]
    if (open?.text !== '(' || !fn) continue
    const close = findMatchingParen(type, open.start)
    if (close === undefined) return type
    const nested = token.start < end
    if (!nested) end = close
    const family = stateFamily(type, tokens, i + 2, close)
    // Only mapped arrays inherit version one inside another aggregate's argument types.
    if (!family || (nested && family !== 'mappedArrays')) continue
    if (versions !== 'stored' && versions[family] !== 1) continue
    result += `${type.slice(start, fn.start)}${versions === 'stored' ? 0 : 1}, `
    start = fn.start
  }
  return result + type.slice(start)
}
