import { rawRows, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Attio, type AttioParent, type CollectionRequest } from '../client.js'

export type AttioContext = EffectReadContext<RawRow>

export function readParentRows(context: AttioContext, input: {
  resource: string
  parent: { kind: 'objects' | 'lists'; ref: string }
  request: (parent: AttioParent) => CollectionRequest
}) {
  return Effect.gen(function* () {
    const client = yield* Attio
    const parent = yield* client.parent(input.parent.kind, input.parent.ref)
    // Attio's shared attribute schema calls the parent list ID object_id too.
    const field = input.parent.kind === 'objects' || input.resource === 'list_attributes' ? 'object_id' : 'list_id'
    yield* readRows(context, {
      resource: input.resource,
      request: {
        pageSize: client.settings.pageSize,
        ...input.request(parent),
        parent: { field, id: parent.id, workspaceId: parent.workspaceId },
      },
      metadata: input.parent.kind === 'objects' ? { object_slug: parent.slug } : { list_slug: parent.slug },
    })
  })
}

export function readRows({ emit }: AttioContext, input: {
  resource: string
  request: CollectionRequest
  metadata?: { object_slug?: string; list_slug?: string }
}) {
  return Attio.use((client) => {
    const { sourceId } = client.settings
    return Sync.forEachPage(client.collection(input.resource, input.request), ({ items }) => {
      const rows = items.map((data) => ({ source_id: sourceId, ...input.metadata, data }))
      return emit(rawRows(rows, ({ data }) =>
        JSON.stringify([sourceId, input.resource, ...input.request.idFields.map((field) => data.id[field])])))
    })
  })
}
