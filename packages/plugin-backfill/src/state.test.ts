import { describe, expect, spyOn, test } from 'bun:test'
import { fstatSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeJson } from './state.js'

describe('writeJson', () => {
  test('replaces the file instead of truncating it, and leaves no temporary file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chkit-backfill-state-'))
    const runPath = join(dir, 'runs', 'plan.json')

    await writeJson(runPath, { progress: { c1: { status: 'pending', queryId: 'q-1' } } })
    const first = await stat(runPath)
    await writeJson(runPath, { progress: { c1: { status: 'submitted', queryId: 'q-1' } } })
    const second = await stat(runPath)

    // A truncating write keeps the inode; a rename gives the path a new one.
    expect(second.ino).not.toBe(first.ino)
    expect(JSON.parse(await readFile(runPath, 'utf8'))).toEqual({ progress: { c1: { status: 'submitted', queryId: 'q-1' } } })
    expect(await readdir(join(dir, 'runs'))).toEqual(['plan.json'])
    await rm(dir, { recursive: true, force: true })
  })

  test('syncs the temporary file before the rename and the directory after it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chkit-backfill-state-'))
    const runPath = join(dir, 'runs', 'plan.json')
    await writeJson(runPath, { progress: { c1: { status: 'failed' } } })
    const probe = await open(runPath, 'r')
    const fileHandle = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
    await probe.close()
    const seenAtSync: string[] = []
    const sync = spyOn(fileHandle, 'sync').mockImplementation(async () => {
      seenAtSync.push(JSON.parse(readFileSync(runPath, 'utf8')).progress.c1.status)
    })

    await writeJson(runPath, { progress: { c1: { status: 'pending', queryId: 'q-2' } } })
    sync.mockRestore()

    expect(seenAtSync).toEqual(['failed', 'pending'])
    await rm(dir, { recursive: true, force: true })
  })

  test('syncs the parent of each directory it creates', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'chkit-backfill-state-'))
    await writeJson(join(stateDir, 'probe.json'), {})
    const probe = await open(join(stateDir, 'probe.json'), 'r')
    const fileHandle = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
    await probe.close()
    const synced: number[] = []
    const sync = spyOn(fileHandle, 'sync').mockImplementation(async function (this: { fd: number }) {
      synced.push(fstatSync(this.fd).ino)
    })

    await writeJson(join(stateDir, 'runs', 'nested', 'plan.json'), { progress: {} })
    sync.mockRestore()

    expect(synced).toContain(statSync(stateDir).ino)
    expect(synced).toContain(statSync(join(stateDir, 'runs')).ino)
    await rm(stateDir, { recursive: true, force: true })
  })
})
