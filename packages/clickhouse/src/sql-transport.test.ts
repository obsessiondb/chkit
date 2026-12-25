import { expect, test } from 'bun:test'
import { decodeSQL } from './sql-transport.js'

test('rejects invalid bytes in a quoted name or incomplete literal', () => {
  for (const sql of ['`\xff`', "'\xff"]) {
    const hex = Buffer.from(sql, 'latin1').toString('hex')
    expect(() => decodeSQL([0, hex], 'CREATE TABLE db.events')).toThrow('CREATE TABLE db.events: invalid UTF-8')
  }
})
