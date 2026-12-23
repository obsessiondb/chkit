import { type CanonicalizeOptions, canonicalizeDefinitions } from './canonical.js'
import type { SchemaDefinition, Snapshot } from './model.js'

export function createSnapshot(definitions: SchemaDefinition[], options: CanonicalizeOptions = {}): Snapshot {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    definitions: canonicalizeDefinitions(definitions, options).map((def) => {
      if (def.kind === 'database') return def
      const { createMode: _mode, ...definition } = def
      return definition
    }),
  }
}
