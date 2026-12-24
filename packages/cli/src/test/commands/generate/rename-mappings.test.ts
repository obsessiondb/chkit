import { describe, expect, test } from 'bun:test'

import { dictionary, table } from '@chkit/core'
import {
  assertCliDictionaryMappingsResolvable,
  assertCliTableMappingsResolvable,
  parseRenameColumnMappings,
  parseRenameDictionaryMappings,
  parseRenameTableMappings,
} from '../../../commands/generate/rename-mappings.js'

describe('rename mappings', () => {
  test('trim JavaScript whitespace', () => {
    // chkit-py's test_name_trim.py asserts the same (#580).
    expect(parseRenameTableMappings(['﻿db.old\x85 = db﻿.﻿new'])).toEqual([
      { oldDatabase: 'db', oldName: 'old\x85', newDatabase: 'db', newName: 'new', source: 'cli' },
    ])
    expect(parseRenameDictionaryMappings(['db.﻿old=db.new\x85'])).toEqual([
      { oldDatabase: 'db', oldName: 'old', newDatabase: 'db', newName: 'new\x85', source: 'cli' },
    ])
    expect(parseRenameColumnMappings(['﻿db.t.﻿old\x85=﻿new'])).toEqual([
      { database: 'db', table: 't', from: 'old\x85', to: 'new', source: 'cli' },
    ])
  })

  test.each(['table', 'dictionary'])('preserves --rename-%s diagnostics for invalid or missing endpoints', kind => {
    const parse = kind === 'table' ? parseRenameTableMappings : parseRenameDictionaryMappings
    const check = kind === 'table' ? assertCliTableMappingsResolvable : assertCliDictionaryMappingsResolvable
    const example = kind === 'table' ? 'old_db.old_table=new_db.new_table' : 'old_db.old_dict=new_db.new_dict'
    expect(() => parse(['invalid'])).toThrow(new Error(`Invalid --rename-${kind} mapping "invalid". Expected format: ${example}`))
    const mapping = parse(['app.old=archive.new'])
    const columns = [{ name: 'id', type: 'UInt64' }]
    const object = (database: string, name: string) => kind === 'table'
      ? table({ database, name, columns, engine: 'Memory' })
      : dictionary({ database, name, attributes: columns, primaryKey: ['id'], source: 'NULL()', layout: 'HASHED()', lifetime: '0' })
    const previous = [object('app', 'old')]
    const next = [object('archive', 'new')]
    const prefix = `--rename-${kind} mapping "app.old=archive.new" is invalid: `
    const source = `source ${kind} is missing from previous snapshot`
    const target = `target ${kind} is missing from current schema`
    expect(() => check(mapping, [], next)).toThrow(new Error(`${prefix}${source}.`))
    expect(() => check(mapping, previous, [])).toThrow(new Error(`${prefix}${target}.`))
    expect(() => check(mapping, [], [])).toThrow(new Error(`${prefix}${source} and ${target}.`))
    expect(() => check(mapping, previous, next)).not.toThrow()
  })
})
