import { dictionary, materializedView, table, view } from '../src/index.js'

const target = { database: 'app', name: 'events' }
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
