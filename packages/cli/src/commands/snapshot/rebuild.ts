import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { writeSnapshot } from '@chkit/codegen'
import {
  canonicalizeDefinitions,
  ChxValidationError,
  configuredIndexGranularity,
  createSnapshot,
  validateDefinitions,
  validateQuotedWhitespaceChanges,
  type ParsedFlags,
  type ResolvedChxConfig,
  type SchemaDefinition,
} from '@chkit/core'

import type { PluginContext, PluginRuntime } from '../../plugins.js'
import { resolveDirs } from '../../runtime/config.js'
import { emitJson } from '../../runtime/json-output.js'
import { readSnapshot } from '../../runtime/migration-store.js'
import { loadSchemaDefinitionsWithHooks } from '../../runtime/schema-loader.js'
import { carryRetainedDefinitions } from '../generate/cutover.js'
import {
  diffSnapshotDefinitions,
  parseSnapshotDocument,
  type ParsedSnapshotDocument,
} from '../../runtime/snapshot-document.js'
import { emitSnapshotRebuildOutput, type PreviousSnapshotReport } from './output.js'

export interface SnapshotRebuildInput {
  dryrun: boolean
  jsonMode: boolean
}

export interface SnapshotRebuildDeps {
  config: ResolvedChxConfig
  configPath: string
  flags: ParsedFlags
  pluginRuntime: PluginRuntime
  pluginContext: PluginContext
}

export async function runSnapshotRebuild(input: SnapshotRebuildInput, deps: SnapshotRebuildDeps): Promise<number> {
  const { metaDir } = resolveDirs(deps.config)
  const snapshotFile = join(metaDir, 'snapshot.json')
  const indexGranularity = configuredIndexGranularity(deps.config)

  const previousDefinitions = await readRetainedSource(metaDir, indexGranularity)
  const loaded = await loadSchemaDefinitionsWithHooks(
    {
      command: 'snapshot',
      pinned: previousDefinitions,
      config: deps.config,
      configPath: deps.configPath,
      flags: deps.flags,
      jsonMode: input.jsonMode,
    },
    { pluginRuntime: deps.pluginRuntime, pluginContext: deps.pluginContext },
  )
  // A hook may edit definitions in place and leave them non-canonical. Tables a cutover retained exist only in the snapshot.
  const definitions = carryRetainedDefinitions({
    previousDefinitions,
    definitions: canonicalizeDefinitions(loaded, { indexGranularity }),
    dropRetained: [],
  })

  const issues = [...validateDefinitions(definitions), ...validateQuotedWhitespaceChanges(previousDefinitions, definitions)]
  if (issues.length > 0) {
    if (input.jsonMode) {
      emitJson('snapshot', { error: 'validation_failed', issues })
      return 1
    }
    const details = issues.map((issue) => `- [${issue.code}] ${issue.message}`).join('\n')
    throw new Error(`${new ChxValidationError(issues).message}\n${details}`)
  }

  const next = createSnapshot(definitions, { indexGranularity }).definitions
  const previous = await describePreviousSnapshot(snapshotFile, next, indexGranularity)
  const upToDate =
    previous.status === 'parsed' &&
    previous.added.length + previous.removed.length + previous.changed.length === 0
  const written = !input.dryrun && !upToDate
  if (written) await writeSnapshot({ metaDir, definitions, indexGranularity })

  emitSnapshotRebuildOutput(
    {
      subcommand: 'rebuild',
      mode: input.dryrun ? 'plan' : 'write',
      snapshotFile,
      written,
      definitionCount: definitions.length,
      previous,
    },
    input.jsonMode,
  )
  return 0
}

async function readRetainedSource(metaDir: string, indexGranularity: number): Promise<SchemaDefinition[]> {
  try {
    return (await readSnapshot(metaDir, { indexGranularity }))?.definitions ?? []
  } catch {
    return []
  }
}

async function describePreviousSnapshot(
  snapshotFile: string,
  next: SchemaDefinition[],
  indexGranularity: number,
): Promise<PreviousSnapshotReport> {
  if (!existsSync(snapshotFile)) return { status: 'missing' }
  const raw = await readFile(snapshotFile, 'utf8')

  let parsed: ParsedSnapshotDocument
  try {
    parsed = parseSnapshotDocument(raw, { indexGranularity })
  } catch {
    return { status: 'unreadable', reason: 'invalid_shape' }
  }

  if (parsed.status === 'ok') {
    return { status: 'parsed', ...diffSnapshotDefinitions(parsed.snapshot.definitions, next) }
  }
  if (parsed.reason === 'conflict_markers') return { status: 'conflicted' }
  return { status: 'unreadable', reason: parsed.reason }
}
