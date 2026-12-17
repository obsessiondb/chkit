import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { ResolvedChxConfig } from '@chkit/core'

import { normalizePluginRegistration } from './plugin-runtime/loader.js'
import { USER_CREDENTIALS_FILE } from './user-config.js'

const SERVICE_SELECTION_FILE = 'obsessiondb.json'

export function consoleLeftoverWarning(userDir: string, projectConfigPath: string): string | undefined {
  const files = [
    join(userDir, USER_CREDENTIALS_FILE),
    join(userDir, SERVICE_SELECTION_FILE),
    join(dirname(projectConfigPath), '.chkit', SERVICE_SELECTION_FILE),
  ].filter((path) => existsSync(path))
  if (files.length === 0) return undefined
  return [
    'Warning: chkit no longer uses the ObsessionDB console (shutdown date: 1 January 2027). It ignores the saved login and service selection below and runs SQL through the clickhouse block of your config. Delete these files to remove this warning:',
    ...files.map((path) => `  ${path}`),
  ].join('\n')
}

export function consoleLeftoverTarget(config: Pick<ResolvedChxConfig, 'clickhouse' | 'plugins'>): string | undefined {
  const lines: string[] = []
  const origin = config.clickhouse ? httpOrigin(config.clickhouse.url) : undefined
  if (config.clickhouse && origin) {
    lines.push(`With this config, SQL goes to ${origin}, database ${config.clickhouse.database}.`)
  }
  if (!config.plugins.some((entry) => normalizePluginRegistration(entry).plugin.manifest.name === 'obsessiondb')) {
    lines.push(
      'Your config does not list the obsessiondb() plugin. Add it to plugins to keep the ObsessionDB schema rules.',
    )
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

function httpOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined
  const { protocol, origin } = new URL(url)
  return protocol === 'http:' || protocol === 'https:' ? origin : undefined
}
