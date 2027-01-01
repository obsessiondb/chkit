import {
  type CanonicalizeOptions,
  canonicalizeDefinitions,
  definitionKey,
  hasConflictMarkers,
  type SchemaDefinition,
  type Snapshot,
} from '@chkit/core'

export type SnapshotUnreadableReason = 'empty' | 'conflict_markers' | 'invalid_json'

export type ParsedSnapshotDocument =
  | { status: 'ok'; snapshot: Snapshot }
  | { status: 'unreadable'; reason: SnapshotUnreadableReason }

export interface SnapshotDiff {
  added: string[]
  removed: string[]
  changed: string[]
}

interface SnapshotJson {
  generatedAt?: string
  definitions?: SchemaDefinition[]
}

export function parseSnapshotDocument(raw: string, options: CanonicalizeOptions = {}): ParsedSnapshotDocument {
  if (raw.trim() === '') return { status: 'unreadable', reason: 'empty' }

  let parsed: SnapshotJson
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: 'unreadable', reason: hasConflictMarkers(raw) ? 'conflict_markers' : 'invalid_json' }
  }

  return {
    status: 'ok',
    snapshot: {
      version: 1,
      generatedAt: parsed.generatedAt ?? '',
      definitions: canonicalizeDefinitions(parsed.definitions ?? [], options),
    },
  }
}

export function diffSnapshotDefinitions(previous: SchemaDefinition[], next: SchemaDefinition[]): SnapshotDiff {
  const previousByKey = new Map(previous.map((definition) => [definitionKey(definition), fingerprint(definition)]))
  const nextKeys = new Set(next.map((definition) => definitionKey(definition)))

  const added: string[] = []
  const changed: string[] = []
  for (const definition of next) {
    const key = definitionKey(definition)
    const before = previousByKey.get(key)
    if (before === undefined) added.push(key)
    else if (before !== fingerprint(definition)) changed.push(key)
  }
  const removed = [...previousByKey.keys()].filter((key) => !nextKeys.has(key))

  return { added, removed, changed }
}

function fingerprint(definition: SchemaDefinition): string {
  return JSON.stringify(definition, sortObjectKeys)
}

// Arrays keep their order: column and key order is meaningful.
function sortObjectKeys(_key: string, value: unknown): unknown {
  if (!isPlainObject(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
