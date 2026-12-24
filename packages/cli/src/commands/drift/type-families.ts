import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { findQuoteEnd, isTrivia, splitTopLevelComma, tokenizeSQL } from '@chkit/core'

interface TypeFamily {
  name: string
  alias_to: string
  case_insensitive: number
}

export async function loadTypeResolver(db: ClickHouseExecutor) {
  const families = await db.query<TypeFamily>('SELECT name, alias_to, case_insensitive FROM system.data_type_families')
  if (!families.length) throw new Error('Empty type family registry')
  const exact = new Map<string, string>()
  const insensitive = new Map<string, string>()
  for (const { name, alias_to, case_insensitive } of families) {
    const canonical = alias_to || name
    exact.set(name, canonical)
    if (case_insensitive) insensitive.set(name.toLowerCase(), canonical)
  }

  function resolve(type: string, named = false): string {
    const tokens = tokenizeSQL(type).filter((token) => !isTrivia(token))
    const [field, next] = tokens
    if (named && field && next?.kind === 'identifier') {
      return `${field.text} ${resolve(type.slice(next.start))}`
    }
    const open = tokens.find((token) => token.text === '(')
    const name = type.slice(0, open?.start).trim().replace(/\s+/g, ' ')
    // ClickHouse discards display widths but keeps the sign in INT(11) UNSIGNED.
    const numeric = open && /^\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)(?:\s+(UNSIGNED|SIGNED))?$/i.exec(type.slice(open.start))
    const [, first, second, sign] = numeric ?? []
    const key = sign ? `${name} ${sign}` : name
    const family = exact.get(key) ?? insensitive.get(key.toLowerCase())
    if (!family) return type
    if (family === 'Decimal' && (!open || numeric)) return `Decimal(${first ?? 10}, ${second ?? 0})`
    const precision = DECIMAL_PRECISION.get(family)
    if (precision && first && !second && !sign && Number(first) <= precision) return `Decimal(${precision}, ${first})`
    if (family === 'Enum' && open && type.endsWith(')')) {
      const entries = splitTopLevelComma(type.slice(open.end, -1))
      // splitTopLevelComma drops empty entries.
      if (entries.length !== tokens.filter((token) => token.text === ',').length + 1) return type
      return storedEnum(entries) ?? type
    }
    if (!open || (numeric && /^(String|U?Int\d+|B?Float\d+)$/.test(family))) return family
    if (!type.endsWith(')') || !CONTAINERS.has(family)) return family + type.slice(open.start)

    const args = splitTopLevelComma(type.slice(open.end, -1)).map((arg, index) => {
      if (index === 0 && (family === 'AggregateFunction' || family === 'SimpleAggregateFunction')) return arg
      return resolve(arg, family === 'Tuple' || family === 'Nested')
    })
    return `${family}(${args.join(', ')})`
  }
  return resolve
}

const DECIMAL_PRECISION = new Map([
  ['Decimal32', 9], ['Decimal64', 18], ['Decimal128', 38], ['Decimal256', 76],
])

// Only infer a width for explicit assignments. Keep quoted labels intact for columnTypeFingerprint.
function storedEnum(entries: string[]): string | undefined {
  const labels = new Map<number, string>()
  for (const entry of entries) {
    if (!entry.startsWith("'")) return undefined
    const end = findQuoteEnd(entry, 0, "'") + 1
    const match = /^\s*=\s*(-?\d+)$/.exec(entry.slice(end))
    if (!match) return undefined
    const value = Number(match[1])
    if (value < -32768 || value > 32767 || labels.has(value)) return undefined
    labels.set(value, entry.slice(0, end))
  }
  if (new Set(labels.values()).size !== labels.size) return undefined
  const values = [...labels.keys()].sort((a, b) => a - b)
  const width = values.every((value) => value >= -128 && value <= 127) ? 8 : 16
  return `Enum${width}(${values.map((value) => `${labels.get(value)} = ${value}`).join(', ')})`
}

// Other families take values (e.g. enum labels, time zones or JSON paths).
const CONTAINERS = new Set([
  'Array', 'Map', 'Nullable', 'LowCardinality', 'Variant', 'Tuple', 'Nested', 'AggregateFunction', 'SimpleAggregateFunction',
])
