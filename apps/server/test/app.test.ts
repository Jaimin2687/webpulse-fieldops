import {brotliDecompressSync, gzipSync} from 'node:zlib'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {buildServer} from '../src/app.js'

const key = '019406d3-35be-7000-8000-000000000001'
const item = {operationKey: key, entityId: 'incident-1', clientSeq: 1, baseVersion: 0, op: 'create',
  payload: {assetId: 'asset-001', title: 'Inspect insulation'}}
const scope = {'x-operator-id': 'Operator-Test'}
let app: Awaited<ReturnType<typeof buildServer>>
beforeAll(async () => { app = await buildServer(process.env.TEST_REDIS_URL ? {redisUrl: process.env.TEST_REDIS_URL} : {}) })
afterAll(async () => { await app?.close() })

describe('FieldOps API', () => {
  it('serves a 64-byte uncached probe and a conditional compressed snapshot', async () => {
    const probe = await app.inject('/api/v1/pulse/probe?seq=4')
    expect(probe.statusCode).toBe(200)
    expect(probe.rawPayload.length).toBe(64)
    expect(probe.headers['cache-control']).toBe('no-store')
    const snapshot = await app.inject({url: '/api/v1/assets', headers: {'accept-encoding': 'br'}})
    expect(snapshot.headers['content-encoding']).toBe('br')
    expect(JSON.parse(brotliDecompressSync(snapshot.rawPayload).toString()).assets).toHaveLength(250)
    expect((await app.inject({url: '/api/v1/assets', headers: {'if-none-match': String(snapshot.headers.etag)}})).statusCode).toBe(304)
    const query = await app.inject('/api/v1/assets?compute=server&region=Coastal')
    expect(query.json().assetIds).toHaveLength(50)
    expect(query.json().digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('commits a concurrent gzip replay once, rejects a conflict, and exposes a delta', async () => {
    const batch = (entry = item) => app.inject({method: 'POST', url: '/api/v1/sync/batch',
      headers: {...scope, 'content-type': 'application/json', 'content-encoding': 'gzip'},
      payload: gzipSync(JSON.stringify({items: [entry]}))})
    const responses = await Promise.all([batch(), batch()])
    expect(responses.filter(response => response.statusCode === 200).length).toBeGreaterThan(0)
    const replay = await batch()
    expect(replay.json()).toMatchObject({snapshotVersion: 1, replays: 1})
    expect((await batch({...item, payload: {...item.payload, title: 'Changed'}})).statusCode).toBe(409)
    expect((await batch({...item, operationKey: key.slice(0, -1) + '2', op: 'update', clientSeq: 2})).statusCode).toBe(409)
    const delta = await app.inject({url: '/api/v1/assets?sinceVersion=0', headers: scope})
    expect(delta.json()).toMatchObject({toVersion: 1, upserts: [{id: 'asset-001', incidentCount: 1}]})
    const empty = await app.inject({url: '/api/v1/assets?sinceVersion=1', headers: scope})
    expect(empty.json().upserts).toEqual([])
  })

  it('bounds inbound encoded and inflated data and rejects unsupported codings', async () => {
    const post = (encoding: string, payload: Buffer) => app.inject({method: 'POST', url: '/api/v1/sync/batch',
      headers: {'content-type': 'application/json', 'content-encoding': encoding}, payload})
    expect((await post('br', Buffer.from('{}'))).statusCode).toBe(415)
    expect((await post('gzip', gzipSync('{}').subarray(0, 10))).statusCode).toBe(400)
    expect((await post('gzip', gzipSync(Buffer.alloc(5 * 1024 * 1024 + 1)))).statusCode).toBe(413)
    expect((await post('identity', Buffer.alloc(1024 * 1024 + 1))).statusCode).toBe(413)
  })

  it('serves real tier representations with distinct validators', async () => {
    const responses = await Promise.all(['raw', 'balanced', 'micro'].map(tier =>
      app.inject('/api/media/asset-001?tier=' + tier)))
    expect(responses.map(response => response.statusCode)).toEqual([200, 200, 200])
    const [raw, balanced, micro] = responses.map(response => response.rawPayload.length)
    expect(raw).toBeGreaterThan(balanced!)
    expect(balanced).toBeGreaterThan(micro!)
    expect(new Set(responses.map(response => response.headers.etag)).size).toBe(3)
  })
})
