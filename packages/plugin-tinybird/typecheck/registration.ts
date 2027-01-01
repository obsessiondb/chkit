import { defineConfig } from '@chkit/core'

import { tinybird } from '../src/index.js'

// Interface-shaped options must be accepted without a Record index signature or a cast.
defineConfig({ schema: './schema.ts', plugins: [tinybird({ project: './tinybird', database: 'analytics' })] })
