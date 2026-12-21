import {
  Bookmark,
  Calendar,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  GitFork,
  Hash,
  History,
  Share2,
  Table2,
  Type,
  createElement,
} from 'lucide'
import type { Column } from './catalog.js'
import { type Connection, quoteIdentifier } from './client.js'
import { find } from './dom.js'
import { type Entry, matches, type setupLibrary } from './library.js'

interface Actions {
  library: ReturnType<typeof setupLibrary>
  history: Entry[]
  current: () => Connection | undefined
  openTable: (name: string) => void
  insert: (sql: string) => void
  openSql: (sql: string, saved?: Entry) => void
}

export function tableIcon(engine?: string) {
  return engine === 'MaterializedView' ? GitFork : engine === 'Distributed' ? Share2 : Table2
}

export function setupExplorer(root: HTMLElement, actions: Actions) {
  const list = find(root, '#tables')
  const note = find(root, '#catalog-note')
  const search = find<HTMLInputElement>(root, '#search')
  const refresh = find(root, '#refresh')
  const views = root.querySelectorAll<HTMLButtonElement>('#views button')
  const expanded = new Set<string>()
  const collapsed = new Set<string>()
  let selected: string | undefined
  let view = 'Tables'
  let tables = new Map<string, string>()
  let columns = new Map<string, Column[]>()
  function choose(next: string) {
    view = next
    search.value = ''
    search.placeholder = `Search ${view.toLowerCase()}`
    render()
  }
  for (const control of views) control.onclick = () => choose(control.textContent ?? '')
  search.oninput = render

  function select(name?: string) {
    selected = name
    for (const button of list.querySelectorAll<HTMLButtonElement>('button[data-table]')) {
      button.setAttribute('aria-pressed', String(button.dataset.table === name))
    }
  }

  function render() {
    list.replaceChildren()
    const catalog = view === 'Tables'
    for (const control of views) control.setAttribute('aria-pressed', String(control.textContent === view))
    note.hidden = refresh.hidden = !catalog
    const c = actions.current()
    if (!c) return
    const entries = catalog
      ? Array.from(tables.keys(), (name) => actions.library.table(c, name))
      : view === 'Saved'
      ? actions.library.queries()
      : actions.history
    const filtered = entries.filter((entry) => matches(entry, search.value))
    if (!filtered.length && !(catalog && note.hasAttribute('aria-busy') && !entries.length)) {
      const empty = document.createElement('p')
      empty.textContent = entries.length
        ? 'No matches. Change your search.'
        : catalog
        ? 'No visible tables in this database.'
        : view === 'Saved'
        ? 'Use Save SQL to keep a named query in this browser.'
        : 'No queries run in this session.'
      list.append(empty)
    }
    const folders = new Map<string, HTMLElement>()
    for (const entry of filtered) {
      let host = list
      let path = view
      for (const part of entry.folder.split('/').filter(Boolean)) {
        path += `/${part}`
        const key = path
        let folder = folders.get(key)
        if (!folder) {
          const group = document.createElement('details')
          group.open = !!search.value || !collapsed.has(key)
          group.ontoggle = () => {
            if (!group.isConnected || search.value) return
            if (group.open) collapsed.delete(key)
            else collapsed.add(key)
          }
          const title = document.createElement('summary')
          title.textContent = part
          folder = document.createElement('div')
          group.append(title, folder)
          folders.set(key, folder)
          host.append(group)
        }
        host = folder
      }
      const row = document.createElement('div')
      row.className = 'item'
      const name = entry.name
      const open = action(name, () => {
        if (catalog) actions.openTable(name)
        else if (entry.sql) actions.openSql(entry.sql, view === 'Saved' ? entry : undefined)
      })
      open.className = 'entry'
      const label = document.createElement('span')
      label.textContent = name
      if (entry.tags.length) {
        const tags = document.createElement('small')
        tags.textContent = entry.tags.join(' · ')
        label.append(tags)
      }
      const engine = tables.get(name)
      const icon = catalog ? tableIcon(engine) : view === 'Saved' ? Bookmark : History
      open.append(createElement(icon, { 'aria-hidden': 'true' }), label)
      host.append(row)
      if (catalog) {
        open.dataset.table = name
        open.title = `${name} · ${engine}`
        const fields = document.createElement('div')
        fields.className = 'columns'
        const toggle = action('', () => {
          if (expanded.has(name)) expanded.delete(name)
          else expanded.add(name)
          update()
        })
        toggle.className = 'expand'
        function update() {
          const visible = expanded.has(name)
          toggle.replaceChildren(createElement(visible ? ChevronDown : ChevronRight, { 'aria-hidden': 'true' }))
          toggle.setAttribute('aria-expanded', String(visible))
          toggle.setAttribute('aria-label', `${visible ? 'Collapse' : 'Expand'} ${name} columns`)
          fields.replaceChildren()
          if (!visible) return
          for (const column of columns.get(name) ?? []) {
            const insert = action(`Insert ${column.name}`, () => actions.insert(quoteIdentifier(column.name)))
            const type = document.createElement('small')
            type.textContent = column.type
            const text = document.createElement('span')
            text.textContent = column.name
            const symbol = /Date/.test(column.type)
              ? Calendar
              : /Int|Decimal|Float/.test(column.type)
              ? Hash
              : Type
            insert.append(createElement(symbol, { 'aria-hidden': 'true' }), text, type)
            insert.title = `${column.name} · ${column.type}`
            fields.append(insert)
          }
          if (!fields.childElementCount && !note.hasAttribute('aria-busy'))
            fields.textContent = 'No columns in catalog.'
        }
        update()
        row.append(toggle)
        host.append(fields)
      }
      row.append(open)
      if (view !== 'History') {
        const edit = action(`Organize ${name}`, () =>
          actions.library.edit(entry, undefined, catalog ? name : undefined)
        )
        edit.className = 'organize'
        edit.append(createElement(Ellipsis, { 'aria-hidden': 'true' }))
        row.append(edit)
      }
    }
    if (catalog && entries.length === 500) list.append('Showing the first 500 tables.')
    select(selected)
  }

  return {
    render,
    choose,
    select,
    historyChanged() {
      if (view === 'History') render()
    },
    engine: (name: string) => tables.get(name),
    tables(names: Map<string, string>) {
      tables = names
      columns.clear()
      render()
    },
    columns(fields: Map<string, Column[]>) {
      columns = fields
      render()
    },
    status(message: string, loading: boolean) {
      note.textContent = message
      if (loading) note.setAttribute('aria-busy', 'true')
      else note.removeAttribute('aria-busy')
      if (!tables.size || expanded.size) render()
    },
    reset() {
      expanded.clear()
      collapsed.clear()
      tables.clear()
      columns.clear()
      selected = undefined
      note.textContent = ''
      note.removeAttribute('aria-busy')
      choose('Tables')
    },
  }
}

function action(name: string, click: () => void) {
  const button = document.createElement('button')
  button.title = name
  button.setAttribute('aria-label', name)
  button.onclick = click
  return button
}
