import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { WorkbenchRequestError } from '../client.js'
import { DatabasePicker } from '../databases.js'
import { describeProblem } from '../problems.js'

const status = HtmlLocator.role('status')
const filter = Locator.tag('input')
const props = { current: 'default', locked: false }

test('a failed database read has an explicit retry and only a successful empty read shows empty state', () => {
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(DatabasePicker, props)
    scene
      .expect(status)
      .toHaveAttribute('aria-busy', 'true')
      .expect(Locator.text('No visible databases.'))
      .toBeAbsent()
      .loadFailed('databases', 'denied')
      .expect(status)
      .toHaveText(/unavailable/)
      .click(HtmlLocator.role('button', { name: 'Retry' }))
      .expect(status)
      .toHaveAttribute('aria-busy', 'true')
      .loaded('databases', [])
      .expect(status)
      .toHaveText('No visible databases.')
      .expect(filter)
      .toBeAbsent()
  }).pipe(Effect.scoped, Effect.runSync)
})

test('the picker filters locally, keeps the current database disabled and emits just a name', () => {
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(DatabasePicker, props)
    scene
      .loaded('databases', [['default'], ['sales']])
      .expect(Locator.text('default'))
      .toBeDisabled()
      .type(filter, 'unknown')
      .expect(status)
      .toHaveText('No matching databases.')
      .type(filter, 'SAL')
      .expect(Locator.text('default'))
      .toBeAbsent()
      .click('sales')
      .emitted('sales')
  }).pipe(Effect.scoped, Effect.runSync)
})

test('transport failures leave the outcome unknown and keep server text out of the problem model', () => {
  for (const reason of ['Network', 'Timeout', 'InvalidResult', 'ResultLimit', 'Http'] as const) {
    const problem = describeProblem(new WorkbenchRequestError({ reason, message: 'private SQL' }), 'run-id')
    expect(problem.id).toBe('run-id')
    expect(JSON.stringify(problem)).not.toContain('private SQL')
    expect(problem.title === 'Execution status unknown').toBe(reason === 'Network' || reason === 'Timeout')
  }
})
