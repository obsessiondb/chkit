import { describe, expect, test } from 'bun:test'

import { consoleLeftoverTarget } from '../../runtime/console-leftovers.js'

const NO_PLUGIN =
  'Your config does not list the obsessiondb() plugin. Add it to plugins to keep the ObsessionDB schema rules.'
const obsessiondb = { plugin: { manifest: { name: 'obsessiondb', apiVersion: 1 } } }
const other = { plugin: { manifest: { name: 'backfill', apiVersion: 1 } } }

function clickhouse(url: string) {
  return { url, username: 'default', password: 'secret', database: 'analytics', secure: url.startsWith('https:') }
}

describe('consoleLeftoverTarget', () => {
  test.each([
    ['https://user:secret@Example.Host:8443/some/path?password=secret&x=1', 'https://example.host:8443'],
    ['http://localhost:8123', 'http://localhost:8123'],
    ['https://service.example.com:443/', 'https://service.example.com'],
    ['http://[::1]:8123', 'http://[::1]:8123'],
  ])('names the server of %p as %p, without credentials, path or query', (url, origin) => {
    expect(consoleLeftoverTarget({ clickhouse: clickhouse(url), plugins: [obsessiondb] })).toBe(
      `With this config, SQL goes to ${origin}, database analytics.`,
    )
  })

  test.each([['localhost:8123'], ['user:secret@host'], ['clickhouse://host:9000'], ['not a url'], ['']])(
    'does not echo %p, a url that is not http or https',
    (url) => {
      expect(consoleLeftoverTarget({ clickhouse: clickhouse(url), plugins: [obsessiondb] })).toBeUndefined()
    },
  )

  test('says to add obsessiondb() when the config does not list it', () => {
    expect(consoleLeftoverTarget({ plugins: [other] })).toBe(NO_PLUGIN)
    expect(consoleLeftoverTarget({ plugins: [] })).toBe(NO_PLUGIN)
    expect(consoleLeftoverTarget({ clickhouse: clickhouse('http://localhost:8123'), plugins: [other] })).toBe(
      `With this config, SQL goes to http://localhost:8123, database analytics.\n${NO_PLUGIN}`,
    )
  })

  test('prints nothing for a config that lists obsessiondb() and has no clickhouse block', () => {
    expect(consoleLeftoverTarget({ plugins: [obsessiondb] })).toBeUndefined()
  })
})
