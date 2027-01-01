import { stringLiteral } from './sql-literal.js'
import { isMergeTreeEngine } from './engine.js'
import type { SkipIndexDefinition } from './model.js'

type SettingValue = string | number | boolean

/** ClickHouse writes this into the stored CREATE of every MergeTree table that does not declare it, and it can never change afterwards. */
export const DEFAULT_INDEX_GRANULARITY = 8192

/** ClickHouse refuses to change or reset these on an existing table (READONLY_SETTING). The last four are ObsessionDB's; the planner runs offline, so it uses the union. */
export const READONLY_MERGE_TREE_SETTINGS: readonly string[] = [
  'add_minmax_index_for_numeric_columns',
  'add_minmax_index_for_string_columns',
  'add_minmax_index_for_temporal_columns',
  'enable_mixed_granularity_parts',
  'index_granularity',
  'index_granularity_bytes',
  'table_disk',
  'add_minmax_index_for_block_number_column',
  'add_minmax_index_for_block_offset_column',
  'allow_tuple_element_aggregation',
  'share_nested_offsets',
]

export const AUTO_MINMAX_INDEX_PREFIX = 'auto_minmax_index_'

const MAX_PLAIN_EXPONENT = 400

const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i

/** ClickHouse stores `2.0` as `2.` and `1e6` as `1000000.`. Numbers compare as decimal text: a float would make two UInt64 values above 2^53 equal. */
export function settingValueFingerprint(value: SettingValue): string {
  if (typeof value === 'boolean') return value ? '1' : '0'
  const text = String(value).trim()
  const lower = text.toLowerCase()
  if (lower === 'true') return '1'
  if (lower === 'false') return '0'
  return numberFingerprint(text) ?? text
}

const MIN_INT64 = -(2n ** 63n)
const MAX_UINT64 = 2n ** 64n - 1n

/** ClickHouse reads a literal with a `.` or an exponent, or an integer outside Int64/UInt64, as a Float64. chkit-py gives the same text. */
function numberFingerprint(text: string): string | undefined {
  const exact = canonicalDecimal(text)
  if (exact === undefined) return undefined
  // canonicalDecimal keeps an exponent for a huge value, which is no Int64/UInt64 anyway.
  if (!/[.e]/i.test(text) && !exact.includes('e')) {
    const integer = BigInt(exact)
    if (integer >= MIN_INT64 && integer <= MAX_UINT64) return exact
  }
  const value = Number(text)
  if (!Number.isFinite(value)) return exact
  return Number.isInteger(value) ? BigInt(value).toString() : canonicalDecimal(String(value))
}

/** A value too far from 1 keeps an exponent instead of thousands of zeros. */
function canonicalDecimal(text: string): string | undefined {
  const match = DECIMAL_RE.exec(text)
  if (!match) return undefined
  const [, sign = '', integer = '', fraction = '', exponent = '0'] = match
  if (integer === '' && fraction === '') return undefined
  let digits = `${integer}${fraction}`.replace(/^0+/, '')
  if (digits === '') return '0'
  let exp = Number.parseInt(exponent, 10) - fraction.length
  // A loop, not /0+$/: that regex rescans from every position of a long run of zeros.
  let trailing = 0
  while (digits[digits.length - 1 - trailing] === '0') trailing += 1
  digits = digits.slice(0, digits.length - trailing)
  exp += trailing
  const prefix = sign === '-' ? '-' : ''
  if (exp > MAX_PLAIN_EXPONENT || exp < -MAX_PLAIN_EXPONENT) return `${prefix}${digits}e${exp}`
  if (exp >= 0) return `${prefix}${digits}${'0'.repeat(exp)}`
  const point = digits.length + exp
  return point > 0
    ? `${prefix}${digits.slice(0, point)}.${digits.slice(point)}`
    : `${prefix}0.${'0'.repeat(-point)}${digits}`
}

function isEnabled(value: SettingValue | undefined): boolean {
  if (value === undefined) return false
  return settingValueFingerprint(value) !== '0'
}

/** ClickHouse then rejects a user index with the `auto_minmax_index_` prefix, so such an index is always the server's own. */
function hasAutoMinmaxIndexes(settings: Record<string, SettingValue> | undefined): boolean {
  return Object.entries(settings ?? {}).some(([key, value]) => key.startsWith('add_minmax_index_for_') && isEnabled(value))
}

export function withoutAutoMinmaxIndexes(
  indexes: SkipIndexDefinition[] | undefined,
  settings: Record<string, SettingValue> | undefined
): SkipIndexDefinition[] | undefined {
  if (!indexes || !hasAutoMinmaxIndexes(settings)) return indexes
  return indexes.filter((index) => !index.name.startsWith(AUTO_MINMAX_INDEX_PREFIX))
}

export function withDefaultIndexGranularity(
  engine: string,
  settings: Record<string, SettingValue> | undefined,
  indexGranularity: number = DEFAULT_INDEX_GRANULARITY
): Record<string, SettingValue> | undefined {
  if (!isMergeTreeEngine(engine) || (settings && 'index_granularity' in settings)) return settings
  return { ...settings, index_granularity: indexGranularity }
}

export function readonlySettingsFingerprint(settings: Record<string, SettingValue> | undefined): string {
  return READONLY_MERGE_TREE_SETTINGS.map((key) => {
    const value = settings?.[key]
    return value === undefined ? '' : `${key}=${settingValueFingerprint(value)}`
  })
    .filter(Boolean)
    .join(',')
}

export function declaredReadonlySettings(...settings: Array<Record<string, SettingValue> | undefined>): string[] {
  return READONLY_MERGE_TREE_SETTINGS.filter((key) => settings.some((values) => values?.[key] !== undefined))
}

/** Part of the layout that tells the cutover's old table from the new one, so an interrupted swap is never replayed. */
export function readonlySettingsLayoutSQL(keys: readonly string[], indexGranularity: number): string {
  const elements = keys.map((key) => {
    const stored = `extract(engine_full, '(?:SETTINGS |, )${key} = ([^,]*)')`
    return normalizedSettingSQL(key === 'index_granularity' ? `if(${stored} = '', '${indexGranularity}', ${stored})` : stored)
  })
  return `tuple(${elements.join(', ')})`
}

/** `settings` must have `index_granularity` filled in. */
export function readonlySettingsExpectedSQL(keys: readonly string[], settings: Record<string, SettingValue> | undefined): string {
  const elements = keys.map((key) => {
    const value = settings?.[key]
    return normalizedSettingSQL(stringLiteral(value === undefined ? '' : String(value)))
  })
  return `tuple(${elements.join(', ')})`
}

/** Float64 is exact enough here: read-only settings hold small numbers and flags. */
function normalizedSettingSQL(value: string): string {
  return `multiIf(lower(${value}) = 'true', '1', lower(${value}) = 'false', '0', ifNull(toString(toFloat64OrNull(${value})), ${value}))`
}
