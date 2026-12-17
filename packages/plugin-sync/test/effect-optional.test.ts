import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'

test('built generator readers, schema and testing imports work without the optional Effect peer', () => {
  const loader = `export function resolve(id, context, next) {
    if (id === 'effect' || id.startsWith('effect/')) throw new Error('Missing optional peer')
    return next(id, context)
  }`
  const result = spawnSync('node', ['--input-type=module', '--eval', `
    import { register } from 'node:module'
    import { rejects } from 'node:assert/strict'
    register("data:text/javascript,${encodeURIComponent(loader)}")
    const { defineStream, rawTable } = await import('@chkit/plugin-sync')
    const { createMemoryJournal } = await import('@chkit/plugin-sync/testing')
    const { toCreateSQL } = await import('@chkit/core')
    const destination = rawTable({ database: 'fixture', name: 'rows' })
    defineStream({ id: 'fixture', destination, async *read() {} })
    createMemoryJournal()
    toCreateSQL(destination)
    await rejects(import('@chkit/plugin-sync/effect'), /Missing optional peer/)
  `], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
})
