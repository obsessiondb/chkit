import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { resolveConfig } from '@chkit/core'

import { BackfillConfigError } from './errors.js'
import { LOCAL_FLAG_DEPRECATION } from './options.js'
import * as planner from './planner.js'
import * as sdk from './sdk.js'
import * as root from './index.js'
import { backfill, createBackfillPlugin } from './plugin.js'

const pluginBackfillPackage = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
) as {
  exports: Record<string, { source: string; types: string; default: string }>
}

describe('@chkit/plugin-backfill plugin surface', () => {
  afterEach(() => {
    mock.restore()
  })

  test('exposes commands and typed registration helper', () => {
    const plugin = createBackfillPlugin()
    const registration = backfill({ maxParallelChunks: 4 })

    expect(plugin.manifest.name).toBe('backfill')
    expect(plugin.manifest.apiVersion).toBe(1)
    expect(plugin.commands.map((command) => command.name)).toEqual([
      'plan',
      'run',
      'resume',
      'status',
      'cancel',
      'doctor',
    ])
    expect(registration.name).toBe('backfill')
    expect(registration.enabled).toBe(true)
    expect(registration.options?.maxParallelChunks).toBe(4)
  })

  test('plan turns parallel replicas off under the setting name every ClickHouse version accepts', async () => {
    // enable_parallel_replicas is only an alias from 24.10 on; older servers reject it
    // with UNKNOWN_SETTING, so every planning query would fail there.
    const sent: unknown[] = []
    spyOn(planner, 'buildBackfillPlan').mockImplementation(async (input) => {
      sent.push(input.querySettings)
      throw new BackfillConfigError('stop after capturing the settings')
    })
    const plan = createBackfillPlugin().commands.find((command) => command.name === 'plan')

    const exitCode = await plan?.run({
      args: [],
      flags: {},
      jsonMode: true,
      options: { target: 'app.events' },
      rawOptions: {},
      config: resolveConfig({ schema: './schema.ts', clickhouse: { url: 'http://127.0.0.1:1', database: 'app' } }),
      configPath: '/project/clickhouse.config.ts',
      print: () => {},
    })

    expect(exitCode).toBe(2)
    expect(sent).toEqual([{ allow_experimental_parallel_reading_from_replicas: 0 }])
  })

  test('every command accepts the deprecated --local and prints the deprecation when it is passed', async () => {
    const plugin = createBackfillPlugin()
    const printed: unknown[] = []
    spyOn(console, 'error').mockImplementation((line) => {
      printed.push(line)
    })
    const status = plugin.commands.find((command) => command.name === 'status')
    const context = (flags: Record<string, boolean>) => ({
      args: [],
      flags,
      jsonMode: true,
      options: { planId: '0123456789abcdef' },
      rawOptions: {},
      config: resolveConfig({ schema: './schema.ts' }),
      configPath: '/project/clickhouse.config.ts',
      print: () => {},
    })

    await status?.run(context({}))
    expect(printed).toEqual([])
    await status?.run(context({ '--local': true }))

    expect(printed).toEqual([LOCAL_FLAG_DEPRECATION])
    expect(plugin.commands.map((command) => command.flags.filter((flag) => flag.name === '--local'))).toEqual(
      plugin.commands.map(() => [{ name: '--local', type: 'boolean', description: 'Deprecated: backfills always run locally' }]),
    )
  })

  test('the check report prints the text of the unconfirmed submission finding under the status line', () => {
    const report = createBackfillPlugin().hooks?.onCheckReport
    const lines = (result: Parameters<NonNullable<typeof report>>[0]['result']): string[] => {
      const printed: string[] = []
      report?.({ result, print: (line) => printed.push(line) })
      return printed
    }
    const unverified = { code: 'backfill_submitted_unverified', message: 'Marker text.', severity: 'warn' } as const
    const pending = { code: 'backfill_required_pending', message: 'Pending text.', severity: 'error' } as const

    expect(lines({ plugin: 'backfill', evaluated: true, ok: true, findings: [] })).toEqual(['backfill check: ok'])
    expect(lines({ plugin: 'backfill', evaluated: true, ok: true, findings: [unverified] })).toEqual([
      'backfill check: ok',
      'backfill: Marker text.',
    ])
    expect(lines({ plugin: 'backfill', evaluated: true, ok: false, findings: [pending, unverified] })).toEqual([
      'backfill check: failed (backfill_required_pending, backfill_submitted_unverified)',
      'backfill: Marker text.',
    ])
  })

  test('createBackfillPlugin carries factory options into runtime schemas', () => {
    const plugin = createBackfillPlugin({
      maxParallelChunks: 4,
      stateDir: './state',
    })
    const plan = plugin.commands.find((command) => command.name === 'plan')
    const run = plugin.commands.find((command) => command.name === 'run')

    const pluginResult = plugin.optionsSchema?.safeParse({})
    const planResult = plan?.optionsSchema?.safeParse({ target: 'app.events' })
    const runResult = run?.optionsSchema?.safeParse({ planId: '0123456789abcdef' })

    expect(pluginResult?.success).toBe(true)
    expect(planResult?.success).toBe(true)
    expect(runResult?.success).toBe(true)
    if (!pluginResult?.success || !planResult?.success || !runResult?.success) return
    expect(pluginResult.data.maxParallelChunks).toBe(4)
    expect(planResult.data.maxParallelChunks).toBe(4)
    expect(planResult.data.stateDir).toBe('./state')
    expect(runResult.data.stateDir).toBe('./state')
  })

  test('keeps internals off the package root and exposes them via sdk', () => {
    expect(root).not.toHaveProperty('analyzeAndChunk')
    expect(root).not.toHaveProperty('executeBackfill')

    expect(sdk).toHaveProperty('analyzeAndChunk')
    expect(sdk).toHaveProperty('configureSync')
    expect(sdk).toHaveProperty('generateChunkPlan')
    expect(sdk).toHaveProperty('getBackfillLogger')
    expect(sdk).toHaveProperty('getConsoleSink')
    expect(sdk).toHaveProperty('executeBackfill')
    expect(sdk).toHaveProperty('buildChunkExecutionSql')
    expect(sdk).toHaveProperty('buildWhereClauseFromChunk')
    expect(sdk).toHaveProperty('encodeChunkPlanForPersistence')
    expect(sdk).toHaveProperty('decodeChunkPlanFromPersistence')
    expect(sdk).toHaveProperty('generateIdempotencyToken')
  })

  test('package exports declare root and sdk subpath separately', () => {
    expect(pluginBackfillPackage.exports['.']).toEqual({
      source: './src/index.ts',
      types: './dist/index.d.ts',
      default: './dist/index.js',
    })
    expect(pluginBackfillPackage.exports['./sdk']).toEqual({
      source: './src/sdk.ts',
      types: './dist/sdk.d.ts',
      default: './dist/sdk.js',
    })
  })
})
