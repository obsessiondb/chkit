import { Effect, FiberHandle, Schema } from 'effect'

import { type Connection, query, WorkbenchRequestError } from './client.js'

const isTables = Schema.is(Schema.Array(Schema.Tuple([Schema.String, Schema.String])))
const isColumns = Schema.is(Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.String])))
const tablesSql =
  'SELECT name, engine FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 500'
const columnsSql =
  'SELECT table, name, type FROM system.columns WHERE database = currentDatabase() ORDER BY table, position LIMIT 5000'

export interface Column {
  name: string
  type: string
}

interface CatalogView {
  tables: (names: Map<string, string>) => void
  columns: (columns: Map<string, Column[]>) => void
  status: (message: string, loading: boolean) => void
}

// Connecting and switching require a validated catalog before changing targets.
// Completions are optional: failure must leave tables usable.
export function readTables(connection: Connection) {
  return query(connection, tablesSql).pipe(
    Effect.flatMap(({ data }) => (isTables(data) ? Effect.succeed(new Map(data)) : invalidCatalog('table')))
  )
}

// One fiber owns both stages. A new refresh interrupts the old HTTP request
// and its continuation, including a column request from a previous database.
export function setupCatalog(view: CatalogView) {
  return Effect.gen(function* () {
    const replace = yield* FiberHandle.makeRuntime<never, never>()
    function populate(connection: Connection, names: Map<string, string>) {
      return Effect.gen(function* () {
        view.tables(names)
        if (!names.size) {
          view.status('', false)
          return
        }
        view.status('Loading column suggestions…', true)
        const result = yield* readColumns(connection).pipe(Effect.result)
        if (result._tag === 'Failure') {
          view.status('Column suggestions unavailable. Refresh to retry.', false)
          return
        }
        view.columns(result.success.columns)
        view.status(result.success.limited ? 'Suggestions limited to 5,000 columns.' : '', false)
      })
    }
    return {
      stop: () => replace(Effect.void),
      populate: (connection: Connection, names: Map<string, string>) => replace(populate(connection, names)),
      refresh(connection: Connection) {
        replace(
          Effect.gen(function* () {
            view.status('Refreshing tables…', true)
            const result = yield* readTables(connection).pipe(Effect.result)
            if (result._tag === 'Failure') {
              view.status(`Refresh failed. Showing previous tables. ${result.failure.message}`, false)
              return
            }
            yield* populate(connection, result.success)
          })
        )
      },
    }
  })
}

export function readColumns(connection: Connection) {
  return Effect.gen(function* () {
    const { data } = yield* query(connection, columnsSql)
    if (!isColumns(data)) return yield* invalidCatalog('column')
    const columns = new Map<string, Column[]>()
    for (const [table, name, type] of data) {
      const fields = columns.get(table) ?? []
      fields.push({ name, type })
      columns.set(table, fields)
    }
    return { columns, limited: data.length === 5000 }
  })
}

function invalidCatalog(kind: string) {
  return Effect.fail(
    new WorkbenchRequestError({ reason: 'InvalidResult', message: `Unexpected ${kind} catalog format.` })
  )
}
