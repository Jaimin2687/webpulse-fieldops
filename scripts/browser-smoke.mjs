import assert from 'node:assert/strict'
import process from 'node:process'
import {chromium, firefox, webkit} from '@playwright/test'

const origin = process.env.WEBPULSE_ORIGIN ?? 'http://127.0.0.1:3000'
const unique = Date.now()
for (const [name, engine, width] of [['Chromium', chromium, 1440], ['Firefox', firefox, 1024], ['WebKit', webkit, 390]]) {
  if (process.env.WEBPULSE_ENGINE && name !== process.env.WEBPULSE_ENGINE) continue
  const browser = await engine.launch()
  const context = await browser.newContext({viewport: {width, height: 900}, reducedMotion: 'reduce'})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(origin, {waitUntil: 'networkidle'})
    await page.getByText('250 of 250').waitFor()
    await page.getByTestId('sw-status').getByText('Active').waitFor()
    await page.getByRole('img', {name: /substation inspection image/}).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await page.getByRole('button', {name: 'Calculate reliability'}).click()
    await page.getByText('Remote API', {exact: true}).waitFor()
    const digest = await page.locator('.query-result [title]').first().getAttribute('title')
    await page.waitForFunction(async () => {
      const cache = await caches.open('webpulse-read-v1')
      return (await cache.keys()).some(key => new URL(key.url).pathname === '/api/v1/assets')
    })
    await context.setOffline(true)
    assert.deepEqual(await page.evaluate(async () => {
      const headers = {'X-WebPulse-Cache': 'prefer'}
      const operator = localStorage.getItem('webpulse-operator')
      if (operator) headers['X-Operator-Id'] = operator
      const cached = await fetch('/api/v1/assets', {headers})
      const bypassed = await fetch('/api/v1/assets?_rsc=smoke', {headers}).catch(() => null)
      return [cached.ok, cached.headers.get('X-WebPulse-Cache'), bypassed === null]
    }), [true, 'CACHE_HIT', true])
    await page.getByTestId('pulse-state').getByText('Offline', {exact: true}).waitFor({timeout: 25_000})
    await page.getByRole('button', {name: 'Calculate reliability'}).click()
    await page.getByText('Local worker', {exact: true}).waitFor()
    assert.equal(await page.locator('.query-result [title]').first().getAttribute('title'), digest)
    const title = 'Offline smoke ' + name + ' ' + unique
    await page.getByRole('textbox', {name: 'Incident title'}).fill(title)
    await page.getByRole('button', {name: 'Review incident'}).click()
    await page.getByRole('button', {name: 'Save incident'}).click()
    await page.getByText('1 pending', {exact: true}).waitFor()
    await context.setOffline(false)
    await page.reload({waitUntil: 'networkidle'})
    await page.getByText(title, {exact: true}).waitFor({timeout: 25_000})
    await page.getByText('0 pending', {exact: true}).waitFor({timeout: 25_000})
    assert.deepEqual(errors, [])
    console.log(name + ' ' + browser.version() + ': cache control, RSC bypass, image, no overflow at ' + width +
      'px, remote/local digest parity, offline save, reload and replay passed')
  } finally {
    await browser.close()
  }
}
