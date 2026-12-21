import { expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { createIsolatedCliEnv, spawnWithTimeout } from './spawn-cli.js'
import { createFixture } from './testkit.test'

const builtCli = resolve(import.meta.dir, '../../dist/bin/chkit.js')
const sourceCli = resolve(import.meta.dir, '../bin/chkit.ts')

const manual = {
  CLICKHOUSE_URL: '', CLICKHOUSE_HOST: '', CLICKHOUSE_DB: '', CLICKHOUSE_USER: '', CLICKHOUSE_PASSWORD: '',
}

for (const [runtime, entry] of [['node', builtCli], ['bun', sourceCli]] as const) {
  test(`${runtime}: ui serves only the loopback workbench without loading project config`, async () => {
    const fixture = await createFixture()
    const isolated = createIsolatedCliEnv(manual)
    let server: Bun.Subprocess<'ignore', 'pipe', 'inherit'> | undefined
    try {
      await writeFile(fixture.configPath, "throw new Error('ui must not load this config')\n")
      server = Bun.spawn([runtime, entry, 'ui'], {
        cwd: fixture.dir, env: isolated.env, stdout: 'pipe', stderr: 'inherit',
        timeout: 10_000, killSignal: 'SIGKILL',
      })
      const decoder = new TextDecoder()
      let output = ''
      for await (const chunk of server.stdout) {
        output += decoder.decode(chunk)
        if (output.includes('\n')) break
      }
      expect(output.trim()).toMatch(/^CHKit Workbench: http:\/\/127\.0\.0\.1:[1-9]\d*\/$/)
      const url = new URL(output.trim().slice('CHKit Workbench: '.length))
      const [page, bundle, style, post, unknown, foreign] = await Promise.all([
        fetch(url),
        fetch(new URL('/workbench.js', url)),
        fetch(new URL('/workbench.css', url)),
        fetch(url, { method: 'POST' }),
        fetch(new URL('/clickhouse.config.ts', url)),
        fetch(url, { headers: { Host: 'example.invalid' } }),
      ])
      for (const response of [page, bundle, style]) {
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
        expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      }
      expect(page.headers.get('content-type')).toContain('text/html')
      expect(await page.text()).toContain('src="/workbench.js"')
      expect(bundle.headers.get('content-type')).toContain('javascript')
      expect(await bundle.text()).toContain('X-ClickHouse-User')
      expect(style.headers.get('content-type')).toContain('text/css')
      expect(await style.text()).toContain('.result-grid')
      expect(post.status).toBe(405)
      expect(post.headers.get('allow')).toBe('GET')
      expect(unknown.status).toBe(404)
      expect(foreign.status).toBe(403)

      const conflict = spawnWithTimeout(['node', builtCli, 'ui', '--port', url.port], {
        cwd: fixture.dir, env: { ...manual, CHKIT_DEBUG: '0' }, timeoutMs: 5_000,
      })
      expect(conflict.exitCode).toBe(1)
      expect(conflict.stderr.trim()).toMatch(/^[^\n]*EADDRINUSE[^\n]*$/)
    } finally {
      server?.kill('SIGKILL')
      await server?.exited
      isolated.cleanup()
      await rm(fixture.dir, { recursive: true, force: true })
    }
  }, 15_000)
}
