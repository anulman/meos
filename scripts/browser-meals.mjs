// SPDX-License-Identifier: Apache-2.0
// Uses only fabricated records and an ephemeral local HTTP server.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {createCurrentCityRoutes} from '../backend/current-city-routes.mjs'
import {createNodeWebHandler} from '../backend/node-web-server.mjs'
import { chromium } from 'playwright'

async function assertCardGaps(page, selector) {
  const gaps = await page.locator(selector).evaluateAll((rows, selector) => rows.flatMap(row =>
    row.previousElementSibling?.matches(selector)
      ? [row.getBoundingClientRect().top - row.previousElementSibling.getBoundingClientRect().bottom]
      : []), selector)
  assert.ok(gaps.length > 0, 'the fixture must exercise consecutive cards')
  assert.ok(gaps.every(gap => Math.abs(gap - 12) < .5), `Expected 12px between cards; got ${gaps}`)
}

const viewNames = {
  Menu: ['Relevant', 'Calendar', 'Upcoming', 'Grid view'],
  Recipes: ['Grid view', 'TO BUY', 'Never Cooked', 'Popular'],
  'Ingredient Uses': ['Grid view', 'Data Entry', 'SHOPPING LIST', 'PREP LIST'],
  Inventory: ['Shopping List by Supplier', 'Shopping List by Date', 'Grid view', 'Planned Inventory'],
}
const tables = Object.entries({
  Menu: { Name: 'singleLineText', Date: 'date', 'Component Recipes': 'multipleRecordLinks', 'Servings Required': 'number', 'Yield Leftovers?': 'checkbox' },
  Recipes: { Name: 'singleLineText', 'Yield (servings)': 'number', 'Ingredient Uses': 'multipleRecordLinks', Source: 'url' },
  'Ingredient Uses': { Name: 'singleLineText', Quantity: 'number', 'Max Range': 'number', Unit: 'singleSelect', Ingredient: 'multipleRecordLinks', Preparation: 'singleLineText' },
  Inventory: { Name: 'singleLineText', 'Amounts Required': 'rollup', Supplier: 'multipleSelects', 'Next Used': 'rollup', 'In Inventory?': 'checkbox' },
}).map(([name, fields], i) => ({
  id: 'tbl' + i, name,
  fields: Object.entries(fields).map(([name, type], i) => ({ id: 'fld' + i, name, type })),
  views: viewNames[name].map((name, j) => ({ id: `viw${i}-${j}`, name })),
}))
const row = (id, fields) => ({ id, fields, revision: 1 })
const recipeSource = 'https://www.example.com/recipe?servings=2#steps'
const otherRecipeLinks = [
  ['Baked rice', 'https://recipes.example.com/rice', 'recipes.example.com'],
  ['Herb salad', 'https://food.www.example.com/salad', 'food.www.example.com'],
  ['Roast pears', 'https://www.www.example.com/pears', 'www.example.com'],
]
const records = [
  [
    row('rec001', { Name: 'Tuesday dinner', Date: '2027-01-02', 'Component Recipes': ['recRecipe'], 'Servings Required': 10, 'Yield Leftovers?': true }),
    row('rec002', { Name: 'Monday dinner', Date: '2026-12-31', 'Servings Required': 2, 'Component Recipes': otherRecipeLinks.map((_, i) => 'recOther' + i) }),
    row('rec003', { Name: 'Year-end lunch', Date: '2026-01-01', 'Servings Required': 0, 'Yield Leftovers?': false }),
    ...Array.from({ length: 100 }, (_, i) => row('recExtra' + i, { Name: 'Fixture meal ' + i })),
  ],
  [row('recRecipe', { Name: 'Carrot skillet', 'Yield (servings)': 2, 'Ingredient Uses': ['recUse'], Source: recipeSource })],
  [row('recUse', { Name: 'Synthetic ingredient use', Quantity: 1.5, 'Max Range': 2, Unit: 'cups', Ingredient: ['recCarrots'], Preparation: 'Thinly sliced' })],
  [row('recCarrots', { Name: 'Carrots', 'Amounts Required': ['1.5 cups'], Supplier: ['Fiesta', 'Karma', 'A lower-priority market'], 'Next Used': '2027-01-02' }),
   row('recRice', { Name: 'Pantry rice', 'In Inventory?': true })],
]
const activeMenu = [records[0][0], records[0][1],
  row('recBought', { Name: 'Bought soup', Status: 'Purchased', Date: '2027-01-03' }),
  row('recEaten', { Name: 'Already eaten', Status: 'Eaten', Date: '2026-12-22', 'Yield Leftovers?': true }),
  row('recDropped', { Name: 'Previously cancelled', Status: 'cancelled / dropped', Date: '2026-12-22', 'Yield Leftovers?': true })]
const activeRecipes = [...records[1],
  ...otherRecipeLinks.map(([Name, Source], i) => row('recOther' + i, { Name, Source })), row('recSauce', { Name: 'Lemon sauce', Source: 'javascript:alert(1)' })]
const activeUses = [
  { ...records[2][0], fields: { ...records[2][0].fields, "What's Needed": '3 - 4 cups Carrots', 'Scale Factor': 2, 'Next Used': '2027-01-02', Recipes: ['recRecipe'] } },
  row('recGreensUse', { Ingredient: ['recGreens'], Quantity: 2, Unit: 'bunch', 'Scale Factor': 1, 'Next Used': '2027-01-02', Recipes: ['recRecipe'] }),
  row('recSpiceUse', { Ingredient: ['recSpice'], 'Next Used': '2027-01-02', Quantity: 2, Unit: 'tsp', 'Scale Factor': 1 }),
  row('recAppleUse', { Ingredient: ['recApple'], 'Next Used': '2027-01-02' }),
  row('recPearUse', { Ingredient: ['recPear'], 'Next Used': '2027-01-02' }),
  row('recSaltUse', { Ingredient: ['recSalt'], Quantity: 1, Unit: 'pinch', 'Scale Factor': 1, 'Next Used': '2026-12-31' }),
]
const activeInventory = [...records[3],
  row('recGreens', { Name: 'Very long bunch of winter greens with an unusually descriptive ingredient name', Supplier: ['Karma'], 'In Inventory?': true }),
  row('recSpice', { Name: 'Sichuan pepper', Supplier: ["Carlos' House of Spice"], 'In Inventory?': true }),
  row('recApple', { Name: 'Apple', Supplier: ['Alpha farm'], 'In Inventory?': true }),
  row('recPear', { Name: 'Pear', Supplier: ['Omega orchard'], 'In Inventory?': true }),
  row('recSalt', { Name: 'Salt', Supplier: ['Zeta store'] }),
]
const requests = []
const receipts = new Map()
const writes = []
let writeFailure
const output = process.env.MEALS_SCREENSHOTS
const screenshot = async (page, name) => {
  if (!output) return
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: output + '/' + name + '.png' })
}
let failRows = false
let denyMeals = false
const date = '2026-12-15T00:00:00Z'
const user = { id: '00000000-0000-4000-8000-000000000001' }
const preferences = { value: { timezone: 'UTC', weekStartsOn: 1, weather: { enabled: false, source: 'latest', units: 'celsius' } }, revision: 1, createdAt: date, updatedAt: date }
const revisions = { tasks: 0, projects: 0, routines: 0, occurrences: 0, outcomes: 0, periodNotes: 0, preferences: 1 }
const cityDir = await mkdtemp(join(tmpdir(), 'meos-current-city-'))
const feedFile = join(cityDir, 'feed.json')
const cityOrigin = 'https://meos.example'
const cityRoute = createCurrentCityRoutes({
  origin: cityOrigin, ownerId: user.id, stateDirectory: cityDir, feedFile,
  upstream: request => Response.json(request.headers.get('cookie')?.includes('fixture_session=allowed') ? {user, csrf: 'synthetic'} : {}, {status: request.headers.get('cookie')?.includes('fixture_session=allowed') ? 200 : 401}),
})
const cityHandler = createNodeWebHandler({
  origin: cityOrigin, root: 'dist/client', upstream: () => { throw Error('Unexpected proxy request') },
  accessOwner: {check: () => undefined, session: () => undefined}, currentCityRoutes: cityRoute,
})
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    const send = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
    const authenticated = req.headers.cookie?.includes('fixture_session=allowed')
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname.startsWith('/api/meals/')) requests.push({ url, method: req.method, authenticated })
      if (url.pathname === '/api/meos/v1/current-city') {
        // Emulate ingress preserving the public origin; leave body and response handling to the production adapter.
        if (req.headers.origin === 'http://' + req.headers.host) req.headers.origin = cityOrigin
        req.headers.host = new URL(cityOrigin).host
        await cityHandler(req, res)
        return
      }
      if (!authenticated) return send({}, 401)
      if (url.pathname === '/api/meals/workflow') return denyMeals ? send({}, 401) : send({
        menu: activeMenu.filter(row => !['Eaten', 'Dropped', 'cancelled / dropped'].includes(row.fields.Status)),
        recipes: activeRecipes, uses: activeUses, inventory: activeInventory,
        leftoverSources: activeMenu.filter(row => row.fields['Yield Leftovers?'] && row.fields.Status !== 'cancelled / dropped'),
        tables: { menu: 'tbl0', recipes: 'tbl1', uses: 'tbl2', inventory: 'tbl3' },
      })
      if (url.pathname === '/api/meals/mutate') {
        assert.equal(req.headers['x-csrf-token'], 'synthetic')
        assert.equal(req.headers.origin, 'http://' + req.headers.host)
        const command = JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString()))
        const { op, id, fields, table, revision, idempotencyKey } = command
        assert.ok(op === 'update' || op === 'create')
        assert.ok(idempotencyKey)
        writes.push(command)
        const rows = table === 'tbl0' ? activeMenu : activeInventory
        const old = rows.find(row => row.id === id)
        if (writeFailure === 'stale') {
          writeFailure = undefined
          old.fields['Servings Required'] = 4
          old.revision++
          return send({}, 400)
        }
        if (receipts.has(idempotencyKey)) {
          const previous = receipts.get(idempotencyKey)
          assert.deepEqual(command, previous.command)
          return send(previous.result)
        }
        if (op === 'update' && old?.revision !== revision || op === 'create' && old) return send({}, 400)
        const result = { id, revision: (old?.revision ?? 0) + 1, fields: { ...old?.fields, ...fields } }
        for (const key of Object.keys(result.fields)) if (result.fields[key] == null || result.fields[key] === false) delete result.fields[key]
        if (old) rows.splice(rows.indexOf(old), 1, result)
        else rows.push(result)
        receipts.set(idempotencyKey, { command, result })
        if (writeFailure === 'unconfirmed') { writeFailure = undefined; return send({}, 503) }
        return send(result)
      }
      if (url.pathname === '/api/meals/catalog') return denyMeals ? send({}, 401) : send({ tables })
      if (url.pathname === '/api/meals/rows') {
        if (failRows) { failRows = false; return send({}, 503) }
        const rows = records[tables.findIndex(table => table.id === url.searchParams.get('table'))]
        const view = url.searchParams.get('view')
        const visible = view === 'viw3-0' ? rows.slice(0, 1) : rows
        const offset = Number(url.searchParams.get('offset'))
        return send({ rows: visible.slice(offset, offset + Number(url.searchParams.get('limit'))), total: visible.length })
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
    const content = await readFile('dist/client' + file)
    res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }).end(content)
  } catch (error) { res.writeHead(500).end(String(error)) }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser', headless: true, args: ['--no-sandbox'] })
  const anon = await browser.newPage()
  await anon.goto(base + '/meals')
  await anon.getByRole('heading', { name: 'Sign in to MeOS' }).waitFor()
  assert.equal(requests.length, 0, 'anonymous UI must not fetch meals')
  assert.equal((await fetch(base + '/api/meos/v1/current-city')).status, 401)
  const shell = await (await fetch(base + '/meals')).text()
  assert.ok(!shell.includes('Carrot skillet') && !shell.includes('Karma'), 'no records in the static shell')
  await anon.close()

  const fixture = async (viewport, hasTouch = false, legacyAbort = false) => {
    const context = await browser.newContext({ viewport, hasTouch, locale: 'en-US', timezoneId: 'America/Los_Angeles' })
    await context.addCookies([{ name: 'fixture_session', value: 'allowed', url: base, httpOnly: true }])
    if (legacyAbort) await context.addInitScript(() => { delete AbortSignal.any })
    const page = await context.newPage()
    await page.clock.setFixedTime(new Date('2026-12-15T12:00:00Z'))
    return page
  }
  {
    const sha256 = value => createHash('sha256').update(value).digest('hex')
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMISKkFAAI5ATISBsf+AAAAAElFTkSuQmCC', 'base64')
    const secondPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPYklILAANlAZbBDjQAAAAAAElFTkSuQmCC', 'base64')
    const photoPath = digest => '/assets/meal-' + digest + '.png'
    const broken = sha256('broken image fixture')
    const good = sha256(pixel)
    const second = sha256(secondPixel)
    const exactSource = 'https://EXAMPLE.com:443/caf%C3%A9?b=2&a=1#Steps'
    const sources = [exactSource, 'https://recipes.example.test/second', 'https://recipes.example.test/broken', 'https://recipes.example.test/missing', 'https://recipes.example.test/same-image']
    const photoRecipes = sources.map((Source, i) => row('recPhotoRecipe' + i, { Name: 'Photo recipe ' + i, Source: ' ' + Source + ' ' }))
    const cook = (id, Name, keys, fields = {}) => row(id, {
      Name, Date: '2026-12-16', 'Component Recipes': keys.map(key => photoRecipes[key].id), ...fields,
    })
    const photoMeals = [
      cook('recPhotoMissingSource', 'Off-list cook without a photo', [3], { Date: '2026-12-14', Status: 'Eaten', 'Yield Leftovers?': true }),
      cook('recPhotoOwn', 'Earlier leftovers with their own photo', [0], { Date: '2026-12-15', 'Leftover From': 'recPhotoMissingSource' }),
      cook('recPhotoCook', 'A photo cook', [3, 0, 1], { 'Yield Leftovers?': true }),
      cook('recPhotoBroken', 'B broken photo', [2]),
      cook('recPhotoOffList', 'Off-list cook', [2, 1], { Date: '2026-12-14', Status: 'Eaten', 'Yield Leftovers?': true }),
      cook('recPhotoCancelled', 'Cancelled photo cook', [1], { Date: '2026-12-14', Status: 'cancelled / dropped' }),
      cook('recPhotoOffFirst', 'B1 first off-list leftovers', [0], { 'Leftover From': 'recPhotoOffList' }),
      cook('recPhotoOffLater', 'B2 later off-list leftovers', [], { 'Leftover From': 'recPhotoOffList' }),
      cook('recPhotoLegacyAlias', 'B3 legacy leftovers with same image', [4], { Tags: ['leftovers'] }),
      cook('recPhotoFallback', 'C fallback photo', [2, 1]),
      cook('recPhotoRecook', 'D fresh recook', [0]),
      cook('recPhotoLegacy', 'E legacy leftovers', [0], { Tags: ['leftovers'] }),
      cook('recPhotoLinked', 'F linked leftovers', [1], { 'Leftover From': 'recPhotoCook' }),
      cook('recPhotoMissing', 'G missing photo', [3]),
    ]
    const photoIndex = Object.fromEntries(sources.slice(0, 3).map((url, i) => [sha256(url), [good, second, broken][i]]))
    photoIndex[sha256(sources[4])] = second
    activeMenu.push(...photoMeals)
    activeRecipes.push(...photoRecipes)
    try {
      for (const width of [320, 1280]) {
        const page = await fixture({ width, height: 900 })
        try {
          let indexStatus = 200
          await page.route('**/assets/meal-photos.json', route => route.fulfill({ status: indexStatus, json: photoIndex }))
          await page.route('**/assets/meal-*.png', route => {
            const path = new URL(route.request().url()).pathname
            return path === photoPath(broken) ? route.fulfill({ status: 404 })
              : route.fulfill({ contentType: 'image/png', body: path === photoPath(good) ? pixel : secondPixel })
          })
          const requests = []
          page.on('request', request => {
            const url = new URL(request.url())
            if (url.pathname.startsWith('/assets/meal-') && url.pathname.endsWith('.png')) requests.push(url)
          })
          const card = name => page.locator('.plan-rows li').filter({ has: page.getByText(name, { exact: true }) })
          await page.goto(base + '/meals')
          const first = card('A photo cook')
          const image = first.locator('img')
          await image.waitFor()
          await page.waitForFunction(path => Array.from(document.images).some(img => img.getAttribute('src') === path && img.naturalWidth > 0), photoPath(good))
          assert.equal(await image.getAttribute('src'), photoPath(good))
          const ownPhoto = card('Earlier leftovers with their own photo').locator('img')
          await ownPhoto.waitFor()
          assert.equal(await ownPhoto.getAttribute('src'), photoPath(good))
          const [imgBox, cardBox, controlBox] = await Promise.all([image.boundingBox(), first.boundingBox(), first.locator('button').last().boundingBox()])
          assert.equal(imgBox.height, 110)
          assert.ok(imgBox.width > cardBox.width - 30 && imgBox.y + imgBox.height <= controlBox.y)
          assert.equal(await first.getByRole('link').count(), 3)
          assert.equal(await card('Off-list cook').count(), 0)
          assert.equal(await card('Cancelled photo cook').count(), 0)
          const offFirst = card('B1 first off-list leftovers')
          await offFirst.scrollIntoViewIfNeeded()
          const offImage = offFirst.locator('img')
          await offImage.waitFor()
          await page.waitForFunction(({ path, id }) => {
            const img = document.querySelector(`[data-meal-detail-key="${id}"]`)?.closest('li')?.querySelector('img')
            return img?.getAttribute('src') === path && img.naturalWidth > 0
          }, { path: photoPath(second), id: 'recPhotoOffFirst' })
          assert.equal(await offFirst.getByRole('link', { name: 'Leftover from: Off-list cook' }).count(), 1)
          const fallback = card('C fallback photo').locator('img')
          await card('C fallback photo').scrollIntoViewIfNeeded()
          await fallback.waitFor()
          assert.equal(await fallback.getAttribute('src'), photoPath(second))
          const recook = card('D fresh recook').locator('img')
          await recook.waitFor()
          assert.equal(await recook.getAttribute('src'), photoPath(good))
          for (const name of ['B broken photo', 'B2 later off-list leftovers', 'B3 legacy leftovers with same image', 'E legacy leftovers', 'F linked leftovers', 'G missing photo']) {
            await card(name).scrollIntoViewIfNeeded()
            await card(name).locator('img').waitFor({ state: 'detached' })
          }
          assert.equal(await card('F linked leftovers').getByRole('link', { name: 'Leftover from: A photo cook' }).count(), 1)
          assert.equal(await page.getByText('No photo', { exact: true }).count(), 0)
          assert.ok(requests.some(url => url.pathname === photoPath(broken)))
          assert.ok(requests.every(url => url.origin === base && [good, second, broken].some(digest => url.pathname === photoPath(digest))))
          indexStatus = 404
          await Promise.all([page.waitForResponse(response => response.url() === base + '/assets/meal-photos.json' && response.status() === 404), page.reload()])
          await first.getByRole('link').first().waitFor()
          assert.equal(await first.getByRole('link').count(), 3)
          assert.equal(await page.locator('.plan-rows img').count(), 0)
        } finally {
          await page.context().close()
        }
      }
    } finally {
      activeMenu.splice(-photoMeals.length)
      activeRecipes.splice(-photoRecipes.length)
    }
    console.log('Plan photos: large crop, digest lookup, fallback, leftovers, fresh recooks and missing index')
  }
  {
    const restaurant = row('recRestaurant', { Name: 'Restaurant (Fixture Cafe)', Date: '2026-12-29' })
    const chowder = row('recChowder', { Name: 'Fish chowder', Date: '2026-12-30', 'Component Recipes': ['recRecipe'] })
    const originalWrites = writes.length
    activeMenu.push(restaurant, chowder)
    const phone = await fixture({ width: 375, height: 490 }, true)
    phone.setDefaultTimeout(8000)
    let releaseWrite, releaseRefresh
    const writeGate = new Promise(resolve => { releaseWrite = resolve })
    const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
    const panel = phone.locator('.plan-rows')
    const meal = panel.locator('li').filter({ hasText: restaurant.fields.Name })
    const completion = meal.locator('.meal-check')
    try {
      await phone.route('**/api/meals/mutate', async route => {
        await writeGate
        await route.continue()
      })
      await phone.goto(base + '/meals')
      await completion.waitFor()
      await phone.route('**/api/meals/workflow', async route => {
        await refreshGate
        await route.continue()
      }, { times: 1 })
      await meal.evaluate(el => el.scrollIntoView({ block: 'start' }))
      await phone.evaluate(() => {
        const restaurant = document.querySelector('[data-meal-detail-key=recRestaurant]')
        const chowder = document.querySelector('[data-meal-detail-key=recChowder]')
        const button = restaurant.closest('li').querySelector('.meal-check')
        button.focus({ preventScroll: true })
        const track = [restaurant.closest('li'), chowder.closest('section'), chowder.closest('li'), chowder.closest('li').querySelector('.meal-check'), document.querySelector('.floating-primary')]
        const scroll = []
        for (let el = restaurant; el; el = el.parentElement) scroll.push(el)
        const bounds = el => Array.from(['x', 'y', 'width', 'height'], key => el.getBoundingClientRect()[key])
        const snapshot = () => ({
          connected: track.map(el => el.isConnected),
          bounds: track.map(bounds),
          control: button.isConnected && bounds(button),
          opacity: getComputedStyle(track[3]).opacity,
          scroll: [window.scrollY, ...scroll.map(el => el.scrollTop)],
          groups: document.querySelectorAll('.plan-rows section').length,
        })
        window.mealFrames = { baseline: snapshot(), write: [], refresh: [], confirmed: [], phase: 'write' }
        const frame = () => {
          const probe = window.mealFrames
          if (!probe.phase) return
          probe[probe.phase].push(snapshot())
          requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      })
      const writeStarted = phone.waitForRequest('**/api/meals/mutate')
      await completion.tap()
      await writeStarted
      await phone.waitForFunction(() => window.mealFrames.write.length >= 5)
      await phone.evaluate(() => { window.mealFrames.phase = 'refresh' })
      const refreshStarted = phone.waitForRequest('**/api/meals/workflow')
      releaseWrite()
      await refreshStarted
      await phone.waitForFunction(() => window.mealFrames.refresh.length >= 10)
      await phone.evaluate(() => { window.mealFrames.phase = 'confirmed' })
      releaseRefresh()
      await meal.getByText('Eaten', { exact: true }).waitFor()
      await phone.waitForFunction(() => window.mealFrames.confirmed.length >= 5)
      const frames = await phone.evaluate(() => {
        window.mealFrames.phase = null
        return window.mealFrames
      })
      for (const phase of ['write', 'refresh', 'confirmed']) {
        const changed = frames[phase].filter(frame => JSON.stringify(frame) !== JSON.stringify(frames.baseline))
        console.log(`Restaurant ${phase}: ${changed.length}/${frames[phase].length} frames moved or changed; baseline=${JSON.stringify(frames.baseline)}; first changed=${JSON.stringify(changed[0])}`)
      }
      for (const phase of ['write', 'refresh', 'confirmed'])
        for (const frame of frames[phase]) assert.deepEqual(frame, frames.baseline, 'stable restaurant and neighboring content in ' + phase)
      const check = meal.getByRole('checkbox', { name: 'Eaten: Restaurant (Fixture Cafe)' })
      await phone.waitForFunction(() => !document.querySelector('[data-meal-detail-key=recRestaurant]').closest('li').querySelector('[aria-disabled=true]'))
      assert.equal(await check.getAttribute('aria-checked'), 'true')
      assert.equal(await check.evaluate(el => document.activeElement === el), true)
      await check.press('Space')
      await phone.waitForFunction(() => document.querySelector('[data-meal-detail-key=recRestaurant]').closest('li').querySelector('[aria-checked=false]'))
      assert.equal(await check.count(), 1)
      assert.equal(Object.hasOwn(activeMenu.find(row => row.id === restaurant.id).fields, 'Status'), false)
    } finally {
      releaseWrite()
      releaseRefresh()
      await phone.context().close()
      writes.splice(originalWrites)
      for (const record of [restaurant, chowder]) activeMenu.splice(activeMenu.findIndex(row => row.id === record.id), 1)
    }
  }
  const mainNav = page => page.getByRole('navigation', { name: 'Main navigation' })
  const menuButton = page => page.getByRole('button', { name: 'MeOS', exact: true })
  const shortcuts = page => page.getByRole('navigation', { name: 'MeOS options' })
  const selectShortcut = async (page, name) => {
    await menuButton(page).click()
    await shortcuts(page).getByRole('link', { name, exact: true }).click()
    await shortcuts(page).waitFor({state: 'hidden'})
  }
  for (const width of [320, 400, 1280]) {
    const check = await fixture({ width, height: 760 })
    check.setDefaultTimeout(8000)
    const equalSlots = () => mainNav(check).evaluate((nav, viewport) => {
      const { left, right } = nav.getBoundingClientRect()
      const slots = [...nav.children].map(node => node.getBoundingClientRect())
      return Math.abs(left) < 1 && Math.abs(right - viewport) < 1 && slots.length === 3 &&
        slots.every((slot, index) => Math.abs(slot.width - viewport / 3) < 1 &&
          Math.abs((slot.left + slot.right) / 2 - (index + .5) * viewport / 3) < 1)
    }, width)
    await check.goto(base + '/meals')
    await check.getByRole('heading', { name: 'Plan', exact: true }).waitFor()
    assert.deepEqual(await mainNav(check).getByRole('link').allTextContents(), ['Plan', 'Inventory', 'Shop'])
    assert.ok(await equalSlots(), 'Meals navigation spans the viewport with three equal slots')
    assert.match(await menuButton(check).innerText(), /MeOS\s*▾/)
    await menuButton(check).focus()
    await check.keyboard.press('Enter')
    assert.match(await menuButton(check).innerText(), /MeOS\s*▴/)
    await shortcuts(check).getByRole('link', { name: 'Calendar' }).waitFor()
    await check.keyboard.press('Tab')
    assert.ok(await shortcuts(check).getByRole('link', { name: 'Calendar' }).evaluate(link => link === document.activeElement))
    await check.keyboard.press('Escape')
    assert.equal(await menuButton(check).getAttribute('aria-expanded'), 'false')
    assert.ok(await menuButton(check).evaluate(button => button === document.activeElement))
    await selectShortcut(check, 'Calendar')
    for (const notesName of ['Day Notes', 'Week Notes']) {
      const notes = check.getByRole('button', { name: notesName, exact: true })
      await notes.waitFor()
      const [button, label, gear] = await Promise.all([
        notes.boundingBox(), check.locator('.app-date-row .day-label').boundingBox(), menuButton(check).boundingBox(),
      ])
      assert.equal(await notes.innerText(), '📝')
      const anchor = notesName === 'Day Notes' ? await check.locator('.day-title h1').boundingBox() : label
      assert.ok(button.x + button.width <= anchor.x + 1 && Math.abs(button.y + button.height / 2 - anchor.y - anchor.height / 2) < 1)
      assert.ok(Math.abs(anchor.x + anchor.width / 2 - width / 2) < 1)
      if (notesName === 'Day Notes') {
        assert.ok(label.height < 22 && button.y + button.height <= label.y + 1)
        assert.ok(await check.locator('.app-date-arrow').evaluateAll(arrows => arrows.every(a => a.getBoundingClientRect().left >= 0 && a.getBoundingClientRect().right <= innerWidth)))
      }
      assert.ok(Math.abs(label.x + label.width / 2 - width / 2) < 1, 'calendar date stays centered')
      assert.ok(gear.x > anchor.x + anchor.width && gear.y < label.y, 'MeOS sits at top right')
      assert.ok(await equalSlots(), 'Calendar reserves the third slot without duplicating Settings')
      assert.deepEqual(await mainNav(check).getByRole('link').allTextContents(), ['Today', 'Week'])
      if (notesName === 'Day Notes') {
        await check.getByRole('button', { name: 'Previous day' }).click()
        const yesterday = check.getByRole('heading', { name: 'Yesterday', exact: true })
        await yesterday.waitFor()
        assert.ok(await yesterday.evaluate(el => getComputedStyle(el).whiteSpace === 'nowrap' && el.scrollWidth <= el.clientWidth + 1), 'Yesterday fits without truncation at ' + width)
        await check.getByRole('button', { name: 'Next day' }).click()
        await check.getByRole('button', { name: 'Next day' }).click()
        const moved = await check.locator('.app-date-row .day-label').boundingBox()
        assert.ok(Math.abs(moved.x + moved.width / 2 - width / 2) < 1, 'return-to-Today control does not offset the date')
        await mainNav(check).getByRole('link', { name: 'Week' }).click()
      }
    }
    await selectShortcut(check, 'Settings')
    await check.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await menuButton(check).click()
    await shortcuts(check).getByRole('link', { name: 'Meals' }).waitFor()
    await shortcuts(check).getByRole('link', { name: 'Calendar' }).waitFor()
    await check.getByRole('heading', { name: 'Settings', exact: true }).click()
    assert.equal(await menuButton(check).getAttribute('aria-expanded'), 'false')
    await selectShortcut(check, 'Browse meal tables')
    await check.getByRole('heading', { name: 'Meal tables', exact: true }).waitFor()
    await check.context().close()
  }
  if (process.env.MEALS_NAV_ONLY === "1") {
    console.log("Meals and Calendar navigation passed at 320px and 1280px.")
  } else {
  const mobileTables = await fixture({width: 320, height: 740}, true)
  await mobileTables.goto(base + '/meals/sql')
  await mobileTables.locator('.meals-cards li').first().waitFor()
  await assertCardGaps(mobileTables, '.meals-cards > li')
  assert.deepEqual(await mobileTables.locator('.meals-cards > li').first().evaluate(card => {
    const { paddingTop, paddingBottom } = getComputedStyle(card)
    return [paddingTop, paddingBottom]
  }), ['12px', '23px'])
  await mobileTables.context().close()
  const page = await fixture({ width: 1280, height: 900 })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base + '/settings')
  await page.getByRole('link', { name: 'Browse meal tables' }).click()
  await page.getByRole('heading', { name: 'Meal tables', exact: true }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/meals/sql')
  await page.reload()
  requests.length = 0
  await page.getByRole('link', { name: 'Back to Settings' }).waitFor()
  await page.getByRole('status').filter({ hasText: '103 records' }).waitFor({ timeout: 8000 }).catch(async error => { console.error(await page.locator('body').innerText(), errors, requests.map(({ url }) => url.pathname + url.search)); throw error })
  assert.deepEqual(requests.filter(({ url }) => url.searchParams.get('table') === 'tbl0').map(({ url }) => url.searchParams.get('offset')), ['0', '100'])
  const grid = page.getByRole('table')
  const first = () => grid.locator('tbody tr').first().locator('td').first().innerText()
  await grid.getByRole('button', { name: 'Servings Required' }).click()
  assert.equal(await first(), 'Year-end lunch')
  await grid.getByRole('button', { name: 'Servings Required' }).click()
  assert.equal(await first(), 'Tuesday dinner')
  await page.getByLabel('Sort by').selectOption({ label: 'Date (ascending)' })
  assert.equal(await first(), 'Year-end lunch')
  assert.ok(await grid.getByText('Jan 1, 2026', { exact: true }).isVisible(), 'date-only value must not shift with timezone')
  const search = page.getByRole('searchbox')
  await search.fill('fixture meal 99')
  await grid.getByRole('button', { name: 'Fixture meal 99', exact: true }).waitFor()
  await search.fill('Carrot skillet')
  await page.getByRole('status').filter({ hasText: '1 of 103 record' }).waitFor()
  await grid.getByRole('button', { name: 'Carrot skillet' }).click()
  const detail = page.getByRole('dialog', { name: 'Carrot skillet' })
  await detail.getByRole('heading', { name: 'Ingredients' }).waitFor()
  assert.ok(await detail.getByText('1.5–2 cups').isVisible())
  await detail.getByRole('button', { name: 'Carrots' }).click()
  await page.getByRole('dialog', { name: 'Synthetic ingredient use' }).waitFor()
  await page.getByRole('button', { name: '← Back' }).click()
  assert.equal(await detail.getByRole('link', { name: 'Open source' }).getAttribute('href'), recipeSource)
  await page.keyboard.press('Escape')
  await detail.waitFor({ state: 'hidden' })
  const view = page.getByLabel(/^View/)
  for (const [name, names] of Object.entries(viewNames)) {
    await page.getByRole('group', { name: 'Meal tables' }).getByRole('button', { name, exact: true }).click()
    assert.deepEqual(await view.locator('option').allTextContents(), ['All records', ...names])
  }
  failRows = true
  await view.selectOption({ label: 'Shopping List by Date' })
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click()
  await page.getByRole('status').filter({ hasText: '2 records' }).waitFor()
  assert.deepEqual(errors, [])

  for (const width of [320, 375]) {
    const compact = await fixture({width, height: 740}, true)
    const menu = ['Tacos', 'Roasted vegetables with lemon', 'Soup'].map((Name, i) =>
      row('compactMeal' + i, {Name, Date: '2027-01-0' + Math.min(i + 2, 3), 'Component Recipes': ['compactRecipe' + i]}))
    const uses = [
      row('basil', {Ingredient: ['basil'], 'Next Used': '2027-01-03'}),
      row('garlic', {Ingredient: ['garlic'], Quantity: 5.25, 'Max Range': 7.25, Unit: 'clove', 'Scale Factor': 1,
        'Next Used': '2027-01-04', Recipes: ['compactRecipe0', 'compactRecipe1', 'compactRecipe2']}),
      row('garlicEarlier', {Ingredient: ['garlic'], 'Next Used': '2027-01-02', Recipes: ['compactRecipe0']}),
      row('kaleBunch', {Ingredient: ['kale'], Quantity: 1, Unit: 'bunch', 'Scale Factor': 1, 'Next Used': '2027-01-03'}),
      row('kalePounds', {Ingredient: ['kale'], Quantity: 0.375, Unit: 'pound', 'Scale Factor': 1, 'Next Used': '2027-01-03'}),
      row('long', {Ingredient: ['long'], Quantity: 3, Unit: 'cup', 'Scale Factor': 1, 'Next Used': '2027-01-03'}),
    ]
    await compact.route('**/api/meals/workflow', async route => {
      const response = await route.fetch()
      await route.fulfill({response, json: {...await response.json(), menu, uses, inventory: [
        ['basil', 'Basil'], ['garlic', 'Garlic'], ['kale', 'Kale'],
        ['long', 'Long ingredient name with enough characters to require truncation'],
      ].map(([id, Name]) => row(id, {Name, Supplier: ['Karma']}))}})
    })
    await compact.goto(base + '/meals?view=shop')
    const compactRow = name => compact.locator('.meal-list-row').filter({has: compact.getByRole('checkbox', {name})})
    const garlic = compactRow('Garlic in stock')
    const kale = compactRow('Kale in stock')
    const summary = garlic.locator('.shop-row-summary')
    await summary.waitFor()
    for (const view of ['plan', 'inventory', 'shop']) {
      await compact.goto(base + '/meals?view=' + view)
      await compact.locator('.meal-list-row').first().waitFor()
      await assertCardGaps(compact, '.meal-list-row')
      const geometry = await compact.locator('.meal-list-row').first().evaluate(card => {
        const target = card.querySelector('.meal-check, .meal-stock-check')
        const glyph = target.querySelector('span, input').getBoundingClientRect()
        const text = card.querySelector('.meal-row-name').getBoundingClientRect()
        const { width, height } = target.getBoundingClientRect()
        const { paddingTop, paddingBottom } = getComputedStyle(card)
        const edge = target.getBoundingClientRect()
        const hitsControl = target.contains(document.elementFromPoint(edge.left + 1, edge.top + height / 2))
        return { gap: text.left - glyph.right, width, height, paddingTop, paddingBottom, hitsControl }
      })
      assert.deepEqual(geometry, {
        gap: view === 'plan' ? 10 : 11, width: 44, height: 44,
        paddingTop: '6px', paddingBottom: '6px', hitsControl: true,
      }, view + ' at ' + width + 'px')
      console.log(view + ' at ' + width + 'px:', geometry)
    }
    assert.equal(await compactRow('Basil in stock').locator('.shop-row-summary').textContent(), 'Sun, Jan 3')
    assert.deepEqual(await summary.getByRole('link').allTextContents(), ['Tacos', 'Roasted vegetables with lemon', 'Soup'])
    assert.equal(await compactRow('Basil in stock').locator('.shop-row-amount').count(), 0)
    assert.equal(await garlic.locator('.shop-row-amount').textContent(), '5.25–7.25 cloves')
    assert.equal(await kale.locator('.shop-row-amount').textContent(), '1 bunch + 0.375 pounds')
    assert.equal(await summary.textContent(), 'Sat, Jan 2 - Tacos; Roasted vegetables with lemon; Soup')
    assert.equal(await summary.evaluate(el => el.scrollWidth > el.clientWidth &&
      el.clientHeight < 2 * parseFloat(getComputedStyle(el).lineHeight) && getComputedStyle(el).textOverflow === 'ellipsis'), true)
    assert.equal(await compact.evaluate(() => document.documentElement.scrollWidth), width)
    const long = compactRow(/Long ingredient name/)
    assert.equal(await long.locator('.meal-row-name').evaluate(el => el.scrollWidth > el.clientWidth), true)
    for (const entry of [garlic, kale, long]) {
      const title = await entry.locator('.meal-row-name').boundingBox()
      const amount = await entry.locator('.shop-row-amount').boundingBox()
      const button = await entry.getByRole('button').boundingBox()
      assert.ok(title.x + title.width < amount.x)
      assert.ok(Math.abs(title.y + title.height / 2 - amount.y - amount.height / 2) < 1)
      assert.ok(Math.abs(amount.x + amount.width - (button.x + button.width - 5)) < 1)
    }
    await screenshot(compact, 'shop-compact-' + width)
    const url = compact.url()
    await summary.getByRole('link', {name: 'Tacos'}).tap()
    await compact.getByRole('heading', {name: 'Edit meal'}).waitFor()
    assert.equal(compact.url(), url)
    await compact.getByRole('button', {name: 'Close', exact: true}).tap()
    await garlic.getByRole('button').tap()
    await compact.getByRole('heading', {name: 'Garlic'}).waitFor()
    assert.equal(await compact.getByRole('dialog').getByRole('link').count(), 3, 'all links are available in the detail dialog')
    await compact.context().close()
  }
  const phone = await fixture({ width: 320, height: 740 }, true, true)
  assert.equal(await phone.evaluate(() => typeof AbortSignal.any), 'undefined')
  phone.setDefaultTimeout(10000)
  await phone.goto(base + '/meals')
  const nav = phone.getByRole('navigation', { name: 'Main navigation' })
  const item = (text) => phone.getByRole('button').filter({ has: phone.getByText(text, { exact: true }) })
  const dialog = phone.getByRole('dialog')
  const noOverflow = async () => {
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    if (await dialog.isVisible()) assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false)
  }
  const waitGone = () => dialog.waitFor({ state: 'hidden' })
  const backdrop = async () => {
    const { y, height } = await dialog.boundingBox()
    return { x: 2, y: Math.round(y + height / 2) }
  }
  const dismiss = async () => {
    const { x, y } = await backdrop()
    await phone.touchscreen.tap(x, y)
    await waitGone()
  }
  const headings = async () => phone.locator('.meal-group > h2').allTextContents()
  await phone.getByRole('heading', { name: 'Plan', exact: true }).waitFor()
  await item('Tuesday dinner').waitFor()
  assert.equal(await nav.getByRole('link', { name: 'Plan' }).getAttribute('aria-current'), 'page')
  assert.equal(await phone.getByText('Already eaten').count(), 0)
  assert.equal(await phone.getByText('Previously cancelled').count(), 0)
  assert.equal(await phone.getByRole('link', { name: 'Browse meal tables' }).count(), 0)
  await noOverflow()
  const planRow = phone.locator('.meal-list-row').filter({has: item('Tuesday dinner')})
  for (const [recipe, href, hostnameLabel] of [['Carrot skillet', recipeSource, 'example.com'], ...otherRecipeLinks]) {
    const link = phone.getByRole('link', { name: hostnameLabel + ' — ' + recipe, exact: true })
    assert.equal(await link.textContent(), hostnameLabel + ' ↗')
    assert.equal(await link.getAttribute('href'), href)
  }
  await planRow.scrollIntoViewIfNeeded()
  const tapCardPadding = async row => {
    const point = await row.evaluate(node => {
      node.scrollIntoView({block:'center'})
      const r = node.getBoundingClientRect()
      for (const y of [r.top + r.height/2, r.top + r.height/4, r.top + 2]) {
        for (const x of [r.right - 6, r.left + 2, r.right - 3]) {
          if (document.elementFromPoint(x,y)?.closest('.meal-row-open')) return {x,y}
        }
      }
      throw Error('No visible padding tap target at ' + JSON.stringify(r))
    })
    await phone.touchscreen.tap(point.x, point.y)
  }
  await tapCardPadding(planRow)
  await dialog.getByRole('heading', {name: 'Edit meal'}).waitFor()
  await dialog.getByRole('button', {name: 'Close', exact: true}).tap()
  await waitGone()
  await item('Tuesday dinner').focus()
  await phone.keyboard.press('Enter')
  await dialog.getByRole('heading', {name: 'Edit meal'}).waitFor()
  await phone.keyboard.press('Escape')
  await waitGone()
  await screenshot(phone, 'plan')
  const addMeal = phone.getByRole('button', { name: 'Add meal' })
  const box = await addMeal.boundingBox()
  assert.ok(Math.abs(box.x + box.width + 18 - phone.viewportSize().width) < 2)
  await phone.mouse.move(box.x + 28, box.y + 28)
  await phone.mouse.down()
  await phone.mouse.move(box.x - 80, box.y - 70, { steps: 6 })
  await phone.mouse.up()
  assert.ok((await addMeal.boundingBox()).x < box.x - 60)
  assert.equal(await phone.getByRole('dialog').count(), 0)
  await addMeal.click()
  await dialog.getByLabel('Name', { exact: true }).fill('Synthetic picnic')
  await dialog.getByRole('button', { name: /^Date:/ }).click()
  await noOverflow()
  await screenshot(phone, 'date-picker')
  await dialog.getByRole('grid').getByRole('button', { name: /December 22nd/ }).click()
  await dialog.getByLabel('Servings for shopping').fill('3')
  for (const tag of ['Special', 'Light', 'Make-Ahead', 'Starter', 'Main', 'Side']) {
    await dialog.getByRole('group', { name: 'Meal tags' }).getByRole('button', { name: tag, exact: true }).waitFor()
  }
  const dinner = dialog.getByRole('group', { name: 'Meal tags' }).getByRole('button', { name: /^dinner$/i })
  assert.equal(await dinner.count(), 1)
  assert.equal(await dinner.textContent(), 'Dinner')
  await dinner.click()
  const chooseRecipe = dialog.getByRole('button', { name: 'Choose recipe', exact: true })
  const recipeSearch = dialog.getByRole('searchbox', { name: 'Find recipes' })
  const removeCarrot = dialog.getByRole('button', { name: 'Remove Carrot skillet' })
  const removeLemon = dialog.getByRole('button', { name: 'Remove Lemon sauce' })
  await chooseRecipe.click()
  await recipeSearch.fill('carrot')
  await dialog.getByRole('button', { name: 'Carrot skillet' }).click()
  await removeCarrot.waitFor()
  assert.equal(await chooseRecipe.count(), 0)
  assert.equal(await recipeSearch.count(), 0)
  assert.equal(await dialog.getByRole('link').count(), 1)
  const editorSource = dialog.getByRole('link', { name: 'example.com — Carrot skillet', exact: true })
  assert.equal(await editorSource.textContent(), 'example.com ↗')
  assert.equal(await editorSource.getAttribute('href'), recipeSource)
  const save = dialog.getByRole('button', { name: 'Save meal' })
  await dialog.getByRole('checkbox', { name: 'Yield leftovers?' }).check()
  await dialog.getByRole('button', { name: 'Leftovers', exact: true }).click()
  assert.ok(await save.isDisabled())
  const leftover = dialog.getByRole('combobox', { name: 'Leftover from', exact: true })
  assert.deepEqual(await leftover.locator('option').evaluateAll(options => options.map(option => option.value)), ['', 'recEaten'])
  await leftover.selectOption('recEaten')
  const mealNotes = 'Pack separately.\n  Reheat for lunch.'
  await dialog.getByLabel('Notes', { exact: true }).fill(mealNotes)
  assert.equal(await save.isEnabled(), true)
  await noOverflow()
  await screenshot(phone, 'meal-editor')
  writeFailure = 'unconfirmed'
  await save.click()
  await dialog.getByRole('alert').getByText(/Retry the same/).waitFor()
  assert.equal(await dialog.getByLabel('Name', { exact: true }).inputValue(), 'LEFTOVER: Already eaten')
  await save.click()
  await waitGone()
  assert.deepEqual(writes[0], writes[1])
  assert.deepEqual(writes[1].fields, { Date: '2026-12-22', 'Servings Required': 3, 'Component Recipes': ['recRecipe'], Tags: ['Dinner', 'Leftovers'], 'Yield Leftovers?': true, 'Leftover From': 'recEaten', Notes: mealNotes })

  const planUrl = phone.url()
  await phone.getByRole('link', { name: /Leftover from: Already eaten/ }).click()
  await dialog.getByRole('heading', { name: 'Already eaten' }).waitFor()
  assert.equal(phone.url(), planUrl)
  await phone.goto(base + '/meals?view=plan&meal=' + writes[0].id)
  assert.equal(await leftover.inputValue(), 'recEaten')
  assert.equal(await dialog.getByLabel('Notes', { exact: true }).inputValue(), mealNotes)
  assert.ok(!(await leftover.locator('option').evaluateAll(options => options.map(option => option.value))).includes(writes[0].id))
  assert.equal(await dialog.getByRole('checkbox', { name: 'Yield leftovers?' }).isChecked(), true)
  assert.ok(!await dialog.getByLabel('Name', { exact: true }).isEditable())
  await dialog.getByRole('button', { name: 'Leftovers', exact: true }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('Packed picnic')
  writeFailure = 'stale'
  await save.click()
  await dialog.getByText(/This meal changed elsewhere/).waitFor()
  assert.equal(await dialog.getByLabel('Name', { exact: true }).inputValue(), 'Packed picnic')
  assert.ok(await save.isDisabled())
  await dialog.getByRole('button', { name: 'Discard draft and load latest' }).click()
  assert.equal(await dialog.getByLabel('Servings for shopping').inputValue(), '4')
  await dialog.getByRole('button', { name: 'Leftovers', exact: true }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('Packed picnic')
  await save.click()
  await waitGone()
  assert.equal(writes[2].revision + 1, writes[3].revision)
  assert.deepEqual(writes[3].fields, { Name: 'Packed picnic', Tags: ['Dinner'], 'Leftover From': null })
  await item('Packed picnic').click()
  assert.equal(await dialog.getByLabel('Notes', { exact: true }).inputValue(), mealNotes)
  assert.equal(await chooseRecipe.count(), 0)
  await removeCarrot.click()
  await chooseRecipe.click()
  assert.equal(await recipeSearch.inputValue(), '')
  await recipeSearch.fill('lemon')
  await dialog.getByRole('button', { name: 'Lemon sauce' }).click()
  await removeLemon.waitFor()
  assert.equal(await chooseRecipe.count(), 0)
  assert.equal(await recipeSearch.count(), 0)
  await dialog.getByRole('checkbox', { name: 'Yield leftovers?' }).uncheck()
  await save.click()
  await waitGone()
  assert.deepEqual(writes.at(-1).fields, { 'Component Recipes': ['recSauce'], 'Yield Leftovers?': false })
  await item('Packed picnic').click()
  assert.equal(await dialog.getByLabel('Notes', { exact: true }).inputValue(), mealNotes)
  await removeLemon.waitFor()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await waitGone()
  const check = phone.getByRole('checkbox', { name: 'Eaten: Packed picnic' })
  await check.click()
  await phone.getByRole('checkbox', { name: 'Eaten: Packed picnic', checked: true }).waitFor()
  assert.equal(writes.at(-1).fields.Status, 'Eaten')
  await check.click()
  await phone.getByRole('checkbox', { name: 'Eaten: Packed picnic', checked: false }).waitFor()
  const undo = phone.getByRole('button', { name: 'Restore Packed picnic' })

  await item('Packed picnic').click()
  await dialog.getByRole('button', { name: 'Cancel this meal', exact: true }).click()
  const beforeDismiss = writes.length
  await dismiss()
  assert.equal(writes.length, beforeDismiss)
  await item('Packed picnic').click()
  await dialog.getByRole('button', { name: 'Cancel this meal', exact: true }).click()
  await dialog.getByRole('button', { name: 'Keep meal' }).tap()
  await dialog.getByRole('heading', { name: 'Edit meal' }).waitFor()
  await dialog.getByRole('button', { name: 'Cancel this meal', exact: true }).click()
  await dialog.getByRole('button', { name: 'Cancel meal', exact: true }).click()
  await undo.waitFor()
  assert.equal(writes.at(-1).fields.Status, 'cancelled / dropped')
  assert.equal(await phone.locator('.meal-finished').getByText('Packed picnic').evaluate(el => getComputedStyle(el).textDecorationLine), 'line-through')
  await selectShortcut(phone, 'Calendar')
  await nav.getByRole('link', { name: 'Today', exact: true }).waitFor()
  await nav.getByRole('link', { name: 'Week', exact: true }).click()
  await phone.getByRole('heading', { name: 'This week', exact: true }).waitFor()
  await selectShortcut(phone, 'Meals')
  await undo.waitFor()
  await phone.reload()
  await item('Tuesday dinner').waitFor()
  assert.equal(await item('Packed picnic').count(), 0)

  await nav.getByRole('link', { name: 'Inventory' }).click()
  await phone.getByRole('heading', { name: 'Inventory', exact: true }).waitFor()
  assert.deepEqual(await headings(), ['Needed', 'In stock'])
  assert.equal(await phone.getByText('Pantry rice').count(), 0)
  await item('Carrots').dispatchEvent('mousedown')
  assert.equal(await dialog.count(), 0, 'pointer down does not open details')
  const invRow = phone.locator('.meal-list-row').filter({has: item('Carrots')})
  await invRow.scrollIntoViewIfNeeded()
  const invBox = await invRow.boundingBox()
  await phone.mouse.move(invBox.x + 1, invBox.y + 10)
  await phone.mouse.down()
  await phone.mouse.move(invBox.x + 1, invBox.y + 35, {steps: 4})
  await phone.mouse.up()
  assert.equal(await dialog.count(), 0, 'drag does not open ingredient')
  await tapCardPadding(invRow)
  await dialog.getByText('Thinly sliced').waitFor()
  await noOverflow()
  await screenshot(phone, 'ingredient-detail')
  await dialog.getByRole('checkbox', { name: 'Carrots in stock' }).tap()
  await dialog.getByRole('checkbox', { name: 'Carrots in stock', checked: true }).waitFor()
  await dismiss()
  assert.equal(await item('Carrots').evaluate(node => node.closest('section').querySelector('h2').textContent), 'In stock')
  assert.equal(await item('Carrots').evaluate(node => node === document.activeElement), true)
  await screenshot(phone, 'inventory')

  await nav.getByRole('link', { name: 'Shop' }).click()
  await phone.getByRole('heading', { name: 'Shop', exact: true }).waitFor()
  assert.deepEqual(await headings(), ['Zeta store', 'Alpha farm', 'Karma', 'Omega orchard', 'No supplier'])
  const toggleCarrots = async checked => {
    await phone.getByRole('checkbox', { name: 'Carrots in stock' }).click()
    await phone.getByRole('checkbox', { name: 'Carrots in stock', checked, disabled: false }).waitFor()
  }
  await toggleCarrots(false)
  assert.deepEqual(await headings(), ['Karma', 'Zeta store', 'Alpha farm', 'Omega orchard', 'No supplier'])
  const market = phone.locator('section.meal-group').filter({ has: phone.getByRole('heading', { name: 'Karma' }) })
  assert.match(await market.locator('li').first().innerText(), /Carrots/)
  await toggleCarrots(true)
  assert.deepEqual(await headings(), ['Zeta store', 'Alpha farm', 'Karma', 'Omega orchard', 'No supplier'])
  await noOverflow()
  {
    const title = await phone.locator('.meal-heading h1').boundingBox()
    const settings = await menuButton(phone).boundingBox()
    assert.ok(Math.abs(title.y + title.height/2 - settings.y - settings.height/2) < 2)
    assert.ok(settings.x + settings.width <= phone.viewportSize().width)
    assert.ok(await phone.locator('.meal-row-name').evaluateAll(names => names.length && names.every(n => n.clientHeight <= 1.1 * parseFloat(getComputedStyle(n).lineHeight) && getComputedStyle(n).textOverflow === 'ellipsis')))
  }
  const assertSilentCity = async page => {
    assert.equal(await page.locator('a[href*="#current-city"], #current-city, .meal-shop-city').count(), 0,
      'Current City has no link, controls, or dedicated row outside Settings')
    assert.equal(await page.getByLabel(/city source|manual city|fallback city|shopping city/i).count(), 0)
    assert.doesNotMatch(await page.locator('body').innerText(),
      /Current City|Live location|using fallback|Montréal|Toronto/)
    assert.equal(await page.locator('.meal-heading').evaluate(header =>
      header.nextElementSibling?.matches('.sr-only[role="status"]') &&
      header.nextElementSibling.nextElementSibling?.matches('.meal-groups')), true,
      'Shopping groups follow the header and screen-reader announcement without a spacer')
  }
  assert.equal(phone.viewportSize().width, 320)
  await assertSilentCity(phone)
  const citySettings = await phone.context().newPage()
  await citySettings.goto(base + '/settings')
  await citySettings.getByRole('heading', {name: 'Current City'}).waitFor()
  const city = citySettings.getByLabel('Manual city')
  const setCity = async name => {
    const refreshed = phone.waitForResponse(response => response.url() === base + '/api/meos/v1/current-city' && response.ok())
    await city.selectOption(name)
    await citySettings.locator('#current-city').getByText(name + ' · Manual').waitFor()
    await refreshed
    if (name === 'Toronto') await phone.getByText("Carlos' House of Spice", {exact: false}).first().waitFor()
    else await phone.getByText("Carlos' House of Spice", {exact: false}).first().waitFor({state: 'hidden'})
    await assertSilentCity(phone)
  }
  const spice = phone.locator('.meal-list-row').filter({ hasText: 'Sichuan pepper' })
  const groupOf = entry => entry.evaluate(node => node.closest('.meal-group').querySelector('h2').textContent)
  const beforeCityChange = writes.length
  assert.equal(await groupOf(spice), 'No supplier')
  assert.match(await spice.innerText(), /2 tsp/)
  assert.equal(await spice.getByRole('checkbox').isChecked(), true)
  assert.equal(await phone.getByText("Carlos' House of Spice", { exact: true }).count(), 0)
  await setCity('Toronto')
  assert.equal(await groupOf(spice), "Carlos' House of Spice")
  assert.match(await spice.innerText(), /2 tsp/)
  assert.equal(await spice.getByRole('checkbox').isChecked(), true)
  await setCity('Montréal')
  assert.equal(writes.length, beforeCityChange)
  await item('Carrots').tap()
  await dialog.getByText('Thinly sliced').waitFor()
  await dialog.getByRole('heading', { name: 'Carrots' }).tap()
  assert.ok(await dialog.isVisible(), 'inside tap does not dismiss')
  const outside = await backdrop()
  const inside = await dialog.getByRole('heading', { name: 'Carrots' }).boundingBox()
  await phone.mouse.move(inside.x + 10, inside.y + 10)
  await phone.mouse.down()
  await phone.mouse.move(outside.x, outside.y, { steps: 6 })
  await phone.mouse.up()
  assert.ok(await dialog.isVisible(), 'drag from inside does not dismiss')
  await phone.mouse.wheel(0, 300)
  assert.ok(await dialog.isVisible(), 'wheel over backdrop does not dismiss')
  await dismiss()
  await screenshot(phone, 'shop-supplier')
  const carrots = phone.locator('li').filter({ has: phone.getByRole('checkbox', { name: 'Carrots in stock' }) })
  assert.match(await carrots.innerText(), /Sat, Jan 2/)
  const mealLink = carrots.getByRole('link', {name: 'Tuesday dinner'})
  assert.match(await mealLink.getAttribute('href'), /meal=rec001/)
  const shopUrl = phone.url()
  await mealLink.tap()
  await dialog.getByRole('heading', {name: 'Edit meal'}).waitFor()
  assert.equal(phone.url(), shopUrl)
  await dialog.getByRole('button', {name: 'Close', exact: true}).tap()
  assert.equal(phone.url(), shopUrl)
  await dialog.waitFor({state: 'hidden'})
  await mealLink.scrollIntoViewIfNeeded()
  const linkBox = await mealLink.boundingBox()
  const rowBox = await carrots.boundingBox()
  const tapX = rowBox.x + rowBox.width - 3
  const tapY = linkBox.y + linkBox.height/2
  assert.ok(tapX > linkBox.x + linkBox.width)
  assert.ok(await phone.evaluate(([x,y]) => !!document.elementFromPoint(x,y)?.closest('.meal-list-row'), [tapX,tapY]))
  await phone.touchscreen.tap(tapX, tapY)
  await dialog.getByRole('heading', {name: 'Carrots'}).waitFor()
  await dialog.getByText('Karma, A lower-priority market').waitFor()
  await dialog.getByRole('button', {name: 'Close', exact: true}).tap()
  assert.equal(await phone.locator('.meal-list-row').filter({has: phone.getByRole('checkbox', {name: 'Carrots in stock', exact: true})}).count(), 1)
  assert.equal(await groupOf(carrots), 'Karma')
  assert.match(await carrots.innerText(), /3–4 cups/)
  assert.match(await phone.locator('.meal-list-row').filter({hasText: 'winter greens'}).innerText(), /2 bunches/)
  const reverse = phone.locator('.meal-heading button[aria-pressed=true]')
  await reverse.click()
  assert.deepEqual(await headings(), ['Zeta store', 'Omega orchard', 'Karma', 'Alpha farm', 'No supplier'])
  assert.equal(await groupOf(carrots), 'Karma', 'reverse sort does not change primary vendor')
  assert.equal(await carrots.count(), 1)
  await toggleCarrots(false)
  assert.deepEqual(await headings(), ['Zeta store', 'Karma', 'Omega orchard', 'Alpha farm', 'No supplier'])
  await toggleCarrots(true)
  assert.deepEqual(await headings(), ['Zeta store', 'Omega orchard', 'Karma', 'Alpha farm', 'No supplier'])
  await phone.getByRole('button', { name: 'Date', exact: true }).click()
  assert.deepEqual(await headings(), ['Thu, Dec 31, 2026', 'Sat, Jan 2, 2027'])
  assert.match(await carrots.innerText(), /Karma/)
  assert.doesNotMatch(await carrots.innerText(), /lower-priority/)
  assert.match(await spice.innerText(), /No vendor/)
  assert.doesNotMatch(await carrots.innerText() + await spice.innerText(), /Carlos|Fiesta/)
  await setCity('Toronto')
  assert.match(await carrots.innerText(), /Fiesta/)
  assert.match(await spice.innerText(), /Carlos' House of Spice/)
  await setCity('Montréal')
  await reverse.click()
  assert.deepEqual(await headings(), ['Sat, Jan 2, 2027', 'Thu, Dec 31, 2026'])
  await phone.getByRole('checkbox', { name: /winter greens/ }).click()
  await phone.getByRole('checkbox', { name: /winter greens/, checked: false, disabled: false }).waitFor()
  assert.deepEqual(await headings(), ['Sat, Jan 2, 2027', 'Thu, Dec 31, 2026'])
  assert.match(await phone.locator('.meal-list').first().locator('li').first().innerText(), /winter greens/)
  await writeFile(feedFile, JSON.stringify({city:'Toronto', observedAt:new Date().toISOString()}))
  const source = citySettings.getByLabel('City source')
  await source.selectOption('live')
  await citySettings.locator('#current-city').getByText('Toronto · Live location').waitFor()
  await spice.getByText("Carlos' House of Spice").waitFor()
  await assertSilentCity(phone)
  assert.match(await spice.innerText(), /Carlos' House of Spice/)
  const independent = await fixture({width: 320, height: 760}, true)
  await independent.goto(base + '/settings')
  await independent.locator('#current-city').getByText('Toronto · Live location').waitFor()
  assert.equal(await independent.getByLabel('Fallback city').inputValue(), 'Montréal')
  await writeFile(feedFile, JSON.stringify({city:'Toronto', observedAt:'2026-01-01T00:00:00Z'}))
  await independent.reload()
  await independent.locator('#current-city').getByText('Montréal · Live location is stale; using fallback').waitFor()
  const staleResponse = independent.waitForResponse(base + '/api/meos/v1/current-city')
  await independent.goto(base + '/meals?view=shop')
  assert.equal((await (await staleResponse).json()).location.status, 'stale')
  await independent.getByRole('heading', {name: 'No supplier'}).waitFor()
  await assertSilentCity(independent)
  await rm(feedFile)
  await independent.goto(base + '/settings')
  await independent.locator('#current-city').getByText('Montréal · Current City unavailable; using fallback').waitFor()
  let releaseCity
  const holdCity = new Promise(resolve => { releaseCity = resolve })
  let cityRequested
  const pendingCity = new Promise(resolve => { cityRequested = resolve })
  await independent.route('**/api/meos/v1/current-city', async route => {
    cityRequested()
    await holdCity
    await route.fulfill({status: 503, json: {}})
  })
  await independent.goto(base + '/meals?view=shop')
  await pendingCity
  await independent.getByRole('heading', {name: 'No supplier'}).waitFor()
  await assertSilentCity(independent)
  const failedCity = independent.waitForResponse(base + '/api/meos/v1/current-city')
  releaseCity()
  assert.equal((await failedCity).status(), 503)
  await independent.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await assertSilentCity(independent)
  await source.selectOption('manual')
  await citySettings.locator('#current-city').getByText('Montréal · Manual').waitFor()
  await spice.getByText('No vendor').waitFor()
  await assertSilentCity(phone)
  await independent.context().close()
  await screenshot(phone, 'shop-date')
  await noOverflow()
  await mainNav(phone).getByRole('link', {name: 'Inventory', exact: true}).tap()
  await item('Carrots').tap()
  await dialog.getByText('Karma, A lower-priority market', {exact: true}).waitFor()
  await assertSilentCity(phone)
  const selectInventoryCity = async (next, suppliers) => {
    const saved = citySettings.waitForResponse(response =>
      response.url() === base + '/api/meos/v1/current-city' && response.request().method() === 'PUT')
    await city.selectOption(next)
    const response = await saved
    assert.equal(response.status(), 200)
    const persisted = JSON.parse(await readFile(join(cityDir, user.id + '.json'), 'utf8'))
    assert.deepEqual(await response.json(), {...persisted, location: {status: 'unavailable'}})
    assert.deepEqual(persisted.preference, {mode: 'manual', manualCity: next})
    await dialog.getByText(suppliers, {exact: true}).waitFor()
    assert.deepEqual(await dialog.locator('dl > div').filter({has: phone.getByText('Supplier', {exact: true})}).locator('dd').allTextContents(), [suppliers])
    await assertSilentCity(phone)
  }
  await selectInventoryCity('Toronto', 'Fiesta')
  await selectInventoryCity('Montréal', 'Karma, A lower-priority market')
  await dialog.getByRole('button', {name: 'Close', exact: true}).tap()
  await item('Sichuan pepper').tap()
  await dialog.getByRole('heading', {name: 'Sichuan pepper'}).waitFor()
  assert.equal(await dialog.getByText('Supplier', {exact: true}).count(), 0, 'no unfiltered fallback when no vendor is eligible')
  await assertSilentCity(phone)
  await dialog.getByRole('button', {name: 'Close', exact: true}).tap()
  await citySettings.close()
  await phone.goto(base + '/meals/sql')
  await phone.getByRole('list', { name: 'Menu records' }).waitFor()
  assert.equal(await phone.getByRole('table').count(), 0)
  await phone.getByRole('list', { name: 'Menu records' }).getByRole('button', { name: 'Tuesday dinner' }).tap()
  await dialog.getByRole('heading', { name: 'Tuesday dinner' }).waitFor()
  await dismiss()
  await noOverflow()
  await phone.getByRole('link', { name: 'Back to Meals' }).click()
  await phone.getByRole('heading', { name: 'Plan', exact: true }).waitFor()
  denyMeals = true
  const denied = await fixture({ width: 900, height: 700 })
  let navigations = 0
  denied.on('request', request => { if (request.isNavigationRequest() && request.frame() === denied.mainFrame()) navigations++ })
  await denied.goto(base + '/meals')
  await denied.getByRole('alert').getByRole('button', { name: 'Retry' }).waitFor()
  assert.equal(navigations, 1, 'meal-only owner denial must not reload the MeOS shell')
  assert.ok(requests.every(({ method, authenticated }) => ['GET', 'POST'].includes(method) && authenticated))
  console.log('Meals browser passed: session gate, Settings-only raw tables, all 16 views, pagination, typed sorting, linked search, recipe details, retries, phone create/edit/deep link, local undo/soft cancellation, app switching, inventory updates, supplier/date grouping, city eligibility, completed-vendor partitioning, and touch backdrop dismissal.')
  }
} finally {
  await browser?.close()
  await rm(cityDir, {recursive: true, force: true})
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
