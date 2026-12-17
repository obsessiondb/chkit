import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { circlebackId, circlebackTags, Circleback, nonBlankString, projectTags } from '../client.js'
import { circlebackConfig } from '../config.js'

const company = Schema.Struct({ domain: nonBlankString, id: Schema.optionalKey(circlebackId), tags: circlebackTags })
const companyDetail = Schema.Struct({ ...company.fields, error: Schema.optionalKey(Schema.Never),
  people: Schema.Array(Schema.Struct({ id: circlebackId, companyId: Schema.NullOr(circlebackId) })),
  externalLinks: Schema.Array(Schema.Unknown),
})

export const circleback_companiesRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_companies_raw' })

export function readCompanies(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Circleback
    const { sourceId } = client.settings
    yield* Sync.forEachPage(client.pages('/companies', company), (page) => Effect.gen(function* () {
      for (const listed of page.items) {
        const detail = yield* client.detail(`/company/${encodeURIComponent(listed.domain)}`, companyDetail)
        if (detail.domain !== listed.domain) return yield* Effect.fail(new Error('Circleback company detail changed its domain.'))
        const companyIds = new Set([listed.id, detail.id, ...detail.people.map((person) => person.companyId)].flatMap((id) => id ?? []))
        if (companyIds.size > 1) return yield* Effect.fail(new Error('Circleback company returned conflicting numeric company IDs.'))
        const snapshot = { source_id: sourceId, company_id: [...companyIds][0] ?? null, data: projectTags({ ...listed, ...detail }) }
        // The provider domain is always the identity, even when an optional numeric ID appears later.
        yield* context.emit(rawRows([snapshot], () => JSON.stringify([sourceId, listed.domain])))
      }
    }))
  })
}
