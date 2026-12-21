/// <reference lib="dom" />
import { Effect } from 'effect'
import { type Result, valueText } from './client.js'
import { find } from './dom.js'

interface GridOptions {
  root: HTMLElement
  tools: HTMLElement
  rerun: (statement: string, format: string) => Promise<Uint8Array>
  target?: () => string
}

const receivedFormats = {
  CSV: ['csv', 'text/csv'],
  TSV: ['tsv', 'text/tab-separated-values'],
  JSON: ['json', 'application/json'],
  JSONEachRow: ['jsonl', 'application/x-ndjson'],
} as const
type ReceivedFormat = keyof typeof receivedFormats
const numeric = /^(?:(?:Nullable|LowCardinality)\()*(?:U?Int|Float|Decimal|BFloat)/

function spreadsheetCell(value: unknown, format: 'CSV' | 'TSV', type = '') {
  if (value == null) return '\\N'
  const raw = valueText(value)
  // Keep signed numbers usable as numbers. Neither a numeric type nor a leading minus
  // alone is enough to exempt a cell from formula protection.
  const signedNumber = numeric.test(type) && /^-\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
  const safe = !signedNumber && /^[\s\p{Cc}]*[=+@＝＋－＠-]/u.test(raw) ? `'${raw}` : raw
  if (format === 'CSV') return `"${safe.replaceAll('"', '""')}"`
  return safe.replaceAll('\\', '\\\\').replaceAll('\t', '\\t').replaceAll('\r', '\\r').replaceAll('\n', '\\n')
}

// Bound serialized bytes independently. JSONEachRow in particular repeats every name on every row.
export function receivedText(result: Result, format: ReceivedFormat, limit = 16 * 1024 * 1024) {
  const encoder = new TextEncoder()
  const lines: string[] = []
  const separator = format === 'CSV' ? '\r\n' : '\n'
  function append(text: string) {
    limit -= encoder.encode(text).length + (lines.length ? separator.length : 0)
    if (limit < 0) throw new Error('Export exceeds 16 MiB. Select fewer columns or rows and try again.')
    lines.push(text)
  }

  const names = result.meta.map((column) => column.name)
  if (format === 'JSON') {
    append(JSON.stringify(result))
  } else if (format === 'JSONEachRow') {
    if (new Set(names).size !== names.length) {
      throw new Error('JSONEachRow needs unique column names. Use aliases or download JSON instead.')
    }
    for (const row of result.data) {
      append(JSON.stringify(Object.fromEntries(names.map((name, i) => [name, row[i]]))))
    }
  } else {
    const delimiter = format === 'CSV' ? ',' : '\t'
    append(names.map((name) => spreadsheetCell(name, format)).join(delimiter))
    for (const row of result.data) {
      append(row.map((value, i) => spreadsheetCell(value, format, result.meta[i]?.type)).join(delimiter))
    }
  }
  return lines.join(separator)
}

// A conservative UX filter, never the security boundary. The request also enforces
// readonly=1 and the normal execution/response limits on the original statement.
export function canRerun(statement: string) {
  const sql = statement.trim().replace(/;$/, '')
  return (
    /^(SELECT|WITH)\b/i.test(sql) &&
    /\bSELECT\b/i.test(sql) &&
    !/;|\b(FORMAT|SETTINGS|INTO|INSERT|DELETE|UPDATE|ALTER|DROP|CREATE|KILL)\b/i.test(sql)
  )
}

export function checkBinary(bytes: Uint8Array, format: 'Avro' | 'Parquet') {
  const magic = (offset: number) => String.fromCharCode(...bytes.slice(offset, offset + 4))
  const ok =
    format === 'Avro'
      ? bytes.length >= 21 && magic(0) === 'Obj\x01'
      : bytes.length >= 12 && magic(0) === 'PAR1' && magic(bytes.length - 4) === 'PAR1'
  if (!ok) throw new Error(`The response does not look like ${format}. No file was saved.`)
}

function save(content: BlobPart, ext: string, type: string) {
  const link = document.createElement('a')
  link.download = `chkit-results.${ext}`
  link.href = URL.createObjectURL(new Blob([content], { type }))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function createExporter({ rerun, target }: GridOptions, notify: (message: string) => void) {
  const dialog = document.createElement('dialog')
  dialog.className = 'stack grid-dialog'
  dialog.setAttribute('aria-label', 'Export results')
  dialog.innerHTML = `
    <header><h2>Export results</h2><button>Close</button></header>
    <p class="grid-count"></p>
    <div class="toolbar"></div>
    <small class="muted">JSON preserves the ClickHouse response structure. CSV and TSV use \\N for NULL and prefix potential formulas with an apostrophe. TSV escapes tabs and line breaks. Files are limited to 16 MiB.</small>
    <details>
      <summary>Run again for Parquet or Avro</summary>
      <div class="stack">
        <p>This sends the original SQL again in read-only mode. Data can change and the query may incur costs. Limits apply at 5,000 rows, 4 MiB of results and an 8 MiB response.</p>
        <strong></strong><pre></pre>
        <div class="toolbar">
          <select aria-label="Server format"><option>Parquet</option><option>Avro</option></select>
          <button class="primary">Run again and download</button>
        </div>
      </div>
    </details>
    <small class="muted grid-restriction">Parquet and Avro require a single SELECT or WITH query without custom settings, output clauses or write keywords.</small>
    <div role="status" aria-live="polite"></div>`
  document.body.append(dialog)
  const details = find(dialog, 'details')
  const format = find(dialog, 'select')
  const confirm = find(details, 'button')
  const status = find<HTMLElement>(dialog, '[role=status]')
  const close = find(dialog, 'button')
  close.onclick = () => dialog.close()
  let displayed: { result: Result; statement: string } | undefined
  let busy = false
  let exporting = false

  function refresh() {
    for (const button of Array.from(dialog.querySelectorAll('button'))) {
      if (button !== close) button.disabled = !displayed || busy || exporting
    }
    format.disabled = busy || exporting
    confirm.setAttribute('aria-busy', String(exporting))
    confirm.textContent = exporting ? 'Downloading…' : 'Run again and download'
  }

  for (const name of Object.keys(receivedFormats) as ReceivedFormat[]) {
    const button = document.createElement('button')
    button.id = name === 'CSV' ? 'download' : `download-${name.toLowerCase()}`
    button.textContent = name
    button.setAttribute('aria-label', `Download received ${name}`)
    button.onclick = () => {
      if (!displayed || busy || exporting) return
      try {
        const [ext, mime] = receivedFormats[name]
        save(receivedText(displayed.result, name), ext, mime)
        status.textContent = ''
        dialog.close()
      } catch (error) {
        status.textContent = String(error)
      }
    }
    find(dialog, '.toolbar').append(button)
  }

  confirm.onclick = async () => {
    const source = displayed
    const kind = format.value
    if (
      !source ||
      busy ||
      exporting ||
      !details.open ||
      !canRerun(source.statement) ||
      (kind !== 'Parquet' && kind !== 'Avro')
    )
      return
    exporting = true
    refresh()
    status.textContent = 'Running query… Close this dialog to access query cancellation.'
    try {
      const bytes = await rerun(source.statement, kind)
      if (source !== displayed) return
      checkBinary(bytes, kind)
      save(
        new Uint8Array(bytes),
        kind.toLowerCase(),
        kind === 'Avro' ? 'application/avro' : 'application/vnd.apache.parquet'
      )
      status.textContent = ''
      dialog.close()
    } catch (error) {
      if (source !== displayed) return
      status.textContent = String(error)
      if (!dialog.open) notify('Export failed. Open Export for details.')
    } finally {
      exporting = false
      refresh()
    }
  }

  return {
    dispose: () => dialog.remove(),
    open() {
      if (!displayed || busy || exporting) return
      const { result, statement } = displayed
      find(
        dialog,
        '.grid-count'
      ).textContent = `Download all ${result.data.length.toLocaleString()} received rows in original order. Grid filters only affect Copy page.`
      details.open = false
      details.hidden = !canRerun(statement)
      find<HTMLElement>(dialog, '.grid-restriction').hidden = !details.hidden
      find(details, 'strong').textContent = target?.() ?? ''
      find(details, 'pre').textContent = statement
      dialog.showModal()
    },
    setBusy(value: boolean) {
      busy = value
      refresh()
    },
    setResult(result?: Result, statement = '') {
      displayed = result && { result, statement }
      dialog.close()
      status.textContent = ''
      find(dialog, '.grid-count').textContent = ''
      find(details, 'strong').textContent = ''
      find(details, 'pre').textContent = ''
      refresh()
    },
  }
}

// Compare the quoted integer and decimal digits before considering a floating-point fallback.
export function compareValues(a: unknown, b: unknown, type = '') {
  if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1
  const x = valueText(a)
  const y = valueText(b)
  if (numeric.test(type)) {
    const decimal = /^([+-]?)(\d{1,80})(?:\.(\d{0,80}))?$/
    const left = decimal.exec(x)
    const right = decimal.exec(y)
    if (left && right) {
      const digits = (m: RegExpExecArray) => BigInt(`${m[1]}${m[2]}${(m[3] ?? '').padEnd(80, '0')}`)
      const delta = digits(left) - digits(right)
      return delta < 0n ? -1 : delta > 0n ? 1 : 0
    }
    const delta = Number(x) - Number(y)
    if (!Number.isNaN(delta)) return delta
  }
  return x < y ? -1 : x > y ? 1 : 0
}

export function fittedWidths(result: Result, available: number) {
  const sample = result.data.slice(0, 100)
  const widths = result.meta.map(({ name, type }, i) => {
    const longest = Math.max(name.length + 2, type?.length ?? 0, ...sample.map((row) => valueText(row[i]).length))
    return Math.max(72, Math.min(1400, 28 + longest * 8))
  })
  // Preserve narrow columns and share the remaining viewport among long text fields.
  const sorted = widths.map((width, index) => ({ width, index })).sort((a, b) => a.width - b.width)
  for (const [rank, { width, index }] of sorted.entries()) {
    const size = Math.min(width, Math.max(400, Math.floor(available / (widths.length - rank))))
    widths[index] = size
    available -= size
  }
  return widths
}

function createTable(result: Result, available: number, sort: (index: number) => void) {
  const table = document.createElement('table')
  table.className = 'result-table'
  table.setAttribute('aria-label', 'Received rows')
  const colgroup = table.appendChild(document.createElement('colgroup'))
  const header = table.createTHead().insertRow()
  const widths = fittedWidths(result, available)
  const fit = () => {
    table.style.width = `${widths.reduce((a, b) => a + b, 0)}px`
  }
  fit()
  for (const [i, { name, type }] of result.meta.entries()) {
    const col = colgroup.appendChild(document.createElement('col'))
    const original = widths[i] ?? 100
    col.style.width = `${original}px`
    const th = header.appendChild(document.createElement('th'))
    th.scope = 'col'
    const button = th.appendChild(document.createElement('button'))
    button.title = `${name} · ${type ?? ''} · Sort, or use Shift + ← / → to resize`
    button.setAttribute('aria-label', `Sort by ${name}`)
    button.textContent = name
    if (numeric.test(type ?? '')) button.style.textAlign = 'right'
    button.appendChild(document.createElement('small')).textContent = type ?? ''
    button.onclick = () => sort(i)

    const resize = (width: number) => {
      const px = Math.max(64, Math.min(3000, width))
      widths[i] = px
      col.style.width = `${px}px`
      fit()
    }
    button.onkeydown = (event) => {
      if (!event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault()
      resize((widths[i] ?? original) + (event.key === 'ArrowLeft' ? -24 : 24))
    }
    const handle = th.appendChild(document.createElement('span'))
    handle.title = 'Drag to resize · Double-click to fit'
    handle.ondblclick = () => resize(original)
    handle.onpointerdown = (event) => {
      event.preventDefault()
      const start = event.clientX
      const width = widths[i] ?? original
      handle.setPointerCapture(event.pointerId)
      handle.onpointermove = (move) => resize(width + move.clientX - start)
      handle.onlostpointercapture = () => {
        handle.onpointermove = null
      }
    }
  }

  const body = table.createTBody()
  function update(rows: unknown[][], column: number, ascending: boolean) {
    for (const th of Array.from(header.cells)) {
      if (th.cellIndex === column) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending')
      else th.removeAttribute('aria-sort')
    }
    body.replaceChildren()
    const cells = document.createDocumentFragment()
    for (const row of rows) {
      const tr = cells.appendChild(document.createElement('tr'))
      for (const [i, value] of row.entries()) {
        const td = tr.insertCell()
        const text = value === '' ? '""' : valueText(value)
        td.textContent = text.length > 2000 ? `${text.slice(0, 2000)}…` : text
        td.title = 'Click or press Enter to inspect the full cell'
        if (value == null || value === '') {
          td.className = 'muted'
          td.setAttribute('aria-label', value === '' ? 'Empty string' : 'SQL NULL')
        } else if (numeric.test(result.meta[i]?.type ?? '')) td.style.textAlign = 'right'
      }
    }
    body.append(cells)
    const first = body.rows[0]?.cells[0]
    if (first) first.tabIndex = 0
  }
  return { table, update }
}

function createInspector() {
  const dialog = document.createElement('dialog')
  dialog.className = 'stack grid-dialog'
  const id = crypto.randomUUID()
  dialog.setAttribute('aria-labelledby', id)
  dialog.innerHTML = `<header><h2 id="${id}"></h2><button>Close</button></header><pre tabindex="0"></pre>`
  document.body.append(dialog)
  const title = find(dialog, 'h2')
  const text = find(dialog, 'pre')
  find(dialog, 'button').onclick = () => dialog.close()
  dialog.onclose = () => {
    text.textContent = title.textContent = ''
  }

  function bind(table: HTMLTableElement, meta: Result['meta'], rows: () => unknown[][]) {
    const inspect = (cell: HTMLTableCellElement) => {
      const tr = cell.closest('tr')
      if (!tr) return
      const column = meta[cell.cellIndex]
      const value = rows()[tr.sectionRowIndex]?.[cell.cellIndex]
      const label = value == null ? 'SQL NULL' : value === '' ? 'Empty string' : ''
      title.textContent = [column?.name, column?.type, label].filter(Boolean).join(' · ')
      text.textContent = valueText(value)
      dialog.showModal()
    }
    table.onclick = (event) => {
      if (
        event.target instanceof HTMLTableCellElement &&
        event.target.tagName === 'TD' &&
        !document.getSelection()?.toString()
      )
        inspect(event.target)
    }
    table.onkeydown = (event) => {
      const cell = event.target
      if (!(cell instanceof HTMLTableCellElement)) return
      const tr = cell.closest('tr')
      if (!tr) return
      if (event.key === 'Enter') {
        event.preventDefault()
        return inspect(cell)
      }
      const offsets: Record<string, [number, number]> = {
        ArrowLeft: [0, -1],
        ArrowRight: [0, 1],
        ArrowUp: [-1, 0],
        ArrowDown: [1, 0],
      }
      const offset = offsets[event.key]
      if (!offset) return
      const next = table.tBodies[0]?.rows[tr.sectionRowIndex + offset[0]]?.cells[cell.cellIndex + offset[1]]
      if (!next) return
      event.preventDefault()
      cell.tabIndex = -1
      next.tabIndex = 0
      next.focus()
    }
  }
  return { bind, close: () => dialog.close(), dispose: () => dialog.remove() }
}

export function setupGrid(options: GridOptions) {
  return Effect.acquireRelease(
    Effect.sync(() => createGrid(options)),
    (grid) => Effect.sync(grid.dispose)
  )
}

function createGrid(options: GridOptions) {
  const { root, tools } = options
  tools.innerHTML = `
    <button id="grid-json" aria-pressed="false" title="Page as compact JSON">JSON</button>
    <button id="grid-copy" title="Copy visible rows as escaped TSV with headers">Copy page</button>
    <button id="grid-export">Export</button>`
  const wrapper = document.createElement('div')
  wrapper.className = 'result-grid'
  wrapper.innerHTML = `
    <div class="grid-scroll" tabindex="0" role="region" aria-label="Query results"></div>
    <div class="grid-note" role="status" aria-live="polite"></div>
    <div class="grid-footer">
      <select id="grid-filter" aria-label="Filter column"></select>
      <select id="grid-operator" aria-label="Match rule">
        <option value="contains">Contains</option><option value="equals">Equals</option>
        <option value="lt">Less than</option><option value="gt">Greater than</option>
        <option value="null">Is NULL</option><option value="value">Not NULL</option>
        <option value="empty">Is empty string</option>
      </select>
      <input type="search" id="grid-search" placeholder="Filter rows" aria-label="Filter received rows" autocomplete="off">
      <span class="grid-range" role="status" aria-live="polite"></span>
      <select id="grid-page-size" aria-label="Rows per page"></select>
      <button id="grid-prev" aria-label="Previous page">‹</button><button id="grid-next" aria-label="Next page">›</button>
    </div>`

  const viewport = find<HTMLElement>(wrapper, '.grid-scroll')
  const note = find<HTMLElement>(wrapper, '.grid-note')
  const range = find<HTMLElement>(wrapper, '.grid-range')
  const pageSize = find<HTMLSelectElement>(wrapper, '#grid-page-size')
  const prev = find<HTMLButtonElement>(wrapper, '#grid-prev')
  const next = find<HTMLButtonElement>(wrapper, '#grid-next')
  const column = find<HTMLSelectElement>(wrapper, '#grid-filter')
  const operator = find<HTMLSelectElement>(wrapper, '#grid-operator')
  const search = find<HTMLInputElement>(wrapper, '#grid-search')
  const json = find<HTMLButtonElement>(tools, '#grid-json')
  const copy = find<HTMLButtonElement>(tools, '#grid-copy')
  const download = find<HTMLButtonElement>(tools, '#grid-export')
  const exporter = createExporter(options, (message) => {
    note.textContent = message
  })
  const inspector = createInspector()

  function clear() {
    exporter.setResult()
    inspector.close()
    viewport.replaceChildren()
    root.replaceChildren()
    column.replaceChildren()
    tools.hidden = true
    search.value = note.textContent = range.textContent = ''
    json.onclick = copy.onclick = next.onclick = prev.onclick = null
    copy.removeAttribute('aria-busy')
    column.onchange = pageSize.onchange = operator.onchange = search.oninput = null
    download.onclick = null
  }

  function display(result: Result, statement: string) {
    clear()
    if (!result.meta.length) return
    if (result.data.length > 5000)
      throw new Error('Result exceeds 5,000 rows. Narrow the query before running again.')
    if (result.meta.length > 1000)
      throw new Error('Result exceeds 1,000 columns. Select fewer columns and try again.')

    root.append(wrapper)
    tools.hidden = false
    exporter.setResult(result, statement)
    download.onclick = exporter.open
    column.add(new Option('All columns', '-1'))
    for (const [i, col] of result.meta.entries()) column.add(new Option(col.name, String(i)))
    pageSize.replaceChildren()
    for (const size of [50, 100, 500, 1000]) {
      if (size * result.meta.length <= 50_000) pageSize.add(new Option(String(size), String(size)))
    }
    pageSize.selectedIndex = Math.min(1, pageSize.length - 1)
    operator.value = 'contains'
    let asJson = false
    let sorted = -1
    let ascending = true
    let start = 0
    let filtered = result.data
    let page: Result['data'] = []
    const grid = createTable(result, viewport.clientWidth, (index) => {
      if (sorted === index && !ascending) sorted = -1
      else {
        ascending = sorted !== index
        sorted = index
      }
      filter()
    })
    inspector.bind(grid.table, result.meta, () => page)

    function render() {
      const size = Number(pageSize.value)
      page = filtered.slice(start, start + size)
      note.textContent = ''
      range.textContent = filtered.length ? `${start + 1}–${start + page.length} of ${filtered.length}` : '0 rows'
      prev.disabled = start === 0
      next.disabled = start + size >= filtered.length
      copy.disabled = page.length === 0 || copy.hasAttribute('aria-busy')
      json.setAttribute('aria-pressed', String(asJson))
      if (asJson) {
        const pre = document.createElement('pre')
        pre.textContent = JSON.stringify({ meta: result.meta, data: page }, null, 2)
        viewport.replaceChildren(pre)
      } else {
        if (!grid.table.isConnected) viewport.replaceChildren(grid.table)
        grid.update(page, sorted, ascending)
      }
      if (!page.length) {
        const empty = document.createElement('div')
        empty.className = 'grid-empty muted'
        empty.textContent = result.data.length
          ? 'No matching rows. Change the filter.'
          : 'The query returned no rows.'
        viewport.querySelector('.grid-empty')?.remove()
        viewport.append(empty)
      } else viewport.querySelector('.grid-empty')?.remove()
      viewport.scrollTop = 0
    }

    function filter() {
      const i = Number(column.value)
      operator.hidden = i < 0
      const rule = i < 0 ? 'contains' : operator.value
      search.disabled = rule === 'null' || rule === 'value' || rule === 'empty'
      const term = search.value.toLowerCase()
      function matches(value: unknown) {
        if (rule === 'null') return value == null
        if (rule === 'value') return value != null
        if (rule === 'empty') return value === ''
        if (rule === 'contains') return valueText(value).toLowerCase().includes(term)
        if (value == null) return false
        const delta = compareValues(value, search.value, result.meta[i]?.type)
        return rule === 'lt' ? delta < 0 : rule === 'gt' ? delta > 0 : delta === 0
      }
      filtered =
        !term && !search.disabled
          ? result.data
          : result.data.filter((row) => (i < 0 ? row.some(matches) : matches(row[i])))
      if (sorted >= 0) {
        const type = result.meta[sorted]?.type
        filtered = filtered
          .slice()
          .sort((a, b) => compareValues(a[sorted], b[sorted], type) * (ascending ? 1 : -1))
      }
      start = 0
      render()
    }

    prev.onclick = () => {
      start -= Number(pageSize.value)
      render()
    }
    next.onclick = () => {
      start += Number(pageSize.value)
      render()
    }
    json.onclick = () => {
      asJson = !asJson
      render()
    }
    copy.onclick = async () => {
      const owner = copy.onclick
      const source = page
      copy.disabled = true
      copy.setAttribute('aria-busy', 'true')
      try {
        await navigator.clipboard.writeText(receivedText({ ...result, data: source }, 'TSV'))
        if (page === source && copy.onclick === owner) note.textContent = 'Copied page as TSV with headers.'
      } catch {
        if (page === source && copy.onclick === owner)
          note.textContent = 'Could not copy. Check clipboard access or use Export.'
      } finally {
        if (copy.onclick === owner) {
          copy.removeAttribute('aria-busy')
          copy.disabled = page.length === 0
        }
      }
    }
    column.onchange = pageSize.onchange = operator.onchange = search.oninput = filter
    filter()
  }

  clear()
  return {
    clear,
    display,
    dispose() {
      clear()
      tools.replaceChildren()
      exporter.dispose()
      inspector.dispose()
    },
    setBusy(busy: boolean) {
      download.disabled = busy
      exporter.setBusy(busy)
    },
  }
}
