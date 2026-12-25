import { describe, expect, test } from 'bun:test'

import { consoleLeftoverTarget } from '../../runtime/console-leftovers.js'

const NO_PLUGIN =
  'Your config does not list the obsessiondb() plugin. Install @chkit/plugin-obsessiondb and add obsessiondb() to plugins to keep the ObsessionDB schema rules.'

describe('consoleLeftoverTarget', () => {
  test.each([
    ['https://db.example.com:8443', 'https://db.example.com:8443'],
    ['https://db.example.com', 'https://db.example.com'],
    ['https://db.example.com:443/', 'https://db.example.com'],
    ['http://localhost:8123', 'http://localhost:8123'],
    ['http://localhost:80', 'http://localhost'],
    ['https://user:secret@Example.Host:8443/some/path?password=secret&x=1#part', 'https://example.host:8443'],
    ['https://user:p%40ss@db.example.com', 'https://db.example.com'],
    ['http://clickhouse_1:8123', 'http://clickhouse_1:8123'],
    ['http://[::1]:8123', 'http://[::1]:8123'],
    ['http://[FE80::1]:08123', 'http://[fe80::1]:8123'],
  ])('names the server of %p as %p, without credentials, path or query', (url, server) => {
    expect(consoleLeftoverTarget(url, ['obsessiondb'])).toBe(`With this config, SQL goes to ${server}.`)
  })

  test.each([
    ['http://admin:2024/pass@host:8123'],
    ['http://admin:2024?x@host:8123'],
    ['http://admin:2024#x@host:8123'],
    ['http://admin:123\\x@host:8123'],
    ['https://db.example\\private-token'],
    ['https://alice%3Asecret%40db.example'],
    ['https://user:p@ss@host:8443'],
    ['https://host:8443/db?email=a@b'],
    ['https://bad host'],
    ['http://[fe80::1%25eth0]:8123'],
    ['https://d\u00df.example'],
    ['https://db.example.com:'],
    ['https://db.example.com:8443\n'],
    [' https://db.example.com'],
    ['HTTPS://db.example.com'],
    ['clickhouse://db.example.com:9000'],
    ['db.example.com:8443'],
    ['user:secret@host'],
    ['not a url'],
    [''],
  ])('prints no server for %p, which is not a plain http or https url', (url) => {
    expect(consoleLeftoverTarget(url, ['obsessiondb'])).toBeUndefined()
  })

  test('says to add obsessiondb() when it is not among the loaded plugins', () => {
    expect(consoleLeftoverTarget(undefined, ['backfill'])).toBe(NO_PLUGIN)
    expect(consoleLeftoverTarget(undefined, [])).toBe(NO_PLUGIN)
    expect(consoleLeftoverTarget('http://localhost:8123', ['backfill'])).toBe(
      `With this config, SQL goes to http://localhost:8123.\n${NO_PLUGIN}`,
    )
  })

  test('prints nothing when obsessiondb() is loaded and there is no clickhouse block', () => {
    expect(consoleLeftoverTarget(undefined, ['obsessiondb'])).toBeUndefined()
  })
})
