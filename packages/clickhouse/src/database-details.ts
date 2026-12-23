import type { ClickHouseExecutor } from './index.js'
import { stringLiteral } from './replicas.js'

export async function listDatabaseEngines(
  db: Pick<ClickHouseExecutor, 'query'>,
  names: string[]
): Promise<Map<string, string>> {
  if (!names.length) return new Map()
  const rows = await db.query<{ name: string; engine: string }>(
    `SELECT name, engine FROM system.databases WHERE name IN (${names.map(stringLiteral).join(', ')})`
  )
  return new Map(rows.map(({ name, engine }) => [name, engine]))
}
