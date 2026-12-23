import { database, materializedView, rawTable, sql, table, view } from '../src/index.js'

const db = database({ name: 'app' })
const target = { database: db, name: 'events' }
export const queue: string = table({ ...target, columns: [], engine: 'Kafka' }).database
export const raw: string = rawTable(target).database
export const events: string = table({ ...target, columns: [], engine: 'MergeTree', orderBy: [] }).database
export const destination: string = materializedView({ ...target, to: target, as: sql`SELECT 1` }).to.database
// @ts-expect-error only database definitions can replace names
view({ database: rawTable(target), name: 'recent', as: 'SELECT 1' })
// @ts-expect-error database names are required
database({})
export const inferred: string = table({
  ...target, engine: 'MergeTree', columns: 'infer', as: sql`SELECT 1 AS id`, orderBy: ['id'], sampleBy: sql`id`,
}).database
