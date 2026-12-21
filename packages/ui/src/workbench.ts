/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { Effect, Exit, FiberSet, Layer, Scope } from 'effect'
import { readTables, setupCatalog } from './catalog.js'
import { setupChrome } from './chrome.js'
import { type Connection, endpointUrl, request } from './client.js'
import { setupPicker } from './databases.js'
import { find } from './dom.js'
import { setupEditor } from './editor.js'
import { setupExplorer } from './explorer.js'
import { type Entry, setupLibrary } from './library.js'
import { setupMonitor } from './monitor.js'
import { type ObjectTarget, createObjectPane } from './objects.js'
import { planLayer } from './plan.js'
import { setupPrefill } from './prefill.js'
import { setupProject } from './project.js'
import { type Draft, setupQueries, resetOutput } from './queries.js'
import { type Tab, setupTabs } from './tabs.js'

type ObjectTab = Tab & ObjectTarget & { pane: ReturnType<typeof createObjectPane> }
type WorkspaceTab = Draft | ObjectTab
const field = <T extends HTMLElement = HTMLElement>(id: string) => find<T>(document, `#${id}`)
const input = (id: string) => field<HTMLInputElement>(id)
const button = (id: string) => field<HTMLButtonElement>(id)
const dialog = (id: string) => field<HTMLDialogElement>(id)
const connectionForm = field<HTMLFormElement>('connection')
const picker = field<HTMLDetailsElement>('database-picker')
const historyEntries: Entry[] = []
let connection: Connection | undefined
let connecting = false
let applying = false
let sequence = 0
let lastDraft: Draft | undefined
const current = () => connection
const locked = () => lifecycle.signal.aborted || connecting || applying
const busy = () => locked() || tabs.entries().some((tab) => tab.kind === 'query' && !!tab.run)
const selectedDraft = (): Draft | undefined => {
  const tab = tabs.current()
  return tab?.kind === 'query' ? tab : undefined
}

const scope = Scope.makeUnsafe()
const lifecycle = new AbortController()
const takePassword = setupPrefill(connectionForm, lifecycle.signal)
const hideDrawer = setupChrome(lifecycle.signal)
const monitor = setupMonitor({ dialog: dialog('monitor-dialog'), current, signal: lifecycle.signal })
const project = setupProject(dialog('project-dialog'), current, openSql)
const library = setupLibrary(dialog('library'), current, lifecycle.signal, (before, after, fromEditor) => {
  for (const draft of tabs.entries()) {
    if (draft.kind !== 'query') continue
    if ((before && draft.saved === before) || (fromEditor && draft === selectedDraft())) {
      draft.saved = after
      if (after) draft.title = after.name
    }
  }
  tabs.update()
  if (fromEditor) explorer.choose('Saved')
  else explorer.render()
})
const explorer = setupExplorer(field('sidebar'), {
  library,
  history: historyEntries,
  current,
  openSql,
  insert,
  openTable: (name) => openObject({ kind: 'table', name }),
})
const { editor, switcher, catalog, submit, tabs, queries } = await Effect.runPromise(
  Effect.gen(function* () {
    yield* Layer.buildWithScope(planLayer, scope)
    const tabs = yield* setupTabs<WorkspaceTab>(field('tabs'), {
      locked: () => !connection || locked(),
      changed,
      release,
      add: () => openSql(''),
      running: (tab) => tab.kind === 'query' && !!tab.run,
    })
    const editor = yield* setupEditor(field('sql'), {
      execute: () => queries.run(),
      save,
      update: () => queries.update(),
      format: () => queries.format(),
    })
    const switcher = yield* setupPicker(
      picker,
      field('databases'),
      current,
      (candidate) => void connect(candidate)
    )
    let tables: string[] = []
    const catalog = yield* setupCatalog({
      tables(names) {
        tables = [...names.keys()]
        editor.complete(tables)
        explorer.tables(names)
      },
      columns(columns) {
        editor.complete(tables, columns)
        explorer.columns(columns)
      },
      status: explorer.status,
    })
    const submit = yield* FiberSet.makeRuntimePromise()
    const queries = yield* setupQueries({
      editor,
      monitor,
      current,
      selected: selectedDraft,
      locked,
      controls,
      executed(statement) {
        if (statement.length > 65536) return
        historyEntries.unshift({ name: statement.slice(0, 120), folder: '', tags: [], sql: statement })
        historyEntries.length = Math.min(historyEntries.length, 30)
        explorer.historyChanged()
      },
      refresh: catalog.refresh,
    })
    return { editor, switcher, catalog, submit, tabs, queries }
  }).pipe(Scope.provide(scope))
)
window.addEventListener(
  'pagehide',
  () => {
    lifecycle.abort()
    connection = undefined
    project.reset()
    historyEntries.length = 0
    Effect.runFork(Scope.close(scope, Exit.void))
  },
  { once: true }
)
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})

function controls() {
  const wait = busy()
  for (const control of Array.from(connectionForm.elements)) control.toggleAttribute('disabled', connecting)
  switcher.setBusy(wait)
  button('disconnect').disabled = wait
  for (const id of ['project', 'monitor', 'schema', 'new-query', 'refresh']) button(id).disabled = locked()
  field('sidebar').inert = locked()
  field('welcome').inert = locked()
  field('start').hidden = !!connection
  for (const id of ['workspace', 'session', 'controls']) field(id).hidden = !connection
  const target = field('target')
  target.textContent = connection ? `${connection.user} @ ${connection.endpoint.host}` : ''
  target.title = connection ? `Connected as ${connection.user} at ${connection.endpoint.href}` : ''
  find(picker, 'span').textContent = connection?.database ?? ''
  find(button('create-table'), 'small').textContent = `Create a table in ${connection?.database ?? ''}`
  for (const tab of tabs.entries()) {
    if (tab.kind !== 'query') tab.pane.setBusy(wait)
  }
  tabs.update()
  queries.update()
}

function release(tab: WorkspaceTab) {
  if (tab.kind === 'query') {
    resetOutput(tab)
    if (lastDraft === tab) lastDraft = undefined
  } else tab.pane.release()
}

function changed(next: WorkspaceTab | undefined, previous: WorkspaceTab | undefined) {
  if (previous?.kind === 'query') previous.state = editor.snapshot()
  const panel = field('panel')
  if (next) {
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', `tab-${next.id}`)
  } else {
    panel.removeAttribute('role')
    panel.removeAttribute('aria-labelledby')
  }
  field('workspace-note').textContent = ''
  field('welcome').hidden = !!next
  field('query').hidden = next?.kind !== 'query'
  const object = field('object')
  object.hidden = !next || next.kind === 'query'
  object.replaceChildren()
  if (next?.kind === 'query') {
    lastDraft = next
    editor.setState(next.state)
  } else if (next) object.append(next.pane.element)
  else editor.setState(editor.state(''))
  explorer.select(next && 'name' in next ? next.name : undefined)
  queries.show()
  controls()
}

function openSql(sql: string, saved?: Entry) {
  if (!connection || locked()) return false
  if (tabs.entries().filter((tab) => tab.kind === 'query').length >= 10) {
    field('workspace-note').textContent = 'Close a draft first. Up to 10 query tabs can be open.'
    return false
  }
  hideDrawer()
  tabs.open({
    kind: 'query',
    id: crypto.randomUUID(),
    title: saved?.name ?? `Query ${++sequence}`,
    state: editor.state(sql),
    settings: {},
    saved,
    pane: 'Results',
  })
  return true
}

function openObject(target: ObjectTarget) {
  if (!connection || locked()) return
  const prior = tabs.entries().find((tab) => {
    if (target.kind !== tab.kind) return false
    if (target.kind === 'edit' && tab.kind === 'edit') {
      return target.name === tab.name && target.column?.name === tab.column?.name
    }
    return target.kind !== 'table' || (tab.kind === 'table' && tab.name === target.name)
  })
  hideDrawer()
  if (prior) {
    tabs.open(prior)
    return
  }
  const title =
    target.kind === 'table'
      ? target.name
      : target.kind === 'edit'
      ? `Edit ${target.name}${target.column ? `.${target.column.name}` : ''}`
      : target.kind === 'createDatabase'
      ? 'Create Database'
      : `New Table (${connection.database})`
  const pane = createObjectPane(target, { current, openSql, insert, openObject, apply })
  const engine = target.kind === 'table' ? explorer.engine(target.name) : undefined
  tabs.open({ ...target, engine, id: crypto.randomUUID(), title, pane })
}

function insert(sql: string) {
  if (locked()) return
  if (lastDraft) tabs.open(lastDraft)
  else if (!openSql('')) return
  hideDrawer()
  editor.insert(sql)
}

function save() {
  const draft = selectedDraft()
  if (draft && editor.text().trim()) library.edit(draft.saved, editor.text())
}

function resetDatabase() {
  catalog.stop()
  switcher.reset()
  monitor.reset()
  tabs.removeObjects()
  for (const tab of tabs.entries()) if (tab.kind === 'query') resetOutput(tab)
  find(dialog('statement'), 'pre').textContent = ''
  find(dialog('statement'), 'output').textContent = ''
  queries.show()
  explorer.reset()
  editor.complete([])
}

function discardSchemaDrafts() {
  const dirty = tabs.entries().some((tab) => tab.kind !== 'query' && tab.pane.dirty)
  return !dirty || confirm('Changing the connection closes schema tabs. Discard unapplied changes?')
}

function disconnect() {
  if (busy() || !discardSchemaDrafts()) return
  hideDrawer()
  connection = undefined
  connectionForm.reset()
  resetDatabase()
  controls()
  input('endpoint').focus()
}

connectionForm.onsubmit = (event) => {
  event.preventDefault()
  if (busy()) return
  const password = takePassword()
  try {
    const endpoint = endpointUrl(input('endpoint').value)
    void connect({ endpoint, database: input('database').value, user: input('user').value, password })
  } catch {
    field('login-error').textContent =
      'Enter an HTTPS or local HTTP endpoint without credentials or URL parameters.'
  }
}

async function connect(candidate: Connection) {
  if (busy() || (connection && !discardSchemaDrafts())) return
  hideDrawer()
  connecting = true
  switcher.reset()
  field('login-error').textContent = ''
  controls()
  const load = find(connectionForm, 'button')
  catalog.stop()
  if (connection) {
    explorer.choose('Tables')
    explorer.status('Switching database…', true)
  } else {
    load.setAttribute('aria-busy', 'true')
    load.textContent = 'Connecting…'
  }
  try {
    const names = await submit(readTables(candidate))
    resetDatabase()
    connection = candidate
    input('database').value = candidate.database
    catalog.populate(candidate, names)
  } catch (error) {
    if (lifecycle.signal.aborted) return
    if (connection) {
      explorer.status(`Switch failed. Still using ${connection.database}. ${String(error)}`, false)
    } else field('login-error').textContent = String(error)
  } finally {
    connecting = false
    load.removeAttribute('aria-busy')
    load.textContent = 'Connect'
    if (!lifecycle.signal.aborted) controls()
  }
}

async function apply(c: Connection, sql: string) {
  if (busy() || c !== connection) throw new Error('Review the connection before applying changes.')
  applying = true
  controls()
  try {
    await submit(request(c, sql, { wait_end_of_query: '1' }))
    catalog.refresh(c)
  } finally {
    applying = false
    if (!lifecycle.signal.aborted) controls()
  }
}

const options = dialog('options')
const optionsForm = find(options, 'form')
// Only typed settings are sent as URL parameters. Never accept arbitrary HTTP keys.
const flags = [
  'aggregate_functions_null_for_empty',
  'any_join_distinct_right_table_keys',
  'count_distinct_implementation',
  'enable_global_with_statement',
  'enable_optimize_predicate_expression',
  'enable_positional_arguments',
  'final',
  'group_by_use_nulls',
  'join_algorithm',
  'join_default_strictness',
  'optimize_aggregation_in_order',
  'optimize_functions_to_subcolumns',
  'optimize_move_to_prewhere',
  'optimize_read_in_order',
  'optimize_skip_unused_shards',
  'optimize_trivial_count_query',
  'prefer_column_name_to_alias',
  'prefer_localhost_replica',
  'read_in_order_use_buffering',
  'transform_null_in',
  'use_skip_indexes',
  'use_uncompressed_cache',
]
const enums: Record<string, string[]> = {
  count_distinct_implementation: ['uniqExact', 'uniq', 'uniqCombined', 'uniqCombined64', 'uniqHLL12'],
  join_algorithm: [
    'auto',
    'hash',
    'parallel_hash',
    'grace_hash',
    'partial_merge',
    'full_sorting_merge',
    'direct',
  ],
  join_default_strictness: ['ALL', 'ANY'],
}
const moreSettings = field<HTMLDetailsElement>('more-settings')
const settingsSearch = find(moreSettings, 'input')
const extraSettings = find(moreSettings, '.options-list')
for (const name of flags) {
  const row = document.createElement('label')
  row.textContent = name
  const setting = document.createElement('select')
  setting.name = name
  setting.add(new Option('Server default', ''))
  for (const option of enums[name] ?? ['1', '0'])
    setting.add(new Option(option === '1' ? 'On' : option === '0' ? 'Off' : option, option))
  row.append(setting)
  extraSettings.append(row)
}
settingsSearch.oninput = () => {
  for (const row of extraSettings.querySelectorAll('label')) {
    row.hidden = !find(row, 'select').name.includes(settingsSearch.value.toLowerCase().trim())
  }
}
optionsForm.onreset = () => {
  for (const row of extraSettings.querySelectorAll('label')) row.hidden = false
}

button('settings').onclick = () => {
  const selected = selectedDraft()
  if (!selected) return
  for (const control of optionsForm.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select'))
    control.value = selected.settings[control.name] ?? ''
  for (const row of extraSettings.querySelectorAll('label')) row.hidden = false
  moreSettings.open = flags.some((name) => !!selected.settings[name])
  options.showModal()
}
optionsForm.onsubmit = (event) => {
  event.preventDefault()
  const settings: Record<string, string> = {}
  new FormData(optionsForm).forEach((value, key) => {
    if (value) settings[key] = String(value)
  })
  const selected = selectedDraft()
  if (selected) selected.settings = settings
  queries.update()
  options.close()
}

for (const control of document.querySelectorAll<HTMLButtonElement>('[data-close]'))
  control.onclick = () => control.closest('dialog')?.close()
button('refresh').onclick = () => {
  if (connection && !locked()) catalog.refresh(connection)
}
button('disconnect').onclick = disconnect
button('schema').onclick = button('create-table').onclick = () => openObject({ kind: 'createTable' })
button('create-database').onclick = () => openObject({ kind: 'createDatabase' })
button('new-query').onclick = button('open-editor').onclick = () => openSql('')
button('project').onclick = () => dialog('project-dialog').showModal()
button('monitor').onclick = monitor.open
button('save').onclick = save

function splitter(id: string, side: boolean) {
  const handle = field(id)
  const parent = side ? field('workspace') : field('query')
  const size = () => (side ? field('sidebar').offsetWidth : field('sql').offsetHeight)
  const limits = () =>
    side
      ? ([200, Math.max(200, Math.min(560, parent.clientWidth - 480))] as const)
      : ([85, Math.max(85, parent.clientHeight - 290)] as const)
  function move(value: number) {
    const [min, max] = limits()
    const bounded = Math.min(max, Math.max(min, value))
    document.body.style.setProperty(
      side ? '--side' : '--edit',
      side ? `${bounded}px` : `${(100 * bounded) / parent.clientHeight}%`
    )
    handle.setAttribute('aria-valuenow', String(Math.round(bounded)))
    handle.setAttribute('aria-valuemin', String(min))
    handle.setAttribute('aria-valuemax', String(max))
  }
  function bounds() {
    const [min, max] = limits()
    const value = Math.round(size())
    handle.setAttribute('aria-valuemin', String(Math.min(value, min)))
    handle.setAttribute('aria-valuemax', String(Math.max(value, max)))
    handle.setAttribute('aria-valuenow', String(value))
    if (side) handle.tabIndex = matchMedia('(max-width:850px)').matches ? -1 : 0
  }
  bounds()
  const observer = new ResizeObserver(bounds)
  observer.observe(parent)
  lifecycle.signal.addEventListener('abort', () => observer.disconnect(), { once: true })
  handle.onkeydown = (event) => {
    const direction = side ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    const index = direction.indexOf(event.key)
    if (index < 0) return
    event.preventDefault()
    move(size() + (index ? 20 : -20))
  }
  handle.onpointerdown = (event) => {
    handle.setPointerCapture(event.pointerId)
    const initial = size()
    handle.onpointermove = (next) =>
      move(initial + (side ? next.clientX - event.clientX : next.clientY - event.clientY))
    handle.onlostpointercapture = () => {
      handle.onpointermove = null
    }
  }
}
splitter('side-handle', true)
splitter('editor-handle', false)
controls()
