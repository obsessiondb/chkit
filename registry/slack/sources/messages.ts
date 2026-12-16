import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { createSlackClient, type SlackMessage } from '../client.js'
import { slackConfig, type SlackReaderConfig } from '../config.js'
import { formatTimestamp, messageScope, timestampMicros, type SlackMessageSelection, type SlackMessageState } from '../state.js'

export const slackMessagesRaw = rawTable({ database: slackConfig.database, name: `${slackConfig.tablePrefix}_messages_raw` })

/** Temporary API cursors never enter the checkpoint; exact timestamps survive expiration. */
export function readMessages(
  context: EffectReadContext<RawRow, SlackMessageSelection, SlackMessageState>,
  config: SlackReaderConfig,
) {
  return Effect.gen(function* () {
    const client = yield* createSlackClient(config)
    const settings = client.settings
    const to = context.selection.to
    const initialFrom = context.selection.from ?? settings.historyFrom ?? formatTimestamp(max(0n, timestampMicros(to) - BigInt(settings.overlapMs) * 1_000n))
    const from = context.selection.from ?? (context.state ? formatTimestamp(max(settings.historyFrom === undefined ? 0n : timestampMicros(settings.historyFrom), timestampMicros(context.state.watermark) - BigInt(settings.overlapMs) * 1_000n)) : initialFrom)
    if (!context.state?.active && timestampMicros(from) > timestampMicros(to)) return yield* Effect.fail(new Error('Slack selection starts after its cutoff.'))
    const teamId = yield* client.workspace()
    const scope = messageScope(teamId, settings)
    if (context.state && context.state.scope !== scope) return yield* Effect.fail(new Error('Slack checkpoint belongs to a different workspace or query. Restore the configuration or use a distinct sourceId.'))
    let state: SlackMessageState = context.state ?? { scope, watermark: initialFrom }
    if (!state.active) {
      const channels = new Set<string>()
      yield* client.conversations((items) => Effect.sync(() => {
        for (const channel of items) channels.add(channel.id)
      }))
      state = { ...state, active: { from, to, channels: [...channels].sort(), channelIndex: 0, latest: formatTimestamp(timestampMicros(to) + 1n),
        requestedFrom: context.selection.from, requestedTo: context.selection.requestedTo } }
      yield* context.emit([], { state, id: 'window-open' })
    } else if (context.selection.backfill && (context.selection.from !== state.active.requestedFrom || context.selection.requestedTo !== state.active.requestedTo)) {
      return yield* Effect.fail(new Error('Slack backfill bounds changed while a window is unfinished. Resume the original range or use a new backfill ID.'))
    }

    while (state.active && state.active.channelIndex < state.active.channels.length) {
      context.signal.throwIfAborted()
      const work = state.active
      const channelId = work.channels[work.channelIndex]
      if (!channelId) return yield* Effect.fail(new Error('Slack checkpoint has no current channel.'))
      const page = yield* client.messages('conversations.history', { channel: channelId, oldest: formatTimestamp(max(0n, timestampMicros(work.from) - 1n)), latest: work.latest,
        inclusive: 'false', include_all_metadata: 'true' })
      if (!inRange(page.items, timestampMicros(work.from), timestampMicros(work.latest) - 1n)) return yield* Effect.fail(new Error('Slack returned a message outside the requested timestamp interval.'))
      const latest = page.items.length ? formatTimestamp(page.items.reduce((oldest, item) => min(oldest, timestampMicros(item.ts)), timestampMicros(work.latest))) : work.latest
      if (page.hasMore && (page.items.length === 0 || timestampMicros(latest) >= timestampMicros(work.latest))) return yield* Effect.fail(new Error('Slack history pagination has no safe timestamp progress.'))
      const roots = settings.includeReplies ? page.items.filter((item) => (item.reply_count ?? 0) > 0).map((item) => item.thread_ts ?? item.ts) : []
      if (page.items.length) yield* context.emit(messageRows(page.items, settings.sourceId, teamId, channelId))
      for (const root of new Set(roots)) {
        let after = formatTimestamp(max(0n, timestampMicros(root) - 1n))
        while (true) {
          const replies = yield* client.messages('conversations.replies', { channel: channelId, ts: root, oldest: after,
            latest: formatTimestamp(timestampMicros(work.to) + 1n), inclusive: 'false', include_all_metadata: 'true' })
          const children = replies.items.filter((item) => item.ts !== root)
          if (!inRange(children, timestampMicros(after) + 1n, timestampMicros(work.to))) return yield* Effect.fail(new Error('Slack returned a message outside the requested timestamp interval.'))
          if (replies.hasMore && children.length === 0) return yield* Effect.fail(new Error('Slack thread pagination has no safe timestamp progress.'))
          if (replies.items.length) yield* context.emit(messageRows(replies.items, settings.sourceId, teamId, channelId))
          if (!replies.hasMore) break
          after = formatTimestamp(children.reduce((frontier, item) => max(frontier, timestampMicros(item.ts)), timestampMicros(after)))
        }
      }
      // Only a fully read history page and all its replies may advance durable history.
      context.signal.throwIfAborted()
      state = { ...state, active: { ...work, channelIndex: work.channelIndex + (page.hasMore ? 0 : 1),
        latest: page.hasMore ? latest : formatTimestamp(timestampMicros(work.to) + 1n) } }
      yield* context.emit([], { state, id: 'history-page-complete' })
    }
    if (state.active) {
      state = { scope, watermark: formatTimestamp(max(timestampMicros(state.watermark), timestampMicros(state.active.to))) }
      yield* context.emit([], { state, id: 'window-complete' })
    }
  })
}

function messageRows(items: readonly SlackMessage[], sourceId: string, teamId: string, channelId: string): RawRow[] {
  return rawRows(items.map((data) => ({ source_id: sourceId, team_id: teamId, channel_id: channelId, data })), ({ data }) => JSON.stringify([sourceId, 'messages', teamId, channelId, data.ts]))
}
function inRange(items: SlackMessage[], from: bigint, to: bigint): boolean {
  return items.every((item) => {
    const ts = timestampMicros(item.ts)
    return ts >= from && ts <= to
  })
}
function max(left: bigint, right: bigint): bigint { return left > right ? left : right }
function min(left: bigint, right: bigint): bigint { return left < right ? left : right }
