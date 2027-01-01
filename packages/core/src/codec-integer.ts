const UINT64_SIGN = 9223372036854775808n
const UINT64_RANGE = 18446744073709551616n
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

/** ClickHouse rejects a float such as `1.0` as a codec argument. */
const INTEGER_ARG = /^[+-]?(?:0[xX][0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|0b[01]+(?:_[01]+)*|\d+(?:_\d+)*)$/

/** ClickHouse prints a negative level unsigned: `ZSTD(-1)` reads back as `ZSTD(18446744073709551615)`. */
export function parseIntegerArg(raw: string): number | undefined {
  const signed = parseIntegerLiteral(raw)
  if (signed === undefined) return undefined
  const value = signed >= UINT64_SIGN ? signed - UINT64_RANGE : signed
  return value >= -MAX_SAFE && value <= MAX_SAFE ? Number(value) : undefined
}

export function parseIntegerLiteral(raw: string): bigint | undefined {
  if (!INTEGER_ARG.test(raw)) return undefined
  const magnitude = BigInt(raw.replace(/^[+-]/, '').replaceAll('_', ''))
  if (magnitude >= UINT64_RANGE) return undefined
  return raw.startsWith('-') ? -magnitude : magnitude
}
