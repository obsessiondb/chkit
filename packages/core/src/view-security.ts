import type { ViewSecurity } from './model-types.js'

export function effectiveViewSecurity({ sqlSecurity, definer }: ViewSecurity): ViewSecurity {
  const mode = sqlSecurity ?? (definer === undefined ? undefined : 'DEFINER')
  const user = definer ?? (mode === 'DEFINER' ? 'CURRENT_USER' : undefined)
  return {
    ...(mode === undefined ? {} : { sqlSecurity: mode }),
    ...(user === undefined ? {} : { definer: user }),
  }
}

export function viewSecurityChanged(old: ViewSecurity, next: ViewSecurity): boolean {
  const before = effectiveViewSecurity(old)
  const after = effectiveViewSecurity(next)
  return before.sqlSecurity !== after.sqlSecurity || before.definer !== after.definer
}
