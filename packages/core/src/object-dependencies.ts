import { definitionKey } from './canonical.js'
import { parseColumnDefault } from './column-default.js'
import { engineName } from './engine.js'
import type { DictionaryDefinition, SchemaDefinition, TableDefinition } from './model.js'
import { identifierName, isTrivia, stringLiteralValue, tokenizeSQL, type SQLToken } from './sql-lexer.js'

/** Definition key → keys of the other definitions in the same set it references. */
export type DependencyGraph = ReadonlyMap<string, ReadonlySet<string>>

interface ObjectReference {
  database: string
  name: string
  unqualified?: boolean
}

interface LoadSources {
  definitions: ObjectReference[]
  conservative: boolean
}

/** One parenthesis or bracket level of a SQL text; the whole text is the outermost level. */
interface QueryScope {
  /** The level holds a query, so `FROM`/`JOIN` name tables here. */
  query: boolean
  /** What a comma adds here: a table in a FROM list, a column after `USING a` or ARRAY JOIN. */
  commaAdds?: 'table' | 'column'
  /** CTE names declared by this level's WITH list so far. */
  cteNames: Set<string>
  /** Literal aliases (`WITH (1, 2) AS ids`) declared by this level's WITH list so far. */
  literalAliases: Set<string>
  /** The first token of the WITH entry being read. */
  entryAt?: number
  /** Inside `position(`, before its first `IN` or comma. */
  position?: boolean
  /** This level's WITH list, from `WITH` to its SELECT. */
  withList: 'none' | 'open' | 'recursive'
  /** A CTE whose body opens at token `bodyAt`; its name is declared when that body closes. */
  pendingCte?: { name: string; bodyAt: number }
  /** On a CTE body: the name the enclosing level declares when this body closes. */
  declaresOnClose?: string
}

// Functions whose first argument names a dictionary or Join table, plus the
// dictionary() table function.
const OBJECT_NAME_FUNCTION = /^(dictGet\w*|dictHas|dictIsIn|joinGet|joinGetOrNull|dictionary)$/i
// Table functions that find their tables by name or pattern.
const INDIRECT_TABLE_FUNCTION = /^(merge|cluster(AllReplicas)?|remote(Secure)?)$/i
// `WITH TOTALS`, `WITH ROLLUP`, `WITH CUBE`, `WITH FILL` and `WITH TIES` are
// modifiers, not the start of a WITH list.
const WITH_MODIFIER = /^(totals|rollup|cube|fill|ties)$/i
// The words a WITH list can follow, besides `(` and the start of the query.
const BEFORE_WITH_LIST = /^(\(|union|except|intersect|all|distinct)$/i
// After these words comes an operand or a name, never a clause.
const BEFORE_NAME = /^(as|from|join|using|on|and|or|not|in|is|like|ilike|between|case|when|then|else|div|mod)$/
// The clauses after a FROM list that can hold commas, matched on three words.
// ClickHouse accepts most keywords as names (`app.settings`, `t AS group`), and
// missing a bare table is worse than reading one too many, so doubt keeps the list open.
const AFTER_FROM_LIST = /^(select (?![.,=)]? )|(group|order) by |settings .* =$|window .* as$|limit [\d({-]|(union|except|intersect) (all|distinct|select|with|from|\() )/
// `USING a, b`, not `USING (a, b)`.
const USING_COLUMN = /^using [\w`"]/

function overlayMatches(sources: string[], snapshot: SchemaDefinition[]): Map<string, string> {
  const matches = new Map<string, string>()
  for (const source of sources) {
    for (const object of snapshot) {
      if (object.kind !== 'database' && object.database === source && !matches.has(object.name)) {
        matches.set(object.name, definitionKey(object))
      }
    }
  }
  return matches
}

/**
 * Edges from every definition to the definitions it reads, restricted to the
 * given set. Expects canonical definitions (`canonicalizeDefinitions`).
 * `renamed` maps names from before a rename to the renamed definitions' keys.
 */
export function buildDependencyGraph(
  next: SchemaDefinition[],
  purpose: 'order' | 'validate' = 'order',
  previous: SchemaDefinition[] = [],
  renamed: ReadonlyMap<string, string> = new Map(),
): DependencyGraph {
  const definitions = previous.length ? [...previous, ...next] : next
  const keysByName = new Map<string, string[]>()
  const objects = definitions.filter((def) => def.kind !== 'database')
  for (const def of objects) {
    const name = `${def.database}.${def.name}`
    keysByName.set(name, [...(keysByName.get(name) ?? []), definitionKey(def)])
  }
  for (const [name, key] of renamed) {
    keysByName.set(name, [...(keysByName.get(name) ?? []), key])
  }

  // A new first match can hide the source a load needs before it runs.
  const aliases: ObjectReference[] = []
  for (const def of definitions) {
    if (def.kind !== 'database' || !def.engine || engineName(def.engine) !== 'Overlay') continue
    const sources = significantTokens(def.engine).slice(2, -1)
      .map((token) => stringLiteralValue(token) ?? identifierName(token))
      .filter((source) => source !== undefined)
    for (const snapshot of [previous, next]) {
      for (const [name, key] of overlayMatches(sources, snapshot)) {
        const alias = `${def.name}.${name}`
        if (!keysByName.has(alias)) aliases.push({ database: def.name, name })
        keysByName.set(alias, [...(keysByName.get(alias) ?? []), key])
      }
    }
  }

  // Engine creation alone doesn't need its backing tables, but a load through it does.
  const sources = objects.some((def) => def.kind === 'table' && def.as)
    ? { definitions: [...objects, ...aliases], conservative: purpose === 'validate' } : undefined
  const graph = new Map<string, Set<string>>()
  for (const def of definitions) {
    const key = definitionKey(def)
    const edges = new Set<string>()
    for (const ref of definitionReferences(def, sources)) {
      for (const target of keysByName.get(`${ref.database}.${ref.name}`) ?? []) {
        if (target !== key) edges.add(target)
      }
    }
    graph.set(key, edges)
  }
  return graph
}

/**
 * Stable topological order. Items whose prerequisites are all placed keep their
 * input order; an item moves behind every prerequisite found in `items`.
 * Members of a dependency cycle stay together in input order, and whatever
 * depends on the cycle comes after all of them.
 */
export function orderByDependencies<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  prerequisitesOf: (key: string) => Iterable<string>
): T[] {
  const indexesByKey = new Map<string, number[]>()
  items.forEach((item, index) => {
    const key = keyOf(item)
    indexesByKey.set(key, [...(indexesByKey.get(key) ?? []), index])
  })
  const prerequisites = items.map((item, index) => {
    const found = new Set<number>()
    for (const key of prerequisitesOf(keyOf(item))) {
      for (const other of indexesByKey.get(key) ?? []) {
        if (other !== index) found.add(other)
      }
    }
    return [...found]
  })

  const components = stronglyConnectedComponents(prerequisites)
  const componentOf = new Array<number>(items.length)
  components.forEach((members, component) => {
    for (const member of members) componentOf[member] = component
  })

  const placed = new Set<number>()
  const ordered: T[] = []
  // Components sorted by their earliest member keep cycle-free input order.
  const pending = components
    .map((members, component) => ({ component, members: [...members].sort((a, b) => a - b) }))
    .sort((a, b) => (a.members[0] ?? 0) - (b.members[0] ?? 0))
  while (pending.length > 0) {
    const readyAt = pending.findIndex(({ component, members }) =>
      members.every((member) =>
        (prerequisites[member] ?? []).every(
          (other) => componentOf[other] === component || placed.has(componentOf[other] ?? -1)
        )
      )
    )
    const next = pending[readyAt]
    if (next === undefined) {
      throw new Error('orderByDependencies: no component is ready, but the component graph is acyclic')
    }
    pending.splice(readyAt, 1)
    placed.add(next.component)
    for (const member of next.members) {
      const item = items[member]
      if (item !== undefined) ordered.push(item)
    }
  }
  return ordered
}

/** Reverses every edge: key → keys of the definitions that reference it. */
export function invertDependencyGraph(graph: DependencyGraph): DependencyGraph {
  const inverted = new Map<string, Set<string>>()
  for (const [key, targets] of graph) {
    for (const target of targets) {
      inverted.set(target, (inverted.get(target) ?? new Set<string>()).add(key))
    }
  }
  return inverted
}

/**
 * `tables` (`database.name`), the definitions that read or write one of them, directly or through
 * others, and every view whose SQL leaves open what it reads.
 */
export function relatedDefinitions(definitions: SchemaDefinition[], tables: readonly string[]): SchemaDefinition[] {
  const known = new Set(definitions.flatMap((def) => (def.kind === 'database' ? [] : [`${def.database}.${def.name}`])))
  const related = new Set(definitions.filter((def) =>
    def.kind === 'table' ? tables.includes(`${def.database}.${def.name}`) || isIndirectLoadEngine(def.engine) || engineName(def.engine) === 'Alias'
      : (def.kind === 'view' || def.kind === 'materialized_view') && readsUnknownObject(def.as, known)
  ).map(definitionKey))
  const readers = invertDependencyGraph(buildDependencyGraph(definitions))
  // The loop also visits the keys it adds.
  for (const key of related) for (const reader of readers.get(key) ?? []) related.add(reader)
  return definitions.filter((def) => related.has(definitionKey(def)))
}

function readsUnknownObject(sql: string, known: ReadonlySet<string>): boolean {
  const tokens = significantTokens(sql)
  const tableAt: number[] = []
  sqlReferences(sql, '', undefined, tableAt)
  const isUnknown = (ref: ObjectReference | undefined) => !ref || !known.has(`${ref.database}.${ref.name}`)
  return hasUnqualifiedReference(sql) ||
    // A table function, or a table outside the schema.
    tableAt.some((i) => tokens[i + 1]?.text === '(' || (tokens[i + 1]?.text === '.' && isUnknown(qualifiedReference(tokens, i)))) ||
    tokens.some((token, i) => OBJECT_NAME_FUNCTION.test(identifier(token)) && tokens[i + 1]?.text === '(' &&
      isUnknown(objectNameArgument(tokens, i, '') ?? qualifiedReference(tokens, i + 2)))
}

function definitionReferences(def: SchemaDefinition, sources?: LoadSources): ObjectReference[] {
  if (def.kind === 'database') return []
  if (def.kind === 'view') return selectReferences(def.as, def.database, sources)
  if (def.kind === 'materialized_view') {
    return [...selectReferences(def.as, def.database, sources), def.to, ...(def.refresh?.dependsOn ?? [])]
  }
  if (def.kind === 'table') return tableReferences(def, sources)
  return dictionarySourceReferences(def, sources)
}

// Column default expressions, such as `{ expression: "dictGet('db.dict', 'name', id)" }`.
function tableReferences(def: TableDefinition, sources?: LoadSources): ObjectReference[] {
  const defaults = def.columns.flatMap((column) => {
    if (column.default === undefined) return []
    const parsed = parseColumnDefault(column.default)
    return parsed.kind === 'expression' ? sqlReferences(parsed.sql, def.database, sources) : []
  })
  if (sources && isIndirectLoadEngine(def.engine)) {
    defaults.push(...indirectSources(significantTokens(def.engine), 0, sources))
  }
  return def.as ? [...defaults, ...selectReferences(def.as, def.database, sources)] : defaults
}

// Initial SELECTs and view bodies bind unqualified names in the connection
// database at creation. Offline load planning doesn't know that database.
function selectReferences(sql: string, database: string, sources?: LoadSources): ObjectReference[] {
  if (!sources?.conservative) return sqlReferences(sql, database, sources)
  return sqlReferences(sql, '', sources).flatMap((ref) =>
    ref.database ? [ref] : sources.definitions.filter((source) => source.name === ref.name)
  )
}

function identifier(token: SQLToken | undefined): string {
  return token ? identifierName(token) ?? '' : ''
}

export function isIndirectLoadEngine(engine: string): boolean {
  return /^(Distributed|Merge|Buffer)$/i.test(identifier(significantTokens(engine)[0]))
}

// Only inspect the source arguments. Unknown expressions widen the candidate set.
function indirectSources(tokens: SQLToken[], at: number, sources: LoadSources): ObjectReference[] {
  const kind = identifier(tokens[at]).toLowerCase()
  const merge = kind === 'merge'
  const offset = merge || kind === 'buffer' ? 0 : 1
  const args: (string | undefined)[] = []
  for (let i = at + 2; i < tokens.length && args.length < offset + 2; i++) {
    const start = i
    while (i < tokens.length && tokens[i]?.text !== ',' && tokens[i]?.text !== ')') {
      if (tokens[i]?.text === '(') i = closingParenthesis(tokens, i)
      i++
    }
    const qualified = i === start + 3 && offset && args.length === offset && qualifiedReference(tokens, start)
    if (qualified) return [qualified]
    const token = tokens[start]
    args.push(token && i === start + 1 ? stringLiteralValue(token) ?? identifierName(token) : undefined)
    if (tokens[i]?.text !== ',') break
  }
  const database = args[offset]
  const name = args[offset + 1]
  const candidates = sources.conservative ? sources.definitions : []
  if (merge) {
    const single = args.length === 1
    const pattern = single ? database : name
    const exact = pattern === undefined ? undefined : simpleMergePattern(pattern)
    // Merge discovers tables at execution. A name match alone does not require
    // a future reader of this load to exist before it.
    const matches = exact ? (value: string) => exact.test(value) : mergeMatcher(pattern)
    return candidates.filter((ref) => (single || !database || ref.database === database) && matches(ref.name))
  }
  if (offset && kind !== 'distributed') {
    if (!database) return candidates
    if (database.includes('.')) {
      const target = parseObjectName(database, '')
      return target ? [target] : candidates
    }
    if (args.length === 2) return candidates.filter((ref) => ref.name === database)
  }
  if (database && name) return [{ database, name }]
  return candidates.filter((ref) => (!database || ref.database === database) && (!name || ref.name === name))
}

// Restrict JS matching to a literal with one digit run or a single group
// of literal alternatives. Everything else uses conservative matching below.
function simpleMergePattern(pattern: string): RegExp | undefined {
  const digits = /^\^?\w*(?:(?:\[0-9\]|\\d)(?:\{\d{1,3}\}|[+*?])?)?\$?$/
  const alternatives = /^\^?\w*\(\w+(?:\|\w+)+\)\$?$/
  return digits.test(pattern) || alternatives.test(pattern) ? new RegExp(pattern) : undefined
}

// ClickHouse uses RE2. Only narrow by a required literal, never run arbitrary
// patterns through JavaScript's backtracking regex engine.
function mergeMatcher(pattern = ''): (name: string) => boolean {
  if (pattern.includes('|')) return () => true
  const anchored = pattern.startsWith('^')
  const body = anchored ? pattern.slice(1) : pattern
  let literal = /^[a-zA-Z0-9_]+/.exec(body)?.[0] ?? ''
  const tail = body.slice(literal.length)
  if (tail === '$') return anchored ? (name) => name === literal : (name) => name.endsWith(literal)
  if (/^[*?{]/.test(tail)) literal = literal.slice(0, -1)
  return anchored ? (name) => name.startsWith(literal) : (name) => name.includes(literal)
}

// SOURCE(CLICKHOUSE(... TABLE 't' DB 'd' ...)) or SOURCE(CLICKHOUSE(... QUERY '...' ...)).
function dictionarySourceReferences(def: DictionaryDefinition, sources?: LoadSources): ObjectReference[] {
  const tokens = significantTokens(def.source)
  if (!/^clickhouse$/i.test(identifier(tokens[0])) || tokens[1]?.text !== '(') return []
  const params = new Map<string, string>()
  for (let i = 2; i + 1 < tokens.length; i += 1) {
    const key = tokens[i]
    const value = tokens[i + 1]
    if (key?.kind !== 'identifier' || !value) continue
    const text = stringLiteralValue(value)
    if (text !== undefined) params.set(key.text.toUpperCase(), text)
  }
  const query = params.get('QUERY')
  if (query !== undefined) return sqlReferences(query, def.database, sources)
  const table = params.get('TABLE')
  if (table === undefined) return []
  return [{ database: params.get('DB') ?? def.database, name: table }]
}

/**
 * Objects a SQL query or expression reads: qualified `db.name` pairs anywhere,
 * the name argument of dictGet-family/joinGet/dictionary(), and unqualified
 * FROM/JOIN targets, resolved against `ownDatabase` unless a CTE in scope has
 * that name. `tableAt` receives the index of each token where a table can be named.
 */
function sqlReferences(sql: string, ownDatabase: string, sources?: LoadSources, tableAt?: number[]): ObjectReference[] {
  const tokens = significantTokens(sql)
  const level = (query: boolean): QueryScope => ({ query, cteNames: new Set(), literalAliases: new Set(), withList: 'none' })
  const root = level(true)
  const scopes = [root]
  const references: ObjectReference[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i]?.text
    const scope = scopes[scopes.length - 1] ?? root
    if (text === '[') {
      scopes.push(level(false))
      continue
    }
    if (text === '(') {
      // Only a comma leads back from USING or ARRAY JOIN: `USING a, (c JOIN d)`.
      const listsTables = scope.commaAdds === 'table'
        ? /^[,(]$/.test(word(tokens, i - 1)) || opensTables(tokens, i - 1)
        : scope.commaAdds === 'column' && word(tokens, i - 1) === ','
      const query = opensTables(tokens, i + 1) ||
        (/^(select|with)$/.test(word(tokens, i + 1)) && !(listsTables && startsWithTable(tokens, i + 1)))
      // A CTE's column list is a parenthesis of its own; only the body declares.
      const declaresOnClose = scope.pendingCte?.bodyAt === i ? scope.pendingCte.name : undefined
      if (declaresOnClose !== undefined) scope.pendingCte = undefined
      // FROM (a JOIN b): the parenthesis holds tables, starting with its first name.
      const tableList = !query && listsTables
      if (listsTables) scope.commaAdds = 'table'
      scopes.push({
        ...level(query || tableList), declaresOnClose, commaAdds: tableList ? 'table' : undefined,
        position: /^position$/i.test(identifier(tokens[i - 1])),
      })
      const first = tableList ? unqualifiedTableTarget(tokens, i, ownDatabase, scopes, tableAt) : undefined
      if (first) references.push(first)
      continue
    }
    if (text === ')' || text === ']') {
      if (scopes.length === 1) continue
      scopes.pop()
      const declared = scope.declaresOnClose
      if (declared !== undefined) (scopes[scopes.length - 1] ?? root).cteNames.add(declared)
      continue
    }
    trackWithList(tokens, i, scope)
    if (sources && tokens[i + 1]?.text === '(' && INDIRECT_TABLE_FUNCTION.test(identifier(tokens[i]))) {
      references.push(...indirectSources(tokens, i, sources))
    }
    const found = [
      qualifiedReference(tokens, i),
      objectNameArgument(tokens, i, ownDatabase),
      unqualifiedTableTarget(tokens, i, ownDatabase, scopes, tableAt),
    ]
    for (const reference of found) {
      if (reference) references.push(reference)
    }
  }
  return references
}

// `WITH a AS (…), b AS (…) SELECT …` declares the CTEs `a` and `b` for this
// level and every level inside it. Each name takes effect when its body
// closes: a CTE body that names its own CTE reads the real object, and only
// `WITH RECURSIVE` lets a body see its own name. The list ends at the level's
// SELECT, so a later `WINDOW w AS (…)` declares nothing.
function trackWithList(tokens: SQLToken[], i: number, scope: QueryScope): void {
  const token = tokens[i]
  if (!token) return
  const keyword = token.kind === 'identifier' ? token.text.toLowerCase() : ''
  const next = tokens[i + 1]?.text ?? ''
  if (keyword === 'with' || token.text === ',') scope.entryAt = i + 1
  if (keyword === 'with') {
    if (WITH_MODIFIER.test(next)) scope.withList = 'none'
    // A column can be named `with`.
    else if (i === 0 || BEFORE_WITH_LIST.test(tokens[i - 1]?.text ?? '')) scope.withList = /^recursive$/i.test(next) ? 'recursive' : 'open'
    return
  }
  if (keyword === 'select') {
    scope.withList = 'none'
    return
  }
  const name = identifierName(token)
  if (name === undefined || scope.withList === 'none') return
  if (keyword === 'as' && /^(,|select)$/i.test(tokens[i + 2]?.text ?? '') && isLiteral(tokens.slice(scope.entryAt, i))) {
    scope.literalAliases.add(identifier(tokens[i + 1]))
    return
  }
  const previous = tokens[i - 1]?.text.toLowerCase()
  const startsEntry = previous === 'with' || previous === 'recursive' || previous === ','
  const bodyAt = startsEntry ? cteBodyStart(tokens, i + 1) : undefined
  if (bodyAt === undefined) return
  if (scope.withList === 'recursive') scope.cteNames.add(name)
  else scope.pendingCte = { name, bodyAt }
}

// ClickHouse 26.3 substitutes only literal aliases before it binds an `IN`
// operand to a table. A computed alias loses to a table there, but not on 26.12.
function isLiteral(tokens: SQLToken[]): boolean {
  const shape = tokens.map(({ kind, text }) => (kind === 'number' || kind === 'string' || /^null$/i.test(text) ? '1' : text)).join('')
  // An operator or an index, as in `1 - 2` and `[1][1]`, puts two of these side by side.
  return /^[-1,()[\]]+$/.test(shape) && !/[1)\]][-1([]|-[^1]|[([,][,)\]]/.test(shape)
}

// The `(` that opens a CTE body, after the CTE name: an optional column list
// `(a, b)`, `AS`, an optional `MATERIALIZED`, then the body. Anything else,
// such as `lower(x) AS alias`, is an expression alias, not a CTE.
function cteBodyStart(tokens: SQLToken[], afterName: number): number | undefined {
  let i = tokens[afterName]?.text === '(' ? closingParenthesis(tokens, afterName) + 1 : afterName
  if (!/^as$/i.test(tokens[i]?.text ?? '')) return undefined
  i += 1
  if (/^materialized$/i.test(tokens[i]?.text ?? '')) i += 1
  return tokens[i]?.text === '(' ? i : undefined
}

// Index of the `)` matching the `(` at `open`, or past the end when unbalanced.
function closingParenthesis(tokens: SQLToken[], open: number): number {
  let depth = 0
  for (let i = open; i < tokens.length; i += 1) {
    const text = tokens[i]?.text
    if (text === '(') depth += 1
    else if (text === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return tokens.length
}

// `db.name`, with bare or quoted parts and any comments around the dot. A pair
// right after another dot is a column path (`db.t.col`), not an object.
function qualifiedReference(tokens: SQLToken[], i: number): ObjectReference | undefined {
  const first = tokens[i]
  const second = tokens[i + 2]
  if (!first || !second || tokens[i + 1]?.text !== '.' || tokens[i - 1]?.text === '.') return undefined
  const database = identifierName(first)
  const name = identifierName(second)
  return database === undefined || name === undefined ? undefined : { database, name }
}

// The first argument of dictGet and the other OBJECT_NAME_FUNCTION calls: a
// string (`dictGet('db.dict', …)`) or a bare or quoted name (`dictGet(dict, …)`).
// ClickHouse resolves an unqualified one against the current database; a
// qualified `db.dict` is found as a pair.
function objectNameArgument(tokens: SQLToken[], i: number, ownDatabase: string): ObjectReference | undefined {
  const token = tokens[i]
  if (!OBJECT_NAME_FUNCTION.test(identifier(token))) return undefined
  const argument = tokens[i + 2]
  if (tokens[i + 1]?.text !== '(' || !argument) return undefined
  const value = stringLiteralValue(argument)
  if (value !== undefined) return parseObjectName(value, ownDatabase)
  const name = identifierName(argument)
  const after = tokens[i + 3]?.text
  return name !== undefined && (after === ',' || after === ')') ? { database: ownDatabase, name, unqualified: true } : undefined
}

// The token's text in lower case. A quoted name keeps its quotes, so it never equals a keyword.
function word(tokens: SQLToken[], i: number): string {
  return tokens[i]?.text.toLowerCase() ?? ''
}

// The tokens after `i` at its parenthesis level, without what nested parentheses hold.
function restOfLevel(tokens: SQLToken[], i: number): number[] {
  const rest: number[] = []
  for (let at = i + 1; at < tokens.length && tokens[at]?.text !== ')'; at += 1) {
    rest.push(at)
    if (tokens[at]?.text === '(') at = closingParenthesis(tokens, at)
  }
  return rest
}

// Whether an operand or a name, not a clause, comes after this token.
function expectsName(token: SQLToken | undefined): boolean {
  return token?.kind === 'punctuation' ? !/^[()\]}*]$/.test(token.text) : BEFORE_NAME.test(token?.text.toLowerCase() ?? '')
}

// x IN ((t)) and in(x, t) can both read a table as a set.
function membershipTarget(tokens: SQLToken[], at: number): number {
  let target = at + 1
  // The commas of x IN (SELECT a, b …) belong to the subquery. A column can be named `select`.
  const subquery = /^(select|with)$/.test(word(tokens, at + 2)) && (word(tokens, at + 3) === '(' ||
    (tokens[at + 3]?.kind !== 'punctuation' && !expectsName(tokens[at + 3])))
  if (tokens[target]?.text === '(' && !subquery) {
    const comma = restOfLevel(tokens, target).find((i) => tokens[i]?.text === ',')
    if (comma !== undefined) target = comma + 1
  }
  while (tokens[target]?.text === '(') target++
  return target
}

// `* EXCEPT a` and `* EXCEPT (a, b)` drop columns, while a query follows the set
// operator. `EXCEPT from` is a column only before a comma, the real FROM or another
// such EXCEPT: `EXCEPT FROM except SELECT a` reads a table.
function dropsColumns(tokens: SQLToken[], except: number): boolean {
  const next = tokens[except + 1]
  const after = word(tokens, except + 2)
  if (next?.text === '(') return /^[,)]$/.test(word(tokens, except + 3))
  if (word(tokens, except + 1) === 'from') return /^(,|from)$/.test(after) || (after === 'except' && dropsColumns(tokens, except + 2))
  return next !== undefined && next.kind !== 'punctuation' && !/^(select|with|all|distinct|union|except|intersect)$/i.test(next.text)
}

// A query has one FROM and its JOINs come after it, so a `from` or `join` with
// `FROM db.` or `FROM (` still to come at its level is a column of that name.
function isSelectedColumn(tokens: SQLToken[], i: number): boolean {
  if (word(tokens, i) === 'join' && word(tokens, i - 1) === ',') return true
  const end = restOfLevel(tokens, i).find((at) => {
    const text = word(tokens, at)
    if (text === 'from' && word(tokens, at - 1) !== 'except') return (word(tokens, at + 1) === '(' || word(tokens, at + 2) === '.') && !isDistinctFrom(tokens, at)
    return /^(union|intersect)$/.test(text) || (text === 'except' && !dropsColumns(tokens, at))
  })
  return end !== undefined && word(tokens, end) === 'from'
}

// `x IS [NOT] DISTINCT FROM y`, with FROM at `i`.
function isDistinctFrom(tokens: SQLToken[], i: number): boolean {
  return /(^| )is (not )?distinct from$/.test([i - 3, i - 2, i - 1, i].map((at) => word(tokens, at)).join(' '))
}

// Whether `from` or `join` at `i` starts a list of tables, not a column of that name.
function opensTables(tokens: SQLToken[], i: number): boolean {
  const next = tokens[i + 1]
  // The dot of `1. FROM` belongs to the number.
  const path = tokens[i - 1]?.text === '.' && tokens[i - 2]?.kind !== 'number'
  return /^(from|join)$/.test(word(tokens, i)) && !path && next !== undefined && (next.kind !== 'punctuation' || /^[({]$/.test(next.text)) &&
    !isDistinctFrom(tokens, i) && !isSelectedColumn(tokens, i)
}

// Whether `select` or `with` at `i`, first in a parenthesis that can hold tables,
// is a table of that name. Tables reach a JOIN before any FROM; without either,
// only a token that can follow a table name makes it one.
function startsWithTable(tokens: SQLToken[], i: number): boolean {
  const next = tokens[i + 1]
  if (next?.kind === 'punctuation' ? !/^[.,)]$/.test(next.text) : /^(number|string)$/.test(next?.kind ?? '')) return false
  const first = restOfLevel(tokens, i).find((at) => opensTables(tokens, at) || (word(tokens, at) === 'array' && word(tokens, at + 1) === 'join'))
  return first === undefined ? /^([.,]|as|final|sample)$/.test(word(tokens, i + 1)) : word(tokens, first) !== 'from'
}

// Whether the word at `i` is the clause `clause`, not a name.
function isClause(tokens: SQLToken[], i: number, clause: RegExp): boolean {
  if (expectsName(tokens[i - 1])) return false
  return clause.test([i, i + 1, i + 2].map((at) => word(tokens, at)).join(' '))
}

// `FROM name` / `JOIN name` in query context. Skips `ARRAY JOIN expr`,
// `x IS [NOT] DISTINCT FROM y`, qualified names (found as pairs), table
// functions (`numbers(10)`) and CTE names declared at this level or above.
function unqualifiedTableTarget(
  tokens: SQLToken[],
  i: number,
  ownDatabase: string,
  scopes: QueryScope[],
  tableAt?: number[]
): ObjectReference | undefined {
  const scope = scopes.at(-1)
  const keyword = word(tokens, i)
  const comma = keyword === ','
  // position(needle IN haystack) is not a membership test.
  const positionIn = scope?.position && keyword === 'in'
  if (scope?.position && (keyword === 'in' || comma)) scope.position = false
  const membership = !ownDatabase && !positionIn && (keyword === 'in' ||
    (tokens[i + 1]?.text === '(' && /^(global)?(not)?(null)?in$/i.test(identifier(tokens[i]))))
  if (!membership && (positionIn || !scope?.query)) return undefined
  // In `USING array JOIN t` and `ON a = array JOIN t`, `array` is a column.
  const arrayJoin = keyword === 'join' && word(tokens, i - 1) === 'array' && !expectsName(tokens[i - 2]) && word(tokens, i - 2) !== '*'
  const joined = !arrayJoin && opensTables(tokens, i)
  if (scope && !ownDatabase) {
    if (joined) scope.commaAdds = 'table'
    else if (arrayJoin || (scope.commaAdds && isClause(tokens, i, USING_COLUMN))) scope.commaAdds = 'column'
    else if (isClause(tokens, i, AFTER_FROM_LIST)) scope.commaAdds = undefined
  }
  const listed = scope?.commaAdds === 'table' && (comma || keyword === '(')
  if (!membership && !joined && !listed) return undefined
  const index = membership ? membershipTarget(tokens, i) : i + 1
  const next = tokens[index]
  const target = next ? identifierName(next) : undefined
  const after = word(tokens, index + 1)
  // IN takes no table function.
  if (target !== undefined && !(membership && after === '(')) tableAt?.push(index)
  // In `(from JOIN (a …))` the table is `from`: there is no function `join(…)`.
  if (target === undefined || after === '.' || (after === '(' && word(tokens, index) !== 'join')) return undefined
  // A subquery, or a constant such as NULL or DATE '2024-01-01', is not a table.
  const subquery = tokens[index - 1]?.text === '(' && !/^[,)]$/.test(after) && /^(select|with|from)$/.test(word(tokens, index))
  if (membership && (subquery || /^(null|true|false)$/.test(word(tokens, index)) || tokens[index + 1]?.kind === 'string')) return undefined
  if (scopes.some((scope) => scope.cteNames.has(target) || (membership && scope.literalAliases.has(target)))) return undefined
  return { database: ownDatabase, name: target, unqualified: true }
}

// Mirrors ClickHouse's QualifiedTableName::tryParseFromString: one dot splits
// database and name; no dot means the current database.
function parseObjectName(value: string, ownDatabase: string): ObjectReference | undefined {
  const parts = value.split('.')
  if (parts.some((part) => part.length === 0) || parts.length > 2) return undefined
  const [first, second] = parts
  if (first === undefined) return undefined
  return second === undefined ? { database: ownDatabase, name: first, unqualified: true } : { database: first, name: second }
}

/**
 * Whether a materialized view query names an object without its database.
 * CREATE binds such a name to the session's database, MODIFY QUERY to the
 * view's. The table functions can resolve names of their own the same way.
 */
export function hasUnqualifiedReference(sql: string): boolean {
  return sqlReferences(sql, '').some((ref) => ref.unqualified) ||
    significantTokens(sql).some((token, i, tokens) => tokens[i + 1]?.text === '(' && INDIRECT_TABLE_FUNCTION.test(identifier(token)))
}

function significantTokens(sql: string): SQLToken[] {
  return tokenizeSQL(sql).filter((token) => !isTrivia(token))
}

// Tarjan's algorithm over index-based edges (`edges[v]` = nodes v points to).
export function stronglyConnectedComponents(edges: number[][]): number[][] {
  let counter = 0
  const index = new Map<number, number>()
  const lowLink = new Map<number, number>()
  const onStack = new Set<number>()
  const stack: number[] = []
  const components: number[][] = []
  // The depth-first search keeps its own stack of { node, next edge position },
  // so a long chain (thousands of columns) can't overflow the call stack.
  const frames: { v: number; next: number }[] = []

  const enter = (v: number): void => {
    index.set(v, counter)
    lowLink.set(v, counter)
    counter += 1
    stack.push(v)
    onStack.add(v)
    frames.push({ v, next: 0 })
  }

  for (let root = 0; root < edges.length; root += 1) {
    if (index.has(root)) continue
    enter(root)
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const { v } = frame
      const out = edges[v] ?? []
      if (frame.next < out.length) {
        const w = out[frame.next] as number
        frame.next += 1
        if (!index.has(w)) {
          enter(w)
        } else if (onStack.has(w)) {
          lowLink.set(v, Math.min(lowLink.get(v) ?? 0, index.get(w) ?? 0))
        }
        continue
      }
      frames.pop()
      const parent = frames.at(-1)
      if (parent !== undefined) {
        lowLink.set(parent.v, Math.min(lowLink.get(parent.v) ?? 0, lowLink.get(v) ?? 0))
      }
      if (lowLink.get(v) !== index.get(v)) continue
      const component: number[] = []
      for (;;) {
        const w = stack.pop()
        if (w === undefined) break
        onStack.delete(w)
        component.push(w)
        if (w === v) break
      }
      components.push(component)
    }
  }
  return components
}
