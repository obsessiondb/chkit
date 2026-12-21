/// <reference lib="dom" />
import { Effect } from 'effect'
import { type Connection, query, type Result, valueText } from './client.js'

interface MonitorOptions {
  scope?: string
  signal: AbortSignal
  current: () => Connection | undefined
}

interface LiveRun {
  connection: Connection
  stop: () => void
}

// A distributed DDL worker or remote shard can have a different currentUser().
// Match the actual submitter as well as the page-generated execution ID.
const ownRun = 'query_id = {target:String} AND is_initial_query = 1 AND user = {actor:String}'
const safeCluster = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/

export function setupMonitor({ current, signal, scope }: MonitorOptions) {
  const active = new Map<string, LiveRun>()
  const inlineLogs = new Set<() => void>()
  signal.addEventListener('abort', reset, { once: true })

  function reset() {
    for (const task of active.values()) task.stop()
    for (const dispose of inlineLogs) dispose()
  }

  return {
    reset,
    logs(connection: Connection, id: string, container: HTMLElement) {
      const controller = new AbortController()
      const root = element('div', '', 'stack')
      const actions = element('div', '', 'toolbar')
      const refresh = element('button', 'Refresh')
      const hint = element('p', '', 'muted')
      const status = element('div', '', 'muted')
      const content = element('div', '', 'stack')
      status.setAttribute('role', 'status')
      const source = scope ? `cluster ${scope}` : 'the connected node'
      hint.textContent = `Query ${id} on ${source}. Logs may take a few seconds to appear. Refresh to check again.`
      actions.append(element('strong', 'Query logs'), refresh)
      root.append(actions, hint, status, content)
      container.replaceChildren(root)
      refresh.onclick = () => void read(true)
      void read(false)
      const dispose = () => {
        inlineLogs.delete(dispose)
        controller.abort()
        root.remove()
      }
      inlineLogs.add(dispose)
      return dispose

      async function read(refreshing: boolean) {
        if (current() !== connection || signal.aborted || controller.signal.aborted) return
        refresh.disabled = true
        status.className = 'muted'
        status.replaceChildren(spinner(refreshing ? 'Refreshing' : 'Loading query logs'))
        try {
          const result = await Effect.runPromise(
            telemetry(connection, id, scope, 'logs').pipe(Effect.timeout('10 seconds')),
            { signal: controller.signal }
          )
          if (controller.signal.aborted || current() !== connection) return
          content.replaceChildren()
          status.replaceChildren()
          if (result.data.length) renderLog(content, result)
          else
            status.textContent =
              'No entries visible yet. Logging may be disabled or the query may have run on another node.'
        } catch (error) {
          if (controller.signal.aborted || current() !== connection) return
          status.className = 'error'
          status.textContent = `Query logs unavailable. ${content.childElementCount ? 'Showing previous data. ' : ''}${String(error)}`
        } finally {
          if (!controller.signal.aborted) refresh.disabled = false
        }
      }
    },
    watch(connection: Connection, id: string, progress: HTMLElement) {
      if (current() !== connection || signal.aborted || active.has(id))
        throw new Error('Expected a new query on the current connection.')
      const controller = new AbortController()
      // The visible tab can change independently of the lifetime of each run.
      active.set(id, { connection, stop })
      progress.setAttribute('role', 'status')
      progress.hidden = false
      progress.replaceChildren(spinner('Waiting for query progress'))
      const memory: number[] = []
      const sample = telemetry(connection, id, scope, 'progress').pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (!controller.signal.aborted) showProgress(progress, result, memory, scope)
          })
        ),
        Effect.andThen(Effect.sleep('1 second')),
        Effect.forever,
        Effect.delay('400 millis')
      )
      void Effect.runPromise(sample, { signal: controller.signal }).catch(() => {
        if (!controller.signal.aborted)
          progress.textContent = `Live progress unavailable on ${scope ?? 'this node'}. Query still pending.`
      })
      return stop

      function stop() {
        if (controller.signal.aborted) return
        controller.abort()
        active.delete(id)
        progress.hidden = true
        progress.replaceChildren()
      }
    },
    async cancel(connection: Connection, id: string) {
      const task = active.get(id)
      if (current() !== connection || task?.connection !== connection) {
        throw new Error('Only an active query on this connection can be cancelled.')
      }
      return Effect.runPromise(cancelRun(connection, id, scope), { signal })
    },
  }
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
    return yield* Effect.fail('No cancellation receipt for this query. Check Logs before retrying.')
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
  details.append(element('summary', 'Log entries'), grid(result))
  container.append(summary, details)
}

function grid(result: Result) {
  const wrapper = element('div', '', 'scroll')
  const table = element('table')
  const head = table.createTHead().insertRow()
  for (const column of result.meta) head.append(element('th', column.name))
  const body = table.createTBody()
  for (const values of result.data) {
    const row = body.insertRow()
    for (const value of values) row.insertCell().textContent = valueText(value)
  }
  wrapper.append(table)
  return wrapper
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

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text = '', className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}
