import { Sync } from '@chkit/plugin-sync/effect'
import { Data, Effect, Schema } from 'effect'
import { HttpClient } from 'effect/http'

import { googleCalendarReaderConfigSchema, type GoogleCalendarReaderConfig } from './config.js'

export interface SyncCursor {
  syncToken?: string
  pageToken?: string
  recoveryCount?: number
}

const api = 'https://www.googleapis.com/calendar/v3/calendars'
const quota = /"reason"\s*:\s*"(?:rateLimitExceeded|userRateLimitExceeded)"/
const nonBlank = Schema.String.check(Schema.isPattern(/\S/))
const metadata = Schema.Struct({ id: nonBlank, error: Schema.optionalKey(Schema.Never) })
const events = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(Schema.Struct({ id: nonBlank }))),
  nextPageToken: Schema.optionalKey(nonBlank),
  nextSyncToken: Schema.optionalKey(nonBlank),
  error: Schema.optionalKey(Schema.Never),
})

class CalendarError extends Data.TaggedError('CalendarError')<{ status: number; quota: boolean }> {}

export function createGoogleCalendarClient(config: GoogleCalendarReaderConfig) {
  return Effect.gen(function* () {
    const parsed = googleCalendarReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    const { accessToken, ...settings } = parsed.data

    function get(operation: string, url: string, urlParams?: Record<string, string | undefined>) {
      return Sync.requestEffect(operation, {
        replay: 'safe', status: 'manual',
        classify: (error, facts) => error instanceof CalendarError && error.quota ? { kind: 'rate_limited' } : facts.classification,
      }, Effect.gen(function* () {
        const response = yield* HttpClient.get(url, { headers: { Authorization: `Bearer ${accessToken}` }, urlParams })
        const { status } = response
        if (status >= 400) return yield* new CalendarError({ status, quota: status === 403 && quota.test(yield* response.text) })
        return yield* response.json
      }))
    }

    const calendar = yield* get('calendar.get', `${api}/${encodeURIComponent(settings.calendarId)}`)
    if (!Schema.is(metadata)(calendar)) return yield* Effect.fail(new Error('Invalid Calendar metadata.'))
    const calendarId = calendar.id

    function page(cursor: SyncCursor) {
      const { syncToken, pageToken } = cursor
      return get('calendar.events', `${api}/${encodeURIComponent(calendarId)}/events`, {
        singleEvents: 'false', showDeleted: 'true', maxResults: '250', syncToken, pageToken,
      }).pipe(
        Effect.flatMap((value) => Schema.is(events)(value)
          ? Effect.succeed({ events: value })
          : Effect.fail(new Error('Invalid Calendar events or continuation.'))),
        Effect.catchTag('CalendarError', (error) => {
          const syncRejected = error.status === 410 && syncToken
          const pageRejected = (error.status === 400 || error.status === 410) && pageToken
          if (!syncRejected && !pageRejected) return Effect.fail(error)
          return Effect.succeed({ reset: true, syncToken: syncRejected ? undefined : syncToken })
        }),
      )
    }
    return { settings, calendarId, page }
  })
}
