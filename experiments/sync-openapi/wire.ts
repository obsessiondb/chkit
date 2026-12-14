import { Effect } from 'effect'
import { HttpBody, HttpClient } from 'effect/http'
import { base, checked, ProviderError } from './provider.js'

export function getIssues(params: { cursor?: string }) {
  return checked(HttpClient.get(`${base}/issues`, { urlParams: params }).pipe(Effect.flatMap(response => response.json)))
}

export function post(path: string, payload: object) {
  return checked(HttpBody.json(payload).pipe(
    Effect.flatMap(body => HttpClient.post(base + path, { body })),
    Effect.flatMap(response => response.json),
  ))
}

export function records(object: string, payload: object) {
  if (!object || /^(?:\.|%2e){1,2}$/i.test(object) || /[\uD800-\uDFFF]/u.test(object)) {
    return Effect.fail(new ProviderError({ reason: 'path' }))
  }
  return post(`/objects/${encodeURIComponent(object)}/records/query`, payload)
}
