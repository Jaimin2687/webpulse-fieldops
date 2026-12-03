import {readFile, mkdir, writeFile} from 'node:fs/promises'
import process from 'node:process'
import {chromium} from '@playwright/test'

const profiles = ['COMMUTER_TUNNEL', 'CONGESTED_CELL_3G', 'ELEVATOR_FLAP', 'CLEAN_FIBER']
const count = Number(process.env.WEBPULSE_REPEATS ?? 5)
const origin = process.env.WEBPULSE_ORIGIN ?? 'http://127.0.0.1:3000'
const target = process.env.WEBPULSE_RESULTS ?? 'benchmarks/results'
const concurrency = Number(process.env.WEBPULSE_PARALLEL ?? 1)
if (!Number.isInteger(count) || count < 1 || count > 10 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
  throw new Error('Use 1–10 repeats and maximum parallelism of 12')
}
await mkdir(target, {recursive: true})
const jobs = Array.from({length: count}, (_, index) => profiles.map((profile, position) => ({
  profile, repeat: index + 1, reverse: (index + position) % 2 === 1,
}))).flat()
const errors = []
async function run() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const {profile, repeat, reverse} = job
    const browser = await chromium.launch({channel: 'chrome', args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding']})
    try {
      const context = await browser.newContext({viewport: {width: 1440, height: 900}, acceptDownloads: true})
      const page = await context.newPage()
      await page.goto(origin + '/?serial=1' + (reverse ? '&reverse=1' : ''))
      await page.getByTestId('sw-status').getByText('Active').waitFor()
      await page.getByTestId('profile').selectOption(profile)
      await page.getByTestId('demo').click()
      console.log(profile, 'pair', repeat, 'started')
      await page.getByTestId('benchmark-json').waitFor({timeout: 145_000})
      const download = page.waitForEvent('download')
      await page.getByTestId('benchmark-json').click()
      const raw = JSON.parse(await readFile(await (await download).path(), 'utf8'))
      const result = {...raw, environment: {browser: browser.version(), os: process.platform,
        arch: process.arch, repeat, reverse, concurrency, sampledAt: new Date().toISOString()}}
      await writeFile(target + '/' + profile.toLowerCase() + '-' + repeat + '.json', JSON.stringify(result, null, 2) + '\n')
      console.log(profile, 'pair', repeat, 'completed', raw.baseline.committed, raw.predictive.committed)
    } catch (error) { errors.push({profile, repeat, error}); console.error(profile, repeat, error) }
    finally { await browser.close() }
  }
}
await Promise.all(Array.from({length: concurrency}, run))
if (errors.length) process.exitCode = 1
