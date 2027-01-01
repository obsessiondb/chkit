const SIXTEEN_DIGITS_RE = /[\d.]{16}/

export function parseJsonEachRow<T>(body: string): T[] {
  return body
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => parseJsonEachRowLine<T>(line))
}

/** A number that a double would round becomes a string of the digits ClickHouse wrote; every other number stays a number. */
export function parseJsonEachRowLine<T>(line: string): T {
  // The reviver makes JSON.parse several times slower. Points count too, to catch numbers such as 12345678.9012345678.
  if (!SIXTEEN_DIGITS_RE.test(line)) return JSON.parse(line)
  return JSON.parse(line, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' ? roundTripNumber(context?.source, value) : value,
  )
}

export function roundTripNumber(source: string | undefined, value: number): number | string {
  // Up to 15 significant digits always survive a double, and Node 20 gives the reviver no source text.
  if (source === undefined || source.length <= 15) return value
  return canonicalDecimal(source) === canonicalDecimal(String(value)) ? value : source
}

function canonicalDecimal(text: string): string {
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
  if (!match) return text
  const [, sign = '', integer = '', fraction = '', exponent = '0'] = match
  const digits = integer + fraction
  const first = digits.search(/[1-9]/)
  if (first === -1) return '0'
  let end = digits.length
  while (digits[end - 1] === '0') end -= 1
  return `${sign}${digits.slice(first, end)}e${integer.length - first + Number(exponent)}`
}
