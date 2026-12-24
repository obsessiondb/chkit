import { isTrivia, type MigrationPlan, stringLiteralValue, tokenizeSQL } from '@chkit/core'

export function detectDictionaryPasswordWarnings(plan: MigrationPlan): string[] {
  const warnings = new Set<string>()
  for (const op of plan.operations) {
    if (op.type !== 'create_dictionary' || !/password/i.test(op.sql)) continue
    const tokens = tokenizeSQL(op.sql).filter(token => !isTrivia(token))
    for (const [i, token] of tokens.entries()) {
      if (token.kind !== 'string' || tokens[i - 1]?.text.toUpperCase() !== 'PASSWORD') continue
      const message = stringLiteralValue(token) === '[HIDDEN]'
        ? 'will write the redacted password placeholder into SOURCE. Restore the credential before creating or replacing this dictionary.'
        : 'has a password in its SOURCE(...) — it will be written in plain text to the generated migration SQL file.'
      warnings.add(`Dictionary "${op.key.slice('dictionary:'.length)}" ${message}`)
    }
  }
  return [...warnings]
}
