import { canonicalJson } from './journal-records.js'
import type { IncrementalStrategy } from './types.js'

export const readerCheckpoint = Symbol('readerCheckpoint')

export interface ReaderCheckpoint {
  value: unknown
  committed?: () => void
}

export function snapshotState<T>(strategy: Pick<IncrementalStrategy<T, never>, 'encodeState'>, state: T): unknown {
  return JSON.parse(canonicalJson(strategy.encodeState ? strategy.encodeState(state) : state))
}
