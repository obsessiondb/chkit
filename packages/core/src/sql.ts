import type {
  ColumnDefinition,
  DictionaryAttribute,
  DictionaryDefinition,
  MaterializedViewDefinition,
  MaterializedViewRefresh,
  ProjectionDefinition,
  SchemaDefinition,
  SkipIndexDefinition,
  TableConstraintDefinition,
  TableDefinition,
  ViewDefinition,
  ViewSecurity,
} from './model.js'
import { identifierName, isTrivia, sqlTokens, stringLiteralValue, type SQLToken } from './sql-lexer.js'
import { stringLiteral } from './sql-literal.js'
import { codecFingerprint, renderCodec } from './codec.js'
import { nullableColumnType, renderDefault } from './column-default.js'
import { constraintExpression, constraintKind, renderConstraint } from './constraint.js'
import { quoteIdentifier, renderIdentifier, renderQualifiedName } from './identifier.js'
import { isMergeTreeEngine, supportsSortOrder } from './engine.js'
import { isKafkaEngine, renderKafkaSetting } from './kafka.js'
import { isPlainColumnReference, normalizeKeyColumns, storedKeyFingerprint } from './key-clause.js'
import { renderProjectionBody } from './projection.js'
import { normalizeStoredSQL, sqlExpressionFingerprint } from './sql-normalizer.js'
import { TEXT_INDEX_GRANULARITY, renderTextIndexType } from './text-index.js'
import { assertValidDefinitions } from './validate.js'
import { renderVectorIndexType, vectorIndexGranularity } from './vector-index.js'

// The migration splitter understands straight quotes. A semicolon or -- inside
// a ClickHouse Unicode quote must reach it as part of a single token.
export function withPlainQuotes(sql: string): string {
  if (!/[‘“]/.test(sql)) return sql
  let out = ''
  for (const token of sqlTokens(sql)) {
    const quote = token.terminated ? token.text[0] : undefined
    let text = token.text
    if (quote === '“') text = quoteIdentifier(identifierName(token) ?? '')
    else if (quote === '‘') {
      // Do not turn x‘41’ or b‘01’ into hex or binary literals.
      if (/[xb]$/i.test(out)) out += ' '
      text = stringLiteral(stringLiteralValue(token) ?? '')
    }
    // A space keeps two quoted tokens apart: `x``UInt8` would read as one.
    if ((out.endsWith('`') && text.startsWith('`')) || (out.endsWith("'") && text.startsWith("'"))) out += ' '
    out += text
  }
  return out
}

/**
 * A comment as a ClickHouse string literal. ClickHouse reads backslash escapes
 * in string literals, so a backslash is doubled as well as a quote; the server
 * then stores exactly the schema's text.
 */
function commentLiteral(comment: string): string {
  return `'${comment.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

function renderColumn(col: ColumnDefinition): string {
  let out = `${quoteIdentifier(col.name)} ${renderColumnType(col)}`
  if (col.default !== undefined) out += ` ${col.defaultKind ?? 'DEFAULT'} ${renderDefault(col.default)}`
  else if (col.defaultKind === 'EPHEMERAL') out += ' EPHEMERAL'
  if (col.comment) out += ` COMMENT ${commentLiteral(col.comment)}`
  if (col.codec) out += ` ${renderCodec(col.codec)}`
  if (col.ttl) out += ` TTL ${withPlainQuotes(normalizeStoredSQL(col.ttl))}`
  return out
}

export function renderColumnType(column: Pick<ColumnDefinition, 'type' | 'nullable'>): string {
  const type = String(column.type).trim()
  return column.nullable ? nullableColumnType(type) : type
}

/** A column codec compared using its rendered type, including Nullable. */
export function columnCodecFingerprint(column: Pick<ColumnDefinition, 'type' | 'nullable' | 'codec'>): string {
  return codecFingerprint(column.codec, renderColumnType(column))
}

/**
 * A column type in comparison form: its tokens, so `Decimal(10,2)` equals the
 * `Decimal(10, 2)` ClickHouse stores, while text inside quotes (an Enum label,
 * a time zone) is compared as written. Only for comparing: chkit renders and
 * stores the type as declared.
 */
export function columnTypeFingerprint(column: Pick<ColumnDefinition, 'type' | 'nullable'>): string {
  return sqlExpressionFingerprint(renderColumnType(column))
}

export function renderKeyClauseColumns(
  columns: string[],
  columnNames: ReadonlySet<string>
): string {
  return normalizeKeyColumns(columns, columnNames)
    .map((column) =>
      // Quote a token when it names a declared column (including names that
      // need quoting like `user-id`) or is a bare identifier. Only true
      // expressions (e.g. `toStartOfHour(ts)`) are emitted verbatim.
      columnNames.has(column) || isPlainColumnReference(column) ? quoteIdentifier(column) : column
    )
    .join(', ')
}

/**
 * A key (`orderBy`, `primaryKey`, `uniqueKey`) in comparison form: its tokens
 * as chkit renders them, so whitespace, identifier quoting and how the parts
 * are split across entries (`['cityHash64(a', 'b)']`) carry no meaning (#176,
 * #178), while a declared column named `a, b` stays one name rather than
 * reading as columns `a` and `b` (#558). The planner and the cutover compare
 * keys through it, so they agree on whether a key changed.
 */
export function keyFingerprint(def: TableDefinition, keys: string[] | undefined, mode: 'stored' | 'planned' = 'planned'): string {
  const columnNames = new Set(def.columns.map((column) => column.name))
  return storedKeyFingerprint(renderKeyClauseColumns(keys ?? [], columnNames), mode)
}

function renderIndexType(idx: SkipIndexDefinition): string {
  switch (idx.type) {
    case 'text':
      return renderTextIndexType(idx)
    case 'vector_similarity':
      return renderVectorIndexType(idx)
    case 'raw':
      return normalizeStoredSQL(idx.rawType)
    case 'minmax':
      return 'minmax'
    case 'set':
      return `set(${idx.maxRows})`
    case 'bloom_filter':
      return idx.falsePositiveRate !== undefined
        ? `bloom_filter(${idx.falsePositiveRate})`
        : 'bloom_filter'
    case 'tokenbf_v1':
      return `tokenbf_v1(${idx.sizeBytes}, ${idx.hashFunctions}, ${idx.randomSeed})`
    case 'ngrambf_v1':
      return `ngrambf_v1(${idx.ngramSize}, ${idx.sizeBytes}, ${idx.hashFunctions}, ${idx.randomSeed})`
  }
}

function renderIndexGranularity(idx: SkipIndexDefinition): number {
  if (idx.type === 'text') return TEXT_INDEX_GRANULARITY
  if (idx.type === 'vector_similarity') return vectorIndexGranularity(idx)
  return idx.granularity
}

function createVerb(def: Exclude<SchemaDefinition, { kind: 'database' }>, object: string): string {
  if (def.kind === 'view' && def.createMode === 'orReplace') return 'CREATE OR REPLACE VIEW'
  return `CREATE ${object}${def.createMode === 'strict' ? '' : ' IF NOT EXISTS'}`
}

const LOAD_OPERATOR = /^(and|or|in|like|ilike|regexp|between|div|mod)$/
const LOAD_CLAUSE = /^(with|from|join|where|prewhere|having|qualify|on)$/
const LOAD_KEY_CLAUSE = /^(order|group|limit)$/
const LOAD_SET_OPERATOR = /^(union|except|intersect)$/
const LOAD_BRANCH_START = /^(all|distinct|select|with|from)$/

// At an operand position * is a wildcard and a binary operator word can
// be a column name. After a value both need another operand.
function endsLoadExpression(token: SQLToken, word: string, previous: string, afterValue: boolean, aliasList: string): boolean {
  if (token.kind === 'punctuation') return word === ')' || word === ']' || (word === '*' && !afterValue)
  if (token.kind !== 'identifier') return true
  if (!afterValue && previous) {
    if (previous === '.' || previous === 'as') return true
    if (previous === 'select' && (word === 'all' || word === 'distinct')) return false
    return word !== 'not'
  }
  if (word === 'qualify') return aliasList === 'from' || aliasList === 'select'
  if (LOAD_CLAUSE.test(word) || word === 'as' || word === 'else') return false
  // Operator words can alias a table source. In a projection they take an operand.
  if (aliasList === 'from') return true
  if (aliasList === 'from-first') return word !== 'select'
  if (/^(select|by|when|then)$/.test(word)) return aliasList === 'select'
  return !LOAD_OPERATOR.test(word)
}

// Insert settings must be on the outer SELECT. Leave nested queries alone.
function splitLoadSettings(sql: string): [string, string] {
  // Represent nested expressions by their closing delimiter.
  const tokens: SQLToken[] = []
  let depth = 0
  for (const token of sqlTokens(sql)) {
    if (isTrivia(token)) continue
    if (token.text === '(' || token.text === '[') depth++
    if (token.text === ')' || token.text === ']') depth--
    if (!depth) tokens.push(token)
  }
  const words = tokens.map((token) => token.text.toLowerCase())
  let start = sql.length
  let afterValue = false
  let clause = ''
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    const word = words[i]!
    const previous = words[i - 1] ?? ''
    const next = words[i + 1] ?? ''
    const following = words[i + 2] ?? ''
    // In FROM-first queries a source named select can precede JOIN or SELECT.
    if (afterValue && clause === 'from-first' && word === 'select') {
      let j = i + 1
      while (j < words.length && words[j] !== 'select' && !LOAD_SET_OPERATOR.test(words[j]!)) j++
      const operator = following === 'not' ? words[i + 3] ?? '' : following
      const selectIsColumn = following === 'as' || following === 'settings' || LOAD_OPERATOR.test(operator)
        || (following === '*' && words[i + 3] === 'settings')
      if (words[j] === 'select' && (next === 'join' || following === 'join' || (next === 'select' && !selectIsColumn))) continue
    }
    if (clause === 'select' && previous === 'top' && (token.kind === 'number' || word === ')')) {
      afterValue = false
      continue
    }
    if (afterValue && LOAD_SET_OPERATOR.test(word)) {
      start = sql.length
      if (LOAD_BRANCH_START.test(next) && following !== ',') clause = ''
    }
    const settings = word === 'settings' && (afterValue || (previous === '*' && following === '='))
    if (afterValue && LOAD_KEY_CLAUSE.test(word)) clause = word
    if (word === ',' && (!clause || clause === 'on')) clause = clause ? 'from' : 'from-first'
    const source = tokens[i + 2]
    const beforeSource = clause === 'select' && word !== 'qualify' && next === 'from'
      && (following === ')' || (source && identifierName(source)))
      && !LOAD_OPERATOR.test(following) && !/^(then|else|end|not|is)$/.test(following)
    const beforeClause = beforeSource || (next === 'settings' && following !== 'end') || LOAD_KEY_CLAUSE.test(next)
      || (LOAD_SET_OPERATOR.test(next) && LOAD_BRANCH_START.test(following))
      || (clause === 'from-first' && next === 'select')
      || ((clause === 'from' || clause === 'from-first') && word !== 'qualify' && LOAD_CLAUSE.test(next))
    const trailingComma = word === ',' && beforeSource && !LOAD_CLAUSE.test(following) && following !== 'as'
    afterValue = trailingComma || endsLoadExpression(token, word, previous, afterValue, beforeClause ? clause : '')
    // Each wildcard EXCEPT consumes a name or one parenthesized list.
    if (afterValue && clause === 'select' && (word === '*' || (word === ')' && previous === 'columns'))) {
      while (words[i + 1] === 'except') i += 2
    }
    if (!afterValue && (LOAD_CLAUSE.test(word) || word === 'select' || word === 'by')) {
      if (word === 'with' && clause === 'by') continue
      if (word === 'from' && previous === 'distinct' && /^(is|not)$/.test(words[i - 2] ?? '')) continue
      // Before SELECT, ON takes operands and the next JOIN resumes the source list.
      if ((!clause || clause === 'with' || clause === 'from-first') && /^(from|join|on)$/.test(word)) {
        clause = word === 'on' ? '' : 'from-first'
        continue
      }
      if (word === 'from' && (clause !== 'select' || next === ',')) continue
      clause = word === 'join' ? 'from' : word
    }
    if (!settings) continue
    let j = i + 1
    let name = tokens[j]
    while (name && identifierName(name) && tokens[j + 1]?.text === ',') {
      j += 2
      name = tokens[j]
    }
    if (!name || !identifierName(name)) continue
    // SELECT permits a trailing comma before FROM settings [alias].
    // In a key list the same comma introduces a column named from.
    if (clause !== 'by' && previous === 'from' && tokens[i - 2]?.text === ',' && j + 1 === tokens.length) continue
    if (j + 1 === tokens.length || tokens[j + 1]?.text === '=') start = token.start
  }
  return [sql.slice(0, start).trimEnd(), sql.slice(start)]
}

function renderIndex(index: SkipIndexDefinition): string {
  return withPlainQuotes(`${quoteIdentifier(index.name)} (${index.expression}) TYPE ${renderIndexType(index)} GRANULARITY ${renderIndexGranularity(index)}`)
}

function renderProjection(projection: ProjectionDefinition): string {
  return `${quoteIdentifier(projection.name)} ${withPlainQuotes(renderProjectionBody(projection))}`
}

function renderTableSQL(def: TableDefinition): string {
  const columns = def.columns.map(renderColumn)
  const indexes = (def.indexes ?? []).map(index => `INDEX ${renderIndex(index)}`)
  const constraints = (def.constraints ?? []).map(constraint => withPlainQuotes(renderConstraint(constraint)))
  const projections = (def.projections ?? []).map(projection => `PROJECTION ${renderProjection(projection)}`)
  const body = [...columns, ...indexes, ...constraints, ...projections].join(',\n  ')

  const columnNames = new Set(def.columns.map((column) => column.name))
  const clauses: string[] = []
  // Only engines that support sort order take key clauses; ClickHouse rejects
  // them on Distributed, Memory, Null, Kafka and the like. MergeTree always
  // gets PRIMARY KEY/ORDER BY (an empty key is `()`), other engines only the
  // keys they set.
  if (supportsSortOrder(def.engine)) {
    const mergeTree = isMergeTreeEngine(def.engine)
    if (def.partitionBy) clauses.push(`PARTITION BY ${withPlainQuotes(def.partitionBy)}`)
    if (mergeTree || def.primaryKey.length > 0) {
      clauses.push(`PRIMARY KEY (${renderKeyClauseColumns(def.primaryKey, columnNames)})`)
    }
    if (mergeTree || def.orderBy.length > 0) {
      clauses.push(`ORDER BY (${renderKeyClauseColumns(def.orderBy, columnNames)})`)
    }
  }
  if (def.uniqueKey && def.uniqueKey.length > 0) {
    clauses.push(`UNIQUE KEY (${renderKeyClauseColumns(def.uniqueKey, columnNames)})`)
  }
  if (def.sampleBy) clauses.push(`SAMPLE BY ${renderKeyClauseColumns([def.sampleBy], columnNames)}`)
  if (def.ttl) clauses.push(`TTL ${withPlainQuotes(def.ttl)}`)
  if (def.settings && Object.keys(def.settings).length > 0) {
    clauses.push(
      `SETTINGS ${Object.entries(def.settings)
        .map(([k, v]) => `${k} = ${isKafkaEngine(def.engine) ? renderKafkaSetting(v) : v}`)
        .join(', ')}`
    )
  }
  if (def.comment) clauses.push(`COMMENT ${commentLiteral(def.comment)}`)
  if (def.as) {
    // The sources may have changed since DESCRIBE. Bind by name and
    // check types before ClickHouse converts values to the target columns.
    let select = def.as
    if (def.inferredColumns) {
      const [query, settings] = splitLoadSettings(def.as)
      const names = def.inferredColumns.map((column) => quoteIdentifier(column.name))
      const actual = names.map((name) => `toTypeName(${name})`).join(', ')
      const expected = def.inferredColumns.map((column) => stringLiteral(column.type)).join(', ')
      select = `SELECT ${names.join(', ')} FROM (\n${query}\n)\nWHERE throwIf([${actual}] != [${expected}], 'Inferred SELECT types changed. Check the source before retrying.') = 0`
      if (settings) select += `\n${settings}`
    }
    clauses.push(`AS\n${select}`)
  }

  return `${createVerb(def, 'TABLE')} ${renderQualifiedName(def.database, def.name)}\n(\n  ${body}\n) ENGINE = ${def.engine}\n${clauses.join('\n')};`
}

// Before `AS`, where ClickHouse itself stores it: after the query, the parser
// would read `COMMENT` as an alias of a trailing `FROM <table>`.
function renderViewComment(comment: string | undefined): string {
  return comment ? ` COMMENT ${commentLiteral(comment)}` : ''
}

function renderViewSecurity({ sqlSecurity, definer }: ViewSecurity): string {
  const definerClause = definer === undefined
    ? ''
    : ` DEFINER = ${definer === 'CURRENT_USER' ? definer : quoteIdentifier(definer)}`
  return definerClause + (sqlSecurity === undefined ? '' : ` SQL SECURITY ${sqlSecurity}`)
}

function renderViewSQL(def: ViewDefinition): string {
  return `${createVerb(def, 'VIEW')} ${renderQualifiedName(def.database, def.name)}${renderViewSecurity(def)}${renderViewComment(def.comment)} AS\n${withPlainQuotes(def.as)};`
}

function renderRefreshSettings(settings: Record<string, string | number>): string {
  return Object.entries(settings)
    .map(([k, v]) => `${k} = ${typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : v}`)
    .join(', ')
}

function renderDependsOn(dependsOn: Array<{ database: string; name: string }>): string {
  return dependsOn.map((dep) => renderQualifiedName(dep.database, dep.name)).join(', ')
}

/**
 * Renders the REFRESH clause block for a refreshable materialized view.
 * Grammar order: REFRESH EVERY|AFTER <interval> [OFFSET <interval>] [RANDOMIZE FOR <interval>]
 *                [DEPENDS ON <list>] [SETTINGS <kv>] [APPEND]
 * Note: EMPTY belongs after TO in CREATE, so it's NOT included here.
 */
export function renderRefreshClause(refresh: MaterializedViewRefresh): string {
  const parts: string[] = []
  if (refresh.every) parts.push(`REFRESH EVERY ${refresh.every}`)
  else if (refresh.after) parts.push(`REFRESH AFTER ${refresh.after}`)
  if (refresh.offset) parts.push(`OFFSET ${refresh.offset}`)
  if (refresh.randomize) parts.push(`RANDOMIZE FOR ${refresh.randomize}`)
  if (refresh.dependsOn && refresh.dependsOn.length > 0) {
    parts.push(`DEPENDS ON ${renderDependsOn(refresh.dependsOn)}`)
  }
  if (refresh.settings && Object.keys(refresh.settings).length > 0) {
    parts.push(`SETTINGS ${renderRefreshSettings(refresh.settings)}`)
  }
  if (refresh.append) parts.push('APPEND')
  return parts.join(' ')
}

function renderMaterializedViewSQL(def: MaterializedViewDefinition): string {
  const header = `${createVerb(def, 'MATERIALIZED VIEW')} ${renderQualifiedName(def.database, def.name)}`
  const refreshBlock = def.refresh ? `\n${renderRefreshClause(def.refresh)}` : ''
  const toClause = ` TO ${renderQualifiedName(def.to.database, def.to.name)}`
  const emptyClause = def.refresh?.empty ? ' EMPTY' : ''
  return `${header}${refreshBlock}${toClause}${emptyClause}${renderViewSecurity(def)}${renderViewComment(def.comment)} AS\n${withPlainQuotes(def.as)};`
}

/**
 * Renders ALTER TABLE ... MODIFY REFRESH for a refresh-only change.
 * Per live validation: APPEND must be re-included if present, because ClickHouse
 * treats omitting APPEND as "remove APPEND" and rejects.
 */
export function renderAlterModifyRefresh(def: MaterializedViewDefinition): string {
  if (!def.refresh) {
    throw new Error(
      `Cannot render MODIFY REFRESH for ${def.database}.${def.name}: refresh is not set`
    )
  }
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY ${renderRefreshClause(def.refresh)};`
}

/** Renders ALTER TABLE ... MODIFY QUERY, which replaces a materialized view's query in place. */
export function renderAlterModifyQuery(def: MaterializedViewDefinition): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY QUERY\n${withPlainQuotes(def.as)};`
}

function renderDictionaryAttribute(attr: DictionaryAttribute): string {
  let out = `${quoteIdentifier(attr.name)} ${attr.type}`
  if (attr.expression !== undefined) out += ` EXPRESSION ${attr.expression}`
  else if (attr.default !== undefined) out += ` DEFAULT ${renderDefault(attr.default)}`
  if (attr.hierarchical) out += ' HIERARCHICAL'
  if (attr.bidirectional) out += ' BIDIRECTIONAL'
  if (attr.injective) out += ' INJECTIVE'
  if (attr.isObjectId) out += ' IS_OBJECT_ID'
  return out
}

function renderDictionaryRangeColumn(column: string, columnNames: ReadonlySet<string>): string {
  return columnNames.has(column) || isPlainColumnReference(column) ? quoteIdentifier(column) : column
}

function renderDictionarySettings(settings: Record<string, string | number>): string {
  return Object.entries(settings)
    .map(([k, v]) => `${k} = ${typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : v}`)
    .join(', ')
}

export function renderDictionarySQL(def: DictionaryDefinition, replace = false): string {
  const verb = replace ? 'CREATE OR REPLACE DICTIONARY' : createVerb(def, 'DICTIONARY')
  const attrs = def.attributes.map(renderDictionaryAttribute).join(',\n  ')
  const columnNames = new Set(def.attributes.map((a) => a.name))
  const pk = renderKeyClauseColumns(def.primaryKey, columnNames)
  const clauses = [
    `PRIMARY KEY ${pk}`,
    `SOURCE(${withPlainQuotes(def.source)})`,
    `LAYOUT(${withPlainQuotes(def.layout)})`,
    `LIFETIME(${def.lifetime})`,
  ]
  if (def.range) {
    clauses.push(
      `RANGE(MIN ${renderDictionaryRangeColumn(def.range.min, columnNames)} MAX ${renderDictionaryRangeColumn(def.range.max, columnNames)})`
    )
  }
  if (def.settings && Object.keys(def.settings).length > 0) {
    clauses.push(`SETTINGS(${renderDictionarySettings(def.settings)})`)
  }
  if (def.comment) clauses.push(`COMMENT ${commentLiteral(def.comment)}`)
  return `${verb} ${renderQualifiedName(def.database, def.name)}\n(\n  ${attrs}\n)\n${clauses.join('\n')};`
}

export function toCreateSQL(def: SchemaDefinition): string {
  assertValidDefinitions([def])
  if (def.kind === 'database') {
    const engine = def.engine ? ` ENGINE = ${def.engine}` : ''
    return `CREATE DATABASE IF NOT EXISTS ${renderIdentifier(def.name)}${engine};`
  }
  if (def.kind === 'table') return renderTableSQL(def)
  if (def.kind === 'view') return renderViewSQL(def)
  if (def.kind === 'dictionary') return renderDictionarySQL(def)
  return renderMaterializedViewSQL(def)
}

export function renderAlterAddColumn(def: TableDefinition, column: ColumnDefinition, extendOrder = false): string {
  const order = extendOrder
    ? `, MODIFY ORDER BY (${renderKeyClauseColumns(def.orderBy, new Set(def.columns.map(col => col.name)))})`
    : ''
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} ADD COLUMN IF NOT EXISTS ${renderColumn(column)}${order};`
}

export function renderAlterModifyColumn(def: TableDefinition, column: ColumnDefinition): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COLUMN ${renderColumn(column)};`
}

/** Sets a column comment without restating the column's type. */
export function renderAlterCommentColumn(def: TableDefinition, column: ColumnDefinition): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} COMMENT COLUMN ${quoteIdentifier(column.name)} ${commentLiteral(column.comment ?? '')};`
}

/** MODIFY COLUMN without COMMENT keeps the old comment, so removing it needs its own statement. */
export function renderAlterRemoveColumnComment(def: TableDefinition, columnName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COLUMN ${quoteIdentifier(columnName)} REMOVE COMMENT;`
}

/**
 * Sets the comment of a table, view, materialized view or dictionary in place
 * (`''` removes it), so a comment change never recreates the object.
 */
export function renderAlterModifyComment(def: Exclude<SchemaDefinition, { kind: 'database' }>): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COMMENT ${commentLiteral(def.comment ?? '')};`
}

/**
 * MODIFY COLUMN without an expression keeps the old one, so dropping it needs an
 * explicit REMOVE. It must run before the MODIFY: in one statement ClickHouse
 * casts the retained default to the new type first, so `'abc'` -> UInt64 fails.
 */
export function renderAlterRemoveColumnExpression(
  def: TableDefinition,
  column: ColumnDefinition,
  previous: ColumnDefinition
): string | undefined {
  if (previous.default === undefined || column.default !== undefined || column.defaultKind === 'EPHEMERAL') return undefined
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COLUMN ${quoteIdentifier(column.name)} REMOVE ${previous.defaultKind ?? 'DEFAULT'};`
}

export function renderAlterDropColumn(def: TableDefinition, columnName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} DROP COLUMN IF EXISTS ${quoteIdentifier(columnName)};`
}

export function renderAlterRemoveCodec(def: TableDefinition, columnName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COLUMN ${quoteIdentifier(columnName)} REMOVE CODEC;`
}

export function renderAlterRemoveColumnTTL(def: TableDefinition, columnName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY COLUMN ${quoteIdentifier(columnName)} REMOVE TTL;`
}

export function renderAlterAddIndex(def: TableDefinition, index: SkipIndexDefinition): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} ADD INDEX IF NOT EXISTS ${renderIndex(index)};`
}

export function renderAlterDropIndex(def: TableDefinition, indexName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} DROP INDEX IF EXISTS ${quoteIdentifier(indexName)};`
}

export function renderAlterAddConstraint(def: TableDefinition, constraint: TableConstraintDefinition): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} ADD CONSTRAINT IF NOT EXISTS ${quoteIdentifier(constraint.name)} ${constraintKind(constraint)} ${withPlainQuotes(constraintExpression(constraint))};`
}

export function renderAlterDropConstraint(def: TableDefinition, constraintName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(constraintName)};`
}

export function renderAlterAddProjection(
  def: TableDefinition,
  projection: ProjectionDefinition
): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} ADD PROJECTION IF NOT EXISTS ${renderProjection(projection)};`
}

export function renderAlterDropProjection(def: TableDefinition, projectionName: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} DROP PROJECTION IF EXISTS ${quoteIdentifier(projectionName)};`
}

export function renderAlterModifySetting(
  def: TableDefinition,
  key: string,
  value: string | number | boolean
): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY SETTING ${key} = ${value};`
}

export function renderAlterResetSetting(def: TableDefinition, key: string): string {
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} RESET SETTING ${key};`
}

export function renderAlterModifySampleBy(def: TableDefinition): string {
  const columns = new Set(def.columns.map((column) => column.name))
  const action = def.sampleBy ? `MODIFY SAMPLE BY ${renderKeyClauseColumns([def.sampleBy], columns)}` : 'REMOVE SAMPLE BY'
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} ${action};`
}

export function renderAlterModifyTTL(def: TableDefinition, ttl: string | undefined): string {
  if (ttl === undefined) {
    return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} REMOVE TTL;`
  }
  return `ALTER TABLE ${renderQualifiedName(def.database, def.name)} MODIFY TTL ${withPlainQuotes(ttl)};`
}
