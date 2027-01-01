import { defineConfig, table } from '@chkit/core'

import { pull } from '../src/index.js'

// Interface-shaped options must be accepted without a Record index signature or a cast.
defineConfig({ schema: './schema.ts', plugins: [pull({ databases: ['app'] })] })
table({
  database: 'app', name: 'events', engine: 'MergeTree',
  columns: [{ name: 'id', type: 'UInt64' }], orderBy: ['id'],
})
