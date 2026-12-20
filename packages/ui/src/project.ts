import { find } from './dom.js'
import { Effect } from 'effect'
import { type Connection, query } from './client.js'

interface Field {
  name: string
  type: string
}
interface SnapshotTable {
  name: string
  columns: Field[]
}

export function readTables(source: string, database: string): SnapshotTable[] {
  const snapshot = JSON.parse(source)
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.definitions))
    throw new Error('Expected a CHKit v1 snapshot.')
  const tables: SnapshotTable[] = []
  for (const item of snapshot.definitions) {
    if (item?.kind !== 'table' || item.database !== database) continue
    if (
      typeof item.name !== 'string' ||
      !Array.isArray(item.columns) ||
      !item.columns.every((column: Field) => typeof column?.name === 'string' && typeof column.type === 'string')
    ) {
      throw new Error('Invalid snapshot table.')
    }
    tables.push({ name: item.name, columns: item.columns.map(({ name, type }: Field) => ({ name, type })) })
  }
  return tables
}

export function compareColumns(tables: SnapshotTable[], live: unknown[][]) {
  const catalog = new Map<string, Map<string, string>>()
  for (const [table, column, type] of live) {
    const fields = catalog.get(String(table)) ?? new Map<string, string>()
    fields.set(String(column), String(type))
    catalog.set(String(table), fields)
  }
  const lines: string[] = []
  for (const table of tables) {
    const fields = catalog.get(table.name)
    if (!fields) {
      lines.push(`${table.name} · missing or not visible`)
      continue
    }
    for (const column of table.columns) {
      const current = fields.get(column.name)
      if (current !== column.type)
        lines.push(
          `${table.name}.${column.name} · snapshot ${column.type} · live ${current ?? 'missing or not visible'}`
        )
      fields.delete(column.name)
    }
    for (const [name, type] of fields) lines.push(`${table.name}.${name} · live only · ${type}`)
  }
  return lines
}

export function setupProject(
  dialog: HTMLDialogElement,
  current: () => Connection | undefined,
  openSql: (sql: string) => boolean
) {
  const files = find(dialog, 'input')
  const compare = find(dialog, 'button.primary')
  const output = find(dialog, 'output')
  const code = find(dialog, 'pre')
  let pending: AbortController | undefined
  function reset() {
    pending?.abort()
    code.textContent = files.value = output.textContent = ''
  }
  dialog.onclose = reset
  files.onchange = () => {
    code.textContent = output.textContent = ''
    compare.textContent = files.files?.[0]?.name.endsWith('.sql') ? 'Open in new tab' : 'Compare columns'
  }
  find(dialog, 'form').onsubmit = async (event) => {
    event.preventDefault()
    const file = files.files?.[0]
    const c = current()
    if (!file || !c || files.disabled) return
    const controller = new AbortController()
    pending = controller
    files.disabled = true
    code.textContent = ''
    compare.setAttribute('disabled', '')
    output.setAttribute('aria-busy', 'true')
    output.textContent = 'Reading local file…'
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error('Choose a file up to 4 MiB.')
      const source = await file.text()
      if (controller.signal.aborted) return
      if (file.name.endsWith('.sql')) {
        if (!openSql(source)) throw new Error('Close a query tab first.')
        dialog.close()
        return
      }
      const tables = readTables(source, c.database)
      if (!tables.length) throw new Error(`No snapshot tables for ${c.database}. Check the active database.`)
      output.textContent = 'Reading visible columns…'
      const live = await Effect.runPromise(
        query(c, 'SELECT table, name, type FROM system.columns WHERE database = currentDatabase() LIMIT 5000'),
        { signal: controller.signal }
      )
      if (controller.signal.aborted || current() !== c) return
      if (live.data.length >= 5000)
        throw new Error('Catalog reached 5,000 columns. Use chkit drift for this database.')
      const lines = compareColumns(tables, live.data)
      output.textContent = `${c.database} · ${tables.length} snapshot tables · ${lines.length} ${
        lines.length === 1 ? 'difference' : 'differences'
      }`
      code.textContent = lines.join('\n')
    } catch (error) {
      if (!controller.signal.aborted) output.textContent = String(error)
    } finally {
      if (pending === controller) {
        files.disabled = false
        compare.removeAttribute('disabled')
        output.removeAttribute('aria-busy')
      }
    }
  }
  return { reset }
}
