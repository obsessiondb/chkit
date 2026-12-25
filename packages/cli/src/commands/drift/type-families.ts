import type { ClickHouseExecutor, IntrospectedTable } from '@chkit/clickhouse'
import { isTrivia, splitTopLevelComma, tokenizeSQL } from '@chkit/core'
import {
  aggregateFunctionNames, type AggregateVersions, parseEnum, parseTypeInteger, pinAggregateVersions,
} from '@chkit/core/internal/type-arguments'

interface TypeFamily {
  name: string
  alias_to: string
  case_insensitive: number
  state_versions: AggregateVersions
}

export async function loadTypeResolver(db: ClickHouseExecutor, tables: Pick<IntrospectedTable, 'columns'>[]) {
  // Older servers reject the entire query if it mentions groupConcatState.
  // Only stored, parameterized groupConcat states can need this probe.
  const probeGroupConcat = tables.some(({ columns }) => columns.some(({ type }) => {
    if (!type.includes('AggregateFunction')) return false
    return tokenizeSQL(type).some(({ text, end }) =>
      type[end] === '(' && aggregateFunctionNames(text).canonical.startsWith('groupConcat'))
  }))
  const families = await db.query<TypeFamily>(`SELECT name, alias_to, case_insensitive,
    (SELECT map(
      'uniq', startsWith(toTypeName(uniqState(toUInt64(1))), 'AggregateFunction(1,'),
      'quantile', startsWith(toTypeName(quantileDeterministicState(1, 1)), 'AggregateFunction(1,'),
      'groupConcat', ${probeGroupConcat ? "startsWith(toTypeName(groupConcatState(';')('x')), 'AggregateFunction(1,')" : '0'},
      'mappedArrays', startsWith(toTypeName(sumMapState([1], [1])), 'AggregateFunction(1,')
    ) FROM system.one) AS state_versions
    FROM system.data_type_families`)
  if (!families.length) throw new Error('Empty type family registry')
  const exact = new Map<string, string>()
  const insensitive = new Map<string, string>()
  for (const { name, alias_to, case_insensitive } of families) {
    const canonical = alias_to || name
    exact.set(name, canonical)
    if (case_insensitive) insensitive.set(name.toLowerCase(), canonical)
  }

  const maxPrecision = exact.has('Decimal512') ? 153n : 76n

  function resolve(type: string, named = false): string {
    const tokens = tokenizeSQL(type).filter((token) => !isTrivia(token))
    const [field, next] = tokens
    if (named && field && next?.kind === 'identifier') {
      return `${field.text} ${resolve(type.slice(next.start))}`
    }
    const open = tokens.find((token) => token.text === '(')
    const name = type.slice(0, open?.start).trim().replace(/\s+/g, ' ')
    // ClickHouse discards display widths but keeps the sign in INT(11) UNSIGNED.
    const numeric = open && /^\(\s*\d+\s*(?:,\s*\d+\s*)?\)(?:\s+(UNSIGNED|SIGNED))?$/i.exec(type.slice(open.start))
    const sign = numeric?.[1]
    const key = sign ? `${name} ${sign}` : name
    const family = exact.get(key) ?? insensitive.get(key.toLowerCase())
    if (!family) return type
    if (family === 'Decimal' && !open) return 'Decimal(10, 0)'
    const fixedPrecision = DECIMAL_PRECISION.get(family)
    const decimal = family === 'Decimal' || fixedPrecision !== undefined
    if (open && type.endsWith(')') && (decimal || family === 'Enum' || family === 'Enum8' || family === 'Enum16')) {
      const entries = splitTopLevelComma(type.slice(open.end, -1))
      // ClickHouse permits a trailing comma. The splitter also drops invalid empty arguments.
      const commas = tokens.filter((token) => token.text === ',').length
      if (commas && entries.length !== (tokens.at(-2)?.text === ',' ? commas : commas + 1)) return type
      return (decimal ? storedDecimal(entries, fixedPrecision, maxPrecision) : storedEnum(family, entries)) ?? type
    }
    if (!open || (numeric && /^(String|U?Int\d+|B?Float\d+)$/.test(family))) return family
    if (!type.endsWith(')') || !CONTAINERS.has(family)) return family + type.slice(open.start)

    const args = splitTopLevelComma(type.slice(open.end, -1))
    const aggregate = family === 'AggregateFunction' || family === 'SimpleAggregateFunction'
    // Only a zero version disappears. The function itself is never a type alias.
    const version = family === 'AggregateFunction' && args[0] && /^\d+$/.test(args[0])
      ? args.shift()?.replace(/^0+/, '')
      : undefined
    const namedFields = family === 'Tuple' || family === 'Nested'
    const resolved = args.map((arg, i) => {
      if (aggregate && i === 0) return aggregateFunctionNames(arg).stored.replace(/\(\s*\)$/, '')
      return resolve(arg, namedFields)
    })
    if (version) resolved.unshift(version)
    return `${family}(${resolved.join(', ')})`
  }
  const versions = families[0]?.state_versions
  return (type: string) => resolve(versions ? pinAggregateVersions(type, versions) : type)
}

const DECIMAL_PRECISION = new Map([
  ['Decimal32', 9n], ['Decimal64', 18n], ['Decimal128', 38n], ['Decimal256', 76n], ['Decimal512', 153n],
])

function storedDecimal(entries: string[], fixedPrecision: bigint | undefined, maxPrecision: bigint): string | undefined {
  if (fixedPrecision ? entries.length !== 1 : entries.length > 2) return undefined
  const precision = fixedPrecision ?? parseTypeInteger(entries[0] ?? '10')
  if (precision === undefined || precision < 1n || precision > maxPrecision) return undefined
  const scale = parseTypeInteger(entries[fixedPrecision ? 0 : 1] ?? '0')
  if (scale === undefined || scale < 0n || scale > precision) return undefined
  return `Decimal(${precision}, ${scale})`
}

function storedEnum(family: string, entries: string[]): string | undefined {
  const parsed = parseEnum(entries)
  if (!parsed) return undefined
  const { members, width } = parsed
  if (family === 'Enum8' && width !== 1) return undefined
  // Only the first label may differ in whether it supplies a value.
  if (members.some((member, i) => i > 1 && member.implicit !== members[1]?.implicit)) return undefined
  const labels = new Set<string>()
  const values = new Set<bigint>()
  for (const { label, value } of members) {
    if (value < -32768n || value > 32767n || labels.has(label) || values.has(value)) return undefined
    labels.add(label)
    values.add(value)
  }
  const stored = family === 'Enum' ? `Enum${width * 8}` : family
  members.sort((a, b) => Number(a.value - b.value))
  return `${stored}(${members.map(({ label, value }) => `${label} = ${value}`).join(', ')})`
}

// Other families take values (e.g. enum labels, time zones or JSON paths).
const CONTAINERS = new Set([
  'Array', 'Map', 'Nullable', 'LowCardinality', 'Variant', 'Tuple', 'Nested', 'AggregateFunction', 'SimpleAggregateFunction',
])
