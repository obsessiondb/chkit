import { expect, test } from 'bun:test'

import { renderQualifiedName } from '@chkit/core'

import { waitForDDLPropagation } from './ddl-propagation.js'
import { createLiveExecutor, createPrefix, getLiveEnv } from './e2e-testkit.js'

// Local only: ObsessionDB accepts MODIFY COLUMN ... EPHEMERAL <default> without
// changing the default (https://github.com/obsessiondb/chkit/issues/285).
test('an EPHEMERAL default change passes the wait once the server stores it', async () => {
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const name = `${createPrefix('defwait_eph')}t`
  const qualified = renderQualifiedName(env.clickhouseDatabase, name)
  const key = `table:${env.clickhouseDatabase}.${name}:column:raw`

  try {
    await executor.command(`CREATE TABLE ${qualified} (id UInt32, raw String EPHEMERAL) ENGINE = MergeTree ORDER BY id`)
    await waitForDDLPropagation(executor, 'create_table', `table:${env.clickhouseDatabase}.${name}`)
    for (const statement of [
      `ALTER TABLE ${qualified} MODIFY COLUMN \`raw\` String EPHEMERAL 'seed';`,
      `ALTER TABLE ${qualified} MODIFY COLUMN \`raw\` String EPHEMERAL;`,
      `ALTER TABLE ${qualified} MODIFY COLUMN \`raw\` String EPHEMERAL concat('se', 'ed');`,
    ]) {
      await executor.command(statement)
      await waitForDDLPropagation(executor, 'alter_table_modify_column', key, { statement })
    }
    expect(await executor.query(`SELECT default_kind, default_expression FROM system.columns WHERE database = '${env.clickhouseDatabase}' AND table = '${name}' AND name = 'raw'`)).toEqual([{ default_kind: 'EPHEMERAL', default_expression: "concat('se', 'ed')" }])
  } finally {
    await executor.command(`DROP TABLE IF EXISTS ${qualified} SYNC`)
    await executor.close()
  }
}, 60_000)
