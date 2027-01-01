import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { extractMigrationOperationSummaries } from '../../runtime/safety-markers.js'
import {
  databaseKeyFromOperationKey,
  tableKeyFromOperationKey,
} from '../../runtime/table-scope.js'

export interface ScopeFilterResult {
  inScope: string[]
  undetermined: string[]
}

export async function filterPendingByScope(
  migrationsDir: string,
  pending: string[],
  selectedTables: ReadonlySet<string>,
): Promise<ScopeFilterResult> {
  const selectedDatabases = new Set(
    [...selectedTables].map((table) => table.split('.')[0] ?? ''),
  )

  const inScope: string[] = []
  const undetermined: string[] = []
  for (const file of pending) {
    const sql = await readFile(join(migrationsDir, file), 'utf8')
    const operations = extractMigrationOperationSummaries(sql)

    // Without operation markers the tables are unknown. Skipping the file silently would let the user believe all pending work applied.
    if (operations.length === 0) {
      inScope.push(file)
      undetermined.push(file)
      continue
    }

    const matches = operations.some((operation) => {
      const tableKey = tableKeyFromOperationKey(operation.key)
      if (tableKey) return selectedTables.has(tableKey)

      const database = databaseKeyFromOperationKey(operation.key)
      if (database) return selectedDatabases.has(database)

      return false
    })

    if (matches) inScope.push(file)
  }

  return { inScope, undetermined }
}
