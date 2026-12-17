import { describe, expect, test } from 'bun:test'
import type { ClickHouseExecutor } from '@chkit/clickhouse'
import type { ResolvedChxConfig } from '@chkit/core'
import type { ChxPlugin } from '../../plugins.js'
import { loadPluginRuntime } from '../../runtime/plugin-runtime/index.js'
import { NULL_EXECUTOR } from '../../runtime/plugin-runtime/null-executor.js'

function makeConfig(plugins: ChxPlugin[]): ResolvedChxConfig {
  return {
    schema: [],
    outDir: '.chkit',
    migrationsDir: 'migrations',
    metaDir: '.chkit/meta',
    plugins: plugins.map((plugin) => ({
      plugin,
      name: plugin.manifest.name,
      enabled: true,
      options: {},
    })),
    check: { unusedTables: true, unusedColumns: true },
    safety: { allowDestructive: false },
  }
}

function withUrl(url: string): ResolvedChxConfig {
  return { ...makeConfig([]), clickhouse: { url, username: 'default', password: '', database: 'default', secure: false } }
}

function makeCommandContext() {
  return {
    config: makeConfig([]),
    configPath: '/fake/clickhouse.config.ts',
    jsonMode: false,
    args: [],
    flags: {},
    print: () => {},
  }
}

describe('onBeforePluginCommand', () => {
  test('returning handled: true skips the original command', async () => {
    let originalRan = false
    const targetPlugin: ChxPlugin = {
      manifest: { name: 'backfill', apiVersion: 1 },
      commands: [
        {
          name: 'run',
          run: () => {
            originalRan = true
            return 0
          },
        },
      ],
    }

    const interceptor: ChxPlugin = {
      manifest: { name: 'obsessiondb', apiVersion: 1 },
      hooks: {
        onBeforePluginCommand: () => ({ handled: true, exitCode: 42 }),
      },
    }

    const config = makeConfig([targetPlugin, interceptor])
    const runtime = await loadPluginRuntime({
      config,
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    const exitCode = await runtime.runPluginCommand('backfill', 'run', makeCommandContext())

    expect(exitCode).toBe(42)
    expect(originalRan).toBe(false)
  })

  test('returning handled: false falls through to original command', async () => {
    let originalRan = false
    const targetPlugin: ChxPlugin = {
      manifest: { name: 'backfill', apiVersion: 1 },
      commands: [
        {
          name: 'run',
          run: () => {
            originalRan = true
            return 0
          },
        },
      ],
    }

    const interceptor: ChxPlugin = {
      manifest: { name: 'obsessiondb', apiVersion: 1 },
      hooks: {
        onBeforePluginCommand: () => ({ handled: false }),
      },
    }

    const config = makeConfig([targetPlugin, interceptor])
    const runtime = await loadPluginRuntime({
      config,
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    const exitCode = await runtime.runPluginCommand('backfill', 'run', makeCommandContext())

    expect(exitCode).toBe(0)
    expect(originalRan).toBe(true)
  })

  test('the owning plugin hook is NOT called for its own commands', async () => {
    let hookCalled = false
    const plugin: ChxPlugin = {
      manifest: { name: 'backfill', apiVersion: 1 },
      commands: [
        {
          name: 'run',
          run: () => 0,
        },
      ],
      hooks: {
        onBeforePluginCommand: () => {
          hookCalled = true
          return { handled: true, exitCode: 99 }
        },
      },
    }

    const config = makeConfig([plugin])
    const runtime = await loadPluginRuntime({
      config,
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    const exitCode = await runtime.runPluginCommand('backfill', 'run', makeCommandContext())

    expect(exitCode).toBe(0)
    expect(hookCalled).toBe(false)
  })

  test('passes correct context to onBeforePluginCommand hook', async () => {
    let receivedContext: Record<string, unknown> = {}
    const targetPlugin: ChxPlugin = {
      manifest: { name: 'backfill', apiVersion: 1 },
      commands: [{ name: 'plan', run: () => 0 }],
    }

    const interceptor: ChxPlugin = {
      manifest: { name: 'obsessiondb', apiVersion: 1 },
      hooks: {
        onBeforePluginCommand: (ctx) => {
          receivedContext = { ...ctx }
          return { handled: false }
        },
      },
    }

    const config = makeConfig([targetPlugin, interceptor])
    const runtime = await loadPluginRuntime({
      config,
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    await runtime.runPluginCommand('backfill', 'plan', {
      ...makeCommandContext(),
      args: ['--window', '7d'],
      flags: { '--window': '7d' },
    })

    expect(receivedContext.targetPlugin).toBe('backfill')
    expect(receivedContext.command).toBe('plan')
    expect(receivedContext.args).toEqual(['--window', '7d'])
  })
})

describe('resolveContext', () => {
  function makeExecutor(name: string, events: string[]): ClickHouseExecutor {
    return {
      ...NULL_EXECUTOR,
      close: async () => {
        events.push(`close:${name}`)
      },
    }
  }

  function makeContextPlugin(
    name: string,
    events: string[],
    executor: ClickHouseExecutor | null,
  ): ChxPlugin {
    return {
      manifest: { name, apiVersion: 1 },
      hooks: {
        getContext: () => {
          events.push(`getContext:${name}`)
          if (!executor) throw new Error('no service')
          return { executor, urlInsertSettings: { async_insert: '1' } }
        },
      },
    }
  }

  test('runs every getContext hook and the last executor wins', async () => {
    const events: string[] = []
    const first = makeExecutor('first', events)
    const second = makeExecutor('second', events)
    const runtime = await loadPluginRuntime({
      config: makeConfig([
        makeContextPlugin('first', events, first),
        makeContextPlugin('second', events, second),
      ]),
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    const ctx = await runtime.resolveContext({
      config: withUrl('http://127.0.0.1:1/?ch_async_insert=1'),
      configPath: '/fake/clickhouse.config.ts',
      command: 'migrate',
      flags: {},
    })

    expect(ctx.executor).toBe(second)
    expect(ctx.hasExecutor).toBe(true)
    // A plugin's executor does not use clickhouse.url, so migrate ignores its settings (#879).
    expect(ctx.urlInsertSettings).toBeUndefined()
    expect(events).toEqual(['getContext:first', 'getContext:second', 'close:first'])
  })

  test('migrate takes the insert settings out of clickhouse.url, other commands keep them there (#879)', async () => {
    const requests: string[][] = []
    const server = Bun.serve({ port: 0, fetch(request) {
      requests.push([...new URL(request.url).searchParams].filter(([key]) => /^(profile|.*async_insert)$/.test(key)).map((pair) => pair.join('=')))
      return new Response('{"readonly":0}\n')
    } })
    const config = withUrl(new URL('?ch_async_insert=1&ch_wait_for_async_insert=0', server.url).href)
    const runtime = await loadPluginRuntime({ config, configPath: '/fake/clickhouse.config.ts', cliVersion: '1.0.0' })
    const resolve = (command: string) => runtime.resolveContext({ config, configPath: '/fake/clickhouse.config.ts', command, flags: {} })
    try {
      const migrate = await resolve('migrate')
      expect(migrate.urlInsertSettings).toEqual({ async_insert: '1', wait_for_async_insert: '0' })
      // The server applies settings in order, so a profile must come first.
      await migrate.executor.command('INSERT INTO t VALUES (1)', { profile: 'x', ...migrate.urlInsertSettings })
      await migrate.executor.command('INSERT INTO t VALUES (2)')
      await runtime.disposeContext(migrate)
      expect(requests).toEqual([
        ['profile=x', 'async_insert=1', 'wait_for_async_insert=0'],
        ['async_insert=0', 'wait_for_async_insert=1'],
      ])

      const query = await resolve('query')
      expect(query.urlInsertSettings).toBeUndefined()
      await query.executor.query('SELECT 1')
      await runtime.disposeContext(query)
      expect(requests.at(-1)).toEqual(['async_insert=1', 'wait_for_async_insert=0'])
    } finally {
      await server.stop(true)
    }
  })

  test('a getContext error closes the current executor', async () => {
    const events: string[] = []
    const first = makeExecutor('first', events)
    const runtime = await loadPluginRuntime({
      config: makeConfig([
        makeContextPlugin('first', events, first),
        makeContextPlugin('broken', events, null),
      ]),
      configPath: '/fake/clickhouse.config.ts',
      cliVersion: '1.0.0',
    })

    await expect(
      runtime.resolveContext({
        config: makeConfig([]),
        configPath: '/fake/clickhouse.config.ts',
        command: 'migrate',
        flags: {},
      }),
    ).rejects.toThrow('Plugin "broken" failed in getContext: no service')
    expect(events).toEqual(['getContext:first', 'getContext:broken', 'close:first'])
  })
})

describe('onBeforeApply', () => {
  test('starts no further hook once the signal is aborted (Ctrl-C, #816)', async () => {
    const controller = new AbortController()
    const ran: string[] = []
    const first: ChxPlugin = {
      manifest: { name: 'first', apiVersion: 1 },
      hooks: {
        onBeforeApply: async () => {
          ran.push('first')
          controller.abort(new Error('interrupted'))
        },
      },
    }
    const second: ChxPlugin = {
      manifest: { name: 'second', apiVersion: 1 },
      hooks: {
        onBeforeApply: () => {
          ran.push('second')
        },
      },
    }
    const config = makeConfig([first, second])
    const runtime = await loadPluginRuntime({ config, configPath: '/fake/clickhouse.config.ts', cliVersion: '1.0.0' })

    const applied = runtime.runOnBeforeApply(
      {
        command: 'migrate',
        config,
        tableScope: { enabled: false, matchedTables: [], matchCount: 0 },
        flags: {},
        migration: 'm.sql',
        sql: 'SELECT 1',
        statements: ['SELECT 1'],
      },
      controller.signal,
    )

    await expect(applied).rejects.toThrow('interrupted')
    expect(ran).toEqual(['first'])
  })
})
