import { describe, expect, test } from 'bun:test'
import { legacy } from '../legacy.js'
import { small } from '../small.js'
import { typed } from '../typed.js'
import { cutoff, fixture } from './offline.js'

for (const [name, pipeline] of Object.entries({ legacy, small, typed })) {
  describe(name, () => {
    test('keeps raw fields, follows opaque cursors through empty pages and commits after publication', async () => {
      const first = { id: 'a', extra: { nested: [true, null, 1] } }
      const pages = [
        { items: [first], next: '+ /?&' },
        { items: [], next: '' },
        { items: [{ id: 'b' }], next: 'last' },
        { items: [{ id: 'c' }], next: null },
      ]
      const { run, destination, journal, calls } = fixture(pipeline, async () => Response.json(pages.shift()))
      const inserted = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const insert = destination.insert
      destination.insert = async (input) => {
        if (destination.tokens.length === 1) {
          inserted.resolve()
          await release.promise
        }
        await insert(input)
      }
      const running = run()
      await inserted.promise
      expect((await journal.readCheckpoint('issues')).version).toBe(0)
      expect(destination.tables.get('demo.issues')?.map((r) => r.id)).toEqual(['a', 'b'])
      release.resolve()
      expect((await running).streams[0]).toMatchObject({ outcome: 'succeeded', rows: 3, batches: 2, checkpointVersion: 1 })
      expect(calls.map((url) => url.searchParams.get('cursor'))).toEqual([null, '+ /?&', '', 'last'])
      expect(calls.every((url) => url.pathname === '/issues' && url.searchParams.get('to') === cutoff.toISOString())).toBe(true)
      expect(destination.tables.get('demo.issues')?.map((r) => r.raw)).toEqual([first, { id: 'b' }, { id: 'c' }])
      expect(journal.events.filter((e) => e.eventKind === 'batch_committed').map((e) => e.checkpointVersion)).toEqual([0, 1])
      expect((await journal.readCheckpoint('issues')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
    })

    test('failed second page leaves the last successful window intact, even after an insert', async () => {
      const published = Promise.withResolvers<void>()
      const pair = { items: [{ id: 'a' }, { id: 'b' }], next: 'more' }
      let step = 0
      const { run, journal, destination, calls } = fixture(pipeline, async () => {
        switch (++step) {
          case 1: return Response.json({ items: [] })
          case 2: case 4: return Response.json(pair)
          case 3:
            await published.promise
            return Response.json({ items: [{ id: 42 }] })
          case 5: return Response.json({ items: [{ id: 'c' }] })
          default: throw new Error('Unexpected replay')
        }
      })
      const append = journal.append
      journal.append = async (events) => {
        await append(events)
        if (events.some((event) => event.sinkEvidence === 'clickhouse_ack')) published.resolve()
      }
      const later = new Date('2026-03-01T00:00:00Z')
      expect((await run()).ok).toBe(true)
      const before = await journal.readCheckpoint('issues')
      expect(before.envelope?.state).toEqual({ watermark: cutoff.toISOString() })
      expect((await run(later)).streams[0]).toMatchObject({ outcome: 'failed', rows: 2, checkpointVersion: 1 })
      expect((await journal.readCheckpoint('issues')).envelope).toEqual(before.envelope)
      expect((await run(later)).streams[0]).toMatchObject({ outcome: 'succeeded', checkpointVersion: 2 })
      expect(calls.slice(1).map((url) => url.searchParams.get('cursor'))).toEqual([null, 'more', null, 'more'])
      expect(calls.slice(1).every((url) => url.searchParams.get('from') === cutoff.toISOString())).toBe(true)
      expect(destination.tables.get('demo.issues')?.map((r) => r.id)).toEqual(['a', 'b', 'c'])
    })

    test.each(['{}', '{"items":[{}]}', '{"items":[],"next":42}', '{'])('rejects %s without replay', async (body) => {
      const { run, calls, destination } = fixture(pipeline, async () => new Response(body))
      expect((await run()).streams[0]).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
      expect(calls).toHaveLength(1)
      expect(destination.tokens).toHaveLength(0)
    })

    test('detects a longer cycle before emitting the offending page', async () => {
      const cursors = ['a', 'b', 'a']
      const { run, calls, destination } = fixture(pipeline, async () =>
        Response.json({ items: [{ id: 'x' }], next: cursors.shift() }))
      expect((await run()).streams[0]).toMatchObject({
        outcome: 'failed', error: expect.stringMatching(/repeated/i), chunks: 2, checkpointVersion: 0,
      })
      expect(calls).toHaveLength(3)
      expect(destination.tokens.length).toBeLessThanOrEqual(1)
    })

    test('honors Retry-After before accepting a valid-looking page', async () => {
      const times: number[] = []
      const { run, journal, destination } = fixture(pipeline, async () => {
        times.push(performance.now())
        return times.length === 1
          ? Response.json({ items: [{ id: 'wrong' }] }, { status: 429, headers: { 'Retry-After': '1' } })
          : Response.json({ items: [{ id: 'ok' }] })
      })
      expect((await run()).ok).toBe(true)
      expect(times).toHaveLength(2)
      expect((times[1] ?? 0) - (times[0] ?? Infinity)).toBeGreaterThanOrEqual(995)
      expect(journal.events.filter((e) => e.eventKind === 'retry_scheduled')).toMatchObject([
        { retryAt: new Date(cutoff.getTime() + 1000), errorClass: 'rate_limited' },
      ])
      expect(destination.tables.get('demo.issues')?.map((r) => r.id)).toEqual(['ok'])
    })

    test('aborting a scheduled retry prevents the next page attempt', async () => {
      const scheduled = Promise.withResolvers<void>()
      const { run, calls, journal, controller } = fixture(pipeline, async () =>
        new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }))
      const append = journal.append
      journal.append = async (events) => {
        await append(events)
        if (events.some((event) => event.eventKind === 'retry_scheduled')) scheduled.resolve()
      }
      const running = run()
      await scheduled.promise
      controller.abort()
      expect((await running).streams[0]).toMatchObject({ outcome: 'cancelled', checkpointVersion: 0 })
      expect(calls).toHaveLength(1)
    })

    test('host cancellation reaches the active transport', async () => {
      const entered = Promise.withResolvers<AbortSignal>()
      const { run, controller, calls } = fixture(pipeline, async (_, init) => {
        const signal = init?.signal
        if (!signal) throw new Error('Missing signal')
        entered.resolve(signal)
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      })
      const running = run()
      const signal = await entered.promise
      controller.abort()
      expect((await running).streams[0]).toMatchObject({ outcome: 'cancelled', checkpointVersion: 0 })
      expect(signal.aborted).toBe(true)
      expect(calls).toHaveLength(1)
    })

    test('a rejected final insert cannot advance the watermark', async () => {
      const { run, destination, journal } = fixture(pipeline, async () => Response.json({ items: [{ id: 'x' }] }))
      destination.insert = async () => { throw new TypeError('Bad column') }
      expect((await run()).streams[0]).toMatchObject({ outcome: 'failed', error: 'Bad column', checkpointVersion: 0 })
      expect((await journal.readCheckpoint('issues')).version).toBe(0)
    })
  })
}
