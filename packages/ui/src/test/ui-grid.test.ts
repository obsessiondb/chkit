import { expect, test } from 'bun:test'
import { decodeResult, valueText } from '../client.js'
import { canRerun, checkBinary, compareValues, fittedWidths, receivedText } from '../grid.js'

test('CSV quotes headers, separators and newlines, and guards formula-like cells', () => {
  const result = {
    meta: [{ name: '=h' }, { name: 'b,c' }],
    data: [
      ['  +1', 'a "quote"\nand a newline'],
      [null, '\t@sum(1)'],
    ],
    rows: 2,
  }
  expect(receivedText(result, 'CSV')).toEqual(
    `"'=h","b,c"\r\n"'  +1","a ""quote""\nand a newline"\r\n\\N,"'\t@sum(1)"`
  )
  expect(receivedText(result, 'TSV')).toEqual(`'=h\tb,c\n'  +1\ta "quote"\\nand a newline\n\\N\t'\\t@sum(1)`)
})

test('all local formats distinguish SQL NULL, empty text, literal null markers and exact digits', () => {
  const result = {
    meta: [
      { name: 'row.id', type: 'UInt64' },
      { name: 'amount', type: 'Nullable(Decimal(38, 18))' },
      { name: 'note', type: 'Nullable(String)' },
    ],
    data: [
      ['9007199254740993', '-1.234567890123456789', null],
      ['9007199254740992', null, ''],
      ['2', '0', '\\N'],
      ['1', '1', 'ᴺᵁᴸᴸ'],
    ],
    rows: 4,
    totals: ['9007199254740993', '0', null],
  }
  const received = decodeResult(JSON.stringify(result), false)
  expect(JSON.parse(receivedText(received, 'JSON'))).toEqual(result)
  expect(receivedText(received, 'JSONEachRow').split('\n').map((line) => JSON.parse(line))).toEqual([
    { 'row.id': '9007199254740993', amount: '-1.234567890123456789', note: null },
    { 'row.id': '9007199254740992', amount: null, note: '' },
    { 'row.id': '2', amount: '0', note: '\\N' },
    { 'row.id': '1', amount: '1', note: 'ᴺᵁᴸᴸ' },
  ])
  expect(receivedText(received, 'TSV').split('\n')).toEqual([
    'row.id\tamount\tnote',
    '9007199254740993\t-1.234567890123456789\t\\N',
    '9007199254740992\t\\N\t',
    '2\t0\t\\\\N',
    '1\t1\tᴺᵁᴸᴸ',
  ])
  expect(receivedText(received, 'CSV').split('\r\n')).toEqual([
    '"row.id","amount","note"',
    '"9007199254740993","-1.234567890123456789",\\N',
    '"9007199254740992",\\N,""',
    '"2","0","\\N"',
    '"1","1","ᴺᵁᴸᴸ"',
  ])
})

test('numeric metadata alone does not bypass formula guards and structured values stay readable', () => {
  const result = {
    meta: [{ name: '-1', type: 'Int64' }, { name: 'map', type: 'Map(String, UInt8)' }],
    data: [['-1+2', { hello: 1 }]],
    rows: 1,
  }
  expect(receivedText(result, 'TSV')).toBe(`'-1\tmap\n'-1+2\t{"hello":1}`)
  expect(valueText([1, 2])).toBe('[1,2]')
  expect(valueText({ toString: true })).toBe('{"toString":true}')
})

test('JSONEachRow preserves names literally, including dots and object keys, and rejects duplicate names', () => {
  const data = [
    ['7', null],
    ['8', 'text'],
  ]
  const result = { meta: [{ name: '__proto__' }, { name: 'a.b' }], data, rows: 2 }
  expect(receivedText(result, 'JSONEachRow')).toBe('{"__proto__":"7","a.b":null}\n{"__proto__":"8","a.b":"text"}')
  const duplicate = { ...result, meta: [{ name: 'a' }, { name: 'a' }] }
  expect(() => receivedText(duplicate, 'JSONEachRow')).toThrow('unique column names')
  expect(JSON.parse(receivedText(duplicate, 'JSON'))).toEqual(duplicate)
})

test('local export limits count repeated names, UTF-8 bytes and line endings', () => {
  const result = { meta: [{ name: 'ß' }], data: [[''], ['']], rows: 2 }
  for (const format of ['CSV', 'TSV', 'JSON', 'JSONEachRow'] as const) {
    const file = receivedText(result, format)
    const length = new TextEncoder().encode(file).length
    expect(receivedText(result, format, length)).toEqual(file)
    expect(() => receivedText(result, format, length - 1)).toThrow('Export exceeds')
  }
})

test('binary export requires a single eligible read query, without explicit output or settings', () => {
  for (const statement of [' select 1; ', 'WITH 2 AS x SELECT x', 'SELECT * FROM system.tables']) {
    expect(canRerun(statement)).toBe(true)
  }
  for (const statement of [
    '',
    'INSERT INTO logs SELECT 1',
    'WITH 1 AS x INSERT INTO t SELECT x',
    'SELECT 1; SELECT 2',
    'SELECT 1 FORMAT TSV',
    'SELECT 1 SETTINGS max_result_rows=0',
    "SELECT 1 INTO OUTFILE 'x'",
    'KILL QUERY WHERE 1',
    'SELECT 1; --\nDROP TABLE events',
  ])
    expect(canRerun(statement)).toBe(false)
})

test('binary export refuses error pages, format mismatches and missing Parquet footer', () => {
  const encoder = new TextEncoder()
  const avro = encoder.encode(`Obj\x01${'x'.repeat(32)}`)
  const parquet = encoder.encode(`PAR1${'x'.repeat(32)}PAR1`)
  checkBinary(avro, 'Avro')
  checkBinary(parquet, 'Parquet')
  expect(() => checkBinary(encoder.encode('Invalid format'), 'Avro')).toThrow('No file')
  expect(() => checkBinary(avro, 'Parquet')).toThrow('No file')
  expect(() => checkBinary(parquet.slice(0, -4), 'Parquet')).toThrow('No file')
})

test('grid compares nullable numbers without losing precision, and keeps string ordering for strings', () => {
  expect(compareValues('2', '10', 'String')).toBeGreaterThan(0)
  expect(compareValues('2', '10', 'UInt64')).toBeLessThan(0)
  expect(compareValues(null, '0', 'Nullable(Int64)')).toBeGreaterThan(0)
  expect(compareValues('18446744073709551614', '18446744073709551615', 'Nullable(UInt64)')).toBeLessThan(0)
  expect(compareValues('-23.99999999999999999999', '-23.99999999999999999998', 'Decimal(32,20)')).toBeLessThan(0)
  expect(compareValues('0.00', '0', 'Decimal(8,2)')).toBe(0)
  expect(compareValues('1e10', '1e8', 'Float64')).toBeGreaterThan(0)
})

test('auto widths preserve narrow columns, share remaining space and scroll when constrained', () => {
  const result = {
    meta: [{ name: 'id' }, { name: 'body' }, { name: 'log' }],
    data: [['1', 'a'.repeat(200), 'b'.repeat(300)]],
    rows: 1,
  }
  expect(fittedWidths(result, 1272)).toEqual([72, 600, 600])
  expect(fittedWidths(result, 420)).toEqual([72, 400, 400])
  expect(fittedWidths(result, 0)).toEqual([72, 400, 400])
})
