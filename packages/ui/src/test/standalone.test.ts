import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')

// Exercise bunx's bin discovery with a cold cache and the actual npm tarball.
// There is no chkit installation, workspace, user config or upstream registry here.
test('bare bunx @chkit/ui serves the packed, standalone workbench', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-ui-'))
  try {
    const pack = Bun.spawnSync(['npm', 'pack', '--silent', '--ignore-scripts', '--pack-destination', cwd], {
      cwd: root,
      timeout: 15_000,
      env: { ...process.env, npm_config_cache: join(cwd, 'npm') },
    })
    expect(pack.exitCode, pack.stderr.toString()).toBe(0)
    const tarball = await readFile(join(cwd, pack.stdout.toString().trim()))
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const { name, version } = manifest
    expect(Object.keys(manifest.bin)).toHaveLength(1)
    expect(manifest.dependencies).toBeUndefined()
    const requests: string[] = []
    const registry = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const path = decodeURIComponent(url.pathname)
        requests.push(path)
        if (path === '/ui.tgz') return new Response(tarball)
        if (path !== '/@chkit/ui') return new Response(null, { status: 404 })
        const dist = {
          tarball: new URL('/ui.tgz', url).href,
          integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
        }
        return Response.json({
          name,
          'dist-tags': { latest: version },
          versions: { [version]: { ...manifest, dist } },
        })
      },
    })
    const env = {
      PATH: dirname(process.execPath),
      HOME: cwd,
      TMPDIR: cwd,
      BUN_INSTALL_CACHE_DIR: join(cwd, 'cache'),
      BUN_CONFIG_REGISTRY: registry.url.href,
    }
    const server = Bun.spawn(['bunx', '@chkit/ui', '--port', '0'], {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'inherit',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
    try {
      let line = ''
      for await (const chunk of server.stdout) {
        line += new TextDecoder().decode(chunk)
        if (line.includes('\n')) break
      }
      expect(requests).toContain('/@chkit/ui')
      expect(requests).toContain('/ui.tgz')
      expect(line.trim()).toMatch(/^CHKit Workbench: http:\/\/127\.0\.0\.1:[1-9]\d*\/$/)
      const origin = line.trim().slice('CHKit Workbench: '.length)
      for (const file of ['index.html', 'workbench.js', 'workbench.css']) {
        const response = await fetch(new URL(file === 'index.html' ? '/' : file, origin))
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(await readFile(join(root, 'dist', file), 'utf8'))
      }
    } finally {
      server.kill('SIGKILL')
      await server.exited
      registry.stop(true)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 35_000)
