import { Effect } from 'effect'
import { Code, Database, Pencil, WandSparkles, X, createElement } from 'lucide'

import { tableIcon } from './explorer.js'

export interface Tab {
  id: string
  title: string
  engine?: string
  kind: 'query' | 'table' | 'createDatabase' | 'createTable' | 'edit'
}

interface TabActions<T> {
  add: () => void
  changed: (next: T | undefined, previous: T | undefined) => void
  release: (tab: T) => void
  running: (tab: T) => boolean
  locked: () => boolean
}

const icons = { query: Code, createDatabase: Database, createTable: WandSparkles, edit: Pencil }

// A tab owns its resources until close. Selecting another tab never retires a run.
export function setupTabs<T extends Tab>(root: HTMLElement, actions: TabActions<T>) {
  return Effect.acquireRelease(
    Effect.sync(() => createTabs(root, actions)),
    (tabs) => Effect.sync(tabs.dispose)
  )
}

function createTabs<T extends Tab>(root: HTMLElement, actions: TabActions<T>) {
  const tabs = new Map<T, ReturnType<typeof makeButton>>()
  let selected: T | undefined

  function select(next: T | undefined, navigation: 'push' | 'replace' | 'restore') {
    if (selected === next) return
    const previous = selected
    selected = next
    // Opaque, page-local identifiers only. No names, SQL or connection fields in browser history.
    if (navigation === 'push') history.pushState(next?.id ?? null, '')
    if (navigation === 'replace') history.replaceState(next?.id ?? null, '')
    actions.changed(next, previous)
    update()
    if (next) tabs.get(next)?.button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  function close(tab: T) {
    if (actions.locked() || actions.running(tab) || !tabs.has(tab)) return
    const ordered = [...tabs.keys()]
    const index = ordered.indexOf(tab)
    const next = ordered[index - 1] ?? ordered[index + 1]
    tabs.get(tab)?.group.remove()
    tabs.delete(tab)
    if (tab === selected) select(next, 'replace')
    actions.release(tab)
  }

  function restore(event: PopStateEvent) {
    const next = [...tabs.keys()].find((tab) => tab.id === event.state)
    if (next && !actions.locked() && !document.querySelector('dialog[open]')) select(next, 'restore')
    else history.replaceState(selected?.id ?? null, '')
  }

  function update() {
    for (const [tab, row] of tabs) {
      const current = tab === selected
      const running = actions.running(tab)
      row.label.textContent = tab.title
      row.button.title = tab.title
      row.button.disabled = actions.locked()
      row.button.setAttribute('aria-selected', String(current))
      row.button.tabIndex = current ? 0 : -1
      row.group.classList.toggle('running', running)
      row.button.setAttribute('aria-busy', String(running))
      row.close.setAttribute('aria-label', `Close ${tab.title}`)
      row.close.disabled = actions.locked() || running
      row.close.title = running ? 'Cancel this run or wait for it to finish' : `Close ${tab.title}`
      row.close.tabIndex = current ? 0 : -1
    }
  }

  function focusTab() {
    if (selected) tabs.get(selected)?.button.focus()
    else document.getElementById('new-query')?.focus()
  }

  function makeButton(tab: T) {
    const group = document.createElement('div')
    group.className = 'editor-tab'
    const button = document.createElement('button')
    button.id = `tab-${tab.id}`
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-controls', 'panel')
    const label = document.createElement('span')
    const icon = tab.kind === 'table' ? tableIcon(tab.engine) : icons[tab.kind]
    button.append(createElement(icon, { 'aria-hidden': 'true' }), label)
    button.onclick = () => {
      select(tab, 'push')
      button.focus()
    }
    function rename() {
      const input = document.createElement('input')
      input.setAttribute('aria-label', 'Tab name')
      input.value = tab.title
      input.maxLength = 160
      input.onblur = () => {
        if (input.value.trim()) tab.title = input.value.trim()
        input.replaceWith(button)
        update()
      }
      input.onkeydown = (event) => {
        if (event.isComposing || !['Escape', 'Enter'].includes(event.key)) return
        event.preventDefault()
        if (event.key === 'Escape') input.value = tab.title
        input.blur()
        button.focus()
      }
      button.replaceWith(input)
      input.select()
    }
    button.ondblclick = rename
    button.onkeydown = (event) => {
      const ordered = [...tabs.keys()]
      const index = ordered.indexOf(tab)
      const keys: Record<string, number> = {
        ArrowLeft: (index + ordered.length - 1) % ordered.length,
        ArrowRight: (index + 1) % ordered.length,
        Home: 0,
        End: ordered.length - 1,
      }
      const destination = keys[event.key]
      if (event.key === 'F2') {
        event.preventDefault()
        rename()
        return
      }
      if (event.key === 'Delete') close(tab)
      else if (destination !== undefined) select(ordered[destination], 'push')
      else return
      event.preventDefault()
      focusTab()
    }
    const remove = document.createElement('button')
    remove.append(createElement(X, { 'aria-hidden': 'true' }))
    remove.onclick = () => {
      close(tab)
      focusTab()
    }
    group.append(button, remove)
    return { button, label, close: remove, group }
  }

  root.ondblclick = (event) => {
    if (event.target === root) actions.add()
  }
  window.addEventListener('popstate', restore)
  return {
    entries: () => [...tabs.keys()],
    current: () => selected,
    update,
    open(tab: T) {
      if (actions.locked()) return
      if (!tabs.has(tab)) {
        const row = makeButton(tab)
        tabs.set(tab, row)
        root.append(row.group)
      }
      select(tab, tabs.size === 1 ? 'replace' : 'push')
    },
    removeObjects() {
      for (const [tab, row] of tabs) {
        if (tab.kind === 'query') continue
        row.group.remove()
        tabs.delete(tab)
        actions.release(tab)
      }
      if (selected && !tabs.has(selected)) select([...tabs.keys()].at(-1), 'replace')
    },
    dispose() {
      window.removeEventListener('popstate', restore)
      root.ondblclick = null
      for (const tab of tabs.keys()) actions.release(tab)
      tabs.clear()
      selected = undefined
      root.replaceChildren()
    },
  }
}
