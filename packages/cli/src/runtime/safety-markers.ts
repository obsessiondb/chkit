import {
  extractExecutableStatements,
  extractExecutableStatementsWithComments,
  identifierName,
  isInitialLoadStatement,
  isTrivia,
  quoteIdentifier,
  tokenizeSQL,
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
  /**
   * SQL to run BEFORE re-attempting this operation, parsed from a
   * `-- before-retry: <sql>` header line that follows the `-- operation:`
   * line. Empty / null on first attempt; runs on every retry. Compensates
   * for partial side effects left behind by a failed prior attempt
   * (e.g. TRUNCATE a partially-loaded table before re-INSERTing), or guards
   * a statement that must not run twice (a SELECT throwIf before an
   * EXCHANGE TABLES that may already have run).
   */
  beforeRetry: string | null
  summary: string
}

function parseOperationLine(
  summary: string,
  beforeRetry: string | null,
): MigrationOperationSummary | null {
  // A key holds object names, which may contain spaces (they are backtick-quoted
  // in the SQL), so it runs up to the trailing risk= (and mode=) fields.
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
    // A `-- before-retry: <sql>` line is associated with the operation if it
    // appears in the comment block immediately following the operation line
    // (allowing blank/comment lines in between, but not executable SQL).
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

/**
 * The `-- operation:` marker of each statement of `sql`, one entry per
 * statement of `extractExecutableStatements(sql)`, undefined for a statement
 * without one (#831). A marker belongs to the statement after it, so a
 * statement without a marker leaves the markers of the others where they are.
 * Where several markers come before one statement, as when a statement above
 * it was commented out, the last one counts; a marker after the last
 * statement, or one that does not parse, marks nothing. The marker's
 * `-- before-retry:` line follows it in the same run of comment lines.
 */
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
  /** 0-based position among the statements. */
  index: number
  statement: string
  /** The `-- operation:` marker text after the prefix. */
  summary: string
}

/**
 * The statements marked `mode=barrier` that are not a SELECT (#634);
 * `operations` has the marker of each statement, as `extractStatementOperations`
 * returns them. The barrier read runs
 * its statement as a query, once and then every second, and nothing waits for
 * a change it makes to reach the other replicas, so migrate refuses any other
 * statement there.
 */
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

/**
 * A SELECT, possibly in parentheses, a `WITH ... SELECT` or a FROM-first
 * `FROM ... SELECT`. ClickHouse also reads `WITH ... INSERT INTO`, and runs
 * the statements joined by `PARALLEL WITH` even when it then rejects a SELECT
 * among them, so an `INSERT INTO` or a `PARALLEL WITH` outside a subquery
 * makes it something else. A column or alias named `parallel` followed by a
 * WITH modifier (`GROUP BY parallel WITH TOTALS`) there has to be quoted.
 */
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

/**
 * Whether a rejection the server records before the statement starts
 * (`ExceptionBeforeStart`) shows that it applied nothing (#767). Only a
 * SELECT and an INSERT build their whole pipeline first: other statements
 * can apply effects before that, such as an ALTER's mutation, which keeps
 * running when the statement waiting for it is killed, or a mutation that
 * applied to some partitions before one failed. Anything not certainly a
 * SELECT or an INSERT (`INSERT INTO ...`, `WITH ... INSERT INTO`) counts as
 * one that may have applied effects; `PARALLEL WITH` runs several statements.
 */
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

// Defense-in-depth (#2): planner-emitted `-- operation: risk=danger` markers only
// exist on generated migrations. A hand-written or hand-edited migration can
// contain destructive SQL with no marker — so we also scan the executable SQL
// itself. The statement is read through the lexer (#642): every comment form
// ClickHouse reads (`--`, `//`, `# `, `#!`, `/* */`) only separates tokens, and
// text inside a string or quoted name is never a keyword. So a commented-out
// `DROP TABLE` is not flagged, while `DROP /* x */ TABLE t` is.
// Each rule requires the statement keyword that follows the verb, so a SQL
// function such as `truncate(x)` (a ClickHouse math function) is NOT mistaken
// for a `TRUNCATE TABLE` statement.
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

// The statement as ClickHouse reads it: each comment becomes one space, since a
// comment separates tokens (`DROP/**/TABLE` is `DROP TABLE`), and every string
// literal and quoted name becomes `''`, so the text inside one is not read as a
// keyword.
function codeText(statement: string): string {
  return tokenizeSQL(statement)
    .map((token) => {
      if (isTrivia(token)) return ' '
      return token.kind === 'string' || token.kind === 'quoted_identifier' ? "''" : token.text
    })
    .join('')
}

const OBJECT_KEYWORDS = new Set(['TABLE', 'VIEW', 'DATABASE', 'DICTIONARY'])

// The objects a destructive statement names, unquoted: `db.name`, or
// `db.a, db.b` for `DROP TABLE db.a, db.b` and for statements joined by PARALLEL WITH.
// A table `db.name` without its database keeps its quotes (#936).
function objectNames(statement: string): string {
  return parallelStatements(tokenizeSQL(statement).filter((token) => !isTrivia(token)))
    .map((tokens) => objectName(tokens) ?? 'unknown')
    .join(', ')
}

function objectName(tokens: SQLToken[], forMarker = false): string | undefined {
  return nameAfter(tokens, (word) => OBJECT_KEYWORDS.has(word), forMarker)
}

// The tokens of each statement that PARALLEL WITH joins.
function parallelStatements(tokens: SQLToken[]): SQLToken[][] {
  const joins = tokens.flatMap((token, i) =>
    `${keyword(token)} ${keyword(tokens[i + 1])}` === 'PARALLEL WITH' ? [i] : []
  )
  return [0, ...joins].map((start, n) => tokens.slice(start, joins[n]))
}

// The dotted name, or comma-separated names, after the first keyword `matches`
// accepts and an optional IF EXISTS. A marker key separates database and table
// with a dot, so no key names a table written alone with a dot in its name
// (`forMarker`). ClickHouse itself joins the parts of a column name with dots.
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
// A list (`DROP TABLE a, b`), several ALTER actions or joined statements.
const SEVERAL_OBJECTS = /,|\bPARALLEL\s+WITH\b/i

// Whether a marker describes the statement it is paired with (#888): the marker
// of a commented-out statement, or one moved after its own, is paired with the
// next statement. `type` is what the SQL itself does; where the scan finds
// nothing destructive, the marker stands, so a danger marker still blocks.
// A marker names one object, so it does not describe a statement that names
// several, nor does one with a mistyped risk describe any (#929).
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

/**
 * The destructive statements of a migration, each once and in order. A
 * statement's own planner marker decides, so a generated materialized-view
 * recreate is not listed; any other statement, such as a hand-written one, is
 * read from its SQL and listed under its own name.
 */
export function collectDestructiveOperations(migration: string, sql: string): DestructiveOperationMarker[] {
  const markers = extractStatementOperations(sql)
  const statements = extractExecutableStatements(sql).map((statement, i) => {
    const type = classifyDestructiveStatement(statement)
    const marker = markers[i]
    return { statement, type, marker: marker && describesStatement(marker, type, statement) ? marker : undefined }
  })
  // A table recreate emits a drop_table + create_table for the SAME key in the
  // same migration (an engine/ORDER BY/PRIMARY KEY/PARTITION BY/UNIQUE KEY
  // change). Flag those drops with a louder, distinct warning than a plain drop
  // so the user knows all rows are lost and the table is recreated empty (#23).
  const createdTableKeys = new Set(
    statements.flatMap(({ marker }) => (marker?.type === 'create_table' ? [marker.key] : []))
  )
  const operations: DestructiveOperationMarker[] = []
  for (const { statement, type, marker } of statements) {
    if (marker !== undefined) {
      if (!marker.risk.startsWith('danger')) {
        // A hand-added cleanup on a generated load can destroy the very table
        // that the destination check protects. Gate it with the migration.
        if (marker.type !== 'create_table' || !marker.beforeRetry || !isInitialLoadStatement(statement)) continue
        const cleanup = marker.beforeRetry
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
