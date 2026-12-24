import { findMatchingParen, findTopLevelSQLPattern, isTrivia, type MigrationPlan, stringLiteralValue, tokenizeSQL } from '@chkit/core'

export function detectDictionaryPasswordWarnings(plan: MigrationPlan): string[] {
  const warnings = new Set<string>()
  for (const op of plan.operations) {
    if (op.type !== 'create_dictionary') continue
    const source = findTopLevelSQLPattern(op.sql, /^SOURCE\(/i)
    if (!source) continue
    const open = source.index + source.length - 1
    const close = findMatchingParen(op.sql, open)
    if (close === undefined) continue
    const tokens = tokenizeSQL(op.sql.slice(open + 1, close)).filter(token => !isTrivia(token))
    for (const [i, token] of tokens.entries()) {
      if (token.kind !== 'string') continue
      const field = tokens[i - 1]?.text.toUpperCase()
      const headers = field === '(' && tokens[i - 2]?.text.toUpperCase() === 'HEADERS'
      const hidden = stringLiteralValue(token)?.includes('[HIDDEN]')
      if (field !== 'PASSWORD' && !(hidden && (field === 'URL' || field === 'URI' || field === 'VALUE' || headers))) continue
      const message = hidden
        ? 'will write a redacted SOURCE placeholder. Restore the credential before creating or replacing this dictionary.'
        : 'has a password in its SOURCE(...) — it will be written in plain text to the generated migration SQL file.'
      warnings.add(`Dictionary "${op.key.slice('dictionary:'.length)}" ${message}`)
    }
  }
  return [...warnings]
}
