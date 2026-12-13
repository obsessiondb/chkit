import type { Logger } from '@chkit/core'

import { validateJournalHistory } from './journal-history.js'
import { canonicalJson, toJournalRow, type JournalRow } from './journal.js'
import { createMessageLogger } from './logger.js'
import { createRequestQueue } from './request-queue.js'
import { createSourceServices } from './source-context.js'
import type { CommittedCheckpoint, DestinationAdapter, Fetch, Journal, JournalEvent, ReadContext, RetryOptions, Row, SourceContext } from './types.js'

export interface MemoryJournal extends Journal {
  readonly events: JournalEvent[]
  readonly rows: JournalRow[]
}

export interface MemoryDestination extends DestinationAdapter {
  /** Physical rows per `database.table`, after token deduplication. */
  readonly tables: Map<string, Row[]>
  readonly tokens: string[]
}

/** In-memory journal with the same projection semantics as the ClickHouse one. */
export function createMemoryJournal(options: { now?: () => Date } = {}): MemoryJournal {
  const events: JournalEvent[] = []
  const rows: JournalRow[] = []
  const now = options.now ?? (() => new Date())
  return {
    events,
    rows,
    async ensure() {},
    async append(appended) {
      for (const event of appended) {
        const row = toJournalRow(event, 'memory', now())
        if (rows.some((existing) => existing.event_id === row.event_id && existing.payload_hash === row.payload_hash)) continue
        events.push(event)
        rows.push(row)
      }
    },
    async hasFacts({ exact, prefix, exceptBackfill }) {
      if (exceptBackfill !== undefined) {
        const expected = canonicalJson(exceptBackfill)
        return rows.some((row) => row.namespace_id.startsWith(prefix) && row.event_seq === '1' &&
          canonicalJson(JSON.parse(row.detail_json).journal?.backfill) !== expected)
      }
      return events.some(({ namespaceId }) => namespaceId === exact || namespaceId.startsWith(prefix)) ||
        rows.some(({ namespace_id }) => namespace_id === exact || namespace_id.startsWith(prefix))
    },
    async readPartitionHistory(namespaceIds, backfill) {
      const wanted = new Set(namespaceIds)
      const history = new Map<string, { namespaceId: string; lastAttemptAt: string; incompatibleBackfill: boolean }>()
      for (const row of rows) {
        if (row.event_seq !== '1' || !wanted.has(row.namespace_id)) continue
        const activity = history.get(row.namespace_id) ?? { namespaceId: row.namespace_id, lastAttemptAt: '', incompatibleBackfill: false }
        if (row.event_at > activity.lastAttemptAt) activity.lastAttemptAt = row.event_at
        if (canonicalJson(JSON.parse(row.detail_json).journal?.backfill) !== canonicalJson(backfill)) {
          activity.incompatibleBackfill = true
        }
        history.set(row.namespace_id, activity)
      }
      return [...history.values()]
    },
    async readCheckpoint(namespaceId): Promise<CommittedCheckpoint> {
      // Older test fixtures restore a journal by copying its public events.
      // Materialize any such events before projecting the checkpoint so the
      // in-memory adapter preserves that supported testing workflow.
      const known = new Set(rows.map((row) => `${row.event_id}\0${row.payload_hash}`))
      for (const event of events) {
        const row = toJournalRow(event, 'memory', now())
        const identity = `${row.event_id}\0${row.payload_hash}`
        if (known.has(identity)) continue
        known.add(identity)
        rows.push(row)
      }
      return validateJournalHistory(rows.filter((row) => row.namespace_id === namespaceId), namespaceId).checkpoint
    },
  }
}

/** In-memory destination that honours `insert_deduplication_token` like ClickHouse. */
export function createMemoryDestination(): MemoryDestination {
  const tables = new Map<string, Row[]>()
  const tokens: string[] = []
  return {
    tables,
    tokens,
    async insert({ table, rows, token }) {
      const key = `${table.database}.${table.name}`
      if (tokens.includes(`${key}:${token}`)) return
      tokens.push(`${key}:${token}`)
      tables.set(key, [...(tables.get(key) ?? []), ...rows])
    },
  }
}

export interface TestSourceOptions {
  fetch: Fetch
  signal?: AbortSignal
  /** Defaults to no retries, so a test sees the first failure. */
  retry?: RetryOptions
}

/** A source context with the runtime's request handling, for calling a client or reader directly. */
export function createSourceContext(options: TestSourceOptions): SourceContext {
  return createSourceServices({
    signal: options.signal ?? new AbortController().signal,
    fetch: options.fetch,
    retry: options.retry ?? { retries: 0 },
    queue: createRequestQueue(Number.POSITIVE_INFINITY),
    onRetry: () => undefined,
  })
}

export function createReadContext<TSelection, TState>(options: TestSourceOptions & {
  selection: TSelection
  state?: TState
  cutoff?: Date
  streamId?: string
  logger?: Logger
}): ReadContext<TSelection, TState> {
  return {
    ...createSourceContext(options),
    streamId: options.streamId ?? 'test.stream',
    logger: options.logger ?? createMessageLogger(),
    selection: options.selection,
    state: options.state,
    cutoff: options.cutoff ?? new Date(),
  }
}
