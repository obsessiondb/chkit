import process from 'node:process'

import { configureSync, getConfig, getConsoleSink, getTextFormatter, type Sink } from '@logtape/logtape'

const enabled = process.env.CHKIT_DEBUG === '1' || process.env.CHKIT_DEBUG === 'true'

// Everything goes to stderr: by default Bun and Node print debug and info on stdout.
function getStderrSink(): Sink {
  return getConsoleSink({
    formatter: getTextFormatter({ timestamp: 'time' }),
    levelMap: {
      trace: 'error',
      debug: 'error',
      info: 'error',
      warning: 'error',
      error: 'error',
      fatal: 'error',
    },
  })
}

export function configureCliLogging(): void {
  if (!enabled || getConfig()) return

  configureSync({
    sinks: {
      console: getStderrSink(),
      // logtape reports a failing sink on the meta logger and skips that sink meanwhile, so meta needs its own.
      meta: getStderrSink(),
    },
    loggers: [
      {
        category: 'chkit',
        sinks: ['console'],
        lowestLevel: 'debug',
      },
      {
        // Must be an array, or logtape adds its own stdout sink for its meta logger.
        category: ['logtape'],
        sinks: ['meta'],
        lowestLevel: 'error',
      },
    ],
    reset: true,
  })
}

export function isDebugEnabled(): boolean {
  return enabled
}
