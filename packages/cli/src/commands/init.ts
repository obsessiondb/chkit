import process from 'node:process'
import { relative, resolve } from 'node:path'

import { defineFlags } from '@chkit/core'

import { parseCommandArgs, UnexpectedArgumentsError } from '../runtime/command-dispatch.js'
import { DEFAULT_CONFIG_FILE, writeIfMissing } from '../runtime/config.js'
import { ensureProjectDependencies } from '../runtime/deps.js'

/** The example schema `init` writes to src/db/schema/example.ts. */
export const INIT_SCHEMA_TEMPLATE = `import { schema, table } from '@chkit/core'\n\n// Offline generation still needs the real schema namespace.\nconst database = process.env.CLICKHOUSE_DB\nif (!database?.trim()) {\n  throw new Error('Set CLICKHOUSE_DB to the intended database before generating migrations.')\n}\n\nconst events = table({\n  database,\n  name: 'events',\n  engine: 'MergeTree',\n  columns: [\n    { name: 'id', type: 'UInt64' },\n    { name: 'source', type: 'String' },\n    { name: 'ingested_at', type: 'DateTime64(3)', default: { expression: 'now64(3)' } },\n  ],\n  primaryKey: ['id'],\n  orderBy: ['id'],\n  partitionBy: 'toYYYYMM(ingested_at)',\n})\n\nexport default schema(events)\n`

export async function cmdInit(argv: string[] = []): Promise<void> {
  // Only before `--`: what follows it is an argument, which init rejects (#614).
  const end = argv.indexOf('--')
  const beforeEnd = end === -1 ? argv : argv.slice(0, end)
  if (beforeEnd.includes('--help') || beforeEnd.includes('-h')) {
    console.log(`chkit init [options]

Create a TypeScript config and example schema; install project dependencies.

  -y, --yes                 No effect: init never prompts
  -h, --help                Show help without creating files
`)
    return
  }
  if (!parseInitArgs(argv)) return
  const cwd = process.cwd()
  const configPath = resolve(cwd, DEFAULT_CONFIG_FILE)
  const schemaPath = resolve(cwd, 'src/db/schema/example.ts')

  const wroteConfig = await writeIfMissing(
    configPath,
    `import { defineConfig } from '@chkit/core'\n\nfunction requiredEnv(name: string): string {\n  const value = process.env[name]\n  if (value === undefined || (name !== 'CLICKHOUSE_PASSWORD' && value.trim() === '')) {\n    throw new Error(\`Set \${name} explicitly before connecting to ClickHouse (an empty password is allowed).\`)\n  }\n  return value\n}\n\nexport default defineConfig({\n  schema: './src/db/schema/**/*.ts',\n  outDir: './chkit',\n  migrationsDir: './chkit/migrations',\n  metaDir: './chkit/meta',\n  plugins: [\n    // Register plugins inline. Example:\n    // import { codegen } from '@chkit/plugin-codegen'\n    // codegen({ emitZod: true }),\n  ],\n  // Preserve an explicitly supplied target for offline generation as well.\n  clickhouse: process.env.CLICKHOUSE_URL ? {\n    url: requiredEnv('CLICKHOUSE_URL'),\n    username: requiredEnv('CLICKHOUSE_USER'),\n    password: requiredEnv('CLICKHOUSE_PASSWORD'),\n    database: requiredEnv('CLICKHOUSE_DB'),\n    cluster: process.env.CLICKHOUSE_CLUSTER,\n  } : undefined,\n})\n`
  )

  const wroteSchema = await writeIfMissing(schemaPath, INIT_SCHEMA_TEMPLATE)

  if (wroteConfig) console.log(`Created ${relative(cwd, configPath)}`)
  if (wroteSchema) console.log(`Created ${relative(cwd, schemaPath)}`)

  // Install chkit when the project has none, so the scaffolded config resolves its imports
  // and a follow-up `generate` doesn't dead-end.
  await ensureProjectDependencies(cwd, (msg) => console.log(msg))

  if (wroteConfig || wroteSchema) {
    console.log('')
    console.log('Next steps:')
    console.log('  1. Set CLICKHOUSE_DB to the intended database before generating migrations.')
    console.log('  2. Edit src/db/schema/example.ts to match your data.')
    console.log('  3. Run: npx chkit generate --name init')
    console.log('  4. Set CLICKHOUSE_URL, CLICKHOUSE_USER, and CLICKHOUSE_PASSWORD explicitly before connecting.')
    console.log('  5. Run: npx chkit migrate --apply')
    console.log('')
    console.log('Docs: https://chkit.obsessiondb.com/getting-started/add-to-existing-project/')
  }
}

const INIT_FLAGS = defineFlags([
  { name: '--yes', short: '-y', type: 'boolean', description: 'No effect: init never prompts' },
] as const)

/**
 * Returns false after reporting a usage error, as other commands do (#491): an unknown flag or a
 * missing value, then a stray argument, in chkit-py's order and words (#569).
 */
function parseInitArgs(argv: string[]): boolean {
  const parsed = parseCommandArgs('init', argv, INIT_FLAGS)
  if (!parsed) return false
  if (parsed.positionals.length > 0) {
    console.error(new UnexpectedArgumentsError(parsed.positionals).message)
    process.exitCode = 1
    return false
  }
  return true
}
