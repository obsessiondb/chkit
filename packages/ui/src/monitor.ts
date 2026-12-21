/// <reference lib="dom" />
import { Effect } from 'effect'
import { type Connection, query, type Result, valueText } from './client.js'

interface MonitorOptions {
  dialog: HTMLDialogElement
  signal: AbortSignal
  current: () => Connection | undefined
}

interface LiveRun {
  connection: Connection
  scope?: string
  stop: () => void
}

const views = ['Query logs', 'Database', 'CHKit journal', 'Replicas'] as const
type View = (typeof views)[number]
// A distributed DDL worker or remote shard can have a different currentUser().
// Match the actual submitter as well as the page-generated execution ID.
const ownRun = 'query_id = {target:String} AND is_initial_query = 1 AND user = {actor:String}'
const safeCluster = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const journalName = '_chkit_migrations'

export function setupMonitor({ dialog, current, signal }: MonitorOptions) {
  let view: View = 'Query logs'
  let scope: string | undefined
  const active = new Map<string, LiveRun>()
  const inlineLogs = new Set<() => void>()
  const runs: { id: string; time: string }[] = []

  const title = element('h2', 'Monitor')
  title.id = 'monitor-title'
  dialog.setAttribute('aria-labelledby', title.id)
  const header = element('header')
  header.append(
    title,
    button('Close', () => dialog.close())
  )
  const nav = element('div', '', 'toolbar')
  const sections = views.map((name) =>
    button(name, () => {
      if (view === name) return
      view = name
      void load()
    })
  )
  nav.append(...sections)
  const toolbar = element('form', '', 'toolbar')
  const execution = element('select')
  execution.setAttribute('aria-label', 'Execution')
  execution.onchange = () => {
    void load()
  }
  const journal = element('input')
  journal.setAttribute('aria-label', 'Journal table')
  journal.autocomplete = 'off'
  journal.value = journalName
  journal.required = true
  journal.maxLength = 128
  journal.oninput = () => {
    content.replaceChildren()
    status.className = 'muted'
    status.textContent = 'Press Refresh to load this journal.'
  }
  const panel = reportPanel()
  const { refresh, hint, status, content } = panel
  toolbar.onsubmit = (event) => {
    event.preventDefault()
    if (!refresh.disabled) void load(true)
  }
  const body = element('div', '', 'stack')
  body.append(nav, toolbar, hint, status, content)
  dialog.replaceChildren(header, body)
  dialog.onclose = () => {
    if (!dialog.open) panel.clear()
  }
  signal.addEventListener('abort', reset, { once: true })

  return {
    open() {
      if (!current()) return
      view = runs.length ? 'Query logs' : 'Database'
      execution.replaceChildren(...runs.map(({ id, time }) => new Option(`${time} · ${id}`, id)))
      dialog.showModal()
      void load()
    },
    reset,
    logs(connection: Connection, id: string, container: HTMLElement) {
      const report = reportPanel()
      const root = element('div', '', 'stack')
      const actions = element('div', '', 'toolbar')
      actions.append(element('strong', 'Query logs'), report.refresh)
      root.append(actions, report.hint, report.status, report.content)
      container.replaceChildren(root)
      report.refresh.onclick = () => void read(report, connection, 'Query logs', id, true)
      void read(report, connection, 'Query logs', id, false)
      const dispose = () => {
        inlineLogs.delete(dispose)
        report.refresh.onclick = null
        report.clear()
        root.remove()
      }
      inlineLogs.add(dispose)
      return dispose
    },
    watch(connection: Connection, id: string, progress: HTMLElement) {
      if (current() !== connection || signal.aborted || active.has(id))
        throw new Error('Expected a new query on the current connection.')
      const controller = new AbortController()
      // The visible tab can change independently of the lifetime of each run.
      const task = { connection, scope, stop }
      active.set(id, task)
      runs.unshift({ id, time: new Date().toLocaleTimeString() })
      runs.length = Math.min(30, runs.length)
      progress.setAttribute('role', 'status')
      progress.hidden = false
      progress.replaceChildren(spinner('Waiting for query progress'))
      const memory: number[] = []
      const sample = telemetry(connection, id, task.scope, 'progress').pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (!controller.signal.aborted) showProgress(progress, result, memory, task.scope)
          })
        ),
        Effect.andThen(Effect.sleep('1 second')),
        Effect.forever,
        Effect.delay('400 millis')
      )
      void Effect.runPromise(sample, { signal: controller.signal }).catch(() => {
        if (!controller.signal.aborted)
          progress.textContent = `Live progress unavailable on ${task.scope ?? 'this node'}. Query still pending.`
      })
      return stop

      function stop() {
        if (controller.signal.aborted) return
        controller.abort()
        active.delete(id)
        progress.hidden = true
        progress.replaceChildren()
        if (!active.size && dialog.open && view === 'Replicas') void load(true)
      }
    },
    async cancel(connection: Connection, id: string) {
      const task = active.get(id)
      if (current() !== connection || task?.connection !== connection) {
        throw new Error('Only an active query on this connection can be cancelled.')
      }
      return Effect.runPromise(cancelRun(connection, id, task.scope), { signal })
    },
  }

  function reset() {
    dialog.close()
    panel.clear()
    for (const task of active.values()) task.stop()
    for (const dispose of inlineLogs) dispose()
    scope = undefined
    runs.length = 0
    journal.value = journalName
    execution.replaceChildren()
  }

  function load(refreshing = false) {
    const connection = current()
    if (!connection) return
    const selected = view
    for (const section of sections) section.setAttribute('aria-pressed', String(section.textContent === selected))
    const target = execution.value
    if (!refreshing) {
      panel.clear()
      toolbar.replaceChildren()
      if (selected === 'Query logs' && target) toolbar.append(execution)
      if (selected === 'CHKit journal') toolbar.append(journal)
      toolbar.append(refresh)
    }
    if (selected === 'Replicas' && scope) {
      const local = button('Use connected node', () => setScope())
      local.disabled = active.size > 0
      toolbar.replaceChildren(local, refresh)
    }
    return read(panel, connection, selected, target, refreshing)
  }

  async function read(
    report: ReturnType<typeof reportPanel>,
    connection: Connection,
    selected: View,
    target: string,
    refreshing: boolean
  ) {
    if (current() !== connection || signal.aborted) return
    const { hint, status, refresh, content } = report
    const controller = report.begin()
    const scopeLabel = scope ? `cluster ${scope}` : 'the connected node'
    hint.textContent = {
      'Query logs': `Search today’s and yesterday’s logs on ${scopeLabel} for ${
        report === panel ? 'one of your last 30 runs' : target
      }. Logs may take a few seconds to appear. Refresh to check again.`,
      Database: 'Connected node · visible tables and views. Totals exclude objects with unknown sizes.',
      'CHKit journal': `${connection.database} · latest 100 migration records on the connected node. Use chkit status in your project to compare local files.`,
      Replicas: `Progress, logs and cancellation use ${scopeLabel}. Choosing a cluster sends monitoring reads and cancellation requests to all of its replicas. It does not change where SQL runs. Up to 100 clusters shown.`,
    }[selected]
    status.className = 'muted'
    if (selected === 'Query logs' && !target) {
      refresh.disabled = true
      status.textContent = 'Run a query to inspect its execution.'
      return
    }
    refresh.disabled = true
    if (selected === 'CHKit journal') journal.disabled = true
    content.querySelectorAll('button').forEach((control) => {
      control.disabled = true
    })
    status.replaceChildren(spinner(refreshing ? 'Refreshing' : `Loading ${selected.toLowerCase()}`))
    const program =
      selected === 'Query logs'
        ? telemetry(connection, target, scope, 'logs')
        : diagnostics(connection, selected, journal.value)
    try {
      const result = await Effect.runPromise(program.pipe(Effect.timeout('10 seconds')), {
        signal: controller.signal,
      })
      if (controller.signal.aborted || current() !== connection) return
      content.replaceChildren()
      status.replaceChildren()
      if (!result.data.length) {
        status.textContent =
          selected === 'Query logs'
            ? 'No entries visible yet. Logging may be disabled or the query may have run on another node.'
            : 'No visible records.'
      } else if (selected === 'Query logs') {
        renderLog(content, result)
      } else if (selected === 'Replicas') {
        const { wrapper, rows, head } = grid(result)
        head.append(element('th', 'Scope'))
        for (const [index, row] of rows.entries()) {
          const cluster = String(result.data[index]?.[0])
          const choose = button(cluster === scope ? 'Selected' : 'Use cluster', () => setScope(cluster))
          if (!safeCluster.test(cluster)) choose.textContent = 'Unsupported name'
          choose.disabled = Boolean(active.size || cluster === scope || !safeCluster.test(cluster))
          choose.setAttribute('aria-label', `${choose.textContent} ${cluster}`)
          row.insertCell().append(choose)
        }
        content.append(wrapper)
        if (active.size) status.textContent = 'Wait for all runs to finish before changing scope.'
      } else {
        content.append(grid(result).wrapper)
      }
    } catch (error) {
      if (controller.signal.aborted || current() !== connection) return
      status.className = 'error'
      status.textContent = `${selected} unavailable. ${
        content.childElementCount ? 'Showing previous data. ' : ''
      }${String(error)}`
    } finally {
      if (!controller.signal.aborted) {
        refresh.disabled = false
        if (selected === 'CHKit journal') journal.disabled = false
      }
    }
  }

  function setScope(cluster?: string) {
    if (active.size || (cluster !== undefined && !safeCluster.test(cluster))) return
    scope = cluster
    void load()
  }
}

function reportPanel() {
  let pending: AbortController | undefined
  const status = element('div')
  status.setAttribute('role', 'status')
  const hint = element('p', '', 'muted')
  const content = element('div', '', 'stack')
  return {
    refresh: element('button', 'Refresh'),
    hint,
    status,
    content,
    begin() {
      pending?.abort()
      pending = new AbortController()
      return pending
    },
    clear() {
      pending?.abort()
      content.replaceChildren()
      status.replaceChildren()
      hint.textContent = ''
    },
  }
}

function diagnostics(c: Connection, view: Exclude<View, 'Query logs'>, journal: string) {
  const sql = {
    Database: `SELECT currentDatabase() AS database_name, version() AS version, timezone() AS time_zone,
      count() AS objects, countIf(total_rows IS NULL) AS unknown_rows, sum(total_rows) AS rows,
      countIf(total_bytes IS NULL) AS unknown_sizes, formatReadableSize(sum(total_bytes)) AS size
      FROM system.tables WHERE database = currentDatabase()`,
    'CHKit journal': `SELECT name, applied_at, migration_completed, chkit_version, checksum
      FROM {journal:Identifier} FINAL WHERE NOT startsWith(name, '__chkit_migrate_')
      ORDER BY applied_at DESC LIMIT 100`,
    Replicas: `SELECT cluster, uniqExact(shard_num) AS shards, count() AS replicas, countIf(is_local) AS local_replicas
      FROM system.clusters GROUP BY cluster ORDER BY cluster LIMIT 100`,
  }[view]
  return query(c, sql, undefined, {
    max_execution_time: '5',
    ...(view === 'CHKit journal' ? { param_journal: journal } : {}),
  })
}

export function telemetry(c: Connection, id: string, scope: string | undefined, kind: 'progress' | 'logs') {
  const table = kind === 'progress' ? 'system.processes' : 'system.query_log'
  const source = scope ? `clusterAllReplicas({cluster:String}, ${table})` : table
  const sql =
    kind === 'progress'
      ? `SELECT elapsed, read_rows, total_rows_approx, read_bytes, memory_usage, peak_memory_usage, written_rows
       FROM ${source} WHERE ${ownRun} LIMIT 1`
      : `SELECT type, query_start_time_microseconds, event_time_microseconds, query_duration_ms,
         read_rows, read_bytes, written_rows, written_bytes, result_rows, result_bytes, memory_usage,
         peak_threads_usage, tables, exception_code, errorCodeToName(exception_code) AS error_name,
         ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds'] AS cpu_us,
         ProfileEvents['DiskReadElapsedMicroseconds'] + ProfileEvents['DiskWriteElapsedMicroseconds'] AS disk_us,
         ProfileEvents['NetworkReceiveElapsedMicroseconds'] + ProfileEvents['NetworkSendElapsedMicroseconds'] AS network_us,
         ProfileEvents['OSIOWaitMicroseconds'] + ProfileEvents['OSCPUWaitMicroseconds'] AS wait_us,
         mapFilter((k, v) -> k IN ('max_threads', 'max_memory_usage', 'max_execution_time', 'max_result_rows',
           'max_result_bytes', 'result_overflow_mode', 'readonly'), Settings) AS limits
       FROM ${source} WHERE ${ownRun} AND event_date >= yesterday()
       ORDER BY event_time_microseconds DESC, type DESC LIMIT 16`
  return query(c, sql, undefined, {
    param_target: id,
    param_actor: c.user,
    max_execution_time: '5',
    ...(scope ? { param_cluster: scope, skip_unavailable_shards: '0' } : {}),
  })
}

export function cancelRun(c: Connection, id: string, scope: string | undefined) {
  return Effect.gen(function* () {
    if (scope !== undefined && !safeCluster.test(scope)) return yield* Effect.fail('Invalid cluster name.')
    const cluster = scope ? ` ON CLUSTER '${scope}'` : ''
    const reply = yield* query(
      c,
      `KILL QUERY${cluster} WHERE ${ownRun} SYNC FORMAT JSONCompactStrings`,
      undefined,
      {
        param_target: id,
        param_actor: c.user,
        max_execution_time: '5',
        ...(scope ? { distributed_ddl_task_timeout: '5' } : {}),
      }
    )
    const status = reply.meta.findIndex((column) => column.name === 'kill_status')
    const target = reply.meta.findIndex((column) => column.name === 'query_id')
    const user = reply.meta.findIndex((column) => column.name === 'user')
    if (
      reply.data.length &&
      reply.data.every(
        (row) => row[target] === id && row[status] === 'finished' && (user < 0 || row[user] === c.user)
      )
    )
      return true

    // ON CLUSTER may only return acknowledgements of the distributed DDL task.
    // An empty process list would also be consistent with a successful query.
    if (scope) {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) yield* Effect.sleep('1 second')
        const logs = yield* telemetry(c, id, scope, 'logs')
        const event = logs.meta.findIndex((column) => column.name === 'type')
        const code = logs.meta.findIndex((column) => column.name === 'exception_code')
        const terminal = logs.data.find((row) => row[event] !== 'QueryStart')
        if (terminal?.[event] === 'ExceptionWhileProcessing' && Number(terminal[code]) === 394) return true
        if (terminal) break
      }
    }
    return yield* Effect.fail('No cancellation receipt for this query. Check Query logs before retrying.')
  }).pipe(Effect.timeout('12 seconds'))
}

function showProgress(progress: HTMLElement, result: Result, samples: number[], scope?: string) {
  const row = result.data[0]
  if (!row) {
    progress.textContent = `Query not visible on ${scope ?? 'this node'}. Waiting for the response…`
    return
  }
  const [seconds, read, estimate, bytes, memory, peak, written] = row
  const elapsed = Number(seconds)
  const throughput =
    elapsed > 0
      ? ` · avg ${size(Number(bytes) / elapsed)}/s · ${Math.round(
          Number(read) / elapsed
        ).toLocaleString()} rows/s`
      : ''
  progress.textContent = `Running ${elapsed.toFixed(1)} s · ${read} rows read${
    Number(estimate) > 0 ? ` of ~${estimate}` : ''
  } · ${size(bytes)}${throughput} · ${size(memory)} memory · ${size(peak)} peak${
    Number(written) ? ` · ${written} written` : ''
  }${scope ? ` · ${scope}` : ''}`
  if (Number(estimate) > 0) {
    const bar = element('progress')
    bar.setAttribute('aria-label', 'Estimated scan progress')
    bar.max = Number(estimate)
    bar.value = Number(read)
    progress.append(' ', bar)
  }
  samples.push(Number(memory))
  if (samples.length > 60) samples.shift()
  if (samples.length >= 2) {
    const chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    chart.setAttribute('width', '86')
    chart.setAttribute('height', '16')
    chart.setAttribute('aria-hidden', 'true')
    const line = document.createElementNS(chart.namespaceURI, 'polyline')
    const high = Math.max(1, ...samples)
    line.setAttribute(
      'points',
      samples.map((value, i) => `${(i * 85) / (samples.length - 1)},${15 - (value * 14) / high}`).join(' ')
    )
    line.setAttribute('stroke', 'currentColor')
    line.setAttribute('fill', 'none')
    chart.append(line)
    progress.append(' · Memory trend ', chart)
  }
}

function renderLog(container: HTMLElement, result: Result) {
  const row = result.data[0]
  if (!row) return
  const record = Object.fromEntries(result.meta.map(({ name }, index) => [name, row[index]]))
  const summary = element('div', '', 'stack')
  if (record.type === 'QueryStart') {
    summary.textContent = `Started ${record.query_start_time_microseconds}. Refresh for the final summary.`
  } else {
    const error = Number(record.exception_code)
    const status = error
      ? `Error ${error} · ${record.error_name}`
      : record.type === 'QueryFinish'
      ? 'Completed'
      : String(record.type)
    summary.append(
      element('strong', `${status} · ${record.query_duration_ms} ms`, error ? 'error' : ''),
      element('span', `${record.query_start_time_microseconds} → ${record.event_time_microseconds}`, 'muted'),
      element('span', `Peak memory ${size(record.memory_usage)} · Peak threads ${record.peak_threads_usage}`),
      element(
        'span',
        `Read ${record.read_rows} rows (${size(record.read_bytes)}) · Wrote ${record.written_rows} rows (${size(
          record.written_bytes
        )}) · Returned ${record.result_rows} rows (${size(record.result_bytes)})`
      ),
      element(
        'span',
        `Thread totals · ${['cpu', 'disk', 'network', 'wait']
          .map((key) => `${key.toUpperCase()} ${(Number(record[`${key}_us`]) / 1000).toFixed(2)} ms`)
          .join(' · ')}`
      ),
      element('span', `Tables ${valueText(record.tables)}`),
      element('span', `Reported limits ${valueText(record.limits)}`, 'muted')
    )
  }
  const details = element('details')
  details.append(element('summary', 'Log entries'), grid(result).wrapper)
  container.append(summary, details)
}

function grid(result: Result) {
  const wrapper = element('div', '', 'scroll')
  const table = element('table')
  const head = table.createTHead().insertRow()
  for (const column of result.meta) head.append(element('th', column.name))
  const body = table.createTBody()
  const rows = result.data.map((values) => {
    const row = body.insertRow()
    for (const value of values) row.insertCell().textContent = valueText(value)
    return row
  })
  wrapper.append(table)
  return { wrapper, rows, head }
}

function size(raw: unknown) {
  const value = Number(raw)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const level = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10))
  return `${(value / 1024 ** level).toFixed(level ? 1 : 0)} ${units[level]}`
}

function spinner(label: string) {
  const indicator = element('progress')
  indicator.setAttribute('aria-busy', 'true')
  indicator.setAttribute('aria-label', label)
  const line = element('span', `${label}… `)
  line.append(indicator)
  return line
}

function button(label: string, action: () => void) {
  const control = element('button', label)
  control.type = 'button'
  control.onclick = action
  return control
}

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text = '', className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}
