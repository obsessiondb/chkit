import type { TimestampRange } from '@chkit/plugin-sync'
import { Effect } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { IssuePage, issueUrl } from './issues.js'
import { Sync } from './test/proposed.js'

export function listIssues(range: TimestampRange, cursor?: string) {
  return Sync.requestEffect('issues.list', { replay: 'safe' },
    HttpClient.get(issueUrl(range, cursor)).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(IssuePage))),
  )
}
