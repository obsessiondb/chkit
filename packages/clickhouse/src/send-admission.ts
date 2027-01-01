import http from 'node:http'
import https from 'node:https'
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'

/** Asked in the same synchronous step that creates the request, so a caller that refused knows that none starts afterwards. */
export interface SubmitAdmission {
  admit(): boolean
  /** Called once the request's bytes are on its socket, or it ended before that. Until then it could still start. */
  handedOff?(): void
  /** Aborted when the caller stops: a submit still waiting for a slot is then refused. */
  signal?: AbortSignal
  /** Destroys an admitted request that has not handed off. It may still have reached the server. */
  abandon?: AbortSignal
}

/** Covers connecting and writing the request, not the response: a stalled connection must not hold an interrupt. */
export const SEND_CONNECT_TIMEOUT_MS = 10_000

const NOT_ADMITTED = 'CHKIT_SEND_NOT_ADMITTED'

export function sendNotAdmittedError(): Error {
  return Object.assign(new Error('The request was not sent: its caller stopped'), { code: NOT_ADMITTED })
}

export function isSendNotAdmitted(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === NOT_ADMITTED
}

const ABANDONED = 'CHKIT_SEND_ABANDONED'

function sendAbandonedError(): Error {
  return Object.assign(
    new Error('The request was abandoned before it was written: its caller stopped waiting for it. It may have reached the server.'),
    { code: ABANDONED },
  )
}

function connectTimeoutError(timeoutMs: number): Error {
  return Object.assign(
    new Error(`The request could not connect and be written within ${timeoutMs} ms (name lookup, TCP connect, TLS handshake and the request itself), so it was destroyed. It may have reached the server.`),
    { code: 'CHKIT_SEND_CONNECT_TIMEOUT' },
  )
}

type RequestAgent = http.Agent & { addRequest(req: http.ClientRequest, options: unknown): void }

/** Parsed with the driver's own rules: an invalid value throws, and a limit may be a fraction. */
export function urlConnectionOptions(url: string): { keepAlive: boolean; maxOpenConnections: number } {
  const params = new URL(url).searchParams
  const keepAlive = params.get('keep_alive_enabled')
  const maxOpen = params.get('max_open_connections')
  return {
    keepAlive: keepAlive === null ? true : urlBoolean('keep_alive_enabled', keepAlive),
    maxOpenConnections: maxOpen === null ? 10 : urlNumber('max_open_connections', maxOpen, 1),
  }
}

function urlBoolean(key: string, value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === 'true' || trimmed === '1') return true
  if (trimmed === 'false' || trimmed === '0') return false
  throw new Error(`"${key}" has invalid boolean value: ${trimmed}. Expected one of: 0, 1, true, false.`)
}

function urlNumber(key: string, value: string, min: number): number {
  const trimmed = value.trim()
  const number = Number(trimmed)
  if (Number.isNaN(number)) throw new Error(`"${key}" has invalid numeric value: ${trimmed}`)
  if (number < min) throw new Error(`"${key}" value ${trimmed} is less than min allowed ${min}`)
  return number
}

/** Submits wait here and never in the HTTP agent's own queue, so a stop can refuse one that has not reached the agent. */
export function createSendQueue(limit: number): { acquire(signal?: AbortSignal): Promise<() => void> } {
  let taken = 0
  const waiting: Array<() => void> = []
  const release = () => {
    taken--
    waiting.shift()?.()
  }
  return {
    acquire(signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) return Promise.reject(sendNotAdmittedError())
      if (taken < limit) {
        taken++
        return Promise.resolve(once(release))
      }
      return new Promise((resolve, reject) => {
        const take = () => {
          signal?.removeEventListener('abort', onAbort)
          taken++
          resolve(once(release))
        }
        const onAbort = () => {
          const index = waiting.indexOf(take)
          if (index >= 0) waiting.splice(index, 1)
          reject(sendNotAdmittedError())
        }
        waiting.push(take)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

/** The queue stops listening to the signal when it grants the slot, a turn before the submit resumes, so it is read again. */
export async function acquireSendSlot(
  queue: ReturnType<typeof createSendQueue>,
  signal: AbortSignal | undefined,
): Promise<() => void> {
  const release = await queue.acquire(signal)
  if (signal?.aborted) {
    release()
    throw sendNotAdmittedError()
  }
  return release
}

function once(fn: () => void): () => void {
  let done = false
  return () => {
    if (done) return
    done = true
    fn()
  }
}

/** Node's 250 ms and Bun's 500 ms are shorter than TCP's 1 s retry of a lost packet. */
const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000

export function createHttpAgent(url: string, options: http.AgentOptions): http.Agent {
  const agentOptions = {
    ...options,
    autoSelectFamilyAttemptTimeout: Math.max(CONNECT_ATTEMPT_TIMEOUT_MS, getDefaultAutoSelectFamilyAttemptTimeout()),
  }
  return new URL(url).protocol === 'https:' ? new https.Agent(agentOptions) : new http.Agent(agentOptions)
}

/** The caller reads the refusal from its own record: a socket error can reach the driver first. */
export function createAdmissionAgent(
  url: string,
  admissions: Map<string, SubmitAdmission>,
  connectTimeoutMs: number = SEND_CONNECT_TIMEOUT_MS,
): http.Agent {
  // The socket limit is the send queue's: the agent never queues a request.
  const agent = createHttpAgent(url, {
    keepAlive: urlConnectionOptions(url).keepAlive,
    maxSockets: Number.POSITIVE_INFINITY,
  }) as RequestAgent
  const addRequest = agent.addRequest.bind(agent)
  agent.addRequest = (req, requestOptions) => {
    // A refused request is still handed to the agent, because the driver sees an error only on a request that has one.
    // A request without a matching record is refused.
    const queryId = new URL(req.path, 'http://localhost').searchParams.get('query_id')
    const admission = queryId === null ? undefined : admissions.get(queryId)
    if (admission && queryId !== null) admissions.delete(queryId)
    const admitted = admission ? admission.admit() : false
    if (admitted && admission) {
      // Destroying the request destroys its socket.
      const timer = setTimeout(() => req.destroy(connectTimeoutError(connectTimeoutMs)), connectTimeoutMs)
      const onAbandon = () => req.destroy(sendAbandonedError())
      admission.abandon?.addEventListener('abort', onAbandon, { once: true })
      const handedOff = once(() => {
        clearTimeout(timer)
        admission.abandon?.removeEventListener('abort', onAbandon)
        admission.handedOff?.()
      })
      // 'finish': the request's bytes are flushed to the socket.
      req.once('finish', handedOff)
      req.once('error', handedOff)
      req.once('close', handedOff)
    }
    addRequest(req, requestOptions)
    if (!admitted) req.destroy(sendNotAdmittedError())
    else if (admission?.abandon?.aborted) req.destroy(sendAbandonedError())
  }
  return agent
}

/** The driver may report another error for the destroyed request. */
export function recordingAdmission(admission: SubmitAdmission): { admission: SubmitAdmission; refused: () => boolean } {
  let refused = false
  return {
    admission: {
      admit: () => {
        // The caller's admit may itself stop the run.
        const admitted = !admission.signal?.aborted && admission.admit() && !admission.signal?.aborted
        if (!admitted) refused = true
        return admitted
      },
      ...(admission.handedOff ? { handedOff: () => admission.handedOff?.() } : {}),
      ...(admission.abandon ? { abandon: admission.abandon } : {}),
    },
    refused: () => refused,
  }
}

