import {impairment, profiles} from '@webpulse/chaos-engine'
import type {Profile} from '@webpulse/chaos-engine'

const worker = globalThis as unknown as ServiceWorkerGlobalScope
const cacheName = 'webpulse-read-v1'
const budget = 15_000_000
const expiryCeiling = 2_000_000
const order = new Map<string, number>()
let ready: Promise<void> = Promise.resolve()
let initialized: Promise<void> | undefined
function restore(cache: Cache) {
  initialized ??= (async () => {
    for (const key of await cache.keys()) {
      const response = await cache.match(key)
      const size = Number(response?.headers.get('x-webpulse-size'))
      if (size > 0) order.set(key.url, size)
      else await cache.delete(key)
    }
  })()
  return initialized
}

const scope = (request: Request) => [
  request.headers.get('x-operator-id') ?? 'Operator-01',
  request.headers.get('x-run-id') ?? 'default',
]
const cacheablePath = (path: string) =>
  path === '/api/v1/assets' || path.startsWith('/api/media/') || path.startsWith('/_next/static/')

worker.addEventListener('install', event => event.waitUntil(worker.skipWaiting()))
worker.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('webpulse-read-') && key !== cacheName) await caches.delete(key)
    }
    const cache = await caches.open(cacheName)
    await restore(cache)
    await worker.clients.claim()
  })())
})
const gates = new Map<string, {profile: Profile; start: number}>()
const clock = () => performance.timeOrigin + performance.now()
worker.addEventListener('message', event => {
  const value: unknown = event.data
  if (typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'webpulse:gate' && 'runId' in value && typeof value.runId === 'string' &&
    /^[A-Za-z0-9._-]{1,64}$/.test(value.runId) && 'profile' in value &&
    profiles.some(profile => profile === value.profile) && 'start' in value &&
    typeof value.start === 'number' && Math.abs(value.start - clock()) < 5000) {
    for (const [id, gate] of gates) if (clock() - gate.start > 70_000) gates.delete(id)
    if (gates.size < 64) gates.set(value.runId, {profile: value.profile as Profile, start: value.start})
    event.ports[0]?.postMessage(true)
  }
  if (event.data === 'webpulse:version') event.ports[0]?.postMessage(cacheName)
})

function touch(key: string, size: number) {
  order.delete(key)
  order.set(key, size)
}

async function insert(cache: Cache, key: string, response: Response, size: number) {
  await cache.put(key, response)
  touch(key, size)
  let total = [...order.values()].reduce((sum, bytes) => sum + bytes, 0)
  for (const [oldest, bytes] of order) {
    if (total <= budget && order.size <= 250) break
    await cache.delete(oldest)
    order.delete(oldest)
    total -= bytes
  }
}

async function serve(event: FetchEvent, request: Request, address: URL) {
  let cache: Cache
  try { cache = await caches.open(cacheName); await restore(cache) } catch { return fetch(request) }
  const key = new URL(address.href)
  key.searchParams.set('_wpScope', JSON.stringify(scope(request)))
  const mode = request.headers.get('x-webpulse-cache')
  const lookup = async () => {
    const entry = await cache.match(key.href)
    if (!entry) return undefined
    touch(key.href, Number(entry.headers.get('x-webpulse-size')))
    const headers = new Headers(entry.headers)
    headers.set('X-WebPulse-Cache', headers.get('X-WebPulse-Prefetched') === '1' ? 'PREFETCH_HIT' : 'CACHE_HIT')
    return new Response(entry.body, {headers})
  }
  if (mode === 'prefer') {
    const existing = await lookup()
    if (existing) return existing
  }
  try {
    const response = inBlackout(request) ? Response.error() : await fetch(request)
    if (response.type === 'error') return mode === 'prefetch' ? response : await lookup() ?? response
    if (response.status >= 500 && mode !== 'prefetch') return await lookup() ?? response
    const control = response.headers.get('cache-control') ?? ''
    const type = response.headers.get('content-type') ?? ''
    const vary = response.headers.get('vary') ?? ''
    const variesByUnknownField = vary.toLowerCase().split(',').some(value => value.trim() &&
      !['accept-encoding', 'x-run-id', 'x-operator-id'].includes(value.trim()))
    if (response.status === 200 && response.type === 'basic' && !response.redirected &&
      !/private|no-store/i.test(control) && !type.includes('text/x-component') &&
      !variesByUnknownField &&
      Number(response.headers.get('content-length')) > 0 &&
      Number(response.headers.get('content-length')) <= expiryCeiling) {
      const copy = response.clone()
      const write = (async () => {
        const reader = copy.body?.getReader()
        if (!reader) return
        const chunks: ArrayBuffer[] = []
        let size = 0
        try {
          for (;;) {
            const {done, value} = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > expiryCeiling) { void reader.cancel(); return }
            chunks.push(new Uint8Array(value).buffer)
          }
        } finally { reader.releaseLock() }
        if (!size) return
        const headers = new Headers(copy.headers)
        headers.delete('vary')
        headers.delete('server-timing')
        headers.delete('content-encoding')
        headers.set('content-length', String(size))
        headers.set('x-webpulse-size', String(size))
        if (mode === 'prefetch') headers.set('x-webpulse-prefetched', '1')
        const stored = new Response(new Blob(chunks), {headers})
        ready = ready.then(() => insert(cache, key.href, stored, size)).catch(() => {})
        await ready
      })().catch(() => {})
      event.waitUntil(write)
    }
    return response
  } catch (error) {
    if (mode !== 'prefetch') {
      const existing = await lookup()
      if (existing) return existing
    }
    throw error
  }
}

function inBlackout(request: Request) {
  const gate = gates.get(scope(request)[1]!)
  return gate !== undefined && impairment(gate.profile, clock() - gate.start, 42026).blackout
}

worker.addEventListener('fetch', event => {
  const {request} = event
  const address = new URL(request.url)
  const dataPlane = address.origin === worker.location.origin && address.pathname.startsWith('/api/') &&
    !address.pathname.startsWith('/api/v1/chaos/') && address.pathname !== '/api/v1/metrics' && address.pathname !== '/api/metrics'
  if (dataPlane && inBlackout(request) && (request.method !== 'GET' || !cacheablePath(address.pathname) ||
    request.headers.get('x-webpulse-cache') === 'bypass')) {
    event.respondWith(Response.error())
    return
  }
  if (request.method !== 'GET' || request.mode === 'navigate' || address.origin !== worker.location.origin ||
    !cacheablePath(address.pathname) || address.searchParams.has('_rsc') ||
    ['rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch', 'next-url', 'range']
      .some(header => request.headers.has(header)) ||
    request.headers.get('x-webpulse-cache') === 'bypass') return
  event.respondWith(serve(event, request, address))
})
