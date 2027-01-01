import { splitTopLevelComma } from './key-clause.js'

/** Registered with `supports_sort_order` in ClickHouse's StorageFactory; its error for an unsupported clause lists them. */
const NON_MERGE_TREE_SORT_ORDER_ENGINES = new Set([
  'AzureBlobStorage',
  'COSN',
  'EmbeddedRocksDB',
  'GCS',
  'HDFS',
  'Hive',
  'Iceberg',
  'IcebergAzure',
  'IcebergHDFS',
  'IcebergLocal',
  'IcebergS3',
  'KeeperMap',
  'MaterializedPostgreSQL',
  'OSS',
  'Redis',
  'S3',
])

export function engineName(engine: string): string {
  return /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(engine)?.[1] ?? ''
}

export function isMergeTreeEngine(engine: string): boolean {
  return engineName(engine).endsWith('MergeTree')
}

export function supportsSortOrder(engine: string): boolean {
  return isMergeTreeEngine(engine) || NON_MERGE_TREE_SORT_ORDER_ENGINES.has(engineName(engine))
}

const REPLICATED_ENGINE_NAME = /^\s*Replicated([A-Za-z0-9_]*MergeTree)/
// ObsessionDB drops a literal Keeper path or replica name, but keeps an expression such as concat(...) as written.
const REPLICATION_ARGUMENT = /^(?:'(?:[^'\\]|\\[\s\S]|'')*'|\$([A-Za-z0-9_]*)\$[\s\S]*\$\1\$)$/

/** Shared-storage servers (ObsessionDB, ClickHouse Cloud) drop the Keeper path and replica name and keep the other arguments. */
export function replicatedEngineAsShared(engine: string): string | undefined {
  const match = REPLICATED_ENGINE_NAME.exec(engine)
  if (!match) return undefined
  const rest = engine.slice(match[0].length).trim()
  if (rest !== '' && !(rest.startsWith('(') && rest.endsWith(')'))) return undefined
  const inner = rest.slice(1, -1)
  const args = inner.trim() ? splitTopLevelComma(inner) : []
  const [path, replica] = args
  const kept = path !== undefined && replica !== undefined && REPLICATION_ARGUMENT.test(path) && REPLICATION_ARGUMENT.test(replica)
    ? args.slice(2)
    : args
  return `${match[1]}(${kept.join(', ')})`
}

export function isDistributedEngine(engine: string): boolean {
  return engineName(engine) === 'Distributed'
}

/** ClickHouse stores the cluster, database and table arguments of Distributed as string literals. */
export function normalizeDistributedEngine(engine: string): string {
  const args = /^\s*Distributed\s*\(([\s\S]*)\)\s*$/.exec(engine)?.[1]
  if (args === undefined) return engine.trim()
  const normalized = splitTopLevelComma(args).map((arg, index) =>
    index < 3 ? quoteIdentifierArgument(arg) : arg
  )
  return `Distributed(${normalized.join(', ')})`
}

function quoteIdentifierArgument(arg: string): string {
  const quoted = /^(`|")((?:(?!\1).|\1\1)*)\1$/.exec(arg)
  let name: string
  if (quoted) {
    const quote = quoted[1] ?? ''
    name = (quoted[2] ?? '').replaceAll(quote + quote, quote)
  } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg)) {
    name = arg
  } else {
    return arg
  }
  return `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}
