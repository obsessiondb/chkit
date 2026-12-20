import { Effect, Schema } from 'effect'
import { Command, UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'
import type { Result } from './client.js'

const isPlan = Schema.is(Schema.Tuple([Schema.Struct({ Plan: Schema.Unknown })]))
const isNode = Schema.is(
  Schema.Struct({
    'Node Type': Schema.NonEmptyString,
    Description: Schema.optional(Schema.String),
    Plans: Schema.optional(Schema.Array(Schema.Unknown)),
  })
)

const Step = Schema.Struct({
  ancestors: Schema.Array(Schema.Int),
  label: Schema.String,
  detail: Schema.String,
})
type Step = typeof Step.Type

const Message = UiSchema.TaggedEnum({
  ToggledRaw: {},
  ToggledNode: { index: Schema.Int },
  ClickedCopy: {},
  Copied: {},
  FailedCopy: {},
})

const copyStatus = {
  ready: '',
  copying: 'Copying…',
  copied: 'Plan copied.',
  failed: 'Could not copy. Check clipboard access or select the raw plan.',
}

// The component owns the command. Its completion cannot update a replacement plan.
export const CopyPlan = Command.make('CopyPlan', { args: { raw: Schema.String } }, ({ raw }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(raw)).pipe(
    Effect.match({ onSuccess: () => Message.Copied(), onFailure: () => Message.FailedCopy() })
  )
)

export const Plan = Html.component({
  name: 'QueryPlan',
  props: Schema.Struct({ raw: Schema.String, steps: Schema.Array(Step) }),
  model: Schema.Struct({
    raw: Schema.Boolean,
    collapsed: Schema.Array(Schema.Int),
    copy: Schema.Literals(['ready', 'copying', 'copied', 'failed']),
  }),
  message: Message,
}).make({
  init: () => ({ raw: false, collapsed: [], copy: 'ready' }),
  update: {
    ToggledRaw: ($) => $.evolve({ raw: !$.model.raw }),
    ToggledNode: ($, { index }) => {
      const { collapsed } = $.model
      return $.evolve({
        collapsed: collapsed.includes(index) ? collapsed.filter((id) => id !== index) : [...collapsed, index],
      })
    },
    ClickedCopy: ($) =>
      $.model.copy === 'copying'
        ? $.model
        : $.evolve({ copy: 'copying' }).run(CopyPlan.make({ raw: $.props.raw })),
    Copied: ($) => $.evolve({ copy: 'copied' }),
    FailedCopy: ($) => $.evolve({ copy: 'failed' }),
  },
  view: (h, model) => {
    const copying = model.copy === 'copying'
    const collapsed = new Set(model.collapsed)
    return h.section.class('plan').children(
      h.div.class('toolbar').children(
        h.h3.children('Execution plan'),
        h.button
          .attr('aria-pressed', model.raw ? 'true' : 'false')
          .on('click', Message.ToggledRaw())
          .children('Raw plan'),
        h.button
          .disabled(copying)
          .attr('aria-busy', copying ? 'true' : 'false')
          .on('click', Message.ClickedCopy())
          .children('Copy plan'),
        h.small.attr('role', 'status').attr('aria-live', 'polite').children(copyStatus[model.copy])
      ),
      model.raw
        ? h.pre.children(h.props.raw)
        : h.ol.children(
            ...h.props.steps.map(({ ancestors, label, detail }, index) => {
              if (ancestors.some((id) => collapsed.has(id))) return false
              const expanded = !collapsed.has(index)
              const hasChildren = (h.props.steps[index + 1]?.ancestors.length ?? 0) > ancestors.length
              return h.li
                .key(String(index))
                .style({ marginLeft: `min(${ancestors.length}rem, 24%)` })
                .children(
                  detail || hasChildren
                    ? h.button
                        .attr('aria-expanded', expanded ? 'true' : 'false')
                        .on('click', Message.ToggledNode({ index }))
                        .children(h.span.attr('aria-hidden', 'true').children(expanded ? '▾ ' : '▸ '), label)
                    : h.strong.children(label),
                  expanded && detail !== '' && h.pre.children(detail)
                )
            })
          )
    )
  },
})

export const planLayer = BrowserHost.defineElement('chkit-plan', Plan, {
  props: { raw: '', steps: [] },
})

export function renderPlan(result: Result) {
  const raw = result.data.map((row) => String(row[0])).join('\n')
  const steps = readPlan(raw)
  if (steps.length) return Object.assign(document.createElement('chkit-plan'), { raw, steps })
  const pre = document.createElement('pre')
  pre.textContent = raw || 'No plan returned.'
  return pre
}

// If any branch is unsupported, show the complete raw plan instead of a partial tree.
export function readPlan(raw: string): Step[] {
  const steps: Step[] = []
  function add(value: unknown, ancestors: number[]): boolean {
    if (steps.length >= 500 || ancestors.length > 24 || !isNode(value)) return false
    const { Plans, 'Node Type': kind, Description, ...detail } = value
    const path = [...ancestors, steps.length]
    steps.push({
      ancestors,
      label: [kind, Description].filter(Boolean).join(' · '),
      detail: Object.entries(detail)
        .map(([k, v]) => `${k}  ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('\n'),
    })
    return !Plans || Plans.every((child) => add(child, path))
  }
  try {
    const root: unknown = JSON.parse(raw)
    return isPlan(root) && add(root[0].Plan, []) ? steps : []
  } catch {
    return []
  }
}
