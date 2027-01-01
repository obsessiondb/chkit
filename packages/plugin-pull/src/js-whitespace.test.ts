import { describe, expect, test } from 'bun:test'
import { readViewHeader } from '@chkit/clickhouse'

// JS trim and \s skip \x1c-\x1f and \x85 (NEL) but take \ufeff (BOM).
const BOM = '\ufeff'
const NEL = '\x85'
const FS = '\x1c'

describe('whitespace outside names is JavaScript whitespace', () => {
  test('REFRESH separated by JavaScript whitespace', () => {
    const query = `CREATE MATERIALIZED VIEW db.mv REFRESH${BOM}EVERY${BOM}1${BOM}HOUR${NEL} TO db.t AS SELECT 1`
    expect(readViewHeader(query).refresh).toEqual({ every: '1 HOUR' })
  })
})
