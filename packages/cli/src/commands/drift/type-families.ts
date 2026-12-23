import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { isTrivia, splitTopLevelComma, tokenizeSQL } from '@chkit/core'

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
    const family = exact.get(name) ?? insensitive.get(name.toLowerCase())
    if (!family) return type
    if (!open) return family
    if (!type.endsWith(')') || !CONTAINERS.has(family)) return family + type.slice(open.start)

    const args = splitTopLevelComma(type.slice(open.end, -1)).map((arg, index) => {
      if (index === 0 && (family === 'AggregateFunction' || family === 'SimpleAggregateFunction')) return arg
      return resolve(arg, family === 'Tuple' || family === 'Nested')
    })
    return `${family}(${args.join(', ')})`
  }
  return resolve
}

// Other families take values (e.g. enum labels, time zones or JSON paths).
const CONTAINERS = new Set([
  'Array', 'Map', 'Nullable', 'LowCardinality', 'Variant', 'Tuple', 'Nested', 'AggregateFunction', 'SimpleAggregateFunction',
])
