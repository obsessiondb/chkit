import { defineFlags } from '@chkit/core'

export const GLOBAL_FLAGS = defineFlags([
  { name: '--help-plugins', type: 'boolean', description: 'Show help with configured plugin flags (loads config, skips initialization hooks)' },
  { name: '--config', short: '-c', type: 'string', description: 'Path to config file', placeholder: '<path>' },
  { name: '--json', type: 'boolean', description: 'Emit machine-readable JSON output' },
] as const)

/** Not a global flag: a command that ignores the scope must reject it. */
export const TABLE_FLAG = {
  name: '--table',
  short: '-t',
  type: 'string',
  description: 'Limit command scope to tables by exact name or trailing wildcard prefix',
  placeholder: '<selector>',
} as const
