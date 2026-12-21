import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { environmentConnection } from './launch.js'
import { workbenchServer } from './server.js'

export async function runWorkbench(args: readonly string[], command = 'bunx @chkit/ui'): Promise<void> {
  const usage = `Usage: ${command} [--port <port>]`
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      `${usage}\n\nServe a local browser-first SQL workbench.\nSet CLICKHOUSE_URL or CLICKHOUSE_HOST to open a prefilled tab. Review the target and select Connect.`
    )
    return
  }
  if (
    args.length &&
    (args.length !== 2 || args[0] !== '--port' || !/^\d+$/.test(args[1] ?? '') || Number(args[1]) > 65535)
  ) {
    throw new Error(usage)
  }
  const port = args.length ? Number(args[1]) : 0
  const [bundle, style, page] = await Promise.all([
    readFile(new URL('./workbench.js', import.meta.url)),
    readFile(new URL('./workbench.css', import.meta.url)),
    readFile(new URL('./index.html', import.meta.url)),
  ])
  let connection: ReturnType<typeof environmentConnection>
  try {
    connection = environmentConnection(process.env)
  } catch {
    console.error(
      'Cannot prefill this ClickHouse target. Use HTTPS or local HTTP without credentials or parameters. Connect manually at the printed address.'
    )
  }
  const server = workbenchServer({ bundle, style, page }, connection)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address && typeof address !== 'string')
    console.log(`CHKit Workbench: http://127.0.0.1:${address.port}/`)
}
