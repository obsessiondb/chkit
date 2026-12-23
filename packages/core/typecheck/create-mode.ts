import { database, dictionary, materializedView, table, view } from '../src/index.js'

const app = database({ name: 'app' })
// @ts-expect-error Creation policy belongs to objects inside a database.
database({ name: 'app', createMode: 'strict' })
const target = { database: app, name: 'events' }
const load = { ...target, createMode: 'strict', engine: 'MergeTree', as: 'SELECT 1 AS id' } as const
table({ ...load, orderBy: ['id'], columns: 'infer' })
table({ ...load, database: 'app', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt8' }] })
const query = { ...target, as: 'SELECT 1' }
view({ ...query, createMode: 'orReplace' })
// @ts-expect-error Only ordinary views accept orReplace.
table({ ...target, columns: [], engine: 'Memory', createMode: 'orReplace' })
// @ts-expect-error A materialized view may store data.
materializedView({ ...query, to: target, createMode: 'orReplace' })
// @ts-expect-error Dictionary creation cannot replace another object.
dictionary({ ...target, attributes: [], primaryKey: [], source: '', lifetime: '', layout: '', createMode: 'orReplace' })
// @ts-expect-error Unknown mode.
view({ ...query, createMode: 'replace' })
