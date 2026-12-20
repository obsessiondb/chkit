import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'
import type { WorkbenchRequestError } from './client.js'

const Actions = UiSchema.TaggedEnum({ Inspected: {}, Toggled: {} })
const Details = Schema.Struct({ title: Schema.String, hint: Schema.String, id: Schema.String })
const Problems = Html.component({
  name: 'QueryProblems',
  props: Schema.Struct({ problem: Schema.NullOr(Details) }),
  model: Schema.Boolean,
  message: Actions,
  events: Schema.Literal('inspect'),
}).make({
  init: () => false,
  update: {
    Inspected: ($) => $.emit('inspect'),
    Toggled: ($) => !$.model,
  },
  view: (h, expanded) => {
    const { problem } = h.props
    if (!problem) return h.div()
    return h.section.attr('aria-label', 'Query problem').children(
      h.h3(problem.title),
      h.p(problem.hint),
      h.div.class('toolbar').children(
        h.button.on('click', Actions.Inspected()).children('View failed SQL'),
        h.button
          .class('quiet')
          .attr('aria-expanded', expanded ? 'true' : 'false')
          .on('click', Actions.Toggled())
          .children('Query ID'),
        expanded && h.code(problem.id)
      )
    )
  },
})

export function setupProblems(container: HTMLElement, inspect: () => void) {
  return BrowserHost.mountEffect(Problems, { problem: null }, container, { head: false, onEmit: inspect })
}

export function describeProblem(error: WorkbenchRequestError, id: string) {
  const limits =
    error.reason === 'ResultLimit' ||
    error.reason === 'ResponseLimit' ||
    /TOO_MANY_ROWS_OR_BYTES|Limit for result exceeded/i.test(error.message)
  if (limits)
    return {
      id,
      title: 'Result limit reached',
      hint: 'Select fewer rows or columns. No partial result was kept.',
    }
  if (error.reason === 'Network' || error.reason === 'Timeout')
    return {
      id,
      title: 'Execution status unknown',
      hint: 'Check Monitor for this query ID before running again. The server may still be working.',
    }
  if (error.reason === 'InvalidResult')
    return {
      id,
      title: 'Unable to display this result',
      hint: 'Check the output format. The statement may already have completed.',
    }
  return {
    id,
    title: 'Query failed',
    hint: 'Review the submitted SQL and settings. Changes to this draft are separate.',
  }
}
