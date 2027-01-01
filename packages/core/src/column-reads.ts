import { parseColumnDefault } from './column-default.js'
import { EXPRESSION_KEYWORDS, LITERAL_WORDS, SPECIAL_ARGUMENT_FUNCTIONS } from './expression-keywords.js'
import { quoteIdentifier, renderIdentifier } from './identifier.js'
import type { ColumnDefinition, ColumnRenameSuggestion, SchemaDefinition, TableDefinition } from './model.js'
import { type DependencyGraph, stronglyConnectedComponents } from './object-dependencies.js'
import { type SQLToken, identifierName, isTrivia, tokenizeSQL } from './sql-lexer.js'

export type ColumnRename = Pick<ColumnRenameSuggestion, 'database' | 'table' | 'from' | 'to'>

const BINARY_OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%', '=', '<', '>'])
const PAIRED_OPERATORS: ReadonlySet<string> = new Set(['<=', '>=', '!=', '<>', '==', '||'])
const NOT_FUNCTIONS: ReadonlySet<string> = new Set(['exists', 'lambda', 'select', 'with'])
const KEYWORD_FUNCTIONS: ReadonlySet<string> = new Set([
  'array', 'ilike', 'like', 'mod', 'not', 'position', 'range', 'replace', 'substring', 'trim',
])
const TYPE_DEPTH = 32
// ClickHouse reads a column of that name where an operand is expected (`end + 1`, `THEN end`, `x AND end`).
const INFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'and', 'as', 'between', 'div', 'else', 'end', 'for', 'from', 'ilike', 'in', 'is', 'like', 'mod', 'or', 'then',
  'when',
])
// A column of that name may be the keyword instead, so the word after it keeps its read.
const PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'all', 'any', 'array', 'asc', 'ascending', 'both', 'by', 'case', 'cast', 'columns', 'date', 'delete', 'desc',
  'descending', 'disk', 'distinct', 'escape', 'except', 'exists', 'extract', 'global', 'group', 'interval', 'lambda',
  'leading', 'not', 'over', 'partition', 'position', 'recompress', 'regexp', 'select', 'set', 'substring',
  'timestamp', 'to', 'trailing', 'trim', 'volume', 'where', 'with',
])
const EXTRACT_UNITS: ReadonlySet<string> = new Set([
  'nanosecond', 'microsecond', 'millisecond', 'second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year',
])

export function columnDefaultReads(
  definitions: SchemaDefinition[],
  lambdas = false,
  columnKeyOf: (database: string, table: string, column: string) => string = (database, table, column) =>
    columnKey({ database, table }, column)
): DependencyGraph {
  const graph = new Map<string, Set<string>>()
  for (const def of definitions) {
    if (def.kind !== 'table') continue
    const keyOf = (name: string) => columnKeyOf(def.database, def.name, name)
    const names = new Set(def.columns.map((column) => column.name))
    for (const column of def.columns) {
      if (column.default === undefined) continue
      const parsed = parseColumnDefault(column.default)
      if (parsed.kind !== 'expression') continue
      const read = new Set<string>()
      const found = dottedNames(parsed.sql, names)
      for (const name of lambdas ? [...found, ...lambdaReads(parsed.sql, names)] : found) {
        if (name !== column.name) read.add(keyOf(name))
      }
      graph.set(keyOf(column.name), read)
    }
  }
  return graph
}

export function plainFacts(
  definitions: SchemaDefinition[],
  tables: ReadonlySet<string>
): { plain: Map<string, Map<string, Set<string>>>; uncertain: Set<string> } {
  const plain = new Map<string, Map<string, Set<string>>>()
  const uncertain = new Set<string>()
  for (const def of definitions) {
    if (def.kind !== 'table') continue
    const table = tableId(def.database, def.name)
    if (!tables.has(table)) continue
    const tablePlain = new Map<string, Set<string>>()
    plain.set(table, tablePlain)
    const names = new Set(def.columns.map((column) => column.name))
    for (const column of def.columns) {
      if (column.default === undefined) continue
      const parsed = parseColumnDefault(column.default)
      if (parsed.kind !== 'expression') continue
      const certain = plainReads(
        tokenizeSQL(parsed.sql).filter((token) => !isTrivia(token)),
        names
      )
      if (certain === undefined) {
        uncertain.add(table)
        continue
      }
      tablePlain.set(
        `${table}\u0000${column.name}`,
        new Set(certain.filter((name) => name !== column.name).map((name) => `${table}\u0000${name}`))
      )
    }
  }
  return { plain, uncertain }
}

export function columnStatementReads(definitions: SchemaDefinition[]): DependencyGraph {
  const graph = new Map(columnDefaultReads(definitions, false, columnObjectId))
  for (const def of definitions) {
    if (def.kind !== 'table') continue
    const names = new Set(def.columns.map((column) => column.name))
    for (const column of def.columns) {
      if (column.ttl === undefined) continue
      const id = columnObjectId(def.database, def.name, column.name)
      const reads = dottedNames(column.ttl, names).filter((name) => name !== column.name)
      graph.set(id, new Set([...(graph.get(id) ?? []), ...reads.map((name) => columnObjectId(def.database, def.name, name))]))
    }
    for (const [kind, expression] of [['ttl', def.ttl], ['sample_by', def.sampleBy]] as const) {
      if (expression === undefined) continue
      const columns = kind === 'sample_by' && names.has(expression) ? [expression] : dottedNames(expression, names)
      graph.set(tableExpressionId(kind, def.database, def.name),
        new Set(columns.map(name => columnObjectId(def.database, def.name, name))))
    }
  }
  return graph
}

/** ClickHouse stores a cycle of TTL reads, but no order adds or drops its columns whole. */
export function ttlCycleColumns(def: TableDefinition, columns: ColumnDefinition[]): Set<ColumnDefinition> {
  if (columns.every((column) => column.ttl === undefined)) return new Set()
  const reads = columnStatementReads([def])
  const position = new Map(columns.map((column, index) => [columnObjectId(def.database, def.name, column.name), index]))
  const edges = [...position.keys()].map((id) => [...(reads.get(id) ?? [])].flatMap((read) => position.get(read) ?? []))
  const cyclic = new Set(stronglyConnectedComponents(edges).filter((members) => members.length > 1).flat())
  return new Set(columns.filter((column, index) => column.ttl !== undefined && cyclic.has(index)))
}

/** Undefined when the reads are not certain: accept only forms that cannot read anything else. */
export function plainReads(tokens: SQLToken[], columns: ReadonlySet<string>): string[] | undefined {
  const reads: string[] = []
  const frames: Array<'group' | 'call' | 'cast'> = []
  const adjacent = (i: number, text?: string) => {
    const next = tokens[i + 1]
    return next !== undefined && next.start === tokens[i]?.end && (text === undefined || next.text === text)
  }
  let operand = true
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const text = token.text
    const word = token.kind === 'identifier' ? text.toLowerCase() : undefined
    if (operand) {
      if (token.kind === 'number' || token.kind === 'string') operand = false
      else if ((word === 'x' || word === 'b') && tokens[i + 1]?.kind === 'string' && adjacent(i)) {
        i += 1
        operand = false
      } else if (word !== undefined && LITERAL_WORDS.has(word)) operand = false
      else if (word !== undefined && tokens[i + 1]?.text === '(') {
        if (NOT_FUNCTIONS.has(word) || SPECIAL_ARGUMENT_FUNCTIONS.has(word)) return undefined
        if (EXPRESSION_KEYWORDS.has(word) && word !== 'cast' && !KEYWORD_FUNCTIONS.has(word)) return undefined
        i += 1
        if (tokens[i + 1]?.text === ')') {
          i += 1
          operand = false
        } else frames.push(word === 'cast' ? 'cast' : 'call')
      } else if (word === 'not' && !columns.has(text)) {
        // Unary NOT; the operand follows.
      } else if (word !== undefined && EXPRESSION_KEYWORDS.has(word)) {
        return undefined
      } else if (token.kind === 'identifier' || token.kind === 'quoted_identifier') {
        const name = identifierName(token)
        if (name === undefined || !columns.has(name)) return undefined
        // ALTER's cycle check reads a quoted `true`, `false`, `inf`, `nan` or `infinity` as a literal and a quoted `not` as NOT, where CREATE reads the column.
        const lower = name.toLowerCase()
        if (lower === 'not' || (lower !== 'null' && LITERAL_WORDS.has(lower))) return undefined
        reads.push(name)
        operand = false
      } else if (text === '(') frames.push('group')
      else if (text !== '-' && text !== '+') return undefined
      continue
    }
    if (text === ')') {
      if (frames.pop() === undefined) return undefined
    } else if (text === ',') {
      const top = frames.length - 1
      if (top < 0 || frames[top] === 'group') return undefined
      frames[top] = 'call'
      operand = true
    } else if (word === 'as' && frames[frames.length - 1] === 'cast') {
      const end = parseType(tokens, i + 1)
      if (end === -1 || tokens[end]?.text !== ')') return undefined
      i = end
      frames.pop()
    } else if ((word === 'and' || word === 'or') && !columns.has(text)) operand = true
    else if (text === ':' && adjacent(i, ':')) {
      const end = parseType(tokens, i + 2)
      if (end === -1) return undefined
      i = end - 1
    } else if (token.kind === 'punctuation' && PAIRED_OPERATORS.has(text + (tokens[i + 1]?.text ?? '')) && adjacent(i)) {
      i += 1
      operand = true
    } else if (text === '-' && adjacent(i, '>')) return undefined
    else if (token.kind === 'punctuation' && BINARY_OPERATORS.has(text)) operand = true
    else return undefined
  }
  return !operand && frames.length === 0 ? reads : undefined
}

function parseType(tokens: SQLToken[], at: number, depth = 0): number {
  if (depth > TYPE_DEPTH || tokens[at]?.kind !== 'identifier') return -1
  if (tokens[at + 1]?.text !== '(') return at + 1
  let j = at + 2
  for (;;) {
    const token = tokens[j]
    if (token?.kind === 'number') j += 1
    else if (token?.text === '-' && tokens[j + 1]?.kind === 'number') j += 2
    else if (token?.kind === 'string') {
      j += 1
      if (tokens[j]?.text === '=') {
        j += 1
        if (tokens[j]?.text === '-') j += 1
        if (tokens[j]?.kind !== 'number') return -1
        j += 1
      }
    } else if (token?.kind === 'quoted_identifier' && tokens[j + 1]?.kind === 'identifier') {
      j = parseType(tokens, j + 1, depth + 1)
      if (j === -1) return -1
    } else {
      j = parseType(tokens, j, depth + 1)
      if (j === -1) return -1
      if (tokens[j]?.kind === 'identifier') j = parseType(tokens, j, depth + 1)
      if (j === -1) return -1
    }
    if (tokens[j]?.text === ')') return j + 1
    if (tokens[j]?.text !== ',') return -1
    j += 1
  }
}

/** Like ClickHouse, a run of dotted names reads its longest leading part that is a column: `n.x`, else `n`. */
export function dottedNames(sql: string, columns: ReadonlySet<string>): string[] {
  return namesRead(
    tokenizeSQL(sql).filter((token) => !isTrivia(token)),
    columns
  )
}

/** `onPart` gets each column that is read only in part, as in `a.keys`. */
export function renameReads(
  sql: string,
  columns: ReadonlySet<string>,
  names: ReadonlyMap<string, string>,
  onPart?: (column: string) => void
): string {
  const tokens = tokenizeSQL(sql).filter((token) => !isTrivia(token))
  let result = ''
  let copied = 0
  namesRead(tokens, columns, (name, first, last) => {
    const to = names.get(name)
    const [start, end] = [tokens[first], tokens[last]]
    if (to === undefined || !start || !end) return
    result += sql.slice(copied, start.start) + (start.kind === 'quoted_identifier' ? quoteIdentifier(to) : renderIdentifier(to))
    copied = end.end
    if (tokens[last + 1]?.text === '.' && tokens[last + 2]?.kind !== 'number') onPart?.(name)
  })
  return result + sql.slice(copied)
}

function namesRead(
  tokens: SQLToken[],
  columns: ReadonlySet<string>,
  onRead?: (name: string, first: number, last: number) => void
): string[] {
  const skipped = notColumnNames(tokens)
  const found: string[] = []
  const keywords = keywordNames(tokens, columns, skipped)
  let i = 0
  while (i < tokens.length) {
    const first = i
    const run: string[] = []
    // `t.1.a.b` reads only `t`.
    let element = false
    for (let name = identifierName(tokens[i]!); name !== undefined; ) {
      if (!element) run.push(name)
      i += 1
      if (tokens[i]?.text !== '.') break
      const next = tokens[i + 1]
      if (next?.kind === 'number') element = true
      name = next === undefined ? undefined : next.kind === 'number' ? next.text : identifierName(next)
      if (name !== undefined) i += 1
    }
    if (run.length === 0) i += 1
    if (tokens[i]?.text === '(' || skipped.has(first) || keywords.has(first)) continue
    for (let start = 0; start < run.length; start += 1) {
      const name = longestColumnPrefix(run.slice(start), columns)
      if (name === undefined) continue
      found.push(name)
      let end = start + 1
      while (run.slice(start, end).join('.') !== name) end += 1
      onRead?.(name, first + 2 * start, first + 2 * (end - 1))
      break
    }
  }
  return found
}

export function longestColumnPrefix(parts: string[], columns: Pick<ReadonlySet<string>, 'has'>): string | undefined {
  for (let end = parts.length; end > 0; end -= 1) {
    const name = parts.slice(0, end).join('.')
    if (columns.has(name)) return name
  }
  return undefined
}

export function notColumnNames(tokens: SQLToken[]): Set<number> {
  const skipped = new Set<number>()
  const isPair = (i: number, first: string, second: string) => {
    const a = tokens[i]
    const b = tokens[i + 1]
    return a?.text === first && b?.text === second && a.end === b.start
  }
  const isName = (i: number) => {
    const token = tokens[i]
    return token !== undefined && identifierName(token) !== undefined
  }
  const skip = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) skipped.add(i)
  }
  tokens.forEach((token, i) => {
    if (isPair(i, '-', '>')) {
      const params = lambdaParameters(tokens, i)
      if (params === undefined) return
      skip(params.from, i)
      const end = groupEnd(tokens, i + 2)
      for (let j = i + 2; j < end; j += 1) {
        const name = identifierName(tokens[j]!)
        if (name === undefined || !params.names.has(name) || tokens[j - 1]?.text === '.') continue
        skipped.add(j)
        while (tokens[j + 1]?.text === '.' && isName(j + 2)) {
          j += 2
          skipped.add(j)
        }
      }
    } else if (isPair(i, ':', ':')) {
      if (!isName(i + 2)) return
      skip(i + 2, tokens[i + 3]?.text === '(' ? closingParen(tokens, i + 3) + 1 : i + 3)
    } else if (token.kind === 'identifier' && token.text.toLowerCase() === 'cast' && tokens[i + 1]?.text === '(') {
      const close = closingParen(tokens, i + 1)
      let depth = 0
      for (let j = i + 2; j < close; j += 1) {
        const inner = tokens[j]!
        if (inner.text === '(' || inner.text === '[' || inner.text === '{') depth += 1
        else if (inner.text === ')' || inner.text === ']' || inner.text === '}') depth -= 1
        else if (depth === 0 && inner.kind === 'identifier' && inner.text.toLowerCase() === 'as') {
          skip(j, close)
          break
        }
      }
    }
  })
  return skipped
}

function lambdaParameters(tokens: SQLToken[], arrow: number): { names: Set<string>; from: number } | undefined {
  const before = tokens[arrow - 1]
  if (before === undefined) return undefined
  const single = identifierName(before)
  if (single !== undefined) return { names: new Set([single]), from: arrow - 1 }
  if (before.text !== ')') return undefined
  const names = new Set<string>()
  for (let j = arrow - 2; j >= 0; j -= 2) {
    const name = identifierName(tokens[j]!)
    if (name === undefined) return undefined
    names.add(name)
    const separator = tokens[j - 1]?.text
    if (separator === '(') return { names, from: j - 1 }
    if (separator !== ',') return undefined
  }
  return undefined
}

/** ALTER's check for cyclic defaults (code 174) reads a lambda's parameters as columns, even one its body never uses. */
function lambdaReads(sql: string, columns: ReadonlySet<string>): string[] {
  const tokens = tokenizeSQL(sql).filter((token) => !isTrivia(token))
  const found: string[] = []
  tokens.forEach((token, i) => {
    const next = tokens[i + 1]
    if (token.text !== '-' || next?.text !== '>' || token.end !== next.start) return
    const params = lambdaParameters(tokens, i)
    if (params === undefined) return
    for (const name of params.names) if (columns.has(name)) found.push(name)
    const end = groupEnd(tokens, i + 2)
    for (let j = i + 2; j < end; j += 1) {
      const name = identifierName(tokens[j]!)
      if (name === undefined || !params.names.has(name) || tokens[j - 1]?.text === '.') continue
      const run = [name]
      for (let part = tokens[j + 2]; tokens[j + 1]?.text === '.' && part !== undefined; part = tokens[j + 2]) {
        const partName = identifierName(part)
        if (partName === undefined) break
        run.push(partName)
        j += 2
      }
      const column = longestColumnPrefix(run, columns)
      if (column !== undefined) found.push(column)
    }
  })
  return found
}

function groupEnd(tokens: SQLToken[], from: number): number {
  let depth = 0
  for (let j = from; j < tokens.length; j += 1) {
    const text = tokens[j]!.text
    if (text === '(' || text === '[' || text === '{') depth += 1
    else if (text === ')' || text === ']' || text === '}') {
      if (depth === 0) return j
      depth -= 1
    } else if (text === ',' && depth === 0) return j
  }
  return tokens.length
}

function closingParen(tokens: SQLToken[], open: number): number {
  let depth = 0
  for (let j = open; j < tokens.length; j += 1) {
    const text = tokens[j]!.text
    if (text === '(') depth += 1
    else if (text === ')') {
      depth -= 1
      if (depth === 0) return j
    }
  }
  return tokens.length
}

/** When the position of a word is unclear, its read stays. */
function keywordNames(tokens: SQLToken[], columns: ReadonlySet<string>, skipped: ReadonlySet<number>): Set<number> {
  const keywords = new Set<number>()
  const bare = (i: number) => (tokens[i]?.kind === 'identifier' ? tokens[i]!.text.toLowerCase() : undefined)
  const assigned = (i: number) => tokens[i + 1]?.text === '=' && tokens[i + 2]?.text !== '='
  let state: 'operand' | 'ended' | 'unknown' = 'operand'
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const word = bare(i)
    const name = identifierName(token)
    if (token.kind === 'number' || token.kind === 'string') state = 'ended'
    else if (token.kind === 'punctuation') {
      if (token.text === ')' || token.text === ']' || token.text === '}') state = 'ended'
      else if (token.text !== '.') state = 'operand'
    } else if (name === undefined) state = 'unknown'
    else if (skipped.has(i)) state = 'unknown'
    else if (tokens[i + 1]?.text === '(') continue
    else if (tokens[i - 1]?.text === '.' || tokens[i + 1]?.text === '.') state = 'unknown'
    // A word before a single `=` may be the column a TTL's `SET col = …` assigns.
    else if (word !== undefined && LITERAL_WORDS.has(word) && !assigned(i)) {
      keywords.add(i)
      state = 'ended'
    } else if (word === 'not' && !assigned(i)) {
      keywords.add(i)
    } else if (word === 'case' && !columns.has(token.text)) {
      keywords.add(i)
      if (bare(i + 1) === 'when') {
        i += 1
        keywords.add(i)
      }
      state = 'unknown'
    } else if (word !== undefined && INFIX_KEYWORDS.has(word) && state === 'ended') {
      keywords.add(i)
      state = word === 'end' ? 'ended' : 'operand'
      const alias = tokens[i + 1]
      const after = tokens[i + 2]?.text
      if (word === 'as' && alias !== undefined && identifierName(alias) !== undefined && !skipped.has(i + 1) && after !== '.' && after !== '(') {
        i += 1
        keywords.add(i)
        state = 'ended'
      }
    } else if (tokens[i - 1]?.text === '(' && bare(i - 2) === 'extract' && EXTRACT_UNITS.has(word ?? '') && bare(i + 1) === 'from')
      state = 'ended'
    else state = state === 'operand' && columns.has(name) && !PREFIX_KEYWORDS.has(word ?? '') ? 'ended' : 'unknown'
  }
  return keywords
}

export function columnKey(table: { database: string; table: string }, column: string): string {
  return `table:${table.database}.${table.table}:column:${column}`
}

// Operation keys can collide: table `t:column:x` and column `x:column:a` of `t` give the same key.
export function columnObjectId(database: string, table: string, column: string): string {
  return JSON.stringify(['column', database, table, column])
}

export function tableExpressionId(kind: 'ttl' | 'sample_by', database: string, table: string): string {
  return JSON.stringify([kind, database, table])
}

export function renameObjectId(rename: ColumnRename): string {
  return JSON.stringify(['rename', rename.database, rename.table, rename.from, rename.to])
}

export function objectTable(id: string): string {
  const [, ...rest]: string[] = JSON.parse(id)
  return JSON.stringify(rest.slice(0, 2))
}

export function tableId(database: string, table: string): string {
  return `${database}\u0000${table}`
}

export function columnRenameKey(rename: ColumnRename): string {
  return `table:${rename.database}.${rename.table}:column_rename:${rename.from}:${rename.to}`
}
