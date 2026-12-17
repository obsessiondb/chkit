import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { createJournalTableName, getLiveEnv, runCli } from './e2e-testkit.js'
import { BACKFILL_PLUGIN_ENTRY, WORKSPACE_ROOT } from './testkit.test.js'

const OBSESSIONDB_PLUGIN_ENTRY = join(WORKSPACE_ROOT, 'packages/plugin-obsessiondb/src/index.ts')
const WARNING =
  'Warning: the ObsessionDB console is gone. chkit ignores the saved login and service selection below and runs SQL through the clickhouse block of your config. Delete these files to remove this warning:'
const LOCAL_DEPRECATION = 'Deprecated: backfills always run locally, so --local does nothing. The next release removes it.'

interface Project {
  dir: string
  configPath: string
  xdg: string
  env: Record<string, string>
}

async function createProject(input: { clickhouse: boolean; plugins?: boolean | 'backfill' }): Promise<Project> {
  const dir = await mkdtemp(join(tmpdir(), 'chkit-console-leftovers-'))
  const configPath = join(dir, 'clickhouse.config.ts')
  const xdg = join(dir, 'xdg')
  const liveEnv = getLiveEnv()
  const clickhouse = input.clickhouse
    ? `  clickhouse: {\n` +
      `    url: '${liveEnv.clickhouseUrl}',\n` +
      `    username: '${liveEnv.clickhouseUser}',\n` +
      `    password: '${liveEnv.clickhousePassword}',\n` +
      `    database: '${liveEnv.clickhouseDatabase}',\n` +
      `  },\n`
    : ''
  const withObsessionDB = input.plugins === true
  const plugins = input.plugins
    ? {
        imports:
          `import { backfill } from '${BACKFILL_PLUGIN_ENTRY}'\n` +
          (withObsessionDB ? `import { obsessiondb } from '${OBSESSIONDB_PLUGIN_ENTRY}'\n` : '') +
          '\n',
        list: `  plugins: [backfill()${withObsessionDB ? ', obsessiondb()' : ''}],\n`,
      }
    : { imports: '', list: '' }
  await mkdir(join(xdg, 'chkit'), { recursive: true })
  await writeFile(
    configPath,
    `${plugins.imports}export default {\n` +
      `  schema: [],\n` +
      `  outDir: '${join(dir, 'chkit')}',\n` +
      `  migrationsDir: '${join(dir, 'chkit/migrations')}',\n` +
      `  metaDir: '${join(dir, 'chkit/meta')}',\n` +
      plugins.list +
      clickhouse +
      `}\n`,
    'utf8',
  )
  return {
    dir,
    configPath,
    xdg,
    env: { XDG_CONFIG_HOME: xdg, CHKIT_JOURNAL_TABLE: createJournalTableName('console_leftovers'), CI: '1' },
  }
}

async function saveLogin(project: Project): Promise<string> {
  const path = join(project.xdg, 'chkit', 'credentials.json')
  await writeFile(path, JSON.stringify({ access_token: 'tok', base_url: 'https://console-api.invalid' }), 'utf8')
  return path
}

async function saveSelection(directory: string): Promise<string> {
  const path = join(directory, 'obsessiondb.json')
  await mkdir(directory, { recursive: true })
  await writeFile(path, JSON.stringify({ service_slug: 'prod', service_name: 'prod' }), 'utf8')
  return path
}

describe('leftover ObsessionDB console state', () => {
  test('status runs against the clickhouse block and warns about a saved login and selection', async () => {
    const project = await createProject({ clickhouse: true })
    try {
      const login = await saveLogin(project)
      const userSelection = await saveSelection(join(project.xdg, 'chkit'))
      const projectSelection = await saveSelection(join(project.dir, '.chkit'))

      const result = runCli(project.dir, ['status', '--config', project.configPath, '--json'], project.env)

      expect(result.stderr).toBe(`${WARNING}\n  ${login}\n  ${userSelection}\n  ${projectSelection}\n`)
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ command: 'status', total: 0, applied: 0 })
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('a committed service selection alone warns too', async () => {
    const project = await createProject({ clickhouse: true })
    try {
      const projectSelection = await saveSelection(join(project.dir, '.chkit'))

      const result = runCli(project.dir, ['status', '--config', project.configPath, '--json'], project.env)

      expect(result.stderr).toBe(`${WARNING}\n  ${projectSelection}\n`)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('an empty --config value reads the selection beside the default config', async () => {
    const project = await createProject({ clickhouse: true })
    try {
      const projectSelection = await realpath(await saveSelection(join(project.dir, '.chkit')))

      const result = runCli(project.dir, ['status', '--config=', '--json'], project.env)

      expect(result.stderr).toBe(`${WARNING}\n  ${projectSelection}\n`)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('nothing is printed without leftover files', async () => {
    const project = await createProject({ clickhouse: true })
    try {
      const result = runCli(project.dir, ['status', '--config', project.configPath, '--json'], project.env)

      expect(result.stderr).toBe('')
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('a saved login without a clickhouse block fails with the error that names the block', async () => {
    const project = await createProject({ clickhouse: false })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, ['status', '--config', project.configPath], project.env)

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toBe(
        `${WARNING}\n  ${login}\nclickhouse config is required for status (journal is stored in ClickHouse)\n`,
      )
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('a saved login is not a profile: outside a project the config is not found', async () => {
    const project = await createProject({ clickhouse: false })
    try {
      const login = await saveLogin(project)
      const empty = join(project.dir, 'empty')
      await mkdir(empty)

      const result = runCli(empty, ['query', 'SELECT 1'], project.env)

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain(`${WARNING}\n  ${login}\n`)
      expect(result.stderr).toContain(`and no profile config at ${join(project.xdg, 'chkit', 'config.ts')}.`)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })
})

describe('removed ObsessionDB console commands and flags', () => {
  test('--service, the obsessiondb commands and backfill submit and list are unknown', async () => {
    const project = await createProject({ clickhouse: false, plugins: true })
    try {
      const config = ['--config', project.configPath]

      const service = runCli(project.dir, ['status', ...config, '--service', 'prod'], project.env)
      const login = runCli(project.dir, ['obsessiondb', 'login', ...config], project.env)
      const submit = runCli(project.dir, ['plugin', 'backfill', 'submit', ...config], project.env)
      const list = runCli(project.dir, ['plugin', 'backfill', 'list', ...config], project.env)
      const jobId = runCli(project.dir, ['plugin', 'backfill', 'status', ...config, '--job-id', 'job-1'], project.env)

      expect([service.exitCode, service.stderr]).toEqual([1, 'Unknown flag: --service\n'])
      expect(login.exitCode).toBe(1)
      expect(login.stderr).toContain('Unknown command: obsessiondb')
      const available = 'plan, run, resume, status, cancel, doctor'
      expect([submit.exitCode, submit.stdout, submit.stderr]).toEqual([1, '', `Unknown backfill command "submit". Available: ${available}.\n`])
      expect([list.exitCode, list.stdout, list.stderr]).toEqual([1, '', `Unknown backfill command "list". Available: ${available}.\n`])
      expect([jobId.exitCode, jobId.stderr]).toEqual([1, 'Unknown flag: --job-id\n'])
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test.each([
    ['backfill() alone', 'backfill'],
    ['backfill() and obsessiondb()', true],
  ] as const)('--local on a backfill command prints the deprecation and the command still runs: %s', async (_name, plugins) => {
    const project = await createProject({ clickhouse: false, plugins })
    try {
      const args = ['plugin', 'backfill', 'status', '--config', project.configPath, '--plan-id', '0123456789abcdef']

      const withFlag = runCli(project.dir, [...args, '--local'], project.env)
      const without = runCli(project.dir, args, project.env)

      expect(withFlag.stderr).toBe(`${LOCAL_DEPRECATION}\n${without.stderr}`)
      expect(without.stderr).not.toContain('Deprecated')
      expect(withFlag.exitCode).toBe(without.exitCode)
      expect(withFlag.stdout).toBe(without.stdout)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('--local and leftover files each print once', async () => {
    const project = await createProject({ clickhouse: false, plugins: 'backfill' })
    try {
      const login = await saveLogin(project)

      const result = runCli(
        project.dir,
        ['plugin', 'backfill', 'status', '--config', project.configPath, '--plan-id', '0123456789abcdef', '--local', '--json'],
        project.env,
      )

      expect(result.stderr.startsWith(`${WARNING}\n  ${login}\n${LOCAL_DEPRECATION}\n`)).toBe(true)
      expect(result.stderr.split(WARNING)).toHaveLength(2)
      expect(result.stderr.split(LOCAL_DEPRECATION)).toHaveLength(2)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })
})
