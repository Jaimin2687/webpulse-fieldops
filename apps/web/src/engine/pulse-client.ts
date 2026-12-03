'use client'

import {useEffect, useMemo, useSyncExternalStore} from 'react'
import {z} from 'zod'
import {AssetSchema} from '@webpulse/pulse-core'
import type {Asset, AssetQuery, Forecast, NetworkState, StateTransition, computeAssets} from '@webpulse/pulse-core'
import {profiles} from '@webpulse/chaos-engine'
import type {Profile} from '@webpulse/chaos-engine'
import {Outbox} from './outbox-db'
import type {LocalSnapshot, OutboxEntry} from './outbox-db'
import {encodeBatch} from './compression'
import {RequestScheduler} from './scheduler'
import {observeGoodput} from './resource-timing'
import type {TelemetrySample} from './telemetry.worker'
import type {ComputeResponse} from './compute.worker'

export type Tier = 'raw' | 'balanced' | 'micro'
export type QueryResult = {result: ReturnType<typeof computeAssets>; digest: string; location: 'REMOTE' | 'LOCAL_WORKER'}
const snapshotSchema = z.object({snapshotVersion: z.int().nonnegative(), assets: z.array(AssetSchema)})
const deltaSchema = z.object({fromVersion: z.int(), toVersion: z.int(), upserts: z.array(AssetSchema), deletedIds: z.array(z.string())})
const receiptSchema = z.object({receipts: z.array(z.object({operationKey: z.string()}))})
const incidentSchema = z.object({entityId: z.string(), assetId: z.string(), title: z.string(), description: z.string(),
  severity: z.string(), entityVersion: z.int()})
const conflictSchema = z.object({operationKey: z.string(), currentVersion: z.int().optional()})
type Incident = z.infer<typeof incidentSchema>

export function endpoint(id: string, tier: Tier) {
  return '/api/media/' + encodeURIComponent(id) + '?tier=' + tier
}
let operatorId: string | undefined
function browserOperator() {
  if (process.env.NEXT_PUBLIC_WEBPULSE_VISITOR_SCOPES !== '1') return 'Operator-01'
  if (operatorId) return operatorId
  const key = 'webpulse-operator'
  operatorId = 'visitor-' + crypto.randomUUID()
  try {
    const saved = localStorage.getItem(key)
    if (saved && /^visitor-[0-9a-f-]{36}$/.test(saved)) operatorId = saved
    else localStorage.setItem(key, operatorId)
  } catch { /* In-memory scope still prevents shared writes when localStorage is blocked. */ }
  return operatorId
}

export async function openRun(profile: Profile, runId: string, mode: 'BASELINE_REACTIVE' | 'WEBPULSE_PREDICTIVE') {
  if (runId === 'default') return
  const before = performance.timeOrigin + performance.now()
  const response = await fetch('/api/v1/chaos/session', {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-Run-Id': runId, 'X-Operator-Id': browserOperator()},
    body: JSON.stringify({profile, seed: 42026, mode, runId}),
  })
  if (response.status === 409) return
  if (!response.ok) throw new Error('Could not start the network session (' + response.status + ')')
  const {elapsedMs} = z.object({elapsedMs: z.number().nonnegative()}).parse(await response.json())
  const start = (before + performance.timeOrigin + performance.now()) / 2 - elapsedMs
  const controller = navigator.serviceWorker?.controller
  if (controller && (profile === 'COMMUTER_TUNNEL' || profile === 'ELEVATOR_FLAP')) {
    const channel = new MessageChannel()
    await new Promise<void>(resolve => {
      const finish = () => { channel.port1.close(); clearTimeout(timer); resolve() }
      const timer = setTimeout(finish, 300)
      channel.port1.onmessage = finish
      controller.postMessage({type: 'webpulse:gate', profile, runId, start}, [channel.port2])
    })
  }
}
let control: Promise<boolean> | undefined
export function waitForServiceWorker() {
  control ??= (async () => {
    if (!('serviceWorker' in navigator)) return false
    await navigator.serviceWorker.register('/sw.js', {scope: '/'})
    return new Promise<boolean>(resolve => {
      const check = () => {
        const controller = navigator.serviceWorker.controller
        if (!controller) return
        const channel = new MessageChannel()
        channel.port1.onmessage = event => { channel.port1.close(); finish(event.data === 'webpulse-read-v1') }
        controller.postMessage('webpulse:version', [channel.port2])
      }
      const timer = setTimeout(() => finish(false), 6000)
      function finish(value: boolean) {
        clearTimeout(timer)
        navigator.serviceWorker.removeEventListener('controllerchange', check)
        resolve(value)
      }
      navigator.serviceWorker.addEventListener('controllerchange', check)
      check()
    })
  })().catch(() => false)
  return control.then(ok => { if (!ok) control = undefined; return ok })
}

interface View {
  assets: Asset[]
  snapshotVersion: number
  incidents: Incident[]
  pending: OutboxEntry[]
  state: NetworkState
  forecast: Forecast | null
  events: StateTransition[]
  tier: Tier
  controlled: boolean
  profile: Profile
  error: string | null
  image: string | null
}
const initial: View = {assets: [], snapshotVersion: 0, incidents: [], pending: [], state: 'OPTIMAL',
  forecast: null, events: [], tier: 'raw', controlled: false, profile: 'CLEAN_FIBER', error: null, image: null}
const tierByState: Record<NetworkState, Tier> = {
  OPTIMAL: 'raw', PRE_DEGRADATION: 'balanced', CONSTRAINED: 'micro',
  OFFLINE_AUTONOMOUS: 'micro', RECOVERY_SYNC: 'balanced',
}

export class PulseClient {
  #view = initial
  #listeners = new Set<() => void>()
  #box: Outbox | undefined
  #telemetry: Worker | undefined
  #compute: Worker | undefined
  #observe: (() => void) | undefined
  #scheduler = new RequestScheduler()
  #shutdown = new AbortController()
  #runId = 'default'
  #owner = ''
  #selected: string | undefined
  #drain: Promise<void> | undefined
  #imageTask = 0
  #sequence = 0
  #snapshot: LocalSnapshot | null = null
  #catalogRetryAt = 0
  #predictive = true
  onTransition: ((event: StateTransition) => void) | undefined

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  snapshot = () => this.#view
  #set(next: Partial<View>) {
    this.#view = {...this.#view, ...next}
    for (const listener of this.#listeners) listener()
  }
  #failure(error: unknown) {
    if (!this.#shutdown.signal.aborted) this.#set({error: error instanceof Error ? error.message : String(error)})
  }

  async start(profile: Profile, runId = 'run-' + crypto.randomUUID(), predictive = true, readyRun = false) {
    if (this.#box && runId !== this.#runId && (await this.#box.list()).length) {
      throw new Error('Sync or resolve pending inspection reports before changing the workspace profile.')
    }
    this.stop()
    this.#shutdown = new AbortController()
    this.#scheduler = new RequestScheduler()
    const signal = this.#shutdown.signal
    this.#runId = runId
    this.#predictive = predictive
    this.#owner = crypto.randomUUID()
    this.#set({...initial, profile})
    if (!readyRun) await openRun(profile, runId, predictive ? 'WEBPULSE_PREDICTIVE' : 'BASELINE_REACTIVE')
    const controlled = predictive && await waitForServiceWorker()
    signal.throwIfAborted()
    this.#set({controlled})
    if (predictive) {
      this.#box = new Outbox(browserOperator() + ':' + runId)
      try {
        const cached = await this.#box.getSnapshot()
        signal.throwIfAborted()
        if (cached) this.#accept(cached)
        await this.#refreshQueue()
      } catch (error) { this.#failure(error) }
      signal.throwIfAborted()
      this.#telemetry = new Worker('/workers/telemetry-worker.js')
      this.#compute = new Worker('/workers/compute-worker.js')
      this.#telemetry.onmessage = (message: MessageEvent<TelemetrySample>) => {
        this.#observeSample(message.data)
      }
      this.#telemetry.onerror = () => this.#failure(new Error('Telemetry worker failed to start'))
      this.#observe = observeGoodput(runId, bps => this.#telemetry?.postMessage({type: 'passive', bps}))
      if (!readyRun) this.arm()
    }
    window.addEventListener('online', this.#resume, {signal})
    document.addEventListener('visibilitychange', this.#resume, {signal})
    if (!readyRun) {
      void this.load().catch(error => { if (!signal.aborted && !this.#snapshot) this.#failure(error) })
      void this.#loadIncidents(signal).catch(() => {})
    }
  }

  arm() { this.#telemetry?.postMessage({type: 'start', runId: this.#runId, operatorId: browserOperator()}) }
  selectForPrefetch(assetId: string) { this.#selected = assetId }

  stop() {
    this.#shutdown.abort()
    this.#scheduler.close()
    this.#observe?.()
    this.#telemetry?.terminate()
    this.#compute?.terminate()
    const box = this.#box
    if (box) void (this.#drain ?? Promise.resolve()).finally(() => box.close()).catch(() => {})
    if (this.#view.image) URL.revokeObjectURL(this.#view.image)
    this.#box = undefined
    this.#telemetry = undefined
    this.#compute = undefined
    this.#observe = undefined
    this.#snapshot = null
    this.#catalogRetryAt = 0
    this.#selected = undefined
    this.#drain = undefined
    this.#imageTask++
  }

  #resume = () => {
    if (document.visibilityState === 'visible') {
      this.#telemetry?.postMessage({type: 'poke'})
      if (this.#view.state !== 'OFFLINE_AUTONOMOUS') void this.drain()
    }
  }
  #observeSample({state, forecast, transition}: TelemetrySample) {
    this.#scheduler.setState(state)
    this.#set({state, forecast, tier: tierByState[state],
      ...(transition ? {events: [...this.#view.events, transition].slice(-100)} : {})})
    if (transition) {
      this.onTransition?.(transition)
      if (state === 'PRE_DEGRADATION') {
        void this.load(true).catch(() => {})
        const active = this.#selected ?? this.#view.assets[0]?.id
        const next = this.#view.assets[(this.#view.assets.findIndex(asset => asset.id === active) + 1)]?.id
        for (const id of new Set([active, next])) {
          if (!id) continue
          for (const tier of ['balanced', 'micro'] as const) {
            void this.request(endpoint(id, tier), {}, 'prefetch').then(response => response.arrayBuffer()).catch(() => {})
          }
        }
      }
      if (this.#selected && state !== 'OFFLINE_AUTONOMOUS') void this.inspect(this.#selected).catch(() => {})
    }
    if (!this.#snapshot && forecast.observation.probe === 'success' && performance.now() >= this.#catalogRetryAt) {
      this.#catalogRetryAt = performance.now() + 4000
      void this.load().catch(error => this.#failure(error))
    }
    if (state === 'RECOVERY_SYNC' || (state !== 'OFFLINE_AUTONOMOUS' && this.#view.pending.length > 0)) void this.drain()
  }

  request(path: string, init: RequestInit = {}, cache?: 'prefer' | 'prefetch' | 'bypass') {
    const headers = new Headers(init.headers)
    headers.set('X-Run-Id', this.#runId)
    headers.set('X-Operator-Id', browserOperator())
    if (cache || !this.#predictive) headers.set('X-WebPulse-Cache', cache ?? 'bypass')
    const shutdown = this.#shutdown.signal
    const perform = (signal: AbortSignal) => fetch(path, {cache: "no-store", ...init, headers, signal: AbortSignal.any([
      shutdown, signal, init.signal ?? AbortSignal.timeout(12_000),
    ])})
    // The independent benchmark observer bypasses the application scheduler.
    if (!this.#predictive || headers.get('X-Action-Id')?.startsWith('independent-monitor-') ||
      path.startsWith('/api/v1/chaos/') || path === '/api/v1/metrics') return perform(shutdown)
    const mutation = init.method && init.method !== 'GET'
    const circuit = mutation ? 'write' : path.startsWith('/api/media/') ? 'media' : 'read'
    return this.#scheduler.run(mutation ? 'P0' : 'P1', mutation ? null : path + '|' + (cache ?? ''),
      perform, circuit)
  }
  #accept(snapshot: LocalSnapshot) {
    if (this.#snapshot && this.#snapshot.snapshotVersion > snapshot.snapshotVersion) return
    this.#snapshot = snapshot
    this.#set({...snapshot, error: null})
  }
  async load(prefetch = false) {
    const box = this.#box
    const response = await this.request('/api/v1/assets', {}, prefetch ? 'prefetch' : undefined)
    if (!response.ok) throw new Error('Asset snapshot unavailable (' + response.status + ')')
    const snapshot = snapshotSchema.parse(await response.json())
    await box?.putSnapshot(snapshot)
    if (box === this.#box) this.#accept(snapshot)
    return response
  }
  async #refreshVersion() {
    const box = this.#box
    if (!this.#snapshot) { await this.load(); return }
    const fromVersion = this.#snapshot.snapshotVersion
    const response = await this.request('/api/v1/assets?sinceVersion=' + fromVersion)
    if (response.status === 410) { await this.load(); return }
    if (!response.ok) throw new Error('Delta sync failed (' + response.status + ')')
    const delta = deltaSchema.parse(await response.json())
    if (this.#snapshot.snapshotVersion !== delta.fromVersion || box !== this.#box) return
    const updated = new Map(this.#snapshot.assets.map(asset => [asset.id, asset]))
    for (const asset of delta.upserts) updated.set(asset.id, asset)
    for (const id of delta.deletedIds) updated.delete(id)
    const snapshot = {snapshotVersion: delta.toVersion, assets: [...updated.values()]}
    await box?.putSnapshot(snapshot)
    if (box === this.#box) this.#accept(snapshot)
  }

  mediaUrl = (_id: string) => this.#view.image ?? ''
  inspect = async (id: string) => {
    if (this.#selected !== id && this.#view.image) {
      URL.revokeObjectURL(this.#view.image)
      this.#set({image: null})
    }
    this.#selected = id
    const task = ++this.#imageTask
    const response = await this.request(endpoint(id, this.#view.tier), {},
      this.#view.state === 'OPTIMAL' ? undefined : 'prefer')
    if (!response.ok) throw new Error('Inspection image unavailable')
    const url = URL.createObjectURL(await response.blob())
    if (task !== this.#imageTask) { URL.revokeObjectURL(url); return response }
    if (this.#view.image) URL.revokeObjectURL(this.#view.image)
    this.#set({image: url})
    return response
  }

  query = async (query: AssetQuery): Promise<QueryResult> => {
    if (this.#compute && this.#snapshot && this.#view.state !== 'OPTIMAL') {
      const worker = this.#compute
      const signal = this.#shutdown.signal
      const id = ++this.#sequence
      return new Promise((resolve, reject) => {
        const stop = () => { cleanup(); reject(new Error('Query cancelled')) }
        const timer = setTimeout(stop, 5000)
        const cleanup = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', stop)
          worker.removeEventListener('message', receive)
        }
        const receive = ({data}: MessageEvent<ComputeResponse>) => {
          if (data.id !== id) return
          cleanup()
          if ('error' in data) reject(new Error(data.error))
          else resolve({result: data.result, digest: data.digest, location: 'LOCAL_WORKER'})
        }
        signal.addEventListener('abort', stop, {once: true})
        worker.addEventListener('message', receive)
        worker.postMessage({...this.#snapshot, id, query})
      })
    }
    const params = new URLSearchParams({compute: 'server'})
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value))
    const response = await this.request('/api/v1/assets?' + params, {}, 'bypass')
    if (!response.ok) throw new Error('Remote query unavailable')
    const {digest, ...result} = await response.json() as QueryResult['result'] & {digest: string}
    return {result, digest, location: 'REMOTE'}
  }

  save = async (assetId: string, title: string, description = '', entityId = 'report-' + crypto.randomUUID()) => {
    const box = this.#box
    if (!box) throw new Error('Offline storage is unavailable')
    await box.save({entityId, op: 'create', baseVersion: 0, payload: {assetId, title, description}})
    if (box === this.#box) {
      await this.#refreshQueue()
      this.#telemetry?.postMessage({type: 'reconciled', value: false})
      if (this.#view.state !== 'OFFLINE_AUTONOMOUS') void this.drain()
    }
    return entityId
  }
  resolve = async (key: string, baseVersion: number | null) => {
    await this.#box?.resolve(key, baseVersion)
    await this.#refreshQueue()
    void this.drain()
  }
  async #refreshQueue() {
    const box = this.#box
    const pending = await box?.list()
    if (!pending || box !== this.#box) return
    this.#set({pending})
  }
  drain() {
    const box = this.#box
    if (!box || this.#view.state === 'OFFLINE_AUTONOMOUS') return Promise.resolve()
    if (!this.#drain) {
      const draining = this.#send(box, this.#owner).catch(error => this.#failure(error)).finally(() => {
        if (this.#drain === draining) this.#drain = undefined
      })
      this.#drain = draining
    }
    return this.#drain
  }
  async #loadIncidents(signal: AbortSignal) {
    const response = await this.request('/api/v1/incidents')
    if (!response.ok) return
    const {incidents} = z.object({incidents: z.array(incidentSchema)}).parse(await response.json())
    if (!signal.aborted) this.#set({incidents})
  }
  async #send(box: Outbox, owner: string) {
    if (!await box.lease(owner)) return
    try {
      const pending = await box.list()
      if (box !== this.#box) return
      const batch = pending.filter(entry => entry.status === 'pending' &&
        !pending.some(prior => prior.status === 'conflict' && prior.entityId === entry.entityId)).slice(0, 10)
      if (batch.length) {
        const {body, headers} = await encodeBatch(batch.map(({status: _status, currentVersion: _version, ...entry}) => entry),
          this.#view.state !== 'OPTIMAL')
        if (box !== this.#box) return
        const response = await this.request('/api/v1/sync/batch', {method: 'POST', body, headers})
        if (response.status === 409) {
          const conflict = conflictSchema.parse(await response.json())
          await box.conflict(conflict.operationKey, owner, conflict.currentVersion)
        } else if (response.ok) {
          const {receipts} = receiptSchema.parse(await response.json())
          await box.acknowledge(receipts.map(receipt => receipt.operationKey), owner)
          if (box === this.#box) await this.#refreshVersion()
        } else throw new Error('Sync pending (' + response.status + ')')
      }
      await this.#refreshQueue()
      if (box !== this.#box) return
      if (batch.length || this.#view.state === 'RECOVERY_SYNC') {
        await this.#loadIncidents(this.#shutdown.signal)
      }
      if (box === this.#box) this.#telemetry?.postMessage({type: 'reconciled', value: this.#view.pending.length === 0})
    } finally { await box.release(owner) }
  }
}

export function usePulse() {
  const client = useMemo(() => new PulseClient(), [])
  const view = useSyncExternalStore(client.subscribe, client.snapshot, () => initial)
  useEffect(() => {
    const selection = z.object({profile: z.enum(profiles), runId: z.string()})
    let profile: Profile = 'CLEAN_FIBER'
    let runId = 'default'
    try {
      const prior = selection.safeParse(JSON.parse(localStorage.getItem('webpulse-workspace') ?? 'null'))
      if (prior.success) ({profile, runId} = prior.data)
    } catch { /* Storage may be blocked in a restricted browsing context. */ }
    void client.start(profile, runId).catch(() => {})
    return () => client.stop()
  }, [client])
  return {...view, inspect: client.inspect, query: client.query, save: client.save, resolve: client.resolve,
    mediaUrl: client.mediaUrl, start: async (profile: Profile) => {
      const runId = 'run-' + crypto.randomUUID()
      await client.start(profile, runId)
      try { localStorage.setItem('webpulse-workspace', JSON.stringify({profile, runId})) }
      catch { /* The current workspace remains usable without localStorage. */ }
    }}
}
