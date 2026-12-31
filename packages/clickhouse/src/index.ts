import type { Agent } from 'node:http'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import {
	AUTO_MINMAX_INDEX_PREFIX,
	type ChxConfig,
	compareCodePoints,
	type ColumnDefinition,
	isMergeTreeEngine,
	isSyntheticEphemeralDefault,
	viewReplacementScope,
	normalizeStoredSQL,
	type ProjectionDefinition,
	parseCodec,
	type SkipIndexDefinition,
	type TableConstraintDefinition,
	parseTextIndexParams,
	parseVectorIndexArgs,
	normalizeTextIndexSQL,
	parseJsonEachRow,
	stripWrappingParens,
} from '@chkit/core'
import { type BaseQueryParams, type ClickHouseSettings, ClickHouseLogLevel, createClient, ResultSet } from '@clickhouse/client'
import { getLogger } from '@logtape/logtape'
import { parseJsonResult } from './exact-json.js'
import { keyReader, type KeyColumn, type KeyField } from './key-columns.js'
import { decodeSQL, storedSQL, type StoredSQL } from './sql-transport.js'
import { allReplicas, resolveReplicaFanout, stringLiteral } from './replicas.js'
import {
	acquireSendSlot,
	createAdmissionAgent,
	createHttpAgent,
	createSendQueue,
	isSendNotAdmitted,
	recordingAdmission,
	sendNotAdmittedError,
	urlConnectionOptions,
	type SubmitAdmission,
} from './send-admission.js'
import {
	extractCreateTableBody,
	parseConstraintsFromCreateTableQuery,
	parseProjectionsFromCreateTableQuery,
	parseColumnTTLs,
	parseTableClauses,
} from './create-table-parser.js'
import { unmanagedElementClauses, type UnmanagedClause } from './unmanaged-clauses.js'

export { SQLDecodingError } from './sql-transport.js'

const pkg = createRequire(import.meta.url)('../package.json') as {
	version: string
}
const CHKIT_APPLICATION_ID = `chkit/${pkg.version}`

export interface QueryStatus {
	status: 'running' | 'finished' | 'failed' | 'unknown'
	readRows?: number
	readBytes?: number
	writtenRows?: number
	writtenBytes?: number
	elapsedMs?: number
	durationMs?: number
	error?: string
	/** A failure the server logged before the query started (ExceptionBeforeStart). */
	beforeStart?: boolean
}

export interface QueryStatusOptions {
	afterTime?: string
	everyReplica?: boolean
	runningOnly?: boolean
	/**
	 * Count an ExceptionBeforeStart entry (a statement the server rejected) as
	 * the query's failure. Only for an id that names one attempt alone (#767):
	 * a reused id can find an earlier attempt's entry.
	 */
	includeBeforeStart?: boolean
}

export interface SubmitOptions {
	/** Aborts the request, also one not sent yet (#767). */
	signal?: AbortSignal
	/** Asked as the request is created, so a stopped caller knows no send of it starts
	 *  afterwards (#765). Only honoured by an executor with `submitSendsOnce`. */
	admission?: SubmitAdmission
}

export type { ClickHouseSettings }

export interface ClickHouseInsertParams<T extends Record<string, unknown>> {
	table: string
	values: T[]
	/** Encode rows through a stream instead of joining an entire INSERT into one string. */
	stream?: boolean
	compressed?: boolean
	/** Per-insert settings, e.g. a stable `insert_deduplication_token`. */
	settings?: ClickHouseSettings
	/**
	 * Explicit INSERT column list as SQL identifiers (quote names that need it).
	 * Required to supply EPHEMERAL inputs: without it ClickHouse treats their
	 * keys as unknown fields and silently drops them.
	 */
	columns?: string[]
}

export interface ClickHouseJsonQueryResult<
	T extends Record<string, unknown> = Record<string, unknown>,
> {
	data: T[]
	meta: Array<{ name: string; type: string }>
	rows: number
	statistics?: {
		elapsed?: number
		rows_read?: number
		bytes_read?: number
	}
	query_id?: string
}

export type ObservableSystemTable = 'processes' | 'query_log'

/** Control proofs require fresh, complete results rather than cached or truncated data. */
/** One `system.query_log` entry of a query id, newest first. */
export interface QueryLogRow {
	type: string
	written_rows: number | string
	written_bytes: number | string
	query_duration_ms: number | string
	exception: string
	exception_code?: number | string
	/** The server that logged it: a fan-out that lists a node twice returns its entries twice. */
	server?: string
	event_at?: string
}

// QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING: a second delivery of the id, rejected
// while the first runs. It says nothing about that first one.
const SAME_ID_RUNNING = 216

/**
 * The outcome query_log records for a query id, from its entries newest
 * first (#767). A QueryFinish, then an ExceptionWhileProcessing, outranks an
 * ExceptionBeforeStart, which a rejected duplicate delivery logs early; and
 * that rejection is never the query's own failure. Two terminal entries (a
 * redelivered request that ran twice) leave the outcome unknown: one of them
 * may have applied part of its writes.
 */
export function queryLogOutcome(rows: readonly QueryLogRow[]): QueryStatus {
	// Each entry once per server: one node the cluster lists twice is not a
	// second run.
	const entries = new Set(rows.filter((row) => !isSameIdRunning(row)).map((row) => `${row.server}|${row.type}|${row.event_at}|${row.exception}`))
	if (entries.size > 1) return { status: 'unknown' }
	const finished = rows.find((row) => row.type === 'QueryFinish')
	if (finished) {
		return {
			status: 'finished',
			writtenRows: Number(finished.written_rows),
			writtenBytes: Number(finished.written_bytes),
			durationMs: Number(finished.query_duration_ms),
		}
	}
	const failed =
		rows.find((row) => row.type === 'ExceptionWhileProcessing') ??
		rows.find((row) => row.type === 'ExceptionBeforeStart' && !isSameIdRunning(row))
	if (!failed) return { status: 'unknown' }
	return {
		status: 'failed',
		durationMs: Number(failed.query_duration_ms),
		error: failed.exception,
		...(failed.type === 'ExceptionBeforeStart' ? { beforeStart: true } : {}),
	}
}

function isSameIdRunning(row: QueryLogRow): boolean {
	return Number(row.exception_code) === SAME_ID_RUNNING || /QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING/.test(row.exception)
}

export const STRICT_CONTROL_SETTINGS: ClickHouseSettings = {
	use_query_cache: 0,
	enable_reads_from_query_cache: 0,
	enable_writes_to_query_cache: 0,
	read_overflow_mode: 'throw',
	read_overflow_mode_leaf: 'throw',
	group_by_overflow_mode: 'throw',
	sort_overflow_mode: 'throw',
	result_overflow_mode: 'throw',
	timeout_overflow_mode: 'throw',
	timeout_overflow_mode_leaf: 'throw',
	set_overflow_mode: 'throw',
	transfer_overflow_mode: 'throw',
	distinct_overflow_mode: 'throw',
}

export interface QueryControlOptions {
	queryId?: string
	settings?: ClickHouseSettings
}

export interface ClickHouseExecutor {
	command(sql: string, settings?: ClickHouseSettings): Promise<void>
	/** Optional capability: check before each command attempt, including an internal retry. */
	commandGuarded?(sql: string, check: () => void, settings?: ClickHouseSettings): Promise<void>
	/** Native capability: durably assign a fresh id before each physical command attempt. */
	commandTracked?(sql: string, check: () => void, beforeAttempt: () => Promise<string>, settings?: ClickHouseSettings): Promise<void>
	/** Native control connection with a bounded request, including response consumption. */
	queryControl?<T>(sql: string, timeoutMs: number, options?: QueryControlOptions): Promise<T[]>
	/** Declared cluster used for strict cancellation coverage; never inferred from failed discovery. */
	readonly queryControlCluster?: string
	/** Rows as JSON objects. A number a double cannot hold exactly (an integer
	 *  beyond 2^53, a Decimal with more than 15 digits) arrives as a string of
	 *  its digits. */
	query<T>(sql: string, settings?: ClickHouseSettings): Promise<T[]>
	/** Read the single SQL column of EXPLAIN SYNTAX without JSON UTF-8 substitution. */
	explainSyntax?(query: string): Promise<string>
	/** Rows as `query` decodes them, in batches as the response arrives, so a
	 *  large result is never held whole. */
	queryBatches?<T>(sql: string, settings?: ClickHouseSettings): AsyncIterable<T[]>
	queryJson?<T extends Record<string, unknown>>(
		sql: string,
		settings?: ClickHouseSettings,
	): Promise<ClickHouseJsonQueryResult<T>>
	insert<T extends Record<string, unknown>>(
		params: ClickHouseInsertParams<T>,
	): Promise<void>
	listSchemaObjects(databases?: string[]): Promise<SchemaObjectRef[]>
	listTableDetails(databases: string[], qualifiedNames?: ReadonlySet<string>): Promise<IntrospectedTable[]>

	/** Submit a query asynchronously. ClickHouse accepts the query and processes it server-side.
	 *  Returns immediately without waiting for completion.
	 *  @param sql - The SQL to execute
	 *  @param queryId - Optional deterministic query_id (useful for resumability). Auto-generated if omitted.
	 *  @param settings - Optional ClickHouse settings sent with the query.
	 *  @param options - `signal` aborts the request (#767); `admission` is asked as the request is
	 *    created (see `SubmitAdmission`), only honoured by an executor with `submitSendsOnce`.
	 *  @returns The query_id assigned to this query. */
	submit(sql: string, queryId?: string, settings?: ClickHouseSettings, options?: SubmitOptions): Promise<string>

	/** Set when `submit` sends its request once, never resending it under the same query id,
	 *  and asks `options.admission` as the request is created (#765). Backfill proves a failure only
	 *  for an attempt sent this way. */
	readonly submitSendsOnce?: boolean

	/** Check the status of a previously submitted query.
	 *  Checks system.processes first (running?), then system.query_log (finished/failed?).
	 *  On a multi-replica target (see `resolveReplicaFanout`) both are read on every replica,
	 *  because the query runs on whichever replica received it.
	 *  @param queryId - The query_id returned by submit()
	 *  @param options.afterTime - Only consider query_log entries for queries started at or after this ISO timestamp.
	 *    Useful when resubmitting with the same query_id to ignore stale entries from previous attempts.
	 *  @param options.everyReplica - Fail when a replica cannot be read instead of skipping it, so a
	 *    status other than 'running' means that no replica runs the query. Polls leave it unset and
	 *    keep going while a replica is unavailable.
	 *  @param options.runningOnly - Read only system.processes, so the status is 'running' or 'unknown'.
	 *    A server creates system.query_log on its first log flush, so a fresh one has none yet. */
	queryStatus(queryId: string, options?: QueryStatusOptions): Promise<QueryStatus>

	/** Optional capability: FROM-clause source for cluster-aware system table polling.
	 *  Native executors return `clusterAllReplicas(...)` when `clickhouse.cluster` is set.
	 *  Other executors may omit this and keep local `system.*` tables. */
	systemTableSource?(table: ObservableSystemTable): string

	/** Optional capability: whether the user may change settings, which a readonly = 1
	 *  user may not. Native executors look it up once, with their first read. */
	canChangeSettings?(): Promise<boolean>

	/** Optional capability: a new executor to the same target without an HTTP session,
	 *  for requests sent while one of this executor's requests is in flight (ClickHouse
	 *  runs one query at a time per session). The caller closes it. Executors without
	 *  a session omit it and take concurrent requests themselves. */
	openConcurrent?(): ClickHouseExecutor

	close(): Promise<void>
}

/**
 * Resolve the system table expression used for async query observation.
 * Prefers `executor.systemTableSource` when present; otherwise local `system.<table>`.
 */
export function observableSystemTable(
	executor: Pick<ClickHouseExecutor, 'systemTableSource'>,
	table: ObservableSystemTable,
): string {
	return executor.systemTableSource?.(table) ?? `system.${table}`
}

export interface SchemaObjectRef {
	kind: 'table' | 'view' | 'materialized_view' | 'dictionary'
	database: string
	name: string
	/** `system.tables.comment`, as ClickHouse decoded it; `''` when there is none. */
	comment: string
}

export interface SystemTableRow {
	database: string
	name: string
	engine: string
	create_table_query?: string
	partition_key?: string
	sorting_key?: string
	primary_key?: string
	sampling_key?: string
	comment?: string
}

export interface SystemColumnRow extends KeyColumn {
	database: string
	table: string
	type: string
	default_kind?: string
	default_expression?: string
	comment?: string
	position: number
	compression_codec?: string
}

export interface SystemSkippingIndexRow {
	database: string
	table: string
	name: string
	expr: string
	type: string
	granularity: number
}

export interface IntrospectedTable {
	ambiguousKeys?: KeyField[]
	database: string
	name: string
	engine?: string
	primaryKey?: string
	sampleBy?: string
	orderBy?: string
	uniqueKey?: string
	partitionBy?: string
	columns: ColumnDefinition[]
	settings: Record<string, string>
	indexes: SkipIndexDefinition[]
	projections: ProjectionDefinition[]
	constraints?: TableConstraintDefinition[]
	ttl?: string
	comment?: string
	unmanagedClauses?: UnmanagedClause[]
}

type ClickHouseClient = ReturnType<typeof createClient>
type ClickHouseConfig = NonNullable<ChxConfig['clickhouse']>
type ClickHouseClientOptions = {
	keepAlive?: boolean
	httpAgent?: Agent
	compression?: {
		request?: boolean
		response?: boolean
	}
}

export {
	parseConstraintsFromCreateTableQuery,
	parseEngineFromCreateTableQuery,
	parseOrderByFromCreateTableQuery,
	parsePartitionByFromCreateTableQuery,
	parsePrimaryKeyFromCreateTableQuery,
	parseProjectionsFromCreateTableQuery,
	parseSettingsFromCreateTableQuery,
	parseTTLFromCreateTableQuery,
	parseUniqueKeyFromCreateTableQuery,
} from './create-table-parser.js'
export { canonicalizeSqlFragments, createSqlFormatter } from './canonicalize.js'
export { listNonTableRows, listViewDetails, parseMaterializedViewTarget, type IntrospectedView } from './view-details.js'
export { describeUnmanagedClause, type UnmanagedClause } from './unmanaged-clauses.js'
export { readViewHeader } from './view-header.js'
export { listDatabaseEngines } from './database-details.js'
export { listDictionaryDetails, type IntrospectedDictionary } from './dictionary-details.js'
export {
	parseAttributeListTextFromCreateDictionaryQuery,
	parseDictionaryAttributesFromCreateDictionaryQuery,
	parseDictionaryPrimaryKeyFromCreateDictionaryQuery,
	parseDictionaryRangeFromCreateDictionaryQuery,
	parseDictionarySettingsFromCreateDictionaryQuery,
	parseLayoutFromCreateDictionaryQuery,
	parseLifetimeFromCreateDictionaryQuery,
	parseSourceFromCreateDictionaryQuery,
	replaceSourceInCreateDictionaryQuery,
	type ParsedDictionaryAttribute,
} from './create-dictionary-parser.js'

export function inferSchemaKindFromEngine(
	engine: string,
): SchemaObjectRef['kind'] | null {
	if (engine === 'View') return 'view'
	if (engine === 'MaterializedView') return 'materialized_view'
	if (engine === 'Dictionary') return 'dictionary'
	if (!engine) return null
	return 'table'
}

export function normalizeColumnFromSystemRow(
	row: SystemColumnRow,
): ColumnDefinition {
	const nullableMatch = row.type.match(/^Nullable\((.+)\)$/)
	const type = nullableMatch?.[1] ? nullableMatch[1] : row.type
	const nullable = Boolean(nullableMatch?.[1])
	let defaultValue: ColumnDefinition['default'] | undefined
	const defaultKind = row.default_kind
	if (defaultKind && !['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL'].includes(defaultKind)) {
		throw new Error(`Unsupported column default kind: ${defaultKind}`)
	}
	if (row.default_expression && defaultKind) {
		// Preserve whitespace inside SQL string literals when pulling expressions.
		defaultValue = row.default_expression.trim()
	}
	// A bare EPHEMERAL column reads back as its synthesized default.
	if (defaultKind === 'EPHEMERAL' && defaultValue !== undefined && isSyntheticEphemeralDefault(String(defaultValue))) {
		defaultValue = undefined
	}
	const codecSteps = parseCodec(row.compression_codec)
	return {
		name: row.name,
		type,
		nullable: nullable || undefined,
		default: defaultValue,
		defaultKind: defaultKind && defaultKind !== 'DEFAULT'
			? defaultKind as ColumnDefinition['defaultKind']
			: undefined,
		comment: row.comment?.trim() || undefined,
		codec: codecSteps,
	}
}

type ParsedIndexShape = SkipIndexDefinition extends infer Index
	? Index extends SkipIndexDefinition
		? Omit<Index, 'name' | 'expression' | 'granularity'>
		: never
	: never

/**
 * Maps `system.data_skipping_indices.type_full` onto the structured DSL shape.
 * A type chkit has no structured form for, or arguments that do not fit one
 * (`set` without a row limit, an unknown text parameter, a newer vector
 * similarity option), become a raw index carrying `type_full` verbatim, so pull
 * and drift never rewrite an index into a different one.
 */
function parseIndexType(value: string): ParsedIndexShape {
	const match = value.match(/^(\w+)\((.*)\)$/s)
	const baseName = match?.[1] ?? value.trim()
	const args = match?.[2]
	const raw = { type: 'raw', rawType: normalizeStoredSQL(value) } as const
	const numbers = args === undefined ? [] : splitArgs(args)
	const numeric = (count: number) => args !== undefined && numbers.length === count

	switch (baseName) {
		case 'text':
			try {
				return { type: 'text', ...parseTextIndexParams(args ?? '') }
			} catch {
				return raw
			}
		case 'vector_similarity': {
			const parsed = args === undefined ? undefined : parseVectorIndexArgs(args)
			return parsed ?? raw
		}
		case 'minmax':
			return args === undefined ? { type: 'minmax' } : raw
		case 'set':
			return numeric(1) ? { type: 'set', maxRows: numbers[0] ?? 0 } : raw
		case 'bloom_filter':
			if (args === undefined) return { type: 'bloom_filter' }
			return numeric(1) ? { type: 'bloom_filter', falsePositiveRate: numbers[0] } : raw
		case 'tokenbf_v1':
			return numeric(3)
				? { type: 'tokenbf_v1', sizeBytes: numbers[0] ?? 0, hashFunctions: numbers[1] ?? 0, randomSeed: numbers[2] ?? 0 }
				: raw
		case 'ngrambf_v1':
			return numeric(4)
				? {
						type: 'ngrambf_v1',
						ngramSize: numbers[0] ?? 0,
						sizeBytes: numbers[1] ?? 0,
						hashFunctions: numbers[2] ?? 0,
						randomSeed: numbers[3] ?? 0,
					}
				: raw
		default:
			return raw
	}
}

/** Numeric arguments, or none when any argument is not a plain number. */
function splitArgs(args: string): number[] {
	const parts = args.split(',').map((part) => part.trim())
	if (parts.some((part) => !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(part))) return []
	return parts.map(Number)
}

/**
 * The `add_minmax_index_for_*` settings make ClickHouse create hidden
 * `auto_minmax_index_<column>` skip indexes. They show in
 * system.data_skipping_indices but not in the table's CREATE, and recreating
 * the table with them fails (reserved name), so pull and drift leave them out
 * (#466). A user index of that name, allowed while those settings are off,
 * appears in the CREATE and is kept.
 */
function isServerGeneratedIndex(name: string, createTableQuery: string | undefined): boolean {
	if (!name.startsWith(AUTO_MINMAX_INDEX_PREFIX)) return false
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	return !new RegExp(`\\bINDEX\\s+\`?${escaped}\`?\\s`, 'i').test(createTableQuery ?? '')
}

export function normalizeIndexFromSystemRow(
	row: SystemSkippingIndexRow,
): SkipIndexDefinition {
	const parsed = parseIndexType(row.type)
	const expression = parsed.type === 'text' ? normalizeTextIndexSQL(row.expr) : normalizeStoredSQL(row.expr)
	return {
		name: row.name,
		// ObsessionDB keeps the parentheses chkit renders around the expression
		// (`(s)`), stock ClickHouse stores `s`; read back the stock form (#512).
		expression: stripWrappingParens(expression),
		// UInt64 arrives as a JSON string when the server quotes 64-bit integers.
		granularity: Number(row.granularity),
		...parsed,
	}
}

export function buildIntrospectedTables(
	tables: SystemTableRow[],
	columns: SystemColumnRow[],
	indexes: SystemSkippingIndexRow[],
): IntrospectedTable[] {
	const tableRows = tables.filter(
		(row) => inferSchemaKindFromEngine(row.engine) === 'table',
	)
	if (tableRows.length === 0) return []

	const columnsByTable = new Map<string, SystemColumnRow[]>()
	for (const row of columns) {
		const key = `${row.database}.${row.table}`
		const rows = columnsByTable.get(key)
		if (rows) rows.push(row)
		else columnsByTable.set(key, [row])
	}

	const indexesByTable = new Map<string, SystemSkippingIndexRow[]>()
	for (const row of indexes) {
		const key = `${row.database}.${row.table}`
		const rows = indexesByTable.get(key)
		if (rows) rows.push(row)
		else indexesByTable.set(key, [row])
	}

	return tableRows
		.map((row) => {
			const key = `${row.database}.${row.name}`
			const columnRows = (columnsByTable.get(key) ?? []).sort(
				(a, b) => a.position - b.position,
			)
			const { readKey, ambiguousKeys } = keyReader(columnRows)
			const clauses = parseTableClauses(row.create_table_query)
			const columnTTLs = parseColumnTTLs(row.create_table_query, columnRows.length)
			const indexRows = (indexesByTable.get(key) ?? []).filter(
				(index) => !isServerGeneratedIndex(index.name, row.create_table_query),
			)
			return {
				database: row.database,
				name: row.name,
				engine: clauses.engine ?? row.engine,
				sampleBy: isMergeTreeEngine(row.engine) ? readKey('sampleBy', row.sampling_key || undefined) : undefined,
				primaryKey: readKey('primaryKey', clauses.primaryKey ?? (row.primary_key || undefined), row.primary_key),
				orderBy: readKey('orderBy', clauses.orderBy, row.sorting_key),
				uniqueKey: clauses.uniqueKey,
				partitionBy: readKey('partitionBy', clauses.partitionBy, row.partition_key),
				...(ambiguousKeys.length && { ambiguousKeys }),
				columns: columnRows.map((column) => {
					const ttl = columnTTLs.get(column.name)
					return { ...normalizeColumnFromSystemRow(column), ...(ttl ? { ttl } : {}) }
				}),
				settings: clauses.settings,
				indexes: indexRows.map(normalizeIndexFromSystemRow),
				projections: parseProjectionsFromCreateTableQuery(
					row.create_table_query,
				),
				constraints: parseConstraintsFromCreateTableQuery(row.create_table_query),
				ttl: clauses.ttl,
				...(row.comment ? { comment: row.comment } : {}),
				unmanagedClauses: unmanagedElementClauses(
					extractCreateTableBody(row.create_table_query) ?? '',
					new Map(columnRows.map((column) => [column.name, column.default_expression])),
				).map((clause) => ({ object: key, ...clause })),
			}
		})
		.sort((a, b) => {
			const dbOrder = compareCodePoints(a.database, b.database)
			if (dbOrder !== 0) return dbOrder
			return compareCodePoints(a.name, b.name)
		})
}

const NETWORK_ERROR_LABELS: Record<string, string> = {
	ECONNREFUSED: 'connection refused',
	ENOTFOUND: 'host not found',
	ETIMEDOUT: 'connection timed out',
	ECONNRESET: 'connection reset',
	EHOSTUNREACH: 'host unreachable',
	ENETUNREACH: 'network unreachable',
}

/**
 * Some @clickhouse/client and Node versions surface a network failure with the
 * reason only in the message (the `.code` is stripped), so a bare match on
 * `.code` misses them and the raw library string leaks. Recover the label from
 * the message as a fallback — e.g. a typo'd host that yields a `getaddrinfo
 * ENOTFOUND` / "Was there a typo" string.
 */
const NETWORK_MESSAGE_PATTERNS: Array<[RegExp, string]> = [
	[/ENOTFOUND|getaddrinfo|EAI_AGAIN|Was there a typo/i, 'host not found'],
	[/ECONNREFUSED/i, 'connection refused'],
	// Not "timed out": a ClickHouse exception can say that of a server it reads from.
	[/ETIMEDOUT/i, 'connection timed out'],
	[/ECONNRESET/i, 'connection reset'],
	[/EHOSTUNREACH/i, 'host unreachable'],
	[/ENETUNREACH/i, 'network unreachable'],
]

function networkLabelFromError(error: Error): string | undefined {
	const code =
		'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : ''
	if (code && NETWORK_ERROR_LABELS[code]) return NETWORK_ERROR_LABELS[code]
	for (const [pattern, label] of NETWORK_MESSAGE_PATTERNS) {
		if (pattern.test(error.message)) return label
	}
	return undefined
}

/**
 * What each address of the host answered, e.g. `: IPv4 ETIMEDOUT, IPv6 ENETUNREACH`, or '' when the label says it all.
 * Bun reports an address with no route as ECONNREFUSED, not ENETUNREACH.
 */
function connectAttempts(error: Error): string {
	if (!(error instanceof AggregateError)) return ''
	if (new Set(error.errors.map((attempt: NodeJS.ErrnoException) => attempt.code)).size < 2) return ''
	const attempts = error.errors.map((attempt: NodeJS.ErrnoException & { address?: string }) =>
		[attempt.address && `IPv${isIP(attempt.address)}`, attempt.code].filter(Boolean).join(' '),
	)
	return `: ${attempts.join(', ')}`
}

/**
 * ClickHouse reports a wrong/missing password with server-side error codes 194
 * (REQUIRED_PASSWORD) or 516 (AUTHENTICATION_FAILED) and a multi-line message
 * that includes Cloud reset URLs and on-disk users.d/ paths — noise that reads
 * as a leaked internal error to someone who just fat-fingered a password.
 */
function isAuthError(error: Error): boolean {
	const code = String((error as { code?: unknown }).code ?? '')
	const type = String((error as { type?: unknown }).type ?? '')
	if (code === '194' || code === '516') return true
	if (type === 'REQUIRED_PASSWORD' || type === 'AUTHENTICATION_FAILED') return true
	return /authentication failed/i.test(error.message)
}

/**
 * Builds a clean, user-facing message for a connection-time error, or returns
 * `undefined` when the error is not one we recognize (caller rethrows as-is).
 * Pure so it can be unit-tested without catching thrown errors.
 */
export function formatConnectionError(
	error: unknown,
	url: string,
	username?: string,
): string | undefined {
	if (!(error instanceof Error)) return undefined
	const shownUrl = urlWithoutCredentials(url)
	if (isAuthError(error)) {
		// A user in the URL is the one the client signs in as (see credentialOptions).
		const user = urlUsername(url) || username
		const who = user ? `user "${user}"` : 'the configured user'
		return `Authentication failed for ${who} at ${shownUrl}. Check CLICKHOUSE_USER / CLICKHOUSE_PASSWORD.`
	}
	const label = networkLabelFromError(error)
	if (label) {
		const isLocalhostDefault =
			/^https?:\/\/(localhost|127\.0\.0\.1):8123\/?$/.test(url)
		const envUnset = !process.env.CLICKHOUSE_URL
		const hint =
			isLocalhostDefault && envUnset
				? '\n  Hint: CLICKHOUSE_URL is not set — chkit fell back to the default localhost endpoint. Set CLICKHOUSE_URL to point at your ClickHouse instance.'
				: ''
		return `Could not connect to ClickHouse at ${shownUrl} (${label}${connectAttempts(error)})${hint}`
	}
	return undefined
}

/** The URL without its `user:password@` part, for messages and logs. */
export function urlWithoutCredentials(url: string): string {
	return url.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#]*@/i, '$1')
}

/** The user set in the URL, decoded as `@clickhouse/client` does, or '' when it sets none. */
function urlUsername(url: string): string {
	if (!URL.canParse(url)) return ''
	const username = new URL(url).username
	try {
		return decodeURIComponent(username)
	} catch {
		// Malformed escapes: keep them as written, as Python's unquote does.
		return username
	}
}

export function wrapConnectionError(error: unknown, url: string, username?: string): never {
	const message = formatConnectionError(error, url, username)
	// The login can also be one that ClickHouse uses for a dictionary's source, which only the cause tells.
	if (message !== undefined) throw new Error(message, error instanceof Error && isAuthError(error) ? { cause: error } : undefined)
	throw error
}

/**
 * A submit that provably never sent its request (#800): its TCP connect was
 * refused, or its host name did not resolve. The server never saw the query.
 */
export class SubmitNotSentError extends Error {
	readonly submitNotSent = true
	constructor(message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'SubmitNotSentError'
	}
}

export function isSubmitNotSentError(error: unknown): boolean {
	return error instanceof Error && (error as { submitNotSent?: unknown }).submitNotSent === true
}

/**
 * Whether a request failed before it wrote a byte (#800). Only the socket's
 * own connect failing with ECONNREFUSED, or the host lookup failing, shows
 * that: a request is written only once its socket connected, and a socket
 * reused from the pool neither looks up nor connects. A reset, a timeout or
 * an HTTP response may follow a request the server read.
 */
export function failedBeforeSending(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	// Node's connect to every address of a host (autoSelectFamily).
	if (error instanceof AggregateError) {
		return error.errors.length > 0 && error.errors.every(failedBeforeSending)
	}
	const { code, syscall } = error as NodeJS.ErrnoException
	if (syscall === 'getaddrinfo') return true
	return code === 'ECONNREFUSED' && syscall === 'connect'
}

export function isUnknownDatabaseError(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	if (!('code' in error)) return false
	return String(error.code) === '81'
}

/**
 * Thrown when a ClickHouse query failed mid-flight after the server already
 * committed an HTTP 200 response by emitting progress headers. In that
 * scenario the error is reported via the `x-clickhouse-exception-code`
 * response header rather than as an HTTP error — @clickhouse/client does not
 * surface it as a thrown error, so we must detect it ourselves and throw.
 */
export class ClickHouseStreamedException extends Error {
	readonly code: string
	readonly exceptionTag: string | undefined
	readonly query_id: string | undefined
	constructor(input: {
		code: string
		exceptionTag: string | undefined
		query_id: string | undefined
		sql: string | undefined
	}) {
		const idPart = input.query_id ? ` (query_id ${input.query_id})` : ''
		const tagPart = input.exceptionTag ? `, exception_tag ${input.exceptionTag}` : ''
		const sqlPreview = input.sql
			? `\n  SQL: ${input.sql.length > 200 ? `${input.sql.slice(0, 200)}…` : input.sql}`
			: ''
		super(
			`ClickHouse query failed with exception code ${input.code}${tagPart}${idPart}.${sqlPreview}`,
		)
		this.name = 'ClickHouseStreamedException'
		this.code = input.code
		this.exceptionTag = input.exceptionTag
		this.query_id = input.query_id
	}
}

/**
 * Throws if the response carries a non-zero `x-clickhouse-exception-code`
 * header. This happens when ClickHouse sends progress headers (committing
 * HTTP 200) and then the query errors out — the error is reported in
 * headers, not by HTTP status, and @clickhouse/client does not raise it.
 */
export function assertStreamedQuerySucceeded(input: {
	response_headers: Record<string, string | string[] | undefined> | undefined
	query_id: string
	sql: string | undefined
}): void {
	const headers = input.response_headers
	if (!headers) return
	const rawCode = headers['x-clickhouse-exception-code']
	const code = Array.isArray(rawCode) ? rawCode[0] : rawCode
	if (!code || code === '0') return
	const rawTag = headers['x-clickhouse-exception-tag']
	const tag = Array.isArray(rawTag) ? rawTag[0] : rawTag
	throw new ClickHouseStreamedException({
		code,
		exceptionTag: tag,
		query_id: input.query_id,
		sql: input.sql,
	})
}

export {
	type PropagationOptions,
	waitForColumn,
	waitForColumnAbsent,
	parseExchangeTables,
	waitForDDLPropagation,
	waitForDictionary,
	waitForExchange,
	waitForTable,
	waitForTableAbsent,
	waitForView,
} from './ddl-propagation.js'
export { isSendNotAdmitted, SEND_CONNECT_TIMEOUT_MS, sendNotAdmittedError, type SubmitAdmission } from './send-admission.js'
export { STRICT_READ_SETTINGS } from '@chkit/core'
export { allReplicas, probeReplicaAccess, resolveReplicaFanout, resolveReplicaFanoutOrThrow, stringLiteral, type ReplicaAccess, type ReplicaFanout } from './replicas.js'
export { type AsyncInsertGuardOptions, type QualifiedTable, assertNoFireAndForgetAsyncInserts } from './async-insert-guard.js'
export { type InsertBarrierOptions, waitForInsertBarrier } from './insert-barrier.js'
export { assertServerIndexGranularity } from './index-granularity.js'

function parseSummaryFromHeaders(
	headers: Record<string, string | string[] | undefined>,
):
	| {
			read_rows: string
			read_bytes: string
			written_rows: string
			written_bytes: string
			result_rows: string
			result_bytes: string
			elapsed_ns: string
	  }
	| undefined {
	const raw = headers['x-clickhouse-summary']
	if (!raw || typeof raw !== 'string') return undefined
	try {
		return JSON.parse(raw)
	} catch {
		return undefined
	}
}

function logProfiling(
	logger: ReturnType<typeof getLogger>,
	query: string,
	queryId: string,
	summary?: {
		read_rows: string
		read_bytes: string
		written_rows: string
		written_bytes: string
		result_rows?: string
		result_bytes?: string
		elapsed_ns: string
	},
): void {
	logger.trace('Query completed: {query}', {
		query,
		queryId,
		readRows: Number(summary?.read_rows ?? 0),
		readBytes: Number(summary?.read_bytes ?? 0),
		writtenRows: Number(summary?.written_rows ?? 0),
		writtenBytes: Number(summary?.written_bytes ?? 0),
		elapsedMs: Number(summary?.elapsed_ns ?? 0) / 1_000_000,
		resultRows: Number(summary?.result_rows ?? 0),
		resultBytes: Number(summary?.result_bytes ?? 0),
	})
}

// Sent with every request. wait_end_of_query is an HTTP parameter, not a
// setting, so a readonly = 1 user, who cannot change any setting, can send it
// too (#402).
const DEFAULT_CLICKHOUSE_SETTINGS: ClickHouseSettings = {
	wait_end_of_query: 1,
}

// Progress headers keep a long query's connection alive through proxies with
// an idle timeout (often 60 s), since wait_end_of_query holds back the body.
// Node and Bun reject a response once its headers pass ~16 KB, which the
// default 100 ms interval reaches after about 10 s, so send one every 30 s.
const PROGRESS_SETTINGS: ClickHouseSettings = {
	send_progress_in_http_headers: 1,
	http_headers_progress_interval_ms: '30000',
}

// A write is stored when it returns: no asynchronous INSERT, and one that a
// table's own async_insert setting still makes asynchronous waits for its
// flush (#790). These are defaults: a caller's own value of either is sent as
// written. They go after the caller's other settings, since the server
// applies a request's settings in order and a settings profile among them
// would otherwise change them.
function withDurableInsertSettings(settings: ClickHouseSettings | undefined): ClickHouseSettings {
	const { async_insert, wait_for_async_insert, ...rest } = settings ?? {}
	return { ...rest, async_insert: async_insert ?? 0, wait_for_async_insert: wait_for_async_insert ?? 1 }
}

// Sent with writes only (command and insert): stored writes, and progress
// headers that keep a long migration's connection alive.
function writeSettings(settings: ClickHouseSettings | undefined): ClickHouseSettings {
	return withDurableInsertSettings({ ...PROGRESS_SETTINGS, ...settings })
}

// Client 1.26 sends default_format in the URL. With wait_end_of_query=1,
// ClickHouse 24.3 can then return an empty error body, losing the server code.
// Put FORMAT in the SQL and keep the driver's ResultSet decoding and close().
type ReadFormat = 'JSON' | 'JSONStrings' | 'JSONEachRow'

async function execRead(client: ClickHouseClient, sql: string, format: ReadFormat | 'TabSeparatedRaw', options: BaseQueryParams) {
	const statement = sql.trim()
	let end = statement.length
	while (statement[end - 1] === ';') end--
	if (options.clickhouse_settings?.default_format !== undefined) {
		const { default_format: _format, ...settings } = options.clickhouse_settings
		options = { ...options, clickhouse_settings: settings }
	}
	const result = await client.exec({ ...options, query: `${statement.slice(0, end)} \nFORMAT ${format}` })
	try {
		assertStreamedQuerySucceeded({ response_headers: result.response_headers, query_id: result.query_id, sql })
		return result
	} catch (error) {
		result.stream.destroy()
		throw error
	}
}

async function readResult<F extends ReadFormat>(
	client: ClickHouseClient,
	request: BaseQueryParams & { query: string; format: F },
) {
	const { query, format, ...options } = request
	const result = await execRead(client, query, format, options)
	return ResultSet.instance({ ...result, format, log_error: () => {} })
}

// A readonly = 1 user cannot change any setting: ClickHouse rejects a query
// that carries one with READONLY (164). readonly = 2 allows them.
async function canChangeSettings(client: ClickHouseClient): Promise<boolean> {
	const result = await readResult(client, {
		query: "SELECT getSetting('readonly') AS readonly",
		format: 'JSONEachRow',
	})
	const row: { readonly: string | number } = JSON.parse((await result.text()).trim())
	return Number(row.readonly) !== 1
}

// chkit emits its own clean, one-line connection errors (see wrapConnectionError).
// The built-in @clickhouse/client DefaultLogger defaults to WARN since v1.18, which
// logs the full raw server remediation blurb to stderr on any connection ERROR and
// would otherwise leak it past our clean message. Owning the level (OFF) silences it
// independent of the resolved client version, since the client does `level ?? DEFAULT`.
const SILENT_CLIENT_LOG = { level: ClickHouseLogLevel.OFF }

// @clickhouse/client uses socket.setTimeout under the hood, which is an
// inactivity timeout. For long-running INSERTs (e.g. INSERT ... SELECT FROM
// url() in the ClickBench load) ClickHouse stays silent until the operation
// completes, so any finite timeout eventually trips. 0 disables the idle
// timeout entirely — TCP keepalive still detects dead connections.
const NO_REQUEST_TIMEOUT = 0

// @clickhouse/client takes credentials in the URL over username/password and logs
// a warning for each override, whatever the log level. Leaving out what the URL
// sets keeps the same credentials without the warnings.
function credentialOptions(config: ClickHouseConfig): { username?: string; password?: string } {
	const url = URL.canParse(config.url) ? new URL(config.url) : undefined
	return {
		...(url?.username ? {} : { username: config.username }),
		...(url?.password ? {} : { password: config.password }),
	}
}

/**
 * Without keep-alive (cancellation), every query connects within one shared
 * deadline, which a longer limit per address would use up: the client's own
 * agent keeps the runtime's limit. An invalid URL is left for the client to report.
 */
function agentOptions(url: string, keepAlive = true): { http_agent?: Agent } {
	if (!keepAlive || !URL.canParse(url)) return {}
	const fromUrl = urlConnectionOptions(url)
	return { http_agent: createHttpAgent(url, { keepAlive: fromUrl.keepAlive, maxSockets: fromUrl.maxOpenConnections }) }
}

export function createStatelessClickHouseClient(
	config: ClickHouseConfig,
	clickhouseSettings: ClickHouseSettings = DEFAULT_CLICKHOUSE_SETTINGS,
	options: ClickHouseClientOptions = {},
): ClickHouseClient {
	return createClient({
		url: config.url,
		...credentialOptions(config),
		database: config.database,
		application: CHKIT_APPLICATION_ID,
		request_timeout: NO_REQUEST_TIMEOUT,
		clickhouse_settings: clickhouseSettings,
		log: SILENT_CLIENT_LOG,
		...(options.compression ? { compression: options.compression } : {}),
		...(options.keepAlive !== undefined ? { keep_alive: { enabled: options.keepAlive } } : {}),
		...(options.httpAgent ? { http_agent: options.httpAgent, set_basic_auth_header: true } : agentOptions(config.url, options.keepAlive)),
	})
}

/**
 * Creates a ClickHouse client that sends one session_id with every request.
 * Use only for workflows that need session state, such as temporary tables or
 * session-level settings. ClickHouse allows only one in-flight query per HTTP
 * session, so callers must serialize all requests made through this client.
 */
export function createSessionClickHouseClient(
	config: ClickHouseConfig,
	clickhouseSettings: ClickHouseSettings = DEFAULT_CLICKHOUSE_SETTINGS,
	sessionId = crypto.randomUUID(),
	options: ClickHouseClientOptions = {},
): ClickHouseClient {
	return createClient({
		url: config.url,
		...credentialOptions(config),
		database: config.database,
		session_id: sessionId,
		application: CHKIT_APPLICATION_ID,
		request_timeout: NO_REQUEST_TIMEOUT,
		clickhouse_settings: clickhouseSettings,
		log: SILENT_CLIENT_LOG,
		...(options.compression ? { compression: options.compression } : {}),
		...(options.keepAlive !== undefined ? { keep_alive: { enabled: options.keepAlive } } : {}),
		...agentOptions(config.url, options.keepAlive),
	})
}

export function createExecutorWithClient(
	config: ClickHouseConfig,
	client: ClickHouseClient,
	options: { createCompressedClient?: () => ClickHouseClient; sendConnectTimeoutMs?: number } = {},
): ClickHouseExecutor {
	const profiler = getLogger(['chkit', 'profiling'])

	const fireAndForgetClient = createStatelessClickHouseClient(config, {
		wait_end_of_query: 0,
	})
	// Submits with an admission go through their own client, whose agent asks
	// the admission as each request is created.
	const admissions = new Map<string, SubmitAdmission>()
	let admissionClient: ClickHouseClient | undefined
	let sendQueue: ReturnType<typeof createSendQueue> | undefined
	const admittedIds = new Set<string>()
	let compressedClient: ClickHouseClient | undefined
	let controlClient: ClickHouseClient | undefined

	// Reads add the progress settings unless the user cannot change settings,
	// looked up once per executor. A failed lookup is not cached: the database
	// may not exist yet (#370).
	let settingsChangeable: Promise<boolean> | undefined
	function settingsChangeableOnce(): Promise<boolean> {
		settingsChangeable ??= canChangeSettings(client).catch((error: unknown) => {
			settingsChangeable = undefined
			throw error
		})
		return settingsChangeable
	}
	async function readOptions(settings?: ClickHouseSettings): Promise<BaseQueryParams> {
		const clickhouseSettings = (await settingsChangeableOnce()) ? { ...PROGRESS_SETTINGS, ...settings } : settings
		return {
			http_headers: { 'X-DDL': '1' },
			...(clickhouseSettings ? { clickhouse_settings: clickhouseSettings } : {}),
		}
	}

	async function command(sql: string, settings?: ClickHouseSettings, check?: () => void, beforeAttempt?: () => Promise<string>): Promise<void> {
		const { query_id: _ignored, ...trackedSettings } = settings ?? {}
		const commandSettings = writeSettings(beforeAttempt ? trackedSettings : settings)
		check?.()
		let queryId: string | undefined
		if (beforeAttempt) {
			queryId = await beforeAttempt()
			check?.()
		}
		try {
			const result = await client.command({
				query: sql,
				...(queryId ? { query_id: queryId } : {}),
				http_headers: { 'X-DDL': '1' },
				clickhouse_settings: commandSettings,
			})
			assertStreamedQuerySucceeded({
				response_headers: result.response_headers,
				query_id: result.query_id,
				sql,
			})
			logProfiling(profiler, sql, result.query_id, result.summary)
		} catch (error) {
			if (isUnknownDatabaseError(error) && !viewReplacementScope(sql)) {
				check?.()
				let fallbackId: string | undefined
				if (beforeAttempt) {
					fallbackId = await beforeAttempt()
					check?.()
				}
				const fallback = createClient({
					url: config.url,
					...credentialOptions(config),
					application: CHKIT_APPLICATION_ID,
					request_timeout: NO_REQUEST_TIMEOUT,
					// The command's own settings carry the durable insert settings,
					// last; a client default would put them before a profile (#790).
					clickhouse_settings: { wait_end_of_query: 1 },
					log: SILENT_CLIENT_LOG,
					...agentOptions(config.url),
				})
				try {
					const fallbackResult = await fallback.command({
						query: sql,
						...(fallbackId ? { query_id: fallbackId } : {}),
						http_headers: { 'X-DDL': '1' },
						clickhouse_settings: commandSettings,
					})
					assertStreamedQuerySucceeded({
						response_headers: fallbackResult.response_headers,
						query_id: fallbackResult.query_id,
						sql,
					})
				} finally {
					await fallback.close()
				}
				return
			}
			wrapConnectionError(error, config.url, config.username)
		}
	}

	return {
		command,
		...(config.cluster ? { queryControlCluster: config.cluster } : {}),
		commandGuarded: (sql, check, settings) => command(sql, settings, check),
		commandTracked: (sql, check, beforeAttempt, settings) => command(sql, settings, check, beforeAttempt),
		async queryControl<T>(sql: string, timeoutMs: number, options?: QueryControlOptions): Promise<T[]> {
			if (!Number.isFinite(timeoutMs) || !(timeoutMs > 0)) throw new Error('Cancellation deadline expired')
			// Disable the driver pool: a header override is ignored by the client,
			// and a pinned socket cannot collect KILL receipts from other members.
			controlClient ??= createStatelessClickHouseClient(config, DEFAULT_CLICKHOUSE_SETTINGS, { keepAlive: false })
			const activeClient = controlClient
			const controller = new AbortController()
			let result: { close(): void } | undefined
			let expired = false
			let consumed = false
			let timer: ReturnType<typeof setTimeout> | undefined
			const deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					expired = true
					result?.close()
					controller.abort()
					reject(new Error('Cancellation deadline expired'))
				}, Math.ceil(timeoutMs))
			})
			try {
				return await Promise.race([deadline, (async () => {
					const settings = { ...options?.settings, ...STRICT_CONTROL_SETTINGS }
					delete settings.query_id
					if (/^INSERT\b/i.test(sql.trimStart()) || /^KILL\b[\s\S]*\bASYNC\s*;?$/i.test(sql.trimStart())) {
						const written = await activeClient.command({ query: sql, abort_signal: controller.signal,
							...(options?.queryId ? { query_id: options.queryId } : {}), clickhouse_settings: settings })
						assertStreamedQuerySucceeded({ response_headers: written.response_headers, query_id: written.query_id, sql })
						return []
					}
					const response = await readResult(activeClient, {
						query: sql, format: 'JSONStrings', abort_signal: controller.signal,
						...(options?.queryId ? { query_id: options.queryId } : {}),
						clickhouse_settings: settings,
					})
					result = response
					if (expired) { response.close(); throw new Error('Cancellation deadline expired') }
					const { data: rows } = await response.json<T>()
					consumed = true
					return rows
				})()])
			} finally { clearTimeout(timer); controller.abort(); if (!consumed) result?.close() }
		},
		async query<T>(sql: string, settings?: ClickHouseSettings): Promise<T[]> {
			try {
				const framed = settings?.default_format === 'JSONStrings'
				const result = await readResult(client, {
					query: sql,
					format: framed ? 'JSONStrings' : 'JSONEachRow',
					...(await readOptions(settings)),
				})
				// The client's JSONEachRow decoder drops the final row when the
				// response ends without a newline. Decode every nonempty line,
				// without rounding 64-bit integers and Decimals (#415).
				const rows = framed ? (await result.json<T>() as { data: T[] }).data : parseJsonEachRow<T>(await result.text())
				logProfiling(
					profiler,
					sql,
					result.query_id,
					parseSummaryFromHeaders(result.response_headers),
				)
				return rows
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		async explainSyntax(query: string): Promise<string> {
			const sql = `EXPLAIN SYNTAX oneline=1 ${query}`
			try {
				const result = await execRead(client, sql, 'TabSeparatedRaw', await readOptions())
				const text = decodeSQL(await buffer(result.stream), 'EXPLAIN SYNTAX')
				logProfiling(profiler, sql, result.query_id, parseSummaryFromHeaders(result.response_headers))
				return text.trim()
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		async *queryBatches<T>(sql: string, settings?: ClickHouseSettings): AsyncGenerator<T[]> {
			try {
				// exec, not query: the client's JSONEachRow stream() drops a final
				// row without a trailing newline, the case query() handles too.
				const result = await execRead(client, sql, 'JSONEachRow', await readOptions(settings))
				const decoder = new TextDecoder()
				let pending = ''
				for await (const chunk of result.stream) {
					const text = pending + decoder.decode(chunk, { stream: true })
					const end = text.lastIndexOf('\n') + 1
					pending = text.slice(end)
					const rows = parseJsonEachRow<T>(text.slice(0, end))
					if (rows.length > 0) yield rows
				}
				const rows = parseJsonEachRow<T>(pending + decoder.decode())
				if (rows.length > 0) yield rows
				logProfiling(
					profiler,
					sql,
					result.query_id,
					parseSummaryFromHeaders(result.response_headers),
				)
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		async queryJson<T extends Record<string, unknown>>(
			sql: string,
			settings?: ClickHouseSettings,
		): Promise<ClickHouseJsonQueryResult<T>> {
			try {
				const result = await readResult(client, { query: sql, format: 'JSON', ...(await readOptions(settings)) })
				const payload = parseJsonResult<T>(await result.text())
				logProfiling(
					profiler,
					sql,
					result.query_id,
					parseSummaryFromHeaders(result.response_headers),
				)
				return {
					...payload,
					query_id: result.query_id,
				}
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		async insert<T extends Record<string, unknown>>(
			params: ClickHouseInsertParams<T>,
		): Promise<void> {
			try {
				let insertClient = client
				if (params.compressed === true) {
					if (!compressedClient) {
						compressedClient =
							options.createCompressedClient?.() ??
							createStatelessClickHouseClient(
								config,
								DEFAULT_CLICKHOUSE_SETTINGS,
								{ compression: { request: true } },
							)
					}
					insertClient = compressedClient
				}
				const result = await insertClient.insert({
					table: params.table,
					values: params.stream ? Readable.from(params.values) : params.values,
					format: 'JSONEachRow',
					...(isNonEmpty(params.columns) ? { columns: params.columns } : {}),
					clickhouse_settings: writeSettings(params.settings),
				})
				assertStreamedQuerySucceeded({
					response_headers: result.response_headers,
					query_id: result.query_id,
					sql: `INSERT INTO ${params.table}`,
				})
				logProfiling(
					profiler,
					`INSERT INTO ${params.table}`,
					result.query_id,
					result.summary,
				)
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		submitSendsOnce: true,
		async submit(sql: string, queryId?: string, settings?: ClickHouseSettings, submitOptions?: SubmitOptions): Promise<string> {
			const admission = submitOptions?.admission
			const id = queryId ?? crypto.randomUUID()
			// A query_id in the settings would put a second query_id on the URL, and
			// the server could run the query under an id queryStatus() never sees (#353).
			const { query_id: _ignored, ...clickhouseSettings } = settings ?? {}
			let target = fireAndForgetClient
			const recorded = admission ? recordingAdmission(admission) : undefined
			let releaseSlot: (() => void) | undefined
			// One admission per in-flight query id, from the queue on: a second
			// submit of the same id would share the first one's record.
			if (recorded && admittedIds.has(id)) {
				throw new Error(`A submit with query id ${id} is already in flight on this executor.`)
			}
			if (recorded) admittedIds.add(id)
			if (recorded && admission) {
				admissionClient ??= createStatelessClickHouseClient(
					config,
					{ wait_end_of_query: 0 },
					{ httpAgent: createAdmissionAgent(config.url, admissions, options.sendConnectTimeoutMs) },
				)
				sendQueue ??= createSendQueue(urlConnectionOptions(config.url).maxOpenConnections)
				target = admissionClient
				// Waits for a connection slot here, not in the agent: a stop
				// refuses a waiting submit before it reaches the agent.
				try {
					releaseSlot = await acquireSendSlot(sendQueue, admission.signal)
				} catch (error) {
					admittedIds.delete(id)
					throw error
				}
				admissions.set(id, recorded.admission)
			}
			try {
				// The slot was granted a turn ago: a stop since then refuses the
				// submit here, in the turn that would call the driver.
				if (admission?.signal?.aborted) throw sendNotAdmittedError()
				await target.command({
					query: sql,
					query_id: id,
					// Stored when it finishes, as a command is: an asynchronous INSERT
					// would finish while its rows are still buffered (#790).
					clickhouse_settings: withDurableInsertSettings(clickhouseSettings),
					...(submitOptions?.signal ? { abort_signal: submitOptions.signal } : {}),
				})
			} catch (error) {
				// A refused request was never written, whatever the driver says.
				if (recorded?.refused() || isSendNotAdmitted(error)) throw sendNotAdmittedError()
				// The client sends each request once (#767), so a failure before
				// its first byte proves the query was never sent (#800). A submit
				// with an admission has its own proof (#765), as chkit-py's
				// submit_once does: it is left as it was.
				if (!admission && failedBeforeSending(error)) {
					throw new SubmitNotSentError(formatConnectionError(error, config.url, config.username) ?? String(error), { cause: error })
				}
				wrapConnectionError(error, config.url, config.username)
			} finally {
				if (admission) {
					admissions.delete(id)
					admittedIds.delete(id)
				}
				releaseSlot?.()
			}
			return id
		},
		systemTableSource(table: ObservableSystemTable): string {
			// `config.cluster` is validated at resolveConfig (assertValidClusterName), so it is
			// safe to interpolate into the single-quoted clusterAllReplicas argument — same
			// contract as onClusterClause. Never guess a default name like 'cluster'.
			if (config.cluster) {
				return `clusterAllReplicas('${config.cluster}', system.${table})`
			}
			return `system.${table}`
		},
		canChangeSettings: settingsChangeableOnce,
		openConcurrent: () => createStatelessClickHouseExecutor(config),
		async queryStatus(queryId: string, options?: QueryStatusOptions): Promise<QueryStatus> {
			// Without clickhouse.cluster, a multi-replica ObsessionDB service still
			// runs the query on one replica only (#246).
			const fanout = await resolveReplicaFanout(this, config.cluster)
			const from = (table: ObservableSystemTable) =>
				fanout ? allReplicas(fanout, `system.${table}`) : observableSystemTable(this, table)
			const skipUnavailable = options?.everyReplica ? 0 : 1
			try {
				const processesFrom = from('processes')
				const running = await readResult(client, {
					query: `SELECT read_rows, read_bytes, written_rows, written_bytes, elapsed FROM ${processesFrom} WHERE user = currentUser() AND query_id = {qid:String} SETTINGS skip_unavailable_shards = ${skipUnavailable}`,
					query_params: { qid: queryId },
					format: 'JSONStrings',
				})

				const { data: runningRows } = await running.json<{
					read_rows: number | string
					read_bytes: number | string
					written_rows: number | string
					written_bytes: number | string
					elapsed: number
				}>()
				const [proc] = runningRows
				if (proc) {
					return {
						status: 'running',
						readRows: Number(proc.read_rows),
						readBytes: Number(proc.read_bytes),
						writtenRows: Number(proc.written_rows),
						writtenBytes: Number(proc.written_bytes),
						elapsedMs: Math.round(Number(proc.elapsed) * 1000),
					}
				}
				if (options?.runningOnly) return { status: 'unknown' }

				const afterTime = options?.afterTime ?? '1970-01-01T00:00:00Z'
				// event_date prunes query_log's partitions: the entry is logged no earlier
				// than the query started. A day of slack covers a session time zone other
				// than the server's; toDate32, as a Date before 1970 wraps around.
				// A query the server rejected before it started (a syntax error, an
				// unknown table) is logged as ExceptionBeforeStart: its failure, as
				// the server recorded it under the id, for a caller whose id names
				// one attempt alone (#767).
				const types = options?.includeBeforeStart
					? "'QueryFinish', 'ExceptionWhileProcessing', 'ExceptionBeforeStart'"
					: "'QueryFinish', 'ExceptionWhileProcessing'"
				const queryLogFrom = from('query_log')
				// With ExceptionBeforeStart, every entry of the id is read: a
				// rejected duplicate delivery logs one early, which must not hide
				// the QueryFinish of the attempt that ran (#767).
				const log = await readResult(client, {
					query: `SELECT type, written_rows, written_bytes, query_duration_ms, exception, exception_code, toString(serverUUID()) AS server, toString(event_time_microseconds) AS event_at
FROM ${queryLogFrom}
WHERE user = currentUser()
  AND query_id = {qid:String}
  AND type IN (${types})
  AND is_initial_query = 1
  AND query_start_time >= parseDateTimeBestEffort({after:String})
  AND event_date >= toDate32(parseDateTimeBestEffort({after:String})) - 1
ORDER BY event_time DESC
${options?.includeBeforeStart ? '' : 'LIMIT 1'}
SETTINGS skip_unavailable_shards = ${skipUnavailable}`,
					query_params: { qid: queryId, after: afterTime },
					format: 'JSONStrings',
				})
				return queryLogOutcome((await log.json<QueryLogRow>()).data)
			} catch (error) {
				wrapConnectionError(error, config.url, config.username)
			}
		},
		async close(): Promise<void> {
			await Promise.all([
				client.close(),
				fireAndForgetClient.close(),
				admissionClient?.close(),
				compressedClient?.close(),
				controlClient?.close(),
			])
		},
		async listSchemaObjects(databases?: string[]): Promise<SchemaObjectRef[]> {
			if (databases?.length === 0) return []
			const scope = databases ? ` AND database IN (${databases.map(stringLiteral).join(', ')})` : ''
			const rows = await this.query<SystemTableRow>(
				`SELECT database, name, engine, comment
FROM system.tables
WHERE is_temporary = 0${scope}
  AND database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
  AND NOT startsWith(name, '_chkit_')
  AND (database, name) NOT IN (
    SELECT database, arrayJoin([
      concat('.inner_id.', toString(uuid)),
      concat('.tmp.inner_id.', toString(uuid))
    ]) FROM system.tables WHERE engine = 'MaterializedView'${scope}
  )`,
			)

			const out: SchemaObjectRef[] = []
			for (const row of rows) {
				const kind = inferSchemaKindFromEngine(row.engine)
				if (!kind) continue
				out.push({
					kind,
					database: row.database,
					name: row.name,
					comment: row.comment ?? '',
				})
			}
			return out
		},
		async listTableDetails(databases: string[], qualifiedNames?: ReadonlySet<string>): Promise<IntrospectedTable[]> {
			if (databases.length === 0) return []

			const quotedDatabases = databases
				.map((dbName) => `'${dbName.replace(/'/g, "''")}'`)
				.join(', ')
			const tables = await this.query<SystemTableRow & { ddl: StoredSQL; part: StoredSQL; sort: StoredSQL; pk: StoredSQL; sample: StoredSQL }>(
				`SELECT database, name, engine, comment,
       ${storedSQL('partition_key')} AS part, ${storedSQL('sorting_key')} AS sort,
       ${storedSQL('primary_key')} AS pk, ${storedSQL('sampling_key')} AS sample,
       ${storedSQL('create_table_query')} AS ddl
FROM system.tables
WHERE is_temporary = 0
  AND database IN (${quotedDatabases})`,
			)
			const columns = await this.query<Omit<SystemColumnRow, 'type'> & { column_type: StoredSQL; value: StoredSQL; codec: StoredSQL }>(
				`SELECT database, table, name, default_kind, comment, position,
       is_in_partition_key, is_in_sorting_key, is_in_primary_key, is_in_sampling_key,
       ${storedSQL('type')} AS column_type, ${storedSQL('default_expression')} AS value,
       ${storedSQL('compression_codec')} AS codec
FROM system.columns
WHERE database IN (${quotedDatabases})`,
			)
			const indexes = await this.query<Omit<SystemSkippingIndexRow, 'expr' | 'type'> & { expression: StoredSQL; index_type: StoredSQL }>(
				`SELECT database, table, name, granularity,
       ${storedSQL('expr')} AS expression, ${storedSQL('type_full')} AS index_type
FROM system.data_skipping_indices
WHERE database IN (${quotedDatabases})`,
			)

			const details = tables.flatMap(({ ddl, part, sort, pk, sample, ...row }) => {
				const name = `${row.database}.${row.name}`
				if (inferSchemaKindFromEngine(row.engine) !== 'table' || (qualifiedNames && !qualifiedNames.has(name))) return []
				return [{
					...row,
					create_table_query: decodeSQL(ddl, `CREATE TABLE ${name}`),
					partition_key: decodeSQL(part, `partition key of ${name}`),
					sorting_key: decodeSQL(sort, `sorting key of ${name}`),
					primary_key: decodeSQL(pk, `primary key of ${name}`),
					sampling_key: decodeSQL(sample, `sampling key of ${name}`),
				}]
			})
			const selected = new Set(details.map(({ database, name }) => `${database}.${name}`))
			const belongsToTable = (row: { database: string; table: string }) => selected.has(`${row.database}.${row.table}`)
			return buildIntrospectedTables(
				details,
				columns.filter(belongsToTable).map(({ column_type, value, codec, ...row }) => ({
					...row,
					type: decodeSQL(column_type, 'column type'),
					default_expression: decodeSQL(value, 'column default'),
					compression_codec: decodeSQL(codec, 'column codec'),
				})),
				indexes.filter(belongsToTable).map(({ expression, index_type, ...row }) => ({
					...row,
					expr: decodeSQL(expression, 'index expression'),
					type: decodeSQL(index_type, 'index type'),
				})),
			)
		},
	}
}

export function createClickHouseExecutor(
	config: ClickHouseConfig,
): ClickHouseExecutor {
	// Default executor is session-bound so DDL-heavy workflows run through a
	// single ClickHouse HTTP session. Do not issue concurrent queries through it.
	const sessionId = crypto.randomUUID()
	return createExecutorWithClient(
		config,
		createSessionClickHouseClient(
			config,
			DEFAULT_CLICKHOUSE_SETTINGS,
			sessionId,
		),
		{
			createCompressedClient: () =>
				createSessionClickHouseClient(
					config,
					DEFAULT_CLICKHOUSE_SETTINGS,
					sessionId,
					{ compression: { request: true } },
				),
		},
	)
}

export function createStatelessClickHouseExecutor(
	config: ClickHouseConfig,
	options: { sendConnectTimeoutMs?: number } = {},
): ClickHouseExecutor {
	return createExecutorWithClient(
		config,
		createStatelessClickHouseClient(config),
		{
			...options,
			createCompressedClient: () =>
				createStatelessClickHouseClient(config, DEFAULT_CLICKHOUSE_SETTINGS, {
					compression: { request: true },
				}),
		},
	)
}

// @clickhouse/client only accepts a non-empty column list.
function isNonEmpty<T>(values: T[] | undefined): values is [T, ...T[]] {
	return values !== undefined && values.length > 0
}
