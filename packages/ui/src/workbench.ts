/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { find } from './dom.js'
import { Effect, Exit, FiberSet, Layer, Scope } from 'effect'
import { setupPicker } from './databases.js'
import { describeProblem, setupProblems } from './problems.js'
import { type Connection, type Result, type WorkbenchRequestError, endpointUrl, exportQuery, query, request } from './client.js'
import { type DraftState, setupEditor } from './editor.js'
import { setupGrid } from './grid.js'
import { type Entry, matches, setupLibrary } from './library.js'
import { setupMonitor } from './monitor.js'
import { setupObjects } from './objects.js'
import { planLayer, renderPlan } from './plan.js'
import { setupProject } from './project.js'

const field = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => field<HTMLInputElement>(id)
const button = (id: string) => field<HTMLButtonElement>(id)
const dialog = (id: string) => field<HTMLDialogElement>(id)
const connectionForm = field<HTMLFormElement>('connection')
const picker = field<HTMLDetailsElement>('database-picker')
const databases = field('databases')
const list = field('tables')
const note = field('catalog-note')
const search = input('search')
const target = field('target')
const status = field('status')
const tabs = field('tabs')
const cancel = button('cancel')
const run = button('run')
const progress = field('progress')
const plan = field('plan')
const history: Entry[] = []

let connection: Connection | undefined
let catalogRequest: AbortController | undefined
let tables: string[] = []
let view = 'Tables'
let connecting = false
let applying = false
let active: Run | undefined

interface Run {
  id: string
  connection: Connection
  cancellation?: Promise<boolean>
  warning?: string
}
interface Output {
  result: Result
  sql: string
  settings: Record<string, string>
  mode: 'Results' | 'Explain' | 'Validate'
}
interface Draft {
  title: string
  state: DraftState
  settings: Record<string, string>
  output?: Output
  previous?: Output
  problem?: { id: string; error: WorkbenchRequestError; sql: string; settings: Record<string, string> }
  saved?: Entry
}
const busy = () => lifecycle.signal.aborted || !!active || connecting || applying
const current = () => connection
const connectionLabel = () =>
  connection ? `${connection.user} at ${connection.endpoint.origin} · database ${connection.database}` : ''

// The page owns all external resources. Superseded catalog requests can
// stop independently, while leaving the page interrupts every in-flight run.
const scope = Scope.makeUnsafe()
const lifecycle = new AbortController()
const { editor, grid, problems, switcher, submit } = await Effect.runPromise(
  Effect.gen(function* () {
    yield* Layer.buildWithScope(planLayer, scope)
    const editor = yield* setupEditor(field('sql'), { execute: () => void execute('Results'), save, update: updateEditor })
    const grid = yield* setupGrid({ root: field('results'), tools: field('tools'), target: connectionLabel, rerun })
    const problems = yield* setupProblems(field('problems'), () => {
      if (selected.problem) inspectStatement(selected.problem)
    })
    const switcher = yield* setupPicker(picker, databases, current, (candidate) => void connect(candidate))
    const submit = yield* FiberSet.makeRuntimePromise()
    return { editor, grid, switcher, problems, submit }
  }).pipe(Scope.provide(scope))
)
let selected: Draft = { title: 'Query 1', state: editor.snapshot(), settings: {} }
let sequence = 1
const drafts = [selected]
const library = setupLibrary(dialog('library'), current, lifecycle.signal, (before, after, fromEditor) => {
  for (const draft of drafts) {
    if ((before && draft.saved === before) || (fromEditor && draft === selected)) {
      draft.saved = after
      if (after) draft.title = after.name
    }
  }
  renderTabs()
  if (fromEditor) {
    chooseView('Saved')
    report('Saved in this browser on this port.')
  } else renderList()
})
const monitor = setupMonitor({ dialog: dialog('monitor-dialog'), current, progress, signal: lifecycle.signal })
const objects = setupObjects({
  detail: dialog('table-details'),
  schema: dialog('schema-dialog'),
  current,
  openSql,
  apply,
  insert: editor.insert,
})
const project = setupProject(dialog('project-dialog'), current, openSql)
window.addEventListener('pagehide', () => {
  lifecycle.abort()
  catalogRequest?.abort()
  connection = undefined
  monitor.reset()
  objects.reset()
  project.reset()
  history.length = drafts.length = 0
  Effect.runFork(Scope.close(scope, Exit.void))
}, { once: true })
// A bfcache restore would otherwise resurrect inert controls and old credentials.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})

function report(message: string, error = false) {
  status.textContent = message
  status.dataset.error = String(error)
  field('empty').hidden = !!message || !!selected.output || busy()
}

function updateEditor() {
  const hasSelection = !!editor.selection()
  find(run, 'span').textContent = hasSelection ? '▶  Run selection' : '▶  Run'
  for (const control of [run, button('validate'), button('explain')]) {
    control.disabled = !connection || busy() || !editor.statement().trim()
  }
  button('save').disabled = !editor.text().trim()
}

function controls() {
  const locked = busy()
  updateEditor()
  for (const control of Array.from(connectionForm.elements)) control.toggleAttribute('disabled', locked)
  switcher.setBusy(locked)
  for (const id of ['project', 'schema', 'refresh', 'disconnect']) button(id).disabled = !connection || locked
  button('settings').disabled = locked
  button('previous-output').disabled = locked
  button('monitor').disabled = !connection || connecting || applying
  cancel.hidden = !active
  cancel.disabled = !active || !!active.cancellation
  connectionForm.hidden = !!connection
  field('session').hidden = !connection
  target.classList.toggle('online', !!connection)
  target.title = target.textContent = connection ? `Connected as ${connectionLabel()}` : 'Not connected'
  objects.setBusy(locked)
  grid.setBusy(locked)
  for (const control of list.querySelectorAll('button')) control.disabled = locked
  renderTabs()
}

function action(name: string, click: () => void, label = name) {
  const control = document.createElement('button')
  control.textContent = name
  control.setAttribute('aria-label', label)
  control.onclick = click
  return control
}

function renderTabs() {
  const offset = tabs.scrollLeft
  tabs.replaceChildren()
  for (const draft of drafts) {
    const tab = action(draft.title, () => switchTo(draft))
    tab.title = draft.title
    tab.setAttribute('aria-pressed', String(selected === draft))
    tab.disabled = busy()
    tabs.append(tab)
  }
  const add = action('+', () => openSql(''), 'New query tab')
  add.title = drafts.length >= 10 ? 'Close a tab first (10 maximum)' : 'New query tab'
  add.className = 'add'
  add.disabled = busy() || drafts.length >= 10
  const rename = action(
    'Rename',
    () => {
      const name = prompt('Query tab name', selected.title)?.trim()
      if (name) {
        selected.title = name.slice(0, 80)
        renderTabs()
      }
    },
    'Rename current tab'
  )
  const close = action(
    '×',
    () => {
      const index = drafts.indexOf(selected)
      const next = drafts[index - 1] ?? drafts[index + 1]
      if (!next || busy()) return
      drafts.splice(index, 1)
      switchTo(next)
    },
    'Close current tab'
  )
  close.title = 'Close current tab'
  close.disabled = drafts.length < 2 || busy()
  tabs.append(add, rename, close)
  tabs.scrollLeft = offset
  const count = Object.keys(selected.settings).length
  button('settings').textContent = count ? `Settings (${count})` : 'Settings'
}

function switchTo(draft: Draft) {
  if (busy() || selected === draft) return
  selected.state = editor.snapshot()
  selected = draft
  editor.setState(draft.state)
  renderTabs()
  tabs.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  updateEditor()
  showOutput()
}

function openSql(sql: string, saved?: Entry) {
  if (busy() || drafts.length >= 10) {
    report('Close a draft first. Up to 10 query tabs can be open.', true)
    return false
  }
  const draft = { title: saved?.name ?? `Query ${++sequence}`, state: editor.state(sql), settings: {}, saved }
  drafts.push(draft)
  switchTo(draft)
  if (sql) report('Opened in a new draft. Review the active connection before running.')
  return true
}

function save() {
  if (editor.text().trim()) library.edit(selected.saved, editor.text())
}

function showOutput() {
  plan.replaceChildren()
  plan.hidden = true
  grid.clear()
  const output = selected.output
  const previous = button('previous-output')
  previous.hidden = !selected.previous
  previous.textContent = selected.previous?.mode === 'Results' ? 'Back to results' : 'View plan'
  previous.disabled = busy()
  button('executed').hidden = !output
  field('results-title').textContent = output?.mode ?? 'Results'
  const failure = selected.problem
  problems.setProps({ problem: failure ? describeProblem(failure.error, failure.id) : null })
  if (failure) {
    const message = failure.error.message
    report(
      /TOO_MANY_ROWS_OR_BYTES|Limit for result exceeded/i.test(message)
        ? 'Result exceeded the 5,000-row or 4 MiB limit, or a tighter query setting. Narrow the query.'
        : message,
      true
    )
    return
  }
  if (!output) {
    report('')
    return
  }
  const { result, mode, sql } = output
  if (mode === 'Results') grid.display(result, sql)
  else {
    plan.hidden = false
    plan.append(renderPlan(result))
  }
  const stats = result.statistics
  const elapsed =
    stats && Number.isFinite(stats.elapsed)
      ? `  ·  ${(stats.elapsed * 1000).toFixed(1)} ms  ·  ${stats.rows_read} rows read  ·  ${stats.bytes_read} B`
      : ''
  report(
    (mode === 'Validate'
      ? 'Syntax accepted. Rewritten SQL below.'
      : mode === 'Explain'
      ? 'Execution plan'
      : result.meta.length
      ? `${result.data.length} ${result.data.length === 1 ? 'row' : 'rows'} received`
      : 'Statement completed.') + elapsed
  )
}

function chooseView(next: string) {
  view = next
  search.value = ''
  renderList()
}

function renderList() {
  list.replaceChildren()
  for (const control of document.querySelectorAll<HTMLButtonElement>('#views button')) {
    control.setAttribute('aria-pressed', String(control.textContent === view))
  }
  const catalog = view === 'Tables'
  note.hidden = !catalog
  button('refresh').hidden = !connection || !catalog
  const c = connection
  const entries = catalog
    ? c
      ? tables.map((name) => library.table(c, name))
      : []
    : view === 'Saved'
    ? library.queries()
    : history
  const filtered = entries.filter((entry) => matches(entry, search.value))
  const count = field('count')
  count.textContent = `${filtered.length} of ${entries.length} ${catalog ? 'tables' : 'queries'}${
    catalog && tables.length === 500 ? ' · first 500' : ''
  }`
  if (!search.value && catalog)
    count.textContent = tables.length === 500 ? 'First 500 tables' : `${tables.length} ${tables.length === 1 ? 'table' : 'tables'}`
  if (catalog && !c) count.textContent = ''
  if (!filtered.length && !(catalog && connecting)) {
    const empty = document.createElement('p')
    empty.textContent = entries.length
      ? 'No matches. Change your search.'
      : catalog
      ? c
        ? 'No visible tables in this database.'
        : 'Connect to browse tables.'
      : view === 'Saved'
      ? 'Use Save SQL to keep a named query in this browser.'
      : 'No queries run in this session.'
    list.append(empty)
  }
  const folders = new Map<string, HTMLElement>()
  for (const entry of filtered) {
    let host = list
    let path = ''
    for (const part of entry.folder.split('/').filter(Boolean)) {
      path += `/${part}`
      let folder = folders.get(path)
      if (!folder) {
        const group = document.createElement('details')
        group.open = true
        const title = document.createElement('summary')
        title.textContent = part
        folder = document.createElement('div')
        group.append(title, folder)
        folders.set(path, folder)
        host.append(group)
      }
      host = folder
    }
    const row = document.createElement('div')
    row.className = 'item'
    const open = action(entry.name, () => {
      if (catalog) objects.showTable(entry.name)
      else if (entry.sql) openSql(entry.sql, view === 'Saved' ? entry : undefined)
    })
    open.title = entry.name
    open.dataset.icon = catalog ? '▦' : view === 'Saved' ? '◇' : '↶'
    if (entry.tags.length) {
      const tags = document.createElement('small')
      tags.textContent = entry.tags.join(' · ')
      open.append(tags)
    }
    row.append(open)
    if (view !== 'History') {
      const edit = action(
        '···',
        () => library.edit(entry, undefined, catalog ? entry.name : undefined),
        `Organize ${entry.name}`
      )
      edit.title = 'Edit folder and tags'
      row.append(edit)
    }
    host.append(row)
  }
  for (const control of list.querySelectorAll('button')) control.disabled = busy()
}

function resetDatabase() {
  catalogRequest?.abort()
  switcher.reset()
  objects.reset()
  monitor.reset()
  for (const draft of drafts) {
    draft.output = undefined
    draft.previous = draft.problem = undefined
  }
  find(dialog('statement'), 'pre').textContent = ''
  find(dialog('statement'), 'output').textContent = ''
  showOutput()
  note.textContent = ''
  note.removeAttribute('aria-busy')
  tables = []
  editor.complete(tables, new Map())
}

function disconnect() {
  if (busy()) return
  connection = undefined
  input('password').value = ''
  resetDatabase()
  chooseView('Tables')
  controls()
  report('Disconnected. Session drafts and history stay in this page until reload.')
  input('endpoint').focus()
}

connectionForm.oninput = (event) => {
  if (event.target === input('endpoint') || event.target === input('user')) input('password').value = ''
}
connectionForm.onsubmit = (event) => {
  event.preventDefault()
  if (busy()) return
  const password = input('password').value
  input('password').value = ''
  try {
    const endpoint = endpointUrl(input('endpoint').value)
    void connect({ endpoint, database: input('database').value, user: input('user').value, password })
  } catch {
    field('login-error').textContent =
      'Enter an HTTPS or local HTTP endpoint without credentials or URL parameters.'
  }
}

async function connect(candidate: Connection) {
  if (busy()) return
  connecting = true
  switcher.reset()
  field('login-error').textContent = ''
  controls()
  renderList()
  const load = find(connectionForm, 'button')
  catalogRequest?.abort()
  if (connection) chooseView('Tables')
  const indicator = connection ? note : load
  indicator.setAttribute('aria-busy', 'true')
  indicator.textContent = connection ? 'Switching database…' : 'Connecting…'
  try {
    const result = await submit(query(candidate, tableSql))
    resetDatabase()
    connection = candidate
    input('database').value = candidate.database
    populateTables(candidate, result)
    chooseView('Tables')
    report('')
  } catch (error) {
    if (connection) {
      note.removeAttribute('aria-busy')
      note.textContent = 'Switch failed. Open the database list to retry.'
      report(`Could not switch databases. Still using ${connection.database}. ${String(error)}`, true)
    } else field('login-error').textContent = String(error)
  } finally {
    connecting = false
    load.removeAttribute('aria-busy')
    load.textContent = 'Connect'
    controls()
    renderList()
    if (!selected.output && status.dataset.error !== 'true') report('')
  }
}

const tableSql = 'SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 500'

function populateTables(c: Connection, result: Result) {
  tables = result.data.map(([value]) => String(value))
  renderList()
  const columns = new Map<string, string[]>()
  editor.complete(tables, columns)
  catalogRequest?.abort()
  catalogRequest = new AbortController()
  const { signal } = catalogRequest
  note.textContent = ''
  note.removeAttribute('aria-busy')
  if (!tables.length) return
  note.textContent = 'Loading column suggestions…'
  note.setAttribute('aria-busy', 'true')
  void Effect.runPromise(
    query(
      c,
      'SELECT table, name FROM system.columns WHERE database = currentDatabase() ORDER BY table, position LIMIT 5000'
    ),
    { signal }
  )
    .then(({ data }) => {
      if (signal.aborted) return
      for (const [table, column] of data) {
        const fields = columns.get(String(table)) ?? []
        fields.push(String(column))
        columns.set(String(table), fields)
      }
      editor.complete(tables, columns)
      note.textContent = data.length === 5000 ? 'Suggestions limited to 5,000 columns.' : ''
    })
    .catch(() => {
      if (!signal.aborted) note.textContent = 'Column suggestions unavailable. Refresh to retry.'
    })
    .finally(() => {
      if (!signal.aborted) note.removeAttribute('aria-busy')
    })
}

async function refreshTables() {
  const c = connection
  if (!c) return
  catalogRequest?.abort()
  catalogRequest = new AbortController()
  const { signal } = catalogRequest
  note.textContent = 'Refreshing tables…'
  note.setAttribute('aria-busy', 'true')
  try {
    const result = await Effect.runPromise(query(c, tableSql), { signal })
    if (!signal.aborted) populateTables(c, result)
  } catch (error) {
    if (!signal.aborted) {
      note.textContent = `Refresh failed. Showing previous tables. ${String(error)}`
      note.removeAttribute('aria-busy')
    }
  }
}

async function apply(c: Connection, sql: string) {
  if (busy() || c !== connection) throw new Error('Review the connection before applying changes.')
  applying = true
  controls()
  try {
    await submit(request(c, sql, { wait_end_of_query: '1' }))
    void refreshTables()
  } finally {
    applying = false
    controls()
  }
}

function start(c: Connection, message: string) {
  const task: Run = { id: crypto.randomUUID(), connection: c }
  active = task
  controls()
  report(message)
  run.setAttribute('aria-busy', 'true')
  const stop = monitor.watch(c, task.id)
  return {
    task,
    finish() {
      stop()
      if (lifecycle.signal.aborted) return
      run.removeAttribute('aria-busy')
      active = undefined
      controls()
      if (task.warning) report(`${status.textContent} · ${task.warning}`, true)
    },
  }
}

cancel.onclick = () => {
  const task = active
  if (!task || task.cancellation) return
  cancel.disabled = true
  report('Requesting query cancellation…')
  task.cancellation = monitor.cancel(task.connection, task.id).catch((error) => {
    task.warning = `Cancel not confirmed. ${String(error)}`
    report(task.warning, true)
    return false
  })
}

async function execute(mode: Output['mode']) {
  const c = connection
  if (busy() || !c) return
  editor.dismissCompletion()
  const statement = editor.statement()
  if (!statement.trim()) return
  if (mode !== 'Results' && !/^\s*(SELECT|WITH)\b/i.test(statement)) {
    report('Select a SELECT or WITH statement for this action.', true)
    return
  }
  const sql =
    mode === 'Results'
      ? statement
      : mode === 'Explain'
      ? `EXPLAIN PLAN indexes=1, actions=1, json=1 ${statement}`
      : `EXPLAIN SYNTAX ${statement}`
  const draft = selected
  if (mode === 'Results' && statement.length <= 65536) {
    history.unshift({ name: statement.slice(0, 120), folder: '', tags: [], sql: statement })
    history.length = Math.min(history.length, 30)
    if (view === 'History') renderList()
  }
  if (mode === 'Results') draft.previous = undefined
  else if (draft.output?.mode === 'Results') draft.previous = draft.output
  draft.problem = undefined
  draft.output = undefined
  showOutput()
  const { task, finish } = start(c, mode === 'Results' ? 'Running…' : 'Analyzing…')
  const settings = draft.settings
  try {
    const outcome = await submit(query(c, sql, task.id, settings).pipe(Effect.result))
    if (await task.cancellation) {
      report('ClickHouse confirmed cancellation.')
      return
    }
    if (outcome._tag === 'Failure') {
      draft.problem = { id: task.id, error: outcome.failure, sql, settings }
    } else {
      draft.output = { result: outcome.success, mode, sql, settings }
      if (mode === 'Results' && /^\s*(CREATE|ALTER|DROP|RENAME|ATTACH|DETACH|TRUNCATE)\b/i.test(sql))
        void refreshTables()
    }
    showOutput()
  } catch (error) {
    if (!lifecycle.signal.aborted) report(String(error), true)
  } finally {
    finish()
  }
}

async function rerun(sql: string, format: string) {
  const output = selected.output
  if (busy() || !connection || !output || output.sql !== sql) throw new Error('Run the query first.')
  const { task, finish } = start(connection, 'Running read-only export…')
  try {
    const bytes = await submit(exportQuery(task.connection, sql, task.id, format, output.settings))
    if (await task.cancellation) throw new Error('ClickHouse confirmed cancellation.')
    report(`Received ${bytes.length} bytes for export.`)
    return bytes
  } catch (error) {
    await task.cancellation
    report(String(error), true)
    throw error
  } finally {
    finish()
  }
}

button('previous-output').onclick = () => {
  if (!selected.previous || busy()) return
  const previous = selected.previous
  selected.problem = undefined
  selected.previous = selected.output
  selected.output = previous
  showOutput()
}
button('executed').onclick = () => {
  if (selected.output) inspectStatement(selected.output)
}

function inspectStatement(output: Pick<Output, 'sql' | 'settings'>) {
  const statement = dialog('statement')
  find(statement, 'pre').textContent = output.sql
  find(statement, 'output').textContent = Object.entries(output.settings)
    .map(([name, value]) => `${name} = ${value}`)
    .join(' · ')
  statement.showModal()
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
  join_algorithm: ['auto', 'hash', 'parallel_hash', 'grace_hash', 'partial_merge', 'full_sorting_merge', 'direct'],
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
  selected.settings = settings
  renderTabs()
  options.close()
}

for (const control of document.querySelectorAll<HTMLButtonElement>('[data-close]'))
  control.onclick = () => control.closest('dialog')?.close()
for (const control of document.querySelectorAll<HTMLButtonElement>('#views button'))
  control.onclick = () => chooseView(control.textContent ?? '')
search.oninput = renderList
button('refresh').onclick = () => void refreshTables()
button('disconnect').onclick = disconnect
button('schema').onclick = objects.showSchema
button('project').onclick = () => dialog('project-dialog').showModal()
button('monitor').onclick = monitor.open
button('format').onclick = () => {
  try {
    editor.format()
  } catch {
    report('Could not format this SQL. Check syntax and dialect.', true)
  }
}
button('save').onclick = save
button('explain').onclick = () => void execute('Explain')
button('validate').onclick = () => void execute('Validate')
run.onclick = () => void execute('Results')
if (!navigator.platform.includes('Mac')) find(run, 'kbd').textContent = 'Ctrl ↵'
button('toggle').onclick = () => {
  const hidden = field('workspace').classList.toggle('collapsed')
  button('toggle').setAttribute('aria-expanded', String(!hidden))
}
function splitter(id: string, side: boolean) {
  const handle = field(id)
  const parent = side ? field('workspace') : find(document, 'main')
  const size = () => (side ? field('sidebar').offsetWidth : field('sql').offsetHeight)
  const limits = () =>
    side
      ? ([210, Math.max(210, Math.min(520, parent.clientWidth - 480))] as const)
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
renderList()
controls()
