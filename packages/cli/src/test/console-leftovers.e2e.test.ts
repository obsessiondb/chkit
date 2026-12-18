import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { createJournalTableName, getLiveEnv, runCli } from './e2e-testkit.js'
import { BACKFILL_PLUGIN_ENTRY, WORKSPACE_ROOT } from './testkit.test.js'

const OBSESSIONDB_PLUGIN_ENTRY = join(WORKSPACE_ROOT, 'packages/plugin-obsessiondb/src/index.ts')
const WARNING =
  'Warning: chkit no longer uses the ObsessionDB console (shutdown date: 1 January 2027). It ignores the saved login and service selection below and runs SQL through the clickhouse block of your config. Delete these files to remove this warning:'
const NO_PLUGIN =
  'Your config does not list the obsessiondb() plugin. Install @chkit/plugin-obsessiondb and add obsessiondb() to plugins to keep the ObsessionDB schema rules.'
const LOCAL_DEPRECATION = 'Deprecated: backfills always run locally, so --local does nothing. The next release removes it.'

interface Project {
  dir: string
  configPath: string
  xdg: string
  env: Record<string, string>
}

async function createProject(input: {
  clickhouse: boolean
  plugins?: boolean | 'backfill' | 'obsessiondb-disabled'
}): Promise<Project> {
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
  const obsessiondbEntry =
    input.plugins === true
      ? ', obsessiondb()'
      : input.plugins === 'obsessiondb-disabled'
        ? ', { plugin: obsessiondb(), enabled: false }'
        : ''
  const plugins = input.plugins
    ? {
        imports:
          `import { backfill } from '${BACKFILL_PLUGIN_ENTRY}'\n` +
          (obsessiondbEntry ? `import { obsessiondb } from '${OBSESSIONDB_PLUGIN_ENTRY}'\n` : '') +
          '\n',
        list: `  plugins: [backfill()${obsessiondbEntry}],\n`,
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

function target(): string {
  const liveEnv = getLiveEnv()
  return `With this config, SQL goes to ${new URL(liveEnv.clickhouseUrl).origin}.`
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

      expect(result.stderr).toBe(
        `${WARNING}\n  ${login}\n  ${userSelection}\n  ${projectSelection}\n${target()}\n${NO_PLUGIN}\n`,
      )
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

      expect(result.stderr).toBe(`${WARNING}\n  ${projectSelection}\n${target()}\n${NO_PLUGIN}\n`)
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

      expect(result.stderr).toBe(`${WARNING}\n  ${projectSelection}\n${target()}\n${NO_PLUGIN}\n`)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('a config that lists obsessiondb() gets only the server line', async () => {
    const project = await createProject({ clickhouse: true, plugins: true })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, ['status', '--config', project.configPath, '--json'], project.env)

      expect(result.stderr).toBe(`${WARNING}\n  ${login}\n${target()}\n`)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('a disabled obsessiondb() registration counts as missing', async () => {
    const project = await createProject({ clickhouse: true, plugins: 'obsessiondb-disabled' })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, ['status', '--config', project.configPath, '--json'], project.env)

      expect(result.stderr).toBe(`${WARNING}\n  ${login}\n${target()}\n${NO_PLUGIN}\n`)
      expect(result.exitCode).toBe(0)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test.each([
    [['obsessiondb', 'login']],
    [['constructor']],
    [['__proto__']],
  ])('an unknown command gets the warning first, without the config lines: %p', async (args) => {
    const project = await createProject({ clickhouse: true })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, args, project.env)

      expect([result.exitCode, result.stderr]).toEqual([1, `${WARNING}\n  ${login}\nUnknown command: ${args[0]}\n`])
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test.each([
    [['init', '--help']],
    [['--help']],
    [['--help-plugins']],
    [['--version']],
    [['status', '--help']],
    [['migrate', '-h']],
    [['query', '--help']],
    [['plugin', '--help']],
  ])('init and the help of a built-in command do not warn: %p', async (args) => {
    const project = await createProject({ clickhouse: false })
    try {
      await saveLogin(project)
      await saveSelection(join(project.xdg, 'chkit'))
      await saveSelection(join(project.dir, '.chkit'))

      const result = runCli(project.dir, args, project.env)

      expect([result.exitCode, result.stderr]).toEqual([0, ''])
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test.each([
    [['status', '--help-plugins']],
    [['pull', '-h']],
    [['pull', 'schema', '--help']],
    [['codegen', '-h']],
  ])('a help that reads the config prints the warning without the config lines: %p', async (args) => {
    const project = await createProject({ clickhouse: true })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, args, project.env)

      expect([result.exitCode, result.stderr]).toEqual([0, `${WARNING}\n  ${login}\n`])
      expect(result.stdout).not.toBe('')
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('the plugin listing is a command: it prints the config lines too', async () => {
    const project = await createProject({ clickhouse: true, plugins: 'backfill' })
    try {
      const login = await saveLogin(project)

      const result = runCli(project.dir, ['plugin'], project.env)

      expect([result.exitCode, result.stderr]).toEqual([0, `${WARNING}\n  ${login}\n${target()}\n${NO_PLUGIN}\n`])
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
        `${WARNING}\n  ${login}\n${NO_PLUGIN}\nclickhouse config is required for status (journal is stored in ClickHouse)\n`,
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
  test('--service, the obsessiondb commands, backfill submit and list are unknown, and no login is a target', async () => {
    const project = await createProject({ clickhouse: false, plugins: true })
    try {
      const config = ['--config', project.configPath]

      const service = runCli(project.dir, ['status', ...config, '--service', 'prod'], project.env)
      const login = runCli(project.dir, ['obsessiondb', 'login', ...config], project.env)
      const submit = runCli(project.dir, ['plugin', 'backfill', 'submit', ...config], project.env)
      const list = runCli(project.dir, ['plugin', 'backfill', 'list', ...config], project.env)
      const jobId = runCli(project.dir, ['plugin', 'backfill', 'status', ...config, '--job-id', 'job-1'], project.env)
      const serviceSlug = runCli(
        project.dir,
        ['plugin', 'backfill', 'status', ...config, '--service-slug', 'prod'],
        project.env,
      )
      const query = runCli(project.dir, ['query', 'SELECT 1', ...config], project.env)

      expect([service.exitCode, service.stderr]).toEqual([1, 'Unknown flag: --service\n'])
      expect(login.exitCode).toBe(1)
      expect(login.stderr).toContain('Unknown command: obsessiondb')
      const available = 'plan, run, resume, status, cancel, doctor'
      expect([submit.exitCode, submit.stdout, submit.stderr]).toEqual([1, '', `Unknown backfill command "submit". Available: ${available}.\n`])
      expect([list.exitCode, list.stdout, list.stderr]).toEqual([1, '', `Unknown backfill command "list". Available: ${available}.\n`])
      expect([jobId.exitCode, jobId.stderr]).toEqual([1, 'Unknown flag: --job-id\n'])
      expect([serviceSlug.exitCode, serviceSlug.stderr]).toEqual([1, 'Unknown flag: --service-slug\n'])
      expect([query.exitCode, query.stdout, query.stderr]).toEqual([1, '', 'clickhouse config is required for query\n'])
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

  test('--local on a command that fails on its options prints only the error', async () => {
    const project = await createProject({ clickhouse: false, plugins: 'backfill' })
    try {
      const result = runCli(
        project.dir,
        ['plugin', 'backfill', 'status', '--config', project.configPath, '--plan-id', 'bad', '--local', '--json'],
        project.env,
      )

      expect([result.exitCode, result.stderr]).toEqual([2, ''])
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        command: 'status',
        error: 'Invalid value for --plan-id. Expected a 16-char lowercase hex id.',
      })
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })

  test('--local on a plan without a target prints the notice before the error', async () => {
    const project = await createProject({ clickhouse: false, plugins: 'backfill' })
    try {
      const result = runCli(
        project.dir,
        ['plugin', 'backfill', 'plan', '--config', project.configPath, '--local', '--json'],
        project.env,
      )

      expect([result.exitCode, result.stderr]).toEqual([2, `${LOCAL_DEPRECATION}\n`])
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        command: 'plan',
        error:
          'ClickHouse connection is required for backfill planning. Configure clickhouse in your clickhouse.config.ts.',
      })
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

      expect(result.stderr.startsWith(`${WARNING}\n  ${login}\n${NO_PLUGIN}\n${LOCAL_DEPRECATION}\n`)).toBe(true)
      expect(result.stderr.split(WARNING)).toHaveLength(2)
      expect(result.stderr.split(LOCAL_DEPRECATION)).toHaveLength(2)
    } finally {
      await rm(project.dir, { recursive: true, force: true })
    }
  })
})
