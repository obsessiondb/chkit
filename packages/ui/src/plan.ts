import { Effect, Layer, Schema } from 'effect'
import { BrowserHost, Html } from 'effect/ui/html'
import type { Result } from './client.js'

const Step = Schema.Struct({ depth: Schema.Number, label: Schema.String, detail: Schema.String })
type Step = typeof Step.Type
const Plan = Html.component({
  name: 'QueryPlan',
  props: Schema.Struct({ raw: Schema.String, steps: Schema.Array(Step) }),
  model: Schema.Boolean,
  message: Schema.Literal('toggle'),
}).make({
  init: () => false,
  update: ($) => !$.model,
  view: (h, raw) =>
    h.section.class('plan').children(
      h.div.class('toolbar').children(
        h.h3.children('Execution plan'),
        h.button
          .attr('aria-pressed', raw ? 'true' : 'false')
          .on('click', 'toggle')
          .children('Raw plan')
      ),
      raw || !h.props.steps.length
        ? h.pre.children(h.props.raw)
        : h.ol.children(
            ...h.props.steps.map((step) =>
              h.li
                .style({ marginLeft: `${step.depth}rem` })
                .children(h.strong.children(step.label), h.pre.children(step.detail))
            )
          )
    ),
})

// Keep the renderer isolated from the editor, connection, query text and grid.
Effect.runFork(
  Layer.launch(
    BrowserHost.defineElement('chkit-plan', Plan, {
      props: { raw: '', steps: [] },
    })
  )
)

export function renderPlan(result: Result) {
  const raw = result.data.map((row) => String(row[0])).join('\n')
  const steps: Step[] = []
  function add(value: unknown, depth: number) {
    if (!value || typeof value !== 'object' || steps.length >= 500 || depth > 24) throw new Error('Use raw plan')
    const { Plans, 'Node Type': kind, Description, ...detail } = value as Record<string, unknown>
    if (typeof kind !== 'string') throw new Error('Use raw plan')
    steps.push({
      depth,
      label: [kind, Description].filter(Boolean).join(' · '),
      detail: Object.entries(detail)
        .map(([k, v]) => `${k}  ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('\n'),
    })
    if (Array.isArray(Plans)) for (const child of Plans) add(child, depth + 1)
  }
  try {
    add(JSON.parse(raw)[0].Plan, 0)
  } catch {
    const pre = document.createElement('pre')
    pre.textContent = raw || 'No plan returned.'
    return pre
  }
  return Object.assign(document.createElement('chkit-plan'), { raw, steps })
}
