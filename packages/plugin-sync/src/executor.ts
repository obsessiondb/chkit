import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { withLogFields, type Logger } from '@chkit/core'
import { SpanStatusCode, trace, type Span } from '@opentelemetry/api'
import pLimit, { type LimitFunction } from 'p-limit'
import pRetry, { AbortError } from 'p-retry'
import { z } from 'zod'

import { abortable } from './abortable.js'
import { ingestionColumns, moveUnknownFields, REST_COLUMN, toJsonRow } from './destination.js'
import { BudgetExhausted, classifyFailure, describeError, RequestError, runtimeFailure } from './errors.js'
import { canonicalJson, digest, emptyCheckpoint } from './journal.js'
import { simpleLoader } from './loader.js'
import { createMessageLogger, isolateLogger } from './logger.js'
import { DEFAULT_MAX_CHUNK_ROWS } from './native-rows.js'
import { namespaceFor, namespaceForPartition, partitionBackfill, partitionKey, partitionNamespacePrefix, resolvePartitions, type PartitionBackfill, type SelectedWork } from './partitions.js'
import { openPipelineServices, pipelineServices, type PipelineServices } from './pipeline-services.js'
import { createBoundedQueue } from './queue.js'
import { partitionBudget, readerCheckpoint, snapshotState, type PartitionBudget, type ReaderCheckpoint } from './reader-checkpoint.js'
import { READER_SHUTDOWN_GRACE_MS, shutdownReader } from './reader-lifecycle.js'
import { assertUniqueRequestGroups, type SelectedStream } from './registry.js'
import { createRequestQueue, type RequestScheduler } from './request-queue.js'
import { createSourceServices, RequestRejected } from './source-context.js'
import type {
  AnyStreamDefinition,
  CheckpointEnvelope,
  CommittedCheckpoint,
  DestinationAdapter,
  ExecutionResult,
  Fetch,
  Journal,
  JournalEvent,
  PartitionHistory,
  PipelineDefinition,
  RetryOptions,
  Row,
  SinkReceipt,
  SourceChunk,
  StreamOutcome,
  StreamResult,
} from './types.js'

// Run facts are correlation only, so each run owns its own namespace: two
// overlapping processes never share the telemetry namespace.
const RUN_NAMESPACE_PREFIX = '@run:'
const DEFAULT_BATCH_SIZE = 10_000
const DEFAULT_PREFETCH_BATCHES = 1
const DEFAULT_MAX_DURATION_MS = 60 * 60_000
/** Largest delay a timer accepts: a signed 32-bit millisecond count. */
export const MAX_DURATION_MS = 2_147_483_647
const LOAD_ATTEMPTS = 3
const JOURNAL_APPEND_ATTEMPTS = 4
// Terminal facts get a bounded chance to land even after the execution is interrupted.
const TERMINAL_JOURNAL_TIMEOUT_MS = 5000
const tracer = trace.getTracer('@chkit/plugin-ingest')
const StrategyIdentitySchema = z.object({ id: z.string().min(1), version: z.int().min(1) })

export interface BackfillRequest {
  /** Stable identity: resuming the same backfill reuses its isolated checkpoint namespace. */
  id: string
  from: Date | undefined
  to: Date | undefined
}

export interface ExecutionRequest {
  selected: readonly SelectedStream[]
  partitionKeys?: readonly string[]
  backfill: BackfillRequest | undefined
}

export interface ExecutionEnv {
  journal: Journal
  destination: DestinationAdapter
  signal?: AbortSignal
  /** Host-default execution budget. Exhaustion preserves committed progress. */
  maxDurationMs?: number
  /** Finite number of mapped batches buffered between fetch and load. */
  prefetchBatches?: number
  now?: () => Date
  logger?: Logger
  /** Legacy text progress callback, used when logger is absent. */
  log?: (message: string) => void
  fetch?: Fetch
  /** Request retries; defaults to 5 with exponential backoff from 1 second. */
  retry?: RetryOptions
}

interface ResolvedEnv extends Required<Omit<ExecutionEnv, 'signal' | 'logger' | 'log'>> {
  logger?: Logger
  progressLogger: Logger
  /** Host cancellation combined with the execution deadline. */
  signal: AbortSignal
  /** Host cancellation only: distinguishes a cancelled run from an exhausted budget. */
  hostSignal: AbortSignal
}

interface PipelinePermits {
  streams: LimitFunction
  requests: RequestScheduler
  loads: LimitFunction
  services?: PipelineServices
}

interface PendingBatch {
  rows: Row[]
  /** Declared source-interval ids, or `undefined` once any chunk omitted its id. */
  intervalIds: string[] | undefined
  /** Candidate provider state that becomes safe once these rows have sink evidence. */
  state: ReaderCheckpoint | undefined
}

interface StreamProgress {
  base: CommittedCheckpoint
  startedAt: string
  /** Last journal sequence confirmed within this run. */
  seq: number
  /** Serializes appends so a sequence number is only consumed by a confirmed fact. */
  appendChain: Promise<void>
  version: number
  checkpointId: string
  successId: string
  envelope: CheckpointEnvelope | undefined
  rows: number
  batches: number
  chunks: number
  /** Unknown fields committed into `_chkit_rest` during this run. */
  restFields: Set<string>
  partition?: { streamId: string; partitionKey: string; backfill: PartitionBackfill | null }
  finishReader?: () => Promise<unknown>
}

type AppendInput = { namespaceId: string; runId: string; progress: StreamProgress; env: ResolvedEnv }
type FactFields = Partial<Omit<JournalEvent, 'namespaceId' | 'eventSeq' | 'eventKind' | 'runId'>>

/**
 * One transient execution context for one exact stream selection. The run id
 * correlates journal and telemetry evidence only: every stream plans and
 * recovers independently from its own journal-backed checkpoint.
 */
export async function runIngestion(request: ExecutionRequest, input: ExecutionEnv): Promise<ExecutionResult> {
  assertUniqueRequestGroups(request.selected.map(({ pipeline }) => pipeline))
  const deadline = new AbortController()
  const runId = randomUUID()
  const logger = input.logger && withLogFields(isolateLogger(input.logger), {
    runId,
    ...(request.backfill ? { backfillId: request.backfill.id } : {}),
  })
  const env = resolveEnv(input, deadline.signal, logger)
  // The budget is a real bound: it interrupts hung readers, retry timers and waits.
  const deadlineTimer = setTimeout(() => deadline.abort(new BudgetExhausted('execution budget exhausted')), env.maxDurationMs)
  const cutoff = new Date(env.now())
  const backfill = request.backfill && {
    id: request.backfill.id,
    from: request.backfill.from && new Date(request.backfill.from),
    to: request.backfill.to && new Date(request.backfill.to),
  }
  const streamIds = request.selected.map((entry) => entry.stream.id)

  return tracer.startActiveSpan('chkit.ingest.execution', async (span) => {
    span.setAttribute('chkit.ingest.run_id', runId)
    span.setAttribute('chkit.ingest.stream_ids', streamIds)
    try {
      logger?.info('Sync run started', { streamIds, cutoff: cutoff.toISOString() })
      const failures: StreamResult[] = []
      const selected = await checkMigration(request, backfill, env, failures)
      const work = selected.length === 0 && failures.length > 0 ? [] : await resolvePartitions(selected, {
        partitionKeys: request.partitionKeys, backfill, signal: env.signal,
        onDiscoveryError: (entry, error) => failures.push(preflightFailure(entry, namespaceFor(entry.stream.id, backfill?.id), error.message)),
      })
      const activeWork = await partitionDispatchOrder(work, backfill, env, failures)
      const permits = new Map<string, PipelinePermits>()
      const journalRun = activeWork.length > 0 || failures.length === 0
      const completed = new Map<SelectedWork, StreamResult>()
      if (journalRun) {
        await abortable(() => env.journal.ensure(), env.signal)
        await appendRunEvent(env, runEvent(1, 'run_started', runId, '', {
          streamIds,
          cutoff: cutoff.toISOString(),
          backfill: backfill?.id,
        }), env.signal)
        try {
          await Promise.all(activeWork.map(async (entry) => {
            const result = await executeSelectedStream(entry, permitsFor(permits, entry.pipeline, env.signal), backfill, runId, cutoff, env)
            completed.set(entry, result)
          }))
        } finally {
          await Promise.all([...permits.values()].map(async ({ services }) => {
            try {
              await services?.close()
            } catch (error) {
              env.progressLogger.warn('Sync pipeline service cleanup failed', { error: describeError(error) })
            }
          }))
        }
      }

      const streams = [...work.flatMap((entry) => {
        const result = completed.get(entry)
        return result ? [result] : []
      }), ...failures]
      const ok = streams.every((stream) => stream.outcome === 'succeeded')
      if (journalRun) {
        const partitions = streams.filter(({ partitionKey }) => partitionKey !== undefined)
        await appendRunEvent(env, runEvent(2, 'run_finished', runId, ok ? 'succeeded' : 'failed', {
          outcomes: Object.fromEntries(streams.map((stream) => [stream.namespaceId, stream.outcome])),
          ...(partitions.length > 0 ? { partitions: partitions.map(({ streamId, partitionKey, namespaceId }) => ({ streamId, partitionKey, namespaceId })) } : {}),
        }), terminalSignal(env.signal))
      }
      if (!ok) span.setStatus({ code: SpanStatusCode.ERROR })
      logger?.[ok ? 'info' : 'warn']('Sync run finished', {
        ok,
        streams: streams.length,
        rows: streams.reduce((sum, stream) => sum + stream.rows, 0),
      })
      return { runId, cutoff: cutoff.toISOString(), streams, ok }
    } catch (error) {
      if (logger) {
        const fields = { ok: false, error: describeError(error) }
        if (env.signal.aborted && error === env.signal.reason) {
          logger.warn(env.hostSignal.aborted ? 'Sync run cancelled' : 'Sync run budget exhausted', fields)
        } else {
          logger.error('Sync run failed', fields)
        }
      }
      throw error
    } finally {
      clearTimeout(deadlineTimer)
      span.end()
    }
  })
}

// An ordinary failure in one stream never prevents unrelated selected streams
// from being attempted: every failure is folded into that stream's result.
async function executeSelectedStream(
  entry: SelectedWork,
  permits: PipelinePermits,
  backfill: BackfillRequest | undefined,
  runId: string,
  cutoff: Date,
  env: ResolvedEnv,
): Promise<StreamResult> {
  const { stream, pipeline, namespaceId, partitionKey: key } = entry
  const partition = key === undefined ? {} : { partitionKey: key }
  const scopedLogger = env.logger && withLogFields(env.logger, {
    pipelineId: pipeline.id, streamId: stream.id, namespaceId,
    ...(key === undefined ? {} : { partitionKey: key }),
  })
  const logger = scopedLogger ?? env.progressLogger
  const progress: StreamProgress = { base: emptyCheckpoint(), startedAt: cutoff.toISOString(), seq: 0, appendChain: Promise.resolve(), version: 0, checkpointId: '', successId: '', envelope: undefined, rows: 0, batches: 0, chunks: 0, restFields: new Set() }
  if (key !== undefined) progress.partition = { streamId: stream.id, partitionKey: key, backfill: partitionBackfill(backfill) }
  const result = (outcome: StreamOutcome, error: string | undefined): StreamResult => ({
    streamId: stream.id,
    ...partition,
    pipelineId: pipeline.id,
    namespaceId,
    outcome,
    rows: progress.rows,
    batches: progress.batches,
    chunks: progress.chunks,
    checkpointVersion: progress.version,
    error,
  })

  return permits.streams(async () => {
    if (env.signal.aborted) {
      const interrupted = result(env.hostSignal.aborted ? 'cancelled' : 'budget_exhausted', 'execution interrupted before start')
      if (scopedLogger) logStreamResult(scopedLogger, interrupted)
      return interrupted
    }

    return tracer.startActiveSpan('chkit.ingest.stream', async (span) => {
      span.setAttribute('chkit.ingest.stream_id', stream.id)
      span.setAttribute('chkit.ingest.namespace_id', namespaceId)
      let completed: StreamResult
      try {
        const outcome = await executeStream({
          stream, pipeline, namespaceId, key, backfill, runId,
          cutoff: new Date(cutoff),
          permits, progress, env, logger,
        })
        completed = result(outcome, undefined)
      } catch (error) {
        const outcome: StreamOutcome = env.hostSignal.aborted ? 'cancelled' : env.signal.aborted ? 'budget_exhausted' : 'failed'
        recordFailure(span, error)
        completed = result(outcome, describeError(error))
      } finally {
        await progress.finishReader?.()
        span.end()
      }
      logStreamResult(logger, completed)
      return completed
    })
  })
}

async function checkMigration(
  request: ExecutionRequest,
  backfill: BackfillRequest | undefined,
  env: ResolvedEnv,
  failures: StreamResult[],
): Promise<SelectedStream[]> {
  const hasFacts = env.journal.hasFacts?.bind(env.journal)
  const allowLegacy = (request.partitionKeys?.length ?? 0) === 0
  const limit = pLimit(8)
  const decisions = await Promise.all(request.selected.map((entry) => limit(async () => {
    const { stream } = entry
    if (!stream.partitions && !allowLegacy) return true
    if (stream.partitions && (!hasFacts || !env.journal.readPartitionHistory)) {
      return 'Partition execution requires a journal with hasFacts and readPartitionHistory support.'
    }
    if (!hasFacts) return true
    const scope = stream.partitions
      ? { exact: stream.id, prefix: `${stream.id}#backfill:` }
      : { prefix: partitionNamespacePrefix(stream.id) }
    try {
      if (!await abortable(() => hasFacts(scope), env.signal)) return true
    } catch (error) {
      env.signal.throwIfAborted()
      return `Could not inspect journal history for stream "${stream.id}": ${describeError(error)}`
    }
    const previous = stream.partitions ? 'unpartitioned' : 'partitioned'
    return `Stream "${stream.id}" has ${previous} journal history. Keep its existing reader or use a fresh stream id and an explicit replay or state transfer.`
  })))
  return request.selected.filter((entry, index) => {
    const decision = decisions[index]
    if (typeof decision !== 'string') return true
    failures.push(preflightFailure(entry, namespaceFor(entry.stream.id, backfill?.id), decision))
    return false
  })
}

async function partitionDispatchOrder(
  work: readonly SelectedWork[],
  backfill: BackfillRequest | undefined,
  env: ResolvedEnv,
  failures: StreamResult[],
): Promise<SelectedWork[]> {
  const partitions = work.filter(({ partitionKey }) => partitionKey !== undefined)
  if (partitions.length === 0) return [...work]
  const bounds = partitionBackfill(backfill)
  const byStream = new Map<string, SelectedWork[]>()
  for (const entry of partitions) {
    const group = byStream.get(entry.stream.id) ?? []
    group.push(entry)
    byStream.set(entry.stream.id, group)
  }
  const blockedStreams = new Map<string, string>()
  const history = new Map<string, PartitionHistory>()
  const check = pLimit(8)
  await Promise.all([...byStream].map(([streamId, entries]) => check(async () => {
    try {
      if (bounds && await abortable(async () => env.journal.hasFacts?.({
        prefix: partitionNamespacePrefix(streamId, bounds.id),
        exceptBackfill: bounds,
      }), env.signal)) {
        blockedStreams.set(streamId, 'This stream was already used with a different backfill range. Use the original bounds or a new backfill id.')
        return
      }
      for (let offset = 0; offset < entries.length; offset += 512) {
        const namespaces = entries.slice(offset, offset + 512).map(({ namespaceId }) => namespaceId)
        const page = await abortable(async () => env.journal.readPartitionHistory?.(namespaces, bounds), env.signal)
        for (const row of page ?? []) history.set(row.namespaceId, row)
      }
    } catch (error) {
      env.signal.throwIfAborted()
      blockedStreams.set(streamId, `Could not inspect partition journal history: ${describeError(error)}`)
    }
  })))
  const ready = work.filter((entry) => {
    if (entry.partitionKey === undefined) return true
    const blocked = blockedStreams.get(entry.stream.id)
    if (!blocked && !history.get(entry.namespaceId)?.incompatibleBackfill) return true
    const error = blocked ?? `Partition "${entry.partitionKey}" was already used with a different backfill range. Use the original bounds or a new backfill id.`
    failures.push(preflightFailure(entry, entry.namespaceId, error))
    return false
  })
  const ranked = ready.filter(({ partitionKey }) => partitionKey !== undefined).sort((a, b) => {
    const timeA = history.get(a.namespaceId)?.lastAttemptAt ?? ''
    const timeB = history.get(b.namespaceId)?.lastAttemptAt ?? ''
    return timeA.localeCompare(timeB) || a.namespaceId.localeCompare(b.namespaceId)
  })
  let index = 0
  return ready.map((entry) => entry.partitionKey === undefined ? entry : ranked[index++] ?? entry)
}

function preflightFailure(entry: SelectedStream & { partitionKey?: string }, namespaceId: string, error: string): StreamResult {
  return {
    streamId: entry.stream.id,
    pipelineId: entry.pipeline.id,
    namespaceId,
    ...(entry.partitionKey === undefined ? {} : { partitionKey: entry.partitionKey }),
    outcome: 'failed',
    rows: 0,
    batches: 0,
    chunks: 0,
    checkpointVersion: 0,
    error,
  }
}

function logStreamResult(logger: Logger, result: StreamResult): void {
  const { namespaceId, outcome, rows, batches, chunks, checkpointVersion, error } = result
  const fields = { outcome, rows, batches, chunks, checkpointVersion, ...(error === undefined ? {} : { error }) }
  const label = result.partitionKey === undefined ? namespaceId : `${result.streamId}[${result.partitionKey}]`
  const status = `${label}: ${outcome}`
  const message = error === undefined ? `${status} (${rows} rows, ${batches} batches, checkpoint v${checkpointVersion})` : status
  if (outcome === 'succeeded') logger.info(message, fields)
  else if (outcome === 'failed') logger.error(message, fields)
  else logger.warn(message, fields)
}

async function executeStream(input: {
  stream: AnyStreamDefinition
  pipeline: PipelineDefinition
  namespaceId: string
  key: string | undefined
  backfill: BackfillRequest | undefined
  runId: string
  cutoff: Date
  permits: PipelinePermits
  progress: StreamProgress
  env: ResolvedEnv
  logger: Logger
}): Promise<StreamOutcome> {
  const { stream, pipeline, namespaceId, progress, env, logger } = input
  const committed = await abortable(() => env.journal.readCheckpoint(namespaceId), env.signal)
  progress.base = committed
  progress.version = committed.version
  progress.checkpointId = committed.checkpointId
  progress.successId = committed.successId
  progress.envelope = committed.envelope

  let workId = ''
  let outcome: StreamOutcome = 'failed'
  let failure: unknown

  try {
    const missing = ingestionColumns.filter((required) => !stream.destination.columns.some((column) => column.name === required.name))
    if (missing.length > 0) {
      throw new Error(`Stream "${stream.id}" destination ${stream.destination.database}.${stream.destination.name} is missing ${missing.map((column) => column.name).join(', ')}. Spread ingestionColumns into its columns.`)
    }
    const state = restoreState(stream, progress.envelope, namespaceId)
    const selection: unknown = stream.incremental.plan({
      state,
      cutoff: new Date(input.cutoff),
      range: input.backfill ? {
        from: input.backfill.from && new Date(input.backfill.from),
        to: input.backfill.to && new Date(input.backfill.to),
      } : undefined,
    })
    const selectionJson = canonicalJson(selection)
    workId = digest([namespaceId, progress.successId, progress.checkpointId, selectionJson]).slice(0, 24)
    // A planned unit of work and its attempt share one insert.
    await appendFacts(input, [
      { eventKind: 'work_planned', fields: { workId, workState: 'planned', detail: { selection: selection === undefined ? undefined : JSON.parse(selectionJson), strategy: stream.incremental.id, strategyVersion: stream.incremental.version, pipelineId: pipeline.id } } },
      { eventKind: 'attempt_started', fields: { workId, attemptNo: 1, workState: 'running' } },
    ])
    outcome = await readAndLoad({ ...input, workId, attemptNo: 1, state, selection })
  } catch (error) {
    failure = runtimeFailure(error)
    if (env.signal.aborted) {
      outcome = env.hostSignal.aborted ? 'cancelled' : 'budget_exhausted'
      // Exhausting the budget is incomplete: committed progress stands.
      if (outcome === 'budget_exhausted') failure = undefined
    }
  }

  if (progress.restFields.size > 0) {
    const restFields = [...progress.restFields].sort()
    logger.warn(`${namespaceId}: kept fields without a column in ${REST_COLUMN}: ${restFields.join(', ')}`, { restFields })
  }
  await append(input, 'work_finished', {
    workId,
    workState: failure === undefined ? outcome : outcome === 'cancelled' ? 'cancelled' : 'failed',
    errorClass: failure === undefined ? '' : classifyFailure(failure, env.signal).kind,
    detail: {
      rows: progress.rows, batches: progress.batches, chunks: progress.chunks,
      error: failure === undefined ? undefined : describeError(failure),
      ...(failure instanceof RequestError && requestFacts(failure)),
    },
  })
  if (failure !== undefined) throw failure
  return outcome
}

/**
 * Pull the reader through a finite buffer into the loader. Exactly one next()
 * is pending at a time, and source progress is appended to the journal only
 * after the covering rows have sink evidence.
 */
async function readAndLoad(input: {
  stream: AnyStreamDefinition
  namespaceId: string
  key: string | undefined
  runId: string
  cutoff: Date
  permits: PipelinePermits
  progress: StreamProgress
  env: ResolvedEnv
  logger: Logger
  workId: string
  attemptNo: number
  state: unknown
  selection: unknown
}): Promise<StreamOutcome> {
  const { stream, namespaceId, key, progress, env, logger } = input
  const group = stream.partitions?.requestGroup
  const scheduler = input.permits.requests
  const cooldownKey = key === undefined ? undefined : namespaceForPartition(stream.id, key)
  const requests = group === undefined
    ? cooldownKey === undefined ? scheduler : scheduler.forPartition(cooldownKey)
    : scheduler.forGroup(group, stream.partitions?.cooldown === 'partition' ? cooldownKey : undefined)
  const maxChunks = stream.budget?.maxChunks ?? Infinity
  if (progress.chunks >= maxChunks) return 'budget_exhausted'
  const local = new AbortController()
  const signal = AbortSignal.any([env.signal, local.signal])
  const queue = createBoundedQueue<PendingBatch>(env.prefetchBatches)
  const batchSize = stream.batchSize ?? DEFAULT_BATCH_SIZE
  let budgetExhausted = false
  // Set once this attempt has reported its outcome: detached work that finishes
  // later may have written rows (at-least-once) but must never commit progress.
  let abandoned = false

  const produce = async () => {
    let pending = emptyBatch()
    let canPair = false
    const limit = new AbortController()
    const readerSignal = key === undefined ? signal : AbortSignal.any([signal, limit.signal])
    // At the cap, let one acknowledged emit reach its checkpoint. Stop only the
    // reader on any intervening request or write, leaving accepted loads to drain.
    const before: PartitionBudget = (operation) => {
      if (operation === 'checkpoint' && canPair) return
      canPair = false
      if (budgetExhausted) limit.abort(new BudgetExhausted('chunk budget exhausted'))
    }
    const readContext = {
      ...(key !== undefined && { [partitionBudget]: before }),
      streamId: stream.id,
      ...(key === undefined ? {} : { [partitionKey]: key }),
      ...(input.permits.services ? { [pipelineServices]: input.permits.services.value } : {}),
      logger,
      selection: input.selection,
      state: input.state,
      cutoff: input.cutoff,
      ...createSourceServices({
        signal: readerSignal,
        ...(key !== undefined && { beforeRequest: () => before('request') }),
        fetch: env.fetch,
        retry: env.retry,
        queue: requests,
        oneFetchPerAttempt: group !== undefined,
        onRetry: (context, retryAfterMs, options) => {
          // p-retry owns the randomized backoff; record only a provider's known not-before time,
          // and none when it lies beyond the range of a Date.
          const retryAt = new Date(env.now().getTime() + (retryAfterMs ?? Number.NaN))
          const cause = context.error.cause
          const diagnostic = cause instanceof RequestRejected ? cause.diagnostic ?? RequestError.from(cause.error) : RequestError.from(cause)
          return append(input, 'retry_scheduled', {
            workId: input.workId,
            attemptNo: input.attemptNo,
            retryAt: Number.isNaN(retryAt.getTime()) ? undefined : retryAt,
            errorClass: context.error.classification.kind,
            detail: { label: options?.label ?? 'source', sourceAttempt: context.attemptNumber, error: diagnostic.message, ...requestFacts(diagnostic) },
          })
        },
      }),
    }
    const reader = stream.read(readContext)

    // Iterate by hand so a hung next() can be abandoned on abort; return() still
    // runs on every exit so the reader's finally blocks own cursor cleanup.
    const shutdown = shutdownReader in reader ? reader[shutdownReader] : undefined
    const native = typeof shutdown === 'function'
    if (native) progress.finishReader = shutdown as () => Promise<unknown>
    const iterator = reader[Symbol.asyncIterator]()
    const maxChunkRows = stream.budget?.maxChunkRows ?? DEFAULT_MAX_CHUNK_ROWS
    try {
      while (!budgetExhausted || canPair) {
        const step = await abortable(() => iterator.next(), readerSignal)
        if (step.done) break
        const chunk: unknown = step.value
        assertValidChunk(stream.id, chunk, maxChunkRows)
        const rows = chunk.rows
        const submitted = (chunk as SourceChunk & { [readerCheckpoint]?: ReaderCheckpoint })[readerCheckpoint]
        const candidate = submitted ?? (chunk.state === undefined ? undefined : { value: snapshotState(stream.incremental, chunk.state) })
        if (!canPair || submitted?.partitionOperation !== 'checkpoint') progress.chunks += 1
        canPair = submitted?.partitionOperation === 'emit'
        // A chunk that declares its source interval is one logical write unit:
        // it is never merged with neighbours, so a replay regroups identically
        // even when row counts changed.
        if (chunk.id !== undefined && pending.rows.length > 0) {
          await queue.push(pending, signal)
          pending = emptyBatch()
        }
        for (const row of rows) pending.rows.push(row)
        if (pending.intervalIds) {
          if (chunk.id === undefined) pending.intervalIds = undefined
          else pending.intervalIds.push(chunk.id)
        }
        if (candidate) pending.state = candidate
        if (candidate?.committed || chunk.id !== undefined || pending.rows.length >= batchSize) {
          await queue.push(pending, signal)
          pending = emptyBatch()
        }
        if (progress.chunks >= maxChunks) budgetExhausted = true
      }
    } catch (error) {
      if (!limit.signal.aborted || signal.aborted) throw error
    } finally {
      // Never await an uncooperative reader: cleanup is best effort once we leave.
      void (async () => iterator.return?.())().catch(() => undefined)
    }

    // Only a fully consumed selection may claim the strategy's completion state.
    if (!budgetExhausted) {
      const completed: unknown = stream.incremental.complete?.({ state: input.state, selection: input.selection })
      if (completed !== undefined) pending.state = { value: snapshotState(stream.incremental, completed) }
    }
    if (pending.rows.length > 0 || pending.state !== undefined) await queue.push(pending, signal)
    queue.close()
  }

  const consume = async () => {
    // Batch identity uses the last successful sync and checkpoint identities,
    // plus the batch's position since that boundary, so a
    // replay in a fresh process reproduces the same id and deduplication token.
    // Declared source-interval ids complete the identity; without them a
    // content hash does, preferring a possible duplicate over suppressing rows
    // that changed between attempts.
    let sinceBoundary = 0
    for (let batch = await queue.pop(signal); batch !== undefined; batch = await queue.pop(signal)) {
      const shaped = moveUnknownFields(stream.id, stream.destination, batch.rows)
      const discriminator = batch.intervalIds ? `interval:${canonicalJson(batch.intervalIds)}` : `content:${digest(rowContents(shaped.rows))}`
      const identity = [namespaceId, progress.successId, progress.checkpointId, String(sinceBoundary), discriminator]
      if (progress.partition?.backfill) identity.push(canonicalJson(progress.partition.backfill))
      const batchId = digest(identity).slice(0, 32)
      const receipt = await loadBatch(input, batchId, shaped.rows, signal)
      if (abandoned) return
      if (key !== undefined) {
        signal.throwIfAborted()
        assertPartitionReceipt(receipt, shaped.rows.length)
        // A concurrent publication can fail while a cursor-bearing write is in flight.
        batch.state?.assertPublishable?.()
      }
      const envelope: CheckpointEnvelope | undefined = batch.state?.value !== undefined
        ? { strategy: stream.incremental.id, version: stream.incremental.version, state: batch.state.value }
        : progress.envelope
      const advanced = canonicalJson(envelope ?? null) !== canonicalJson(progress.envelope ?? null)
      const expected = progress.version
      const version = advanced ? expected + 1 : expected
      await append(input, 'batch_committed', {
        workId: input.workId,
        attemptNo: input.attemptNo,
        batchId,
        expectedCheckpointVersion: expected,
        checkpointVersion: version,
        checkpoint: envelope,
        sinkEvidence: receipt.evidence,
        detail: { rows: receipt.rows, writeUnits: receipt.writeUnits },
      }, key === undefined ? undefined : signal)
      if (abandoned) return
      sinceBoundary = advanced ? 0 : sinceBoundary + 1
      progress.version = version
      progress.envelope = envelope
      progress.rows += receipt.rows
      progress.batches += 1
      for (const field of shaped.fields) progress.restFields.add(field)
      batch.state?.committed?.()
    }
  }

  // The first failure is the root cause; the sibling only fails because of the
  // induced abort, so it must not mask what actually went wrong.
  let rootCause: { error: unknown } | undefined
  const settled = Promise.allSettled(
    [produce(), consume()].map((task) =>
      task.catch((error: unknown) => {
        rootCause ??= { error }
        local.abort(error)
      })
    )
  )
  // After a failure, a source operation that ignores its signal must not pin
  // the stream (and its permits) forever.
  try {
    await Promise.race([settled, graceAfterAbort(signal, READER_SHUTDOWN_GRACE_MS)])
    if (rootCause) throw rootCause.error
    signal.throwIfAborted()
    if (budgetExhausted) {
      logger.warn(`${namespaceId}: execution budget exhausted; committed progress is preserved`, { maxChunks })
      return 'budget_exhausted'
    }
    return 'succeeded'
  } finally {
    abandoned = true
    local.abort(new DOMException('Reader attempt has ended', 'AbortError'))
  }
}

// A fresh Loader instance per attempt. An ambiguous acknowledgement replays the
// same stable batch identity and accepts a possible duplicate over data loss.
async function loadBatch(
  input: { stream: AnyStreamDefinition; runId: string; permits: PipelinePermits; env: ResolvedEnv },
  batchId: string,
  rows: readonly Row[],
  signal: AbortSignal
): Promise<SinkReceipt> {
  const factory = input.stream.loader ?? simpleLoader()
  return tracer.startActiveSpan('chkit.ingest.load', async (span) => {
    span.setAttribute('chkit.ingest.batch_id', batchId)
    span.setAttribute('chkit.ingest.rows', rows.length)
    try {
      return await pRetry(() => input.permits.loads(async () => {
        signal.throwIfAborted()
        // The load limit covers only the active write, never p-retry's backoff.
        let loader: ReturnType<typeof factory>
        try {
          loader = factory({
            streamId: input.stream.id,
            runId: input.runId,
            table: input.stream.destination,
            destination: input.env.destination,
            signal,
          })
        } catch (error) {
          // Construction errors are not ambiguous sink acknowledgements.
          throw new AbortError(error instanceof Error ? error : new Error(String(error)))
        }
        try {
          await loader.write({ batchId, rows })
          return await loader.finalize()
        } catch (error) {
          // Cleanup must not replace the write failure that decides the retry.
          await loader.abort(error).catch((cleanupError: unknown) => {
            span.recordException(cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)))
          })
          throw error
        }
      }), {
        retries: LOAD_ATTEMPTS - 1,
        minTimeout: 1000,
        signal,
      })
    } catch (error) {
      recordFailure(span, error)
      throw error
    } finally {
      span.end()
    }
  })
}

function assertPartitionReceipt(receipt: SinkReceipt, rowCount: number): void {
  if (
    receipt.rows !== rowCount ||
    !Number.isSafeInteger(receipt.writeUnits) || receipt.writeUnits < 0 ||
    (receipt.evidence === 'none_required'
      ? rowCount !== 0 || receipt.rows !== 0 || receipt.writeUnits !== 0
      : receipt.evidence !== 'clickhouse_ack' || receipt.writeUnits === 0)
  ) {
    throw new Error('The partition loader did not return supported sink evidence for this commit.')
  }
}

function restoreState(stream: AnyStreamDefinition, envelope: CheckpointEnvelope | undefined, namespaceId: string): unknown {
  if (!StrategyIdentitySchema.safeParse(stream.incremental).success) {
    throw new Error(`Stream "${stream.id}": incremental strategy must have a non-empty id and a safe integer version of at least 1, otherwise its checkpoints can never be read back.`)
  }
  if (!envelope) return undefined
  if (envelope.strategy !== stream.incremental.id || envelope.version !== stream.incremental.version) {
    throw new Error(
      `Checkpoint for "${namespaceId}" was written by strategy ${envelope.strategy}@${envelope.version}, but the stream now declares ${stream.incremental.id}@${stream.incremental.version}. ` +
        'ChKit never silently reinterprets a checkpoint: migrate the state explicitly, use a new stream id, or run a separately namespaced backfill.'
    )
  }
  return stream.incremental.parseState(JSON.parse(canonicalJson(envelope.state)))
}

function append(input: AppendInput, eventKind: JournalEvent['eventKind'], fields: FactFields, signal?: AbortSignal): Promise<void> {
  return appendFacts(input, [{ eventKind, fields }], signal)
}

// Appends for one namespace are serialized and sequence numbers are taken only
// when the write starts, so facts that never land cannot leave a gap. Facts
// passed together share one atomic insert. An ambiguous failure retries the
// exact same deterministic facts.
function appendFacts(
  input: AppendInput,
  facts: ReadonlyArray<{ eventKind: JournalEvent['eventKind']; fields: FactFields }>,
  abortSignal?: AbortSignal,
): Promise<void> {
  const { progress, env } = input
  const signal = abortSignal ?? (facts.some((fact) => fact.eventKind === 'work_finished') ? terminalSignal(env.signal) : env.signal)
  const write = progress.appendChain.then(async () => {
    signal.throwIfAborted()
    const events = facts.map(({ eventKind, fields }, index): JournalEvent => ({
      namespaceId: input.namespaceId,
      eventSeq: progress.seq + 1 + index,
      eventKind,
      runId: input.runId,
      workId: fields.workId ?? '',
      attemptNo: fields.attemptNo ?? 0,
      batchId: fields.batchId ?? '',
      expectedCheckpointVersion: fields.expectedCheckpointVersion ?? progress.version,
      checkpointVersion: fields.checkpointVersion ?? progress.version,
      checkpoint: fields.checkpoint,
      workState: fields.workState ?? '',
      sinkEvidence: fields.sinkEvidence ?? '',
      retryAt: fields.retryAt,
      errorClass: fields.errorClass ?? '',
      detail: progress.seq === 0 && index === 0
        ? { ...fields.detail, journal: { version: 2, startedAt: progress.startedAt, base: progress.base, ...progress.partition } }
        : fields.detail ?? {},
    }))
    await pRetry(() => abortable(() => env.journal.append(events), signal), {
      retries: JOURNAL_APPEND_ATTEMPTS - 1,
      minTimeout: 250,
      signal,
    })
    for (const event of events) {
      if (event.eventKind === 'batch_committed' && event.checkpointVersion > event.expectedCheckpointVersion) {
        progress.checkpointId = `${event.runId}:${event.eventSeq}`
      }
    }
    progress.seq += events.length
  })
  // A fact that could not be confirmed poisons the chain: a later append must
  // not reuse its sequence number, because the unconfirmed write may have landed.
  progress.appendChain = write
  write.catch(() => undefined)
  return abortable(() => write, signal)
}

// Run facts are deterministic too, so they get the same bounded retry as
// namespace appends instead of failing the whole run on one transient error.
function appendRunEvent(env: ResolvedEnv, event: JournalEvent, signal: AbortSignal): Promise<void> {
  return abortable(() => pRetry(() => abortable(() => env.journal.append([event]), signal), {
    retries: JOURNAL_APPEND_ATTEMPTS - 1,
    minTimeout: 250,
    signal,
  }), signal)
}

// A live run bounds terminal facts by its own deadline, not by a fixed window
// that a slow but healthy journal write can outlast. Only once the run has
// been interrupted does the fixed grace period apply.
function terminalSignal(runSignal: AbortSignal): AbortSignal {
  if (runSignal.aborted) return AbortSignal.timeout(TERMINAL_JOURNAL_TIMEOUT_MS)
  const grace = new AbortController()
  void graceAfterAbort(runSignal, TERMINAL_JOURNAL_TIMEOUT_MS).then(() => {
    grace.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  })
  return grace.signal
}

function runEvent(seq: number, eventKind: 'run_started' | 'run_finished', runId: string, workState: JournalEvent['workState'], detail: Record<string, unknown>): JournalEvent {
  return {
    namespaceId: `${RUN_NAMESPACE_PREFIX}${runId}`,
    eventSeq: seq,
    eventKind,
    runId,
    workId: runId,
    attemptNo: 0,
    batchId: '',
    expectedCheckpointVersion: 0,
    checkpointVersion: 0,
    checkpoint: undefined,
    workState,
    sinkEvidence: '',
    retryAt: undefined,
    errorClass: '',
    detail,
  }
}

function assertValidChunk(
  streamId: string,
  chunk: unknown,
  maxChunkRows: number
): asserts chunk is { rows: readonly Row[]; state?: unknown; id?: string } {
  if (typeof chunk !== 'object' || chunk === null || !('rows' in chunk) || !Array.isArray(chunk.rows)) {
    throw new Error(`Stream "${streamId}" yielded a chunk without a "rows" array.`)
  }
  if ('id' in chunk && chunk.id !== undefined && typeof chunk.id !== 'string') {
    throw new Error(`Stream "${streamId}" yielded a chunk whose "id" is not a string.`)
  }
  if (chunk.rows.length > maxChunkRows) {
    throw new Error(
      `Stream "${streamId}" yielded a chunk of ${chunk.rows.length} rows, above the ${maxChunkRows}-row bound. Yield smaller chunks or raise budget.maxChunkRows.`
    )
  }
}

function emptyBatch(): PendingBatch {
  return { rows: [], intervalIds: [], state: undefined }
}

function* rowContents(rows: readonly Row[]): Iterable<string> {
  for (const row of rows) yield canonicalJson(toJsonRow(row))
}

/** Resolves a fixed grace period after the signal aborts; never resolves otherwise. */
function graceAfterAbort(signal: AbortSignal, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    const start = () => {
      void sleep(graceMs, undefined, { ref: false }).then(resolve)
    }
    if (signal.aborted) start()
    else signal.addEventListener('abort', start, { once: true })
  })
}

function permitsFor(cache: Map<string, PipelinePermits>, pipeline: PipelineDefinition, signal: AbortSignal): PipelinePermits {
  const existing = cache.get(pipeline.id)
  if (existing) return existing
  const created: PipelinePermits = {
    streams: pLimit(pipeline.maxStreams),
    requests: createRequestQueue(pipeline.maxFetches, pipeline.requestLimits),
    loads: pLimit(pipeline.maxLoads),
    services: pipeline[openPipelineServices]?.(signal),
  }
  cache.set(pipeline.id, created)
  return created
}

const NEVER_ABORTED = new AbortController().signal

function resolveEnv(input: ExecutionEnv, deadlineSignal: AbortSignal, logger: Logger | undefined): ResolvedEnv {
  const now = input.now ?? (() => new Date())
  const maxDurationMs = input.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
  // setTimeout clamps a delay outside the signed 32-bit range (Infinity included) to 1 ms,
  // which would expire the budget before the first fetch instead of never.
  if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
    throw new Error(`maxDurationMs must be a positive number of milliseconds up to ${MAX_DURATION_MS}.`)
  }
  const prefetchBatches = input.prefetchBatches ?? DEFAULT_PREFETCH_BATCHES
  if (!Number.isInteger(prefetchBatches) || prefetchBatches <= 0) {
    throw new Error('prefetchBatches must be a positive integer.')
  }
  return {
    journal: input.journal,
    destination: input.destination,
    signal: AbortSignal.any([input.signal ?? NEVER_ABORTED, deadlineSignal]),
    hostSignal: input.signal ?? NEVER_ABORTED,
    maxDurationMs,
    prefetchBatches,
    now,
    logger,
    progressLogger: createMessageLogger(input.log),
    fetch: input.fetch ?? ((url, init) => fetch(url, init)),
    retry: input.retry ?? {},
  }
}

function recordFailure(span: Span, error: unknown): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message: describeError(error) })
  if (error instanceof Error) span.recordException(error)
}

function requestFacts(error: RequestError) {
  return {
    ...(error.status !== undefined && { status: error.status }),
    ...(error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
  }
}
