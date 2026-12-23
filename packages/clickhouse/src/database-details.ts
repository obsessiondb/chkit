import type { ClickHouseExecutor } from './index.js'
import { stringLiteral } from './replicas.js'

export async function listDatabaseEngines(
  db: Pick<ClickHouseExecutor, 'query'>,
  names: string[]
): Promise<Map<string, string>> {
  if (!names.length) return new Map()
  const rows = await db.query<{ name: string; engine: string }>(
    // HDFS reports S3 in engine. Keep the full engine expression on the server.
    `SELECT name, if(engine = 'S3' AND startsWith(engine_full, 'HDFS('), 'HDFS', engine) AS engine
     FROM system.databases WHERE name IN (${names.map(stringLiteral).join(', ')})`
  )
  return new Map(rows.map(({ name, engine }) => [name, engine]))
}
