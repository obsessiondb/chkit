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
    'Warning: the ObsessionDB console is gone. chkit ignores the saved login and service selection below and runs SQL through the clickhouse block of your config. Delete these files to remove this warning:',
    ...files.map((path) => `  ${path}`),
  ].join('\n')
}
