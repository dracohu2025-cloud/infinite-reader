// Run against VITE_BACKEND=api. Auth is mocked; both bundled EPUBs are real.
import assert from 'node:assert/strict'
const { default: puppeteer } = await import(process.env.PUPPETEER_CORE || 'puppeteer-core')
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/chromium', headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader'] })
const base = process.env.READER_URL || 'http://127.0.0.1:5175/shelf'
const check = (ok, label) => { assert.ok(ok, label); console.log('PASS', label) }
try {
  for (const order of [['zh', 'alice'], ['alice', 'zh']]) {
    const context = await browser.createBrowserContext(), page = await context.newPage(), writes = [], errors = []
    page.setDefaultTimeout(60000)
    page.on('pageerror', error => errors.push(error.message))
    await page.evaluateOnNewDocument(() => {
      try { if (!localStorage.getItem('ir.shelf.layout')) localStorage.setItem('ir.shelf.layout', 'compact') } catch { /* ignore */ }
    })
    await page.setRequestInterception(true)
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (!path.startsWith('/api/')) return void request.continue()
      if (request.method() !== 'GET') writes.push(path)
      const json = (data, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) })
      if (path === '/api/auth/me') return void json({ error: { code: 'unauthorized', message: 'Sign in required' } }, 401)
      if (path === '/api/auth/providers') return void json({ email: true, google: true })
      void json({ ok: true })
    })
    const shelf = async () => {
      await page.click('.shelf-up')
      await page.waitForSelector('.shelf')
    }
    const readSample = async id => {
      await page.click(`.shelf-book-open[data-sample="${id}"]`)
      await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 120000 })
      check(await page.evaluate(() => window.__store.getState().session.status === 'local' && !window.__store.getState().showLogin), 'sample opens without signing in: ' + id)
    }
    await page.setViewport({ width: 1280, height: 900 })
    await page.goto(base + '?lang=zh-CN', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__store?.getState().session.status === 'local')
    await page.waitForSelector('.shelf-book-open[data-sample]')
    check((await page.$$('.shelf-book-open')).length === 2 && (await page.$$('.shelf-book-open[data-sample]')).length === 2, 'fresh guest sees both samples directly on the shelf')
    check((await page.$$('.shelf-sample')).length === 0, 'no redundant 2D sample card section below the shelf')
    await readSample(order[0]); await shelf()
    check((await page.$$('.shelf-book-open:not([data-sample])')).length === 1 && (await page.$$('.shelf-book-open[data-sample]')).length === 1, 'opened book and remaining virtual sample each appear once')
    check(!!await page.$(`.shelf-book-open[data-sample="${order[1]}"]`), 'the other sample stays directly on the shelf')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__store?.getState().session.status === 'local')
    await page.waitForSelector('.shelf-book-open[data-sample]')
    check((await page.$$('.shelf-book-open:not([data-sample])')).length === 1 && (await page.$$('.shelf-book-open[data-sample]')).length === 1, 'reload retains the opened book and remaining sample')
    await page.select('.shelf-language-control select', 'en')
    await page.waitForFunction(() => document.querySelector('.shelf-count')?.textContent?.includes('2 books'))
    for (const width of [390, 320]) {
      await page.setViewport({ width, height: 844 })
      check(await page.$eval('.shelf-list', e => e.scrollWidth <= e.clientWidth), 'remaining sample fits ' + width + 'px')
    }
    const search = '.shelf-search input'
    await page.type(search, order[1] === 'alice' ? 'Alice' : '智人')
    check((await page.$$('.shelf-book-open[data-sample]')).length === 1, 'search can find the unopened sample')
    await page.type(search, ' no-match')
    check((await page.$$('.shelf-book-open')).length === 0, 'unmatched samples respect the search')
    await page.click('.shelf-search button')
    await readSample(order[1]); await shelf()
    check((await page.$$('.shelf-book-open')).length === 2 && !(await page.$('.shelf-book-open[data-sample]')), 'both opened books stay on shelf with no duplicate sample entries')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__store?.getState().session.status === 'local')
    await page.waitForSelector('.shelf-book-open')
    check((await page.$$('.shelf-book-open')).length === 2, 'both books survive another reload')
    const ids = await page.evaluate(() => window.__store.getState().library.map(b => b.id).sort())
    await page.click('.shelf-book-open'); await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 120000 }); await shelf()
    assert.deepEqual(await page.evaluate(() => window.__store.getState().library.map(b => b.id).sort()), ids)
    check(true, 'reopening reuses the saved book without duplicates')
    check(writes.length === 0, 'no cloud writes or paid requests')
    check(errors.length === 0, 'no browser errors: ' + errors.join('; '))
    await context.close()
  }
} finally { await browser.close() }
