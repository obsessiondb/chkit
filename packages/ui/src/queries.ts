import { Effect, Exit, FiberSet, Scope } from 'effect'
import { type Connection, type Result, type WorkbenchRequestError, exportQuery, query } from './client.js'
import { find } from './dom.js'
import type { DraftState, setupEditor } from './editor.js'
import { setupGrid } from './grid.js'
import type { Entry } from './library.js'
import type { setupMonitor } from './monitor.js'
import { renderPlan } from './plan.js'
import { describeProblem, setupProblems } from './problems.js'
import type { Tab } from './tabs.js'

type Mode = 'Results' | 'Explain' | 'Validate'
interface Statement {
  id: string
  sql: string
  settings: Record<string, string>
}
type Output = Statement & ({ result: Result } | { error: WorkbenchRequestError })

interface Run {
  id: string
  connection: Connection
  progress: HTMLElement
  cancellation?: Promise<boolean>
  warning?: string
}

export interface Draft extends Tab {
  kind: 'query'
  state: DraftState
  settings: Record<string, string>
  saved?: Entry
  run?: Run
  pane: Mode | 'Logs'
  Results?: Output
  Explain?: Output
  Validate?: Output
  lastId?: string
  message?: { text: string; error: boolean }
  grid?: ReturnType<typeof resultGrid>
  logs?: { element: HTMLElement; dispose: () => void }
}

interface Actions {
  editor: Effect.Success<ReturnType<typeof setupEditor>>
  monitor: ReturnType<typeof setupMonitor>
  current: () => Connection | undefined
  selected: () => Draft | undefined
  locked: () => boolean
  controls: () => void
  executed: (sql: string) => void
  refresh: (connection: Connection) => void
}

export function resetOutput(draft: Draft) {
  draft.grid?.dispose()
  draft.logs?.dispose()
  draft.grid = draft.logs = undefined
  draft.Results = draft.Explain = draft.Validate = undefined
  draft.run = draft.lastId = draft.message = undefined
  draft.pane = 'Results'
}

export function setupQueries({
  editor,
  monitor,
  current,
  selected,
  locked,
  controls,
  executed,
  refresh,
}: Actions) {
  return Effect.gen(function* () {
    const submit = yield* FiberSet.makeRuntimePromise()
    const field = (id: string) => find(document, `#${id}`)
    const button = (id: string) => find<HTMLButtonElement>(document, `#${id}`)
    const status = field('status')
    const empty = field('empty')
    const run = button('run')
    const cancel = button('cancel')
    const results = field('results')
    const tools = field('tools')
    const plan = field('plan')
    const log = field('log-view')
    const problems = yield* setupProblems(field('problems'), inspect)
    button('executed').onclick = inspect
    button('results-tab').onclick = () => select('Results')
    button('logs-tab').onclick = () => select('Logs')
    button('explain').onclick = () => {
      if (selected()?.Explain) select('Explain')
      else void execute('Explain')
    }
    button('validate').onclick = () => void execute('Validate')
    button('format').onclick = format
    button('copy').onclick = async () => {
      const draft = selected()
      if (!draft) return
      try {
        await navigator.clipboard.writeText(editor.text())
        if (selected() === draft) report('Query copied.')
      } catch {
        if (selected() === draft) report('Could not copy. Check clipboard access.', true)
      }
    }
    run.onclick = runSelected
    cancel.onclick = () => {
      const draft = selected()
      const task = draft?.run
      if (!draft || !task || task.cancellation) return
      cancel.disabled = true
      cancel.setAttribute('aria-busy', 'true')
      draft.message = { text: 'Requesting query cancellation…', error: false }
      report(draft.message.text)
      task.cancellation = monitor.cancel(task.connection, task.id).catch((error) => {
        task.warning = `Cancel not confirmed. ${String(error)}`
        if (draft.run !== task) return false
        draft.message = { text: task.warning, error: true }
        if (selected() === draft) {
          cancel.setAttribute('aria-busy', 'false')
          report(task.warning, true)
        }
        return false
      })
    }
    return { show, update, run: runSelected, format }

    function runSelected() {
      void execute(selected()?.pane === 'Explain' ? 'Explain' : 'Results')
    }

    function format() {
      try {
        editor.format()
      } catch {
        report('Could not format this SQL. Check syntax and dialect.', true)
      }
    }

    function report(text: string, error = false) {
      status.textContent = text
      status.dataset.error = String(error)
      empty.hidden = !!text || !!log.childElementCount
      empty.textContent =
        selected()?.pane === 'Logs' ? 'Run a query to inspect its execution.' : 'Run a query to see results'
    }

    function update() {
      const draft = selected()
      const inactive = !draft || !current() || locked()
      const blocked = inactive || !!draft?.run
      const blank = !editor.statement().trim()
      run.disabled = blocked || blank
      run.hidden = !!draft?.run
      cancel.hidden = !draft?.run
      cancel.disabled = !draft?.run || !!draft.run.cancellation
      cancel.setAttribute('aria-busy', String(!!draft?.run?.cancellation && !draft.run.warning))
      const mode = draft?.pane === 'Explain' ? 'Explain' : 'Run'
      find(run, 'span').textContent = editor.selection() ? `${mode} selection` : mode
      run.setAttribute('aria-label', mode === 'Explain' ? 'Run explain' : 'Run')
      run.title = `${mode} SQL (Ctrl or ⌘ + Enter)`
      button('explain').disabled = blocked || (blank && !draft?.Explain)
      button('validate').disabled = blocked || blank
      for (const id of ['copy', 'format', 'save']) button(id).disabled = inactive || !editor.text().trim()
      const settings = button('settings')
      settings.disabled = blocked
      const count = Object.keys(draft?.settings ?? {}).length
      settings.setAttribute('aria-label', count ? `Settings (${count})` : 'Settings')
      find(settings, 'small').hidden = !count
      find(settings, 'small').textContent = String(count)
      draft?.grid?.grid.setBusy(blocked)
    }

    function select(pane: Draft['pane']) {
      const draft = selected()
      const c = current()
      if (!draft || !c) return
      draft.pane = pane
      if (!draft.run) draft.message = undefined
      if (pane === 'Logs' && !draft.run && !draft.logs && draft.lastId) {
        const element = document.createElement('div')
        draft.logs = { element, dispose: monitor.logs(c, draft.lastId, element) }
      }
      show()
    }

    function inspect() {
      const draft = selected()
      if (!draft || draft.pane === 'Logs') return
      const output = draft[draft.pane]
      if (!output) return
      const statement = find<HTMLDialogElement>(document, '#statement')
      find(statement, 'pre').textContent = output.sql
      find(statement, 'output').textContent = Object.entries(output.settings)
        .map(([name, value]) => `${name} = ${value}`)
        .join(' · ')
      statement.showModal()
    }

    function show() {
      const draft = selected()
      const pane = draft?.pane
      const output = draft && pane && pane !== 'Logs' ? draft[pane] : undefined
      const failure = output && 'error' in output ? output : undefined
      problems.setProps({ problem: failure ? describeProblem(failure.error, failure.id) : null })
      button('executed').hidden = !output || !!failure
      button('results-tab').setAttribute('aria-pressed', String(pane === 'Results' || pane === 'Validate'))
      button('explain').setAttribute('aria-pressed', String(pane === 'Explain'))
      button('logs-tab').setAttribute('aria-pressed', String(pane === 'Logs'))
      for (const host of [log, plan, results, tools]) host.replaceChildren()
      plan.hidden = tools.hidden = true
      if (draft && pane === 'Logs') {
        const panel = draft.run?.progress ?? draft.logs?.element
        if (panel) log.append(panel)
      }
      if (draft && output && 'result' in output) {
        if (pane === 'Results') {
          if (!draft.grid) {
            draft.grid = resultGrid((sql, format) => rerun(draft, sql, format), current)
            results.append(draft.grid.root)
            draft.grid.grid.display(output.result, output.sql)
          } else results.append(draft.grid.root)
          tools.append(draft.grid.tools)
          tools.hidden = draft.grid.tools.hidden
        } else {
          plan.hidden = false
          plan.append(renderPlan(output.result))
        }
      }
      if (draft?.message) report(draft.message.text, draft.message.error)
      else if (failure) {
        const text = failure.error.message
        report(
          /TOO_MANY_ROWS_OR_BYTES|Limit for result exceeded/i.test(text)
            ? 'Result exceeded the 5,000-row or 4 MiB limit, or a tighter query setting. Narrow the query.'
            : text,
          true
        )
      } else if (output && 'result' in output) report(summary(pane, output.result))
      else report('')
      update()
    }

    function start(draft: Draft, connection: Connection, message: string) {
      const progress = document.createElement('div')
      progress.id = 'progress'
      const task: Run = { id: crypto.randomUUID(), connection, progress }
      draft.logs?.dispose()
      draft.logs = undefined
      draft.lastId = task.id
      draft.run = task
      draft.message = { text: message, error: false }
      draft.pane = 'Logs'
      const stop = monitor.watch(connection, task.id, progress)
      controls()
      show()
      return {
        task,
        finish(pane: Mode, text?: string, error = false) {
          stop()
          if (draft.run !== task) return
          draft.run = undefined
          draft.pane = pane
          const notice = [text, task.warning].filter(Boolean).join(' · ')
          draft.message = notice ? { text: notice, error: error || !!task.warning } : undefined
          controls()
          if (draft === selected()) show()
        },
      }
    }

    async function execute(mode: Mode) {
      const c = current()
      const draft = selected()
      if (!c || !draft || locked() || draft.run) return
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
      if (mode === 'Results') {
        executed(statement)
        draft.grid?.dispose()
        draft.grid = undefined
        draft.Explain = draft.Validate = undefined
      }
      draft[mode] = undefined
      const { task, finish } = start(draft, c, mode === 'Results' ? 'Running…' : 'Analyzing…')
      const submitted = { id: task.id, sql, settings: draft.settings }
      try {
        const outcome = await submit(query(c, sql, task.id, submitted.settings).pipe(Effect.result))
        if (await task.cancellation) {
          finish(mode, 'ClickHouse confirmed cancellation.')
          return
        }
        if (outcome._tag === 'Failure') draft[mode] = { ...submitted, error: outcome.failure }
        else {
          draft[mode] = { ...submitted, result: outcome.success }
          if (mode === 'Results' && /^\s*(CREATE|ALTER|DROP|RENAME|ATTACH|DETACH|TRUNCATE)\b/i.test(sql))
            refresh(c)
        }
        finish(mode)
      } catch (error) {
        finish(mode, String(error), true)
      }
    }

    async function rerun(draft: Draft, sql: string, format: string) {
      const c = current()
      const output = draft.Results
      if (!c || draft !== selected() || locked() || draft.run || !output || output.sql !== sql)
        throw new Error('Run the query first.')
      const { task, finish } = start(draft, c, 'Running read-only export…')
      try {
        const bytes = await submit(exportQuery(c, sql, task.id, format, output.settings))
        if (await task.cancellation) throw new Error('ClickHouse confirmed cancellation.')
        finish('Results', `Received ${bytes.length} bytes for export.`)
        return bytes
      } catch (error) {
        await task.cancellation
        finish('Results', String(error), true)
        throw error
      }
    }
  })
}

// Keep the grid with its result, including filters, sort order and export ownership.
// Detached grids are released when the draft closes, reruns or changes database.
function resultGrid(rerun: (sql: string, format: string) => Promise<Uint8Array>, current: Actions['current']) {
  const scope = Scope.makeUnsafe()
  const root = document.createElement('div')
  root.style.height = '100%'
  const tools = document.createElement('div')
  tools.className = 'toolbar'
  const target = () => {
    const c = current()
    return c ? `${c.user} at ${c.endpoint.origin} · database ${c.database}` : ''
  }
  const grid = Effect.runSync(setupGrid({ root, tools, rerun, target }).pipe(Scope.provide(scope)))
  return { root, tools, grid, dispose: () => Effect.runSync(Scope.close(scope, Exit.void)) }
}

function summary(mode: Draft['pane'] | undefined, result: Result) {
  const stats = result.statistics
  const elapsed =
    stats && Number.isFinite(stats.elapsed)
      ? `  ·  ${(stats.elapsed * 1000).toFixed(1)} ms  ·  ${stats.rows_read} ${
          stats.rows_read === 1 ? 'row' : 'rows'
        } read  ·  ${stats.bytes_read} B`
      : ''
  return (
    (mode === 'Validate'
      ? 'Syntax accepted. Rewritten SQL below.'
      : mode === 'Explain'
      ? 'Execution plan'
      : result.meta.length
      ? `${result.data.length} ${result.data.length === 1 ? 'row' : 'rows'} received`
      : 'Statement completed.') + elapsed
  )
}
