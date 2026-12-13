type LogValue = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[]

export type LogFields = Readonly<Record<string, LogValue>>

export interface Logger {
  debug(message: string, fields?: LogFields): void
  info(message: string, fields?: LogFields): void
  warn(message: string, fields?: LogFields): void
  error(message: string, fields?: LogFields): void
}

/** Return a logger with fixed fields on every record. Bound fields take precedence. */
export function withLogFields(logger: Logger, fields: LogFields): Logger {
  return {
    debug: (message, extra) => logger.debug(message, { ...extra, ...fields }),
    info: (message, extra) => logger.info(message, { ...extra, ...fields }),
    warn: (message, extra) => logger.warn(message, { ...extra, ...fields }),
    error: (message, extra) => logger.error(message, { ...extra, ...fields }),
  }
}
