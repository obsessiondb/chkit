import { describe, expect, test } from 'bun:test'

import { groupTypeChanges, materializedView, type MigrationOperation, planDiff, table } from './index'
import { columnOf, otherReaders, typeChanges } from '../../../test/fixtures/type-change-defaults'

const definition = (columns: string[], extra = {}) =>
  table({ database: 'app', name: 't', columns: ['id UInt64', ...columns].map(columnOf), engine: 'MergeTree()', primaryKey: ['id'], orderBy: ['id'], ...extra })

describe('planDiff merges a type change with the changed expressions that read it (#927)', () => {
  test.each(typeChanges)('$label', ({ before, after, plan }) => {
    expect(planDiff([definition(before)], [definition(after)]).operations.map((op) => op.sql)).toEqual(
      plan.map((commands) => `ALTER TABLE app.t ${commands};`)
    )
  })

  test.each(otherReaders)('plans the same with an expression outside the columns: $label', ({ table: extra, view }) => {
    const change = typeChanges.find(({ label }) => label === 'columns read by a third expression')
    if (change === undefined) throw new Error('missing fixture case')
    const views = view === undefined ? [] : [materializedView({ database: 'app', name: 'v', to: { database: 'app', name: 'out' }, as: view.replace('TABLE', 'app.t') })]
    expect(planDiff([definition(change.before, extra), ...views], [definition(change.after, extra), ...views]).operations.map((op) => op.sql)).toEqual(
      change.plan.map((commands) => `ALTER TABLE app.t ${commands};`)
    )
  })

  test('keeps the statements around an ADD that extends the sorting key', () => {
    const next = definition(['a UInt64', 'k UInt64', 'x UInt64 DEFAULT a + 1'], { orderBy: ['id', 'k'] })
    expect(planDiff([definition(['a String', 'x UInt64 DEFAULT length(a)'])], [next]).operations.map((op) => op.sql)).toEqual([
      'ALTER TABLE app.t MODIFY COLUMN `a` UInt64;',
      'ALTER TABLE app.t ADD COLUMN IF NOT EXISTS `k` UInt64, MODIFY ORDER BY (`id`, `k`);',
      'ALTER TABLE app.t MODIFY COLUMN `x` UInt64 DEFAULT a + 1;',
    ])
  })

  test('keeps the statements of a table with a renamed column', () => {
    const definitions = { previous: [definition(['a String', 'x UInt64 DEFAULT length(a)'])], next: [definition(['a UInt64', 'x UInt64 DEFAULT a + 1'])] }
    const { operations } = planDiff(definitions.previous, definitions.next, { deferTypeChangeGroups: true })
    const rename: MigrationOperation = { type: 'alter_table_rename_column', key: 'table:app.t:column_rename:p:q', risk: 'caution', sql: 'ALTER TABLE app.t RENAME COLUMN IF EXISTS `p` TO `q`;' }
    expect(groupTypeChanges(operations, definitions)).toEqual(planDiff(definitions.previous, definitions.next).operations)
    expect(groupTypeChanges([rename, ...operations], definitions)).toEqual([rename, ...operations])
  })
})
