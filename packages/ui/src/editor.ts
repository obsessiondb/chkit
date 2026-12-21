import { Effect } from 'effect'
import type { Column } from './catalog.js'
import { quoteIdentifier } from './client.js'
import {
  autocompletion,
  closeCompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from '@codemirror/commands'
import { SQLDialect, type SQLNamespace, MySQL, sql } from '@codemirror/lang-sql'
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { clickhouse, formatDialect } from 'sql-formatter'

const builtin =
  'count max min sum avg toDate toDateTime now today argMax argMin countIf sumIf uniqExact groupArray toStartOfDay toStartOfHour toStartOfMonth toUInt64 toString if multiIf arrayJoin length numbers currentDatabase'
const functions = new Map(builtin.split(' ').map((name) => [name.toLowerCase(), name]))
const dialect = SQLDialect.define({
  keywords: `${MySQL.spec.keywords} array join prewhere final settings explain pipeline indexes sample cluster engine materialized optimize partition codec ttl format limit by with fill qualify`,
  builtin: builtin.toLowerCase(),
  types:
    'Date DateTime DateTime64 String FixedString UInt8 UInt16 UInt32 UInt64 Int64 Float32 Float64 Bool UUID Nullable LowCardinality Array Map JSON'.toLowerCase(),
  identifierQuotes: '"`',
  backslashEscapes: true,
  hashComments: true,
  slashComments: true,
})

const colors = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--keyword)' },
  { tag: tags.standard(tags.name), color: 'var(--builtin)' },
  { tag: tags.typeName, color: 'var(--type)' },
  { tag: tags.string, color: 'var(--string)' },
  { tag: [tags.number, tags.null, tags.bool], color: 'var(--number)' },
  { tag: tags.comment, color: 'var(--dim)', fontStyle: 'italic' },
  { tag: tags.operator, color: 'var(--operator)' },
])

interface EditorActions {
  execute: () => void
  save: () => void
  update: () => void
  format: () => void
}

export type DraftState = EditorState

export function setupEditor(parent: HTMLElement, actions: EditorActions) {
  return Effect.acquireRelease(
    Effect.sync(() => createEditor(parent, actions)),
    (editor) => Effect.sync(editor.destroy)
  )
}

function createEditor(parent: HTMLElement, { execute, save, update, format }: EditorActions) {
  const language = new Compartment()
  const wrap = new Compartment()
  const narrow = matchMedia('(max-width: 700px)')
  const wrapping = () => (narrow.matches ? EditorView.lineWrapping : [])
  let schema: SQLNamespace = []
  function languageSupport() {
    return sql({
      dialect,
      schema,
      upperCaseKeywords: true,
      keywordCompletion(label, type) {
        const name = functions.get(label.toLowerCase())
        return { label: name ?? label, type: name ? 'function' : type, boost: -1 }
      },
    })
  }
  function state(doc: string) {
    return EditorState.create({
      doc,
      extensions: [
        EditorView.contentAttributes.of({
          'aria-label': 'SQL',
          spellcheck: 'false',
          autocapitalize: 'off',
          autocorrect: 'off',
        }),
        wrap.of(wrapping()),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        closeBrackets(),
        foldGutter(),
        highlightSelectionMatches(),
        language.of(languageSupport()),
        syntaxHighlighting(colors),
        autocompletion({ defaultKeymap: false }),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              execute()
              return true
            },
          },
          {
            key: 'Mod-s',
            run: () => {
              save()
              return true
            },
          },
          {
            key: 'Shift-Alt-f',
            mac: 'Mod-Shift-f',
            run: () => {
              format()
              return true
            },
          },
          ...completionKeymap,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((change) => {
          if (change.docChanged || change.selectionSet) update()
        }),
      ],
    })
  }
  const view = new EditorView({ parent, state: state('') })
  const reconfigure = () =>
    view.dispatch({ effects: [language.reconfigure(languageSupport()), wrap.reconfigure(wrapping())] })
  const resize = () => view.dispatch({ effects: wrap.reconfigure(wrapping()) })
  narrow.addEventListener('change', resize)
  const text = () => view.state.doc.toString()
  function selection() {
    const { from, to } = view.state.selection.main
    return view.state.sliceDoc(from, to)
  }
  return {
    destroy() {
      narrow.removeEventListener('change', resize)
      view.destroy()
    },
    snapshot: () => view.state,
    dismissCompletion: () => closeCompletion(view),
    state,
    text,
    selection,
    statement: () => selection() || text(),
    setState(next: EditorState) {
      view.setState(next)
      reconfigure()
      view.focus()
    },
    complete(tables: string[], columns = new Map<string, Column[]>()) {
      // CodeMirror treats unescaped dots in namespace keys as schema separators.
      schema = Object.fromEntries(
        tables.map((table) => [
          table.replaceAll('.', '\\.'),
          (columns.get(table) ?? []).map(({ name, type }) => ({
            label: name,
            type: 'property',
            detail: type,
            apply: /^[a-z_][a-z_0-9]*$/i.test(name) ? name : quoteIdentifier(name),
          })),
        ])
      )
      reconfigure()
    },
    insert(value: string) {
      view.dispatch(view.state.replaceSelection(value))
      view.focus()
    },
    format() {
      const { from, to, empty } = view.state.selection.main
      const formatted = formatDialect(empty ? text() : selection(), { dialect: clickhouse, tabWidth: 2 })
      view.dispatch({
        annotations: isolateHistory.of('full'),
        changes: { from: empty ? 0 : from, to: empty ? view.state.doc.length : to, insert: formatted },
      })
      view.focus()
    },
  }
}
