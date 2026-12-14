import { rawTable, timestampWindow, type TimestampRange } from '@chkit/plugin-sync'
import { Schema } from 'effect'

export const Issue = Schema.StructWithRest(
  Schema.Struct({ id: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
export const IssuePage = Schema.Struct({
  items: Schema.Array(Issue),
  next: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export const issues = {
  id: 'issues',
  destination: rawTable({ database: 'demo', name: 'issues' }),
  incremental: timestampWindow({ start: new Date('2026-01-01T00:00:00Z') }),
  batchSize: 2,
}

export function issueUrl({ from, to }: TimestampRange, cursor?: string) {
  const url = new URL('https://fixture.invalid/issues')
  if (cursor !== undefined) url.searchParams.set('cursor', cursor)
  url.searchParams.set('from', from.toISOString())
  url.searchParams.set('to', to.toISOString())
  return url
}
