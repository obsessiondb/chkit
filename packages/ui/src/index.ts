import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

export async function runWorkbench(args: readonly string[], command = 'bunx @chkit/ui'): Promise<void> {
  const usage = `Usage: ${command} [--port <port>]`
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${usage}\n\nServe a local browser-first SQL workbench.`)
    return
  }
  if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d+$/.test(args[1] ?? '') || Number(args[1]) > 65535)) {
    throw new Error(usage)
  }
  const port = args.length ? Number(args[1]) : 0
  const [bundle, style, page] = await Promise.all([
    readFile(new URL('./workbench.js', import.meta.url)),
    readFile(new URL('./workbench.css', import.meta.url)),
    readFile(new URL('./index.html', import.meta.url)),
  ])
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
    const address = server.address()
    if (!address || typeof address === 'string' || request.headers.host !== `127.0.0.1:${address.port}`) {
      response.writeHead(403).end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    if (request.url === '/') response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page)
    else if (request.url === '/workbench.js') response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(bundle)
    else if (request.url === '/workbench.css') response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(style)
    else response.writeHead(404).end()
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address && typeof address !== 'string') console.log(`CHKit Workbench: http://127.0.0.1:${address.port}/`)
}
