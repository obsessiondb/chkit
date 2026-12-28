import { materializedView, p, query, sql, type SQLFragment, table, view } from '../src/index.js'

const ref = { database: 'app', name: 'events' }
export const filter: SQLFragment = sql`${sql.id('city')} = ${"Xi'an"}`
const body = sql`SELECT ${1.5}, ${2n}, ${true}, ${null} WHERE ${filter}`
export const select: string = view({ ...ref, as: body }).as
export const mv: string = materializedView({ ...ref, to: ref, as: body }).as
view({ ...ref, as: 'SELECT 1' })

// @ts-expect-error SQL-shaped objects are not trusted fragments
sql`${{ sql: 'now()' }}`
// @ts-expect-error undefined has no literal
sql`${undefined}`
// @ts-expect-error identifiers are strings
sql.id(1)
// @ts-expect-error runtime params belong to query
sql`${p.string('city')}`
// @ts-expect-error a runnable query is not a schema fragment
sql`${query`SELECT 1`}`
// @ts-expect-error query still accepts only its own interpolation types
query`SELECT ${filter}`

const key = sql`cityHash64(${sql.id('id')})`
const events = { ...ref, engine: 'MergeTree', columns: [{ name: 'id', type: 'UInt64' }], orderBy: [key.sql] }
export const sample: string | undefined = table({ ...events, sampleBy: key }).sampleBy
table({ ...events, sampleBy: key.sql })
// @ts-expect-error a runnable query is not a sampling expression
table({ ...events, sampleBy: query`SELECT 1` })
// @ts-expect-error only sql fragments carry the brand
table({ ...events, sampleBy: { sql: 'id' } })
const ttl = sql`${sql.id('ts')} + INTERVAL 1 DAY`
table({ ...events, columns: [{ name: 's', type: 'String', ttl }, { name: 'ts', type: 'DateTime', ttl: ttl.sql }] })
// @ts-expect-error a runnable query is not a TTL expression
table({ ...events, columns: [{ name: 's', type: 'String', ttl: query`SELECT 1` }] })

const destination = { ...ref, engine: 'MergeTree', orderBy: [] }
table({ ...destination, as: body, columns: 'infer' })
table({ ...events, as: sql`SELECT number AS id FROM numbers(2)`, columns: 'infer', sampleBy: key })
table({ ...destination, as: 'SELECT 1 AS id', columns: [{ name: 'id', type: 'UInt8' }] })
// @ts-expect-error Inference needs a SELECT.
table({ ...destination, columns: 'infer' })
// @ts-expect-error A query with runtime parameters cannot initialize a table.
table({ ...destination, columns: 'infer', as: query`SELECT 1` })
