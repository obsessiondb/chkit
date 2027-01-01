import { type ClickHouseExecutor, type ClickHouseSettings, isUnknownDatabaseError } from '@chkit/clickhouse'

import { MigrateError } from './errors.js'

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** HTTP-interface parameters, not query settings: they would change the target database, the credentials, the query text or the query_id chkit tracks. */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  'query',
  'database',
  'query_id',
  'session_id',
  'session_check',
  'session_timeout',
  'user',
  'password',
])

/** With these, a statement migrate journals as applied is stored. They must go last, so a settings profile cannot change them. */
const INSERT_SETTING_DEFAULTS: ReadonlyMap<string, { value: string; guarantee: string }> = new Map([
  ['async_insert', { value: '0', guarantee: 'an INSERT is queued as an asynchronous insert, which migrate cannot cancel' }],
  ['wait_for_async_insert', { value: '1', guarantee: 'an asynchronous INSERT can be journaled as applied before its rows are stored' }],
])

export function plainSettingValue(value: unknown): string {
  const text = String(value).toLowerCase()
  return text === 'true' ? '1' : text === 'false' ? '0' : text
}

export function parseSettingFlags(values: readonly string[] | undefined): ClickHouseSettings | undefined {
  if (!values || values.length === 0) return undefined
  const settings: ClickHouseSettings = {}
  for (const entry of values) {
    const eq = entry.indexOf('=')
    const name = eq === -1 ? '' : entry.slice(0, eq).trim()
    if (!SETTING_NAME.test(name)) {
      throw new MigrateError(
        'invalid_usage',
        `--setting expects <name>=<value>, e.g. --setting max_table_size_to_drop=0. Got: ${entry}`,
      )
    }
    if (RESERVED_NAMES.has(name)) {
      throw new MigrateError(
        'invalid_usage',
        `--setting ${name} is not allowed: ${name} is a ClickHouse HTTP parameter, not a query setting.`,
      )
    }
    settings[name] = entry.slice(eq + 1).trim()
  }
  return settings
}

/** Explicit flags win. Settings only the URL has go after them, so a `--setting profile` cannot change them. */
export function mergeMigrationSettings(
  flagSettings: ClickHouseSettings | undefined,
  urlSettings: ClickHouseSettings | undefined,
): ClickHouseSettings | undefined {
  return urlSettings ? { ...flagSettings, ...urlSettings, ...flagSettings } : flagSettings
}

export function insertSettingsOverrideWarning(
  flagSettings: ClickHouseSettings | undefined,
  urlSettings?: ClickHouseSettings,
): string | undefined {
  const settings = mergeMigrationSettings(flagSettings, urlSettings)
  const overridden = [...INSERT_SETTING_DEFAULTS].flatMap(([name, { value, guarantee }]) => {
    const own = settings?.[name]
    if (own === undefined || plainSettingValue(own) === value) return []
    const source = flagSettings?.[name] === undefined ? 'clickhouse.url' : '--setting'
    return [{ assignment: `${name}=${String(own)}`, source, guarantee }]
  })
  if (!overridden[0]) return undefined
  const mixed = new Set(overridden.map(({ source }) => source)).size > 1
  const source = mixed ? '--setting and clickhouse.url override' : `${overridden[0].source} overrides`
  const entries = overridden.map((entry) =>
    `${entry.assignment}${mixed ? ` from ${entry.source}` : ''} (${entry.guarantee})`,
  )
  return `Warning: ${source} what every migration write sets by default: ${entries.join('; ')}.`
}

/** A readonly = 1 user, and a configured database that does not exist yet, are left to the server's own refusal of the writes. */
export async function assertInsertSettingsChangeable(
  db: ClickHouseExecutor,
  flagSettings?: ClickHouseSettings,
  urlSettings?: ClickHouseSettings,
): Promise<void> {
  const settings = mergeMigrationSettings(flagSettings, urlSettings)
  let rows: Array<{ name: string; value: unknown; readonly: unknown }>
  try {
    rows = await db.query("SELECT name, value, readonly FROM system.settings WHERE name IN ('readonly', 'async_insert', 'wait_for_async_insert')")
  } catch (error) {
    if (isUnknownDatabaseError(error)) return
    throw error
  }
  const byName = new Map(rows.map((row) => [row.name, row]))
  if (String(byName.get('readonly')?.value) === '1') return
  for (const [name, { value }] of INSERT_SETTING_DEFAULTS) {
    const row = byName.get(name)
    if (!row || String(row.readonly) === '0') continue
    const fixed = String(row.value)
    const own = settings?.[name]
    if (own !== undefined && plainSettingValue(own) !== fixed) {
      const assignment = `${name}=${String(own)}`
      const override = flagSettings?.[name] === undefined ? `${assignment} from clickhouse.url` : `--setting ${assignment}`
      throw new MigrateError('insert_settings_fixed', `Setting ${name} is fixed at ${fixed} for this ClickHouse user, so ${override} cannot apply. Nothing ran.`)
    }
    if (value !== fixed) throw new MigrateError('insert_settings_fixed', insertSettingsFixedMessage(name, fixed, value))
  }
}

function insertSettingsFixedMessage(name: string, value: string, durable: string): string {
  return `Setting ${name} is fixed at ${value} for this ClickHouse user, and chkit migrate needs ${name} = ${durable} so that a statement it records as applied is stored. Nothing ran.`
}
