import type { IndexProjectionDefinition, ProjectionDefinition } from './model-types.js'
import { splitTopLevelComma } from './key-clause.js'
import { normalizeStoredSQL } from './sql-normalizer.js'
import { sqlTokens } from './sql-lexer.js'
import { stripAllWrappingParens } from './sql-scan.js'

export function isIndexProjection(
  projection: ProjectionDefinition
): projection is IndexProjectionDefinition {
  return 'index' in projection
}

/** ClickHouse prints one space after every argument separator. */
function spaceAfterCommas(input: string): string {
  let out = ''
  let afterComma = false
  for (const token of sqlTokens(input)) {
    const dropSpace = afterComma && token.kind === 'whitespace' && token.text.startsWith(' ')
    const text = dropSpace ? token.text.slice(1) : token.text
    afterComma = token.kind === 'punctuation' && token.text === ','
    out += afterComma ? ', ' : text
  }
  return out
}

/** Must be idempotent: it runs at canonicalize time and again at render time. ClickHouse rewrites `INDEX (b)` to `INDEX b` and rejects `INDEX a, b`. */
export function normalizeProjectionIndex(index: string): string {
  const expression = stripAllWrappingParens(normalizeStoredSQL(index))
  const parts = splitTopLevelComma(expression)
  if (parts.length === 0) return ''
  if (parts.length === 1) return spaceAfterCommas(expression)
  // ClickHouse reports `(a, (b))` back as `(a, b)`, but keeps a nested tuple like `(a, (b, c))`.
  return `(${parts.map(normalizeProjectionIndex).join(', ')})`
}

export function canonicalizeProjection(projection: ProjectionDefinition): ProjectionDefinition {
  if (isIndexProjection(projection)) {
    return {
      name: projection.name,
      index: normalizeProjectionIndex(projection.index),
      type: projection.type.trim(),
    }
  }
  return {
    name: projection.name,
    query: normalizeStoredSQL(projection.query),
  }
}

export function renderProjectionBody(projection: ProjectionDefinition): string {
  return isIndexProjection(projection)
    ? `INDEX ${normalizeProjectionIndex(projection.index)} TYPE ${projection.type.trim()}`
    : `(${projection.query})`
}
