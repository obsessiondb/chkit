const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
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
const cli = spawn(process.execPath, ['packages/cli/dist/bin/chkit.js', 'ui', '--port', '18765'])
let browser
let page
let posts = 0

const button = (name, root = page) => root.getByRole('button', { name, exact: true })
const editor = () => page.locator('#sql .cm-content')
const status = (hasText) => page.locator('#status').filter({ hasText }).waitFor()
const cell = (name, root = page.locator('#results')) => root.getByRole('cell', { name, exact: true })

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

async function connect(user) {
  await page.locator('#endpoint').fill(fixture)
  await page.locator('#database').fill('default')
  await page.locator('#user').fill(user)
  if (user === 'workbench') await page.locator('#password').fill('fixture-password')
  await waitForCatalog(() => button('Connect').click())
  await page
    .locator('#target')
    .filter({ hasText: new RegExp(`^Connected as ${user}.*database default$`) })
    .waitFor()
  assert.equal(await page.locator('#password').inputValue(), '')
  await button('Tables').click()
  await button('fixture_table', page.locator('#tables')).waitFor()
}

async function checkDrafts() {
  await edit('SELECT 9 AS first_draft')
  await button('New query tab').click()
  assert.equal((await editor().innerText()).trim(), '')
  await edit('SELECT 8 AS second_draft')
  await button('Query 1').click()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  await button('Query 2').click()
  assert.equal(await editor().innerText(), 'SELECT 8 AS second_draft')
  await button('Close current tab').click()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
}

async function checkTable() {
  const details = page.locator('#table-details')
  const browse = () => button('fixture_table', page.locator('#tables')).click()
  await browse()
  await button('label', details).waitFor()
  await cell('String', details).first().waitFor()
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
  await details.locator('#preview-column').selectOption('label')
  await details.locator('#preview-value').fill('absent-in-fixture')
  await details.locator('#preview-sort').selectOption('label')
  assert.equal(await button('Open SQL', details).isDisabled(), true)
  await button('Apply filters', details).click()
  await details.getByText('No matching rows.', { exact: true }).waitFor()
  await details.locator('#preview-value').fill('synthetic')
  await button('Apply filters', details).click()
  await cell('synthetic sample', preview).first().waitFor()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  const before = posts
  await button('Open SQL', details).click()
  assert.match(await editor().innerText(), /positionCaseInsensitiveUTF8[\s\S]*ORDER BY `label`/)
  assert.equal(posts, before)
  await button('Close current tab').click()
  assert.equal(await editor().innerText(), 'SELECT 9 AS first_draft')
  await browse()
  await button('Query table', details).click()
  assert.equal(await editor().innerText(), 'SELECT * FROM `default`.`fixture_table` LIMIT 100')
  await button('Run').click()
  await cell('synthetic sample').first().waitFor()
}

async function previewCreate(table, column, database = 'default') {
  await button('Schema changes').click()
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

async function mockNext(pattern, response) {
  await page.route(
    `${fixture}/**`,
    (route) => {
      assert.match(route.request().postData(), pattern)
      return route.fulfill({ headers: { 'Access-Control-Allow-Origin': app }, ...response })
    },
    { times: 1 }
  )
}

async function checkDatabaseSwitch() {
  const switcher = page.locator('#database-picker summary')
  const databases = page.locator('#databases')
  const choose = (name) => button(name, databases)
  const closeSchema = () => button('Close', page.locator('#schema-dialog')).click()
  await previewCreate('preview_only', 'first')
  await page.locator('#schema-column').fill('changed')
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-action').selectOption('drop-column')
  await button('Preview change').click()
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-confirm').fill('wrong.preview_only.changed')
  assert.equal(await page.locator('#schema-apply').isDisabled(), true)
  await page.locator('#schema-confirm').fill('default.preview_only.changed')
  assert.equal(await page.locator('#schema-apply').isEnabled(), true)
  await closeSchema()
  await edit('SELECT currentDatabase()')

  // Listing privileges and permission to use a specific database are independent.
  await mockNext(/FROM system\.databases/, { status: 403, body: 'Listing denied' })
  await switcher.click()
  await databases.filter({ hasText: /unavailable/i }).waitFor()
  assert.equal(await button('Run').isEnabled(), true)
  await switcher.click()

  const data = Array.from({ length: 499 }, (_, i) => [`db_${i}`])
  data.push(['default'])
  await mockNext(/FROM system\.databases/, { status: 200, json: { meta: [{ name: 'name' }], data, rows: 500 } })
  await switcher.click()
  await choose('db_498').scrollIntoViewIfNeeded()
  assert.equal(await choose('default').isDisabled(), true)
  assert.equal(await databases.evaluate((node) => node.scrollHeight > node.clientHeight), true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await switcher.click()

  await switcher.click()
  await choose('system').waitFor()
  await mockNext(/FROM system\.tables/, { status: 403, body: 'Database access denied' })
  await choose('system').click()
  await status(/Still using default/)
  assert.equal(await page.locator('#database').inputValue(), 'default')
  assert.equal(await button('fixture_table', page.locator('#tables')).isVisible(), true)

  await switcher.click()
  await waitForCatalog(() => choose('system').click())
  await page
    .locator('#target')
    .filter({ hasText: /database system$/ })
    .waitFor()
  assert.equal(await page.locator('#database').inputValue(), 'system')
  assert.equal(await editor().innerText(), 'SELECT currentDatabase()')
  assert.equal(await page.locator('#table-details').isHidden(), true)
  assert.equal(await page.locator('#results table').count(), 0)
  assert.equal(await page.locator('#tools').isHidden(), true)
  await button('columns', page.locator('#tables')).waitFor()
  await button('Run').click()
  await cell('system').waitFor()
  await previewCreate('preview_only', 'first', 'system')
  await closeSchema()
  await switcher.click()
  await waitForCatalog(() => choose('default').click())
  await page
    .locator('#target')
    .filter({ hasText: /database default$/ })
    .waitFor()
  await button('fixture_table', page.locator('#tables')).waitFor()
}

async function download(name) {
  const [file] = await Promise.all([page.waitForEvent('download'), button(name).click()])
  const content = await readFile(await file.path())
  await file.delete()
  return content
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
  const get = async (format) => {
    await button('Export').click()
    return (await download(`Download received ${format}`)).toString()
  }
  assert.equal((await get('CSV')).split('\r\n').length, 1201)
  assert.equal((await get('TSV')).split('\n').length, 1201)
  assert.equal(JSON.parse(await get('JSON')).data.length, 1200)
  const lines = (await get('JSONEachRow')).split('\n')
  assert.equal(lines.length, 1200)
  assert.equal(JSON.parse(lines[0]).number, '0')
  assert.equal(posts, before, 'Grid controls and received-data exports must not rerun SQL')
  await button('History').click()
  const tabs = page.locator('#tabs button')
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
  await run('SELECT * FROM default.nonexistent_fixture')
  await page.locator('#status[data-error=true]').waitFor()
  await run('SELECT 1 AS one FORMAT JSON')
  await status(/Unexpected result format/)
  assert.equal(await page.locator('#tools').isHidden(), true)
}

async function checkCancellationAndSchema() {
  await run('SELECT sleep(3)')
  await page
    .locator('#progress')
    .filter({ hasText: /Running.+rows read/ })
    .waitFor({ timeout: 2300 })
  await button('Cancel query').click()
  await status(/ClickHouse confirmed cancellation/)
  const closeSchema = () => button('Close', page.locator('#schema-dialog')).click()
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
  assert.equal(await button('Run').isDisabled(), true)
  assert.equal(await button('Schema changes').isDisabled(), true)
  await connect('default')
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

async function checkWorkspace() {
  const title = 'Sample count'
  const statement = 'SELECT count() FROM fixture_table'
  const library = page.locator('#library')
  const entries = page.locator('#tables')
  const save = () => button('Save locally', library).click()
  const before = posts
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
  await button('Raw plan').click()
  await page.locator('#plan pre').filter({ hasText: 'Node Type' }).waitFor()
  const planPosts = posts
  await button('Back to results').click()
  await status(/1 row received/)
  await button('View SQL').click()
  await page.locator('#statement pre').filter({ hasText: statement }).waitFor()
  await button('Close', page.locator('#statement')).click()
  await button('View plan').click()
  await page.locator('#plan li').first().waitFor()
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
  await button('Monitor').click()
  const monitor = page.locator('#monitor-dialog')
  await button('Database', monitor).click()
  await monitor.locator('table').waitFor()
  await button('CHKit journal', monitor).click()
  await monitor
    .locator('[role=status]')
    .filter({ hasText: /unavailable/ })
    .waitFor()
  await button('Close', monitor).click()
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
  await page.reload()
  await button('Connect').waitFor()
  assert.equal(await page.locator('#password').inputValue(), '')
  assert.equal(await editor().innerText(), 'SELECT 1 AS ready')
  assert.equal(await button('Run').isDisabled(), true)
  assert.equal(await page.locator('#results table').count(), 0)
  await button('History').click()
  await entries.getByText('No queries run in this session.').waitFor()
  await button('Saved').click()
  await button(title, entries).click()
  assert.equal(await editor().innerText(), statement)
  assert.equal(posts, beforeFile)
  await button(`Organize ${title}`, entries).click()
  page.once('dialog', (d) => d.accept())
  await button('Remove', library).click()
  await entries.getByText(/Use Save SQL/).waitFor()
  await connect('workbench')
  await page.fill('#search', 'folder:app tag:source')
  await button('fixture_table', entries).waitFor()
  await page.fill('#search', '')
}

async function checkSlowCatalog() {
  const entries = page.locator('#tables')
  const refresh = button('Refresh', page.locator('#sidebar'))
  const note = page.locator('#catalog-note')
  let respond
  const ready = new Promise((resolve) => {
    respond = resolve
  })
  await page.route(
    `${fixture}/**`,
    async (route) => {
      assert.match(route.request().postData(), /FROM system\.tables/)
      await ready
      return route.fulfill({
        status: 403,
        body: 'Refresh denied',
        headers: { 'Access-Control-Allow-Origin': app },
      })
    },
    { times: 1 }
  )
  await refresh.click()
  await page.locator('#catalog-note[aria-busy=true]').waitFor()
  await button('fixture_table', entries).waitFor()
  respond()
  await note.filter({ hasText: 'Showing previous tables' }).waitFor()
  await button('fixture_table', entries).waitFor()
  await mockNext(/FROM system\.tables/, { status: 200, json: { meta: [{ name: 'name' }], data: [], rows: 0 } })
  await refresh.click()
  await entries.getByText('No visible tables in this database.').waitFor()
  await waitForCatalog(() => refresh.click())
  await button('fixture_table', entries).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await button('Explorer').click()
  assert.equal(await page.locator('#sidebar').isHidden(), true)
  await button('Explorer').click()
  await page.setViewportSize({ width: 1280, height: 800 })
}

async function checkInvalidConnection() {
  await button('Disconnect').click()
  await mockNext(/FROM system\.tables/, { status: 200, json: {} })
  await page.locator('#endpoint').fill(fixture)
  await page.locator('#user').fill('workbench')
  await page.locator('#password').fill('unused')
  await button('Connect').click()
  await page.locator('#login-error').filter({ hasText: 'Unexpected result format' }).waitFor()
  assert.equal(await page.locator('#password').inputValue(), '')
  assert.equal(await button('Run').isDisabled(), true)
  assert.equal(await button('Schema changes').isDisabled(), true)
}

async function main() {
  await new Promise((ok, bad) => {
    cli.stdout.once('data', ok)
    cli.once('exit', (code) => bad(Error(`CLI exit ${code}`)))
    cli.stderr.on('data', (bytes) => console.error(bytes.toString()))
  })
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
    const { origin } = new URL(request.url())
    if (origin === app && request.method() === 'GET') return route.continue()
    if (origin === fixture && request.method() === 'POST') {
      const sql = request.postData()?.trim() ?? ''
      if (/^(SELECT\s|SHOW CREATE |EXPLAIN (SYNTAX|PLAN) )/i.test(sql)) return route.continue()
      if (
        !readOnly &&
        (sql.startsWith('KILL QUERY WHERE ') ||
          sql.startsWith(`CREATE TABLE \`default\`.\`${ddlTable}\` (`) ||
          sql.startsWith(`ALTER TABLE \`default\`.\`${ddlTable}\` ADD COLUMN `))
      )
        return route.continue()
    }
    exceptions.push('Unexpected request in the browser smoke')
    return route.abort()
  })
  await page.goto(app)
  await checkDrafts()
  await connect('workbench')
  await checkTable()
  await checkDatabaseSwitch()
  await checkGrid()
  await checkWorkspace()
  await checkSlowCatalog()
  if (!readOnly) {
    await checkCancellationAndSchema()
    await checkBinaryExport()
  }
  await checkInvalidConnection()
  assert.deepEqual(exceptions, [])
  console.log(
    'PASS: Chrome and ClickHouse, settings, plans, saved queries, snapshot comparison, delayed catalog, mobile, database switching, metadata, preview, lineage, drafts, history, bounded query, grid paging, CSV/TSV/JSON/JSONEachRow, errors and schema previews' +
      (readOnly ? ' (read-only)' : ', progress, cancellation, scoped schema refusal/apply and Parquet/Avro reruns')
  )
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await browser?.close()
    cli.kill()
  })
