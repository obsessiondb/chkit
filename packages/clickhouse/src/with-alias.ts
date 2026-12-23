import { identifierName, isTrivia, tokenizeSQL, type SQLToken } from '@chkit/core'

type Bindings = Map<string, string | null>

function bind(sql: string, bindings: Bindings, tokens: SQLToken[]): void {
  const first = tokens[0]
  const last = tokens.at(-1)
  if (!first || !last) return
  const scalar = tokens.at(-2)?.text.toUpperCase() === 'AS'
  const name = identifierName(scalar ? last : first)
  if (name !== undefined) {
    bindings.set(name, scalar && !bindings.has(name) ? sql.slice(first.start, last.end) : null)
  }
}

interface Frame {
  bindings: Bindings
  declaring: boolean
  args: SQLToken[]
  rhsIndex?: number
  commas: number
}

function frame(bindings: Bindings, rhsIndex?: number): Frame {
  return { bindings, declaring: false, args: [], rhsIndex, commas: 0 }
}

export function foldWithAliases(sql: string): string {
  const stack: Frame[] = []
  let current = frame(new Map())
  let output = ''
  let cursor = 0
  for (const token of tokenizeSQL(sql)) {
    if (isTrivia(token)) continue
    const word = token.kind === 'identifier' ? token.text.toUpperCase() : ''
    const args = current.args
    if (word === 'WITH' && args.every(arg => ['ALL', 'DISTINCT'].includes(arg.text.toUpperCase()))) {
      current = frame(new Map())
      current.declaring = true
    } else if (current.declaring && (word === 'SELECT' || token.text === ',')) {
      bind(sql, current.bindings, args)
      current.declaring = word !== 'SELECT'
      current.args = current.declaring ? [] : [token]
    } else if (['UNION', 'INTERSECT', 'SELECT'].includes(word)) {
      current = frame(new Map())
    } else if (token.text === '>' && args.at(-1)?.text === '-') {
      current.bindings = new Map()
    } else if (token.text === ',') {
      current.commas++
      current.args = []
    } else if (['(', '[', '{'].includes(token.text)) {
      const fn = args.at(-1)?.text
      let rhsIndex: number | undefined
      if (token.text === '(' && args.at(-2)?.text !== '.') {
        if (fn === 'IN') rhsIndex = 0
        if (fn === 'in' || fn === 'notIn') rhsIndex = 1
      }
      stack.push(current)
      args.push(token)
      current = frame(current.declaring ? new Map() : current.bindings, rhsIndex)
    } else if ([')', ']', '}'].includes(token.text)) {
      const first = args[0]
      const last = args.at(-1)
      if (current.commas === current.rhsIndex && first && last && first.start >= cursor) {
        const name = identifierName(last)
        if (name !== undefined && current.bindings.get(name) === sql.slice(first.start, last.end)) {
          const open = stack.at(-1)?.args.at(-1)
          const infix = current.rhsIndex === 0 && open
          output += sql.slice(cursor, infix ? open.start : first.start) + last.text
          cursor = infix ? token.end : last.end
        }
      }
      const parent = stack.pop()
      if (!parent) return sql
      current = parent
      current.args.push(token)
    } else {
      args.push(token)
    }
  }
  return stack.length ? sql : output + sql.slice(cursor)
}
