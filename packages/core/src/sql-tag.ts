import { describeInvalidIdentifier, quoteIdentifier } from './identifier.js'
import { isTrivia, sqlTokens } from './sql-lexer.js'
import { escapeWhitespace, stringLiteral } from './sql-literal.js'
import { isTemplate, templateText } from './sql-template.js'

const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u
const brand = Symbol('SQLFragment')
const fragments = new WeakSet<SQLFragment>()

export interface SQLFragment {
  readonly [brand]: true
  readonly sql: string
}

type Interpolation = string | number | bigint | boolean | null | SQLFragment

/** Compose schema SQL. Use query and p for parameters supplied at execution time. */
export const sql = Object.assign(tag, { id: identifier })

export function schemaSQL(value: string | SQLFragment): string {
  if (typeof value === 'string') return value
  if (fragments.has(value)) return value.sql
  throw new TypeError('Expected a SQL string or sql fragment')
}

function tag(strings: TemplateStringsArray, ...values: Interpolation[]): SQLFragment {
  if (!isTemplate(strings) || strings.length !== values.length + 1) {
    throw new TypeError('Use sql as a tagged template')
  }
  let text = templateText(strings, 0)
  const boundaries: number[] = []
  for (const [i, value] of values.entries()) {
    boundaries.push(text.length)
    text += render(value, i + 1)
    boundaries.push(text.length)
    text += templateText(strings, i + 1)
  }
  validate(text, boundaries)
  return fragment(text)
}

function identifier(name: string): SQLFragment {
  if (typeof name !== 'string' || describeInvalidIdentifier(name) || UNPAIRED_SURROGATE.test(name)) {
    throw new TypeError('sql.id expects a non-empty Unicode identifier without ASCII control characters')
  }
  return fragment(escapeWhitespace(quoteIdentifier(name)))
}

function render(value: Interpolation, position: number): string {
  if (value === null) return 'NULL'
  switch (typeof value) {
    case 'string':
      if (UNPAIRED_SURROGATE.test(value)) throw new TypeError(`sql interpolation ${position} requires well-formed Unicode`)
      return escapeWhitespace(stringLiteral(value))
    case 'boolean':
      return String(value)
    case 'number':
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        throw new RangeError(`sql interpolation ${position} requires a finite number with no unsafe integer rounding`)
      }
      return String(value)
    case 'bigint':
      if (value < -(1n << 63n) || value >= 1n << 64n) {
        throw new RangeError(`sql interpolation ${position} must fit Int64 or UInt64`)
      }
      return String(value)
    default:
      if (fragments.has(value)) return value.sql
      throw new TypeError(`sql interpolation ${position} expects a scalar literal, sql.id or a nested sql fragment`)
  }
}

// Check the assembled SQL so a token formed across a join (e.g. - followed
// by a negative number forming --) cannot change how ClickHouse reads it.
function validate(text: string, boundaries: number[]): void {
  let index = 0
  let hasCode = false
  for (const token of sqlTokens(text)) {
    while ((boundaries[index] ?? Infinity) < token.end) {
      const position = Math.floor(index / 2) + 1
      if (boundaries[index] !== token.start && token.kind !== 'whitespace') {
        throw new Error(`sql interpolation ${position} is inside a quote, comment or token`)
      }
      // ClickHouse interprets x'41' and b'01' as hex and binary literals.
      if (token.text.startsWith("'") && /[xb]/i.test(text[token.start - 1] ?? '')) {
        throw new Error(`sql interpolation ${position} is next to a literal prefix`)
      }
      index++
    }
    if (token.kind === 'line_comment' && boundaries[index] === token.end && index % 2 === 0) {
      throw new Error(`sql interpolation ${index / 2 + 1} is inside a line comment`)
    }
    if (!token.terminated || token.text === ';') throw new Error('sql expects a single, complete SQL fragment')
    // The migration splitter does not recognize ClickHouse's curly quotes.
    if (token.text.startsWith('‘') || token.text.startsWith('“')) {
      throw new Error('Use straight quotes in sql templates')
    }
    if (!isTrivia(token)) hasCode = true
  }
  if (!hasCode) throw new Error('sql expects a non-empty SQL fragment')
}

function fragment(text: string): SQLFragment {
  const result = Object.freeze<SQLFragment>({ [brand]: true, sql: text })
  fragments.add(result)
  return result
}
