import {
  type ColumnDefinition,
  identifierName,
  isSyntheticEphemeralDefault,
  isTrivia,
  splitTopLevelComma,
  type SQLToken,
  tokenizeSQL,
} from '@chkit/core'

/** A clause of a live object that the schema has no field for. */
export interface UnmanagedClause {
  object: string
  column?: string
  projection?: string
  /** Its keyword, e.g. `STATISTICS`. */
  clause: string
  /** The whole clause as ClickHouse stores it, e.g. `STATISTICS(tdigest)`. */
  sql: string
}

type ClauseLocation = Omit<UnmanagedClause, 'object'>

/** The schema field of each table column clause. Every other clause is unmanaged, and so is any clause on a view's column. */
const COLUMN_CLAUSE_FIELDS: Readonly<Record<string, keyof ColumnDefinition>> = { COMMENT: 'comment', CODEC: 'codec', TTL: 'ttl' }
const TABLE_ELEMENTS: ReadonlySet<string> = new Set(['INDEX', 'CONSTRAINT'])
const DEFAULT_KINDS: ReadonlySet<string> = new Set(['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL'])
const PAREN_CLAUSES: ReadonlySet<string> = new Set(['CODEC', 'STATISTICS', 'STATISTIC', 'SETTINGS'])

export function describeUnmanagedClause({ object, column, projection, sql }: UnmanagedClause): string {
  const part = column !== undefined ? ` column ${column}` : projection !== undefined ? ` projection ${projection}` : ''
  return `${object}${part}: ${sql}`
}

/**
 * The unmanaged clauses in the column list of a stored `CREATE` statement:
 * what is left of each element once the parts chkit reads are taken away.
 * For a table, `defaults` holds `system.columns.default_expression` by column name.
 */
export function unmanagedElementClauses(columnList: string, defaults?: ReadonlyMap<string, string | undefined>): ClauseLocation[] {
  return splitTopLevelComma(columnList).flatMap((element): ClauseLocation[] => {
    const tokens = codeTokens(element)
    const [first, second] = tokens
    // A lone name has no clause, as in the alias list of a view: `(a, b)`.
    if (!first || !second) return []
    const column = identifierName(first) ?? first.text
    // ClickHouse quotes every column name here, and no element keyword.
    if (first.kind === 'quoted_identifier' || defaults?.has(column)) {
      return columnClauses(element, tokens, defaults?.get(column))
        .filter(({ clause }) => !defaults || !Object.hasOwn(COLUMN_CLAUSE_FIELDS, clause))
        .map((clause) => ({ column, ...clause }))
    }
    const keyword = keywordOf(first)
    if (keyword === 'PROJECTION') {
      // `PROJECTION p (<query>)` or `PROJECTION p INDEX <expression> TYPE <type>`.
      const end = tokens[2]?.text === '(' ? skipGroup(tokens, 2) : tokens.map(keywordOf).lastIndexOf('TYPE') + 2
      const [tail, next] = tokens.slice(end)
      if (!tail) return []
      return [{ projection: identifierName(second) ?? second.text, clause: `${keywordOf(tail)} ${keywordOf(next)}`.trim(), sql: element.slice(tail.start).trim() }]
    }
    return TABLE_ELEMENTS.has(keyword) ? [] : [{ clause: keyword, sql: element.trim() }]
  })
}

/** The clauses after a column's name, type and default. */
function columnClauses(element: string, tokens: SQLToken[], defaultExpression: string | undefined): Array<{ clause: string; sql: string }> {
  let i = skipGroup(tokens, 2)
  if (DEFAULT_KINDS.has(keywordOf(tokens[i]))) {
    i += 1
    const expression = codeTokens(defaultExpression ?? '')
    if (expression.every((token, n) => token.text === tokens[i + n]?.text)) i += expression.length
    // Without a known end, the expression runs to the next clause with a mark of its own.
    // A bare EPHEMERAL has no expression here, only in system.columns.
    else if (!isSyntheticEphemeralDefault(defaultExpression ?? '')) while (i < tokens.length && !hasFixedEnd(tokens, i)) i = skipGroup(tokens, i, i + 1)
  }
  const clauses: Array<{ clause: string; sql: string }> = []
  while (i < tokens.length) {
    const start = i
    i = hasFixedEnd(tokens, i) ? skipGroup(tokens, i + 1, i + 2) : i + 1
    // An expression, as in TTL, runs to the next clause with a mark of its own.
    if (!hasFixedEnd(tokens, start)) while (i < tokens.length && !hasFixedEnd(tokens, i)) i = skipGroup(tokens, i, i + 1)
    clauses.push({ clause: keywordOf(tokens[start]), sql: element.slice(tokens[start]?.start, tokens[i - 1]?.end) })
  }
  return clauses
}

/** Whether a `COMMENT 'text'` or `<keyword>(...)` clause starts at token `i`. */
function hasFixedEnd(tokens: SQLToken[], i: number): boolean {
  const keyword = keywordOf(tokens[i])
  return (keyword === 'COMMENT' && tokens[i + 1]?.kind === 'string') || (PAREN_CLAUSES.has(keyword) && tokens[i + 1]?.text === '(')
}

/** The index after the parenthesized group at `i`, or `otherwise` when none starts there. */
export function skipGroup(tokens: SQLToken[], i: number, otherwise = i): number {
  if (tokens[i]?.text !== '(') return otherwise
  let depth = 0
  for (let end = i; end < tokens.length; end++) {
    if (tokens[end]?.text === '(') depth += 1
    else if (tokens[end]?.text === ')') depth -= 1
    if (depth === 0) return end + 1
  }
  return tokens.length
}

export function codeTokens(sql: string): SQLToken[] {
  return tokenizeSQL(sql).filter((token) => !isTrivia(token))
}

/** A bare word in upper case; `''` for any other token. */
export function keywordOf(token: SQLToken | undefined): string {
  return token?.kind === 'identifier' ? token.text.toUpperCase() : ''
}
