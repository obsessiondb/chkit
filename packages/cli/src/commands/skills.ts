import { spawnSync } from 'node:child_process'
import process from 'node:process'

export interface SpawnResult {
  status: number | null
}

export type SkillsSpawner = (command: string, args: string[]) => SpawnResult

function defaultSpawn(command: string, args: string[]): SpawnResult {
  const runner = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const result = spawnSync(runner, [command, ...args], { stdio: 'inherit' })
  return { status: result.status }
}

export async function cmdSkills(
  args: string[],
  spawn: SkillsSpawner = defaultSpawn,
): Promise<number> {
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    console.log('Usage: chkit skills <args>')
    console.log('')
    console.log('Proxies to the `skills` CLI. For example:')
    console.log('  chkit skills add obsessiondb/chkit')
    return args.length === 0 ? 1 : 0
  }

  const result = spawn('skills', args)
  return result.status ?? 1
}
