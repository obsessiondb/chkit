type Command =
  | 'add'
  | 'registry'
  | 'generate'
  | 'migrate'
  | 'status'
  | 'drift'
  | 'check'
  | 'snapshot'
  | 'plugin'
  | 'query'

const JSON_CONTRACT_VERSION = 1

let jsonEmitted = false

export function hasEmittedJson(): boolean {
  return jsonEmitted
}

let stdoutDrain: Promise<void> | undefined
let resolveStdoutDrain: (() => void) | undefined
let stdoutListening = false
let stdoutClosed = false

function settleStdoutDrain(): void {
  stdoutDrain = undefined
  resolveStdoutDrain?.()
  resolveStdoutDrain = undefined
}

/**
 * Bun's `console.log` drops what does not fit in a 64 KiB pipe buffer, and `process.exit` drops what is not flushed, so the exit path awaits `stdoutDrained`.
 * A reader that closes early (`| head`) raises EPIPE, which would crash a bare stream write.
 */
export function writeStdout(text: string): void {
  if (!stdoutListening) {
    stdoutListening = true
    process.stdout.on('error', () => {
      stdoutClosed = true
      settleStdoutDrain()
    })
  }
  if (stdoutClosed) return
  if (process.stdout.write(`${text}\n`) || stdoutDrain) return
  stdoutDrain = new Promise((resolve) => {
    resolveStdoutDrain = resolve
  })
  process.stdout.once('drain', settleStdoutDrain)
}

export function stdoutDrained(): Promise<void> {
  return stdoutDrain ?? Promise.resolve()
}

export function printOutput(value: unknown, jsonMode: boolean): void {
  if (jsonMode) {
    jsonEmitted = true
    const payload =
      typeof value === 'string'
        ? { schemaVersion: JSON_CONTRACT_VERSION, message: value }
        : value
    writeStdout(JSON.stringify(payload, null, 2))
    return
  }
  if (typeof value === 'string') {
    console.log(value)
  }
}

function jsonPayload<T extends object>(command: Command, payload: T): T & {
  command: Command
  schemaVersion: number
} {
  return {
    command,
    schemaVersion: JSON_CONTRACT_VERSION,
    ...payload,
  }
}

export function emitJson<T extends object>(command: Command, payload: T): void {
  printOutput(jsonPayload(command, payload), true)
}

export interface JsonError {
  code: string
  message: string
  hint?: string
}

export interface JsonErrorEnvelope {
  command: string
  schemaVersion: number
  ok: false
  error: JsonError
}

export function buildJsonErrorEnvelope(command: string, error: JsonError): JsonErrorEnvelope {
  return {
    command,
    schemaVersion: JSON_CONTRACT_VERSION,
    ok: false,
    error,
  }
}

export function emitJsonError(command: string, error: JsonError): void {
  jsonEmitted = true
  writeStdout(JSON.stringify(buildJsonErrorEnvelope(command, error), null, 2))
}
