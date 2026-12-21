import { Effect, FiberHandle, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Query, UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'
import { type Connection, query } from './client.js'

const Message = UiSchema.TaggedEnum({
  Retried: {},
  Filtered: { text: Schema.String },
  Chose: { name: Schema.String },
})
const DatabaseNames = Schema.Array(Schema.Tuple([Schema.String]))

class ListDatabases extends Query.Service<ListDatabases>()('@chkit/ui/ListDatabases', {
  args: { attempt: Schema.Int },
  success: DatabaseNames,
  error: Schema.String,
  staleTime: Infinity,
  idleTimeToLive: 0,
}) {}

export const DatabasePicker = Html.component({
  name: 'DatabasePicker',
  props: Schema.Struct({ current: Schema.String, locked: Schema.Boolean }),
  model: Schema.Struct({ filter: Schema.String, attempt: Schema.Int }),
  message: Message,
  events: Schema.String,
  queries: { databases: { query: ListDatabases, args: ({ model }) => ({ attempt: model.attempt }) } },
}).make({
  init: () => ({ filter: '', attempt: 0 }),
  update: {
    Retried: ($) => $.evolve({ attempt: (n) => n + 1 }),
    Filtered: ($, { text }) => $.evolve({ filter: text }),
    Chose: ($, { name }) => $.emit(name),
  },
  view: (h, model) =>
    AsyncResult.match(h.queries.databases, {
      onInitial: () => h.p.attr('role', 'status').attr('aria-busy', 'true').children('Loading databases…'),
      onFailure: () =>
        h.div(
          h.p
            .attr('role', 'status')
            .children('Database list unavailable. Retry or reconnect with a database name.'),
          h.button.disabled(h.props.locked).on('click', Message.Retried()).children('Retry')
        ),
      onSuccess: ({ value }) => {
        if (!value.length) return h.p.attr('role', 'status').children('No visible databases.')
        const term = model.filter.trim().toLowerCase()
        const matches = value.filter(([name]) => name.toLowerCase().includes(term))
        return h.div.class('database-list').children(
          h.input
            .attrs({ type: 'search', 'aria-label': 'Filter databases', placeholder: 'Filter databases' })
            .value(model.filter)
            .on('input', ({ value }) => Message.Filtered({ text: value })),
          value.length === 500 && h.small('Showing first 500 databases.'),
          !matches.length && h.p.attr('role', 'status').children('No matching databases.'),
          matches.map(([name]) =>
            h.button
              .key(name)
              .attr('aria-label', name)
              .disabled(h.props.locked || name === h.props.current)
              .attr('aria-current', name === h.props.current ? 'true' : 'false')
              .on('click', Message.Chose({ name }))
              .children(name)
          )
        )
      },
    }),
})

// Each opening has its own cache and fetch lifetime. Only the service closes
// over credentials. Query keys, messages and the UI model never contain them.
export function setupPicker(
  picker: HTMLDetailsElement,
  container: HTMLElement,
  current: () => Connection | undefined,
  choose: (candidate: Connection) => void
) {
  return Effect.gen(function* () {
    const replace = yield* FiberHandle.makeRuntime<never>()
    let locked = false
    let update: (() => void) | undefined
    function close() {
      update = undefined
      replace(Effect.void)
    }
    picker.ontoggle = () => {
      close()
      const connection = current()
      if (!picker.open || !connection) return
      const layer = ListDatabases.toLayer(() =>
        query(connection, 'SELECT name FROM system.databases ORDER BY name LIMIT 500').pipe(
          Effect.mapError((error) => error.message),
          Effect.flatMap(({ data }) =>
            Schema.is(DatabaseNames)(data) ? Effect.succeed(data) : Effect.fail('Invalid database list.')
          )
        )
      )
      const props = () => ({ current: connection.database, locked })
      replace(
        BrowserHost.mountEffect(DatabasePicker, props(), container, {
          head: false,
          onEmit: (name) => {
            if (picker.open && !locked && connection === current() && name !== connection.database)
              choose({ ...connection, database: name })
          },
        }).pipe(
          Effect.tap((root) =>
            Effect.sync(() => {
              update = () => root.setProps(props())
            })
          ),
          Effect.andThen(Effect.never),
          Effect.provide(layer),
          Effect.scoped
        )
      )
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        picker.ontoggle = null
      })
    )
    return {
      setBusy(value: boolean) {
        locked = value
        update?.()
      },
      reset() {
        picker.open = false
        close()
      },
    }
  })
}
