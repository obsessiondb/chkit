/// <reference lib="dom" />
import { Effect } from 'effect'
import {
  Clock,
  Code,
  Cog,
  Database,
  Eye,
  HardDrive,
  type IconNode,
  Layers,
  List,
  LoaderCircle,
  Pencil,
  RotateCw,
  Table2,
  Terminal,
  WandSparkles,
  Workflow,
  createElement,
} from 'lucide'
import { type Connection, type Result, query, quoteIdentifier, request, valueText } from './client.js'

export type ObjectTarget =
  | { kind: 'table'; name: string }
  | { kind: 'edit'; name: string; column?: ExistingColumn }
  | { kind: 'createTable' }
  | { kind: 'createDatabase' }

export interface ObjectActions {
  current: () => Connection | undefined
  openSql: (sql: string) => boolean
  insert: (sql: string) => void
  openObject: (target: ObjectTarget) => void
  apply: (connection: Connection, sql: string) => Promise<void>
}

export interface ExistingColumn {
  name: string
  type: string
  comment: string
}

interface ObjectPane {
  element: HTMLElement
  readonly dirty?: boolean
  release(): void
  setBusy(value: boolean): void
}

export function createObjectPane(target: ObjectTarget, actions: ObjectActions): ObjectPane {
  const c = actions.current()
  const pane = element('section', '', 'object-pane')
  pane.id = target.kind === 'table' ? 'table-details' : 'schema-pane'
  if (!c) {
    pane.append(element('p', 'Connect to ClickHouse to open this tab.', 'muted'))
    return { element: pane, release() {}, setBusy() {} }
  }
  return target.kind === 'table'
    ? tablePane(pane, c, target.name, actions)
    : schemaBuilder(pane, c, target, actions)
}

function icon(shape: IconNode, size = 16) {
  return createElement(shape, { width: size, height: size, 'aria-hidden': 'true' })
}

function iconButton(shape: IconNode, text: string, action: () => void, label = text) {
  const control = button(text, action, 'quiet')
  control.prepend(icon(shape))
  control.setAttribute('aria-label', label)
  return control
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

function button(text: string, action: () => void, className = '') {
  const control = element('button', text, className)
  control.type = 'button'
  control.onclick = action
  return control
}

function label(title: string, control: HTMLElement) {
  const field = element('label', title)
  field.append(control)
  return field
}

function input(id: string, required = false) {
  const control = element('input')
  control.id = id
  control.required = required
  control.maxLength = 128
  return control
}

function select(id: string, choices: string[] | Record<string, string>) {
  const control = element('select')
  control.id = id
  if (Array.isArray(choices)) {
    for (const name of choices) control.add(new Option(name, name))
  } else {
    for (const [value, name] of Object.entries(choices)) control.add(new Option(name, value))
  }
  return control
}

function grid(id: string, headings: string[], rows: (Node | string)[][]) {
  const table = element('table')
  table.id = id
  const head = table.createTHead().insertRow()
  for (const heading of headings) {
    const cell = element('th', heading)
    cell.scope = 'col'
    head.append(cell)
  }
  const body = table.createTBody()
  for (const row of rows) {
    const cells = body.insertRow()
    for (const value of row) cells.insertCell().append(value)
  }
  const wrapper = element('div', '', 'scroll')
  wrapper.append(table)
  return wrapper
}

function qualified(c: Connection, table: string) {
  return `${quoteIdentifier(c.database)}.${quoteIdentifier(table)}`
}

function literal(text: string) {
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

const pageSize = 50
const operators = {
  contains: 'contains',
  equals: 'equals',
  starts: 'starts with',
  empty: 'is null',
  present: 'is not null',
  gt: 'greater than',
  lt: 'less than',
}

export interface PreviewOptions {
  column: string
  comparison: string
  value: string
  sort: string
  descending: boolean
  offset: number
}

export function previewSql(c: Connection, table: string, options: PreviewOptions, probe = false) {
  const { column, comparison, value, sort, descending, offset } = options
  let sql = `SELECT * FROM ${qualified(c, table)}`
  if (column) {
    const name = quoteIdentifier(column)
    const text = literal(value)
    sql += '\nWHERE '
    switch (comparison) {
      case 'contains':
        sql += `positionCaseInsensitiveUTF8(toString(${name}), ${text}) > 0`
        break
      case 'starts':
        sql += `startsWith(toString(${name}), ${text})`
        break
      case 'equals':
        sql += `toString(${name}) = ${text}`
        break
      case 'empty':
        sql += `${name} IS NULL`
        break
      case 'present':
        sql += `${name} IS NOT NULL`
        break
      case 'gt':
      case 'lt':
        if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error('Enter a number to compare with this column.')
        sql += `${name} ${comparison === 'gt' ? '>' : '<'} ${value}`
        break
      default:
        throw new Error('Choose a filter operator.')
    }
  }
  if (sort) sql += `\nORDER BY ${quoteIdentifier(sort)} ${descending ? 'DESC' : 'ASC'}`
  // Fetch one extra row to enable Next without counting the entire table.
  return `${sql}\nLIMIT ${probe ? pageSize + 1 : pageSize}${offset ? ` OFFSET ${offset}` : ''}`
}

function preview(c: Connection, name: string, panel: HTMLElement, openSql: (sql: string) => void) {
  const filters = element('form', '', 'toolbar')
  filters.autocomplete = 'off'
  const column = select('preview-column', { '': 'All rows' })
  const comparison = select('preview-operator', operators)
  const value = input('preview-value')
  const sort = select('preview-sort', { '': 'Unsorted' })
  const direction = select('preview-direction', ['ASC', 'DESC'])
  const run = element('button', 'Apply filters')
  filters.append(
    label('Filter', column),
    label('Condition', comparison),
    label('Value', value),
    label('Order by', sort),
    label('Direction', direction),
    run
  )
  const data = element('div')
  const code = element('pre')
  const details = element('details')
  details.append(element('summary', 'Preview SQL'), code)
  const controls = element('div', '', 'toolbar')
  const range = element('span', '', 'muted')
  const unsaved = element('small', 'Apply filters to update the rows and SQL.', 'muted')
  const previous = button('Previous', () => move(-pageSize))
  const next = button('Next', () => move(pageSize))
  const editor = button('Open SQL', () => openSql(code.textContent ?? ''))
  controls.append(previous, next, range, editor, unsaved)
  controls.hidden = details.hidden = true
  const hint = element(
    'small',
    'Choose a unique sort key for consistent paging. Text comparisons use the displayed string.',
    'muted'
  )
  panel.append(filters, hint, controls, data, details)

  let shown: PreviewOptions | undefined
  let more = false
  let busy = false
  function sync() {
    const changed = shown && JSON.stringify({ ...shown, offset: 0 }) !== JSON.stringify(options())
    unsaved.hidden = !changed
    column.disabled = sort.disabled = run.disabled = busy || !shown
    comparison.disabled = column.disabled || !column.value
    value.disabled = comparison.disabled || ['empty', 'present'].includes(comparison.value)
    direction.disabled = sort.disabled || !sort.value
    previous.disabled = busy || !!changed || !shown?.offset
    next.disabled = busy || !!changed || !more
    editor.disabled = busy || !!changed || !shown
  }

  filters.oninput = filters.onchange = sync
  function options(): PreviewOptions {
    return {
      column: column.value,
      comparison: comparison.value,
      value: value.value,
      sort: sort.value,
      descending: direction.value === 'DESC',
      offset: 0,
    }
  }

  let pending = options()
  let refresh: () => void = () => {}
  function move(delta: number) {
    if (!shown || busy) return
    pending = { ...shown, offset: shown.offset + delta }
    refresh()
  }
  filters.onsubmit = (event) => {
    event.preventDefault()
    if (busy) return
    pending = options()
    refresh()
  }
  function updateColumns(control: HTMLSelectElement, result: Result) {
    const selected = control.value
    control.options.length = 1
    for (const col of result.meta) control.add(new Option(col.name, col.name))
    control.value = selected
    if (control.selectedIndex === -1) control.selectedIndex = 0
  }

  return async (signal: AbortSignal, retry: () => void) => {
    refresh = retry
    busy = true
    sync()
    try {
      const result = await Effect.runPromise(query(c, previewSql(c, name, pending, true)), { signal })
      if (signal.aborted) return
      if (result.meta.length > 500)
        throw new Error('Preview supports up to 500 columns. Select fewer columns in the editor.')
      shown = pending
      more = result.data.length > pageSize
      const rows = result.data.slice(0, pageSize)
      controls.hidden = details.hidden = false
      range.textContent = rows.length ? `Rows ${shown.offset + 1}–${shown.offset + rows.length}` : '0 rows'
      code.textContent = previewSql(c, name, shown)
      updateColumns(column, result)
      updateColumns(sort, result)
      data.replaceChildren(
        grid(
          'preview-grid',
          result.meta.map((col) => col.name),
          rows.map((row) =>
            row.map((cell) => (cell == null ? element('span', 'NULL', 'muted') : valueText(cell)))
          )
        )
      )
      if (!rows.length)
        data.append(element('p', shown.column ? 'No matching rows.' : 'No preview data.', 'muted'))
    } finally {
      if (!signal.aborted) {
        busy = false
        sync()
      }
    }
  }
}

const summaryQuery = `SELECT engine AS Engine, total_rows AS Rows, formatReadableSize(total_bytes) AS Disk,
  formatReadableSize(total_bytes_uncompressed) AS Uncompressed, metadata_modification_time AS Modified,
  partition_key AS Partition, sorting_key AS Sorting, primary_key AS PrimaryKey, sampling_key AS Sampling,
  comment AS Comment
FROM system.tables WHERE database = currentDatabase() AND name = {table:String} LIMIT 1`

const columnsQuery = `SELECT name, type, default_kind, default_expression, comment
FROM system.columns WHERE database = currentDatabase() AND table = {table:String} ORDER BY position LIMIT 501`

// ClickHouse exposes parallel arrays for objects that receive inserted data. Expand
// pairs on the server so dots, quotes and cross-database references stay intact.
const lineageQuery = `SELECT source_db, source_name, dependent_db, dependent_name, relation
FROM (
  SELECT database AS source_db, name AS source_name, dependent_db, dependent_name, 'Insert' AS relation
  FROM system.tables
  ARRAY JOIN dependencies_database AS dependent_db, dependencies_table AS dependent_name
  UNION ALL
  SELECT source_db, source_name, database AS dependent_db, name AS dependent_name, 'Load' AS relation
  FROM system.tables
  ARRAY JOIN loading_dependencies_database AS source_db, loading_dependencies_table AS source_name
)
WHERE (source_db = currentDatabase() AND source_name = {table:String})
   OR (dependent_db = currentDatabase() AND dependent_name = {table:String})
ORDER BY source_db, source_name, dependent_db, dependent_name LIMIT 501`

function showLineage(result: Result, c: Connection, showTable: (name: string) => void) {
  const section = element('div')
  section.append(
    element(
      'p',
      'Direct dependencies visible in system.tables. Insert shows data recipients. Load shows startup order, which can include a view’s destination. Other SQL references may exist.',
      'muted'
    )
  )
  function reference(db: unknown, name: unknown) {
    const title = `${db}.${name}`
    return db === c.database ? button(title, () => showTable(String(name))) : title
  }
  if (!result.data.length) section.append(element('p', 'No visible dependencies.'))
  else
    section.append(
      grid(
        'lineage',
        ['Source', 'Dependent', 'Relationship'],
        result.data
          .slice(0, 500)
          .map(([db, table, outputDb, output, kind]) => [
            reference(db, table),
            reference(outputDb, output),
            String(kind),
          ])
      )
    )
  if (result.data.length > 500) section.append(element('p', 'Showing the first 500 dependencies.'))
  return section
}

const views = [
  ['Summary', List],
  ['Preview', Eye],
  ['Definition', Code],
  ['Lineage', Workflow],
] as const
type View = (typeof views)[number][0]

function tablePane(detail: HTMLElement, c: Connection, name: string, actions: ObjectActions): ObjectPane {
  let controller: AbortController | undefined
  let released = false
  let view: View = 'Summary'
  const valid = () => !released && actions.current() === c
  const header = element('header', '', 'object-header toolbar')
  const title = element('h2', name)
  title.id = 'table-title'
  title.title = `${c.database}.${name}`
  detail.setAttribute('aria-labelledby', title.id)
  const status = element('output', '', 'object-status')
  status.setAttribute('aria-live', 'polite')
  const toolbar = element('div', '', 'object-tabs')
  toolbar.setAttribute('role', 'group')
  toolbar.setAttribute('aria-label', 'Table information tabs')
  const panel = element('div', '', 'object-content stack')
  const refresh = iconButton(RotateCw, 'Refresh', reload)
  header.append(
    icon(Table2, 20),
    title,
    iconButton(Terminal, 'Query', () => open(`SELECT * FROM ${qualified(c, name)} LIMIT 100`), 'Query table'),
    iconButton(Pencil, 'Edit', () => edit(), 'Edit table'),
    refresh
  )
  detail.append(header, toolbar, status, panel)

  function open(sql: string) {
    if (valid() && !actions.openSql(sql)) {
      status.className = 'object-status error'
      status.textContent = 'Could not open SQL. Close a query tab and try again.'
    }
  }

  function edit(column?: ExistingColumn) {
    if (valid()) actions.openObject({ kind: 'edit', name, column })
  }

  async function summary(signal: AbortSignal) {
    const options = { param_table: name, max_execution_time: '5' }
    const [overview, fields] = await Promise.allSettled([
      Effect.runPromise(query(c, summaryQuery, undefined, options), { signal }),
      Effect.runPromise(query(c, columnsQuery, undefined, options), { signal }),
    ])
    if (signal.aborted) return
    const section = element('div', '', 'stack')
    if (overview.status === 'fulfilled') showMetadata(section, overview.value)
    else section.append(element('p', `Summary unavailable. ${overview.reason}`, 'error'))
    if (fields.status === 'fulfilled') {
      const rows = fields.value.data
      const count =
        rows.length > 500 ? 'First 500 columns' : `${rows.length} ${rows.length === 1 ? 'column' : 'columns'}`
      section.append(element('h3', `Schema (${count})`))
      if (rows.length) {
        const body = rows.slice(0, 500).map(([field, type, kind, value, comment]) => {
          const add = button(
            String(field),
            () => {
              if (valid()) actions.insert(quoteIdentifier(String(field)))
            },
            'quiet'
          )
          add.title = 'Insert quoted name in editor'
          const change = iconButton(
            Pencil,
            'Edit',
            () => {
              edit({ name: String(field), type: String(type), comment: String(comment ?? '') })
            },
            `Edit column ${field}`
          )
          return [
            add,
            element('code', String(type)),
            [kind, value].filter(Boolean).join(' '),
            String(comment ?? ''),
            change,
          ]
        })
        section.append(
          element('small', 'Select a column name to insert it in the current query.', 'muted'),
          grid('columns', ['Column', 'Type', 'Default', 'Comment', 'Action'], body)
        )
      } else section.append(element('p', 'No visible columns.'))
    } else section.append(element('p', `Columns unavailable. ${fields.reason}`, 'error'))
    panel.replaceChildren(section)
  }

  async function definition(signal: AbortSignal) {
    const sql = await Effect.runPromise(
      request(c, 'SHOW CREATE TABLE {table:Identifier} FORMAT TSVRaw', {
        param_table: name,
        max_execution_time: '5',
      }),
      { signal }
    )
    if (signal.aborted) return
    const code = element('pre', sql.trim() || 'No definition returned.')
    code.id = 'definition'
    panel.replaceChildren(code)
    if (sql.trim()) panel.prepend(button('Open definition in editor', () => open(sql)))
  }

  async function lineage(signal: AbortSignal) {
    const result = await Effect.runPromise(
      query(c, lineageQuery, undefined, { param_table: name, max_execution_time: '5' }),
      { signal }
    )
    if (!signal.aborted)
      panel.replaceChildren(
        showLineage(result, c, (table) => {
          if (valid()) actions.openObject({ kind: 'table', name: table })
        })
      )
  }

  // Keep the preview filters, paging and SQL together when looking at another sub-tab.
  const previewPanel = element('div', '', 'stack')
  const loaders = {
    Summary: summary,
    Preview: preview(c, name, previewPanel, open),
    Definition: definition,
    Lineage: lineage,
  }
  function reload() {
    void load()
  }

  async function load() {
    if (!valid()) return
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    refresh.disabled = true
    status.setAttribute('aria-busy', 'true')
    status.className = 'object-status muted'
    status.replaceChildren(icon(LoaderCircle), `Loading ${view.toLowerCase()}…`)
    try {
      await loaders[view](signal, reload)
      if (!signal.aborted) status.replaceChildren()
    } catch (error) {
      if (signal.aborted) return
      status.className = 'object-status error'
      status.replaceChildren(`${view} unavailable. ${String(error)}`, button('Retry', reload))
    } finally {
      if (!signal.aborted) {
        status.removeAttribute('aria-busy')
        refresh.disabled = false
      }
    }
  }

  const controls = views.map(([choice, shape], index) => {
    const tab = iconButton(shape, choice, () => {
      if (view === choice) return
      view = choice
      toolbar.querySelectorAll('button').forEach((control) => {
        control.setAttribute('aria-pressed', String(control === tab))
      })
      panel.replaceChildren()
      if (choice === 'Preview') panel.append(previewPanel)
      reload()
    })
    tab.setAttribute('aria-pressed', String(choice === view))
    tab.onkeydown = (event) => {
      const positions: Record<string, number> = {
        ArrowLeft: (index + views.length - 1) % views.length,
        ArrowRight: (index + 1) % views.length,
        Home: 0,
        End: views.length - 1,
      }
      const position = positions[event.key]
      if (position === undefined) return
      event.preventDefault()
      controls[position]?.focus()
      controls[position]?.click()
    }
    return tab
  })
  toolbar.append(...controls)
  reload()
  return {
    element: detail,
    release() {
      released = true
      controller?.abort()
      detail.replaceChildren()
    },
    setBusy() {},
  }
}

function showMetadata(section: HTMLElement, result: Result) {
  const row = result.data[0]
  if (!row) {
    section.append(element('p', 'Table metadata is unavailable.'))
    return
  }
  const values = new Map(result.meta.map(({ name }, i) => [name, row[i]]))
  const metrics = element('div', '', 'object-metrics')
  function metric(key: string, title: string, shape: IconNode) {
    const card = element('div')
    const copy = element('div')
    copy.append(element('small', title), element('strong', String(values.get(key) ?? 'Unknown')))
    if (key === 'Disk' && values.get('Uncompressed')) {
      copy.append(element('small', `${values.get('Uncompressed')} uncompressed`))
    }
    card.append(icon(shape, 20), copy)
    metrics.append(card)
  }
  metric('Rows', 'Total rows', Layers)
  metric('Disk', 'Total size', HardDrive)
  metric('Engine', 'Engine', Cog)
  metric('Modified', 'Last modified', Clock)
  section.append(metrics)
  const properties = element('div', '', 'object-properties')
  for (const [key, title] of [
    ['Partition', 'Partition key'],
    ['Sorting', 'Sorting key'],
    ['PrimaryKey', 'Primary key'],
    ['Sampling', 'Sampling key'],
    ['Comment', 'Comment'],
  ] as const) {
    const value = values.get(key)
    if (!value) continue
    const property = element('div')
    property.append(element('small', title), element('code', String(value)))
    properties.append(property)
  }
  if (properties.childElementCount) section.append(properties)
}

const actions = {
  create: 'Create table',
  database: 'Create database',
  add: 'Add column',
  rename: 'Rename column',
  modify: 'Change column type',
  comment: 'Comment on column',
  'drop-column': 'Drop column',
  'drop-table': 'Drop table',
}
const engines = [
  'MergeTree',
  'ReplacingMergeTree',
  'SummingMergeTree',
  'AggregatingMergeTree',
  'Log',
  'TinyLog',
  'Memory',
]
const types = [
  'String',
  'LowCardinality(String)',
  'UInt8',
  'UInt16',
  'UInt32',
  'UInt64',
  'UInt128',
  'UInt256',
  'Int8',
  'Int16',
  'Int32',
  'Int64',
  'Int128',
  'Int256',
  'Float32',
  'Float64',
  'Bool',
  'Date',
  'Date32',
  'DateTime',
  'DateTime64(3)',
  'UUID',
  'IPv4',
  'IPv6',
  'JSON',
  'Array(String)',
  'Array(UInt64)',
  'Map(String, String)',
]

interface Field {
  name: string
  type: string
  nullable: boolean
  order: boolean
  primary: boolean
  partition: boolean
  comment: string
  defaultValue: string
}

export interface Change {
  action: string
  table: string
  engine: string
  tableComment: string
  newName: string
  columns: Field[]
}

function identifier(text: string) {
  if (!text.trim() || text.length > 128 || /[\p{Cc}\p{Bidi_Control}]/u.test(text)) {
    throw new Error('Use a name of 1–128 characters without control characters.')
  }
  return quoteIdentifier(text)
}

function columnType(column: Field) {
  if (!types.includes(column.type)) throw new Error('Choose a supported column type.')
  if (!column.nullable) return column.type
  if (column.type === 'LowCardinality(String)') return 'LowCardinality(Nullable(String))'
  if (column.type.startsWith('Array(') || column.type.startsWith('Map('))
    throw new Error('Arrays and maps cannot be nullable.')
  return `Nullable(${column.type})`
}

function declaration(column: Field) {
  let sql = `${identifier(column.name)} ${columnType(column)}`
  if (column.defaultValue) sql += ` DEFAULT ${literal(column.defaultValue)}`
  if (column.comment) sql += ` COMMENT ${literal(column.comment)}`
  return sql
}

export function changePlan(database: string, change: Change): { sql: string; confirm?: string } {
  const { action, engine, table, columns } = change
  if (action === 'database') return { sql: `CREATE DATABASE ${identifier(table)}` }
  const target = `${identifier(database)}.${identifier(table)}`
  if (action === 'drop-table') return { sql: `DROP TABLE ${target}`, confirm: `${database}.${table}` }
  const first = columns[0]
  if (!first) throw new Error('Add at least one column.')
  const name = identifier(first.name)
  const confirm = `${database}.${table}.${first.name}`
  const alter = `ALTER TABLE ${target}`
  switch (action) {
    case 'add':
      return { sql: `${alter} ADD COLUMN ${declaration(first)}` }
    case 'rename':
      return { sql: `${alter} RENAME COLUMN ${name} TO ${identifier(change.newName)}`, confirm }
    case 'modify':
      return { sql: `${alter} MODIFY COLUMN ${name} ${columnType(first)}`, confirm }
    case 'comment':
      return { sql: `${alter} COMMENT COLUMN ${name} ${literal(first.comment)}` }
    case 'drop-column':
      return { sql: `${alter} DROP COLUMN ${name}`, confirm }
    case 'create':
      break
    default:
      throw new Error('Choose a supported schema action.')
  }
  if (!engines.includes(engine)) throw new Error('Choose a supported table engine.')
  if (new Set(columns.map((col) => col.name)).size !== columns.length)
    throw new Error('Give each column a unique name.')
  const body = columns.map((col) => `  ${declaration(col)}`).join(',\n')
  let sql = `CREATE TABLE ${target} (\n${body}\n)\nENGINE = ${engine}`
  if (engine.endsWith('MergeTree')) {
    const keys = (key: 'order' | 'primary' | 'partition') =>
      columns.filter((col) => col[key]).map((col) => identifier(col.name))
    const primary = keys('primary')
    const order = keys('order')
    const partition = keys('partition')
    if (primary.some((key, index) => order[index] !== key))
      throw new Error('Primary keys must be the first columns in the sort key.')
    if (columns.some((col) => col.order && col.nullable))
      throw new Error('Choose non-nullable sort columns or deselect Sort.')
    if (partition.length) sql += `\nPARTITION BY (${partition.join(', ')})`
    if (primary.length) sql += `\nPRIMARY KEY (${primary.join(', ')})`
    sql += order.length ? `\nORDER BY (${order.join(', ')})` : '\nORDER BY tuple()'
  }
  if (change.tableComment) sql += `\nCOMMENT ${literal(change.tableComment)}`
  return { sql }
}

function columnInputs(index: number, edit: ExistingColumn | undefined, remove: () => void) {
  const suffix = index ? `-${index}` : ''
  const name = input(`schema-column${suffix}`, true)
  const type = select(`schema-type${suffix}`, types)
  const comment = input(`schema-comment${suffix}`)
  const defaultValue = input(`schema-default${suffix}`)
  const checkbox = () => {
    const control = element('input')
    control.type = 'checkbox'
    return control
  }
  const nullable = checkbox()
  const order = checkbox()
  const primary = checkbox()
  const partition = checkbox()
  order.checked = index === 0
  if (edit) {
    name.value = edit.name
    const inner = edit.type.match(/^Nullable\((.+)\)$/)?.[1]
    nullable.checked = !!inner || edit.type === 'LowCardinality(Nullable(String))'
    const base = inner ?? edit.type.replace('LowCardinality(Nullable(String))', 'LowCardinality(String)')
    if (types.includes(base)) type.value = base
    else {
      type.add(new Option('Choose a type', ''), 0)
      type.value = ''
    }
    comment.value = edit.comment
  }
  const group = element('div', '', 'toolbar')
  const typeField = label('Type', type)
  const nullableField = label('Nullable', nullable)
  const commentField = label('Column comment', comment)
  const defaultField = label('Default literal', defaultValue)
  const keys = element('div', '', 'toolbar')
  keys.append(label('Sort', order), label('Primary', primary), label('Partition', partition))
  group.append(label('Column', name), typeField, nullableField, keys, defaultField, commentField)
  if (index) group.append(button('Remove', remove))
  return {
    group,
    configure(action: string, engine: string) {
      group.hidden = action === 'database' || action === 'drop-table' || (index > 0 && action !== 'create')
      name.required = !group.hidden
      keys.hidden = action !== 'create' || !engine.endsWith('MergeTree')
      typeField.hidden = nullableField.hidden = !['create', 'add', 'modify'].includes(action)
      type.required = !group.hidden && !typeField.hidden
      defaultField.hidden = !['create', 'add'].includes(action)
      commentField.hidden = defaultField.hidden && action !== 'comment'
    },
    read(): Field {
      return {
        name: name.value,
        type: type.value,
        comment: comment.value,
        defaultValue: defaultValue.value,
        nullable: nullable.checked,
        order: order.checked,
        primary: primary.checked,
        partition: partition.checked,
      }
    },
  }
}

function schemaBuilder(
  pane: HTMLElement,
  c: Connection,
  source: Exclude<ObjectTarget, { kind: 'table' }>,
  callbacks: ObjectActions
): ObjectPane {
  const existing = source.kind === 'edit' ? source.name : ''
  const edit = source.kind === 'edit' ? source.column : undefined
  const databaseOnly = source.kind === 'createDatabase'
  const header = element('header', '', 'object-header toolbar')
  const title = element('h2')
  title.id = 'schema-heading'
  pane.setAttribute('aria-labelledby', title.id)
  header.append(icon(databaseOnly ? Database : existing ? Pencil : WandSparkles, 20), title)
  const form = element('form', '', 'stack')
  form.id = 'schema-form'
  form.autocomplete = 'off'
  const controls = element('div', '', 'toolbar')
  const action = select('schema-action', databaseOnly ? { database: actions.database } : actions)
  const table = input('schema-table', true)
  table.value = existing
  if (existing) action.value = edit ? 'rename' : 'add'
  const tableField = label('Table', table)
  const engine = select('schema-engine', engines)
  const engineField = label('Engine', engine)
  const tableComment = input('schema-table-comment')
  const commentField = label('Table comment', tableComment)
  const newName = input('schema-new-name')
  const renameField = label('New name', newName)
  if (!databaseOnly) controls.append(label('Action', action))
  controls.append(tableField, engineField, commentField, renameField)
  const rows = element('div', '', 'stack')
  const columns = new Set<ReturnType<typeof columnInputs>>()
  let dirty = false
  let sequence = 0
  const add = button('Add another column', () => {
    if (columns.size >= 100) return
    if (sequence) dirty = true
    const index = sequence++
    const row = columnInputs(index, index === 0 ? edit : undefined, () => {
      columns.delete(row)
      row.group.remove()
      configure()
    })
    columns.add(row)
    rows.append(row.group)
    configure()
  })
  const help = element('small', '', 'muted')
  const options = element('div', '', 'toolbar')
  const preview = element('button', 'Preview change')
  preview.id = 'schema-preview'
  options.append(add, preview)
  form.append(controls, rows, help, options)
  const target = element('p', `${c.user} at ${c.endpoint.origin} · database ${c.database}`, 'muted')
  target.id = 'schema-target'
  const scope = element(
    'small',
    'Applies directly to ClickHouse. Project schemas, snapshots and migration journals stay unchanged.',
    'muted'
  )
  const code = element('pre')
  code.id = 'schema-sql'
  const confirm = input('schema-confirm')
  confirm.maxLength = 400
  confirm.autocomplete = 'off'
  const warning = label('', confirm)
  const apply = button(
    'Apply reviewed change',
    () => {
      void submit()
    },
    'primary'
  )
  apply.id = 'schema-apply'
  const status = element('output')
  status.id = 'schema-status'
  status.setAttribute('aria-live', 'polite')
  const review = element('div', '', 'stack')
  review.append(code, warning, apply, status)
  const content = element('div', '', 'object-content stack')
  content.append(target, scope, form, review)
  pane.append(header, content)

  let plan: ReturnType<typeof changePlan> | undefined
  let pending = false
  let released = false
  let locked = false
  const valid = () => !released && !locked && !pending && callbacks.current() === c
  function update() {
    const busy = !valid()
    if (busy) plan = undefined
    form.inert = busy
    preview.disabled = busy
    confirm.disabled = busy
    apply.disabled = busy || !plan || Boolean(plan.confirm && confirm.value !== plan.confirm)
  }
  function invalidate() {
    plan = undefined
    code.textContent = status.textContent = confirm.value = ''
    warning.hidden = true
    status.className = ''
    update()
  }
  function configure() {
    invalidate()
    const mode = action.value
    title.textContent = action.selectedOptions[0]?.textContent ?? 'Schema changes'
    tableField.replaceChildren(mode === 'database' ? 'Database name' : 'Table', table)
    engineField.hidden = commentField.hidden = add.hidden = mode !== 'create'
    add.disabled = columns.size >= 100
    renameField.hidden = mode !== 'rename'
    newName.required = !renameField.hidden
    for (const row of columns) row.configure(mode, engine.value)
    help.textContent =
      mode === 'create'
        ? 'Keys follow column order. Defaults are quoted literals. Use the editor for expressions.'
        : mode === 'add'
        ? 'Defaults are quoted literals. Use the editor for expressions.'
        : edit && mode === 'modify'
        ? `${existing}.${edit.name} was ${edit.type} when loaded. Check existing defaults before changing the type.`
        : ''
  }
  function read() {
    return changePlan(c.database, {
      action: action.value,
      table: table.value,
      engine: engine.value,
      tableComment: tableComment.value,
      newName: newName.value,
      columns: Array.from(columns, (col) => col.read()),
    })
  }
  action.onchange = engine.onchange = configure
  form.oninput = form.onchange = () => {
    dirty = true
    invalidate()
  }
  confirm.oninput = update
  form.onsubmit = (event) => {
    event.preventDefault()
    if (!valid() || !pane.isConnected) return
    invalidate()
    try {
      plan = read()
      code.textContent = plan.sql
      if (plan.confirm) {
        const risk = action.value.startsWith('drop')
          ? 'This deletes data.'
          : 'This can change stored data or break existing queries.'
        warning.replaceChildren(`${risk} Type ${plan.confirm} to confirm.`, confirm)
        warning.hidden = false
      }
    } catch (error) {
      status.className = 'error'
      status.textContent = String(error)
    }
    update()
    review.scrollIntoView({ block: 'nearest' })
  }

  async function submit() {
    if (!valid() || !pane.isConnected || !plan || (plan.confirm && confirm.value !== plan.confirm)) return
    const sql = plan.sql
    if (sql !== read().sql) {
      invalidate()
      return
    }
    pending = true
    update()
    status.setAttribute('aria-busy', 'true')
    status.textContent = 'Applying reviewed change…'
    try {
      await callbacks.apply(c, sql)
      dirty = false
      if (!released) status.textContent = 'Schema change applied. Refresh metadata to check the new definition.'
    } catch (error) {
      if (released) return
      status.className = 'error'
      status.textContent = `Schema change not confirmed. Check the target before previewing again. ${String(
        error
      )}`
    } finally {
      pending = false
      confirm.value = ''
      warning.hidden = true
      status.removeAttribute('aria-busy')
      update()
    }
  }
  if (databaseOnly) configure()
  else add.click()
  return {
    element: pane,
    get dirty() {
      return dirty
    },
    setBusy(value) {
      locked = value
      if (locked && plan) invalidate()
      else update()
    },
    release() {
      released = true
      invalidate()
      pane.replaceChildren()
    },
  }
}
