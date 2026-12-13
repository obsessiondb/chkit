import { createHash } from 'node:crypto'

import { abortable } from './abortable.js'
import type { BackfillRequest } from './executor.js'
import { canonicalJson } from './journal-records.js'
import type { SelectedStream } from './registry.js'

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const PARTITION_NAMESPACE = /^(@partition:v1:[a-f0-9]{64}:[a-f0-9]{64}:)[a-f0-9]{64}$/
const BACKFILL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const MAX_KEYS = 10_000
const NEVER_ABORTED = new AbortController().signal

export const partitionKey = Symbol('partitionKey')

export interface PartitionKeys<K extends string = string> {
  keys: readonly K[] | ((signal: AbortSignal) => readonly K[] | Promise<readonly K[]>)
  maxKeys: number
  requestGroup?: string
  cooldown?: 'group' | 'partition'
}

export interface SelectedWork extends SelectedStream {
  partitionKey?: string
  namespaceId: string
}

export class PartitionSelectionError extends Error {}

export interface PartitionBackfill {
  id: string
  from: string | null
  to: string | null
}

export function partitionBackfill(backfill: BackfillRequest | undefined): PartitionBackfill | null {
  if (!backfill) return null
  const { id, from, to } = backfill
  if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
    throw new PartitionSelectionError('Partition backfill bounds must be valid timestamps.')
  }
  if (from && to && from >= to) throw new PartitionSelectionError('Partition backfill start must precede its end.')
  return { id, from: from?.toISOString() ?? null, to: to?.toISOString() ?? null }
}

export function assertPartitionKeys(source: PartitionKeys, streamId: string): void {
  const invalid = (message: string) => new PartitionSelectionError(`Stream "${streamId}": ${message}`)
  if (!Number.isInteger(source.maxKeys) || source.maxKeys < 1 || source.maxKeys > MAX_KEYS) {
    throw invalid(`partitions.maxKeys must be an integer from 1 to ${MAX_KEYS}.`)
  }
  if (typeof source.keys !== 'function' && !Array.isArray(source.keys)) {
    throw invalid('partitions.keys must be an array or discovery function.')
  }
  if (source.requestGroup !== undefined) assertSafeKey(source.requestGroup, 'request group')
  if (source.cooldown !== undefined && source.cooldown !== 'group' && source.cooldown !== 'partition') {
    throw invalid('partitions.cooldown must be "group" or "partition".')
  }
  if (source.cooldown !== undefined && source.requestGroup === undefined) {
    throw invalid('partitions.cooldown requires a request group.')
  }
  if (Array.isArray(source.keys)) validateKeys(source.keys, source.maxKeys, streamId)
}

export async function resolvePartitions(
  selected: readonly SelectedStream[],
  options: {
    partitionKeys?: readonly string[]
    backfill?: BackfillRequest
    signal?: AbortSignal
    addressOnly?: boolean
    onDiscoveryError?: (entry: SelectedStream, error: Error) => void
  } = {},
): Promise<SelectedWork[]> {
  const signal = options.signal ?? NEVER_ABORTED
  const requested = new Set(validateKeys(options.partitionKeys ?? [], MAX_KEYS, 'partition selection'))
  if (requested.size > 0 && options.addressOnly && selected.filter(({ stream }) => stream.partitions).length !== 1) {
    throw new PartitionSelectionError('An explicit --partition for inspection requires exactly one partitioned stream. Select it with --tag stream:<id>.')
  }
  const matched = new Set<string>()
  const work: SelectedWork[] = []
  const partitionNames = new Set<string>()
  for (const entry of selected) {
    signal.throwIfAborted()
    const { stream, pipeline } = entry
    const source = stream.partitions
    if (!source) {
      if (requested.size === 0) work.push({ ...entry, namespaceId: namespaceFor(stream.id, options.backfill?.id) })
      continue
    }
    assertPartitionKeys(source, stream.id)
    if (source.requestGroup !== undefined && !Object.hasOwn(pipeline.requestLimits ?? {}, source.requestGroup)) {
      throw new PartitionSelectionError(`Stream "${stream.id}" uses an undeclared pipeline request group.`)
    }
    const discover = source.keys
    let keys: readonly string[]
    if (requested.size > 0 && options.addressOnly) {
      keys = [...requested]
    } else if (typeof discover === 'function') {
      try {
        keys = validateKeys(await abortable(async () => discover(signal), signal), source.maxKeys, stream.id)
      } catch (cause) {
        signal.throwIfAborted()
        const error = cause instanceof PartitionSelectionError
          ? cause
          : new PartitionSelectionError(`Could not discover partitions for stream "${stream.id}".`, { cause })
        if (!options.onDiscoveryError || requested.size > 0) throw error
        options.onDiscoveryError(entry, error)
        continue
      }
    } else {
      keys = discover
    }
    for (const partitionKey of keys) {
      if (requested.size > 0 && !requested.has(partitionKey)) continue
      matched.add(partitionKey)
      const namespaceId = namespaceForPartition(stream.id, partitionKey, options.backfill)
      if (partitionNames.has(namespaceId)) throw new PartitionSelectionError(`Partition "${partitionKey}" for stream "${stream.id}" was selected twice.`)
      partitionNames.add(namespaceId)
      work.push({ ...entry, partitionKey, namespaceId })
    }
  }
  const missing = [...requested].filter((key) => !matched.has(key))
  if (missing.length > 0) throw new PartitionSelectionError(`No selected stream declares partition key(s) ${missing.join(', ')}.`)
  return work
}

export function namespaceFor(streamId: string, backfillId?: string): string {
  return backfillId === undefined ? streamId : `${streamId}#backfill:${backfillId}`
}

export function namespaceForPartition(streamId: string, key: string, backfill?: Pick<BackfillRequest, 'id'>): string {
  assertSafeKey(key, 'partition key')
  if (backfill && (typeof backfill.id !== 'string' || !BACKFILL_ID.test(backfill.id))) {
    throw new PartitionSelectionError('Partition backfill id must be a non-secret alias of 1 to 128 letters, digits, "_", "." or "-", starting with a letter or digit.')
  }
  return `${partitionNamespacePrefix(streamId, backfill?.id ?? null)}${hashTuple(['partition', 1, streamId, key, backfill?.id ?? null])}`
}

export function partitionNamespacePrefix(streamId: string, backfillId?: string | null): string {
  const streamPrefix = `@partition:v1:${hashTuple(['stream', 1, streamId])}:`
  return backfillId === undefined ? streamPrefix : `${streamPrefix}${hashTuple(['backfill', 1, backfillId])}:`
}

export function partitionGroup(namespaceId: string): string | undefined {
  return PARTITION_NAMESPACE.exec(namespaceId)?.[1]
}

export function validPartitionHeader(header: Record<string, unknown>, namespaceId: string): boolean {
  const { streamId, partitionKey, backfill } = header
  if (typeof streamId !== 'string' || typeof partitionKey !== 'string' || !SAFE_KEY.test(partitionKey)) return false
  if (backfill === null) return namespaceForPartition(streamId, partitionKey) === namespaceId
  if (typeof backfill !== 'object' || !('id' in backfill) || typeof backfill.id !== 'string') return false
  const { id, from, to } = backfill as Partial<PartitionBackfill>
  if (id === undefined || !BACKFILL_ID.test(id) || !validBound(from) || !validBound(to)) return false
  if (from !== null && to !== null && from >= to) return false
  return namespaceForPartition(streamId, partitionKey, { id }) === namespaceId
}

function validBound(value: unknown): value is string | null {
  if (value === null) return true
  if (typeof value !== 'string') return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}

function hashTuple(tuple: readonly unknown[]): string {
  return createHash('sha256').update(canonicalJson(tuple)).digest('hex')
}

function validateKeys(keys: unknown, maxKeys: number, streamId: string): string[] {
  if (!Array.isArray(keys) || keys.length > maxKeys) {
    throw new PartitionSelectionError(`Stream "${streamId}" must discover an array of at most ${maxKeys} partition keys.`)
  }
  const seen = new Set<string>()
  for (const key of keys) {
    assertSafeKey(key, 'partition key')
    const folded = key.toLowerCase()
    if (seen.has(folded)) throw new PartitionSelectionError(`Stream "${streamId}" declared duplicate or case-colliding partition key "${key}".`)
    seen.add(folded)
  }
  return keys
}

function assertSafeKey(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !SAFE_KEY.test(value)) {
    throw new PartitionSelectionError(`Invalid ${label}. Use a non-secret alias of 1 to 128 letters, digits, "_", ".", ":" or "-", starting with a letter or digit.`)
  }
}
