import { expect, test } from 'bun:test'

import { materializedView, planDiff, toCreateSQL, validateDefinitions, view } from './index.js'

const ordinary = view({ database: 'app', name: 'ordinary', as: 'SELECT x FROM app.raw' })
const feed = materializedView({
  database: 'app', name: 'feed', as: ordinary.as, to: { database: 'app', name: 'target' },
})

test('renders safe named definers and rejects INVOKER for a materialized view', () => {
  expect(toCreateSQL({ ...ordinary, sqlSecurity: 'INVOKER' })).toContain(' SQL SECURITY INVOKER AS')
  expect(toCreateSQL({ ...ordinary, sqlSecurity: 'NONE', definer: 'service account' }))
    .toContain(' DEFINER = `service account` SQL SECURITY NONE AS')
  expect(toCreateSQL({ ...feed, sqlSecurity: 'DEFINER', definer: 'CURRENT_USER', comment: 'feed' }))
    .toContain(" TO app.target DEFINER = CURRENT_USER SQL SECURITY DEFINER COMMENT 'feed' AS")
  expect(validateDefinitions([{ ...feed, sqlSecurity: 'INVOKER' }])).toMatchObject([
    { code: 'invalid_view_security' },
  ])
  expect(validateDefinitions([{ ...ordinary, definer: '' }])).toMatchObject([
    { code: 'invalid_view_security' },
  ])
})

test('plans security-only changes and treats equivalent explicit security spellings alike', () => {
  expect(planDiff([ordinary], [{ ...ordinary, sqlSecurity: 'DEFINER' }]).operations.map((op) => op.type))
    .toEqual(['drop_view', 'create_view'])
  expect(planDiff([{ ...feed, definer: 'CURRENT_USER' }], [{ ...feed, sqlSecurity: 'DEFINER' }]).operations)
    .toEqual([])
  expect(planDiff([{ ...feed, definer: 'service_a' }], [{ ...feed, definer: 'service_b' }]).operations.map((op) => op.type))
    .toEqual(['drop_materialized_view', 'create_materialized_view'])
})
