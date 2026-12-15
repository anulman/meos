// SPDX-License-Identifier: Apache-2.0
// Serve only the built bundle and invented, in-memory data on loopback.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { chromium } from 'playwright'

const now = '2026-12-15T12:00:00Z'
const user = { id: '00000000-0000-4000-8000-000000000001' }
const preferences = { value: { timezone: 'UTC', weekStartsOn: 1, weather: { enabled: false, source: 'latest', units: 'celsius' } }, revision: 1, createdAt: now, updatedAt: now }
const revisions = { tasks: 0, projects: 0, routines: 0, occurrences: 0, outcomes: 0, periodNotes: 0, preferences: 1 }
const row = (id, fields) => ({ id, fields, revision: 1 })
const menu = row('recMenu', { Name: 'Initial meal', Date: '2026-12-18', 'Component Recipes': ['recRecipe'] })
const recipe = row('recRecipe', { Name: 'Fixture recipe', 'Ingredient Uses': ['recUse'] })
const use = row('recUse', { Ingredient: ['recInventory'], Recipes: ['recRecipe'], Quantity: 2, Unit: 'cups', 'Scale Factor': 1, 'Next Used': '2026-12-18' })
const ingredient = row('recInventory', { Name: 'Initial ingredient', Supplier: ['Initial shop'] })
const tables = [['tblMenu', 'Menu'], ['tblRecipes', 'Recipes'], ['tblUses', 'Ingredient Uses'], ['tblInventory', 'Inventory']]
  .map(([id, name]) => ({ id, name, fields: [{ id: 'fldName', name: 'Name', type: 'singleLineText' }], views: [{ id: 'viewGrid', name: 'Grid view' }] }))
const inventory = [ingredient]
const rows = new Map([['tblMenu', [menu]], ['tblRecipes', [recipe]], ['tblUses', [use]], ['tblInventory', inventory]])
const counts = new Map()
let documents = 0
let writes = 0
const requests = path => counts.get(path) ?? 0
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    const send = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') { writes++; return send({}, 405) }
      if (!req.headers.cookie?.includes('fixture_session=allowed')) return send({}, 401)
      const key = url.pathname + (url.searchParams.has('view') ? '?view' : '')
      counts.set(key, requests(key) + 1)
      if (url.pathname === '/api/meals/workflow') return send({
        menu: [menu], recipes: [recipe], uses: [use], inventory,
        tables: { menu: 'tblMenu', recipes: 'tblRecipes', uses: 'tblUses', inventory: 'tblInventory' },
      })
      if (url.pathname === '/api/meals/catalog') return send({ tables })
      if (url.pathname === '/api/meals/rows') {
        const result = rows.get(url.searchParams.get('table'))
        return send({ rows: result, total: result.length })
      }
      if (url.pathname.endsWith('/bootstrap')) return send({ user, csrf: 'synthetic', preferences, revisions })
      if (url.pathname.endsWith('/session')) return send({ user, csrf: 'synthetic' })
      if (url.pathname.endsWith('/preferences')) return send(preferences)
      if (url.pathname.endsWith('/changes')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': ready\n\n')
        return
      }
      return send({ items: [] })
    }
    if (url.pathname === '/config.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end('window.MEOS_CONFIG={demo:false,timezone:"UTC"}')
    const file = /^\/assets\/[\w.-]+$/.test(url.pathname) ? url.pathname : '/_shell.html'
    if (req.headers['sec-fetch-dest'] === 'document') documents++
    const content = await readFile('dist/client' + file)
    res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }).end(content)
  } catch (error) { res.writeHead(500).end(String(error)) }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser', headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext({ timezoneId: 'UTC', serviceWorkers: 'block' })
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.addCookies([{ name: 'fixture_session', value: 'allowed', url: base, httpOnly: true }])
  const page = await context.newPage()
  page.setDefaultTimeout(8_000)
  // Drive the lifecycle signals deterministically, including the BFCache pageshow flag.
  await page.addInitScript(() => {
    window.testVisibility = 'visible'
    Object.defineProperty(document, 'visibilityState', { get: () => window.testVisibility })
  })
  await page.clock.install({ time: new Date(now) })
  await page.goto(base + '/meals')
  const workflow = () => requests('/api/meals/workflow')
  const find = text => page.getByText(text, { exact: true }).first()
  const nav = name => page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name, exact: true })
  const sql = async () => {
    await page.getByRole('button', { name: 'MeOS', exact: true }).click()
    await page.getByRole('navigation', { name: 'MeOS options' }).getByRole('link', { name: 'Browse meal tables' }).click()
  }
  await find('Initial meal').waitFor()
  await page.getByRole('button', { name: 'Add meal', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const draft = dialog.getByLabel('Name', { exact: true })
  await draft.fill('Unsaved draft')
  await page.evaluate(() => {
    window.testVisibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const asleep = workflow()
  menu.fields.Name = 'After resume'
  menu.revision++
  await page.clock.fastForward(120_000)
  assert.equal(workflow(), asleep, 'no Meals polling while hidden')
  await page.evaluate(() => {
    window.testVisibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  await page.waitForFunction(() => document.body.textContent.includes('After resume'))
  assert.equal(await draft.inputValue(), 'Unsaved draft')
  assert.equal(workflow(), asleep + 1, 'one read for the wake event burst')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()

  await nav('Inventory').click()
  await find('Initial ingredient').waitFor()
  const beforePoll = workflow()
  ingredient.fields.Name = 'Polled ingredient'
  ingredient.revision++
  await page.clock.fastForward(31_000)
  await find('Polled ingredient').waitFor()
  assert.equal(workflow(), beforePoll + 1, 'a visible tick issues one workflow read')

  await nav('Shop').click()
  await find('Initial shop').waitFor()
  await page.clock.fastForward(2_000)
  ingredient.fields.Supplier = ['Reconnected shop']
  ingredient.revision++
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await find('Reconnected shop').waitFor()

  await sql()
  await find('After resume').waitFor()
  const view = page.getByLabel(/^View/)
  await Promise.all([
    page.waitForResponse(response => response.url().includes('view=viewGrid')),
    view.selectOption({ label: 'Grid view' }),
  ])
  await find('After resume').waitFor()
  const beforeInactive = requests('/api/meals/rows?view')
  await view.selectOption({ label: 'All records' })
  await page.clock.fastForward(2_000)
  menu.fields.Name = 'Restored SQL record'
  menu.revision++
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await find('Restored SQL record').waitFor()
  assert.equal(requests('/api/meals/rows?view'), beforeInactive, 'inactive SQL views are not fetched on wake')
  await view.selectOption({ label: 'Grid view' })
  await find('Restored SQL record').waitFor()
  assert.equal(requests('/api/meals/rows?view'), beforeInactive + 1, 'cached SQL view refetches on selection')
  assert.equal(documents, 1, 'all refreshes and route changes preserve the document')
  assert.equal(writes, 0, 'refresh and unsaved draft do not write data')
  console.log('Meals refresh browser checks passed: hidden/resume, event deduplication, polling, reconnect, active and inactive SQL, retained draft, no reload.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
