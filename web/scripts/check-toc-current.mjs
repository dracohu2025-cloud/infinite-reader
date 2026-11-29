// Run against VITE_BACKEND=local. Verifies that opening the TOC sidebar highlights
// the current chapter and scrolls it into view inside the drawer body.
import assert from 'node:assert/strict'

const { default: puppeteer } = await import(process.env.PUPPETEER_CORE || 'puppeteer-core')
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader'],
  defaultViewport: { width: 1280, height: 420 },
})
const page = await browser.newPage(), errors = []
page.on('pageerror', (err) => errors.push(err.message))
const check = (ok, label) => { assert.ok(ok, label); console.log('PASS', label) }

try {
  await page.goto(process.env.READER_URL || 'http://127.0.0.1:5183/?sample=alice&lang=en', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 120000 })

  const tocCount = await page.evaluate(() => window.__store.getState().current?.parsed.toc.length ?? 0)
  check(tocCount >= 6, `sample book has enough TOC entries (${tocCount})`)

  // Navigate to a lower chapter near the end of the TOC via goToToc so the drawer must scroll.
  const targetIndex = tocCount - 2
  const targetTitle = await page.evaluate((idx) => {
    const store = window.__store.getState()
    const item = store.current.parsed.toc[idx]
    store.goToToc(item.chapter, item.block)
    return item.title
  }, targetIndex)
  await page.waitForFunction(() => {
    const r = window.__reader
    return r && !r.busy && window.__store.getState().open && window.__store.getState().turned > 2
  }, { timeout: 60000 })

  // Open the TOC sidebar.
  await page.evaluate(() => window.__store.getState().setPanel('toc'))
  await page.waitForSelector('.drawer .toc-row.is-current')

  const state = await page.evaluate(() => {
    const body = document.querySelector('.drawer .body')
    const row = document.querySelector('.drawer .toc-row.is-current')
    const btn = row?.querySelector('button[aria-current="location"]')
    const bodyRect = body.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    return {
      currentCount: document.querySelectorAll('.drawer .toc-row.is-current').length,
      title: btn?.textContent?.trim(),
      overflows: body.scrollHeight > body.clientHeight,
      scrollTop: body.scrollTop,
      inView: rowRect.top >= bodyRect.top - 2 && rowRect.bottom <= bodyRect.bottom + 2,
    }
  })
  check(state.currentCount === 1, 'exactly one TOC row is highlighted')
  check(state.title === targetTitle.trim(), `highlighted TOC item matches current chapter (${state.title})`)
  check(state.overflows && state.scrollTop > 0, `TOC drawer scrolled to locate lower chapter (scrollTop=${Math.round(state.scrollTop)})`)
  check(state.inView, 'highlighted TOC row is visible inside drawer viewport')

  // Switching to Marks tab and back to Contents restores positioning and highlight.
  await page.click('.drawer .tabs button:nth-child(2)')
  await page.waitForSelector('.drawer .marks')
  await page.click('.drawer .tabs button:nth-child(1)')
  await page.waitForSelector('.drawer .toc-row.is-current')
  const afterTabSwitch = await page.evaluate(() => {
    const body = document.querySelector('.drawer .body')
    const row = document.querySelector('.drawer .toc-row.is-current')
    const bodyRect = body.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    return {
      scrollTop: body.scrollTop,
      inView: rowRect.top >= bodyRect.top - 2 && rowRect.bottom <= bodyRect.bottom + 2,
    }
  })
  check(afterTabSwitch.scrollTop > 0 && afterTabSwitch.inView, 'returning from Marks tab keeps current chapter visible')
  check(!errors.length, `no browser errors: ${errors.join('; ')}`)
} finally {
  await browser.close()
}
