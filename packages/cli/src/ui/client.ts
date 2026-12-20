/// <reference lib="dom" />
import { Effect } from 'effect'

export interface Connection {
  endpoint: URL
  database: string
  user: string
  password: string
}

export interface Result {
  meta: { name: string; type?: string }[]
  data: unknown[][]
  rows: number
  statistics?: { elapsed: number; rows_read: number; bytes_read: number }
}

export function endpointUrl(value: string) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
  ) {
    throw new Error('Use HTTPS or local HTTP, without credentials or URL parameters.')
  }
  return url
}

export function quoteIdentifier(value: string) {
  return `\`${value.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``
}

const limits = {
  max_result_rows: '5000',
  max_result_bytes: '4194304',
  result_overflow_mode: 'throw',
  max_execution_time: '30',
  wait_end_of_query: '1',
}

function send(c: Connection, sql: string, options: Record<string, string>) {
  return Effect.tryPromise({
    try: async (signal) => {
      const url = new URL(c.endpoint)
      for (const [key, value] of Object.entries({ database: c.database, ...options }))
        url.searchParams.set(key, value)
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal,
        cache: 'no-store',
        headers: { 'X-ClickHouse-User': c.user, 'X-ClickHouse-Key': c.password },
        body: sql,
      })
      const stream = response.body?.getReader()
      if (!stream) throw new Error('Empty ClickHouse response')
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const chunk = await stream.read()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > 8 * 1024 * 1024) {
            await stream.cancel()
            throw new Error('Result exceeds the 8 MiB browser limit. Narrow the query.')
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
        throw new Error(message || `ClickHouse HTTP ${response.status}`)
      }
      return bytes
    },
    catch: (cause) =>
      cause instanceof TypeError
        ? 'Could not reach ClickHouse. Check the endpoint, TLS, and localhost CORS settings. A submitted query may still be running.'
        : cause instanceof Error
        ? cause.message
        : String(cause),
  }).pipe(
    Effect.timeoutOrElse({
      duration: '40 seconds',
      orElse: () => Effect.fail('Request timed out. Check the server before retrying.'),
    })
  )
}

export function request(c: Connection, sql: string, options: Record<string, string> = {}) {
  return send(c, sql, options).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)))
}

export function decodeResult(body: string, allowEmpty: boolean): Result {
  if (!body.trim() && allowEmpty) return { meta: [], data: [], rows: 0 }
  const result: Result & { exception?: unknown } = JSON.parse(body)
  if (
    result.exception ||
    !Array.isArray(result.meta) ||
    !result.meta.every((col) => typeof col?.name === 'string') ||
    !Array.isArray(result.data) ||
    result.rows !== result.data.length ||
    !result.data.every((row) => Array.isArray(row) && row.length === result.meta.length)
  ) {
    throw new Error('Invalid JSONCompactStrings response')
  }
  if (result.data.length > 5000) throw new RangeError('Limit for result exceeded')
  return result
}

export function query(c: Connection, sql: string, id?: string, options: Record<string, string> = {}) {
  return request(c, sql, {
    default_format: 'JSONCompactStrings',
    ...limits,
    ...options,
    ...(id ? { query_id: id } : {}),
  }).pipe(
    Effect.flatMap((body) =>
      Effect.try({
        try: () => decodeResult(body, !!id),
        catch: (cause) =>
          cause instanceof RangeError
            ? cause.message
            : 'Unexpected result format. Use the default JSONCompactStrings format.',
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
  if (format !== 'Parquet' && format !== 'Avro') return Effect.fail('Unsupported export format.')
  return send(c, sql, { ...limits, ...settings, query_id: id, default_format: format, readonly: '1' })
}
