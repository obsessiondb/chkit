import { definePipeline, fullSync } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Option, Stream } from 'effect'

import { linearConnection, readLinearPage, type ConnectionRequest, type LinearNode } from './client.js'
import { linearConfigSchema, type LinearConfig } from './config.js'
import { fullResources, linearPipelineOptions, linearStreamOptions, linearTimestampWindow, windowedResources } from './pipeline-options.js'
import { linearRows, windowedConnection } from './sources/common.js'
import { issueHistoryConnection } from './sources/issue-history.js'
import { issueLabelsConnection, labelName } from './sources/issues.js'

export function buildLinearEffectPipeline(source: LinearConfig) {
  return definePipeline({
    ...linearPipelineOptions(source),
    streams: [
      ...windowedResources.map((resource) => Sync.defineStream({
        ...linearStreamOptions(source, resource),
        incremental: linearTimestampWindow(source),
        read: (context) => Effect.gen(function* () {
          const { apiKey } = yield* parseConfig(source)
          const pages = connectionPages(apiKey, windowedConnection(resource.connection, context.selection))
          if (resource.resource === 'issues') {
            yield* pages.pipe(
              Stream.flatMap((page) => Stream.fromIterable(page.items)),
              Stream.mapEffect((issue) => completeIssue(apiKey, issue)),
              Stream.runForEach((issue) => context.emit(linearRows([issue]))),
            )
          } else {
            yield* Stream.runForEach(pages, (page) => context.emit(linearRows(page.items)))
          }
        }),
      })),
      ...fullResources.map((resource) => Sync.defineStream({
        ...linearStreamOptions(source, resource),
        incremental: fullSync(),
        read: (context) => Effect.gen(function* () {
          const { apiKey } = yield* parseConfig(source)
          const root = connectionPages(apiKey, resource.connection)
          const pages = resource.resource === 'issue_history'
            ? root.pipe(
              Stream.flatMap((page) => Stream.fromIterable(page.items)),
              Stream.flatMap((issue) => connectionPages(apiKey, issueHistoryConnection(issue))),
            )
            : root
          yield* Stream.runForEach(pages, (page) => context.emit(linearRows(page.items)))
        }),
      })),
    ],
  })
}

function connectionPages(apiKey: string, request: ConnectionRequest) {
  return Stream.suspend(() => {
    const seen = new Set(request.initial === undefined ? [] : [request.initial])
    return Stream.paginate(request.initial, (after) => Effect.gen(function* () {
      const page = yield* Sync.request(`linear.${request.label.replaceAll(' ', '.')}`, {
        replay: 'safe',
        classify: (cause) => ({ error: cause, classification: Sync.classifyFailure(cause) }),
      }, (signal, fetch) => readLinearPage(fetch, apiKey, request, after, signal))
      if (page.next !== undefined) {
        if (seen.has(page.next)) {
          return yield* Effect.fail(new Error(`Linear ${request.label} returned a repeated continuation ${JSON.stringify(page.next)}.`))
        }
        seen.add(page.next)
      }
      return [[page], Option.fromUndefinedOr(page.next)] as const
    }))
  })
}

function completeIssue(apiKey: string, issue: LinearNode) {
  return Effect.gen(function* () {
    const first = yield* Effect.try({ try: () => linearConnection(issue.labels, 'issue labels'), catch: (cause) => cause })
    const labels = yield* readLabelNames(first.items)
    if (first.next !== undefined) {
      yield* connectionPages(apiKey, issueLabelsConnection(issue, first.next)).pipe(
        Stream.runForEach((page) => readLabelNames(page.items).pipe(Effect.map((names) => labels.push(...names)))),
      )
    }
    return { ...issue, labels }
  })
}

function parseConfig(source: LinearConfig) {
  return Effect.try({ try: () => linearConfigSchema.parse(source), catch: (cause) => cause })
}

function readLabelNames(items: readonly LinearNode[]) {
  return Effect.try({ try: () => items.map(labelName), catch: (cause) => cause })
}
