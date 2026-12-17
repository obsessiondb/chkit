import type { TableDefinition } from '@chkit/core'
import { timestampWindow } from '@chkit/plugin-sync'

import type { LinearConfig } from './config.js'
import { issuesConnection, linear_issuesRaw, readIssues } from './sources/issues.js'
import { commentsConnection, linear_commentsRaw, readComments } from './sources/comments.js'
import { projectsConnection, linear_projectsRaw, readProjects } from './sources/projects.js'
import { projectUpdatesConnection, linear_projectUpdatesRaw, readProjectUpdates } from './sources/project-updates.js'
import { cyclesConnection, linear_cyclesRaw, readCycles } from './sources/cycles.js'
import { usersConnection, linear_usersRaw, readUsers } from './sources/users.js'
import { teamsConnection, linear_teamsRaw, readTeams } from './sources/teams.js'
import { issueRelationsConnection, linear_issueRelationsRaw, readIssueRelations } from './sources/issue-relations.js'
import { issueHistoryParentsConnection, linear_issueHistoryRaw, readIssueHistory } from './sources/issue-history.js'

export const windowedResources = [
  { resource: 'issues', destination: linear_issuesRaw, connection: issuesConnection, read: readIssues },
  { resource: 'comments', destination: linear_commentsRaw, connection: commentsConnection, read: readComments },
  { resource: 'projects', destination: linear_projectsRaw, connection: projectsConnection, read: readProjects },
  { resource: 'project_updates', destination: linear_projectUpdatesRaw, connection: projectUpdatesConnection, read: readProjectUpdates },
  { resource: 'cycles', destination: linear_cyclesRaw, connection: cyclesConnection, read: readCycles },
  { resource: 'users', destination: linear_usersRaw, connection: usersConnection, read: readUsers },
  { resource: 'teams', destination: linear_teamsRaw, connection: teamsConnection, read: readTeams },
] as const

export const fullResources = [
  { resource: 'issue_relations', destination: linear_issueRelationsRaw, connection: issueRelationsConnection, read: readIssueRelations },
  { resource: 'issue_history', destination: linear_issueHistoryRaw, connection: issueHistoryParentsConnection, read: readIssueHistory },
] as const

export function linearPipelineOptions(source: LinearConfig) {
  return { id: source.sourceId, tags: ['provider:linear'], maxStreams: 1, maxFetches: 1 }
}

export function linearStreamOptions(source: LinearConfig, input: { resource: string; destination: TableDefinition }) {
  return { id: `${source.sourceId}.${input.resource}`, tags: [`resource:${input.resource}`], destination: input.destination }
}

export function linearTimestampWindow(source: LinearConfig) {
  return timestampWindow({ start: source.start, overlapMs: source.overlapMs })
}
