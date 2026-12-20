import { find } from './dom.js'
import type { Connection } from './client.js'

export interface Entry {
  name: string
  folder: string
  tags: string[]
  sql?: string
  tableScope?: string
}

const key = 'chkit.workbench.library.v1'
export function matches(entry: Entry, search: string) {
  const name = entry.name.toLowerCase()
  const folder = entry.folder.toLowerCase()
  const tags = entry.tags.map((tag) => tag.toLowerCase())
  return search
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => {
      if (term.startsWith('tag:')) return tags.includes(term.slice(4))
      if (term.startsWith('folder:')) return folder.startsWith(term.slice(7))
      return [name, folder, ...tags, entry.sql?.toLowerCase()].some((value) => value?.includes(term))
    })
}

export function parseLibrary(raw: string | null): Entry[] {
  const data = raw === null ? [] : JSON.parse(raw)
  if (
    !Array.isArray(data) ||
    data.length > 500 ||
    !data.every(
      (item) =>
        typeof item?.name === 'string' &&
        typeof item.folder === 'string' &&
        Array.isArray(item.tags) &&
        item.tags.every((t: unknown) => typeof t === 'string') &&
        ((typeof item.sql === 'string' && item.tableScope === undefined) ||
          (typeof item.tableScope === 'string' && item.sql === undefined))
    )
  ) {
    throw new Error('Unrecognized library format.')
  }
  return data
}

export function checkEntry(entry: Entry, password?: string) {
  const text = [entry.name, entry.folder, ...entry.tags, entry.sql ?? ''].join('\n')
  if (
    (password && text.includes(password)) ||
    /\b(password|identified\s+(with|by)|secret|access_key|api[_-]?key|token|authorization|bearer|private[_-]?key)\b|:\/\/[^/\s]+@|\b(s3|url|remoteSecure|remote|mysql|postgresql|azureBlobStorage)\s*\(/i.test(
      text
    )
  ) {
    throw new Error('Possible credentials in this entry. Remove sensitive values before saving.')
  }
  if (!entry.name || (entry.sql !== undefined && !entry.sql.trim())) throw new Error('Enter a name and SQL.')
  if (text.length > 65536) throw new Error('Entries are limited to 65,536 characters.')
}

function scope(c: Connection) {
  return JSON.stringify([c.endpoint.origin, c.database])
}

export function setupLibrary(
  dialog: HTMLDialogElement,
  current: () => Connection | undefined,
  signal: AbortSignal,
  redraw: (before?: Entry, after?: Entry, fromEditor?: boolean) => void
) {
  const name = find<HTMLInputElement>(dialog, '#entry-name')
  const folder = find<HTMLInputElement>(dialog, '#entry-folder')
  const tags = find<HTMLInputElement>(dialog, '#entry-tags')
  const remove = find<HTMLButtonElement>(dialog, '#entry-remove')
  const title = find(dialog, 'h2')
  const output = find(dialog, 'output')
  const warning = find(dialog, 'p')
  const preview = find(dialog, 'pre')
  const form = find(dialog, 'form')
  const notice = find(document, '#storage-error')
  let entries: Entry[] = []

  function read() {
    try {
      entries = parseLibrary(localStorage.getItem(key))
      notice.textContent = ''
    } catch {
      entries = []
      notice.textContent = 'Local library unavailable. Check site storage permissions and reload.'
    }
  }
  read()
  window.addEventListener(
    'storage',
    (event) => {
      if (!event.key || event.key === key) {
        read()
        redraw()
      }
    },
    { signal }
  )

  function edit(original: Entry | undefined, sql?: string, table?: string) {
    const connection = current()
    const previous = entries
    const saved = original && entries.includes(original) ? original : undefined
    const isTable = table !== undefined
    title.textContent = isTable ? 'Organize table' : saved ? 'Edit saved query' : 'Save query'
    warning.textContent = isTable
      ? 'Stores the table name, database, endpoint origin and labels in this browser.'
      : 'Stores the SQL and labels as plain text in this browser on this port. Never save credentials or sensitive data. Use a fixed port to return to this library.'
    name.value = table ?? saved?.name ?? ''
    name.readOnly = isTable
    folder.value = saved?.folder ?? ''
    tags.value = saved?.tags.join(', ') ?? ''
    remove.hidden = !saved
    output.textContent = ''
    preview.textContent = sql ?? saved?.sql ?? ''
    preview.hidden = isTable
    const choices = find(dialog, 'datalist')
    choices.replaceChildren(
      ...Array.from(
        new Set(entries.map((entry) => entry.folder).filter(Boolean)),
        (value) => new Option(value, value)
      )
    )
    function commit(entry?: Entry) {
      try {
        if (notice.textContent) throw new Error('Library unavailable. Existing storage has been left intact.')
        if (previous !== entries)
          throw new Error('Library changed in another tab. Close and reopen this form.')
        const next = entries.filter((item) => item !== saved)
        if (entry) {
          checkEntry(entry, connection?.password)
          if (next.length >= 500) throw new Error('Local library full. Remove an entry to make space.')
          if (
            next.some(
              (other) =>
                other.name === entry.name &&
                other.tableScope === entry.tableScope &&
                (isTable || entry.folder === other.folder)
            )
          )
            throw new Error('That name is already in use.')
          next.push(entry)
        }
        localStorage.setItem(key, JSON.stringify(next))
        entries = next
        dialog.close()
        redraw(saved, entry, sql !== undefined)
      } catch (error) {
        output.textContent =
          error instanceof DOMException
            ? 'Save failed. Check site storage permissions and capacity.'
            : String(error)
      }
    }
    remove.onclick = () => {
      if (confirm('Remove this local entry? The database is unchanged.')) commit()
    }
    form.onsubmit = (event) => {
      event.preventDefault()
      const labels = {
        name: isTable ? name.value : name.value.trim(),
        folder: folder.value
          .split('/')
          .map((part) => part.trim())
          .filter(Boolean)
          .join('/'),
        tags: Array.from(
          new Set(
            tags.value
              .split(',')
              .map((tag) => tag.trim())
              .filter(Boolean)
          )
        ),
      }
      if (labels.folder.split('/').length > 8) {
        output.textContent = 'Use up to eight folder levels.'
        return
      }
      if (isTable && connection) commit({ ...labels, tableScope: scope(connection) })
      else commit({ ...labels, sql: sql ?? saved?.sql ?? '' })
    }
    dialog.onclose = () => {
      if (dialog.open) return
      form.reset()
      preview.textContent = ''
      remove.onclick = form.onsubmit = dialog.onclose = null
    }
    dialog.showModal()
  }

  return {
    queries: () => entries.filter((item) => item.sql !== undefined),
    table(c: Connection, name: string) {
      const tableScope = scope(c)
      return (
        entries.find((entry) => entry.name === name && entry.tableScope === tableScope) ?? {
          name,
          folder: '',
          tags: [],
          tableScope,
        }
      )
    },
    edit,
  }
}
