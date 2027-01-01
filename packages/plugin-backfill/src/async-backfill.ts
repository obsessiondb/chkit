import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  allReplicas,
  isSendNotAdmitted,
  probeReplicaAccess,
  SEND_CONNECT_TIMEOUT_MS,
  STRICT_READ_SETTINGS,
  stringLiteral,
  type ClickHouseExecutor,
} from '@chkit/clickhouse'
import pMap from 'p-map'

export interface BackfillOptions {
  executor: ClickHouseExecutor
  /** The replicas to read on resume. Defaults to the cluster `default` (a multi-replica ObsessionDB service). */
  cluster?: string
  /** Namespace of the deterministic query ids. */
  planId: string
  chunks: Array<{ id: string; from?: string; to?: string; [key: string]: unknown }>
  /** Called once per chunk, at submit time. */
  buildQuery: (chunk: { id: string; from?: string; to?: string }) => string
  /** Max concurrent queries on the server. Defaults to 3. */
  concurrency?: number
  /** Defaults to 5000. */
  pollIntervalMs?: number
  /** Consecutive poll errors before the chunk's outcome is unknown and the run stops. Defaults to 10. */
  maxPollErrors?: number
  /** Called whenever progress changes; persist it here. */
  onProgress?: (progress: BackfillProgress) => void | Promise<void>
  resumeFrom?: BackfillProgress
  /** The format of `resumeFrom`: `CHECKPOINT_VERSION` for progress this release reported. Omit it for older progress. */
  checkpointVersion?: number
  /** Replay chunks that the server shows failed before they wrote any row. */
  replayFailed?: boolean
  /** Replay chunks with an unknown outcome instead of stopping. It can write their rows twice. */
  acceptUnknown?: boolean
  /** Extra reads on resume while an outcome is unsettled. Defaults to 5. */
  outcomeRecheckAttempts?: number
  /** Defaults to 2000. */
  outcomeRecheckIntervalMs?: number
  /**
   * Stops the run with a `BackfillInterruptedError`; chunks already sent keep running on the server.
   * Needs an executor with `submitSendsOnce`: another one could send after the interrupt returned.
   */
  signal?: AbortSignal
  /** How long an interrupt waits for admitted requests before it destroys them. Defaults to the connect timeout plus 5 s. */
  handoffTimeoutMs?: number
  /** The reason why no failure of this target can be proven; its failures are then unknown, never failed. */
  unprovableFailures?: string
}

export interface BackfillChunkState {
  status: 'pending' | 'submitted' | 'running' | 'done' | 'failed'
  queryId?: string
  submittedAt?: string
  finishedAt?: string
  readRows?: number
  readBytes?: number
  writtenRows?: number
  writtenBytes?: number
  elapsedMs?: number
  durationMs?: number
  error?: string
  /** Sent once under its query id. Without it a failure row proves nothing: older releases could send one id twice. */
  singleSend?: boolean
  /** Kept once seen: the query can leave system.processes before its query_log row is visible. */
  secondaryQueryId?: string
}

export type BackfillProgress = Record<string, BackfillChunkState>

/** From version 3 on, every query id is saved before its submit, and `singleSend` marks an attempt sent once. */
export const CHECKPOINT_VERSION = 3

// Must cover query_log's default 7.5 s flush interval.
const OUTCOME_RECHECK_ATTEMPTS = 5
const OUTCOME_RECHECK_INTERVAL_MS = 2000
const REPLAY_BOUND_MARGIN_MS = 60 * 60 * 1000

export interface BackfillResult {
  total: number
  completed: number
  failed: number
  progress: BackfillProgress
}

export class BackfillInterruptedError extends Error {
  readonly note?: string
  /** A request of the run may still be sent, so the plan's lock must stay. */
  readonly keepLock: boolean

  constructor(message: string, options: { note?: string; keepLock?: boolean } = {}) {
    super(options.note ? `${message} ${options.note}` : message)
    this.note = options.note
    this.keepLock = options.keepLock === true
  }
}

const ABANDON_GRACE_MS = 1000

function chunkQueryId(planId: string, chunkId: string): string {
  return `backfill-${planId}-${chunkId}`
}

/** Random, so its query_log rows belong to this attempt alone. The prefix lets syncProgress find it. */
function replayQueryId(planId: string, chunkId: string): string {
  return `${chunkQueryId(planId, chunkId)}-${randomUUID()}`
}

function runningState(state: BackfillChunkState, row: RunningRow): { state: BackfillChunkState; changed: boolean } {
  const next: BackfillChunkState = {
    ...state,
    status: 'running',
    readRows: Number(row.read_rows),
    readBytes: Number(row.read_bytes),
    // Written rows are evidence against a replay, so the count never goes down.
    writtenRows: raisedWrittenRows(state, rowCount(row.written_rows)),
    writtenBytes: Number(row.written_bytes),
    elapsedMs: Math.round(Number(row.elapsed) * 1000),
  }
  const changed =
    state.status !== 'running' ||
    state.readRows !== next.readRows ||
    state.writtenRows !== next.writtenRows ||
    state.elapsedMs !== next.elapsedMs
  return { state: next, changed }
}

function getChunk(progress: BackfillProgress, id: string): BackfillChunkState {
  const state = progress[id]
  if (!state) throw new Error(`No progress entry for chunk ${id}`)
  return state
}

function updateChunk(
  progress: BackfillProgress,
  id: string,
  next: BackfillChunkState,
): BackfillProgress {
  return { ...progress, [id]: next }
}

const ID_BEFORE_SUBMIT_VERSION = 2

/**
 * A release that ignores `singleSend` keeps it but may resend the id, so it proves nothing in another format.
 * Before version 2 the id was saved only after the submit, so a pending or missing chunk may have run.
 */
function upgradeProgress(
  planId: string,
  chunks: Array<{ id: string }>,
  progress: BackfillProgress,
  version: number | undefined,
): BackfillProgress {
  let upgraded = progress
  for (const chunk of chunks) {
    const saved = progress[chunk.id]
    const { singleSend: _untrusted, ...state } = saved ?? { status: 'pending' as const }
    if (version === ID_BEFORE_SUBMIT_VERSION || state.status === 'done' || state.status === 'failed' || state.queryId !== undefined) {
      if (saved) upgraded = updateChunk(upgraded, chunk.id, state)
      continue
    }
    upgraded = updateChunk(upgraded, chunk.id, { ...state, queryId: chunkQueryId(planId, chunk.id) })
  }
  return upgraded
}

/** A chunk runs on the replica that received it, so every replica is read, and one that cannot be read fails the sync. */
export async function syncProgress(
  executor: ClickHouseExecutor,
  planId: string,
  chunks: Array<{ id: string }>,
  progress: BackfillProgress,
  options: EvidenceReads = {},
): Promise<BackfillProgress> {
  const chunkIds = chunksToSync(chunks, progress)
  if (chunkIds.length === 0) return progress
  const evidence = await readChunkQueries(executor, planId, { prefix: `backfill-${planId}-` }, options)
  return applyEvidence(planId, chunkIds, progress, evidence, false).progress
}

function chunksToSync(chunks: Array<{ id: string }>, progress: BackfillProgress): string[] {
  return chunks.filter((chunk) => {
    const state = progress[chunk.id]
    return state !== undefined && state.status !== 'done'
  }).map((chunk) => chunk.id)
}

interface UnknownAttempt {
  chunkId: string
  queryId: string
  reason: string
}

/** The last read has no time bound, so a replica clock that is off cannot hide a row. */
async function reconcileProgress(
  executor: ClickHouseExecutor,
  planId: string,
  chunks: Array<{ id: string }>,
  progress: BackfillProgress,
  options: EvidenceReads & {
    attempts: number
    intervalMs: number
    signal?: AbortSignal
    /** Called before the next read or wait, so a later read that fails loses nothing. */
    persist?: (progress: BackfillProgress) => Promise<void>
  },
): Promise<{ progress: BackfillProgress; unknown: UnknownAttempt[] }> {
  let chunkIds = chunksToSync(chunks, progress)
  if (chunkIds.length === 0) return { progress, unknown: [] }
  const reads = { cluster: options.cluster, unprovableFailures: options.unprovableFailures }
  let current = progress
  let persisted = progress
  const save = async () => {
    if (current === persisted) return
    persisted = current
    await options.persist?.(current)
  }
  // Saved before query_log is read, so a log read that fails or hangs loses nothing.
  const read = (scope: Parameters<typeof readChunkQueries>[2]) =>
    readChunkQueries(executor, planId, scope, reads, async (seen) => {
      current = observedProgress(planId, chunkIds, current, seen)
      await saveDuringRead(save)
    })
  let evidence = await read({ prefix: `backfill-${planId}-` })
  let unknown: UnknownAttempt[] = []
  for (let round = 0; ; round++) {
    const final = round >= options.attempts
    const pass = applyEvidence(planId, chunkIds, current, evidence, final)
    current = pass.progress
    unknown = [...unknown, ...pass.unknown]
    await save()
    if (pass.waiting.length === 0) return { progress: current, unknown }
    chunkIds = pass.waiting
    await sleep(options.intervalMs)
    if (options.signal?.aborted) throw interruptedError(planId)
    const states = chunkIds.map((id) => getChunk(current, id))
    const last = round + 1 >= options.attempts
    evidence = await read({
      ids: chunkIds.map((id, index) => attemptQueryId(planId, id, states[index] as BackfillChunkState)),
      after: last ? undefined : earliestBound(states),
    })
  }
}

function attemptQueryId(planId: string, chunkId: string, state: BackfillChunkState): string {
  return state.queryId ?? chunkQueryId(planId, chunkId)
}

/** `legacy`: a replay by an older release, which reused the chunk's id, so a failure row may be the earlier attempt's. */
function attemptKind(planId: string, chunkId: string, state: BackfillChunkState): 'replay' | 'legacy' | 'first' {
  const queryId = attemptQueryId(planId, chunkId, state)
  if (queryId !== chunkQueryId(planId, chunkId)) return 'replay'
  return state.submittedAt ? 'legacy' : 'first'
}

/**
 * A query id is saved before its submit, so a pending chunk with one may have run.
 * An older release could record a lost contact as failed.
 */
function attemptMayHaveRun(state: BackfillChunkState): boolean {
  if (state.status === 'submitted' || state.status === 'running' || state.status === 'failed') return true
  return state.status === 'pending' && (state.queryId !== undefined || state.submittedAt !== undefined)
}

type AttemptOutcome =
  | { kind: 'running'; row: RunningRow }
  | { kind: 'done'; row: ChunkLogRow }
  | { kind: 'failed'; row: ChunkLogRow }
  | { kind: 'unchanged' }
  | { kind: 'wait' }
  | { kind: 'unknown'; reason: string }

const FAILURE_TYPES = new Set(['ExceptionBeforeStart', 'ExceptionWhileProcessing'])

/**
 * Reads every row of the id: a QueryStart and a QueryFinish can share an event_time second.
 * Only the failure of an attempt sent once that wrote no row proves that a replay cannot duplicate rows. Every replica must
 * be read for conflicting rows, though only the one that ran the attempt logs its failure.
 * An empty query_log proves nothing: logs can flush late, or not at all.
 */
function classifyAttempt(
  planId: string,
  chunkId: string,
  state: BackfillChunkState,
  evidence: ChunkEvidence,
  final: boolean,
): AttemptOutcome {
  const queryId = attemptQueryId(planId, chunkId, state)
  const running = evidence.running.get(queryId)
  if (running) return { kind: 'running', row: running }
  const own = evidence.logRows.filter((row) => row.query_id === queryId)
  const finish = own.find((row) => row.type === 'QueryFinish')
  if (finish) return { kind: 'done', row: finish }
  // Stays proven although its query_log rows may have aged out; only new evidence revokes it.
  if (state.status === 'failed' && state.singleSend === true) {
    const revoked = contradiction(queryId, state, evidence)
    return revoked === undefined ? { kind: 'unchanged' } : { kind: 'unknown', reason: revoked }
  }
  const kind = attemptKind(planId, chunkId, state)
  const failure = own.find((row) => FAILURE_TYPES.has(row.type))
  if (failure && state.singleSend === true && evidence.partial === undefined) {
    if (evidence.unprovable !== undefined) return { kind: 'unknown', reason: evidence.unprovable }
    const secondary = state.secondaryQueryId ?? secondaryQueryOf(queryId, evidence)
    if (secondary !== undefined) return { kind: 'unknown', reason: secondaryReason(secondary) }
    // Proof needs every row of the id to state that it wrote nothing.
    const counts = own.map((row) => rowCount(row.written_rows))
    if (counts.some((count) => count === undefined)) {
      return { kind: 'unknown', reason: 'system.query_log does not say how many rows it wrote' }
    }
    const written = Math.max(...(counts as number[]), state.writtenRows ?? 0)
    // Only after the flush window: a replica that flushes late can still show a row that turns it unknown.
    if (written === 0) return final ? { kind: 'failed', row: failure } : { kind: 'wait' }
    return { kind: 'unknown', reason: `it failed after writing ${written} rows, which a replay would write again` }
  }
  if (!attemptMayHaveRun(state)) return { kind: 'unchanged' }
  if (!final) return { kind: 'wait' }
  if (failure && kind === 'legacy') {
    return { kind: 'unknown', reason: 'an older release ran it under the chunk\'s shared query id, so the failure in system.query_log may be an earlier attempt\'s' }
  }
  if (evidence.partial !== undefined) {
    return { kind: 'unknown', reason: `${evidence.partial}, and the replica it can read shows neither a run of it nor a QueryFinish` }
  }
  if (failure) {
    return { kind: 'unknown', reason: 'an older release may have sent it more than once under this query id, so the failure in system.query_log may not be its last send' }
  }
  return { kind: 'unknown', reason: 'it is not running on any replica and system.query_log has no outcome for it' }
}

function secondaryReason(secondary: string): string {
  return `it ran a secondary query on another replica or shard (query_id ${secondary}), whose writes system.query_log may show late or not at all, so its failure proves nothing`
}

function contradiction(queryId: string, state: BackfillChunkState, evidence: ChunkEvidence): string | undefined {
  const secondary = state.secondaryQueryId ?? secondaryQueryOf(queryId, evidence)
  if (secondary !== undefined) return secondaryReason(secondary)
  const written = Math.max(state.writtenRows ?? 0, ownWrittenRows(queryId, evidence))
  if (written > 0) return `it failed after writing ${written} rows, which a replay would write again`
  return undefined
}

function ownWrittenRows(queryId: string, evidence: ChunkEvidence): number {
  const counts = evidence.logRows
    .filter((row) => row.query_id === queryId)
    .map((row) => rowCount(row.written_rows))
    .filter((count): count is number => count !== undefined)
  return Math.max(0, ...counts)
}

/** The caller must save this: the evidence can be gone from the server at the next read. */
function notedState(planId: string, chunkId: string, state: BackfillChunkState, evidence: ChunkEvidence): BackfillChunkState {
  const queryId = attemptQueryId(planId, chunkId, state)
  let next = state
  const secondary = secondaryQueryOf(queryId, evidence)
  if (secondary !== undefined && state.secondaryQueryId === undefined) next = { ...next, secondaryQueryId: secondary }
  const running = evidence.running.get(queryId)
  const written = raisedWrittenRows(state, Math.max(ownWrittenRows(queryId, evidence), running ? rowCount(running.written_rows) ?? 0 : 0))
  if (written !== (state.writtenRows ?? 0)) next = { ...next, writtenRows: written }
  return next
}

function raisedWrittenRows(state: BackfillChunkState, count: number | undefined): number {
  return Math.max(state.writtenRows ?? 0, count ?? 0)
}

/** A secondary query's writes may be missing from the initiator's written_rows, so its failure proves nothing. */
function secondaryQueryOf(queryId: string, evidence: ChunkEvidence): string | undefined {
  return (evidence.secondaryLog ?? []).find((row) => row.initial_query_id === queryId)?.query_id
    ?? (evidence.secondaryRunning ?? []).find((row) => row.initial_query_id === queryId)?.query_id
}

function rowCount(value: number | string | null | undefined): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return undefined
}

function applyEvidence(
  planId: string,
  chunkIds: string[],
  progress: BackfillProgress,
  evidence: ChunkEvidence,
  final: boolean,
): { progress: BackfillProgress; waiting: string[]; unknown: UnknownAttempt[] } {
  let updated = observedProgress(planId, chunkIds, progress, evidence)
  const waiting: string[] = []
  const unknown: UnknownAttempt[] = []
  for (const chunkId of chunkIds) {
    const current = getChunk(updated, chunkId)
    const queryId = attemptQueryId(planId, chunkId, current)
    const outcome = classifyAttempt(planId, chunkId, current, evidence, final)
    if (outcome.kind === 'running') {
      updated = updateChunk(updated, chunkId, { ...current, status: 'running', queryId })
    } else if (outcome.kind === 'done' || outcome.kind === 'failed') {
      updated = updateChunk(updated, chunkId, settledState(current, queryId, outcome))
    } else if (outcome.kind === 'wait') {
      waiting.push(chunkId)
    } else if (outcome.kind === 'unknown') {
      unknown.push({ chunkId, queryId, reason: outcome.reason })
    }
  }
  return { progress: updated, waiting, unknown }
}

function settledState(
  current: BackfillChunkState,
  queryId: string,
  outcome: { kind: 'done' | 'failed'; row: ChunkLogRow },
): BackfillChunkState {
  if (outcome.kind === 'done') {
    return {
      ...current,
      status: 'done',
      queryId,
      finishedAt: new Date().toISOString(),
      writtenRows: raisedWrittenRows(current, rowCount(outcome.row.written_rows)),
      writtenBytes: Number(outcome.row.written_bytes),
      durationMs: Number(outcome.row.query_duration_ms),
    }
  }
  return {
    ...current,
    status: 'failed',
    queryId,
    finishedAt: new Date().toISOString(),
    durationMs: Number(outcome.row.query_duration_ms),
    error: outcome.row.exception,
  }
}

interface RunningRow {
  query_id: string
  initial_query_id?: string
  is_initial_query?: number | string
  read_rows: number | string
  read_bytes: number | string
  written_rows: number | string
  written_bytes: number | string
  elapsed: number | string
}

interface ChunkLogRow {
  query_id: string
  initial_query_id?: string
  is_initial_query?: number | string
  type: string
  written_rows: number | string | null
  written_bytes: number | string
  query_duration_ms: number | string
  exception: string
}

interface ChunkEvidence {
  running: Map<string, RunningRow>
  logRows: ChunkLogRow[]
  secondaryRunning?: RunningRow[]
  secondaryLog?: ChunkLogRow[]
  partial?: string
  unprovable?: string
}

type ObserveProcesses = (seen: ChunkEvidence) => Promise<void>

/** Not a read error: it must end the run instead of being retried. */
class CheckpointSaveError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause })
  }
}

async function saveDuringRead(save: () => Promise<void>): Promise<void> {
  try {
    await save()
  } catch (error) {
    throw new CheckpointSaveError(error)
  }
}

/** Callers must save the result before their next read or wait. */
function observedProgress(planId: string, chunkIds: string[], progress: BackfillProgress, evidence: ChunkEvidence): BackfillProgress {
  let updated = progress
  for (const chunkId of chunkIds) {
    const saved = getChunk(updated, chunkId)
    const noted = notedState(planId, chunkId, saved, evidence)
    if (noted !== saved) updated = updateChunk(updated, chunkId, noted)
  }
  return updated
}

interface EvidenceReads {
  cluster?: string
  unprovableFailures?: string
}

function earliestBound(states: BackfillChunkState[]): string | undefined {
  const bounds = states.map((state) => state.submittedAt)
  if (bounds.some((bound) => bound === undefined)) return undefined
  return (bounds as string[]).reduce((earliest, bound) => (Date.parse(bound) < Date.parse(earliest) ? bound : earliest))
}

function likePrefix(prefix: string): string {
  return prefix.replace(/[\\%_']/g, (character) => {
    if (character === "'") return "''"
    if (character === '\\') return '\\\\\\\\'
    return `\\\\${character}`
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A failed read stops the resume, whatever the flags. */
async function readChunkQueries(
  executor: ClickHouseExecutor,
  planId: string,
  scope: { prefix: string } | { ids: string[]; after?: string },
  reads: EvidenceReads,
  observe?: ObserveProcesses,
): Promise<ChunkEvidence> {
  try {
    return await readEvidence(executor, scope, reads, observe)
  } catch (error) {
    if (error instanceof CheckpointSaveError) throw error.cause
    throw new Error(
      `Backfill plan ${planId}: could not check which chunks are still running on the server (${errorMessage(error)}). Nothing was submitted — re-run the resume.`,
      { cause: error },
    )
  }
}

/**
 * Replica clocks can differ, so event_date is pruned with a day of slack and no row is filtered by its start time.
 * Without proof that every replica answers, the local tables are read, and what they do not show proves nothing.
 */
async function readEvidence(
  executor: ClickHouseExecutor,
  scope: { prefix: string } | { ids: string[]; after?: string },
  reads: EvidenceReads,
  observe?: ObserveProcesses,
): Promise<ChunkEvidence> {
  const { cluster } = reads
  const matchOn = (column: string) => 'prefix' in scope
    ? `${column} LIKE '${likePrefix(scope.prefix)}%'`
    : `${column} IN (${scope.ids.map(stringLiteral).join(', ')})`
  const match = matchOn('query_id')
  // Secondary queries (parallel replicas, a Distributed INSERT SELECT) write rows that the initial query may not count.
  const ownOrSecondary = `((user = currentUser() AND ${match} AND is_initial_query = 1) OR (initial_user = currentUser() AND ${matchOn('initial_query_id')} AND is_initial_query = 0))`
  const pruning = 'after' in scope && scope.after
    ? `\n  AND event_date >= toDate32(parseDateTimeBestEffort(${stringLiteral(scope.after)})) - 1`
    : ''
  const access = await probeReplicaAccess(executor, cluster)
  const from = (table: 'processes' | 'query_log') =>
    access.kind === 'fanout' ? allReplicas(access.fanout, `system.${table}`) : `system.${table}`
  const runningRows = await executor.query<RunningRow>(
    `SELECT query_id, initial_query_id, is_initial_query, read_rows, read_bytes, written_rows, written_bytes, elapsed FROM ${from('processes')} WHERE ${ownOrSecondary} SETTINGS ${STRICT_READ_SETTINGS}`
  )
  const secondary = (row: { is_initial_query?: number | string }) => row.is_initial_query !== undefined && Number(row.is_initial_query) === 0
  // Saved before the next read, so a query_log read that fails or hangs loses nothing.
  await observe?.({
    running: new Map(runningRows.filter((row) => !secondary(row)).map((row) => [row.query_id, row])),
    logRows: [],
    secondaryRunning: runningRows.filter(secondary),
    secondaryLog: [],
  })
  const logRows = await executor.query<ChunkLogRow>(
    `SELECT query_id, initial_query_id, is_initial_query, type, written_rows, written_bytes, query_duration_ms, exception
FROM ${from('query_log')}
WHERE ${ownOrSecondary}
  AND type IN ('QueryStart', 'QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')${pruning}
ORDER BY event_time DESC
SETTINGS ${STRICT_READ_SETTINGS}`
  )
  return {
    running: new Map(runningRows.filter((row) => !secondary(row)).map((row) => [row.query_id, row])),
    logRows: logRows.filter((row) => !secondary(row)),
    secondaryRunning: runningRows.filter(secondary),
    secondaryLog: logRows.filter(secondary),
    ...(access.kind === 'partial' ? { partial: access.reason } : {}),
    ...(reads.unprovableFailures === undefined ? {} : { unprovable: reads.unprovableFailures }),
  }
}

/** An hour before the server's time. It only prunes query_log by event_date. */
async function readReplayBound(executor: ClickHouseExecutor, planId: string): Promise<string> {
  try {
    const [row] = await executor.query<{ now_ms: number | string }>(
      'SELECT toString(toUnixTimestamp64Milli(now64(3))) AS now_ms',
    )
    const nowMs = Number(row?.now_ms)
    if (!Number.isFinite(nowMs)) throw new Error('the server returned no time')
    return new Date(nowMs - REPLAY_BOUND_MARGIN_MS).toISOString()
  } catch (error) {
    throw new Error(
      `Backfill plan ${planId}: could not read the server time for a replay (${errorMessage(error)}). Nothing was submitted — re-run the resume.`,
      { cause: error },
    )
  }
}

function unknownOutcomeError(planId: string, unknown: UnknownAttempt[]): Error {
  const attempts = unknown.map((attempt) => `chunk ${attempt.chunkId} (query_id ${attempt.queryId}): ${attempt.reason}`)
  return new Error(
    `Backfill plan ${planId}: the outcome of the last attempt is unknown for ${attempts.join('; ')}. A chunk whose outcome is unknown is not submitted again, as it may have written its rows. Re-run the resume once system.query_log records the outcome, or pass --accept-unknown to replay it under a new query id, which can write its rows twice.`,
  )
}

export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, abortError: () => Error): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => undefined)
      reject(abortError())
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function interruptedError(
  planId: string,
  sends: { abandoned: string[]; alive: string[]; writeHung?: boolean } = { abandoned: [], alive: [] },
): BackfillInterruptedError {
  const message = `Backfill plan ${planId}: interrupted. No new chunk was submitted; a chunk already submitted keeps running on the server, and a resume attaches to it.`
  const hung = sends.writeHung
    ? 'The checkpoint write under way did not finish in time: it may still complete while this process runs, so the plan\'s lock stays in place.'
    : undefined
  if (sends.abandoned.length === 0) {
    return hung === undefined ? new BackfillInterruptedError(message) : new BackfillInterruptedError(message, { note: hung, keepLock: true })
  }
  const chunks = `chunk${sends.abandoned.length === 1 ? '' : 's'} ${sends.abandoned.join(', ')}`
  const note = sends.alive.length === 0
    ? `The send of ${chunks} did not reach the server in time and was abandoned: it may still have reached it, so its attempt stays recorded as one that may have run. Unless system.query_log shows its outcome, a resume stops on it, and only --accept-unknown replays it.`
    : `The send of ${chunks} did not reach the server in time and could not be stopped (chunk${sends.alive.length === 1 ? '' : 's'} ${sends.alive.join(', ')}): it may still be sent while this process runs, so its attempt stays recorded as one that may have run and the plan's lock stays in place.`
  return new BackfillInterruptedError(message, {
    note: hung === undefined ? note : `${note} ${hung}`,
    keepLock: sends.alive.length > 0 || hung !== undefined,
  })
}

/** It may have reached the server, so its attempt stays recorded as one that may have run. */
function sendFailedError(planId: string, chunkId: string, queryId: string, error: unknown): Error {
  return new Error(
    `Backfill plan ${planId}: the send of chunk ${chunkId} (query_id ${queryId}) failed: ${errorMessage(error)} It may have reached the server, so its attempt stays recorded as one that may have run. Unless system.query_log shows its outcome, a resume stops on it, and only --accept-unknown replays it.`,
    { cause: error },
  )
}

async function endsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const ended = await Promise.race([
    work.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, ms)) }),
  ])
  clearTimeout(timer)
  return ended
}

async function settlesWithin(pending: Map<string, Promise<void>>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (pending.size > 0) {
    const left = deadline - Date.now()
    if (left <= 0) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      Promise.all([...pending.values()]).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), left) }),
    ])
    clearTimeout(timer)
    if (!settled) return false
  }
  return true
}

/** Without an outcome for `emptyWindowMs` (the query_log flush gap) the outcome is unknown and the run stops. */
async function pollChunk(
  executor: ClickHouseExecutor,
  target: { planId: string; chunkId: string } & EvidenceReads,
  initial: BackfillChunkState,
  limits: { pollIntervalMs: number; maxPollErrors: number; emptyWindowMs: number; stopped: () => boolean; stopDispatch: () => void },
  onChanged: (state: BackfillChunkState) => void | Promise<void>,
): Promise<UnknownAttempt | undefined> {
  const { planId, chunkId } = target
  let state = initial
  let errors = 0
  let emptySince: number | undefined
  while ((state.status === 'submitted' || state.status === 'running') && !limits.stopped()) {
    await sleep(limits.pollIntervalMs)
    const queryId = state.queryId
    if (!queryId) break
    const final = emptySince !== undefined && Date.now() - emptySince >= limits.emptyWindowMs
    let outcome: AttemptOutcome
    let noted = state
    try {
      const evidence = await readEvidence(executor, { ids: [queryId], after: final ? undefined : state.submittedAt }, target, async (seen) => {
        const observed = notedState(planId, chunkId, state, seen)
        if (observed === state) return
        state = observed
        const saving = state
        await saveDuringRead(async () => { await onChanged(saving) })
      })
      noted = notedState(planId, chunkId, state, evidence)
      outcome = classifyAttempt(planId, chunkId, noted, evidence, final)
    } catch (error) {
      if (error instanceof CheckpointSaveError) throw error.cause
      errors++
      if (errors >= limits.maxPollErrors) {
        return { chunkId, queryId, reason: `lost contact with the server after ${errors} consecutive poll errors (${errorMessage(error)})` }
      }
      continue
    }
    errors = 0
    const sawMore = noted !== state
    state = noted
    if (outcome.kind === 'running') {
      emptySince = undefined
      const result = runningState(state, outcome.row)
      if (result.changed || sawMore) {
        state = result.state
        await onChanged(state)
      }
    } else if (outcome.kind === 'done' || outcome.kind === 'failed') {
      state = settledState(state, queryId, outcome)
      await onChanged(state)
    } else if (outcome.kind === 'unknown') {
      // No other chunk may be sent before this save.
      limits.stopDispatch()
      if (sawMore) await onChanged(state)
      return { chunkId, queryId, reason: outcome.reason }
    } else {
      if (sawMore) await onChanged(state)
      emptySince ??= Date.now()
    }
  }
  return undefined
}

export async function executeBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const {
    executor,
    cluster,
    planId,
    chunks,
    buildQuery,
    concurrency = 3,
    pollIntervalMs = 5000,
    maxPollErrors = 10,
    onProgress,
    resumeFrom,
    checkpointVersion,
    replayFailed,
    acceptUnknown,
    outcomeRecheckAttempts = OUTCOME_RECHECK_ATTEMPTS,
    outcomeRecheckIntervalMs = OUTCOME_RECHECK_INTERVAL_MS,
    signal,
    handoffTimeoutMs = SEND_CONNECT_TIMEOUT_MS + 5000,
    unprovableFailures,
  } = options

  if (signal && executor.submitSendsOnce !== true) {
    throw new Error(
      'An interruptible backfill needs an executor with submitSendsOnce, which sends once and asks the run\'s admission as its request is created: another executor could send a chunk after the interrupt returned.',
    )
  }
  const saved = resumeFrom && checkpointVersion !== CHECKPOINT_VERSION
    ? upgradeProgress(planId, chunks, resumeFrom, checkpointVersion)
    : resumeFrom
  let progress: BackfillProgress = Object.fromEntries(
    chunks.map((chunk) => {
      const resumed = saved?.[chunk.id]
      return [chunk.id, resumed ? { ...resumed } : { status: 'pending' as const }]
    }),
  )

  let unknown: UnknownAttempt[] = []
  // A read that hangs must not keep an interrupted run, and its lock, waiting.
  const interruptible = <T>(work: Promise<T>) => untilAborted(work, signal, () => interruptedError(planId))
  // One write at a time and in order: an older checkpoint must never land after a newer one.
  // Once `sealed`, no write starts, not even a queued one.
  let sealed = false
  let writeQueue: Promise<void> = Promise.resolve()
  const write = (snapshot: BackfillProgress): Promise<void> => {
    const next = writeQueue.then(() => (sealed ? undefined : onProgress?.(snapshot)))
    writeQueue = next.then(() => undefined, () => undefined)
    return next
  }
  if (resumeFrom) {
    // An interrupt starts no new save, and waits for the one under way.
    let syncWrite: Promise<void> = Promise.resolve()
    const persist = (next: BackfillProgress) => {
      if (signal?.aborted) return Promise.resolve()
      syncWrite = write(next)
      return syncWrite
    }
    try {
      const reconciled = await interruptible(reconcileProgress(executor, planId, chunks, progress, {
        cluster,
        unprovableFailures,
        attempts: outcomeRecheckAttempts,
        intervalMs: outcomeRecheckIntervalMs,
        signal,
        persist,
      }))
      progress = reconciled.progress
      unknown = reconciled.unknown
    } catch (error) {
      if (error instanceof BackfillInterruptedError && !(await endsWithin(syncWrite, handoffTimeoutMs))) {
        throw interruptedError(planId, { abandoned: [], alive: [], writeHung: true })
      }
      throw error
    }
  }
  if (signal?.aborted) throw interruptedError(planId)

  // The replay's query id is assigned only right before its send, so a chunk the run never reaches keeps its proven state.
  const accepted = new Set(acceptUnknown ? unknown.map((attempt) => attempt.chunkId) : [])
  if (acceptUnknown) unknown = []
  const replays = new Set(chunks.filter((chunk) => {
    const state = progress[chunk.id]
    return state !== undefined && (accepted.has(chunk.id) || (replayFailed === true && state.status === 'failed'))
  }).map((chunk) => chunk.id))
  const replayBound = unknown.length === 0 && replays.size > 0
    ? await interruptible(readReplayBound(executor, planId))
    : undefined

  // After an abort nothing is reported once the current report ends.
  let closed = false
  let lastReport: Promise<void> = Promise.resolve()
  const report = (): Promise<void> => {
    if (closed) return lastReport
    lastReport = write(progress)
    return lastReport
  }


  // Saved before anything is submitted: a chunk listed as pending without a query id was never submitted.
  await firstReport()

  // Submitting such a chunk again could write its rows twice.
  if (unknown.length > 0) throw unknownOutcomeError(planId, unknown)

  const setChunk = (id: string, next: BackfillChunkState) => {
    if (closed) return lastReport
    progress = updateChunk(progress, id, next)
    return report()
  }
  // Saved even after an interrupt, which waits for these records.
  const record = (id: string, next: BackfillChunkState) => {
    progress = updateChunk(progress, id, next)
    if (sealed) return lastReport
    lastReport = write(progress)
    return lastReport
  }
  const sendsOnce = executor.submitSendsOnce === true
  const handoffs = new Map<string, Promise<void>>()
  // Refuses a submit that still waits for a connection slot.
  const dispatchStopped = new AbortController()
  // Destroys the requests that were not handed off yet.
  const sendsAbandoned = new AbortController()

  // Never shorter than the resume's recheck window, whatever the poll interval.
  let stopError: { error: unknown } | undefined
  let stopDispatch = false
  const pollLimits = {
    pollIntervalMs,
    maxPollErrors,
    emptyWindowMs: Math.max(outcomeRecheckAttempts * outcomeRecheckIntervalMs, maxPollErrors * pollIntervalMs),
    stopped: () => closed,
    stopDispatch: () => {
      stopDispatch = true
      dispatchStopped.abort()
    },
  }
  const pollUnknown: UnknownAttempt[] = []
  // Checked again right before each send: the dispatch may have stopped since the chunk was picked.
  const mayStart = () => !stopDispatch && !closed
  const work = pMap(
    chunks,
    async (chunk) => {
      if (!mayStart()) return
      try {
        const lost = await runChunk(chunk)
        if (lost) {
          pollUnknown.push(lost)
          stopDispatch = true
          dispatchStopped.abort()
        }
      } catch (error) {
        stopError ??= { error }
        stopDispatch = true
        dispatchStopped.abort()
      }
    },
    { concurrency },
  )
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      closed = true
      stopDispatch = true
      dispatchStopped.abort()
      // Admitted chunks must hand off or be refused before the interrupt returns.
      void stopSends().then((outcome) => reject(interruptedError(planId, outcome)))
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    work.then(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, reject)
  })
  // A stop after the last chunk settled may have refused a send.
  if (signal?.aborted) throw interruptedError(planId)
  if (stopError) throw stopError.error
  if (pollUnknown.length > 0) throw unknownOutcomeError(planId, pollUnknown)

  /** A send or a write still under way at the deadline keeps the plan's lock. */
  async function stopSends(): Promise<{ abandoned: string[]; alive: string[]; writeHung: boolean }> {
    const deadline = Date.now() + handoffTimeoutMs
    let abandoned: string[] = []
    let alive: string[] = []
    if (!(await settlesWithin(handoffs, handoffTimeoutMs))) {
      abandoned = [...handoffs.keys()]
      sendsAbandoned.abort()
      await settlesWithin(handoffs, ABANDON_GRACE_MS)
      alive = [...handoffs.keys()]
    }
    for (;;) {
      const current = lastReport
      const left = Math.max(abandoned.length > 0 ? ABANDON_GRACE_MS : 0, deadline - Date.now())
      const ended = await endsWithin(current, left)
      // Checked and sealed in one synchronous step: no write can start between.
      if (!ended || current === lastReport) {
        sealed = true
        return { abandoned, alive, writeHung: !ended }
      }
    }
  }

  async function firstReport(): Promise<void> {
    const write = report()
    if (!signal) return write
    let onAbort: () => void = () => undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted')
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if ((await Promise.race([write.then(() => 'written' as const), aborted])) === 'written') return
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    closed = true
    const ended = await endsWithin(write, handoffTimeoutMs)
    sealed = true
    throw interruptedError(planId, { abandoned: [], alive: [], writeHung: !ended })
  }

  async function runChunk(chunk: { id: string; from?: string; to?: string }): Promise<UnknownAttempt | undefined> {
    const target = { planId, chunkId: chunk.id, cluster, unprovableFailures }

    if (replays.has(chunk.id) && replayBound !== undefined) {
      return send(chunk, target, getChunk(progress, chunk.id), {
        status: 'pending',
        queryId: replayQueryId(planId, chunk.id),
        submittedAt: replayBound,
        ...(sendsOnce ? { singleSend: true } : {}),
      })
    }

    const state = getChunk(progress, chunk.id)

    if (state.status === 'done' || state.status === 'failed') return undefined

    if (state.status === 'submitted' || state.status === 'running') {
      if (!state.queryId) {
        await setChunk(chunk.id, { ...state, status: 'pending' })
      } else {
        return pollChunk(executor, target, state, pollLimits, (s) => setChunk(chunk.id, s))
      }
    }

    // The query id is recorded before the submit, so a run that stops during the INSERT never looks unsubmitted.
    const pending = getChunk(progress, chunk.id)
    if (pending.queryId !== undefined) return undefined
    return send(chunk, target, pending, {
      ...pending,
      queryId: chunkQueryId(planId, chunk.id),
      ...(sendsOnce ? { singleSend: true } : {}),
    })
  }

  /** The SQL is built before anything is recorded, so a failure there leaves no attempt behind. */
  async function send(
    chunk: { id: string; from?: string; to?: string },
    target: { planId: string; chunkId: string; cluster?: string },
    previous: BackfillChunkState,
    attempt: BackfillChunkState,
  ): Promise<UnknownAttempt | undefined> {
    const queryId = attempt.queryId as string
    const sql = buildQuery(chunk)
    if (!mayStart()) return undefined
    let handOff: () => void = () => undefined
    const handoff = new Promise<void>((resolve) => { handOff = resolve })
    handoffs.set(chunk.id, handoff)
    const settle = () => {
      if (handoffs.get(chunk.id) === handoff) handoffs.delete(chunk.id)
      handOff()
    }
    try {
      await record(chunk.id, attempt)
      if (!mayStart()) {
        await record(chunk.id, previous)
        return undefined
      }
      if (sendsOnce) {
        // Settles once the request's bytes are on its socket: no part of it can start after that.
        await executor.submit(sql, queryId, undefined, {
          admission: {
            admit: () => mayStart(),
            handedOff: settle,
            signal: dispatchStopped.signal,
            abandon: sendsAbandoned.signal,
          },
        })
      } else {
        // Nothing proves when another executor's request starts, so this attempt is not single-send.
        settle()
        await executor.submit(sql, queryId)
      }
    } catch (error) {
      if (!isSendNotAdmitted(error)) throw sendFailedError(planId, chunk.id, queryId, error)
      await record(chunk.id, previous)
      return undefined
    } finally {
      settle()
    }
    const submitted: BackfillChunkState = {
      ...getChunk(progress, chunk.id),
      status: 'submitted',
      queryId,
    }
    await setChunk(chunk.id, submitted)

    return pollChunk(executor, target, submitted, pollLimits, (s) => setChunk(chunk.id, s))
  }

  const completed = chunks.filter((c) => getChunk(progress, c.id).status === 'done').length
  const failed = chunks.filter((c) => getChunk(progress, c.id).status === 'failed').length

  return {
    total: chunks.length,
    completed,
    failed,
    progress,
  }
}
