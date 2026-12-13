import { assertJsonMapKey } from './destination.js'
import { describeError } from './errors.js'
import type { Row } from './types.js'

export function snapshotNativeRows(streamId: string, rows: readonly Row[]): readonly Row[] {
  try {
    assertSnapshotData(rows, new WeakSet())
    return structuredClone(rows)
  } catch (cause) {
    throw new Error(`Stream "${streamId}" could not snapshot its rows: ${describeError(cause)}`, { cause })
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
  for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!property.enumerable && name !== 'toJSON') {
      if (Array.isArray(value) && name !== 'length') throw unsupportedRowValue()
      continue
    }
    if (!('value' in property)) throw unsupportedRowValue()
    assertSnapshotData(property.value, checked)
  }
}

function unsupportedRowValue(): Error {
  return new Error('Native Sync rows require plain data. Map custom instances, accessors, and toJSON serializers to stored values before emitting.')
}
