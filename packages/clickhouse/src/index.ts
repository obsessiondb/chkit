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
	beforeStart?: boolean
}

export interface QueryStatusOptions {
	afterTime?: string
	everyReplica?: boolean
	runningOnly?: boolean
	/** Only for an id that names one attempt: a reused id can find an earlier attempt's entry. */
	includeBeforeStart?: boolean
}

export interface SubmitOptions {
	/** Aborts the request, also one not sent yet. */
	signal?: AbortSignal
	/** Only honoured by an executor with `submitSendsOnce`. */
	admission?: SubmitAdmission
}

export type { ClickHouseSettings }

export interface ClickHouseInsertParams<T extends Record<string, unknown>> {
	table: string
	values: T[]
	/** Encodes rows through a stream instead of one string. */
	stream?: boolean
	compressed?: boolean
	settings?: ClickHouseSettings
	/** INSERT column list as SQL identifiers. Required for EPHEMERAL inputs: ClickHouse silently drops their keys otherwise. */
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
export interface QueryLogRow {
	type: string
	written_rows: number | string
	written_bytes: number | string
	query_duration_ms: number | string
	exception: string
	exception_code?: number | string
	/** A fan-out that lists a node twice returns its entries twice. */
	server?: string
	event_at?: string
}

// QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING: says nothing about the delivery that is running.
const SAME_ID_RUNNING = 216

/**
 * A rejected duplicate delivery logs an ExceptionBeforeStart, which is never the query's own failure.
 * Two terminal entries mean a request ran twice, and one may have applied part of its writes: the outcome is unknown.
 */
export function queryLogOutcome(rows: readonly QueryLogRow[]): QueryStatus {
	// A node the cluster lists twice is not a second run.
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
	/** Runs `check` before each command attempt, including an internal retry. */
	commandGuarded?(sql: string, check: () => void, settings?: ClickHouseSettings): Promise<void>
	/** `beforeAttempt` must durably assign a fresh id before each attempt is sent. */
	commandTracked?(sql: string, check: () => void, beforeAttempt: () => Promise<string>, settings?: ClickHouseSettings): Promise<void>
	/** `timeoutMs` covers reading the response too. */
	queryControl?<T>(sql: string, timeoutMs: number, options?: QueryControlOptions): Promise<T[]>
	/** Never inferred from failed discovery. */
	readonly queryControlCluster?: string
	/** A number a double cannot hold exactly arrives as a string of its digits. */
	query<T>(sql: string, settings?: ClickHouseSettings): Promise<T[]>
	/** Reads EXPLAIN SYNTAX without JSON's UTF-8 substitution. */
	explainSyntax?(query: string): Promise<string>
	/** As `query`, in batches as the response arrives. */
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

	/** Returns the query id without waiting for completion. `queryId` is generated when omitted. */
	submit(sql: string, queryId?: string, settings?: ClickHouseSettings, options?: SubmitOptions): Promise<string>

	/** Set only when `submit` sends at most once per query id and asks `options.admission` as it creates the request. */
	readonly submitSendsOnce?: boolean

	/**
	 * `afterTime` is an ISO timestamp; older query_log entries are ignored, e.g. of an earlier attempt with the same id.
	 * `everyReplica` fails when a replica cannot be read: only then does a status other than 'running' prove no replica runs it.
	 * `runningOnly` skips system.query_log, which a fresh server does not have until its first log flush.
	 */
	queryStatus(queryId: string, options?: QueryStatusOptions): Promise<QueryStatus>

	/** The FROM source of a system table, `clusterAllReplicas(...)` when `clickhouse.cluster` is set. */
	systemTableSource?(table: ObservableSystemTable): string

	/** False for a readonly = 1 user. */
	canChangeSettings?(): Promise<boolean>

	/**
	 * A new executor without an HTTP session, for concurrent requests: ClickHouse runs one query at a time per session.
	 * The caller closes it. An executor without a session omits this.
	 */
	openConcurrent?(): ClickHouseExecutor

	close(): Promise<void>
}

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
	/** `''` when there is none. */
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
		// Only trimmed: whitespace inside SQL string literals must stay.
		defaultValue = row.default_expression.trim()
	}
	// A bare EPHEMERAL column reads back with a synthesized default.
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

/** A type that does not fit the structured form becomes a raw index, so pull and drift never rewrite it into another one. */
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

function splitArgs(args: string): number[] {
	const parts = args.split(',').map((part) => part.trim())
	if (parts.some((part) => !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(part))) return []
	return parts.map(Number)
}

/**
 * `add_minmax_index_for_*` settings create hidden indexes with a reserved name, which are not in the table's CREATE.
 * A user index of that name is, and is kept.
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
		// ObsessionDB keeps the parentheses chkit renders (`(s)`); stock ClickHouse stores `s`.
		expression: stripWrappingParens(expression),
		// A string when the server quotes 64-bit integers.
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

/** Some @clickhouse/client and Node versions give the failure only in the message, with no `.code`. */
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

/** Bun reports an address with no route as ECONNREFUSED, not ENETUNREACH. */
function connectAttempts(error: Error): string {
	if (!(error instanceof AggregateError)) return ''
	if (new Set(error.errors.map((attempt: NodeJS.ErrnoException) => attempt.code)).size < 2) return ''
	const attempts = error.errors.map((attempt: NodeJS.ErrnoException & { address?: string }) =>
		[attempt.address && `IPv${isIP(attempt.address)}`, attempt.code].filter(Boolean).join(' '),
	)
	return `: ${attempts.join(', ')}`
}

/** 194 (REQUIRED_PASSWORD) or 516 (AUTHENTICATION_FAILED). */
function isAuthError(error: Error): boolean {
	const code = String((error as { code?: unknown }).code ?? '')
	const type = String((error as { type?: unknown }).type ?? '')
	if (code === '194' || code === '516') return true
	if (type === 'REQUIRED_PASSWORD' || type === 'AUTHENTICATION_FAILED') return true
	return /authentication failed/i.test(error.message)
}

export function formatConnectionError(
	error: unknown,
	url: string,
	username?: string,
): string | undefined {
	if (!(error instanceof Error)) return undefined
	const shownUrl = urlWithoutCredentials(url)
	if (isAuthError(error)) {
		// The client signs in as the user in the URL, when it has one.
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

export function urlWithoutCredentials(url: string): string {
	return url.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#]*@/i, '$1')
}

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
	// ClickHouse reports a rejected login of a view's source with the same codes.
	if (message !== undefined) throw new Error(message, error instanceof Error && isAuthError(error) ? { cause: error } : undefined)
	throw error
}

/** The connect was refused or the host name did not resolve, so the server never saw the query. */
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

/** Only ECONNREFUSED or a failed host lookup proves this: a reset, a timeout or a response may follow a request the server read. */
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

/** ClickHouse can send progress headers with HTTP 200 and then fail; @clickhouse/client does not raise that error. */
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

// wait_end_of_query is an HTTP parameter, not a setting, so a readonly = 1 user can send it.
const DEFAULT_CLICKHOUSE_SETTINGS: ClickHouseSettings = {
	wait_end_of_query: 1,
}

// Progress headers keep a long query alive through proxies with an idle timeout.
// Node and Bun reject a response once its headers pass ~16 KB, which the default 100 ms interval reaches in about 10 s.
const PROGRESS_SETTINGS: ClickHouseSettings = {
	send_progress_in_http_headers: 1,
	http_headers_progress_interval_ms: '30000',
}

// Sent last: the server applies settings in order, and a settings profile among them would change these.
function withDurableInsertSettings(settings: ClickHouseSettings | undefined): ClickHouseSettings {
	const { async_insert, wait_for_async_insert, ...rest } = settings ?? {}
	return { ...rest, async_insert: async_insert ?? 0, wait_for_async_insert: wait_for_async_insert ?? 1 }
}

function writeSettings(settings: ClickHouseSettings | undefined): ClickHouseSettings {
	return withDurableInsertSettings({ ...PROGRESS_SETTINGS, ...settings })
}

// With default_format in the URL and wait_end_of_query=1, ClickHouse 24.3 can return an empty error body.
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

// ClickHouse rejects any query of a readonly = 1 user that carries a setting; readonly = 2 allows them.
async function canChangeSettings(client: ClickHouseClient): Promise<boolean> {
	const result = await readResult(client, {
		query: "SELECT getSetting('readonly') AS readonly",
		format: 'JSONEachRow',
	})
	const row: { readonly: string | number } = JSON.parse((await result.text()).trim())
	return Number(row.readonly) !== 1
}

// The client's own logger would print the raw server error to stderr.
const SILENT_CLIENT_LOG = { level: ClickHouseLogLevel.OFF }

// The client's timeout counts inactivity, and ClickHouse stays silent during a long INSERT. 0 disables it.
const NO_REQUEST_TIMEOUT = 0

// The client logs a warning, whatever the log level, for each credential the URL overrides.
function credentialOptions(config: ClickHouseConfig): { username?: string; password?: string } {
	const url = URL.canParse(config.url) ? new URL(config.url) : undefined
	return {
		...(url?.username ? {} : { username: config.username }),
		...(url?.password ? {} : { password: config.password }),
	}
}

/** Without keep-alive, every query connects within one shared deadline, so the runtime's limit per address is kept. */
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

/** ClickHouse allows one in-flight query per session, so callers must serialize their requests. */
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
	const admissions = new Map<string, SubmitAdmission>()
	let admissionClient: ClickHouseClient | undefined
	let sendQueue: ReturnType<typeof createSendQueue> | undefined
	const admittedIds = new Set<string>()
	let compressedClient: ClickHouseClient | undefined
	let controlClient: ClickHouseClient | undefined

	// A failed lookup is not cached: the database may not exist yet.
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
					// The insert settings go with each command: as client defaults they would come before a settings profile.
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
			// No driver pool: a pinned socket cannot collect KILL receipts from other replicas.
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
				// The client's JSONEachRow decoder drops a final row without a trailing newline.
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
				// exec, not query: the client's JSONEachRow stream() drops a final row without a trailing newline.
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
			// A query_id in the settings would put a second one on the URL, and queryStatus() could miss the query.
			const { query_id: _ignored, ...clickhouseSettings } = settings ?? {}
			let target = fireAndForgetClient
			const recorded = admission ? recordingAdmission(admission) : undefined
			let releaseSlot: (() => void) | undefined
			// A second submit of the same id would share the first one's record.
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
				// Waits here, not in the agent, so a stop refuses a waiting submit before it reaches the agent.
				try {
					releaseSlot = await acquireSendSlot(sendQueue, admission.signal)
				} catch (error) {
					admittedIds.delete(id)
					throw error
				}
				admissions.set(id, recorded.admission)
			}
			try {
				// The signal may have aborted since the slot was granted.
				if (admission?.signal?.aborted) throw sendNotAdmittedError()
				await target.command({
					query: sql,
					query_id: id,
					// An asynchronous INSERT would finish while its rows are still buffered.
					clickhouse_settings: withDurableInsertSettings(clickhouseSettings),
					...(submitOptions?.signal ? { abort_signal: submitOptions.signal } : {}),
				})
			} catch (error) {
				// A refused request was never written, whatever the driver says.
				if (recorded?.refused() || isSendNotAdmitted(error)) throw sendNotAdmittedError()
				// The client sends each request once, so a failure before its first byte proves the query was never sent.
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
			// resolveConfig validates `config.cluster`, so it is safe to interpolate.
			if (config.cluster) {
				return `clusterAllReplicas('${config.cluster}', system.${table})`
			}
			return `system.${table}`
		},
		canChangeSettings: settingsChangeableOnce,
		openConcurrent: () => createStatelessClickHouseExecutor(config),
		async queryStatus(queryId: string, options?: QueryStatusOptions): Promise<QueryStatus> {
			// A multi-replica ObsessionDB service runs the query on one replica only.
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
				// event_date prunes partitions; the day of slack covers a session time zone other than the server's.
				// toDate32, because a Date before 1970 wraps around.
				const types = options?.includeBeforeStart
					? "'QueryFinish', 'ExceptionWhileProcessing', 'ExceptionBeforeStart'"
					: "'QueryFinish', 'ExceptionWhileProcessing'"
				const queryLogFrom = from('query_log')
				// Every entry is read: a rejected duplicate delivery must not hide the QueryFinish of the attempt that ran.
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
	// Session-bound: do not issue concurrent queries through it.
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

function isNonEmpty<T>(values: T[] | undefined): values is [T, ...T[]] {
	return values !== undefined && values.length > 0
}
