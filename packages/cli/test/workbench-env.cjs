// Opt-in Chromium smoke test. Run from the repository root after building the CLI and @chkit/ui.
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { chromium } = require(process.env.CHKIT_WORKBENCH_PLAYWRIGHT_MODULE || 'playwright')

const fixture = 'https://fixture.invalid'
const endpoint = `${fixture}/`
const password = randomUUID()
const cli = ['packages/cli/dist/bin/chkit.js', 'ui']
const standalone = ['packages/ui/dist/bin.js']

// Keep the one-use launch URL in the test's private IPC channel. Never start the OS browser.
const opener = `
  import childProcess from 'node:child_process'
  import { EventEmitter } from 'node:events'
  import { syncBuiltinESMExports } from 'node:module'
  import { basename } from 'node:path'
  childProcess.spawn = (executable, args, options) => {
    const windows = process.platform === 'win32'
    const expected = windows ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    if (basename(executable) !== expected || args.length !== (windows ? 2 : 1) ||
        !options.env || Object.keys(options.env).some(key => key.startsWith('CLICKHOUSE_')))
      throw new Error('Unexpected browser launch')
    process.send(args.at(-1))
    const child = new EventEmitter()
    child.unref = () => {}
    setImmediate(() => child.emit('exit', 0))
    return child
  }
  syncBuiltinESMExports()
`

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHKIT_WORKBENCH_CHROMIUM })
  try {
    await checkLaunch(browser, cli, 'connect')
    await checkLaunch(browser, standalone, 'connect')
    // Each edit needs its own fresh launch because the capability can only be used once.
    for (const action of ['endpoint', 'user', 'database', 'autofill', 'reset', 'redirect']) {
      await checkLaunch(browser, standalone, action)
    }
    console.log('PASS: CLI and standalone environment handoff, connection, edits, reload and redirects')
  } finally {
    await browser.close()
  }
}

async function checkLaunch(browser, [entry, ...args], action) {
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  let output = ''
  let activations = 0
  const attempts = []
  const unexpected = []
  const server = fork(entry, args, {
    execArgv: ['--import', `data:text/javascript,${encodeURIComponent(opener)}`],
    silent: true,
    env: {
      CLICKHOUSE_URL: endpoint,
      CLICKHOUSE_HOST: 'ignored.invalid',
      CLICKHOUSE_USER: 'fixture_user',
      CLICKHOUSE_DB: 'fixture_db',
      CLICKHOUSE_PASSWORD: password,
    },
  })
  server.stdout.on('data', (data) => {
    output += data
  })
  server.stderr.on('data', (data) => {
    output += data
  })
  page.on('console', (message) => {
    output += message.text()
  })
  page.on('pageerror', () => unexpected.push('browser error'))
  try {
    const [address] = await once(server, 'message', { signal: AbortSignal.timeout(10_000) })
    const launch = new URL(address)
    const home = `${launch.origin}/`
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/#launch=[a-f0-9]{64}$/.test(address))
    await page.route('**/*', (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === launch.origin) {
        if (request.method() === 'POST' && url.pathname === '/connection') activations++
        else if (request.method() !== 'GET') unexpected.push('unexpected local request')
        return route.continue()
      }
      if (![fixture, 'https://other.invalid'].includes(url.origin) || request.method() !== 'POST') {
        unexpected.push('unexpected outbound request')
        return route.abort()
      }
      const headers = request.headers()
      if (request.url().includes(password)) unexpected.push('credential in URL')
      if (!request.postData()?.includes('FROM system.tables')) unexpected.push('unexpected SQL')
      if (headers['x-clickhouse-key']) {
        if (
          url.origin !== fixture ||
          headers['x-clickhouse-user'] !== 'fixture_user' ||
          headers['x-clickhouse-key'] !== password ||
          url.searchParams.get('database') !== 'fixture_db'
        )
          unexpected.push('wrong credentials or target')
        attempts.push('authenticated')
      } else attempts.push('empty')
      if (action === 'redirect') {
        return route.fulfill({ status: 307, headers: { location: `${home}forbidden` } })
      }
      return route.fulfill({
        json: { meta: ['name', 'engine'].map((name) => ({ name, type: 'String' })), data: [], rows: 0 },
      })
    })
    const masked = page.locator('#password[type="password"]')
    const connect = page.locator('#connection button[type=submit]')
    const disconnected = async () => {
      await connect.waitFor()
      assert.equal(await page.locator('#workspace').isHidden(), true)
      assert.equal(await page.locator('#sql .cm-content').isHidden(), true)
    }
    await page.goto(home)
    await disconnected()
    assert.equal(await masked.inputValue(), '')
    assert.ok(!(await masked.getAttribute('placeholder')))
    assert.equal(await page.locator('#endpoint').inputValue(), '')
    assert.equal(activations, 0)
    await page.goto('about:blank')
    await page.goto(launch.href)
    await page.locator('#password[placeholder="••••••••"]').waitFor()
    await page.locator('#prefill').filter({ hasText: endpoint }).waitFor()
    await disconnected()
    assert.ok(page.url() === home)
    assert.equal(await page.locator('#endpoint').inputValue(), endpoint)
    assert.equal(await page.locator('#user').inputValue(), 'fixture_user')
    assert.equal(await page.locator('#database').inputValue(), 'fixture_db')
    assert.equal(await masked.inputValue(), '')
    assert.ok(!(await page.content()).includes(password))
    assert.equal(activations, 1)
    assert.deepEqual(attempts, [])
    if (action === 'connect' || action === 'redirect') {
      await connect.click()
      if (action === 'connect') {
        await page.getByText('No visible tables in this database.', { exact: true }).waitFor()
        assert.equal(await connect.isHidden(), true)
        await page.getByRole('button', { name: 'Disconnect' }).click()
        await disconnected()
      } else {
        await page
          .locator('#login-error')
          .filter({ hasText: /Could not reach ClickHouse/ })
          .waitFor()
      }
      assert.deepEqual(attempts, ['authenticated'])
    } else if (action === 'reset') {
      await page.getByRole('button', { name: 'Clear connection' }).click()
    } else if (action === 'autofill') {
      // Programmatic autofill can change the target without firing an input event.
      await page.locator('#endpoint').evaluate((input) => {
        input.value = 'https://other.invalid/'
      })
    } else {
      await page.locator(`#${action}`).fill(action === 'endpoint' ? 'https://other.invalid/' : 'changed')
      assert.deepEqual(attempts, [])
    }
    if (action !== 'autofill') {
      assert.equal(await masked.inputValue(), '')
      assert.ok(!(await masked.getAttribute('placeholder')))
      assert.ok(await page.locator('#prefill').isHidden())
    }
    if (action === 'connect' || action === 'reset') {
      assert.equal(await page.locator('#endpoint').inputValue(), '')
      assert.equal(await page.locator('#user').inputValue(), 'default')
      assert.equal(await page.locator('#database').inputValue(), 'default')
      await page.evaluate((url) => {
        document.querySelector('#endpoint').value = url
        document.querySelector('#user').value = 'fixture_user'
        document.querySelector('#database').value = 'fixture_db'
      }, endpoint)
    }
    // Verify that the actual next request also drops the old password.
    if (action !== 'redirect') {
      await connect.click()
      await page.getByRole('button', { name: 'Disconnect' }).waitFor()
      assert.deepEqual(attempts, action === 'connect' ? ['authenticated', 'empty'] : ['empty'])
    }
    const storage = await page.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage, document.cookie, history.state])
    )
    for (const value of [password, launch.hash.slice(8)]) {
      assert.ok(!storage.includes(value) && !output.includes(value))
    }
    await page.reload()
    await disconnected()
    assert.equal(await masked.inputValue(), '')
    assert.ok(!(await masked.getAttribute('placeholder')))
    assert.equal(await page.locator('#endpoint').inputValue(), '')
    assert.equal(activations, 1)
    assert.deepEqual(unexpected, [])
    assert.ok(output.includes(home))
  } finally {
    if (server.kill()) await once(server, 'exit')
    await page.close()
  }
}

main().catch((error) => {
  console.error(
    String(error.stack)
      .replaceAll(password, '[redacted]')
      .replace(/[a-f0-9]{64}/g, '[redacted]')
  )
  process.exitCode = 1
})
