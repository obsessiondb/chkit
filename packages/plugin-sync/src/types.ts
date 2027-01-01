import type { Options as PRetryOptions, RetryContext as PRetryContext } from 'p-retry'

import type { Logger, TableDefinition } from '@chkit/core'

import type { FetchFailure } from './errors.js'
import type { PartitionBackfill, PartitionKeys } from './partitions.js'
import type { openPipelineServices, PipelineServices } from './pipeline-services.js'

/** JSON-compatible values; the ClickHouse destination also encodes bigint, non-finite floats and Maps. */
export type Row = Record<string, unknown>

/** `state` must be the complete state that is safe to commit once every row up to this chunk is written; omit it otherwise. */
export interface SourceChunk<TRow extends Row = Row, TState = unknown> {
  rows: readonly TRow[]
  state?: TState
  /**
   * Stable, non-secret id of the source interval (a page cursor, a day). Batch identity then ignores row content,
   * so declare it only when a replay of the interval is the same logical write.
   */
  id?: string
}

export interface AttemptOptions {
  /** Dotted operation name for journal and telemetry, e.g. `objects.list`. Never include user data. */
  label?: string
}

export type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface SourceContext {
  signal: AbortSignal
  /** Adds the request queue, transient retries, a timeout, and `HttpError` for unsuccessful responses. */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>
  /** For an operation that is not a plain request, such as an SDK call; same queue and retries. */
  attempt<T>(operation: (signal: AbortSignal) => Promise<T>, options?: AttemptOptions): Promise<T>
}

export interface ReadContext<TSelection, TState> extends SourceContext {
  streamId: string
  logger: Logger
  selection: TSelection
  /** Last committed state, already validated by the strategy. */
  state: TState | undefined
  /** Shared by every stream in this execution. */
  cutoff: Date
}

export interface IncrementalStrategy<TState, TSelection> {
  readonly id: string
  readonly version: number
  /** Throw when the state cannot be trusted. */
  parseState(raw: unknown): TState
  /** Defaults to the state itself. */
  encodeState?(state: TState): unknown
  plan(input: PlanInput<TState>): TSelection
  /** State once the whole selection is written; `undefined` leaves the checkpoint untouched. */
  complete?(input: { state: TState | undefined; selection: TSelection }): TState | undefined
}

export interface PlanInput<TState> {
  state: TState | undefined
  cutoff: Date
  /** Range of a backfill. */
  range: { from: Date | undefined; to: Date | undefined } | undefined
}

export type RetryContext = Omit<PRetryContext, 'error'> & { error: FetchFailure }

export type RetryOptions = Pick<PRetryOptions, 'retries' | 'minTimeout' | 'maxTimeout' | 'randomize' | 'maxRetryTime'>

export interface StreamBudget {
  /** Maximum source chunks pulled in one execution. */
  maxChunks?: number
  /** A bigger chunk fails the stream. */
  maxChunkRows?: number
}

export interface StreamDefinition<TRow extends Row = Row, TState = unknown, TSelection = unknown> {
  readonly kind: 'ingest_stream'
  /** Globally unique and stable: it owns the checkpoint. */
  readonly id: string
  readonly destination: TableDefinition
  readonly tags: readonly string[]
  readonly incremental: IncrementalStrategy<TState, TSelection>
  readonly read: (context: ReadContext<TSelection, TState>) => AsyncIterable<SourceChunk<TRow, TState>>
  readonly loader: LoaderFactory | undefined
  readonly batchSize: number | undefined
  readonly budget: StreamBudget | undefined
  readonly partitions?: PartitionKeys
}

// biome-ignore lint/suspicious/noExplicitAny: a heterogeneous stream list cannot share row/state generics
export type AnyStreamDefinition = StreamDefinition<any, any, any>

export interface PipelineRequestLimit {
  readonly maxConcurrent?: number
  readonly minIntervalMs?: number
}

export interface PipelineDefinition {
  readonly [openPipelineServices]?: (signal: AbortSignal) => PipelineServices
  readonly kind: 'ingest_pipeline'
  readonly id: string
  readonly tags: readonly string[]
  readonly streams: readonly AnyStreamDefinition[]
  readonly maxStreams: number
  readonly maxFetches: number
  readonly maxLoads: number
  readonly requestLimits?: Readonly<Record<string, PipelineRequestLimit>>
}

export type FailureClass =
  | { kind: 'cancelled' }
  | { kind: 'rate_limited'; retryAfterMs: number | undefined }
  | { kind: 'transient' }
  | { kind: 'permanent' }
  | { kind: 'unknown' }

export type SinkEvidenceKind = 'clickhouse_ack' | 'none_required'

export interface SinkReceipt {
  evidence: SinkEvidenceKind
  rows: number
  writeUnits: number
}

export interface LoadBatch {
  /** Stable across every retry and crash replay of the same logical batch. */
  batchId: string
  rows: readonly Row[]
}

export interface LoaderContext {
  streamId: string
  runId: string
  table: TableDefinition
  destination: DestinationAdapter
  signal: AbortSignal
}

export interface Loader {
  readonly ctx: LoaderContext
  write(batch: LoadBatch): Promise<void>
  finalize(): Promise<SinkReceipt>
  abort(reason: unknown): Promise<void>
}

export type LoaderFactory = (ctx: LoaderContext) => Loader

export interface DestinationAdapter {
  insert(input: {
    table: TableDefinition
    rows: readonly Row[]
    /** Used as `insert_deduplication_token`. */
    token: string
  }): Promise<void>
}

export type JournalEventKind =
  | 'run_started'
  | 'work_planned'
  | 'attempt_started'
  | 'retry_scheduled'
  | 'batch_committed'
  | 'work_finished'
  | 'run_finished'

export type WorkState = '' | 'planned' | 'running' | 'succeeded' | 'failed' | 'budget_exhausted' | 'cancelled'

export interface CheckpointEnvelope {
  strategy: string
  version: number
  state: unknown
}

export interface JournalEvent {
  namespaceId: string
  eventSeq: number
  eventKind: JournalEventKind
  runId: string
  workId: string
  attemptNo: number
  batchId: string
  expectedCheckpointVersion: number
  checkpointVersion: number
  checkpoint: CheckpointEnvelope | undefined
  workState: WorkState
  sinkEvidence: SinkEvidenceKind | ''
  retryAt: Date | undefined
  errorClass: string
  detail: Record<string, unknown>
}

export interface CommittedCheckpoint {
  version: number
  envelope: CheckpointEnvelope | undefined
  /** Empty for an initial checkpoint. */
  checkpointId: string
  /** Separates new syncs from crash replay. */
  successId: string
  /** Within the selected run, not a shared allocator. */
  headSeq: number
  /** Zero when no run succeeded. */
  lastSuccessSeq: number
}

export interface PartitionHistory {
  namespaceId: string
  lastAttemptAt: string
  incompatibleBackfill: boolean
}

export interface Journal {
  ensure(): Promise<void>
  /** Required with readPartitionHistory to run partitioned definitions on a custom journal. */
  hasFacts?(namespace: { exact?: string; prefix: string; exceptBackfill?: PartitionBackfill }): Promise<boolean>
  readPartitionHistory?(namespaceIds: readonly string[], backfill: PartitionBackfill | null): Promise<readonly PartitionHistory[]>
  /** Must be atomic. An ambiguous failure is retried with the same identities and payloads. */
  append(events: readonly JournalEvent[]): Promise<void>
  readCheckpoint(namespaceId: string): Promise<CommittedCheckpoint>
}

export type StreamOutcome = 'succeeded' | 'failed' | 'budget_exhausted' | 'cancelled'

export interface StreamResult {
  streamId: string
  partitionKey?: string
  pipelineId: string
  namespaceId: string
  outcome: StreamOutcome
  rows: number
  batches: number
  chunks: number
  checkpointVersion: number
  error: string | undefined
}

export interface ExecutionResult {
  runId: string
  cutoff: string
  streams: StreamResult[]
  ok: boolean
}
