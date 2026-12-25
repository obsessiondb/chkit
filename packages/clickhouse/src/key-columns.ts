import { identifierName, isTrivia, quoteIdentifier, tokenizeSQL } from '@chkit/core'

const roles = { partitionBy: 'partition', orderBy: 'sorting', primaryKey: 'primary', sampleBy: 'sampling' } as const
export type KeyField = keyof typeof roles
export type KeyColumn = { name: string } & Partial<Record<`is_in_${typeof roles[KeyField]}_key`, number>>

const literal = /^(true|false|inf|infinity|nan)$/i

function words(sql: string) {
  const tokens = tokenizeSQL(sql).filter(token => !isTrivia(token))
  return tokens.flatMap((token, i) => {
    const name = identifierName(token)
    if (!name || !literal.test(name) || tokens[i - 1]?.text === '.') return []
    const negated = tokens[i - 1]?.text === '-' && [undefined, '(', '[', ','].includes(tokens[i - 2]?.text)
    return [{ ...token, name, negated, dotted: tokens[i + 1]?.text === '.' }]
  })
}

// Older servers drop quotes and even print an infinity column as inf in
// CREATE. The key fields keep the original name but can omit tuple wrappers.
export function keyReader(columns: KeyColumn[]) {
  const candidates = columns.filter(column => literal.test(column.name))
  const ambiguousKeys: KeyField[] = []
  const readKey = (key: KeyField, ddl: string | undefined, stored?: string) => {
    if (!candidates.length) return ddl
    const target = words(ddl ?? '')
    const source = stored ? words(stored) : target
    const replacements = new Map<number, string>()
    for (const column of candidates) {
      const { name } = column
      const matches = source.filter(token => token.name === name)
      if (!column[`is_in_${roles[key]}_key`]) {
        // A named subcolumn can lose its root's quotes and its membership
        // flag. CREATE may have rewritten true.a to tupleElement(true, 'a').
        if (matches.some(token => token.dotted && token.kind === 'identifier')) {
          ambiguousKeys.push(key)
          return ddl
        }
        continue
      }
      // A dependency bit cannot identify which of several bare occurrences
      // reads the column. Newer servers explicitly quote those occurrences.
      if (target.some(token => token.kind === 'quoted_identifier' && token.name === name)) continue
      const index = matches[0] ? source.indexOf(matches[0]) : -1
      const token = target[index]
      const printed = name.toLowerCase().replace(/^infinity$/, 'inf')
      if (!token || source.length !== target.length || matches.length !== 1 ||
          (token.text !== name && token.text !== printed)) {
        ambiguousKeys.push(key)
        return ddl
      }
      // CREATE folds -nan to nan, but the key field keeps the unary minus.
      const lostSign = printed === 'nan' && matches[0]?.negated && !token.negated
      replacements.set(index, (lostSign ? '-' : '') + quoteIdentifier(name))
    }
    if (ddl === undefined) return undefined
    let result = ddl
    for (const [index, token] of [...target.entries()].reverse()) {
      const replacement = replacements.get(index)
      if (replacement) result = result.slice(0, token.start) + replacement + result.slice(token.end)
    }
    return result
  }
  return { readKey, ambiguousKeys }
}
