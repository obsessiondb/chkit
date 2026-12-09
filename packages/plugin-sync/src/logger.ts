import type { Logger } from '@chkit/core'

export function createMessageLogger(write: (message: string) => void = () => undefined): Logger {
  return {
    debug: (message) => write(message),
    info: (message) => write(message),
    warn: (message) => write(message),
    error: (message) => write(message),
  }
}
