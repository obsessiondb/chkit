import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { CopyPlan, Plan, readPlan } from '../plan.js'

const raw = JSON.stringify([
  {
    Plan: {
      'Node Type': 'Join',
      Plans: [
        { 'Node Type': 'Filter', Plans: [{ 'Node Type': 'Read', Description: 'events', Parts: 4 }] },
        { 'Node Type': 'Read', Description: 'users', Parts: 2 },
      ],
    },
  },
])
const props = { raw, steps: readPlan(raw) }
const button = (name: string) => HtmlLocator.role('button', { name })

test('unsupported, malformed or excessive plans fall back to the full raw response', () => {
  const valid = { 'Node Type': 'Read' }
  const plan = (root: unknown) => JSON.stringify([{ Plan: root }])
  expect(readPlan(raw)).toHaveLength(4)
  expect(readPlan(raw)[2]).toEqual({ ancestors: [0, 1], label: 'Read · events', detail: 'Parts  4' })
  for (const body of [
    '',
    'select 1',
    '[]',
    '[{"Plan":null}]',
    plan({ 'Node Type': false }),
    plan({ ...valid, Description: [] }),
    plan({ ...valid, Plans: {} }),
    plan({ ...valid, Plans: [valid, { unexpected: true }] }),
    plan({ ...valid, Plans: Array(500).fill(valid) }),
    plan(Array.from({ length: 25 }).reduce((child) => ({ ...valid, Plans: [child] }), valid)),
  ]) {
    expect(readPlan(body)).toEqual([])
  }
})

test('expansion is local to each branch and survives parent and raw toggles', () => {
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(Plan, props)
    const filter = button('Filter')
    const join = button('Join')
    const toggle = button('Raw plan')
    scene
      .expect(filter)
      .toHaveAttribute('aria-expanded', 'true')
      .click(filter)
      .expect(filter)
      .toHaveAttribute('aria-expanded', 'false')
      .expect(button('Read · events'))
      .toBeAbsent()
      .expect(button('Read · users'))
      .toExist()
      .click(join)
      .expect(filter)
      .toBeAbsent()
      .click(toggle)
      .expect(Locator.tag('pre'))
      .toHaveText(raw)
      .click(toggle)
      .expect(join)
      .toHaveAttribute('aria-expanded', 'false')
      .click(join)
      .expect(filter)
      .toHaveAttribute('aria-expanded', 'false')
      .click(filter)
      .expect(button('Read · events'))
      .toExist()
  }).pipe(Effect.scoped, Effect.runSync)
})

test('copy issues the entire raw plan, prevents duplicates and allows retry after clipboard denial', () => {
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(Plan, props)
    const copy = button('Copy plan')
    const status = HtmlLocator.role('status')
    scene
      .click(button('Join'))
      .click(copy)
      .expectExact(CopyPlan.make({ raw }))
      .expect(copy)
      .toBeDisabled()
      .expect(copy)
      .toHaveAttribute('aria-busy', 'true')
      .expect(status)
      .toHaveText('Copying…')
      .resolve(CopyPlan, { _tag: 'FailedCopy' })
      .expect(copy)
      .toBeDisabled(false)
      .expect(status)
      .toHaveText(/Check clipboard access/)
      .click(copy)
      .expectExact(CopyPlan.make({ raw }))
      .resolve(CopyPlan, { _tag: 'Copied' })
      .expect(copy)
      .toHaveAttribute('aria-busy', 'false')
      .expect(status)
      .toHaveText('Plan copied.')
  }).pipe(Effect.scoped, Effect.runSync)
})
