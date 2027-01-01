import { STRICT_READ_SETTINGS } from '@chkit/core'
import type { ClickHouseExecutor } from './index.js'

/** A read through a load balancer may land on a replica that has not applied the latest DDL or journal write. */
export interface ReplicaFanout {
  cluster: string
  replicas: number
}

/** ObsessionDB services expose their replicas as the cluster named `default`. */
const DEFAULT_CLUSTER = 'default'

const probes = new WeakMap<ClickHouseExecutor, Map<string, Promise<ReplicaFanout | undefined>>>()

/** Undefined for a single replica, a missing cluster or a user that cannot query it. Other failures are not cached. */
export function resolveReplicaFanout(
  executor: ClickHouseExecutor,
  cluster: string = DEFAULT_CLUSTER,
): Promise<ReplicaFanout | undefined> {
  return resolveReplicaFanoutOrThrow(executor, cluster).catch(() => undefined)
}

/** For a caller that must not take a failed probe for a single replica. */
export function resolveReplicaFanoutOrThrow(
  executor: ClickHouseExecutor,
  cluster: string = DEFAULT_CLUSTER,
): Promise<ReplicaFanout | undefined> {
  let byCluster = probes.get(executor)
  if (!byCluster) {
    byCluster = new Map()
    probes.set(executor, byCluster)
  }
  const cached = byCluster.get(cluster)
  if (cached) return cached
  const probe = probeReplicas(executor, cluster)
  byCluster.set(cluster, probe)
  probe.catch(() => {
    if (byCluster.get(cluster) === probe) byCluster.delete(cluster)
  })
  return probe
}

export function allReplicas(fanout: ReplicaFanout, source: string): string {
  return `clusterAllReplicas(${stringLiteral(fanout.cluster)}, ${source})`
}

async function probeReplicas(
  executor: ClickHouseExecutor,
  cluster: string,
): Promise<ReplicaFanout | undefined> {
  try {
    const rows = await executor.query<{ replicas: number | string }>(
      `SELECT count(DISTINCT hostName()) AS replicas FROM clusterAllReplicas(${stringLiteral(cluster)}, system.one)`,
    )
    const replicas = Number(rows[0]?.replicas ?? 0)
    return replicas > 1 ? { cluster, replicas } : undefined
  } catch (error) {
    if (isMissingCluster(error) || isAccessDenied(error)) return undefined
    throw error
  }
}

/**
 * For a caller that must prove a query runs on no replica, so an unavailable replica rejects.
 * `partial`: the cluster is missing or unreadable, so a row that a local read does not find may be on another replica.
 */
export type ReplicaAccess =
  | { kind: 'fanout'; fanout: ReplicaFanout }
  | { kind: 'partial'; reason: string }

export async function probeReplicaAccess(
  executor: ClickHouseExecutor,
  cluster: string = DEFAULT_CLUSTER,
): Promise<ReplicaAccess> {
  let rows: Array<{ replicas?: number | string }>
  try {
    rows = await executor.query<{ replicas?: number | string }>(
      `SELECT count(DISTINCT hostName()) AS replicas FROM clusterAllReplicas(${stringLiteral(cluster)}, system.one) SETTINGS ${STRICT_READ_SETTINGS}`,
    )
  } catch (error) {
    if (isMissingCluster(error)) {
      return { kind: 'partial', reason: `the cluster ${cluster} does not exist, so not every replica can be read` }
    }
    if (isAccessDenied(error)) {
      return { kind: 'partial', reason: `the user may not read every replica (${error instanceof Error ? error.message : String(error)})` }
    }
    throw error
  }
  const replicas = rows.length === 1 ? Number(rows[0]?.replicas) : Number.NaN
  if (!Number.isInteger(replicas) || replicas < 1) {
    return { kind: 'partial', reason: `the replica probe of cluster ${cluster} returned no replica count` }
  }
  return { kind: 'fanout', fanout: { cluster, replicas } }
}

/** CLUSTER_DOESNT_EXIST, or BAD_GET on older servers. */
function isMissingCluster(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String(error.code) : ''
  if (code === '701' || code === '170') return true
  return /CLUSTER_DOESNT_EXIST|Requested cluster '.*' not found/.test(error.message)
}

function isAccessDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? String(error.code) : ''
  if (code === '497') return true
  return /ACCESS_DENIED|Not enough privileges/.test(error.message)
}

export function stringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}
