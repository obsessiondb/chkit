import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'
import { z } from 'zod'

import { createGoogleCalendarClient, type SyncCursor } from '../client.js'
import { googleCalendarConfig, type GoogleCalendarReaderConfig } from '../config.js'

export interface CalendarState extends SyncCursor {
  scope: string
  calendarId: string
}

const nonBlank = z.string().refine((value) => value.trim() !== '', 'must not be blank')
const checkpointScope = z.looseObject({ scope: z.string() })
const checkpointSchema = z.strictObject({
  scope: z.string(),
  calendarId: nonBlank,
  syncToken: nonBlank.optional(),
  pageToken: nonBlank.optional(),
  recoveryCount: z.union([z.literal(0), z.literal(1)]).optional(),
})

export const google_calendar_eventsRaw = rawTable({ database: googleCalendarConfig.database, name: 'google_calendar_events_raw' })

export function readEvents(context: EffectReadContext<RawRow, CalendarState | undefined, CalendarState>, config: GoogleCalendarReaderConfig) {
  return Effect.gen(function* () {
    const { settings, calendarId, page } = yield* createGoogleCalendarClient(config)
    const scope = calendarScope(settings)
    const { state, emit } = context
    if (state && state.calendarId !== calendarId) {
      return yield* Effect.fail(new Error('Calendar checkpoint belongs to a different authenticated calendar. Use a separate stream ID for the new source.'))
    }
    let cursor: SyncCursor = { syncToken: state?.syncToken, pageToken: state?.pageToken, recoveryCount: state?.recoveryCount }
    const seen = new Set([cursor.pageToken])
    while (true) {
      const result = yield* page(cursor)
      if ('reset' in result) {
        if (cursor.recoveryCount) return yield* Effect.fail(new Error('Calendar unfinished sync repeatedly rejected a token across resumed runs. Adjust the editable stream chunk budget, run duration, or polling frequency, then explicitly migrate the saved state or use a new stream identity after reviewing coverage.'))
        cursor = { recoveryCount: 1, ...(result.syncToken ? { syncToken: result.syncToken } : {}) }
        seen.clear()
        yield* emit([], { state: { scope, calendarId, ...cursor }, id: 'calendar-reset' })
        continue
      }
      const { items = [], nextPageToken, nextSyncToken } = result.events
      if (nextPageToken && nextSyncToken) return yield* Effect.fail(new Error('Calendar returned both a page and sync token.'))
      if (nextPageToken) {
        if (seen.has(nextPageToken)) return yield* Effect.fail(new Error('Calendar returned a repeated page token.'))
        seen.add(nextPageToken)
        cursor = { ...cursor, pageToken: nextPageToken }
      } else if (nextSyncToken) {
        cursor = { syncToken: nextSyncToken }
      } else return yield* Effect.fail(new Error('Calendar terminal page has no nextSyncToken.'))
      yield* emit(rawRows(items, (event) => JSON.stringify([settings.sourceId, calendarId, event.id])), {
        state: { scope, calendarId, ...cursor }, id: items.length ? undefined : 'calendar-empty-page',
      })
      if (nextSyncToken) return
    }
  })
}

export function parseCalendarState(raw: unknown, config: GoogleCalendarReaderConfig): CalendarState {
  if (checkpointScope.safeParse(raw).data?.scope !== calendarScope(config)) throw new Error('Calendar checkpoint scope changed. Migrate the state explicitly or use a new stream ID.')
  return checkpointSchema.parse(raw)
}

function calendarScope(config: Pick<GoogleCalendarReaderConfig, 'sourceId' | 'calendarId'>): string {
  return JSON.stringify([config.sourceId, config.calendarId, { singleEvents: false, showDeleted: true, maxResults: 250 }])
}
