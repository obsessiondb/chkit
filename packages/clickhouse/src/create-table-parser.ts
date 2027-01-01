import {
  findMatchingParen,
  findQuoteEnd,
  identifierName,
  isQuoteChar,
  isTrivia,
  normalizeProjectionIndex,
  normalizeSQLFragment,
  normalizeStoredSQL,
  type SQLToken,
  splitTopLevelComma,
  tokenizeSQL,
  type TableConstraintDefinition,
  unquoteIdentifiers,
} from '@chkit/core'

type ProjectionDefinitionShape =
  | { name: string; query: string }
  | { name: string; index: string; type: string }

const TWO_WORD_CLAUSES: ReadonlySet<string> = new Set(['PRIMARY KEY', 'ORDER BY', 'PARTITION BY', 'UNIQUE KEY', 'SAMPLE BY'])
const NESTING: Readonly<Record<string, number>> = { '(': 1, '[': 1, ')': -1, ']': -1 }
const OPERATOR_WORDS: ReadonlySet<string> = new Set(['AND', 'OR', 'LIKE', 'ILIKE', 'FROM', 'DEFAULT', 'MATERIALIZED', 'ALIAS'])

/**
 * ClickHouse prints a column named like a keyword bare (`ORDER BY settings`), so a keyword counts only with what must
 * follow it. `TTL` has no such mark: it counts once, right after a complete expression.
 */
function clauseHeader(tokens: SQLToken[], i: number, current: string, operandDue: boolean) {
  const [token, next, after] = tokens.slice(i, i + 3)
  if (token?.kind !== 'identifier' || !next) return undefined
  const word = token.text.toUpperCase()
  const pair = `${word} ${next.text.toUpperCase()}`
  if (TWO_WORD_CLAUSES.has(pair)) return { clause: pair, bodyStart: next.end }
  if (pair === 'ENGINE =' && !current) return { clause: word, bodyStart: next.end }
  const starts =
    (word === 'SETTINGS' && next.kind !== 'punctuation' && (after?.text === '=' || after?.text === '.')) ||
    (word === 'SETTINGS' && next.text === '(' && current === 'TTL' && !operandDue) ||
    (word === 'COMMENT' && next.kind === 'string') ||
    (word === 'TTL' && current !== '' && current !== 'TTL' && !operandDue)
  return starts ? { clause: word, bodyStart: token.end } : undefined
}

function readClauses(options: string, clause = ''): Map<string, string> {
  const tokens = tokenizeSQL(options).filter((token) => !isTrivia(token))
  const clauses = new Map<string, string>()
  let bodyStart = 0
  let depth = 0
  let operandDue = false
  const endClause = (end: number) => {
    if (clause && !clauses.has(clause)) clauses.set(clause, options.slice(bodyStart, end).trim())
  }
  for (const [i, token] of tokens.entries()) {
    if (token.kind === 'punctuation') {
      if (token.text === ';' && depth === 0) {
        endClause(token.start)
        return clauses
      }
      const step = NESTING[token.text] ?? 0
      depth = Math.max(0, depth + step)
      operandDue = step !== -1
      continue
    }
    if (depth > 0 || token.start < bodyStart) continue
    const header = clauseHeader(tokens, i, clause, operandDue)
    if (header) {
      endClause(token.start)
      ;({ clause, bodyStart } = header)
      operandDue = true
    } else {
      const word = token.kind === 'identifier' ? token.text.toUpperCase() : ''
      operandDue = operandDue ? word === 'NOT' : OPERATOR_WORDS.has(word)
    }
  }
  endClause(options.length)
  return clauses
}

export function parseTableClauses(createTableQuery: string | undefined) {
  // Only after the column list: a projection's SELECT has its own ORDER BY.
  const clauses = readClauses(createTableQuery ? extractTableOptions(createTableQuery) : '')
  const fragment = (clause: string) =>
    normalizeSQLFragment(clauses.get(clause) ?? '', { escapeQuotedWhitespace: true }) || undefined
  return {
    engine: clauses.get('ENGINE') || undefined,
    primaryKey: fragment('PRIMARY KEY'),
    orderBy: fragment('ORDER BY'),
    uniqueKey: fragment('UNIQUE KEY'),
    partitionBy: fragment('PARTITION BY'),
    ttl: fragment('TTL'),
    settings: parseSettings(clauses.get('SETTINGS') ?? ''),
  }
}

function findColumnListBounds(
  createTableQuery: string
): { open: number; close: number } | undefined {
  let depth = 0
  let openIndex = -1
  for (let i = 0; i < createTableQuery.length; i += 1) {
    const char = createTableQuery[i]
    if (isQuoteChar(char)) {
      i = findQuoteEnd(createTableQuery, i, char)
      continue
    }
    if (char === '(') {
      if (depth === 0) openIndex = i
      depth += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      if (depth === 0) {
        return /^\s*ENGINE\s*=/i.test(createTableQuery.slice(i + 1))
          ? { open: openIndex, close: i }
          : undefined
      }
    }
  }

  return undefined
}

export function extractCreateTableBody(createTableQuery: string | undefined): string | undefined {
  if (!createTableQuery) return undefined
  const bounds = findColumnListBounds(createTableQuery)
  if (!bounds) return undefined
  const body = createTableQuery.slice(bounds.open + 1, bounds.close).trim()
  return body.length > 0 ? body : undefined
}

/** Columns come first in the list, so later entries (`INDEX i ttl ...`) are not read. */
export function parseColumnTTLs(createTableQuery: string | undefined, columnCount?: number): Map<string, string> {
  const ttls = new Map<string, string>()
  const body = createTableQuery && /\bTTL\b/.test(createTableQuery) ? extractCreateTableBody(createTableQuery) : undefined
  for (const part of splitTopLevelComma(body ?? '').slice(0, columnCount)) {
    const [first] = tokenizeSQL(part).filter((token) => !isTrivia(token))
    const name = first && identifierName(first)
    const ttl = first && readClauses(part.slice(first.end), 'TYPE').get('TTL')
    if (name && ttl) ttls.set(name, normalizeSQLFragment(ttl, { escapeQuotedWhitespace: true }))
  }
  return ttls
}

/** Falls back to the whole query when the column list cannot be located. */
function extractTableOptions(createTableQuery: string): string {
  const bounds = findColumnListBounds(createTableQuery)
  return bounds ? createTableQuery.slice(bounds.close + 1) : createTableQuery
}

function parseSettings(rawSettings: string): Record<string, string> {
  const items = splitTopLevelComma(rawSettings)
  const out: Record<string, string> = {}
  for (const item of items) {
    const eq = item.indexOf('=')
    if (eq === -1) continue
    const key = item.slice(0, eq).trim()
    const value = item.slice(eq + 1).trim()
    if (!key) continue
    out[key] = value
  }
  return out
}

export function parseSettingsFromCreateTableQuery(createTableQuery: string | undefined): Record<string, string> {
  return parseTableClauses(createTableQuery).settings
}

export function parseTTLFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseTableClauses(createTableQuery).ttl
}

export function parseEngineFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseTableClauses(createTableQuery).engine
}

export function parsePrimaryKeyFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseTableClauses(createTableQuery).primaryKey
}

export function parseOrderByFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseTableClauses(createTableQuery).orderBy
}

export function parsePartitionByFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseTableClauses(createTableQuery).partitionBy
}

export function parseUniqueKeyFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseTableClauses(createTableQuery).uniqueKey
}

export function parseProjectionsFromCreateTableQuery(
  createTableQuery: string | undefined
): ProjectionDefinitionShape[] {
  const body = extractCreateTableBody(createTableQuery)
  if (!body) return []
  const parts = splitTopLevelComma(body)
  const projections: ProjectionDefinitionShape[] = []
  for (const part of parts) {
    // Index-only projections have no SELECT body, so they must be matched before the SELECT form.
    const indexMatch = part.match(
      /^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s+INDEX\s+([\s\S]+?)\s+TYPE\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+WITH\s+SETTINGS\s*\([\s\S]*\))?\s*$/i
    )
    if (indexMatch) {
      const name = unquoteIdentifiers(indexMatch[1] ?? '').trim()
      const index = normalizeProjectionIndex(indexMatch[2] ?? '')
      const type = (indexMatch[3] ?? '').trim()
      if (!name || !index || !type) continue
      projections.push({ name, index, type })
      continue
    }

    const match = part.match(/^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s*\(/i)
    if (!match) continue
    const name = unquoteIdentifiers(match[1] ?? '').trim()
    // `WITH SETTINGS (...)` can follow the query.
    const query = normalizeStoredSQL(part.slice(match[0].length, findMatchingParen(part, match[0].length - 1)))
    if (!name || !query) continue
    projections.push({ name, query })
  }
  return projections
}

export function parseConstraintsFromCreateTableQuery(
  createTableQuery: string | undefined
): TableConstraintDefinition[] {
  const body = extractCreateTableBody(createTableQuery)
  if (!body) return []
  const constraints: TableConstraintDefinition[] = []
  for (const part of splitTopLevelComma(body)) {
    const match = part.match(
      /^\s*CONSTRAINT\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s+(CHECK|ASSUME)\s+([\s\S]+?)\s*$/i
    )
    if (!match) continue
    const name = unquoteIdentifiers(match[1] ?? '').trim()
    const expression = normalizeStoredSQL(match[3] ?? '')
    if (!name || !expression) continue
    constraints.push(
      (match[2] ?? '').toUpperCase() === 'CHECK' ? { name, check: expression } : { name, assume: expression }
    )
  }
  return constraints
}
