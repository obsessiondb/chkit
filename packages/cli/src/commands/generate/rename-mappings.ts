import type { SchemaDefinition } from '@chkit/core'
import type { TableScope } from '../../plugins.js'

export interface ObjectRenameMapping {
  oldDatabase: string
  oldName: string
  newDatabase: string
  newName: string
  source: 'cli' | 'schema'
}

export interface ActiveRename extends ObjectRenameMapping {
  kind: 'table' | 'dictionary'
  selected: boolean
}

export interface ColumnRenameMapping {
  database: string
  table: string
  from: string
  to: string
  source: 'cli' | 'schema'
}

export function parseRenameTableMappings(values: string[]): ObjectRenameMapping[] {
  return values.map((mapping) => {
    const [fromRaw, toRaw, ...rest] = mapping.split('=').map((part) => part.trim())
    if (!fromRaw || !toRaw || rest.length > 0) {
      throw new Error(
        `Invalid --rename-table mapping "${mapping}". Expected format: old_db.old_table=new_db.new_table`
      )
    }
    const from = parseQualifiedName(fromRaw)
    const to = parseQualifiedName(toRaw)
    return {
      oldDatabase: from.database,
      oldName: from.name,
      newDatabase: to.database,
      newName: to.name,
      source: 'cli',
    }
  })
}

export function parseRenameDictionaryMappings(values: string[]): ObjectRenameMapping[] {
  return values.map((mapping) => {
    const [fromRaw, toRaw, ...rest] = mapping.split('=').map((part) => part.trim())
    if (!fromRaw || !toRaw || rest.length > 0) {
      throw new Error(
        `Invalid --rename-dictionary mapping "${mapping}". Expected format: old_db.old_dict=new_db.new_dict`
      )
    }
    const from = parseQualifiedName(fromRaw)
    const to = parseQualifiedName(toRaw)
    return {
      oldDatabase: from.database,
      oldName: from.name,
      newDatabase: to.database,
      newName: to.name,
      source: 'cli',
    }
  })
}

export function parseRenameColumnMappings(values: string[]): ColumnRenameMapping[] {
  return values.map((mapping) => {
    const [fromRaw, toRaw, ...rest] = mapping.split('=').map((part) => part.trim())
    if (!fromRaw || !toRaw || rest.length > 0) {
      throw new Error(
        `Invalid --rename-column mapping "${mapping}". Expected format: db.table.old_column=new_column`
      )
    }
    const parts = fromRaw.split('.').map((part) => part.trim())
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new Error(
        `Invalid --rename-column source "${fromRaw}". Expected format: db.table.old_column`
      )
    }

    return {
      database: parts[0] as string,
      table: parts[1] as string,
      from: parts[2] as string,
      to: toRaw,
      source: 'cli',
    }
  })
}

export function collectSchemaRenameMappings(
  definitions: SchemaDefinition[]
): {
  tableMappings: ObjectRenameMapping[]
  columnMappings: ColumnRenameMapping[]
  dictionaryMappings: ObjectRenameMapping[]
} {
  const tableMappings: ObjectRenameMapping[] = []
  const columnMappings: ColumnRenameMapping[] = []
  const dictionaryMappings: ObjectRenameMapping[] = []

  for (const definition of definitions) {
    if (definition.kind === 'table') {
      if (definition.renamedFrom) {
        tableMappings.push({
          oldDatabase: definition.renamedFrom.database ?? definition.database,
          oldName: definition.renamedFrom.name,
          newDatabase: definition.database,
          newName: definition.name,
          source: 'schema',
        })
      }
      for (const column of definition.columns) {
        if (!column.renamedFrom) continue
        columnMappings.push({
          database: definition.database,
          table: definition.name,
          from: column.renamedFrom,
          to: column.name,
          source: 'schema',
        })
      }
    } else if (definition.kind === 'dictionary' && definition.renamedFrom) {
      dictionaryMappings.push({
        oldDatabase: definition.renamedFrom.database ?? definition.database,
        oldName: definition.renamedFrom.name,
        newDatabase: definition.database,
        newName: definition.name,
        source: 'schema',
      })
    }
  }

  return { tableMappings, columnMappings, dictionaryMappings }
}

export function mergeObjectMappings(
  schemaMappings: ObjectRenameMapping[],
  cliMappings: ObjectRenameMapping[]
): ObjectRenameMapping[] {
  const merged = [...schemaMappings]
  for (const cliMapping of cliMappings) {
    const cliOldKey = `${cliMapping.oldDatabase}.${cliMapping.oldName}`
    const cliNewKey = `${cliMapping.newDatabase}.${cliMapping.newName}`
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const entry = merged[i]
      if (!entry) continue
      const oldKey = `${entry.oldDatabase}.${entry.oldName}`
      const newKey = `${entry.newDatabase}.${entry.newName}`
      if (oldKey === cliOldKey || newKey === cliNewKey) {
        merged.splice(i, 1)
      }
    }
    merged.push(cliMapping)
  }
  return merged
}

export function mergeColumnMappings(
  schemaMappings: ColumnRenameMapping[],
  cliMappings: ColumnRenameMapping[]
): ColumnRenameMapping[] {
  const merged = [...schemaMappings]
  for (const cliMapping of cliMappings) {
    const cliFromKey = `${cliMapping.database}.${cliMapping.table}.${cliMapping.from}`
    const cliToKey = `${cliMapping.database}.${cliMapping.table}.${cliMapping.to}`
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const entry = merged[i]
      if (!entry) continue
      const fromKey = `${entry.database}.${entry.table}.${entry.from}`
      const toKey = `${entry.database}.${entry.table}.${entry.to}`
      if (fromKey === cliFromKey || toKey === cliToKey) {
        merged.splice(i, 1)
      }
    }
    merged.push(cliMapping)
  }
  return merged
}

export function rejectCombinedRename(mapping: ActiveRename, reason: string, change: string): never {
  const from = `${mapping.oldDatabase}.${mapping.oldName}`
  const to = `${mapping.newDatabase}.${mapping.newName}`
  const hint = mapping.source === 'schema' ? 'renamedFrom' : `--rename-${mapping.kind}`
  throw new Error(
    `Cannot rename ${mapping.kind} ${from} to ${to} because ${reason}. Use two migrations. ` +
    `Generate and apply the rename alone, then remove ${hint}, ${change} and generate the second migration.`
  )
}

function occupied(definitions: SchemaDefinition[], database: string, name: string): boolean {
  return definitions.some(def => def.kind !== 'database' && def.database === database && def.name === name)
}

export function resolveActiveRenames(
  kind: ActiveRename['kind'],
  previous: SchemaDefinition[],
  next: SchemaDefinition[],
  mappings: ObjectRenameMapping[],
  scope: TableScope
): ActiveRename[] {
  const exists = kind === 'table' ? tableExists : dictionaryExists
  const active: ActiveRename[] = []
  for (const mapping of mappings) {
    if (!exists(previous, mapping.oldDatabase, mapping.oldName) ||
        !exists(next, mapping.newDatabase, mapping.newName)) continue

    const from = `${mapping.oldDatabase}.${mapping.oldName}`
    const to = `${mapping.newDatabase}.${mapping.newName}`
    const selected = !scope.enabled || scope.matchedTables.includes(from) || scope.matchedTables.includes(to)
    active.push({ ...mapping, kind, selected })
  }
  return active
}

export function assertRenameEndpoints(previous: SchemaDefinition[], next: SchemaDefinition[], mappings: ActiveRename[]): void {
  for (const mapping of mappings) {
    if (!mapping.selected) continue
    const from = `${mapping.oldDatabase}.${mapping.oldName}`
    if (occupied(previous, mapping.newDatabase, mapping.newName)) {
      const to = `${mapping.newDatabase}.${mapping.newName}`
      throw new Error(
        `Cannot rename ${mapping.kind} ${from} to ${to} because ${to} already exists in the previous snapshot. ` +
        'Remove the stale rename hint or choose an unused destination.'
      )
    }
    if (occupied(next, mapping.oldDatabase, mapping.oldName)) {
      rejectCombinedRename(mapping, `the schema reuses ${from}`, `add the replacement at ${from}`)
    }
  }
}

export function assertNoConflictingObjectMappings(kind: ActiveRename['kind'], mappings: ObjectRenameMapping[]): void {
  const byOld = new Map<string, ObjectRenameMapping>()
  const byNew = new Map<string, ObjectRenameMapping>()

  for (const mapping of mappings) {
    const oldKey = `${mapping.oldDatabase}.${mapping.oldName}`
    const newKey = `${mapping.newDatabase}.${mapping.newName}`
    const existingOld = byOld.get(oldKey)
    if (existingOld && (existingOld.newDatabase !== mapping.newDatabase || existingOld.newName !== mapping.newName)) {
      throw new Error(`Conflicting ${kind} rename source mapping for "${oldKey}".`)
    }
    byOld.set(oldKey, mapping)

    const existingNew = byNew.get(newKey)
    if (existingNew && (existingNew.oldDatabase !== mapping.oldDatabase || existingNew.oldName !== mapping.oldName)) {
      throw new Error(`Conflicting ${kind} rename target mapping for "${newKey}".`)
    }
    byNew.set(newKey, mapping)
  }

  for (const key of byOld.keys()) {
    if (byNew.has(key)) {
      throw new Error(
        `Unsupported chained or cyclic ${kind} rename mapping involving "${key}". Use direct one-step mappings only.`
      )
    }
  }
}

export function assertNoConflictingColumnMappings(mappings: ColumnRenameMapping[]): void {
  const byFrom = new Map<string, ColumnRenameMapping>()
  const byTo = new Map<string, ColumnRenameMapping>()

  for (const mapping of mappings) {
    const fromKey = `${mapping.database}.${mapping.table}.${mapping.from}`
    const toKey = `${mapping.database}.${mapping.table}.${mapping.to}`
    const existingFrom = byFrom.get(fromKey)
    if (existingFrom && existingFrom.to !== mapping.to) {
      throw new Error(`Conflicting column rename source mapping for "${fromKey}".`)
    }
    byFrom.set(fromKey, mapping)

    const existingTo = byTo.get(toKey)
    if (existingTo && existingTo.from !== mapping.from) {
      throw new Error(`Conflicting column rename target mapping for "${toKey}".`)
    }
    byTo.set(toKey, mapping)
  }
}

export function assertCliTableMappingsResolvable(
  cliMappings: ObjectRenameMapping[],
  previousDefinitions: SchemaDefinition[],
  nextDefinitions: SchemaDefinition[]
): void {
  for (const mapping of cliMappings) {
    const hasOld = tableExists(previousDefinitions, mapping.oldDatabase, mapping.oldName)
    const hasNew = tableExists(nextDefinitions, mapping.newDatabase, mapping.newName)
    if (hasOld && hasNew) continue
    if (!hasOld && !hasNew) {
      throw new Error(
        `--rename-table mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: source table is missing from previous snapshot and target table is missing from current schema.`
      )
    }
    if (!hasOld) {
      throw new Error(
        `--rename-table mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: source table is missing from previous snapshot.`
      )
    }
    throw new Error(
      `--rename-table mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: target table is missing from current schema.`
    )
  }
}

export function assertCliDictionaryMappingsResolvable(
  cliMappings: ObjectRenameMapping[],
  previousDefinitions: SchemaDefinition[],
  nextDefinitions: SchemaDefinition[]
): void {
  for (const mapping of cliMappings) {
    const hasOld = dictionaryExists(previousDefinitions, mapping.oldDatabase, mapping.oldName)
    const hasNew = dictionaryExists(nextDefinitions, mapping.newDatabase, mapping.newName)
    if (hasOld && hasNew) continue
    if (!hasOld && !hasNew) {
      throw new Error(
        `--rename-dictionary mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: source dictionary is missing from previous snapshot and target dictionary is missing from current schema.`
      )
    }
    if (!hasOld) {
      throw new Error(
        `--rename-dictionary mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: source dictionary is missing from previous snapshot.`
      )
    }
    throw new Error(
      `--rename-dictionary mapping "${mapping.oldDatabase}.${mapping.oldName}=${mapping.newDatabase}.${mapping.newName}" is invalid: target dictionary is missing from current schema.`
    )
  }
}

export function remapOldDefinitions(
  kind: ActiveRename['kind'],
  previous: SchemaDefinition[],
  mappings: ObjectRenameMapping[]
): SchemaDefinition[] {
  if (mappings.length === 0) return previous
  const bySource = new Map(mappings.map(mapping => [`${mapping.oldDatabase}.${mapping.oldName}`, mapping]))
  return previous.map(def => {
    if (def.kind !== kind) return def
    const mapping = bySource.get(`${def.database}.${def.name}`)
    return mapping ? { ...def, database: mapping.newDatabase, name: mapping.newName } : def
  })
}

function parseQualifiedName(input: string): { database: string; name: string } {
  const [database, name, ...rest] = input.split('.').map((part) => part.trim())
  if (!database || !name || rest.length > 0) {
    throw new Error(`Invalid object reference "${input}". Expected format: database.name`)
  }
  return { database, name }
}

function tableExists(definitions: SchemaDefinition[], database: string, name: string): boolean {
  return definitions.some(
    (definition) => definition.kind === 'table' && definition.database === database && definition.name === name
  )
}

function dictionaryExists(definitions: SchemaDefinition[], database: string, name: string): boolean {
  return definitions.some(
    (definition) =>
      definition.kind === 'dictionary' && definition.database === database && definition.name === name
  )
}
