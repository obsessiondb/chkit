import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'
import { z } from 'zod'

import { createGoogleMeetClient, type CollectionCursor, type GoogleMeetClient, type Named } from '../client.js'
import { googleMeetConfig, type GoogleMeetReaderConfig } from '../config.js'

const hourMs = 3_600_000
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)), 'must be a timestamp')
const stateSchema = z.strictObject({
  scope: z.string(),
  watermark: timestamp.optional(),
  bounds: z.strictObject({ from: timestamp.optional(), to: timestamp.optional() }).optional(),
  window: z.strictObject({
    from: timestamp,
    to: timestamp,
    phase: z.enum(['ended', 'ongoing']),
    pageToken: z.string().refine((value) => value.trim() !== '', 'must not be blank').optional(),
    recoveryCount: z.literal(1).optional(),
  }).optional(),
})

export type Resource = 'conferences' | 'transcripts' | 'transcript-entries' | 'participants' | 'participant-sessions' | 'recordings'
interface Bounds { from?: string; to?: string }
interface Window extends CollectionCursor { from: string; to: string; phase: 'ended' | 'ongoing' }
export interface MeetState { scope: string; watermark?: string; bounds?: Bounds; window?: Window }
export type MeetSelection = { from: Date | undefined; to: Date | undefined } | undefined
type MeetContext = EffectReadContext<RawRow, MeetSelection, MeetState>

export const google_meet_conferencesRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_conferences_raw' })
export const google_meet_transcriptsRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_transcripts_raw' })
export const google_meet_transcriptEntriesRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_transcript_entries_raw' })
export const google_meet_participantsRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_participants_raw' })
export const google_meet_participantSessionsRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_participant_sessions_raw' })
export const google_meet_recordingsRaw = rawTable({ database: googleMeetConfig.database, name: 'google_meet_recordings_raw' })

// Every resource independently discovers conferences and replays unfinished parent pages.
export function readResource(context: MeetContext, resource: Resource, config: GoogleMeetReaderConfig) {
  return Effect.gen(function* () {
    const client = yield* createGoogleMeetClient(config)
    const scope = meetScope(client.settings)
    let state: MeetState = context.state ?? { scope }
    const requestedBounds = context.selection?.from || context.selection?.to
      ? { from: context.selection.from?.toISOString(), to: context.selection.to?.toISOString() }
      : undefined
    if (requestedBounds && state.bounds && JSON.stringify(requestedBounds) !== JSON.stringify(state.bounds)) return yield* Effect.fail(new Error('Meet backfill bounds changed. Use a new backfill ID.'))
    if (requestedBounds && state.watermark && !state.bounds) return yield* Effect.fail(new Error('Meet checkpoint was created without date bounds. Use a new backfill ID.'))
    state = { ...state, bounds: state.bounds ?? requestedBounds }
    if (!state.window) {
      const to = state.bounds?.to ?? context.cutoff.toISOString()
      const anchor = state.watermark ?? to
      const lowerBound = state.bounds?.from ? new Date(state.bounds.from) : new Date(Date.parse(anchor) - client.settings.lookbackHours * hourMs)
      if (!Number.isFinite(lowerBound.getTime())) return yield* Effect.fail(new Error('Meet lookbackHours places the lower bound outside the Date range.'))
      const from = state.bounds?.from ?? lowerBound.toISOString()
      if (Date.parse(from) > Date.parse(to) || state.watermark && Date.parse(state.watermark) > Date.parse(to)) return yield* Effect.fail(new Error('Meet cutoff precedes its committed range.'))
      state = { ...state, window: { from, to, phase: 'ended' } }
      yield* context.emit([], { state, id: 'meet-discovery-progress' })
    }
    while (state.window) {
      const window = state.window
      const filter = window.phase === 'ended'
        ? `end_time>="${window.from}" AND end_time<="${window.to}"`
        : `end_time IS NULL AND start_time<="${window.to}"`
      yield* client.collection('conferenceRecords', 'conferenceRecords', (page) => Effect.gen(function* () {
        for (const conference of page.items) {
          if (resource === 'conferences') yield* context.emit(rawRows([conference], (item) => JSON.stringify([client.settings.sourceId, item.name])))
          else yield* readChildren(context, client, resource, conference)
        }
        state = page.next
          ? { ...state, window: { from: window.from, to: window.to, phase: window.phase, ...page.next } }
          : window.phase === 'ended' && !state.bounds
            ? { ...state, window: { from: window.from, to: window.to, phase: 'ongoing' } }
            : { scope, bounds: state.bounds, watermark: window.to }
        // Flush all child rows before advancing discovery. Partial pages replay on resume.
        yield* context.emit([], { state, id: 'meet-discovery-progress' })
      }), { filter, initial: { pageToken: window.pageToken, recoveryCount: window.recoveryCount }, pageSize: client.settings.pageSize })
    }
  })
}

export function parseMeetState(raw: unknown, config: GoogleMeetReaderConfig): MeetState {
  const scope = meetScope(config)
  const parsed = stateSchema.safeParse(raw)
  if (!parsed.success || parsed.data.scope !== scope) {
    throw new Error('Meet checkpoint scope or format changed. Migrate the state explicitly or use a new stream ID.', { cause: parsed.error })
  }
  const { bounds, window, watermark } = parsed.data
  if (bounds && (!bounds.from && !bounds.to || bounds.from && bounds.to && Date.parse(bounds.from) > Date.parse(bounds.to))) throw new Error('Meet backfill bounds are invalid.')
  if (window) {
    if (bounds && window.phase === 'ongoing') throw new Error('Meet discovery window is invalid.')
    if (Date.parse(window.from) > Date.parse(window.to) || bounds?.from && window.from !== bounds.from || bounds?.to && window.to !== bounds.to) throw new Error('Meet discovery bounds are invalid.')
  }
  if (!window && !watermark) throw new Error('Meet checkpoint has no discovery progress.')
  return { scope, watermark, bounds, window }
}

function readChildren({ emit }: MeetContext, client: GoogleMeetClient, resource: Exclude<Resource, 'conferences'>, conference: Named) {
  return Effect.gen(function* () {
    const collection = resource === 'transcript-entries' ? 'transcripts' : resource === 'participant-sessions' ? 'participants' : resource
    yield* client.collection(`${conference.name}/${collection}`, collection, (page) => Effect.gen(function* () {
      if (resource === 'transcript-entries' || resource === 'participant-sessions') {
        const child = resource === 'transcript-entries' ? 'entries' : 'participantSessions'
        const field = resource === 'transcript-entries' ? 'transcriptEntries' : child
        const parentField = resource === 'transcript-entries' ? 'transcript_name' : 'participant_name'
        for (const parent of page.items) {
          yield* client.collection(`${parent.name}/${child}`, field, (children) =>
            emit(rawRows(children.items.map((item) => ({ ...item, conference_name: conference.name, [parentField]: parent.name })), (item) => JSON.stringify([client.settings.sourceId, item.name]))))
        }
        if (!page.items.length) yield* emit([])
      } else {
        yield* emit(rawRows(page.items.map((item) => ({ ...item, conference_name: conference.name })), (item) => JSON.stringify([client.settings.sourceId, item.name])))
      }
    }))
  })
}

function meetScope(config: Pick<GoogleMeetReaderConfig, 'sourceId' | 'lookbackHours' | 'pageSize'>): string {
  return JSON.stringify([config.sourceId, config.lookbackHours, config.pageSize])
}
