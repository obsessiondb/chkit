import { MissingFlagValueError } from '@chkit/core'

export function extractConfigPath(argv: string[]): string | undefined {
  let configPath: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--') break
    if (token === '--config') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new MissingFlagValueError('--config')
      configPath = value
      i += 1
    } else if (token?.startsWith('--config=')) {
      configPath = token.slice('--config='.length)
    }
  }
  return configPath
}
