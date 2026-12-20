/// <reference lib="dom" />
import { Context, Data, Effect, Schema } from 'effect'

export interface Connection {
  endpoint: URL
  database: string
  user: string
  password: string
}

const Row = Schema.mutable(Schema.Array(Schema.Json))
const CompactResult = Schema.Struct({
  meta: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.optional(Schema.String) })),
  data: Schema.mutable(Schema.Array(Row)),
  rows: Schema.Int,
  statistics: Schema.optional(
    Schema.Struct({ elapsed: Schema.Finite, rows_read: Schema.Finite, bytes_read: Schema.Finite })
  ),
})
export type Result = typeof CompactResult.Type
const isCompactResult = Schema.is(CompactResult)
const exactNumber = /^(?:(?:Nullable|LowCardinality)\()*(?:U?Int(?:64|128|256)|Decimal(?:32|64|128|256)?)\b/

export class WorkbenchRequestError extends Data.TaggedError('WorkbenchRequestError')<{
  reason:
    | 'Network'
    | 'Http'
    | 'Timeout'
    | 'ResponseLimit'
    | 'ResultLimit'
    | 'InvalidResult'
    | 'UnsupportedExport'
  message: string
}> {
  override toString() {
    return this.message
  }
}

export const BrowserTransport = Context.Reference<(url: URL, init: RequestInit) => Promise<Response>>(
  '@chkit/ui/BrowserTransport',
  { defaultValue: () => (url, init) => fetch(url, init) }
)

const limits = {
  max_result_rows: '5000',
  max_result_bytes: '4194304',
  result_overflow_mode: 'throw',
  max_execution_time: '30',
  wait_end_of_query: '1',
}

export function query(c: Connection, sql: string, id?: string, options: Record<string, string> = {}) {
  return request(c, sql, {
    ...limits,
    ...options,
    // JSONCompactStrings renders SQL NULL as a string that can also occur in real data.
    // Keep the compact array layout (including duplicate/dotted aliases) with real nulls.
    default_format: 'JSONCompact',
    output_format_json_quote_64bit_integers: '1',
    output_format_json_quote_decimals: '1',
    output_format_json_quote_denormals: '1',
    ...(id ? { query_id: id } : {}),
  }).pipe(
    Effect.flatMap((body) =>
      Effect.try({
        try: () => decodeResult(body, !!id),
        catch: (cause) => (cause instanceof WorkbenchRequestError ? cause : invalidResult()),
      })
    )
  )
}

export function exportQuery(
  c: Connection,
  sql: string,
  id: string,
  format: string,
  settings: Record<string, string>
) {
  if (format !== 'Parquet' && format !== 'Avro')
    return Effect.fail(
      new WorkbenchRequestError({ reason: 'UnsupportedExport', message: 'Unsupported export format.' })
    )
  return send(c, sql, { ...limits, ...settings, query_id: id, default_format: format, readonly: '1' })
}

export function request(c: Connection, sql: string, options: Record<string, string> = {}) {
  return send(c, sql, options).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)))
}

export function decodeResult(body: string, allowEmpty: boolean): Result {
  if (!body.trim() && allowEmpty) return { meta: [], data: [], rows: 0 }
  const result: unknown = JSON.parse(body)
  // Guard without projecting away extra response fields such as totals and extremes.
  if (!isCompactResult(result) || 'exception' in result || result.rows !== result.data.length)
    throw invalidResult()
  if (result.rows > 5000)
    throw new WorkbenchRequestError({ reason: 'ResultLimit', message: 'Limit for result exceeded' })
  if (result.meta.length > 1000)
    throw new WorkbenchRequestError({
      reason: 'ResultLimit',
      message: 'Result exceeds 1,000 columns. Select fewer columns.',
    })
  // An explicit SQL SETTINGS clause can override the wire format. Never report
  // rounded JavaScript numbers as exact values if the server omitted quotes.
  const exact = result.meta.map(({ type }) => exactNumber.test(type ?? ''))
  for (const row of result.data) {
    if (row.length !== result.meta.length) throw invalidResult()
    if (row.some((cell, i) => exact[i] && cell !== null && typeof cell !== 'string')) {
      throw new WorkbenchRequestError({
        reason: 'InvalidResult',
        message: 'Expected quoted wide integers and decimals. Remove conflicting output format settings.',
      })
    }
  }
  return result
}

export function valueText(value: unknown) {
  return value == null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

export function endpointUrl(value: string) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    )
  ) {
    throw new Error('Use HTTPS or local HTTP, without credentials or URL parameters.')
  }
  return url
}

export function quoteIdentifier(value: string) {
  return `\`${value.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``
}

function invalidResult() {
  return new WorkbenchRequestError({
    reason: 'InvalidResult',
    message: 'Unexpected result format. Use the default JSONCompact format.',
  })
}

function send(c: Connection, sql: string, options: Record<string, string>) {
  return Effect.gen(function* () {
    const transport = yield* BrowserTransport
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const url = new URL(c.endpoint)
        for (const [key, value] of Object.entries({ database: c.database, ...options }))
          url.searchParams.set(key, value)
        const response = await transport(url, {
          method: 'POST',
          credentials: 'omit',
          redirect: 'error',
          signal,
          cache: 'no-store',
          headers: { 'X-ClickHouse-User': c.user, 'X-ClickHouse-Key': c.password },
          body: sql,
        })
        return readResponse(response, c.password)
      },
      catch: (cause) =>
        cause instanceof WorkbenchRequestError
          ? cause
          : new WorkbenchRequestError({
              reason: 'Network',
              message:
                'Could not reach ClickHouse. Check the endpoint, TLS, and localhost CORS settings. A submitted query may still be running.',
            }),
    })
  }).pipe(
    Effect.timeoutOrElse({
      duration: '40 seconds',
      orElse: () =>
        Effect.fail(
          new WorkbenchRequestError({
            reason: 'Timeout',
            message: 'Request timed out. Check the server before retrying.',
          })
        ),
    })
  )
}

async function readResponse(response: Response, password: string) {
  const stream = response.body?.getReader()
  if (!stream) throw new WorkbenchRequestError({ reason: 'Http', message: 'Empty ClickHouse response' })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await stream.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 8 * 1024 * 1024) {
        await stream.cancel()
        throw new WorkbenchRequestError({
          reason: 'ResponseLimit',
          message: 'Result exceeds the 8 MiB browser limit. Narrow the query.',
        })
      }
      chunks.push(chunk.value)
    }
  } finally {
    stream.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (!response.ok || response.headers.has('X-ClickHouse-Exception-Code')) {
    const message = new TextDecoder().decode(bytes.subarray(0, 2048))
    throw new WorkbenchRequestError({
      reason: 'Http',
      message:
        (password ? message.replaceAll(password, '[redacted]') : message) ||
        `ClickHouse HTTP ${response.status}`,
    })
  }
  return bytes
}
