import { roundTripNumber } from '@chkit/core'

import type { ClickHouseJsonQueryResult } from './index.js'

/** A double cannot hold these types exactly. */
const EXACT_TYPE_RE = /\b(?:U?Int(?:64|128|256)|Decimal(?:32|64|128|256)?)\b/

/** These can hold any number, from a Float64 to a UInt64. */
const DYNAMIC_TYPE_RE = /\b(?:JSON|Object|Dynamic)\b/

/** `roundTrip`: as digits only when a double would change the number. */
type NumberMode = 'double' | 'digits' | 'roundTrip'

interface JsonEnvelope {
	data: Array<Record<string, unknown>>
	meta: Array<{ name: string; type: string }>
	[key: string]: unknown
}

interface JsonNumber {
	readonly [JSON_NUMBER]: true
	readonly source: string | undefined
	readonly value: number
}

const JSON_NUMBER = Symbol('JsonNumber')

/**
 * ClickHouse writes wide integers and Decimals as bare JSON numbers, which `JSON.parse` rounds; they become strings here.
 * The server's `output_format_json_quote_*` settings would fail for a `readonly = 1` user.
 */
export function parseJsonResult<T extends Record<string, unknown>>(
	body: string,
): ClickHouseJsonQueryResult<T> {
	if (body.trim() === '') return { data: [], meta: [], rows: 0 }
	// context.source is the number's JSON text (Node 21+, Bun).
	const { data, meta, ...rest }: JsonEnvelope = JSON.parse(
		body,
		(_key, value: unknown, context?: { source?: string }) =>
			typeof value === 'number' ? jsonNumber(context?.source, value) : value,
	)
	const modes = new Map(meta.map((column) => [column.name, numberMode(column.type)]))
	const restoreRow = (row: unknown): unknown =>
		isRecord(row)
			? Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, restore(cell, modes.get(name) ?? 'double')]))
			: restore(row, 'double')
	// The Python port prints `data` first too.
	return {
		data: data.map(restoreRow),
		meta,
		...Object.fromEntries(
			Object.entries(rest).map(([key, value]) => {
				if (key === 'totals') return [key, restoreRow(value)]
				if (key === 'extremes' && isRecord(value)) {
					return [key, Object.fromEntries(Object.entries(value).map(([bound, row]) => [bound, restoreRow(row)]))]
				}
				return [key, restore(value, 'double')]
			}),
		),
	} as ClickHouseJsonQueryResult<T>
}

function numberMode(type: string): NumberMode {
	if (DYNAMIC_TYPE_RE.test(type)) return 'roundTrip'
	return EXACT_TYPE_RE.test(type) ? 'digits' : 'double'
}

function jsonNumber(source: string | undefined, value: number): JsonNumber {
	return { [JSON_NUMBER]: true, source, value }
}

function isJsonNumber(value: unknown): value is JsonNumber {
	return value !== null && typeof value === 'object' && JSON_NUMBER in value
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && !isJsonNumber(value)
}

function restore(value: unknown, mode: NumberMode): unknown {
	if (isJsonNumber(value)) {
		if (mode === 'double') return value.value
		// Node 20 gives the reviver no source text: the double would be printed as if it were exact.
		if (value.source === undefined) {
			throw new Error(
				'Reading 64-bit and wider integers and Decimals exactly needs Node.js 22 or later, or Bun. Upgrade Node.js or run chkit with Bun.',
			)
		}
		return mode === 'digits' ? value.source : roundTripNumber(value.source, value.value)
	}
	if (Array.isArray(value)) return value.map((item) => restore(item, mode))
	if (isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item, mode)]))
	}
	return value
}
