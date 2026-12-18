import { cursorState } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'

import { googleCalendarConfig, type GoogleCalendarReaderConfig } from './config.js'
import { google_calendar_eventsRaw, parseCalendarState, readEvents, type CalendarState } from './sources/events.js'

export function createGoogleCalendarPipeline(config: GoogleCalendarReaderConfig = googleCalendarConfig) {
  const boundConfig = { ...config }
  return Sync.definePipeline({
    id: boundConfig.streamPrefix, tags: ['provider:google-calendar'], maxStreams: 1, maxFetches: 1,
    streams: [Sync.defineStream({
      id: `${boundConfig.streamPrefix}.events`, tags: ['resource:events'], destination: google_calendar_eventsRaw,
      incremental: {
        ...cursorState<CalendarState>({ id: `${boundConfig.streamPrefix}.sync-token`, version: 1, parse: (raw) => parseCalendarState(raw, boundConfig) }),
        plan({ state, range }) {
          if (range?.from || range?.to) throw new Error('Calendar canonical sync does not accept date bounds. Use a separate bounded instances reader for an occurrence backfill.')
          return state
        },
      },
      batchSize: 1,
      budget: { maxChunks: boundConfig.maxChunks, maxChunkRows: 250 },
      read: (context) => readEvents(context, boundConfig),
    })],
  })
}

export const google_calendarPipeline = createGoogleCalendarPipeline()
