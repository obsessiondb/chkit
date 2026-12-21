import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { type ConnectionFields, endpointUrl } from './connection.js'

type Environment = Record<string, string | undefined>
const launchLifetime = 30_000

export function environmentConnection(env: Environment): ConnectionFields | undefined {
  const url = env.CLICKHOUSE_URL?.trim()
  const host = env.CLICKHOUSE_HOST?.trim()
  if (!url && !host) return undefined

  // A malformed URL must never select a different host or appear in an error.
  try {
    if (!url && host && /[/\\@?#\s]/.test(host)) throw new Error()
    const endpoint = endpointUrl(url || `https://${host}`)
    return {
      endpoint: endpoint.href,
      database: env.CLICKHOUSE_DB?.trim() || 'default',
      user: env.CLICKHOUSE_USER?.trim() || 'default',
      password: env.CLICKHOUSE_PASSWORD ?? '',
    }
  } catch {
    throw new Error(
      'Invalid CLICKHOUSE_URL or CLICKHOUSE_HOST. Use HTTPS or local HTTP without credentials or parameters.'
    )
  }
}

export function launchConnection(
  origin: string,
  connection: ConnectionFields,
  open = openBrowser,
  now = Date.now
) {
  const token = randomBytes(32).toString('hex')
  const expires = now() + launchLifetime
  let pending: ConnectionFields | undefined = connection
  const expire = () => revoke('Connection prefill expired.')
  const timer = setTimeout(expire, launchLifetime)
  timer.unref()

  function revoke(reason: string) {
    if (!pending) return
    pending = undefined
    clearTimeout(timer)
    console.error(`${reason} Open the printed address to connect manually or restart the workbench to retry.`)
  }

  // The fragment never reaches the HTTP server. The launched page removes it
  // before making the one authorized POST. Never log the opener's arguments.
  open(`${origin}/#launch=${token}`, () => revoke('Could not open the default browser.'))
  return (authorization: string | undefined) => {
    if (now() >= expires) expire()
    if (!pending || !authorization) return undefined
    const expected = Buffer.from(`Bearer ${token}`)
    const supplied = Buffer.from(authorization)
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined
    const fields = pending
    pending = undefined
    clearTimeout(timer)
    return fields
  }
}

function openBrowser(url: string, failed: () => void) {
  // Avoid project-local executable shims and keep the launcher's secrets out
  // of the desktop opener and any browser process it starts.
  const env: Environment = { PATH: '/usr/bin:/bin' }
  for (const key of [
    'HOME',
    'USER',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_CURRENT_DESKTOP',
    'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS',
    'SystemRoot',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const windows = process.platform === 'win32'
  const executable = windows
    ? `${env.SystemRoot}\\System32\\rundll32.exe`
    : process.platform === 'darwin'
      ? '/usr/bin/open'
      : '/usr/bin/xdg-open'
  const args = windows ? ['url.dll,FileProtocolHandler', url] : [url]
  try {
    const child = spawn(executable, args, { env, stdio: 'ignore', windowsHide: true })
    child.once('error', failed)
    child.once('exit', (code) => {
      if (code !== 0) failed()
    })
    child.unref()
  } catch {
    failed()
  }
}
