import { identifierName, type MaterializedViewRefresh, type SQLToken, stringLiteralValue, type ViewSecurity } from '@chkit/core'

import { codeTokens, keywordOf, skipGroup, unmanagedElementClauses, type UnmanagedClause } from './unmanaged-clauses.js'

export interface ViewHeader {
  security: ViewSecurity
  refresh?: MaterializedViewRefresh
  /** Clauses the schema has no field for, without the view they belong to. */
  unmanaged: Array<Omit<UnmanagedClause, 'object'>>
}

const INTERVAL_UNIT = /^(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR)S?$/

/**
 * Reads the clauses between the name and the query of a stored `CREATE [MATERIALIZED] VIEW`.
 * A materialized view with an inner table is read up to its engine.
 */
export function readViewHeader(createQuery: string | undefined): ViewHeader {
  const header: ViewHeader = { security: {}, unmanaged: [] }
  const sql = createQuery ?? ''
  const tokens = codeTokens(sql)
  const word = (at: number) => keywordOf(tokens[at])
  const nameAt = (at: number) => (tokens[at] && identifierName(tokens[at]))?.trim()
  const afterName = (at: number) => (tokens[at + 1]?.text === '.' ? at + 3 : at + 1)
  const interval = (at: number) => {
    let end = at
    while (tokens[end]?.kind === 'number' && INTERVAL_UNIT.test(word(end + 1))) end += 2
    const text = tokens.slice(at, end).map((token) => token.text.toUpperCase().replace(/S$/, '')).join(' ')
    return { end, text }
  }
  const refresh: MaterializedViewRefresh = {}
  let unknown: number | undefined
  const endUnknown = (at: number) => {
    if (unknown === undefined) return
    header.unmanaged.push({ clause: word(unknown), sql: sql.slice(tokens[unknown]?.start, tokens[at - 1]?.end) })
    unknown = undefined
  }

  /** Reads the clause at `at` and returns the index after it, or `at` when chkit does not know it. */
  const readClause = (at: number): number => {
    const two = `${word(at)} ${word(at + 1)}`
    switch (word(at)) {
      case 'REFRESH':
      case 'OFFSET':
      case 'RANDOMIZE': {
        const { end, text } = interval(at + (word(at) === 'OFFSET' ? 1 : 2))
        if (two === 'REFRESH EVERY') refresh.every = text
        else if (two === 'REFRESH AFTER') refresh.after = text
        else if (two === 'RANDOMIZE FOR') refresh.randomize = text
        else if (word(at) === 'OFFSET') refresh.offset = text
        else return at
        return end
      }
      case 'DEPENDS': {
        const dependsOn: Array<{ database: string; name: string }> = []
        let end = at + 1
        do {
          const start = end + 1
          end = afterName(start)
          const name = nameAt(end - 1)
          const database = end === start + 1 ? 'default' : nameAt(start)
          if (name && database) dependsOn.push({ database, name })
        } while (tokens[end]?.text === ',')
        if (dependsOn.length) refresh.dependsOn = dependsOn
        return end
      }
      case 'SETTINGS': {
        const settings: Record<string, string | number> = {}
        let end = at
        do {
          const start = end + 1
          end = start + (tokens[start + 2]?.text === '-' ? 4 : 3)
          settings[tokens[start]?.text ?? ''] = settingValue(tokens.slice(start + 2, end))
        } while (tokens[end]?.text === ',')
        refresh.settings = settings
        return end
      }
      case 'APPEND':
        refresh.append = true
        return at + 1
      case 'EMPTY':
        refresh.empty = true
        return at + 1
      case 'TO':
        return afterName(at + 1)
      case 'UUID':
      case 'COMMENT':
        return at + 2
      case 'SQL': {
        const mode = word(at + 2)
        if (mode === 'DEFINER' || mode === 'INVOKER' || mode === 'NONE') header.security.sqlSecurity = mode
        return at + 3
      }
      case 'DEFINER': {
        const user = tokens[at + 2]
        if (user) header.security.definer = identifierName(user) ?? stringLiteralValue(user)
        return tokens[at + 3]?.text === '@' ? at + 5 : at + 3
      }
      default:
        return at
    }
  }

  let i = afterName(tokens.findIndex((token) => keywordOf(token) === 'VIEW') + 1)
  while (i < tokens.length && word(i) !== 'AS' && word(i) !== 'ENGINE') {
    const end = tokens[i]?.text === '(' && unknown === undefined ? skipGroup(tokens, i) : readClause(i)
    if (end === i) {
      unknown ??= i
      i = skipGroup(tokens, i, i + 1)
      continue
    }
    endUnknown(i)
    if (tokens[i]?.text === '(') {
      header.unmanaged.push(...unmanagedElementClauses(sql.slice(tokens[i]?.end, tokens[end - 1]?.start)))
    }
    i = end
  }
  endUnknown(i)
  if (refresh.every !== undefined || refresh.after !== undefined) header.refresh = refresh
  return header
}

function settingValue(tokens: SQLToken[]): string | number {
  const [first] = tokens
  const text = (first && stringLiteralValue(first)) ?? tokens.map((token) => token.text).join('')
  return first?.kind === 'string' || Number.isNaN(Number(text)) ? text : Number(text)
}
