import fixture from './type-change-defaults.json'

interface TypeChange {
  label: string
  /** Every kind once in place of `KIND`. */
  kinds?: string[]
  before: string[]
  after: string[]
  /** The commands of each ALTER. */
  plan: string[]
  /** What each write puts in the first column, `'42'` by default. */
  value?: string
  /** The distinct rows, without `id` and the first column, when a row is written before and after each statement. */
  rows?: string[]
  aliasRows?: string[]
}

export const typeChanges = (fixture.cases as TypeChange[]).flatMap(({ kinds = [''], label, before, after, plan, rows, aliasRows, value }) =>
  kinds.map((kind) => {
    const of = (lines: string[]) => lines.map((line) => line.replaceAll('KIND', kind))
    return { label: `${label} ${kind}`.trim(), before: of(before), after: of(after), plan: of(plan), rows: kind === 'ALIAS' ? (aliasRows ?? rows) : rows, value }
  })
)

export const otherReaders: Array<{ label: string; table?: object; view?: string }> = fixture.readers

/** `x UInt64 DEFAULT a + 1` as a column. */
export function columnOf(ddl: string) {
  const [, name = '', type = '', kind, expression, codec] =
    /^(\S+) (.+?)(?: (DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL)(?: (.+?))?)?(?: CODEC\((\w+)\))?$/.exec(ddl) ?? []
  return {
    name,
    type,
    ...(kind === undefined ? {} : { defaultKind: kind as 'DEFAULT' }),
    ...(expression === undefined ? {} : { default: { expression } }),
    ...(codec === undefined ? {} : { codec: { kind: codec as 'LZ4' } }),
  }
}
