import {
  findQuoteEnd,
  isQuoteChar,
  isTrivia,
  normalizeProjectionIndex,
  normalizeSQLFragment,
  normalizeStoredSQL,
  splitTopLevelComma,
  tokenizeSQL,
  type TableConstraintDefinition,
  unquoteIdentifiers,
} from '@chkit/core'

type ProjectionDefinitionShape =
  | { name: string; query: string }
  | { name: string; index: string; type: string }

type TableClauseKind =
  | 'ENGINE'
  | 'PRIMARY KEY'
  | 'ORDER BY'
  | 'PARTITION BY'
  | 'UNIQUE KEY'
  | 'SAMPLE BY'
  | 'TTL'
  | 'SETTINGS'
  | 'COMMENT'

interface TableClause {
  kind: TableClauseKind
  /** Offset just past the clause keyword(s). */
  bodyStart: number
  /** Offset of the next clause keyword, the `;`, or the end of the input. */
  bodyEnd: number
}

const TWO_WORD_CLAUSES: Readonly<Record<string, { second: string; kind: TableClauseKind }>> = {
  PRIMARY: { second: 'KEY', kind: 'PRIMARY KEY' },
  ORDER: { second: 'BY', kind: 'ORDER BY' },
  PARTITION: { second: 'BY', kind: 'PARTITION BY' },
  UNIQUE: { second: 'KEY', kind: 'UNIQUE KEY' },
  SAMPLE: { second: 'BY', kind: 'SAMPLE BY' },
}

// Words after which an operand must follow, so a clause keyword there is a
// column: `ORDER BY a AND settings`.
const OPERAND_FOLLOWS = new Set([
  'AND', 'OR', 'NOT', 'XOR', 'IN', 'GLOBAL', 'LIKE', 'ILIKE', 'IS', 'BETWEEN', 'DIV', 'MOD',
  'INTERVAL', 'CASE', 'WHEN', 'THEN', 'ELSE',
])
// The same inside a TTL clause: `TTL d + INTERVAL 1 DAY DELETE WHERE settings = 1`.
const TTL_OPERAND_FOLLOWS = new Set(['WHERE', 'SET', 'TO', 'DISK', 'VOLUME'])

/**
 * The table-level clauses of the text after the column list, read with the SQL
 * lexer. A keyword starts a clause only where ClickHouse reads one: at the top
 * level, where an operand is not due (so `ORDER BY settings` and `ORDER BY a,
 * ttl` name columns), `ENGINE` before `=`, a two-word header with both words,
 * `SETTINGS` before a name and `COMMENT` before a string literal (#918).
 * Strings, quoted names and comments are never keywords; a `;` ends the scan.
 */
function scanTableClauses(options: string): TableClause[] {
  // JavaScript whitespace the lexer reads as punctuation (U+FEFF) is not a token.
  const tokens = tokenizeSQL(options).filter((token) => !isTrivia(token) && token.text.trim() !== '')
  const clauses: TableClause[] = []
  const open = (kind: TableClauseKind, at: number, bodyStart: number) => {
    const previous = clauses.at(-1)
    if (previous) previous.bodyEnd = at
    clauses.push({ kind, bodyStart, bodyEnd: options.length })
  }
  let depth = 0
  let operandDue = false
  let previousWord = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) break
    if (token.kind === 'punctuation') {
      if (token.text === '(' || token.text === '[') depth += 1
      else if (token.text === ')' || token.text === ']') {
        depth = Math.max(0, depth - 1)
        operandDue = depth !== 0
      } else if (depth === 0) {
        if (token.text === ';') {
          const last = clauses.at(-1)
          if (last) last.bodyEnd = token.start
          return clauses
        }
        operandDue = true
      }
      continue
    }
    if (depth !== 0) continue
    const word = token.kind === 'identifier' ? token.text.toUpperCase() : ''
    const next = tokens[i + 1]
    const nextWord = next?.kind === 'identifier' ? next.text.toUpperCase() : ''
    if (word && !operandDue) {
      const pair = TWO_WORD_CLAUSES[word]
      if (pair && nextWord === pair.second && next) {
        open(pair.kind, token.start, next.end)
        operandDue = true
        i += 1
        continue
      }
      if (word === 'ENGINE' && next?.text === '=') {
        open('ENGINE', token.start, next.end)
        operandDue = true
        i += 1
        continue
      }
      if (word === 'TTL' && clauses.length > 0) {
        open('TTL', token.start, token.end)
        operandDue = true
        continue
      }
      if (word === 'SETTINGS' && (next?.kind === 'identifier' || next?.kind === 'quoted_identifier')) {
        open('SETTINGS', token.start, token.end)
        operandDue = true
        continue
      }
      if (word === 'COMMENT' && next?.kind === 'string') {
        open('COMMENT', token.start, token.end)
        operandDue = true
        continue
      }
    }
    const inTTL = clauses.at(-1)?.kind === 'TTL'
    operandDue =
      OPERAND_FOLLOWS.has(word) ||
      (inTTL && (TTL_OPERAND_FOLLOWS.has(word) || (word === 'BY' && previousWord === 'GROUP')))
    previousWord = word
  }
  return clauses
}

function parseClauseFromCreateTableQuery(
  createTableQuery: string | undefined,
  kind: TableClauseKind,
  preserveWhitespace = false
): string | undefined {
  if (!createTableQuery) return undefined
  // Table-level clauses (ENGINE, ORDER BY, PRIMARY KEY, ...) only appear after
  // the column list. Searching the whole query would match a keyword inside the
  // body — e.g. the `ORDER BY` of a projection's SELECT — and swallow the real
  // clause plus everything up to the next clause (issue #190).
  const options = extractTableOptions(createTableQuery)
  const clause = scanTableClauses(options).find((candidate) => candidate.kind === kind)
  if (!clause) return undefined
  const raw = options.slice(clause.bodyStart, clause.bodyEnd).trim()
  if (!raw) return undefined
  return preserveWhitespace ? raw : normalizeSQLFragment(raw, { escapeQuotedWhitespace: true })
}

/**
 * Positions of the parens that open and close the column list — the close being
 * the one right before the table-level `ENGINE =`. Returns undefined when there
 * is no balanced column list (e.g. a view, or a query we can't parse). Quoted
 * strings and identifiers are skipped, so parens or commas inside a quoted
 * table or column name never count.
 */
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

function extractCreateTableBody(createTableQuery: string | undefined): string | undefined {
  if (!createTableQuery) return undefined
  const bounds = findColumnListBounds(createTableQuery)
  if (!bounds) return undefined
  const body = createTableQuery.slice(bounds.open + 1, bounds.close).trim()
  return body.length > 0 ? body : undefined
}

/**
 * Everything after the column list: `ENGINE = ... PARTITION BY ... ORDER BY ...`.
 * This is where table-level clauses live. Falls back to the whole query when the
 * column list can't be located, preserving behaviour for unparseable inputs.
 */
function extractTableOptions(createTableQuery: string): string {
  const bounds = findColumnListBounds(createTableQuery)
  return bounds ? createTableQuery.slice(bounds.close + 1) : createTableQuery
}

export function parseSettingsFromCreateTableQuery(createTableQuery: string | undefined): Record<string, string> {
  const rawSettings = parseClauseFromCreateTableQuery(createTableQuery, 'SETTINGS', true)
  if (!rawSettings) return {}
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

export function parseTTLFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'TTL')
}

export function parseEngineFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'ENGINE', true)
}

export function parsePrimaryKeyFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'PRIMARY KEY')
}

export function parseOrderByFromCreateTableQuery(createTableQuery: string | undefined): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'ORDER BY')
}

export function parsePartitionByFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'PARTITION BY')
}

export function parseUniqueKeyFromCreateTableQuery(
  createTableQuery: string | undefined
): string | undefined {
  return parseClauseFromCreateTableQuery(createTableQuery, 'UNIQUE KEY')
}

export function parseProjectionsFromCreateTableQuery(
  createTableQuery: string | undefined
): ProjectionDefinitionShape[] {
  const body = extractCreateTableBody(createTableQuery)
  if (!body) return []
  const parts = splitTopLevelComma(body)
  const projections: ProjectionDefinitionShape[] = []
  for (const part of parts) {
    // Index-only projections have no SELECT body, so they must be matched
    // before the parenthesized SELECT form.
    const indexMatch = part.match(
      /^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s+INDEX\s+([\s\S]+?)\s+TYPE\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/i
    )
    if (indexMatch) {
      const name = unquoteIdentifiers(indexMatch[1] ?? '').trim()
      const index = normalizeProjectionIndex(indexMatch[2] ?? '')
      const type = (indexMatch[3] ?? '').trim()
      if (!name || !index || !type) continue
      projections.push({ name, index, type })
      continue
    }

    const match = part.match(
      /^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)\s*$/i
    )
    if (!match) continue
    const name = unquoteIdentifiers(match[1] ?? '').trim()
    const query = normalizeStoredSQL(match[2] ?? '')
    if (!name || !query) continue
    projections.push({ name, query })
  }
  return projections
}

/** `CONSTRAINT name CHECK|ASSUME expr` entries of the column list. */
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
