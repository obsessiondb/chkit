import { isUtf8 } from 'node:buffer'
import { tokenizeSQL } from '@chkit/core'

export type StoredSQL = [validUtf8: number, text: string]

export class SQLDecodingError extends Error {}

// ClickHouse prints literal bytes in SQL. Carry invalid UTF-8 through JSON as hex.
export function storedSQL(column:
  | 'create_table_query' | 'as_select' | 'primary_key' | 'sampling_key'
  | 'type' | 'default_expression' | 'compression_codec' | 'expr' | 'type_full'
  | 'f' | 'explain'): string {
  return `(isValidUTF8(${column}), if(isValidUTF8(${column}), ${column}, hex(${column})))`
}

export function decodeSQL([valid, text]: StoredSQL, source: string): string {
  if (valid) return text
  // One character per byte keeps the lexer's offsets in the original buffer.
  const bytes = Buffer.from(text, 'hex')
  let sql = ''
  let start = 0
  for (const token of tokenizeSQL(bytes.toString('latin1'))) {
    if (isUtf8(bytes.subarray(token.start, token.end))) continue
    if (token.kind !== 'string' || !token.terminated || !token.text.startsWith("'")) {
      throw new SQLDecodingError(`Cannot read ${source}: invalid UTF-8 outside a single-quoted literal`)
    }
    for (let i = token.start; i < token.end; i++) {
      const byte = bytes.readUInt8(i)
      if (byte < 0x80) continue
      const width = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4
      if (isUtf8(bytes.subarray(i, i + width))) {
        i += width - 1
        continue
      }
      sql += `${bytes.toString('utf8', start, i)}\\x${text.slice(i * 2, i * 2 + 2)}`
      start = i + 1
    }
  }
  return sql + bytes.toString('utf8', start)
}
