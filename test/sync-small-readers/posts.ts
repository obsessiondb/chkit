import { Effect, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { Sync } from './test/proposed.js'

const ObjectName = Schema.Literals(['people', 'companies'])
const Query = Schema.Struct({ limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })) })
const Records = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })
const Purchase = Schema.Struct({ recordId: Schema.NonEmptyString })
const Receipt = Schema.Struct({ receipt: Schema.String })

export function queryRecords(object: typeof ObjectName.Type, body: typeof Query.Type) {
  return Sync.requestEffect('records.query', { replay: 'safe' }, Effect.gen(function* () {
    const name = yield* Schema.decodeUnknownEffect(ObjectName)(object)
    const request = HttpClientRequest.post(`https://fixture.invalid/objects/${name}/records/query`)
    const encoded = yield* HttpClientRequest.schemaBodyJson(Query)(request, body)
    const response = yield* HttpClient.execute(encoded)
    return yield* HttpClientResponse.schemaBodyJson(Records)(response)
  }))
}

export function buyReport(body: typeof Purchase.Type) {
  return Sync.requestEffect('reports.buy', { replay: 'never' }, Effect.gen(function* () {
    const request = HttpClientRequest.post('https://fixture.invalid/reports')
    const encoded = yield* HttpClientRequest.schemaBodyJson(Purchase)(request, body)
    const response = yield* HttpClient.execute(encoded)
    return yield* HttpClientResponse.schemaBodyJson(Receipt)(response)
  }))
}
