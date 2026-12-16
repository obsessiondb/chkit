import process from 'node:process'

import { createStatelessClickHouseExecutor, type ClickHouseExecutor } from '@chkit/clickhouse'
import {
  createPluginRunner,
  defineFlags,
  withFactoryDefaults,
  type ChxInlinePluginRegistration,
  type ResolvedChxConfig,
} from '@chkit/core'
import { loadDefinitionModules } from '@chkit/core/schema-loader'
import pLimit from 'p-limit'
import { z } from 'zod'

import { BATCH_ID_COLUMN, createClickHouseDestination, INGESTED_AT_COLUMN, RUN_ID_COLUMN } from './destination.js'
import { MAX_DURATION_MS, runIngestion, type BackfillRequest } from './executor.js'
import { createClickHouseJournal, DEFAULT_JOURNAL_TABLE, emptyCheckpoint, isMissingJournalError } from './journal.js'
import { PartitionSelectionError, resolvePartitions, type SelectedWork } from './partitions.js'
import { assertRunnable, collectPipelines, selectStreams, type SelectedStream } from './registry.js'
import { doctorJournalNamespaces, repairJournal } from './recovery.js'
import type { PipelineDefinition, StreamResult } from './types.js'

const REQUIRED_COLUMNS = [BATCH_ID_COLUMN, RUN_ID_COLUMN, INGESTED_AT_COLUMN]
/** The budget arms a timer, whose delay cannot exceed a signed 32-bit millisecond count. */
const MAX_DURATION_SECONDS = Math.floor(MAX_DURATION_MS / 1000)

const RetryOptionsSchema = z.strictObject({
  retries: z.number().int().nonnegative().optional(),
  minTimeout: z.number().nonnegative().max(MAX_DURATION_MS).optional(),
  maxTimeout: z.number().nonnegative().max(MAX_DURATION_MS).optional(),
  randomize: z.boolean().optional(),
  maxRetryTime: z.number().nonnegative().optional(),
})

const IngestOptionsSchema = z.object({
  journalTable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be a table name of letters, digits and underscores').default(DEFAULT_JOURNAL_TABLE),
  /** Host-default execution budget in seconds. */
  maxDurationSeconds: z.number().positive().max(MAX_DURATION_SECONDS).default(3600),
  retry: RetryOptionsSchema.optional(),
  prefetchBatches: z.number().int().positive().default(1),
})
type IngestOptions = z.infer<typeof IngestOptionsSchema>

export type SyncPluginOptions = Partial<IngestOptions>

const SELECTION_FLAGS = defineFlags([
  { name: '--tag', type: 'string[]', description: 'Exact tag every selected stream must carry (repeatable, AND)', placeholder: '<tag>' },
  { name: '--partition', type: 'string[]', description: 'Exact partition key to select (repeatable, OR)', placeholder: '<key>' },
] as const)

const NAMESPACE_FLAGS = defineFlags([
  ...SELECTION_FLAGS,
  { name: '--backfill', type: 'string', description: 'Stable backfill id; uses an isolated checkpoint namespace', placeholder: '<id>' },
] as const)

const RUN_FLAGS = defineFlags([
  ...NAMESPACE_FLAGS,
  { name: '--from', type: 'string', description: 'Backfill range lower bound (ISO timestamp)', placeholder: '<timestamp>' },
  { name: '--to', type: 'string', description: 'Backfill range upper bound (ISO timestamp)', placeholder: '<timestamp>' },
  { name: '--retries', type: 'string', description: 'Retries after each initial source attempt (non-negative safe integer; overrides plugin count, default 5; 0 disables retries)', placeholder: '<count>' },
  { name: '--max-duration', type: 'string', description: 'Execution budget in seconds', placeholder: '<seconds>' },
] as const)

const REPAIR_FLAGS = defineFlags([
  ...NAMESPACE_FLAGS,
  { name: '--apply', type: 'string', description: 'Materialize the reviewed fingerprint with writers stopped (select one namespace)', placeholder: '<fingerprint>' },
] as const)

interface SyncPluginCommandContext {
  args: string[]
  flags: Record<string, string | string[] | boolean | undefined>
  jsonMode: boolean
  options: IngestOptions
  config: ResolvedChxConfig
  configPath: string
  print: (value: unknown) => void
  pluginContext?: { executor: ClickHouseExecutor; hasExecutor: boolean }
}

class IngestConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'IngestConfigError'
  }
}

const runCommand = createPluginRunner<SyncPluginCommandContext>({ configErrorClass: IngestConfigError })

export function createSyncPlugin(options: SyncPluginOptions = {}) {
  const optionsSchema = withFactoryDefaults(IngestOptionsSchema, options)

  return {
    manifest: { name: 'ingest' as const, apiVersion: 1 as const },
    optionsSchema,
    commands: [
      {
        name: 'run',
        description: 'Execute the selected ingestion streams from their journaled checkpoints',
        takesArgs: false,
        flags: RUN_FLAGS,
        optionsSchema,
        run: runCommand({
          command: 'run',
          label: 'Sync run',
          fn: async (context) => {
            const retries = parseRetries(context.flags['--retries'])
            const selected = await loadSelection(context)
            const backfill = parseBackfill(context.flags)
            const partitionKeys = readRepeatedFlag(context.flags['--partition'])
            const maxDurationSeconds = parseMaxDuration(context.flags['--max-duration']) ?? context.options.maxDurationSeconds
            const target = openTarget(context)
            const abort = new AbortController()
            const onSignal = () => abort.abort(new DOMException('Interrupted', 'AbortError'))
            process.once('SIGINT', onSignal)
            process.once('SIGTERM', onSignal)

            try {
              const result = await runIngestion(
                { selected, backfill, partitionKeys },
                {
                  journal: createClickHouseJournal({
                    executor: target.executor,
                    database: target.database,
                    targetId: target.targetId,
                    table: context.options.journalTable,
                    cluster: target.cluster,
                  }),
                  destination: createClickHouseDestination(target.executor),
                  signal: abort.signal,
                  maxDurationMs: maxDurationSeconds * 1000,
                  prefetchBatches: context.options.prefetchBatches,
                  retry: { ...context.options.retry, ...(retries === undefined ? {} : { retries }) },
                  logger: context.config.logger,
                  log: context.jsonMode ? undefined : (message) => context.print(message),
                }
              )
              if (context.jsonMode) {
                context.print({ command: 'run', ...result })
              } else {
                const rows = result.streams.reduce((sum, stream) => sum + stream.rows, 0)
                const counts = describeRunCounts(result.streams)
                context.print(`Sync run ${result.runId}: ${result.ok ? 'ok' : 'incomplete'} (${counts}, ${rows} rows)`)
                for (const line of formatStreamErrors(result.streams)) context.print(line)
              }
              return result.ok ? 0 : 1
            } catch (error) {
              if (error instanceof PartitionSelectionError) throw new IngestConfigError(error.message, { cause: error })
              throw error
            } finally {
              process.off('SIGINT', onSignal)
              process.off('SIGTERM', onSignal)
              await target.close()
            }
          },
        }),
      },
      {
        name: 'list',
        description: 'List the ingestion streams in the loaded definition graph',
        takesArgs: false,
        flags: SELECTION_FLAGS,
        optionsSchema,
        run: runCommand({
          command: 'list',
          label: 'Sync list',
          fn: async (context) => {
            const selected = await loadSelection(context)
            const partitionKeys = readRepeatedFlag(context.flags['--partition'])
            const { work, errors } = await loadWork(context, selected)
            const partitions = new Map<string, Array<{ key: string; namespaceId: string }>>()
            for (const { stream, partitionKey, namespaceId } of work) {
              if (partitionKey === undefined) continue
              const keys = partitions.get(stream.id) ?? []
              keys.push({ key: partitionKey, namespaceId })
              partitions.set(stream.id, keys)
            }
            const streams = selected
              .filter(({ stream }) => partitionKeys.length === 0 || partitions.has(stream.id))
              .map((entry) => ({
                ...describeStream(entry),
                ...(errors.has(entry.stream.id) && { error: errors.get(entry.stream.id) }),
                ...(entry.stream.partitions === undefined ? {} : { partitions: partitions.get(entry.stream.id) ?? [] }),
              }))
            if (context.jsonMode) {
              context.print({ ok: errors.size === 0, command: 'list', streams })
            } else {
              for (const stream of streams) {
                context.print(`${stream.streamId} -> ${stream.destination} [${stream.tags.join(', ')}]`)
                if (stream.error) context.print(`  ${stream.error}`)
                else if (stream.partitions) {
                  context.print(`  partitions: ${stream.partitions.map(({ key }) => key).join(', ') || '(none)'}`)
                }
              }
            }
            return errors.size === 0 ? 0 : 1
          },
        }),
      },
      {
        name: 'doctor',
        description: 'Validate journal evidence and diagnose uncertain run histories',
        takesArgs: false,
        flags: NAMESPACE_FLAGS,
        optionsSchema,
        run: runCommand({
          command: 'doctor',
          label: 'Sync doctor',
          fn: async (context) => {
            const backfill = parseBackfill(context.flags)
            const { work, diagnostics, complete } = await loadWork(context, await loadSelection(context), { backfill, addressOnly: true })
            const target = openTarget(context)
            try {
              const reports = await doctorJournalNamespaces(work, {
                executor: target.executor, database: target.database, targetId: target.targetId, table: context.options.journalTable,
              })
              const streams = reports.map(({ entry, plan }) => ({ ...describeWork(entry), report: plan }))
              const ok = complete && streams.every((stream) => stream.report.healthy)
              if (context.jsonMode) {
                context.print({ ok, command: 'doctor', targetId: target.targetId, streams, ...diagnostics })
              } else {
                for (const { report, streamId, partitionKey } of streams) {
                  context.print(`${namespaceLabel(report.namespaceId, streamId, partitionKey)}: ${report.healthy ? 'healthy' : report.problems.join('; ')} (${report.runs} runs, selected checkpoint v${report.checkpoint.version}, ${report.selectedEvidenceRows} stream evidence rows)`)
                }
              }
              return ok ? 0 : 1
            } finally {
              await target.close()
            }
          },
        }),
      },
      {
        name: 'repair',
        description: 'Review recovery; --apply materializes a verified journal for explicit configuration activation',
        takesArgs: false,
        flags: REPAIR_FLAGS,
        optionsSchema,
        run: runCommand({
          command: 'repair',
          label: 'Sync repair',
          fn: async (context) => {
            const backfill = parseBackfill(context.flags)
            const apply = context.flags['--apply']
            const { work, diagnostics, complete } = await loadWork(context, await loadSelection(context), {
              backfill, addressOnly: true, strictDiscovery: apply !== undefined,
            })
            const only = work.length === 1 ? work[0] : undefined
            if (typeof apply === 'string' && only === undefined) {
              throw new IngestConfigError('--apply requires exactly one selected namespace; use --tag and, for a partitioned stream, --partition to narrow the selection.')
            }
            const target = openTarget(context)
            try {
              const recovery = {
                executor: target.executor, database: target.database, targetId: target.targetId, table: context.options.journalTable,
              }
              const streams = typeof apply === 'string' && only
                ? [{ ...describeWork(only), ...await repairJournal(only.namespaceId, apply, recovery) }]
                : (await doctorJournalNamespaces(work, recovery)).map(({ entry, plan }) => ({
                  ...describeWork(entry), applied: false, activated: false, plan,
                }))
              if (context.jsonMode) {
                context.print({ ok: complete, command: 'repair', targetId: target.targetId, streams, ...diagnostics })
              } else {
                for (const { applied, plan, streamId, partitionKey } of streams) {
                  const label = namespaceLabel(plan.namespaceId, streamId, partitionKey)
                  if (plan.healthy) {
                    context.print(`${label}: healthy; ${plan.runs} runs, selected checkpoint v${plan.checkpoint.version}.`)
                    continue
                  }
                  context.print(`${label}: ${applied ? 'repair materialized; configuration activation required' : 'repair plan'}; retain ${plan.retainedFacts} facts, selected checkpoint v${plan.checkpoint.version}.`)
                  for (const problem of plan.problems) context.print(problem)
                  context.print(`Evidence: ${plan.evidenceRows} rows ${applied ? 'preserved in' : 'will be archived to'} ${applied ? plan.archiveTable : `${plan.archiveTable}_<copy id>`}; original table retained.`)
                  context.print(plan.replayWarning)
                  context.print(plan.activation)
                  if (!applied && plan.repairable) {
                    context.print(`Review this plan, then run chkit sync repair --tag stream:${streamId}${repairSelection(partitionKey, backfill)} --apply ${plan.fingerprint}`)
                  }
                }
              }
              return complete ? 0 : 1
            } finally {
              await target.close()
            }
          },
        }),
      },
      {
        name: 'status',
        description: 'Show the committed checkpoint of each selected namespace',
        takesArgs: false,
        flags: NAMESPACE_FLAGS,
        optionsSchema,
        run: runCommand({
          command: 'status',
          label: 'Sync status',
          fn: async (context) => {
            const backfill = parseBackfill(context.flags)
            const { work, diagnostics, complete } = await loadWork(context, await loadSelection(context), { backfill, addressOnly: true })
            const target = openTarget(context)
            try {
              const journal = createClickHouseJournal({
                executor: target.executor,
                database: target.database,
                targetId: target.targetId,
                table: context.options.journalTable,
              })
              // Read-only: a missing journal means nothing has run yet (#414).
              const read = pLimit(8)
              const checkpoints = await Promise.allSettled(
                work.map((entry) => read(async () => {
                  const checkpoint = await journal.readCheckpoint(entry.namespaceId).catch((error: unknown) => {
                    if (isMissingJournalError(error)) return emptyCheckpoint()
                    throw error
                  })
                  return { ...describeWork(entry, backfill !== undefined), checkpointVersion: checkpoint.version, checkpoint: checkpoint.envelope ?? null }
                }))
              )
              const streams = checkpoints.map((result) => {
                if (result.status === 'rejected') throw result.reason
                return result.value
              })
              if (context.jsonMode) {
                context.print({ ok: complete, command: 'status', targetId: target.targetId, streams, ...diagnostics })
              } else {
                for (const stream of streams) {
                  context.print(`${namespaceLabel(stream.namespaceId ?? stream.streamId, stream.streamId, stream.partitionKey)}: v${stream.checkpointVersion} ${stream.checkpoint ? JSON.stringify(stream.checkpoint.state) : '(no checkpoint)'}`)
                }
              }
              return complete ? 0 : 1
            } finally {
              await target.close()
            }
          },
        }),
      },
    ],
    hooks: {
      async onCheck(context: { config: ResolvedChxConfig }) {
        const findings = checkGraph(await loadGraph(context.config))
        return {
          plugin: 'ingest',
          evaluated: true,
          ok: findings.every((finding) => finding.severity !== 'error'),
          findings,
        }
      },
    },
  }
}

export type SyncPlugin = ReturnType<typeof createSyncPlugin>

export function sync(options: SyncPluginOptions = {}): ChxInlinePluginRegistration<SyncPlugin, SyncPluginOptions> {
  return { plugin: createSyncPlugin(options), name: 'ingest', enabled: true, options }
}

/** @deprecated Use sync(). */
export const ingest = sync
/** @deprecated Use createSyncPlugin(). */
export const createIngestPlugin = createSyncPlugin
/** @deprecated Use SyncPlugin. */
export type IngestPlugin = SyncPlugin
/** @deprecated Use SyncPluginOptions. */
export type IngestPluginOptions = SyncPluginOptions

export function formatStreamErrors(streams: readonly StreamResult[]): string[] {
  const groups = new Map<string, { outcome: string; error: string; namespaces: string[]; includesPartitions: boolean }>()
  for (const { outcome, error, namespaceId, streamId, partitionKey } of streams) {
    if (error === undefined) continue
    const key = JSON.stringify([outcome, error])
    const group = groups.get(key) ?? { outcome, error, namespaces: [], includesPartitions: false }
    group.namespaces.push(namespaceLabel(namespaceId, streamId, partitionKey))
    if (partitionKey !== undefined) group.includesPartitions = true
    groups.set(key, group)
  }
  return [...groups.values()].flatMap(({ outcome, error, namespaces, includesPartitions }) => namespaces.length === 1
    ? [`${namespaces.join('')} ${outcome}: ${error}`]
    : [`${namespaces.length} ${includesPartitions ? 'namespaces' : 'streams'} ${outcome}: ${error}`, `  ${namespaces.join(', ')}`])
}

function namespaceLabel(namespaceId: string, streamId: string, partitionKey: string | undefined): string {
  return partitionKey === undefined ? namespaceId : `${streamId}[${partitionKey}]`
}

function describeRunCounts(streams: readonly StreamResult[]): string {
  const partitions = streams.filter(({ partitionKey }) => partitionKey !== undefined).length
  if (partitions === 0) return `${streams.length} streams`
  if (streams.length === partitions) return `${partitions} partitions`
  return `${streams.length - partitions} unpartitioned streams, ${partitions} partitions`
}

/** Local, zero-network graph checks: they hold in `--offline` mode too. */
export function checkGraph(pipelines: readonly PipelineDefinition[]) {
  const findings: Array<{ code: string; message: string; severity: 'info' | 'warn' | 'error' }> = []
  if (pipelines.length === 0) {
    findings.push({ code: 'ingest_no_pipelines', message: 'No ingestion pipeline is exported by the project entry.', severity: 'warn' })
  }
  for (const pipeline of pipelines) {
    try {
      assertRunnable(pipeline)
    } catch (error) {
      findings.push({ code: 'ingest_invalid_pipeline', message: error instanceof Error ? error.message : String(error), severity: 'error' })
      continue
    }
    for (const stream of pipeline.streams) {
      const columns = new Set(stream.destination.columns.map((column) => column.name))
      const missing = REQUIRED_COLUMNS.filter((name) => !columns.has(name))
      if (missing.length > 0) {
        findings.push({
          code: 'ingest_missing_metadata_columns',
          message: `Stream "${stream.id}" destination ${stream.destination.database}.${stream.destination.name} is missing ${missing.join(', ')}. Spread ingestionColumns into its columns.`,
          severity: 'error',
        })
      }
    }
  }
  return findings
}

// Discover values exported from the configured entry (or legacy schema files).
async function loadGraph(config: ResolvedChxConfig): Promise<PipelineDefinition[]> {
  if (config.schema.length === 0) return []
  return collectPipelines(await loadDefinitionModules(config.schema, { cwd: process.cwd() }))
}

async function loadSelection(context: SyncPluginCommandContext): Promise<SelectedStream[]> {
  try {
    const pipelines = await loadGraph(context.config)
    if (pipelines.length === 0) {
      throw new IngestConfigError('No ingestion pipeline is exported. Export a definePipeline(...) value from the module configured as "entry".')
    }
    return selectStreams(pipelines, readRepeatedFlag(context.flags['--tag']))
  } catch (error) {
    throw error instanceof IngestConfigError
      ? error
      : new IngestConfigError(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

async function loadWork(
  context: SyncPluginCommandContext,
  selected: readonly SelectedStream[],
  { strictDiscovery, ...options }: { backfill?: BackfillRequest; addressOnly?: boolean; strictDiscovery?: boolean } = {},
) {
  const errors = new Map<string, string>()
  try {
    const work = await resolvePartitions(selected, {
      ...options,
      onDiscoveryError: ({ stream }, error) => {
        if (strictDiscovery) throw error
        errors.set(stream.id, error.message)
      },
      partitionKeys: readRepeatedFlag(context.flags['--partition']),
      signal: AbortSignal.timeout(Math.ceil(context.options.maxDurationSeconds * 1000)),
    })
    const discoveryErrors = Array.from(errors, ([streamId, error]) => ({
      streamId, error, hint: `Inspect a known key with --tag stream:${streamId} --partition <key>.`,
    }))
    if (options.addressOnly && !context.jsonMode) {
      for (const { error, hint } of discoveryErrors) context.print(`${error} ${hint}`)
    }
    return { work, errors, complete: errors.size === 0, diagnostics: errors.size ? { discoveryErrors } : {} }
  } catch (error) {
    if (error instanceof PartitionSelectionError) throw new IngestConfigError(error.message, { cause: error })
    throw error
  }
}

function readRepeatedFlag(flag: SyncPluginCommandContext['flags'][string]): string[] {
  return Array.isArray(flag) ? flag : typeof flag === 'string' ? [flag] : []
}

function repairSelection(partitionKey: string | undefined, backfill: BackfillRequest | undefined): string {
  return [
    partitionKey === undefined ? '' : ` --partition ${partitionKey}`,
    backfill ? ` --backfill ${backfill.id}` : '',
  ].join('')
}

function openTarget(context: SyncPluginCommandContext) {
  const clickhouse = context.config.clickhouse
  // Ingestion requires JSONEachRow and per-insert deduplication settings.
  // The host executor contract does not guarantee either capability.
  // Streams fetch, load and journal concurrently, so the executor must not be
  // bound to one ClickHouse HTTP session (a session allows one in-flight query).
  if (clickhouse) {
    const executor = createStatelessClickHouseExecutor(clickhouse)
    return { executor, database: clickhouse.database, cluster: clickhouse.cluster, targetId: targetIdOf(clickhouse.url, clickhouse.database), close: () => executor.close() }
  }
  throw new IngestConfigError('Ingestion requires a direct ClickHouse connection for JSON rows and deduplication settings. Configure clickhouse in your clickhouse.config.ts; a host-provided executor is not supported.')
}

function targetIdOf(url: string, database: string): string {
  try {
    return `${new URL(url).host}/${database}`
  } catch {
    return `${url}/${database}`
  }
}

function parseBackfill(flags: SyncPluginCommandContext['flags']): BackfillRequest | undefined {
  const id = flags['--backfill']
  const from = parseTimestamp(flags['--from'], '--from')
  const to = parseTimestamp(flags['--to'], '--to')
  if (typeof id !== 'string') {
    if (from || to) throw new IngestConfigError('--from and --to require --backfill <id>: explicit ranges never touch the scheduled checkpoint.')
    return undefined
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new IngestConfigError(`Invalid --backfill id "${id}".`)
  return { id, from, to }
}

function parseTimestamp(raw: string | string[] | boolean | undefined, flag: string): Date | undefined {
  if (typeof raw !== 'string') return undefined
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) throw new IngestConfigError(`Invalid timestamp for ${flag}: ${raw}`)
  return date
}

function parseRetries(raw: string | string[] | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new IngestConfigError(`Invalid value for --retries: ${raw}. Use a non-negative safe integer (0 disables retries).`)
  }
  return Number(raw)
}

function parseMaxDuration(raw: string | string[] | boolean | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_DURATION_SECONDS) {
    throw new IngestConfigError(`Invalid value for --max-duration: ${raw}. Use a number of seconds between 0 and ${MAX_DURATION_SECONDS}.`)
  }
  return seconds
}

function describeStream(entry: SelectedStream) {
  return {
    streamId: entry.stream.id,
    pipelineId: entry.pipeline.id,
    destination: `${entry.stream.destination.database}.${entry.stream.destination.name}`,
    strategy: `${entry.stream.incremental.id}@${entry.stream.incremental.version}`,
    tags: [...entry.effectiveTags],
  }
}

function describeWork(entry: SelectedWork, showNamespace = false) {
  return {
    ...describeStream(entry),
    ...(showNamespace || entry.partitionKey !== undefined ? { namespaceId: entry.namespaceId } : {}),
    ...(entry.partitionKey === undefined ? {} : { partitionKey: entry.partitionKey }),
  }
}
