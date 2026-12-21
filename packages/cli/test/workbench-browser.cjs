const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { chromium } = require(process.env.CHKIT_WORKBENCH_PLAYWRIGHT_MODULE || 'playwright')

const args = process.argv.slice(2)
assert.ok(
  !args.length || (args.length === 1 && args[0] === '--read-only'),
  'Expected only --read-only or no arguments'
)
const readOnly = args.includes('--read-only')
const app = 'http://127.0.0.1:18765'
const fixture = 'http://127.0.0.1:18123'
const ddlTable = `chkit_ui_ddl_fixture_${randomUUID().replaceAll('-', '')}`
let cli
let origin
let browser
let page
let posts = 0

const button = (name, root = page) => root.getByRole('button', { name, exact: true })
const tab = (name) => page.locator('#tabs').getByRole('tab', { name, exact: true })
const selectedTab = () => page.locator('#tabs [role=tab][aria-selected=true]')
const editor = () => page.locator('#sql .cm-content')
const status = (hasText) => page.locator('#status').filter({ hasText }).waitFor()
const cell = (name, root = page.locator('#results')) => root.getByRole('cell', { name, exact: true })

async function startCli(port) {
  cli = spawn(process.execPath, ['packages/cli/dist/bin/chkit.js', 'ui', '--port', port], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  })
  const message = await new Promise((ok, bad) => {
    cli.stdout.once('data', (data) => ok(data.toString().trim()))
    cli.once('error', bad)
    cli.once('exit', (code) => bad(Error(`CLI exit ${code}`)))
    cli.stderr.on('data', (bytes) => console.error(bytes.toString()))
  })
  assert.match(message, /^CHKit Workbench: http:\/\/127\.0\.0\.1:[1-9]\d*\/$/)
  origin = new URL(message.slice('CHKit Workbench: '.length)).origin
  if (port !== '0') assert.equal(origin, app)
}

async function stopCli() {
  if (cli?.kill()) await once(cli, 'exit')
}

async function edit(statement) {
  await editor().click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(statement)
  assert.equal((await editor().innerText()).trim(), statement)
}

async function run(statement) {
  await edit(statement)
  await button('Run').click()
}

async function closeTab(name) {
  await tab(name).hover()
  await button(`Close ${name}`).click()
}

async function waitForCatalog(action) {
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      /SELECT\s+table,\s*name\b[\s\S]*FROM system\.columns/i.test(response.request().postData() ?? '')
    ),
    action(),
  ])
  assert.equal(response.status(), 200)
  await response.finished()
}

async function checkDisconnected() {
  await button('Connect').waitFor()
  const form = await page.locator('#connection').boundingBox()
  const { width, height } = page.viewportSize()
  assert.ok(Math.abs(form.x + form.width / 2 - width / 2) <= 2)
  assert.ok(Math.abs(form.y + form.height / 2 - height / 2) < 60)
  assert.equal(await page.locator('#workspace').isHidden(), true)
  assert.equal(await editor().isHidden(), true)
  assert.equal(await button('Schema changes').isHidden(), true)
  assert.equal(await page.locator('#password').inputValue(), '')
}

async function connect(user) {
  await checkDisconnected()
  await page.locator('#endpoint').fill(fixture)
  await page.locator('#database').fill('default')
  await page.locator('#user').fill(user)
  const password = user === 'workbench' ? 'fixture-password' : process.env.CHKIT_WORKBENCH_FIXTURE_PASSWORD ?? ''
  await page.locator('#password').fill(password)
  await waitForCatalog(() => button('Connect').click())
  await button('Disconnect').waitFor()
  assert.equal(await button('Monitor').count(), 0)
  assert.equal(await tab('Monitor').count(), 0)
  assert.equal(await page.locator('#monitor, #monitor-dialog').count(), 0)
  assert.equal(await page.locator('#connection').isHidden(), true)
  const target = await page.locator('#target').textContent()
  assert.ok(target.includes(user) && target.includes('127.0.0.1'))
  assert.match(await page.locator('#database-picker summary').textContent(), /default/)
  assert.equal(await page.locator('#password').inputValue(), '')
  await button('Tables').click()
  await button('fixture_table', page.locator('#tables')).waitFor()
}

async function checkDrafts() {
  const welcome = button('Open SQL Editor')
  const title = page.locator('#tabs input')
  const before = posts
  assert.equal((await page.locator('#sidebar').boundingBox()).width, 300)
  await button('Create Database').click()
  await page.locator('#schema-table').fill('preview_only')
  await button('Preview change').click()
  assert.equal(await page.locator('#schema-sql').textContent(), 'CREATE DATABASE `preview_only`')
  await selectedTab().press('Delete')
  await button('Create New Table').click()
  await closeTab('New Table (default)')
  await welcome.click()
  assert.equal(await tab('Query 1').getAttribute('aria-selected'), 'true')
  assert.equal((await editor().innerText()).trim(), '')
  const paper = () => page.locator('#sql .cm-editor').evaluate((node) => getComputedStyle(node).backgroundColor)
  const light = await paper()
  const theme = page.locator('#theme')
  await theme.click()
  assert.equal(await theme.getAttribute('aria-pressed'), 'true')
  assert.notEqual(await paper(), light)
  await theme.click()
  assert.equal(await paper(), light)
  await edit('SELECT 9 AS first_draft')
  await button('New query tab').click()
  assert.equal((await editor().innerText()).trim(), '')
  await edit('SELECT 8 AS second_draft')
  await tab('Query 2').press('ArrowLeft')
  assert.equal(await tab('Query 1').getAttribute('aria-selected'), 'true')
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  await tab('Query 1').press('ArrowRight')
  assert.equal(await editor().innerText(), 'SELECT 8 AS second_draft')
  await tab('Query 2').press('F2')
  await title.fill('Discard')
  await title.press('Escape')
  await tab('Query 2').dblclick()
  await title.fill('Scratch')
  await title.press('Enter')
  await tab('Scratch').press('Home')
  await tab('Query 1').press('End')
  assert.equal(await tab('Scratch').getAttribute('aria-selected'), 'true')
  await page.goBack()
  await tab('Query 1').and(selectedTab()).waitFor()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  await page.goForward()
  await tab('Scratch').and(selectedTab()).waitFor()
  assert.equal(await editor().innerText(), 'SELECT 8 AS second_draft')
  await closeTab('Query 1')
  assert.equal(await tab('Scratch').getAttribute('aria-selected'), 'true')
  await tab('Scratch').press('Delete')
  await welcome.waitFor()
  assert.equal(await editor().isHidden(), true)
  await page.locator('#tabs').dblclick()
  await selectedTab().press('F2')
  await title.fill('Orders')
  await title.press('Enter')
  await edit('SELECT 9 AS first_draft')
  const history = await page.evaluate(() => JSON.stringify([location.href, window.history.state]))
  assert.doesNotMatch(history, /Orders|first_draft|SELECT|fixture-password/)
  assert.equal(posts, before, 'Draft navigation must not execute SQL')
}

async function checkTable() {
  const details = page.locator('#table-details')
  const entries = page.locator('#tables')
  const table = button('fixture_table', entries)
  await button('Expand fixture_table columns').click()
  await button('Insert label', entries).click()
  assert.match(await editor().innerText(), /`label`/)
  await edit('SELECT 9 AS first_draft')
  assert.equal(await tab('Orders').getAttribute('aria-selected'), 'true')
  await table.click()
  assert.equal(await table.getAttribute('aria-pressed'), 'true')
  assert.equal(await tab('fixture_table').getAttribute('aria-selected'), 'true')
  await button('label', details).waitFor()
  await cell('String', details).first().waitFor()
  await button('Edit table', details).click()
  assert.equal(await page.locator('#schema-table').inputValue(), 'fixture_table')
  await page.locator('#schema-column').fill('pending_column')
  const beforeDiscard = posts
  page.once('dialog', (dialog) => dialog.dismiss())
  await button('Disconnect').click()
  assert.equal(await page.locator('#schema-column').inputValue(), 'pending_column')
  assert.equal(posts, beforeDiscard)
  await table.click()
  await button('Edit column label', details).click()
  assert.equal(await page.locator('#schema-column').inputValue(), 'label')
  await closeTab('Edit fixture_table.label')
  await table.click()
  await button('Edit table', details).click()
  assert.equal(await page.locator('#schema-column').inputValue(), 'pending_column')
  await closeTab('Edit fixture_table')
  await button('Definition', details).click()
  await details
    .locator('#definition')
    .filter({ hasText: /CREATE TABLE .*fixture_table/ })
    .waitFor()
  await button('Lineage', details).click()
  await details
    .locator('#lineage')
    .or(details.getByText('No visible dependencies.', { exact: true }))
    .waitFor()
  await button('Preview', details).click()
  const preview = details.locator('#preview-grid')
  await cell('synthetic sample', preview).first().waitFor()
  const column = button('Sort and filter label', preview)
  const menu = details.getByRole('dialog', { name: 'Sort and filter label' })
  const condition = menu.getByRole('combobox', { name: 'Condition' })
  const value = menu.getByRole('textbox', { name: 'Value' })
  await column.press('Enter')
  assert.equal(await condition.evaluate((node) => node === document.activeElement), true)
  await condition.selectOption('empty')
  assert.equal(await value.isVisible(), false)
  await page.keyboard.press('Escape')
  assert.equal(await column.evaluate((node) => node === document.activeElement), true)
  await page.keyboard.press('Space')
  await button('Asc', menu).click()
  await preview.locator('th[aria-sort="ascending"]').waitFor()
  await column.press('Enter')
  await page.keyboard.press('Tab')
  assert.equal(await value.evaluate((node) => node === document.activeElement), true)
  await page.keyboard.type('absent-in-fixture')
  assert.equal(await button('Open SQL', details).isDisabled(), true)
  await page.keyboard.press('Enter')
  await details.getByText('No matching rows.', { exact: true }).waitFor()
  assert.equal(await column.evaluate((node) => node === document.activeElement), true)
  await column.click()
  assert.equal(await value.inputValue(), 'absent-in-fixture')
  await value.fill('synthetic')
  await button('Apply filters', menu).click()
  await cell('synthetic sample', preview).first().waitFor()
  const before = posts
  await tab('Orders').click()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  await table.click()
  await table.click()
  assert.equal(await tab('fixture_table').count(), 1)
  await details.getByText('label contains synthetic', { exact: true }).waitFor()
  await preview.locator('th[aria-sort="ascending"]').waitFor()
  await button('Open SQL', details).click()
  assert.match(await editor().innerText(), /positionCaseInsensitiveUTF8[\s\S]*ORDER BY `label`/)
  assert.equal(posts, before)
  await selectedTab().press('Delete')
  assert.equal(await tab('fixture_table').getAttribute('aria-selected'), 'true')
  await cell('synthetic sample', preview).first().waitFor()
  await button('Reset filter', details).click()
  await button('Reset filter', details).waitFor({ state: 'detached' })
  assert.equal(await button('Refresh preview', details).evaluate((node) => node === document.activeElement), true)
  assert.doesNotMatch(await details.locator('details pre').textContent(), /WHERE/)
  assert.match(await details.locator('details pre').textContent(), /ORDER BY `label` ASC/)
  await closeTab('fixture_table')
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  assert.equal(await table.getAttribute('aria-pressed'), 'false')
  await table.click()
  await button('label', details).waitFor()
  await button('Query table', details).click()
  assert.equal(await editor().innerText(), 'SELECT * FROM `default`.`fixture_table` LIMIT 100')
  await button('Run').click()
  await cell('synthetic sample').first().waitFor()
  const after = posts
  await tab('Orders').click()
  assert.equal(await page.locator('#results table').count(), 0)
  await page.goBack()
  await cell('synthetic sample').first().waitFor()
  assert.equal(posts, after, 'Revisiting a query restores its result without a replay')
}

async function previewCreate(table, column, database = 'default') {
  await button('Schema changes').click()
  await tab(`New Table (${database})`).and(selectedTab()).waitFor()
  await page.locator('#schema-pane').waitFor()
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  assert.equal(await page.locator('#schema-sql').textContent(), '')
  await page.locator('#schema-table').fill(table)
  await page.locator('#schema-column').fill(column)
  const before = posts
  await button('Preview change').click()
  await page
    .locator('#schema-sql')
    .filter({ hasText: `CREATE TABLE \`${database}\`.\`${table}\`` })
    .waitFor()
  assert.ok((await page.locator('#schema-sql').textContent()).includes(`\`${column}\` String`))
  assert.equal(await page.locator('#schema-apply').isEnabled(), true)
  assert.equal(posts, before, 'Preview must not submit DDL')
}

async function mockNext(pattern, response, ready) {
  await page.route(
    `${fixture}/**`,
    async (route) => {
      assert.match(route.request().postData(), pattern)
      await ready
      return route.fulfill({ headers: { 'Access-Control-Allow-Origin': app }, ...response })
    },
    { times: 1 }
  )
}

async function checkDatabaseSwitch() {
  const switcher = page.locator('#database-picker summary')
  const databases = page.locator('#databases')
  const choose = (name) => button(name, databases)
  await previewCreate('preview_only', 'first')
  await tab('Orders').click()
  await button('Schema changes').click()
  assert.equal(await page.locator('#schema-table').inputValue(), 'preview_only')
  assert.equal(await page.locator('#schema-column').inputValue(), 'first')
  await page.locator('#schema-column').fill('changed')
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-action').selectOption('drop-column')
  await button('Preview change').click()
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-confirm').fill('wrong.preview_only.changed')
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-confirm').fill('default.preview_only.changed')
  assert.equal(await page.locator('#schema-apply').isEnabled(), true)
  await closeTab('New Table (default)')
  await edit('SELECT currentDatabase()')

  // Listing privileges and permission to use a specific database are independent.
  const pending = Promise.withResolvers()
  await mockNext(/FROM system\.databases/, { status: 403, body: 'Listing denied' }, pending.promise)
  await switcher.click()
  await page.locator('#databases[aria-busy=true], #databases [aria-busy=true]').first().waitFor()
  assert.equal(await databases.getByText('No visible databases.').count(), 0)
  pending.resolve()
  await databases.filter({ hasText: /unavailable/i }).waitFor()
  assert.equal(await button('Run').isEnabled(), true)

  const data = Array.from({ length: 499 }, (_, i) => [`db_${i}`])
  data.push(['default'])
  await mockNext(/FROM system\.databases/, {
    status: 200,
    json: { meta: [{ name: 'name', type: 'String' }], data, rows: 500 },
  })
  await button('Retry', databases).click()
  await choose('db_498').scrollIntoViewIfNeeded()
  assert.equal(await choose('default').isDisabled(), true)
  assert.equal(await databases.evaluate((node) => node.scrollHeight > node.clientHeight), true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const before = posts
  const filter = databases.getByLabel('Filter databases')
  await filter.fill('db_498')
  await choose('db_498').waitFor()
  await choose('db_497').waitFor({ state: 'hidden' })
  await filter.fill('no-such-database')
  await choose('db_498').waitFor({ state: 'hidden' })
  await filter.fill('')
  await choose('db_497').waitFor()
  assert.equal(posts, before, 'Filtering an existing database list must stay local')
  await switcher.click()

  await switcher.click()
  await choose('system').waitFor()
  await mockNext(/FROM system\.tables/, { status: 403, body: 'Database access denied' })
  await choose('system').click()
  await page
    .locator('#catalog-note')
    .filter({ hasText: /Still using default/ })
    .waitFor()
  assert.equal(await page.locator('#database').inputValue(), 'default')
  assert.equal(await tab('fixture_table').count(), 1)
  assert.equal(await button('fixture_table', page.locator('#tables')).isVisible(), true)

  await switcher.click()
  await waitForCatalog(() => choose('system').click())
  await switcher.filter({ hasText: /system/ }).waitFor()
  assert.equal(await page.locator('#database').inputValue(), 'system')
  assert.equal(await editor().innerText(), 'SELECT currentDatabase()')
  assert.equal(await page.locator('#table-details').isHidden(), true)
  assert.equal(await tab('fixture_table').count(), 0)
  assert.equal(await page.locator('#results table').count(), 0)
  assert.equal(await page.locator('#tools').isHidden(), true)
  await button('columns', page.locator('#tables')).waitFor()
  await button('Run').click()
  await cell('system').waitFor()
  await previewCreate('preview_only', 'first', 'system')
  await closeTab('New Table (system)')
  await switcher.click()
  await waitForCatalog(() => choose('default').click())
  await switcher.filter({ hasText: /default/ }).waitFor()
  await button('fixture_table', page.locator('#tables')).waitFor()
}

async function download(name) {
  const [file] = await Promise.all([page.waitForEvent('download'), button(name).click()])
  const content = await readFile(await file.path())
  await file.delete()
  return content
}

async function received(format) {
  await button('Export').click()
  return (await download(`Download received ${format}`)).toString()
}

async function checkTypedRows() {
  const high = '9007199254740993'
  const low = '9007199254740992'
  const first = '1.234567890123456789'
  const second = '1.234567890123456788'
  await run(
    `SELECT toUInt64(${high} - number) AS \`metric.id\`, ` +
      `toDecimal128(if(number = 0, '${first}', '${second}'), 18) AS amount, ` +
      "if(number = 0, NULL, '') AS optional, if(number = 0, 'ᴺᵁᴸᴸ', '\\\\N') AS literal FROM numbers(2) ORDER BY number"
  )
  await status(/2 rows received/)
  const before = posts
  const rows = page.locator('#results tbody tr')
  await cell('Empty string').waitFor()
  await cell('SQL NULL').waitFor()
  await cell('ᴺᵁᴸᴸ').waitFor()
  const header = button('Sort by metric.id')
  const width = (await header.boundingBox()).width
  await header.press('Shift+ArrowRight')
  assert.ok((await header.boundingBox()).width > width)
  await header.click()
  assert.equal(await rows.first().locator('td').first().textContent(), low)
  await button('Sort by amount').click()
  assert.equal(await rows.first().locator('td').first().textContent(), low)
  await cell(low).press('ArrowRight')
  await page.keyboard.press('Enter')
  const inspector = page.getByRole('dialog', { name: /amount.*Decimal/ })
  assert.equal(await inspector.locator('pre').textContent(), second)
  await page.keyboard.press('Escape')
  await page.getByLabel('Filter column').selectOption({ label: 'optional' })
  const rule = page.getByLabel('Match rule')
  await rule.selectOption({ label: 'Is empty string' })
  assert.equal(await rows.count(), 1)
  await cell(low).waitFor()
  await rule.selectOption({ label: 'Is NULL' })
  assert.equal(await rows.count(), 1)
  await cell(high).waitFor()

  // Capture the browser payload without replacing the user's clipboard contents.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.copiedPage = value
        },
      },
    })
  })
  const heading = 'metric.id\tamount\toptional\tliteral'
  const copied = `${heading}\n${high}\t${first}\t\\N\tᴺᵁᴸᴸ`
  await button('Copy page').click()
  assert.equal(await page.evaluate(() => window.copiedPage), copied)
  assert.equal(await received('TSV'), `${copied}\n${low}\t${second}\t\t\\\\N`)
  assert.equal(
    await received('CSV'),
    '"metric.id","amount","optional","literal"\r\n' +
      `"${high}","${first}",\\N,"ᴺᵁᴸᴸ"\r\n"${low}","${second}","","\\N"`
  )
  assert.deepEqual(JSON.parse(await received('JSON')).data, [
    [high, first, null, 'ᴺᵁᴸᴸ'],
    [low, second, '', '\\N'],
  ])
  const lines = (await received('JSONEachRow')).split('\n')
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [
      { 'metric.id': high, amount: first, optional: null, literal: 'ᴺᵁᴸᴸ' },
      { 'metric.id': low, amount: second, optional: '', literal: '\\N' },
    ]
  )
  assert.equal(posts, before, 'Inspecting, copying and exporting received typed values must stay local')
}

async function checkGrid() {
  const statement = 'SELECT number FROM numbers(1200)'
  await run(statement)
  await status(/1200 rows/)
  const before = posts
  const rows = page.locator('#results tbody tr')
  assert.equal(await rows.count(), 100)
  await button('Next page').click()
  assert.equal(await rows.first().innerText(), '100')
  await button('Previous page').click()
  await button('Sort by number').click()
  await button('Sort by number').click()
  assert.equal(await rows.first().innerText(), '1199')
  await page.locator('#grid-search').fill('1199')
  assert.equal(await rows.count(), 1)
  await button('JSON', page.locator('#tools')).click()
  assert.equal(JSON.parse(await page.locator('#results pre').textContent()).data.length, 1)
  assert.equal((await received('CSV')).split('\r\n').length, 1201)
  assert.equal((await received('TSV')).split('\n').length, 1201)
  assert.equal(JSON.parse(await received('JSON')).data.length, 1200)
  const lines = (await received('JSONEachRow')).split('\n')
  assert.equal(lines.length, 1200)
  assert.equal(JSON.parse(lines[0]).number, '0')
  assert.equal(posts, before, 'Grid controls and received-data exports must not rerun SQL')
  await button('History').click()
  const tabs = page.locator('#tabs [role=tab]')
  const count = await tabs.count()
  await button(statement, page.locator('#tables')).click()
  assert.equal(await tabs.count(), count + 1)
  assert.equal(await editor().innerText(), statement)
  assert.equal(posts, before, 'Restoring a history item must not rerun SQL')
  await button('Tables').click()
  await run('SELECT number FROM numbers(5001)')
  await status(/5,000.row|limit for result exceeded/i)
  assert.equal(await page.locator('#tools').isHidden(), true)
  await run('SELECT * FROM default.fixture_table WHERE 0')
  await status(/^0 rows/)
  await page.locator('#results .grid-empty').waitFor()
  const failed = 'SELECT * FROM default.nonexistent_fixture'
  await button('Settings').click()
  await page.fill('[name=max_threads]', '2')
  await button('Apply settings').click()
  const [submitted] = await Promise.all([
    page.waitForRequest((request) => request.postData() === failed),
    run(failed),
  ])
  await page.locator('#status[data-error=true]').waitFor()
  const afterFailure = posts
  const problems = page.locator('#problems')
  await button('Query ID', problems).click()
  assert.equal(
    await problems.locator('code').textContent(),
    new URL(submitted.url()).searchParams.get('query_id')
  )
  await edit('SELECT 1 AS revised')
  await button('Settings (1)').click()
  await button('Reset').click()
  await button('Apply settings').click()
  await button('View failed SQL', problems).click()
  const details = page.locator('#statement')
  assert.equal(await details.locator('pre').textContent(), failed)
  await details
    .locator('output')
    .filter({ hasText: /max_threads\s*=\s*2/ })
    .waitFor()
  await button('Close', details).click()
  assert.equal(await editor().innerText(), 'SELECT 1 AS revised')
  assert.equal(posts, afterFailure, 'Inspecting a failure must never replay or validate SQL')
  await run('SELECT 1 AS one FORMAT JSON')
  await status(/Unexpected result format/)
  assert.equal(await page.locator('#tools').isHidden(), true)
  await page.route(`${fixture}/**`, (route) => route.abort('connectionreset'), { times: 1 })
  await run('SELECT 42 AS dropped_connection')
  await problems.getByText('Execution status unknown').waitFor()
  assert.match(await problems.textContent(), /Check Logs/)
  const dropped = posts
  await button('View failed SQL', problems).click()
  assert.equal(await details.locator('pre').textContent(), 'SELECT 42 AS dropped_connection')
  await button('Close', details).click()
  assert.equal(posts, dropped)
}

async function checkUnconfirmedCancellation() {
  const sql = 'SELECT 9 AS simulated_delay'
  const response = Promise.withResolvers()
  let attempts = 0
  const simulated = async (route) => {
    const request = route.request()
    if (request.postData() === sql) {
      await response.promise
      return route.fulfill({ json: { meta: [{ name: 'simulated_delay', type: 'UInt8' }], data: [[9]], rows: 1 } })
    }
    if (request.postData()?.startsWith('KILL QUERY WHERE ')) {
      attempts++
      return route.fulfill({ status: 403, body: 'Access denied' })
    }
    return route.fallback()
  }
  await page.route(`${fixture}/**`, simulated)
  await run(sql)
  await button('Cancel query').click()
  await status(/Cancel not confirmed/)
  await button('New query tab').click()
  await selectedTab().press('Delete')
  await status(/Cancel not confirmed/)
  assert.equal(await button('Cancel query').getAttribute('aria-busy'), 'false')
  assert.equal(await button('Cancel query').isDisabled(), true)
  response.resolve()
  await cell('9').waitFor()
  assert.equal(attempts, 1)
  await page.unroute(`${fixture}/**`, simulated)
}

async function checkCancellation() {
  // Hold a sibling in flight so a single global abort controller or stale
  // progress target cannot accidentally satisfy the cancellation check.
  const sibling = 'SELECT 1729 AS sibling_draft'
  const slow = 'SELECT sleep(3)'
  const release = Promise.withResolvers()
  await button('New query tab').click()
  await selectedTab().press('F2')
  await page.locator('#tabs input').fill('Long query')
  await page.locator('#tabs input').press('Enter')
  await edit(slow)
  await tab('Sample count').click()
  const hold = async (route) => {
    if (route.request().postData() === sibling) await release.promise
    await route.fallback()
  }
  await page.route(`${fixture}/**`, hold)
  const [pending] = await Promise.all([
    page.waitForRequest((request) => request.postData() === sibling),
    run(sibling),
  ])
  const siblingId = new URL(pending.url()).searchParams.get('query_id')
  assert.ok(siblingId)
  await tab('Long query').click()
  const [running] = await Promise.all([
    page.waitForRequest((request) => request.postData() === slow),
    button('Run').click(),
  ])
  const id = new URL(running.url()).searchParams.get('query_id')
  assert.ok(id && id !== siblingId)
  await tab('Sample count').click()
  assert.equal(await button('Close Sample count').isDisabled(), true)
  assert.equal(await editor().innerText(), sibling)
  await tab('Long query').click()
  assert.equal(await button('Disconnect').isDisabled(), true)
  await page
    .locator('#progress')
    .filter({ hasText: /Running.+rows read/ })
    .waitFor({ timeout: 2300 })
  // Only allow one KILL against the observed initial ID and user. Any other
  // KILL falls through to the test's default deny rule.
  const kill =
    'KILL QUERY WHERE query_id = {target:String} AND is_initial_query = 1 AND user = {actor:String} SYNC FORMAT JSONCompactStrings'
  let kills = 0
  const allowCancel = (route) => {
    const request = route.request()
    const params = new URL(request.url()).searchParams
    if (
      !kills &&
      request.postData() === kill &&
      params.get('param_target') === id &&
      params.get('param_actor') === 'workbench'
    ) {
      kills++
      return route.continue()
    }
    return route.fallback()
  }
  await page.route(`${fixture}/**`, allowCancel)
  await button('Cancel query').click()
  await status(/ClickHouse confirmed cancellation/)
  assert.equal(kills, 1)
  await page.unroute(`${fixture}/**`, allowCancel)
  assert.equal(await button('Close Sample count').isDisabled(), true)
  release.resolve()
  await tab('Sample count').click()
  await cell('1729').waitFor()
  await page.unroute(`${fixture}/**`, hold)
  const log = page.locator('#log-view')
  for (const action of [button('Logs'), button('Refresh', log)]) {
    const [logs] = await Promise.all([
      page.waitForRequest((request) => request.postData()?.includes('FROM system.query_log')),
      action.click(),
    ])
    const params = new URL(logs.url()).searchParams
    assert.equal(params.get('param_target'), siblingId)
    assert.equal(params.get('param_actor'), 'workbench')
    assert.ok((await log.textContent()).includes(siblingId))
  }
  await button('Results').click()
  await tab('Long query').click()
  await status(/ClickHouse confirmed cancellation/)
  await closeTab('Long query')
  await cell('1729').waitFor()
}

async function checkSchema() {
  const closeSchema = () => closeTab('New Table (default)')
  const apply = () => button('Apply reviewed change').click()
  const confirmed = () =>
    page
      .locator('#schema-status')
      .filter({ hasText: /Schema change applied/ })
      .waitFor()
  await previewCreate(ddlTable, 'initial col')
  await apply()
  await page
    .locator('#schema-status')
    .filter({ hasText: /not confirmed[\s\S]+\b(READONLY|ACCESS_DENIED)\b/i })
    .waitFor()
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await closeSchema()
  await button('Disconnect').click()
  await connect('default')
  assert.equal(await editor().innerText(), 'SELECT 1729 AS sibling_draft')
  assert.equal(await page.locator('#results table').count(), 0)
  await previewCreate(ddlTable, 'initial col')
  await apply()
  await confirmed()
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-action').selectOption('add')
  await page.locator('#schema-column').fill('new col')
  await button('Preview change').click()
  await page
    .locator('#schema-sql')
    .filter({ hasText: /ALTER TABLE.+chkit_ui_ddl_fixture.+new col/ })
    .waitFor()
  await apply()
  await confirmed()
  await closeSchema()
  await run(
    `SELECT name FROM system.columns WHERE database = currentDatabase() AND table = '${ddlTable}' ORDER BY position`
  )
  await cell('new col').waitFor()
}

async function checkBinaryExport() {
  const statement = 'SELECT number FROM numbers(10)'
  await run(statement)
  await status(/10 rows/)
  for (const [format, magic] of [
    ['Parquet', 'PAR1'],
    ['Avro', 'Obj\x01'],
  ]) {
    const before = posts
    await button('Export').click()
    await page.getByText('Run again for Parquet or Avro', { exact: true }).click()
    await page.getByLabel('Server format', { exact: true }).selectOption(format)
    assert.equal(posts, before, 'Choosing a format must not execute a query')
    const [request, bytes] = await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).searchParams.get('default_format') === format),
      download('Run again and download'),
    ])
    const options = new URL(request.url()).searchParams
    assert.equal(request.postData(), statement)
    assert.equal(options.get('readonly'), '1')
    assert.equal(options.get('max_result_rows'), '5000')
    assert.equal(options.get('max_result_bytes'), '4194304')
    assert.equal(bytes.subarray(0, 4).toString(), magic)
    assert.ok(bytes.length > 20 && bytes.length <= 8 * 1024 * 1024)
  }
}

async function checkPageHide() {
  // Hold both HTTP reads open. A pagehide must abort both fibers without
  // issuing KILL or retrying SQL, then release the CodeMirror view.
  const statement = 'SELECT 42 AS pagehide_only'
  const before = posts
  await page.evaluate((statement) => {
    const fetch = window.fetch
    window.reads = []
    window.fetch = (url, init) => {
      const sql = init?.body
      if (sql !== statement && !sql?.includes('FROM system.processes')) return fetch(url, init)
      window.reads.push(init.signal)
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    }
  }, statement)
  await run(statement)
  await page.waitForFunction(() => window.reads.length === 2)
  assert.equal(await button('Run').isHidden(), true)
  assert.equal(await button('Cancel query').isEnabled(), true)
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
  await page.waitForFunction(() => window.reads.every((signal) => signal.aborted))
  await editor().waitFor({ state: 'detached' })
  assert.equal(posts, before)
  await page.reload()
  await checkDisconnected()
}

async function checkRestart() {
  const before = posts
  await stopCli()
  await startCli('0')
  assert.notEqual(origin, app)
  await page.goto(origin)
  await checkDisconnected()
  assert.equal(await page.evaluate(() => localStorage.length), 0)
  await stopCli()
  await startCli('18765')
  await page.goto(app)
  await checkDisconnected()
  assert.equal(posts, before, 'Restarting must never reconnect or execute saved SQL')
  await connect('workbench')
  await button('Open SQL Editor').waitFor()
  assert.equal(await page.locator('#tabs [role=tab]').count(), 0)
  assert.equal(await page.locator('#results table').count(), 0)
  await button('History').click()
  await page.locator('#tables').getByText('No queries run in this session.').waitFor()
}

async function checkWorkspace() {
  const title = 'Sample count'
  const statement = 'SELECT count() FROM fixture_table'
  const library = page.locator('#library')
  const entries = page.locator('#tables')
  const save = () => button('Save locally', library).click()
  const before = posts
  await button('fixture_table', entries).hover()
  await button('Organize fixture_table', entries).click()
  await library.locator('#entry-folder').fill('App/Reporting')
  await library.locator('#entry-tags').fill('source')
  await save()
  await page.fill('#search', 'folder:app tag:source')
  await button('fixture_table', entries).waitFor()
  await edit(statement)
  await page.keyboard.press('ControlOrMeta+s')
  await library.locator('#entry-name').fill(title)
  await library.locator('#entry-tags').fill('daily, QA')
  await save()
  await button('Saved').click()
  await page.fill('#search', 'tag:daily')
  await button(title, entries).waitFor()
  const storage = () => page.evaluate(() => JSON.stringify(localStorage))
  const saved = await storage()
  await edit("SELECT 'fixture-password' AS private_draft")
  assert.equal(await storage(), saved)
  await button('Save SQL').click()
  await save()
  await library
    .locator('output')
    .filter({ hasText: /Possible credentials/ })
    .waitFor()
  assert.equal(await storage(), saved, 'A refused save must leave the previous version intact')
  await button('Close', library).click()
  await edit(statement)
  assert.equal(posts, before)
  await button('Format').click()
  assert.ok((await editor().innerText()).includes('\n'))
  await editor().focus()
  await page.keyboard.press('ControlOrMeta+z')
  assert.equal(await editor().innerText(), statement)
  await button('Settings').click()
  await page.fill('[name=max_threads]', '2')
  await page.getByText('More settings', { exact: true }).click()
  await page.getByLabel('Find a setting').fill('use_skip_indexes')
  await page.locator('[name=use_skip_indexes]').selectOption('1')
  await button('Apply settings').click()
  await button('Run').click()
  await status(/1 row received/)
  await button('Validate').click()
  await status(/Syntax accepted/)
  const [request] = await Promise.all([
    page.waitForRequest((r) => r.postData()?.startsWith('EXPLAIN PLAN')),
    button('Explain').click(),
  ])
  assert.equal(new URL(request.url()).searchParams.get('max_threads'), '2')
  await page.locator('#plan li').first().waitFor()
  const planPosts = posts
  const node = page.locator('#plan li button[aria-expanded]').first()
  const raw = button('Raw plan')
  assert.equal(await node.getAttribute('aria-expanded'), 'true')
  await node.click()
  await page.locator('#plan li button[aria-expanded=false]').first().waitFor()
  assert.equal(await raw.getAttribute('aria-pressed'), 'false')
  await raw.click()
  const plan = page.locator('#plan pre').filter({ hasText: 'Node Type' })
  const expected = await plan.textContent()
  await button('Copy plan').click()
  await page.locator('#plan [role=status]').filter({ hasText: 'Plan copied.' }).waitFor()
  assert.equal(await page.evaluate(() => window.copiedPage), expected)
  await raw.click()
  assert.equal(await node.getAttribute('aria-expanded'), 'false')
  await button('Results').click()
  await status(/1 row received/)
  await button('View SQL').click()
  await page.locator('#statement pre').filter({ hasText: statement }).waitFor()
  await button('Close', page.locator('#statement')).click()
  await button('Explain').click()
  await page.locator('#plan li').first().waitFor()
  await button('Results').click()
  assert.equal(posts, planPosts)
  assert.equal(new URL(request.url()).searchParams.get('use_skip_indexes'), '1')
  await button('Settings (2)').click()
  await button('Reset').click()
  await button('Apply settings').click()
  await button('Settings').waitFor()
  await edit('SELECT 1; SELECT 2')
  await page.keyboard.press('End')
  for (let i = 0; i < 8; i++) await page.keyboard.press('Shift+ArrowLeft')
  const [selection] = await Promise.all([
    page.waitForRequest((r) => r.postData() === 'SELECT 2'),
    page.keyboard.press('ControlOrMeta+Enter'),
  ])
  assert.equal(selection.postData(), 'SELECT 2')
  await status(/1 rows? received/)
  const handle = page.locator('#editor-handle')
  const oldHeight = (await page.locator('#sql').boundingBox()).height
  await handle.press('ArrowDown')
  assert.ok((await page.locator('#sql').boundingBox()).height > oldHeight)
  await button('Project').click()
  const project = page.locator('#project-dialog')
  const file = (name, value) =>
    project.locator('input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(value) })
  await file(
    'snapshot.json',
    JSON.stringify({
      version: 1,
      definitions: [
        {
          kind: 'table',
          database: 'default',
          name: 'fixture_table',
          columns: [{ name: 'label', type: 'String' }],
        },
        { kind: 'table', database: 'default', name: 'snapshot_only', columns: [] },
      ],
    })
  )
  await button('Compare columns').click()
  await project.locator('output').filter({ hasText: '1 difference' }).waitFor()
  await project.locator('pre').filter({ hasText: 'snapshot_only' }).waitFor()
  const beforeFile = posts
  await file('preview.sql', 'SELECT 88 AS local_only')
  await button('Open in new tab').click()
  await project.waitFor({ state: 'hidden' })
  assert.equal(await editor().innerText(), 'SELECT 88 AS local_only')
  assert.equal(posts, beforeFile)
  const clean = await page.evaluate(() => {
    const raw = JSON.stringify(localStorage)
    return (
      sessionStorage.length === 0 &&
      localStorage.length === 1 &&
      !/fixture-password|local_only|snapshot_only|synthetic sample|SELECT 2|query_id/.test(raw)
    )
  })
  assert.equal(clean, true)
  assert.equal(await storage(), saved, 'Edits, query execution, snapshots and file opens must not auto-save')
  await checkPageHide()
  await checkRestart()
  const restored = posts
  await button('Saved').click()
  await button(title, entries).click()
  assert.equal(await editor().innerText(), statement)
  assert.equal(posts, restored)
  await button(title, entries).hover()
  await button(`Organize ${title}`, entries).click()
  page.once('dialog', (d) => d.accept())
  await button('Remove', library).click()
  await entries.getByText(/Use Save SQL/).waitFor()
  await button('Tables').click()
  await page.fill('#search', 'folder:app tag:source')
  await button('fixture_table', entries).waitFor()
  await page.fill('#search', '')
}

async function checkSlowCatalog() {
  const entries = page.locator('#tables')
  const refresh = button('Refresh', page.locator('#sidebar'))
  const note = page.locator('#catalog-note')
  const pending = Promise.withResolvers()
  await mockNext(/FROM system\.tables/, { status: 403, body: 'Refresh denied' }, pending.promise)
  await refresh.click()
  await page.locator('#catalog-note[aria-busy=true]').waitFor()
  await button('fixture_table', entries).waitFor()
  pending.resolve()
  await note.filter({ hasText: 'Showing previous tables' }).waitFor()
  await button('fixture_table', entries).waitFor()
  await mockNext(/FROM system\.tables/, {
    status: 200,
    json: { meta: ['name', 'engine'].map((name) => ({ name, type: 'String' })), data: [], rows: 0 },
  })
  await refresh.click()
  await entries.getByText('No visible tables in this database.').waitFor()
  await checkSupersededSuggestions(refresh)
}

async function checkSupersededSuggestions(refresh) {
  // Simulate a transport that still delivers the old catalog after cancellation.
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = (url, init) => {
      if (!init?.body.includes('FROM system.columns')) return fetch(url, init)
      window.fetch = fetch
      window.firstCatalog = init.signal
      return new Promise((resolve) => {
        window.releaseCatalog = () =>
          resolve(
            Response.json({
              meta: ['table', 'name', 'type'].map((name) => ({ name, type: 'String' })),
              data: [['fixture_table', 'label_stale', 'UInt64']],
              rows: 1,
            })
          )
      })
    }
  })
  await refresh.click()
  await page.waitForFunction(() => window.firstCatalog)
  await page.locator('#catalog-note[aria-busy=true]').waitFor()
  await waitForCatalog(() => refresh.click())
  await page.waitForFunction(() => window.firstCatalog.aborted)
  await page.locator('#catalog-note[aria-busy=true]').waitFor({ state: 'hidden' })
  await page.evaluate(() => window.releaseCatalog())
  await button('fixture_table', page.locator('#tables')).waitFor()
  const before = posts
  await edit('SELECT fixture_table.lab')
  await page.keyboard.press('Control+Space')
  const popup = page.locator('.cm-tooltip-autocomplete')
  await popup
    .locator('li')
    .filter({ hasText: /label.*String/ })
    .waitFor()
  assert.doesNotMatch(await popup.innerText(), /label_stale/)
  await page.keyboard.press('Escape')
  assert.equal(posts, before, 'Completion should use the current catalog without running SQL')
}

async function checkMobile() {
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.locator('#sidebar').waitFor({ state: 'hidden' })
  assert.equal(await button('Explorer').getAttribute('aria-expanded'), 'false')
  await run("SELECT number, repeat('x', 500) AS long_text FROM numbers(120)")
  await status(/120 rows received/)
  const wrapped = await page.locator('#sql .cm-line').evaluate((line) => {
    const scroller = line.closest('.cm-scroller')
    return (
      line.clientHeight > parseFloat(getComputedStyle(line).lineHeight) &&
      scroller.scrollWidth <= scroller.clientWidth
    )
  })
  assert.ok(wrapped, 'Long mobile SQL must wrap within the editor')
  const before = posts
  await button('Next page').click()
  await cell('100').waitFor()
  await page.getByLabel('Filter column').selectOption({ label: 'number' })
  await page.getByLabel('Match rule').selectOption({ label: 'Equals' })
  await page.getByLabel('Filter received rows').fill('119')
  await cell('119').waitFor()
  await cell('119').press('Enter')
  await page.getByRole('dialog', { name: /number.*UInt64/ }).waitFor()
  await page.keyboard.press('Escape')
  await button('Export').click()
  const dialog = page.getByRole('dialog', { name: 'Export results' })
  await button('Close', dialog).click()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.equal(posts, before, 'Navigating mobile results and closing export must stay local')
  const target = await button('Run').boundingBox()
  await button('Explorer').click()
  assert.equal(await page.locator('main').evaluate((main) => main.inert), true)
  await page.mouse.click(target.x + target.width - 6, target.y + target.height / 2)
  await page.locator('#sidebar').waitFor({ state: 'hidden' })
  assert.equal(posts, before, 'The mobile drawer must block clicks on the covered Run button')
  await button('Explorer').click()
  await page.keyboard.press('Escape')
  assert.equal(await button('Explorer').evaluate((toggle) => toggle === document.activeElement), true)
  await button('Explorer').click()
  await button('fixture_table', page.locator('#tables')).click()
  await button('label', page.locator('#table-details')).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await tab('Sample count').click()
  assert.equal(await page.getByLabel('Filter received rows').inputValue(), '119')
  await cell('119').waitFor()
  await closeTab('fixture_table')
  assert.equal(await tab('Sample count').getAttribute('aria-selected'), 'true')
  await page.setViewportSize({ width: 1280, height: 800 })
}

async function checkInvalidConnection() {
  await button('Disconnect').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await checkDisconnected()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const pending = Promise.withResolvers()
  await mockNext(/FROM system\.tables/, { status: 200, json: {} }, pending.promise)
  await page.locator('#endpoint').fill(fixture)
  await page.locator('#user').fill('workbench')
  await page.locator('#password').fill('unused')
  await button('Connect').click()
  const connecting = page.locator('#connection button[type=submit][aria-busy=true]')
  await connecting.waitFor()
  assert.equal(await connecting.isDisabled(), true)
  assert.equal(await page.locator('#workspace').isHidden(), true)
  pending.resolve()
  await page.locator('#login-error').filter({ hasText: 'Unexpected result format' }).waitFor()
  await checkDisconnected()
  await page.locator('#password').fill('fixture-password')
  await waitForCatalog(() => button('Connect').click())
  await editor().waitFor()
  assert.equal(await page.locator('#results table').count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await button('Disconnect').click()
  await checkDisconnected()
}

async function main() {
  await startCli('18765')
  browser = await chromium.launch({ executablePath: process.env.CHKIT_WORKBENCH_CHROMIUM })
  page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  const exceptions = []
  page.on('pageerror', (error) => exceptions.push(String(error)))
  page.on('request', (request) => {
    if (request.method() === 'POST') {
      assert.equal(new URL(request.url()).origin, fixture)
      posts++
    }
  })
  // Both modes restrict traffic to the loopback UI and fixture. In full mode the
  // only schema writes permitted are CREATE and ADD on this run's unique table.
  await page.route('**/*', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin === origin && request.method() === 'GET') return route.continue()
    if (url.origin === fixture && request.method() === 'POST') {
      const sql = request.postData()?.trim() ?? ''
      if (/^(SELECT\s|SHOW CREATE |EXPLAIN (SYNTAX|PLAN) )/i.test(sql)) return route.continue()
      if (
        !readOnly &&
        (sql.startsWith(`CREATE TABLE \`default\`.\`${ddlTable}\` (`) ||
          sql.startsWith(`ALTER TABLE \`default\`.\`${ddlTable}\` ADD COLUMN `))
      )
        return route.continue()
    }
    exceptions.push('Unexpected request in the browser smoke')
    return route.abort()
  })
  await page.goto(app)
  await checkDisconnected()
  assert.equal(posts, 0)
  await connect('workbench')
  await checkDrafts()
  await checkTable()
  await checkDatabaseSwitch()
  await checkGrid()
  await checkTypedRows()
  await checkWorkspace()
  await checkSlowCatalog()
  await checkMobile()
  if (!readOnly) {
    await checkUnconfirmedCancellation()
    await checkCancellation()
    await checkSchema()
    await checkBinaryExport()
  }
  await checkInvalidConnection()
  assert.deepEqual(exceptions, [])
  console.log(
    'PASS: Chrome and ClickHouse, connection screen, themes, tab keyboard navigation and browser history, settings, plans, manual saves, clean restart, teardown, snapshot comparison, delayed catalog, typed completion, mobile, database picker, metadata, preview, lineage, drafts, history, bounded query, grid paging, exact numbers and nulls, CSV/TSV/JSON/JSONEachRow, errors without replay and schema previews' +
      (readOnly
        ? ' (read-only)'
        : ', concurrent runs, per-tab logs and cancellation, scoped schema refusal/apply and Parquet/Avro reruns')
  )
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await browser?.close()
    await stopCli()
  })
