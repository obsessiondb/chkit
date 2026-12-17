const INSERT_SETTING_URL_KEYS = new Map([
  ['ch_async_insert', 'async_insert'],
  ['clickhouse_setting_async_insert', 'async_insert'],
  ['ch_wait_for_async_insert', 'wait_for_async_insert'],
  ['clickhouse_setting_wait_for_async_insert', 'wait_for_async_insert'],
])

/**
 * Takes the two insert settings migrate accepts out of clickhouse.url (#879).
 * Left in the URL, @clickhouse/client would send them before a statement's
 * `profile` setting, which could then change them. The last assignment of a
 * setting wins, under either prefix, as with repeated `--setting` flags.
 */
export function splitInsertSettings(url: string): { url: string; settings?: Record<string, string> } {
  if (!URL.canParse(url)) return { url }
  const parsed = new URL(url)
  const settings: Record<string, string> = {}
  for (const [key, value] of [...parsed.searchParams]) {
    const name = INSERT_SETTING_URL_KEYS.get(key)
    if (name === undefined) continue
    settings[name] = value
    parsed.searchParams.delete(key)
  }
  return Object.keys(settings).length > 0 ? { url: parsed.href, settings } : { url }
}
