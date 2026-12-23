import { expect, test } from 'bun:test'
import { foldWithAliases } from './with-alias.js'

test('membership uses the local scalar binding and restores the outer one', () => {
  const sql = 'WITH array(1) AS a SELECT (WITH array(2) AS a SELECT notIn(x, array(2) AS a)), in(y, array(1) AS a)'
  expect(foldWithAliases(sql)).toBe('WITH array(1) AS a SELECT (WITH array(2) AS a SELECT notIn(x, a)), in(y, a)')
})

test('unproven expansions stay distinct', () => {
  for (const sql of [
    'WITH array(1) AS a, array(2) AS a SELECT in(x, array(1) AS a)',
    'WITH array(1) AS a SELECT (WITH array(2) AS a SELECT in(x, array(1) AS a))',
    'WITH array(1) AS a SELECT in(x, array(2) AS a)',
    'WITH array(1) AS a SELECT in(x, array(1) AS b)',
    'WITH array(1) AS a SELECT other(x, array(1) AS a)',
    'WITH array(1) AS a SELECT arrayMap(a -> in(x, array(1) AS a), xs)',
    'WITH array(1) AS a SELECT x UNION ALL SELECT in(x, array(1) AS a)',
    'WITH a AS (SELECT 1) SELECT in(x, (SELECT 1) AS a)',
  ]) expect(foldWithAliases(sql)).toBe(sql)
})
