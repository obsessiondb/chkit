import { expect, test } from 'bun:test'
import { type Change, type PreviewOptions, changePlan, previewSql } from '../ui/objects.js'

const connection = { database: 'db', endpoint: new URL('http://127.0.0.1:8123'), user: 'default', password: '' }
const options: PreviewOptions = {
  column: '',
  comparison: 'contains',
  value: '',
  sort: '',
  descending: false,
  offset: 0,
}
const field = {
  name: 'id',
  type: 'UInt64',
  order: true,
  primary: true,
  partition: false,
  nullable: false,
  comment: '',
  defaultValue: '',
}
const change: Change = {
  action: 'create',
  table: 'order',
  tableComment: '',
  newName: '',
  engine: 'MergeTree',
  columns: [field],
}

test('probe fetches one extra row while the editor receives the displayed range', () => {
  const page = { ...options, offset: 50, sort: 'field name', descending: true }
  expect(previewSql(connection, 'table', page, true)).toBe(
    'SELECT * FROM `db`.`table`\nORDER BY `field name` DESC\nLIMIT 51 OFFSET 50'
  )
  expect(previewSql(connection, 'table', page)).toEndWith('LIMIT 50 OFFSET 50')
})

test('filters quote identifiers and string literals without letting the value extend the predicate', () => {
  const filter = { ...options, column: 'x`y', comparison: 'equals', value: "John's\\path" }
  expect(previewSql(connection, 'odd`name', filter)).toBe(
    "SELECT * FROM `db`.`odd\\`name`\nWHERE toString(`x\\`y`) = 'John\\'s\\\\path'\nLIMIT 50"
  )
  expect(previewSql(connection, 'tbl', { ...filter, comparison: 'empty' })).toContain('IS NULL')
  expect(() => previewSql(connection, 'tbl', { ...filter, comparison: 'gt', value: '1 OR 1' })).toThrow('number')
  expect(() => previewSql(connection, 'tbl', { ...filter, comparison: 'or true' })).toThrow('operator')
})

test('create supports keys, partitions, nullable columns, default literals and comments', () => {
  const plan = changePlan('db', {
    ...change,
    tableComment: "James's events",
    columns: [
      { ...field, partition: true },
      {
        ...field,
        name: 'kind',
        type: 'String',
        order: false,
        primary: false,
        nullable: true,
        defaultValue: "user's",
        comment: 'event',
      },
    ],
  })
  expect(plan.sql).toBe(
    [
      'CREATE TABLE `db`.`order` (',
      '  `id` UInt64,',
      "  `kind` Nullable(String) DEFAULT 'user\\'s' COMMENT 'event'",
      ')',
      'ENGINE = MergeTree',
      'PARTITION BY (`id`)',
      'PRIMARY KEY (`id`)',
      'ORDER BY (`id`)',
      "COMMENT 'James\\'s events'",
    ].join('\n')
  )
  expect(changePlan('db', { ...change, engine: 'Memory' }).sql).toEndWith('ENGINE = Memory')
  expect(changePlan('db', { ...change, action: 'database' }).sql).toBe('CREATE DATABASE `order`')
})

test('structured changes reject missing, duplicate, invalid or ambiguous fields', () => {
  expect(() => changePlan('db', { ...change, columns: [] })).toThrow('column')
  expect(() => changePlan('db', { ...change, columns: [field, field] })).toThrow('unique')
  expect(() => changePlan('db', { ...change, columns: [{ ...field, order: false }] })).toThrow('Primary')
  expect(() => changePlan('db', { ...change, table: 'foo\u202Ebar' })).toThrow('control')
  expect(() => changePlan('db', { ...change, engine: 'Memory; DROP DATABASE db' })).toThrow('engine')
  expect(() =>
    changePlan('db', { ...change, action: 'add', columns: [{ ...field, type: 'String, DROP COLUMN id' }] })
  ).toThrow('type')
})

test('only explicit edits can affect existing columns and risky actions require confirmation of the original target', () => {
  expect(changePlan('db', { ...change, action: 'add' })).toEqual({
    sql: 'ALTER TABLE `db`.`order` ADD COLUMN `id` UInt64',
  })
  expect(changePlan('db', { ...change, action: 'rename', newName: 'user id' })).toEqual({
    sql: 'ALTER TABLE `db`.`order` RENAME COLUMN `id` TO `user id`',
    confirm: 'db.order.id',
  })
  expect(changePlan('db', { ...change, action: 'modify' })).toEqual({
    sql: 'ALTER TABLE `db`.`order` MODIFY COLUMN `id` UInt64',
    confirm: 'db.order.id',
  })
  expect(changePlan('db', { ...change, action: 'drop-column' })).toEqual({
    sql: 'ALTER TABLE `db`.`order` DROP COLUMN `id`',
    confirm: 'db.order.id',
  })
  expect(changePlan('db', { ...change, action: 'drop-table' })).toEqual({
    sql: 'DROP TABLE `db`.`order`',
    confirm: 'db.order',
  })
})
