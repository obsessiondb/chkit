import { getLogger } from '@logtape/logtape'

import type { ClickHouseExecutor } from './index.js'

/** Checks nothing when the server cannot be asked (no grant on system.merge_tree_settings); `--debug` logs why. */
export async function assertServerIndexGranularity(db: ClickHouseExecutor, configured: number): Promise<void> {
	const onUnavailable = (reason: string) =>
		getLogger(['chkit', 'config']).debug(`index_granularity default not checked: ${reason}`)
	let rows: Array<{ value: unknown }>
	try {
		rows = await db.query<{ value: unknown }>(
			"SELECT value FROM system.merge_tree_settings WHERE name = 'index_granularity'",
		)
	} catch (error) {
		onUnavailable(error instanceof Error ? error.message : String(error))
		return
	}
	const server = Number(rows[0]?.value)
	if (!Number.isSafeInteger(server) || server <= 0) {
		onUnavailable(`unexpected value ${JSON.stringify(rows[0]?.value)}`)
		return
	}
	if (server !== configured) throw mismatchError(server, configured)
}

/** Tables created without the setting store the server's default, so chkit would plan their recreation. */
function mismatchError(server: number, configured: number): Error {
	return Object.assign(
		new Error(
			`This server's MergeTree index_granularity default is ${server}, but chkit assumes ${configured} for tables that do not declare index_granularity. Set clickhouse.indexGranularity: ${server} in the config.`,
		),
		{ code: 'index_granularity_mismatch' },
	)
}
