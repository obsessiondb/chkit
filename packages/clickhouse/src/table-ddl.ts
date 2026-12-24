import { isUtf8 } from 'node:buffer'
import { tokenizeSQL } from '@chkit/core'

// ClickHouse prints literal bytes in CREATE. Keep one character per byte for
// the lexer so its offsets still address the original bytes.
export function decodeTableDDL(hex: string, table: string): string {
  const bytes = Buffer.from(hex, 'hex')
  let sql = ''
  let start = 0
  for (const token of tokenizeSQL(bytes.toString('latin1'))) {
    if (isUtf8(bytes.subarray(token.start, token.end))) continue
    if (token.kind !== 'string' || !token.terminated || !token.text.startsWith("'")) {
      throw new Error(`Cannot read CREATE TABLE ${table}: invalid UTF-8 outside a single-quoted literal`)
    }
    for (let i = token.start; i < token.end; i++) {
      const byte = bytes.readUInt8(i)
      if (byte < 0x80) continue
      const width = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4
      if (isUtf8(bytes.subarray(i, i + width))) {
        i += width - 1
        continue
      }
      sql += `${bytes.toString('utf8', start, i)}\\x${hex.slice(i * 2, i * 2 + 2)}`
      start = i + 1
    }
  }
  return sql + bytes.toString('utf8', start)
}
