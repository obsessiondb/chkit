import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKFILL_PLUGIN_ENTRY, CLI_ENTRY, CODEGEN_PLUGIN_ENTRY, createFixture, runCli } from './testkit.test'

function extraArgs(args: string): string {
  return `Got unexpected extra argument(s) (${args})`
}

/**
 * The real backfill and codegen command definitions, without their options
 * schema and with a `run` that prints the call instead of running a backfill
 * or writing files, beside a third-party command that does not set `takesArgs`.
 */
async function createNoArgsFixture() {
  const fixture = await createFixture()
  const home = await mkdtemp(join(tmpdir(), 'chkit-no-args-home-'))
  const pluginsPath = join(fixture.dir, 'no-args-plugins.ts')
  await writeFile(
    pluginsPath,
    `import { definePlugin } from '${CLI_ENTRY}'
import { backfill } from '${BACKFILL_PLUGIN_ENTRY}'
import { codegen } from '${CODEGEN_PLUGIN_ENTRY}'

const hooks = {
  onInit({ command }) { console.error('onInit ' + command) },
  onComplete({ command }) { console.error('onComplete ' + command) },
}

function stubbed(real, withHooks) {
  return {
    manifest: real.manifest,
    hooks: withHooks ? hooks : undefined,
    commands: real.commands.map(({ optionsSchema, ...command }) => ({
      ...command,
      run({ args }) {
        console.log('RAN ' + command.name + ' ' + JSON.stringify(args))
        return 0
      },
    })),
  }
}

export const bf = stubbed(backfill().plugin, true)
export const cg = stubbed(codegen().plugin, false)
export const echoer = definePlugin({
  manifest: { name: 'echoer', apiVersion: 1 },
  commands: [
    { name: 'echo', run({ args }) { console.log('RAN echo ' + JSON.stringify(args)) } },
    { name: 'boom', run() { throw new Error('kaput') } },
  ],
})
`,
    'utf8',
  )
  await writeFile(
    fixture.configPath,
    `import { bf, cg, echoer } from '${pluginsPath}'\n\nexport default {\n  schema: '${fixture.schemaPath}',\n  outDir: '${join(fixture.dir, 'chkit')}',\n  migrationsDir: '${fixture.migrationsDir}',\n  metaDir: '${fixture.metaDir}',\n  plugins: [{ plugin: bf }, { plugin: cg }, { plugin: echoer }],\n}\n`,
    'utf8',
  )
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') }
  return {
    ...fixture,
    run: (args: string[]) => runCli(args, env),
    async cleanup() {
      await rm(fixture.dir, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    },
  }
}

describe('a plugin command with takesArgs: false rejects arguments (#659)', () => {
  test('backfill commands and codegen reject any argument before they run, in every form', async () => {
    const fixture = await createNoArgsFixture()
    try {
      const c = ['--config', fixture.configPath]
      const cases: Array<[string[], string]> = [
        [['plugin', ...c, '--', 'backfill', 'status', '-h'], '-h'],
        [['plugin', ...c, 'backfill', '--', 'status', '-h'], '-h'],
        [['plugin', 'backfill', 'status', 'extra', ...c], 'extra'],
        [['plugin', ...c, 'backfill', 'status', '--', '-h', '--json'], '-h --json'],
        [['plugin', ...c, 'backfill', 'doctor', 'doctor'], 'doctor'],
        [['plugin', ...c, 'backfill', 'cancel', '--', '--help'], '--help'],
        [['codegen', ...c, '--', '-h'], '-h'],
        [['codegen', 'codegen', ...c], 'codegen'],
        [['plugin', ...c, '--', 'codegen', 'codegen', '-h'], '-h'],
      ]
      for (const [args, rest] of cases) {
        const result = fixture.run(args)
        // No RAN on stdout and no hook on stderr: neither the command nor onInit ran.
        expect([args, result.exitCode, result.stdout, result.stderr.trim()]).toEqual([args, 1, '', extraArgs(rest)])
      }
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  test('under --json the usage envelope names the command typed', async () => {
    const fixture = await createNoArgsFixture()
    try {
      const c = ['--config', fixture.configPath]
      const cases: Array<[string[], string, string]> = [
        [['--json', 'plugin', ...c, '--', 'backfill', 'status', '-h'], 'plugin', '-h'],
        [['plugin', '--json', ...c, 'backfill', '--', 'status', '-h'], 'plugin', '-h'],
        [['plugin', ...c, 'backfill', 'status', '--json', 'extra'], 'plugin', 'extra'],
        [['codegen', '--json', ...c, '--', '-h'], 'codegen', '-h'],
      ]
      for (const [args, command, rest] of cases) {
        const result = fixture.run(args)
        expect([args, result.exitCode, result.stderr.trim()]).toEqual([args, 1, extraArgs(rest)])
        expect(JSON.parse(result.stdout)).toEqual({
          command,
          schemaVersion: 1,
          ok: false,
          error: { code: 'usage', message: extraArgs(rest) },
        })
      }
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  test('without arguments the command runs, -- included', async () => {
    const fixture = await createNoArgsFixture()
    try {
      const c = ['--config', fixture.configPath]
      for (const [args, command, stdout] of [
        [['plugin', ...c, 'backfill', '--', 'doctor'], 'plugin', 'RAN doctor []'],
        [['plugin', ...c, 'backfill', 'doctor', '--'], 'plugin', 'RAN doctor []'],
        [['plugin', ...c, '--', 'backfill', 'status'], 'plugin', 'RAN status []'],
        [['codegen', ...c], 'codegen', 'RAN codegen []'],
      ] as const) {
        const result = fixture.run([...args])
        expect([args, result.exitCode, result.stdout.trim()]).toEqual([args, 0, stdout])
        expect(result.stderr.trim().split('\n')).toEqual([`onInit ${command}`, `onComplete ${command}`])
      }
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  test('a command that does not set takesArgs keeps getting its arguments', async () => {
    const fixture = await createNoArgsFixture()
    try {
      const c = ['--config', fixture.configPath]
      for (const args of [
        ['echoer', 'echo', 'x', ...c, '--', '-h'],
        ['plugin', ...c, 'echoer', 'echo', 'x', '--', '-h'],
        ['plugin', ...c, '--', 'echoer', 'echo', 'x', '-h'],
      ]) {
        const result = fixture.run(args)
        expect([args, result.exitCode, result.stdout.trim()]).toEqual([args, 0, 'RAN echo ["x","-h"]'])
      }
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)

  test('a failing plugin command is named in the error, as in chkit-py', async () => {
    const fixture = await createNoArgsFixture()
    try {
      const result = fixture.run(['plugin', '--config', fixture.configPath, 'echoer', 'boom'])
      expect([result.exitCode, result.stderr.trim().split('\n').at(-1)]).toEqual([
        1,
        'Plugin "echoer" failed in command:boom: kaput',
      ])
    } finally {
      await fixture.cleanup()
    }
  }, 60_000)
})
