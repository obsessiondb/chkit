import type { Logger } from '@chkit/core'

export function createMessageLogger(write: (message: string) => void = () => undefined): Logger {
  return {
    debug: () => undefined,
    info: (message) => write(message),
    warn: (message) => write(message),
    error: (message) => write(message),
  }
}

export function isolateLogger(logger: Logger): Logger {
  const guard = (level: keyof Logger): Logger['info'] => (message, fields) => {
    try {
      const result: unknown = logger[level](message, fields)
      if (result !== undefined) void Promise.resolve(result).catch(() => undefined)
    } catch {
      // A broken sink must not interrupt ingestion or mask its error.
    }
  }
  return { debug: guard('debug'), info: guard('info'), warn: guard('warn'), error: guard('error') }
}
