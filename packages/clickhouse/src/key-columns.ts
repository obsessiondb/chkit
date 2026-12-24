import { identifierName, isTrivia, quoteIdentifier, tokenizeSQL } from '@chkit/core'

const roles = { partitionBy: 'partition', orderBy: 'sorting', primaryKey: 'primary', sampleBy: 'sampling' } as const
export type KeyField = keyof typeof roles
export type KeyColumn = { name: string } & Partial<Record<`is_in_${typeof roles[KeyField]}_key`, number>>

const literal = /^(true|false|inf|infinity|nan)$/i

function words(sql: string) {
  return tokenizeSQL(sql).filter(token => !isTrivia(token)).filter((token, i, all) =>
    all[i - 1]?.text !== '.' && literal.test(identifierName(token) ?? ''))
}

// Older servers drop quotes and even print an infinity column as inf in
// CREATE. The key fields keep the original name but can omit tuple wrappers.
export function keyReader(columns: KeyColumn[]) {
  const candidates = columns.filter(column => literal.test(column.name))
  const ambiguousKeys: KeyField[] = []
  const readKey = (key: KeyField, ddl: string | undefined, stored?: string) => {
    const names = candidates.filter(column => column[`is_in_${roles[key]}_key`])
    if (!names.length) return ddl
    const target = words(ddl ?? '')
    const source = stored ? words(stored) : target
    const replacements = new Map<number, string>()
    for (const { name } of names) {
      // A dependency bit cannot identify which of several bare occurrences
      // reads the column. Newer servers explicitly quote those occurrences.
      if (target.some(token => token.kind === 'quoted_identifier' && identifierName(token) === name)) continue
      const matches = source.filter(token => identifierName(token) === name)
      const index = matches[0] ? source.indexOf(matches[0]) : -1
      const token = target[index]
      const printed = name.toLowerCase().replace(/^infinity$/, 'inf')
      if (!token || source.length !== target.length || matches.length !== 1 ||
          (token.text !== name && token.text !== printed)) {
        ambiguousKeys.push(key)
        return ddl
      }
      replacements.set(index, quoteIdentifier(name))
    }
    let result = ddl ?? ''
    for (const [index, token] of [...target.entries()].reverse()) {
      const replacement = replacements.get(index)
      if (replacement) result = result.slice(0, token.start) + replacement + result.slice(token.end)
    }
    return result
  }
  return { readKey, ambiguousKeys }
}
