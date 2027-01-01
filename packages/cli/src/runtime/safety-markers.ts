import {
  extractExecutableStatements,
  extractExecutableStatementsWithComments,
  identifierName,
  isInitialLoadStatement,
  isTrivia,
  quoteIdentifier,
  tokenizeSQL,
  viewReplacementScope,
  type ExecutableStatementWithComments,
  type SQLToken,
} from '@chkit/core'

export { extractExecutableStatements }

export interface DestructiveOperationMarker {
  migration: string
  type: string
  key: string
  risk: string
  warningCode: string
  reason: string
  impact: string
  recommendation: string
  summary: string
}

export type MigrationOperationMode = 'sync' | 'async' | 'barrier'

export interface MigrationOperationSummary {
  type: string
  key: string
  risk: string
  mode: MigrationOperationMode
  /** SQL to run before every retry: undoes a failed attempt's side effects, or guards a statement that must not run twice. */
  beforeRetry: string | null
  summary: string
}

function parseOperationLine(
  summary: string,
  beforeRetry: string | null,
): MigrationOperationSummary | null {
  // A key may contain spaces, so it runs up to the trailing risk= field.
  const match = summary.match(
    /^([a-z_]+)\s+key=(.+?)\s+risk=([a-z_]+)(?:\s+mode=([a-z_]+))?$/,
  )
  if (!match) return null
  const rawMode = match[4]
  const mode: MigrationOperationMode = rawMode === 'async' || rawMode === 'barrier' ? rawMode : 'sync'
  return {
    type: match[1] ?? 'unknown',
    key: match[2] ?? 'unknown',
    risk: match[3] ?? 'unknown',
    mode,
    beforeRetry,
    summary,
  }
}

const BEFORE_RETRY_PREFIX = '-- before-retry:'

function stripTrailingSemicolon(value: string): string {
  return value.replace(/;\s*$/, '').trim()
}

export function extractMigrationOperationSummaries(sql: string): MigrationOperationSummary[] {
  const lines = sql.split('\n').map((line) => line.trim())
  const summaries: MigrationOperationSummary[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line?.startsWith('-- operation:')) continue
    const summary = line.replace(/^-- operation:\s*/, '')
    let beforeRetry: string | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]
      if (next === undefined) break
      if (next === '') continue
      if (!next.startsWith('--')) break
      if (next.startsWith(BEFORE_RETRY_PREFIX)) {
        beforeRetry = stripTrailingSemicolon(next.slice(BEFORE_RETRY_PREFIX.length).trim())
        if (beforeRetry === '') beforeRetry = null
        break
      }
    }
    const parsed = parseOperationLine(summary, beforeRetry)
    if (parsed !== null) summaries.push(parsed)
  }
  return summaries
}

/** One entry per statement, undefined without a marker. Of several markers before one statement (one above it was commented out), the last counts. */
export function extractStatementOperations(sql: string): Array<MigrationOperationSummary | undefined> {
  return extractExecutableStatementsWithComments(sql).map(statementOperation)
}

export function statementOperation({ commentBlocks }: ExecutableStatementWithComments): MigrationOperationSummary | undefined {
  for (let b = commentBlocks.length - 1; b >= 0; b--) {
    const block = commentBlocks[b] ?? []
    let at = block.length - 1
    while (at >= 0 && !block[at]?.startsWith('-- operation:')) at--
    if (at === -1) continue
    const beforeRetryLine = block.slice(at + 1).find((line) => line.startsWith(BEFORE_RETRY_PREFIX))
    let beforeRetry: string | null = null
    if (beforeRetryLine !== undefined) {
      beforeRetry = stripTrailingSemicolon(beforeRetryLine.slice(BEFORE_RETRY_PREFIX.length).trim())
      if (beforeRetry === '') beforeRetry = null
    }
    return parseOperationLine((block[at] ?? '').replace(/^-- operation:\s*/, ''), beforeRetry) ?? undefined
  }
  return undefined
}

export interface NonSelectBarrier {
  index: number
  statement: string
  summary: string
}

/** A barrier statement runs as a query, once and then every second, and nothing waits for its changes to reach other replicas. */
export function findNonSelectBarriers(
  statements: readonly string[],
  operations: ReadonlyArray<MigrationOperationSummary | undefined>,
): NonSelectBarrier[] {
  const found: NonSelectBarrier[] = []
  for (const [index, statement] of statements.entries()) {
    const operation = operations[index]
    if (operation?.mode !== 'barrier' || isSelectStatement(statement)) continue
    found.push({ index, statement, summary: operation.summary })
  }
  return found
}

/** ClickHouse also reads `WITH ... INSERT INTO`, and runs the statements joined by `PARALLEL WITH` even when it then rejects a SELECT among them. */
export function isSelectStatement(statement: string): boolean {
  const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
  let start = 0
  while (isPunctuation(tokens[start], '(')) start++
  const first = keyword(tokens[start])
  if (first !== 'SELECT' && first !== 'WITH' && first !== 'FROM') return false
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (isPunctuation(token, '(')) depth++
    else if (isPunctuation(token, ')')) depth--
    else if (depth <= start && isOtherStatementKeyword(token, tokens[index + 1])) return false
  }
  return true
}

/** Only a SELECT and an INSERT build their whole pipeline before they start; others can apply effects before an `ExceptionBeforeStart`, such as an ALTER's mutation. */
export function rejectionRunsNothing(statement: string): boolean {
  if (isSelectStatement(statement)) return true
  const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
  const first = keyword(tokens[0])
  let insert = first === 'INSERT' && keyword(tokens[1]) === 'INTO'
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (isPunctuation(token, '(')) depth++
    else if (isPunctuation(token, ')')) depth--
    else if (depth === 0) {
      const pair = `${keyword(token)} ${keyword(tokens[index + 1])}`
      if (pair === 'PARALLEL WITH') return false
      if (first === 'WITH' && pair === 'INSERT INTO') insert = true
    }
  }
  return insert
}

function isOtherStatementKeyword(token: SQLToken, next: SQLToken | undefined): boolean {
  const pair = `${keyword(token)} ${keyword(next)}`
  return pair === 'INSERT INTO' || pair === 'PARALLEL WITH'
}

function isPunctuation(token: SQLToken | undefined, text: string): boolean {
  return token?.kind === 'punctuation' && token.text === text
}

function keyword(token: SQLToken | undefined): string | undefined {
  return token?.kind === 'identifier' ? token.text.toUpperCase() : undefined
}

function describeDestructiveOperation(
  type: string,
  opts: { recreate?: boolean } = {}
): {
  warningCode: string
  reason: string
  impact: string
  recommendation: string
} {
  if (type === 'drop_table' && opts.recreate) {
    return {
      warningCode: 'table_recreate_data_loss',
      reason:
        'A change to engine, ORDER BY, PRIMARY KEY, PARTITION BY, or UNIQUE KEY can only be applied by dropping and recreating this table.',
      impact:
        'ALL ROWS are permanently deleted — the table is recreated empty and existing data is NOT copied over.',
      recommendation:
        'Back up the data first, or migrate via a temporary table (rename, INSERT ... SELECT, then drop) before approving.',
    }
  }
  if (type === 'drop_table') {
    return {
      warningCode: 'drop_table_data_loss',
      reason: 'Dropping a table removes table data and metadata from the target database.',
      impact: 'Queries that depend on this table will fail until it is recreated and repopulated.',
      recommendation: 'Verify backups and downstream dependencies before approving.',
    }
  }
  if (type === 'alter_table_drop_column') {
    return {
      warningCode: 'drop_column_irreversible',
      reason: 'Dropping a column permanently removes stored values for that column.',
      impact: 'Applications or analytics depending on the column will break or return incomplete data.',
      recommendation: 'Confirm the column is deprecated and no readers still require it.',
    }
  }
  if (type === 'drop_view' || type === 'drop_materialized_view') {
    return {
      warningCode: 'drop_view_dependency_break',
      reason: 'Dropping a view removes a query interface used by clients and pipelines.',
      impact: 'Dependent workloads may fail until compatible replacements are in place.',
      recommendation: 'Confirm replacement view rollout and dependency readiness.',
    }
  }
  if (type === 'drop_dictionary') {
    return {
      warningCode: 'drop_dictionary_dependency_break',
      reason: 'Dropping a dictionary removes a lookup source used by dictGet() calls and joins.',
      impact: 'Queries and materialized views that call dictGet() against this dictionary will fail.',
      recommendation: 'Confirm no queries or views still reference this dictionary before approving.',
    }
  }

  return {
    warningCode: 'destructive_operation_review_required',
    reason: 'This operation is marked destructive by planner risk classification.',
    impact: 'Execution may cause irreversible schema or data changes.',
    recommendation: 'Review SQL and dependency impact before approving.',
  }
}

// Hand-written SQL has no markers, so the SQL itself is scanned too. Each rule needs the keyword after the verb: `truncate(x)` is a function.
const DESTRUCTIVE_SQL_RULES: Array<{ type: string; re: RegExp }> = [
  { type: 'drop_database', re: /\bDROP\s+DATABASE\b/i },
  { type: 'drop_materialized_view', re: /\bDROP\s+MATERIALIZED\s+VIEW\b/i },
  { type: 'drop_view', re: /\bDROP\s+VIEW\b/i },
  { type: 'drop_table', re: /\bDROP\s+(?:TEMPORARY\s+)?TABLE\b/i },
  { type: 'drop_dictionary', re: /\bDROP\s+DICTIONARY\b/i },
  { type: 'alter_table_drop_column', re: /\bDROP\s+COLUMN\b/i },
  { type: 'truncate_table', re: /\bTRUNCATE\s+(?:TABLE|DATABASE|ALL\s+TABLES)\b/i },
  { type: 'detach', re: /\bDETACH\s+(?:TABLE|VIEW|DICTIONARY|DATABASE|PARTITION|PART)\b/i },
]

function classifyDestructiveStatement(statement: string): string | null {
  const code = codeText(statement)
  for (const rule of DESTRUCTIVE_SQL_RULES) {
    if (rule.re.test(code)) return rule.type
  }
  return null
}

// A comment separates tokens (`DROP/**/TABLE` is `DROP TABLE`), and quoted text is never a keyword.
function codeText(statement: string): string {
  return tokenizeSQL(statement)
    .map((token) => {
      if (isTrivia(token)) return ' '
      return token.kind === 'string' || token.kind === 'quoted_identifier' ? "''" : token.text
    })
    .join('')
}

const OBJECT_KEYWORDS = new Set(['TABLE', 'VIEW', 'DATABASE', 'DICTIONARY'])

function objectNames(statement: string): string {
  return parallelStatements(tokenizeSQL(statement).filter((token) => !isTrivia(token)))
    .map((tokens) => objectName(tokens) ?? 'unknown')
    .join(', ')
}

function objectName(tokens: SQLToken[], forMarker = false): string | undefined {
  return nameAfter(tokens, (word) => OBJECT_KEYWORDS.has(word), forMarker)
}

function parallelStatements(tokens: SQLToken[]): SQLToken[][] {
  const joins = tokens.flatMap((token, i) =>
    `${keyword(token)} ${keyword(tokens[i + 1])}` === 'PARALLEL WITH' ? [i] : []
  )
  return [0, ...joins].map((start, n) => tokens.slice(start, joins[n]))
}

// No marker key names a table written alone with a dot in its name (`forMarker`).
function nameAfter(
  tokens: SQLToken[],
  matches: (word: string, previous: string | undefined) => boolean,
  forMarker = false
): string | undefined {
  const at = tokens.findIndex((token, i) => matches(keyword(token) ?? '', keyword(tokens[i - 1])))
  if (at === -1) return undefined
  const word = keyword(tokens[at])
  const ifExists = keyword(tokens[at + 1]) === 'IF' && keyword(tokens[at + 2]) === 'EXISTS'
  const names: string[] = []
  let name = ''
  for (let i = at + (ifExists ? 3 : 1); ; i += 2) {
    const token = tokens[i]
    const part = token === undefined ? undefined : identifierName(token)
    if (part === undefined) return names.length > 0 ? [...names, 'unknown'].join(', ') : undefined
    name += part
    if (isPunctuation(tokens[i + 1], '.')) {
      name += '.'
      continue
    }
    const dottedAlone = part === name && part.includes('.') && word !== 'DATABASE' && word !== 'COLUMN'
    if (dottedAlone && forMarker) return undefined
    names.push(dottedAlone ? quoteIdentifier(name) : name)
    if (!isPunctuation(tokens[i + 1], ',')) return names.join(', ')
    name = ''
  }
}

const PLANNER_RISKS = new Set(['safe', 'caution', 'danger'])
const SEVERAL_OBJECTS = /,|\bPARALLEL\s+WITH\b/i

// The marker of a commented-out statement is paired with the next one. Where the scan finds nothing destructive, the marker stands, so a danger marker still blocks.
function describesStatement(marker: MigrationOperationSummary, type: string | null, statement: string): boolean {
  if (type === null) return true
  // The planner drops a materialized view with DROP TABLE; DROP VIEW does it too.
  const dropsView = marker.type === 'drop_materialized_view' && (type === 'drop_table' || type === 'drop_view')
  if (marker.type !== type && !dropsView) return false
  if (!PLANNER_RISKS.has(marker.risk)) return false
  if (SEVERAL_OBJECTS.test(codeText(statement))) return false
  const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
  const key = marker.key.slice(marker.key.indexOf(':') + 1)
  const object = objectName(tokens, true)
  if (type !== 'alter_table_drop_column') return key === object
  const column = nameAfter(tokens, (word, previous) => word === 'COLUMN' && previous === 'DROP')
  return object !== undefined && key === `${object}:column:${column}`
}

/** A statement's own marker decides, so a generated materialized-view recreate is not listed. */
export function collectDestructiveOperations(migration: string, sql: string): DestructiveOperationMarker[] {
  const markers = extractStatementOperations(sql)
  const statements = extractExecutableStatements(sql).map((statement, i) => {
    const type = classifyDestructiveStatement(statement)
    const marker = markers[i]
    return { statement, type, marker: marker && describesStatement(marker, type, statement) ? marker : undefined }
  })
  // A drop and create of the same key recreates the table empty, which needs a louder warning than a plain drop.
  const createdTableKeys = new Set(
    statements.flatMap(({ marker }) => (marker?.type === 'create_table' ? [marker.key] : []))
  )
  const operations: DestructiveOperationMarker[] = []
  for (const { statement, type, marker } of statements) {
    if (marker !== undefined) {
      if (!marker.risk.startsWith('danger')) {
        const cleanup = marker.beforeRetry
        if (!cleanup) continue
        const load = marker.type === 'create_table' && isInitialLoadStatement(statement)
        if (!load && !viewReplacementScope(statement)) continue
        const code = codeText(cleanup)
        const classified = classifyDestructiveStatement(cleanup)
        const kind = classified
          ?? (/\bREPLACE\s+TABLE\b/i.test(code) ? 'replace_table' : null)
          ?? (/^\s*TRUNCATE\b/i.test(code) ? 'truncate_table' : null)
        if (!kind) continue
        const key = kind === 'truncate_table' && !classified
          ? nameAfter(tokenizeSQL(cleanup).filter((token) => !isTrivia(token)), (word) => word === 'TRUNCATE')
          : objectNames(cleanup)
        operations.push({
          migration, type: kind, key: key ?? 'unknown', risk: 'danger',
          ...describeDestructiveOperation(kind), summary: `before-retry: ${cleanup}`,
        })
        continue
      }
      const recreate = marker.type === 'drop_table' && createdTableKeys.has(marker.key)
      operations.push({
        migration,
        type: marker.type,
        key: marker.key,
        risk: marker.risk,
        ...describeDestructiveOperation(marker.type, { recreate }),
        summary: marker.summary,
      })
    } else if (type !== null) {
      const preview = statement.length > 120 ? `${statement.slice(0, 117)}...` : statement
      operations.push({
        migration,
        type,
        key: objectNames(statement),
        risk: 'danger',
        ...describeDestructiveOperation(type),
        summary: `unmarked destructive SQL: ${preview}`,
      })
    }
  }
  return operations
}
