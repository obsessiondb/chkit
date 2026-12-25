import { expect, test } from 'bun:test'
import { canonicalizeDefinition, materializedView, p, query, sql, toCreateSQL, view } from './index.js'

test('only fragments compose as SQL, including individually quoted name parts', () => {
  const name = sql`${sql.id('db')}.${sql.id('a.b\\`')}`
  const filter = sql`city = ${"Xi'an\\north"}`
  const body = sql`SELECT * FROM ${name} WHERE ${filter}`
  expect(body.sql).toBe("SELECT * FROM `db`.`a.b\\\\\\`` WHERE city = 'Xi\\'an\\\\north'")
  expect(sql`SELECT ${sql`now()`.sql}`.sql).toBe("SELECT 'now()'")
  expect(Object.isFrozen(body)).toBe(true)
  expect(() => sql`${{ ...body, sql: 'now()' }}`).toThrow()
})

test('scalar literals retain their SQL types and large integers stay exact', () => {
  expect(sql`SELECT ${null}, ${true}, ${false}, ${-2.5}, ${0}, ${-9223372036854775808n}, ${18446744073709551615n}`.sql)
    .toBe('SELECT NULL, true, false, -2.5, 0, -9223372036854775808, 18446744073709551615')
  for (const n of [NaN, Infinity, -Infinity, 2 ** 53, -(2n ** 63n) - 1n, 2n ** 64n]) {
    expect(() => sql`SELECT ${n}`).toThrow(RangeError)
  }
})

test('keeps control characters in hex for existing schema snapshots', () => {
  expect(sql`s = ${'a\tb'}`.sql).toBe("s = 'a\\x09b'")
  expect(sql`${'\n\r\f\0\b'}`.sql).toBe("'\\x0a\\x0d\\x0c\\x00\\x08'")
})

test('view factories lower fragments to strings before snapshotting', () => {
  const ref = { database: 'app', name: 'v' }
  const as = sql`SELECT /* internal */ ${'a  b\n'} AS label`
  const mv = materializedView({ ...ref, to: { ...ref, name: 'target' }, as })
  expect(view({ ...ref, as }).as).toBe(as.sql)
  expect(mv.as).toBe(as.sql)
  expect(toCreateSQL(canonicalizeDefinition(mv))).toContain("SELECT 'a\\x20\\x20b\\x0a' AS label")
  expect(view({ ...ref, as: "SELECT 'a  b'" }).as).toBe("SELECT 'a  b'")
})

test('rejects non-literals and invalid identifiers at runtime', () => {
  for (const value of [undefined, {}, [], new Date(), p.string('city'), query`SELECT 1`, '\ud800']) {
    // @ts-expect-error invalid inputs from JavaScript
    expect(() => sql`SELECT ${value}`).toThrow(TypeError)
  }
  for (const name of ['', 'a\0b', 'a\nb', '\udfff', null, 42]) {
    // @ts-expect-error invalid inputs from JavaScript
    expect(() => sql.id(name)).toThrow(TypeError)
  }
})

test('reports the one-based interpolation position without printing the SQL or values', () => {
  expect(() => sql`SELECT ${1} -${-1}`).toThrow('sql interpolation 2')
  expect(() => sql`SELECT ${'secret'}, 'prefix ${'private'}'`).toThrow(
    /^sql interpolation 2 is inside a quote, comment or token$/
  )
  expect(() => sql`SELECT ${true}, ${null}, ${NaN}`).toThrow('sql interpolation 3')
})

test('rejects interpolation in quotes, heredocs, nested comments and across token boundaries', () => {
  const x = "x'; --"
  for (const build of [
    () => sql`SELECT '${x}'`,
    () => sql`SELECT "${x}"`,
    () => sql`SELECT \`${sql.id('x')}\``,
    () => sql`SELECT ‘${x}’`,
    () => sql`SELECT ‘it's’, ${'one; two'}`,
    () => sql`SELECT “${x}”`,
    () => sql`SELECT $q$${x}$q$`,
    () => sql`SELECT --${x}\n 1`,
    () => sql`SELECT //${x}`,
    () => sql`SELECT # ${x}`,
    () => sql`SELECT #!${x}`,
    () => sql`SELECT /* /* */ ${x} */ 1`,
    () => sql`SELECT 1-${-1}`,
    () => sql`SELECT a${1}`,
    () => sql`SELECT x${'4142'}`,
    () => sql`SELECT ${sql`B`}'01'`,
    () => sql`SELECT --${sql`\n1`}`,
    () => sql`SELECT ${sql`1 -- note`} + 1`,
    () => sql`SELECT 1; SELECT 2`,
    () => sql`SELECT 'unfinished`,
    () => sql`/* only a comment */`,
  ]) expect(build).toThrow()
  expect(sql`SELECT '--', /* note */ ${x}`.sql).toBe("SELECT '--', /* note */ 'x\\'; --'")
})
