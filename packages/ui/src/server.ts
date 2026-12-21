import { createServer } from 'node:http'
import type { ConnectionFields } from './connection.js'
import { launchConnection } from './launch.js'

export function workbenchServer(
  assets: { bundle: Buffer; style: Buffer; page: Buffer },
  connection?: ConnectionFields,
  open?: (url: string, failed: () => void) => void
) {
  let claim: ReturnType<typeof launchConnection> | undefined
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"
    )
    const address = server.address()
    if (!address || typeof address === 'string' || request.headers.host !== `127.0.0.1:${address.port}`) {
      response.writeHead(403).end()
      return
    }
    if (request.url === '/connection') {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST' }).end()
        return
      }
      const fields =
        request.headers.origin === `http://${request.headers.host}`
          ? claim?.(request.headers.authorization)
          : undefined
      if (!fields) response.writeHead(403).end()
      else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fields))
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    if (request.url === '/')
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(assets.page)
    else if (request.url === '/workbench.js')
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(assets.bundle)
    else if (request.url === '/workbench.css')
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(assets.style)
    else response.writeHead(404).end()
  })
  server.once('listening', () => {
    const address = server.address()
    if (connection && address && typeof address !== 'string')
      claim = launchConnection(`http://127.0.0.1:${address.port}`, connection, open)
  })
  return server
}
