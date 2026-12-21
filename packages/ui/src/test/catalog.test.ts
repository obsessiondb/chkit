import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { readColumns, readTables } from '../catalog.js'
import { BrowserTransport } from '../client.js'

const connection = { endpoint: new URL('https://example.test/'), database: 'db', user: 'test', password: '' }

test('a malformed catalog cannot commit an invalid selection or create made-up column suggestions', async () => {
  const tables = await Effect.runPromise(
    readTables(connection).pipe(
      Effect.provideService(BrowserTransport, catalogResponse(['name'], [[null]])),
      Effect.flip
    )
  )
  expect(tables.reason).toBe('InvalidResult')
  const columns = await Effect.runPromise(
    readColumns(connection).pipe(
      Effect.provideService(
        BrowserTransport,
        catalogResponse(['table', 'name', 'type'], [['events', 'id', 1]])
      ),
      Effect.flip
    )
  )
  expect(columns.reason).toBe('InvalidResult')
})

test('the explorer keeps table engines and dotted table names distinct', async () => {
  const rows: [string, string][] = [
    ['events.daily', 'MaterializedView'],
    ['events', 'Distributed'],
  ]
  const tables = await Effect.runPromise(
    readTables(connection).pipe(
      Effect.provideService(BrowserTransport, catalogResponse(['name', 'engine'], rows))
    )
  )
  expect([...tables]).toEqual(rows)
})

test('completions preserve dotted names, ClickHouse types and server column order', async () => {
  const rows = [
    ['events.daily', 'a.b', 'Nullable(UInt64)'],
    ['events.daily', 'amount', 'Decimal(38, 18)'],
    ['events', 'name', 'String'],
  ]
  const { columns, limited } = await Effect.runPromise(
    readColumns(connection).pipe(
      Effect.provideService(BrowserTransport, catalogResponse(['table', 'name', 'type'], rows))
    )
  )
  expect(columns.get('events.daily')).toEqual([
    { name: 'a.b', type: 'Nullable(UInt64)' },
    { name: 'amount', type: 'Decimal(38, 18)' },
  ])
  expect(columns.get('events')).toEqual([{ name: 'name', type: 'String' }])
  expect(limited).toBe(false)
})

function catalogResponse(names: string[], data: unknown[][]) {
  return async () => Response.json({ meta: names.map((name) => ({ name })), data, rows: data.length })
}
