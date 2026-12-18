import { describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BIN = join(import.meta.dir, 'create-chkit.ts')

describe('create-chkit --connect', () => {
  test('is rejected as an unknown option before scaffolding anything', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'create-chkit-connect-'))
    try {
      const proc = Bun.spawn({
        cmd: ['bun', BIN, 'my-app', '--example', 'hello', '--skip-install', '--connect', 'clickhouse'],
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])

      expect(exitCode).toBe(1)
      expect(stderr).toContain("unknown option '--connect'")
      expect(stdout).not.toContain('Downloaded')
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('create-chkit --skip-onboarding', () => {
  test('is accepted and changes nothing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'create-chkit-skip-onboarding-'))
    try {
      await writeFile(join(cwd, 'my-app'), '')
      const run = async (extra: string[]) => {
        const proc = Bun.spawn({
          cmd: ['bun', BIN, 'my-app', '--example', 'hello', '--skip-install', ...extra],
          cwd,
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
        return { stderr, exitCode }
      }

      const withFlag = await run(['--skip-onboarding'])
      const without = await run([])

      expect(withFlag.stderr).toContain('my-app exists and is not a directory')
      expect(withFlag).toEqual(without)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
