import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

export function consoleLeftoverTarget(url: string | undefined, plugins: readonly string[]): string | undefined {
  const lines: string[] = []
  const server = url === undefined ? undefined : plainServer(url)
  if (server) lines.push(`With this config, SQL goes to ${server}.`)
  if (!plugins.includes('obsessiondb')) {
    lines.push(
      'Your config does not list the obsessiondb() plugin. Install @chkit/plugin-obsessiondb and add obsessiondb() to plugins to keep the ObsessionDB schema rules.',
    )
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

const PLAIN_URL =
  /^(https?):\/\/(?:(?:(?![/?#@\\])[!-~])*@)?([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?(?:[/?#](?:(?![@\\])[!-~])*)?$/

function plainServer(url: string): string | undefined {
  const match = PLAIN_URL.exec(url)
  if (!match) return undefined
  const [, scheme, host, port] = match
  if (scheme === undefined || host === undefined) return undefined
  const defaultPort = scheme === 'https' ? 443 : 80
  const shown = port === undefined || Number(port) === defaultPort ? '' : `:${Number(port)}`
  return `${scheme}://${host.toLowerCase()}${shown}`
}
