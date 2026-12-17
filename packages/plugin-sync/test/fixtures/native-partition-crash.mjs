import { LOCAL_STACK_ENV, createStatelessLiveExecutor } from '@chkit/clickhouse/e2e-testkit'
import { createClickHouseDestination, createClickHouseJournal, definePipeline, runIngestion, selectStreams } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Schema } from 'effect'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const { database, id, cutoff, mailbox, historyId, destination } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const executor = createStatelessLiveExecutor(LOCAL_STACK_ENV)
const clickhouse = createClickHouseDestination(executor)
const stream = Sync.definePartitionedStream({
  id,
  destination,
  incremental: Sync.cursorState({
    id: 'gmail.history', version: 1, schema: Schema.Struct({ historyId: Schema.String }),
  }),
  partitions: { keys: [mailbox], maxKeys: 2 },
  read: ({ partitionKey, commit }) => commit([{ scenario: id, mailbox: partitionKey, id: historyId }], {
    id: 'history:1', state: { historyId },
  }),
})
try {
  await runIngestion({
    selected: selectStreams([definePipeline({ id: 'gmail', streams: [stream] })], []), backfill: undefined,
  }, {
    journal: createClickHouseJournal({ executor, database, table: 'journal', targetId: 'test' }),
    destination: {
      async insert(input) {
        await clickhouse.insert(input)
        await new Promise((resolve) => process.stdout.write(JSON.stringify({ token: input.token }), resolve))
        process.kill(process.pid, 'SIGKILL')
      },
    },
    now: () => new Date(cutoff), maxDurationMs: 10_000,
  })
  throw new Error('The crash worker did not reach the destination INSERT')
} finally {
  await executor.close()
}
