/// <reference lib="dom" />
import { Effect } from 'effect'

interface Connection { endpoint: URL; database: string; user: string; password: string }
interface Result { meta: { name: string }[]; data: unknown[][]; rows: number }
const field = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => field<HTMLInputElement>(id)
const status = field<HTMLOutputElement>('status')
const progress = field<HTMLParagraphElement>('progress')
const editor = field<HTMLTextAreaElement>('sql')
const tabBar = field<HTMLDivElement>('tabs')
const historyEntries = field<HTMLDivElement>('history')
const target = field<HTMLParagraphElement>('target')
const tabs = [{ id: 1, draft: editor.value }]
let selected = 1
let nextTab = 2
const history: string[] = []
let connecting = false
let schemaBusy = false
const schemaForm = field<HTMLFormElement>('schema-form')
const schemaPreview = field<HTMLButtonElement>('schema-preview')
const schemaApply = field<HTMLButtonElement>('schema-apply')
const schemaCode = field<HTMLPreElement>('schema-sql')
const schemaTarget = field<HTMLParagraphElement>('schema-target')
const schemaStatus = field<HTMLOutputElement>('schema-status')
let planned: { connection: Connection; sql: string } | undefined
const run = field<HTMLButtonElement>('run')
const cancel = field<HTMLButtonElement>('cancel')
const download = field<HTMLButtonElement>('download')
const downloadJson = field<HTMLButtonElement>('download-json')
const DISPLAY_ROWS = 1000
const RESULT_ROWS = 5000
const tables = field<HTMLDivElement>('tables')
const results = field<HTMLDivElement>('results')
const detail = field<HTMLElement>('table-details')
const detailTitle = field<HTMLElement>('table-title')
const columns = field<HTMLUListElement>('columns')
const definition = field<HTMLPreElement>('definition')
let detailRequest: AbortController | undefined
let connection: Connection | undefined
interface Run { id: string; connection: Connection; cancellation?: Promise<boolean> }
let active: Run | undefined
let displayed: Result | undefined

function report(message: string, error = false) {
  status.textContent = message
  status.dataset.error = String(error)
}

function connectionLabel(c: Connection) {
  return `${c.user} at ${c.endpoint.origin} · database ${c.database}`
}

function refreshSchema() {
  schemaPreview.disabled = !connection || schemaBusy || Boolean(active || connecting)
  schemaApply.disabled = schemaPreview.disabled || !planned || planned.connection !== connection
  schemaForm.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select').forEach((control) => {
    control.disabled = schemaBusy
  })
}

function invalidateSchema() {
  planned = undefined
  schemaCode.textContent = ''
  schemaTarget.textContent = ''
  schemaStatus.textContent = ''
  refreshSchema()
}

function identifier(value: string) {
  if (!value.length || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('Enter a nonempty identifier without control characters.')
  const tick = String.fromCharCode(96)
  return tick + value.replaceAll('\\', '\\\\').replaceAll(tick, '\\' + tick) + tick
}

schemaForm.oninput = invalidateSchema
schemaForm.onsubmit = (event) => {
  event.preventDefault()
  if (!connection || active || connecting || schemaBusy) return
  invalidateSchema()
  try {
    const table = identifier(connection.database) + '.' + identifier(input('schema-table').value)
    const col = identifier(input('schema-column').value)
    const kind = field<HTMLSelectElement>('schema-type').value
    if (!['String','UInt64','Int64','Float64','Date','DateTime','Bool'].includes(kind)) throw new Error('Unsupported column type.')
    const action = field<HTMLSelectElement>('schema-action').value
    const sql = action === 'add'
      ? `ALTER TABLE ${table} ADD COLUMN ${col} ${kind}`
      : `CREATE TABLE ${table} (${col} ${kind}) ENGINE = MergeTree ORDER BY ${col}`
    planned = { connection, sql }
    schemaTarget.textContent = connectionLabel(connection)
    schemaCode.textContent = sql
  } catch (error) {
    schemaStatus.textContent = String(error)
  }
  refreshSchema()
}

schemaApply.onclick = async () => {
  if (!planned || planned.connection !== connection || active || connecting || schemaBusy) return
  const change = planned
  planned = undefined
  schemaBusy = true
  run.disabled = true
  refreshSchema()
  schemaStatus.textContent = 'Applying reviewed change…'
  try {
    await Effect.runPromise(request(change.connection, change.sql, { wait_end_of_query: '1' }))
    schemaStatus.textContent = 'Schema change applied. Reconnect to refresh table names.'
  } catch (error) {
    schemaStatus.textContent = `Schema change not confirmed. Check the target before retrying. ${String(error)}`
  } finally {
    schemaBusy = false
    run.disabled = !connection
    refreshSchema()
  }
}

function clearResult() {
  results.replaceChildren()
  displayed = undefined
  download.disabled = downloadJson.disabled = true
}

function saveDraft() {
  const tab = tabs.find((item) => item.id === selected)
  if (tab) tab.draft = editor.value
}

function selectTab(id: number) {
  if (active || connecting) return
  const tab = tabs.find((item) => item.id === id)
  if (!tab || id === selected) return
  saveDraft()
  selected = id
  editor.value = tab.draft
  clearResult()
  report('')
  renderTabs()
  editor.focus()
}

function renderTabs() {
  tabBar.replaceChildren()
  for (const tab of tabs) {
    const button = document.createElement('button')
    button.textContent = `Query ${tab.id}`
    button.setAttribute('aria-pressed', String(tab.id === selected))
    button.disabled = Boolean(active || connecting)
    button.onclick = () => selectTab(tab.id)
    tabBar.append(button)
  }
  const add = document.createElement('button')
  add.textContent = 'New query tab'
  add.disabled = Boolean(active || connecting || tabs.length >= 10)
  add.onclick = () => {
    const id = nextTab++
    tabs.push({ id, draft: '' })
    selectTab(id)
  }
  tabBar.append(add)
  const close = document.createElement('button')
  close.textContent = 'Close current tab'
  close.disabled = Boolean(active || connecting || tabs.length <= 1)
  close.onclick = () => {
    const index = tabs.findIndex((tab) => tab.id === selected)
    const next = tabs[index - 1] ?? tabs[index + 1]
    if (!next) return
    tabs.splice(index, 1)
    selectTab(next.id)
  }
  tabBar.append(close)
}

function renderHistory() {
  historyEntries.replaceChildren()
  if (!history.length) historyEntries.textContent = 'No queries run in this session.'
  for (const statement of history) {
    const button = document.createElement('button')
    button.textContent = statement.length > 100 ? statement.slice(0, 100) + '…' : statement
    button.disabled = Boolean(active || connecting)
    button.onclick = () => {
      if (active || connecting) return
      editor.value = statement
      saveDraft()
      clearResult()
      report('Restored to editor. Review the current connection before running.')
      editor.focus()
    }
    historyEntries.append(button)
  }
}

function request(c: Connection, sql: string, options: Record<string, string> = {}) {
  return Effect.tryPromise({
    try: async (signal) => {
      const url = new URL(c.endpoint)
      for (const [k,v] of Object.entries({ database: c.database, ...options })) url.searchParams.set(k,v)
      const response = await fetch(url, {
        method: 'POST', credentials: 'omit', redirect: 'error', signal,
        headers: { 'X-ClickHouse-User': c.user, 'X-ClickHouse-Key': c.password },
        body: sql,
      })
      const stream = response.body?.getReader()
      if (!stream) throw new Error('Empty ClickHouse response')
      const decode = new TextDecoder()
      let text = ''
      let bytes = 0
      try {
        for (;;) {
          const chunk = await stream.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > 8 * 1024 * 1024) {
            await stream.cancel()
            throw new Error('Result exceeds the 8 MiB browser limit. Narrow the query.')
          }
          text += decode.decode(chunk.value, { stream: true })
        }
      } finally { stream.releaseLock() }
      text += decode.decode()
      if (!response.ok) throw new Error(text.slice(0, 2048) || `ClickHouse HTTP ${response.status}`)
      return text
    },
    catch: (cause) => cause instanceof TypeError
      ? 'Could not reach ClickHouse. Check the endpoint, TLS, and localhost CORS settings.'
      : cause instanceof Error ? cause.message : String(cause),
  }).pipe(Effect.timeout('40 seconds'))
}

const query = (c: Connection, sql: string, id?: string) =>
  request(c, sql, {
    default_format: 'JSONCompactStrings', max_result_rows: String(RESULT_ROWS),
    max_result_bytes: '4194304', result_overflow_mode: 'throw', max_execution_time: '30',
    wait_end_of_query: '1', ...(id ? { query_id: id } : {}),
  }).pipe(Effect.flatMap((body) => Effect.try({
    try: () => body.trim() ? JSON.parse(body) as Result : { meta: [], data: [], rows: 0 },
    catch: () => 'ClickHouse returned an unexpected result format.',
  })))

function showTable(c: Connection, name: string) {
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller
  detail.hidden = false
  detailTitle.textContent = name
  columns.textContent = 'Loading columns…'
  definition.textContent = 'Loading definition…'
  const options = { param_table: name, max_execution_time: '5' }
  const run = (sql: string) => Effect.runPromise(request(c, sql, options), { signal: controller.signal })

  void run(
    'SELECT name, type, default_kind, default_expression FROM system.columns WHERE database = currentDatabase() AND table = {table:String} ORDER BY position LIMIT 500 FORMAT JSONCompactStrings',
  ).then((body) => {
    if (controller.signal.aborted) return
    const data = (JSON.parse(body) as Result).data
    columns.replaceChildren()
    if (!data.length) columns.textContent = 'No visible columns.'
    for (const [column, type, kind, value] of data) {
      const row = document.createElement('li')
      row.textContent = [column, type, kind, value].filter(Boolean).join(' ')
      columns.append(row)
    }
  }).catch((error: unknown) => {
    if (!controller.signal.aborted) columns.textContent = `Columns unavailable: ${String(error)}`
  })
  void run('SHOW CREATE TABLE {table:Identifier} FORMAT TSVRaw').then((body) => {
    if (!controller.signal.aborted) definition.textContent = body.trim() || 'No definition returned.'
  }).catch((error: unknown) => {
    if (!controller.signal.aborted) definition.textContent = `Definition unavailable: ${String(error)}`
  })
}

function watchProgress(task: Run): () => void {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  progress.hidden = false
  progress.textContent = 'Waiting for query progress…'

  async function poll() {
    try {
      const body = await Effect.runPromise(request(task.connection, `
        SELECT elapsed, read_rows, total_rows_approx
        FROM system.processes WHERE query_id = {target:String} AND is_initial_query = 1
        LIMIT 1 FORMAT JSONCompactStrings`,
      { param_target: task.id, max_execution_time: '3' }), { signal: controller.signal })
      if (controller.signal.aborted || active !== task) return
      const row = (JSON.parse(body) as Result).data[0]
      if (row) {
        const [elapsed, read, estimate] = row
        progress.textContent = `Running ${Number(elapsed).toFixed(1)} s · ${read} rows read${Number(estimate) > 0 ? ` of ~${estimate}` : ''}`
      } else {
        progress.textContent = 'Query progress not visible on this connection.'
      }
      timer = setTimeout(() => { void poll() }, 1000)
    } catch {
      if (!controller.signal.aborted && active === task) progress.textContent = 'Live progress is unavailable on this connection.'
    }
  }

  timer = setTimeout(() => { void poll() }, 400)
  return () => {
    clearTimeout(timer)
    controller.abort()
    progress.hidden = true
    progress.textContent = ''
  }
}

function display(result: Result) {
  if (!Array.isArray(result.meta) || !Array.isArray(result.data)) throw new Error('Unexpected result schema')
  results.replaceChildren()
  if (result.data.length > RESULT_ROWS) throw new Error('Result exceeds 5,000 rows. Narrow the query before running again.')
  displayed = result
  download.disabled = downloadJson.disabled = !result.meta.length
  if (!result.meta.length) return
  const grid = document.createElement('table')
  const header = grid.createTHead().insertRow()
  for (const col of result.meta) {
    const cell = document.createElement('th')
    cell.scope = 'col'
    cell.textContent = col.name
    header.append(cell)
  }
  const body = grid.createTBody()
  for (const row of result.data.slice(0, DISPLAY_ROWS)) {
    const tr = body.insertRow()
    for (const value of row) tr.insertCell().textContent = value == null ? 'NULL' : String(value)
  }
  results.append(grid)
}

field<HTMLFormElement>('connection').onsubmit = async (event) => {
  event.preventDefault()
  if (active || schemaBusy || connecting) return
  run.disabled = true
  connecting = true
  renderTabs()
  renderHistory()
  target.textContent = 'Not connected.'
  const button = (event.submitter as HTMLButtonElement | null)
  if (button) button.disabled = true
  connection = undefined
  invalidateSchema()
  detailRequest?.abort()
  detail.hidden = true
  clearResult()
  tables.textContent = 'Connecting…'
  report('Connecting…')
  try {
    const endpoint = new URL(input('endpoint').value)
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost','127.0.0.1'].includes(endpoint.hostname)))) {
      throw new Error('Use HTTPS or local HTTP, without credentials or URL parameters.')
    }
    const candidate = { endpoint, database: input('database').value, user: input('user').value, password: input('password').value }
    const answer = await Effect.runPromise(query(candidate,
      'SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 500'))
    connection = candidate
    input('password').value = ''
    tables.replaceChildren()
    if (!answer.data.length) tables.textContent = 'No visible tables in this database.'
    for (const [value] of answer.data) {
      const name = String(value)
      const table = document.createElement('button')
      table.textContent = name
      table.onclick = () => {
        editor.value = 'SELECT * FROM `' + name.replaceAll('\\', '\\\\').replaceAll('`', '\\`') + '` LIMIT 100'
        showTable(candidate, name)
        editor.focus()
      }
      tables.append(table)
    }
    target.textContent = `Connected as ${connectionLabel(candidate)}`
    report('Connected.')
  } catch (error) {
    tables.textContent = 'Not connected.'
    report(String(error), true)
  } finally {
    connecting = false
    renderTabs()
    renderHistory()
    run.disabled = !connection
    refreshSchema()
    if (button) button.disabled = false
  }
}

run.onclick = async () => {
  if (!connection || active || connecting || schemaBusy || !editor.value.trim()) return
  const statement = editor.value
  saveDraft()
  if (statement.length <= 65_536) {
    history.unshift(statement)
    history.length = Math.min(history.length, 30)
  }
  const task: Run = { id: crypto.randomUUID(), connection }
  active = task
  refreshSchema()
  run.disabled = true
  cancel.disabled = false
  clearResult()
  renderTabs()
  renderHistory()
  report('Running…')
  const stopProgress = watchProgress(task)
  try {
    const result = await Effect.runPromise(query(task.connection, statement, task.id))
    if (await task.cancellation) { report('ClickHouse confirmed cancellation.'); return }
    display(result)
    report(result.meta.length
      ? `${Math.min(result.data.length, DISPLAY_ROWS)} of ${result.data.length} received row(s) shown.`
      : 'Statement completed.')
  } catch (error) {
    if (await task.cancellation) report('ClickHouse confirmed cancellation.')
    else {
      const message = String(error)
      report(/TOO_MANY_ROWS_OR_BYTES|Limit for result exceeded/i.test(message)
        ? 'Result exceeded the 5,000-row or 4 MiB server limit. Narrow the query before running again.'
        : message, true)
    }
  }
  finally {
    stopProgress()
    active = undefined
    refreshSchema()
    run.disabled = false
    cancel.disabled = true
    renderTabs()
    renderHistory()
  }
}

cancel.onclick = () => {
  const task = active
  if (!task || task.cancellation) return
  cancel.disabled = true
  report('Requesting query cancellation…')
  task.cancellation = cancelQuery(task)
}

async function cancelQuery(task: Run): Promise<boolean> {
  try {
    const answer = await Effect.runPromise(request(task.connection,
      'KILL QUERY WHERE query_id = {target:String} SYNC FORMAT JSONCompact',
      { param_target: task.id }))
    if (answer.trim()) {
      const reply = JSON.parse(answer) as { data: unknown[][] }
      if (!reply.data.some((row) => row.includes('finished'))) throw new Error('ClickHouse did not confirm cancellation.')
    } else throw new Error('ClickHouse returned no cancellation confirmation.')
    return true
  } catch (error) {
    if (active === task) report('Cancel not confirmed: ' + String(error), true)
    return false
  }
}

const csv = (value: unknown) => {
  const text = value == null ? '' : String(value)
  return '"' + (/^[\s]*[=+\-@]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"'
}
download.onclick = () => {
  if (!displayed) return
  const content = [displayed.meta.map((col) => csv(col.name)), ...displayed.data.map((row) => row.map(csv))]
    .map((row) => row.join(',')).join('\r\n')
  save(content, 'chkit-results.csv', 'text/csv;charset=utf-8')
}
downloadJson.onclick = () => {
  if (displayed) save(JSON.stringify(displayed), 'chkit-results.json', 'application/json;charset=utf-8')
}
function save(content: string, name: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const link = document.createElement('a')
  link.download = name
  link.href = url
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

renderTabs()
renderHistory()
