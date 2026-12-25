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

const TWO_WORD_CLAUSES: ReadonlySet<string> = new Set(['PRIMARY KEY', 'ORDER BY', 'PARTITION BY', 'UNIQUE KEY', 'SAMPLE BY'])
const OPERATOR_WORDS: ReadonlySet<string> = new Set(['AND', 'OR', 'LIKE', 'ILIKE', 'FROM'])

/**
 * The first top-level clause of each kind in the text after the column list.
 * ClickHouse prints a column named like a keyword bare (`ORDER BY settings`),
 * so a keyword counts only with what must accompany its clause: the second
 * word, `SETTINGS name =`, `COMMENT 'text'`, or the leading `ENGINE =`. `TTL`
 * has no such mark; it starts a clause only right after a complete expression,
 * and only once (#918).
 */
function readTableClauses(options: string): Map<string, string> {
  const tokens = tokenizeSQL(options).filter((token) => !isTrivia(token))
  const wordAt = (i: number) => (tokens[i]?.kind === 'identifier' ? tokens[i].text.toUpperCase() : '')
  const clauses = new Map<string, string>()
  let clause = ''
  let bodyStart = 0
  let depth = 0
  let operandDue = false
  let optionsEnd = options.length
  const endClause = (end: number) => {
    if (clause && !clauses.has(clause)) clauses.set(clause, options.slice(bodyStart, end).trim())
  }
  for (const [i, token] of tokens.entries()) {
    if (token.kind === 'punctuation') {
      if (token.text === ';' && depth === 0) {
        optionsEnd = token.start
        break
      }
      const closes = token.text === ')' || token.text === ']'
      if (closes) depth = Math.max(0, depth - 1)
      else if (token.text === '(' || token.text === '[') depth += 1
      operandDue = !closes
      continue
    }
    if (depth > 0) continue
    const word = wordAt(i)
    const pair = `${word} ${wordAt(i + 1)}`
    const next = tokens[i + 1]
    const after = tokens[i + 2]?.text
    const twoTokens = TWO_WORD_CLAUSES.has(pair) || (word === 'ENGINE' && !clause && next?.text === '=')
    if (
      twoTokens ||
      (word === 'SETTINGS' && next?.kind !== 'punctuation' && (after === '=' || after === '.')) ||
      (word === 'COMMENT' && next?.kind === 'string') ||
      (word === 'TTL' && clause && clause !== 'TTL' && !operandDue)
    ) {
      endClause(token.start)
      clause = TWO_WORD_CLAUSES.has(pair) ? pair : word
      bodyStart = (twoTokens && next ? next : token).end
      operandDue = true
    } else if (token.start >= bodyStart) {
      operandDue = operandDue ? word === 'NOT' : OPERATOR_WORDS.has(word)
    }
  }
  endClause(optionsEnd)
  return clauses
}

/** Every table-level clause of a CREATE TABLE, read in one scan. */
export function parseTableClauses(createTableQuery: string | undefined) {
  // Table-level clauses (ENGINE, ORDER BY, PRIMARY KEY, ...) only appear after
  // the column list. Searching the whole query would match a keyword inside the
  // body — e.g. the `ORDER BY` of a projection's SELECT — and swallow the real
  // clause plus everything up to the next clause (issue #190).
  const clauses = readTableClauses(createTableQuery ? extractTableOptions(createTableQuery) : '')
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
