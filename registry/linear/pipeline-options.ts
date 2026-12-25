import type { TableDefinition } from '@chkit/core'

import type { LinearConfig } from './config.js'
import { issuesConnection, linear_issuesRaw } from './sources/issues.js'
import { commentsConnection, linear_commentsRaw } from './sources/comments.js'
import { projectsConnection, linear_projectsRaw } from './sources/projects.js'
import { projectUpdatesConnection, linear_projectUpdatesRaw } from './sources/project-updates.js'
import { cyclesConnection, linear_cyclesRaw } from './sources/cycles.js'
import { usersConnection, linear_usersRaw } from './sources/users.js'
import { teamsConnection, linear_teamsRaw } from './sources/teams.js'
import { issueRelationsConnection, linear_issueRelationsRaw } from './sources/issue-relations.js'
import { issueHistoryParentsConnection, linear_issueHistoryRaw } from './sources/issue-history.js'

export const windowedResources = [
  { resource: 'issues', destination: linear_issuesRaw, connection: issuesConnection },
  { resource: 'comments', destination: linear_commentsRaw, connection: commentsConnection },
  { resource: 'projects', destination: linear_projectsRaw, connection: projectsConnection },
  { resource: 'project_updates', destination: linear_projectUpdatesRaw, connection: projectUpdatesConnection },
  { resource: 'cycles', destination: linear_cyclesRaw, connection: cyclesConnection },
  { resource: 'users', destination: linear_usersRaw, connection: usersConnection },
  { resource: 'teams', destination: linear_teamsRaw, connection: teamsConnection },
] as const

export const fullResources = [
  { resource: 'issue_relations', destination: linear_issueRelationsRaw, connection: issueRelationsConnection },
  { resource: 'issue_history', destination: linear_issueHistoryRaw, connection: issueHistoryParentsConnection },
] as const

export function linearStreamOptions(source: LinearConfig, input: { resource: string; destination: TableDefinition }) {
  return { id: `${source.sourceId}.${input.resource}`, tags: [`resource:${input.resource}`], destination: input.destination }
}
