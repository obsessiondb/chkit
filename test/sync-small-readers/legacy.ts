import { definePipeline, defineStream, paginate, rawRows } from '@chkit/plugin-sync'
import { Schema } from 'effect'
import { IssuePage, issues, issueUrl } from './issues.js'

const decode = Schema.decodeUnknownSync(IssuePage)

const stream = defineStream({
  ...issues,
  async *read(context) {
    const pages = paginate({
      context,
      fetchPage: async (cursor?: string) => {
        const response = await context.fetch(issueUrl(context.selection, cursor))
        const page = decode(await response.json())
        return { items: page.items, next: page.next ?? undefined }
      },
    })
    for await (const { items } of pages) {
      yield { rows: rawRows(items, (item) => item.id) }
    }
  },
})

export const legacy = definePipeline({ id: 'demo', streams: [stream] })
