import { assertJsonMapKey, InvalidMapKey } from './destination.js'
import type { Row } from './types.js'

export const DEFAULT_MAX_CHUNK_ROWS = 100_000

export function snapshotNativeRows<A extends Row>(rows: readonly A[]): readonly A[] {
  try {
    assertSnapshotData(rows, new WeakSet())
    const copy = structuredClone(rows)
    for (const row of copy) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || row instanceof Map || row instanceof Date) throw unsupportedRowValue()
    }
    return copy
  } catch (error) {
    if (error instanceof InvalidMapKey) throw new InvalidMapKey()
    throw unsupportedRowValue()
  }
}

function assertSnapshotData(value: unknown, checked: WeakSet<object>): void {
  if (typeof value === 'function' || typeof value === 'symbol') throw unsupportedRowValue()
  if (typeof value !== 'object' || value === null || checked.has(value)) return
  checked.add(value)
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype === Date.prototype || prototype === Map.prototype) {
    if (Reflect.ownKeys(value).length > 0) throw unsupportedRowValue()
    if (value instanceof Date) value.getTime()
    if (value instanceof Map) {
      for (const [key, entry] of value) {
        assertJsonMapKey(key)
        assertSnapshotData(entry, checked)
      }
    }
    return
  }
  if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) {
    throw unsupportedRowValue()
  }
  const array = Array.isArray(value)
  for (const name of Object.getOwnPropertyNames(value)) {
    if (array && name === 'length') continue
    const property = Object.getOwnPropertyDescriptor(value, name)
    if (!property) continue
    if (!property.enumerable && name !== 'toJSON') {
      if (array) throw unsupportedRowValue()
      continue
    }
    if (!('value' in property)) throw unsupportedRowValue()
    assertSnapshotData(property.value, checked)
  }
}

function unsupportedRowValue(): Error {
  return new Error('Native Sync rows require plain data. Convert custom instances, accessors, and toJSON serializers to stored values before emitting.')
}
