import { type CanonicalizeOptions, canonicalizeDefinitions } from './canonical.js'
import type { SchemaDefinition, Snapshot } from './model.js'

export function createSnapshot(definitions: SchemaDefinition[], options: CanonicalizeOptions = {}): Snapshot {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    definitions: canonicalizeDefinitions(definitions, options).map(({ createMode: _mode, ...definition }) => definition),
  }
}
