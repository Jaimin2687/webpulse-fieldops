import { gunzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { encodeBatch } from './compression'

it('sends equivalent JSON in gzip and identity batches', async () => {
  const items = [{ note: 'Phase 2 verification'.repeat(100) }]
  const crisp = await encodeBatch(items, true)
  const plain = await encodeBatch(items, false)
  expect(crisp.headers).toMatchObject({ 'Content-Encoding': 'gzip' })
  expect(crisp.body.size).toBeLessThan(plain.body.size)
  expect(gunzipSync(new Uint8Array(await crisp.body.arrayBuffer())).toString()).toBe(await plain.body.text())
})
