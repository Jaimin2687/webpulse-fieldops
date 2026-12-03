import type {Profile} from '@webpulse/chaos-engine'
import type {StateTransition} from '@webpulse/pulse-core'
import {endpoint, openRun, PulseClient, waitForServiceWorker} from '../engine/pulse-client'

type Mode = 'BASELINE_REACTIVE' | 'WEBPULSE_PREDICTIVE'
type Event = {
  runId: string; mode: Mode; actionId: string; phase: string; scheduledMs: number; startedMs: number;
  endedMs: number; latencyMs: number; status: 'ok' | 'error'; cacheHit: boolean;
  computeLocation: 'REMOTE' | 'LOCAL_WORKER' | null; encodedBytes: number | null; error: string | null
}
export interface BenchmarkRun {
  mode: Mode; p50Ms: number | null; p95Ms: number | null; committed: number;
  prefetchHits: number; eligibleReads: number; bytes: number; events: Event[];
  warningSeconds: number | null; leadToBreachSeconds: number | null; leadToBlackoutSeconds: number | null;
  failures: number; completed: number; breachedAtSeconds: number | null; forecastErrorSeconds: number | null
}
export interface BenchmarkReport {
  profile: Profile; seed: number; baseline: BenchmarkRun; predictive: BenchmarkRun; savingsPercent: number | null
}
const waits = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms)))
const times = [12, 16, 20, 24, 30, 33, 36, 39, 42, 46]
const description = 'Pole and grounding visual check'
const title = (number: number) => 'Guided inspection report ' + (number + 1)
const id = (number: number) => 'judge-report-' + (number + 1)
function operationKey(number: number) {
  return '019406d3-35be-7000-8000-' + String(number + 1).padStart(12, '0')
}
async function checked(response: Response) {
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response
}

async function workload(profile: Profile, mode: Mode, tick: (seconds: number) => void): Promise<BenchmarkRun> {
  const predictive = mode === 'WEBPULSE_PREDICTIVE'
  const runId = 'judge-' + crypto.randomUUID()
  const client = new PulseClient()
  const events: Event[] = []
  let warning: {at: number; estimate: number | null} | null = null
  let breached: number | null = null
  let probeBytes = 0
  await client.start(profile, runId, predictive, true)
  const arm = performance.now()
  await openRun(profile, runId, mode)
  const start = (arm + performance.now()) / 2
  client.arm()
  const offset = () => performance.now() - start
  const at = async (second: number) => { await waits(second * 1000 - offset()) }
  const phase = (seconds: number) => seconds < 10 ? 'stable' : seconds < 28 ? 'degrading' : seconds < 40 ? 'outage' : 'recovery'
  const addWarning = (event: StateTransition) => {
    if (!warning && event.to === 'PRE_DEGRADATION' && (event.evidence.predictedDegradationSeconds ?? 0) > 0) {
      warning = {at: offset() / 1000, estimate: event.evidence.predictedDegradationSeconds}
    }
  }
  client.onTransition = addWarning
  const statusTimer = setInterval(() => tick(Math.min(60, offset() / 1000)), 150)
  const actions: Promise<void>[] = []
  function action(second: number, actionId: string, task: (headers: HeadersInit) => Promise<{
    cacheHit?: boolean; computeLocation?: Event['computeLocation']; encodedBytes?: number | null
  } | void>) {
    actions.push((async () => {
      await at(second)
      const startedMs = offset()
      const record: Event = {runId, mode, actionId, phase: phase(second), scheduledMs: second * 1000,
        startedMs, endedMs: startedMs, latencyMs: 0, status: 'ok', cacheHit: false,
        computeLocation: null, encodedBytes: null, error: null}
      try { Object.assign(record, await task({'X-Action-Id': actionId})) }
      catch (error) { record.status = 'error'; record.error = error instanceof Error ? error.message : String(error) }
      record.endedMs = offset()
      record.latencyMs = record.endedMs - startedMs
      events.push(record)
    })())
  }
  try {
    const image = async (headers: HeadersInit, asset: string) => {
      client.selectForPrefetch(asset)
      const state = client.snapshot()
      const response = await checked(await client.request(endpoint(asset, state.tier), {headers},
        state.state === 'OPTIMAL' ? undefined : 'prefer'))
      await response.arrayBuffer()
      return {cacheHit: response.headers.get('X-WebPulse-Cache') === 'PREFETCH_HIT',
        encodedBytes: Number(response.headers.get('Content-Length')) || null}
    }
    const query = async () => {
      const result = await client.query({region: 'Coastal', minAnomalyScore: 250})
      return {computeLocation: result.location}
    }
    action(0, 'assets', async () => { await client.load() })
    action(2, 'image-1', headers => image(headers, 'asset-001'))
    action(6, 'query-1', query)
    action(14, 'image-2', headers => image(headers, 'asset-002'))
    action(26, 'query-2', query)
    action(29, 'image-3', headers => image(headers, 'asset-002'))
    action(31, 'query-3', query)
    action(48, 'image-4', headers => image(headers, 'asset-001'))
    for (const [index, second] of times.entries()) {
      action(second, id(index), async headers => {
        const assetId = 'asset-002'
        if (predictive) { await client.save(assetId, title(index), description, id(index)); return }
        const body = JSON.stringify({entityId: id(index), clientSeq: index + 1, baseVersion: 0,
          payload: {assetId, title: title(index), description}})
        const send = (attempt: number) => client.request('/api/v1/incidents', {method: 'POST', body,
          headers: {...headers, 'X-Attempt': String(attempt), 'Content-Type': 'application/json',
            'X-Idempotency-Key': operationKey(index)}, signal: AbortSignal.timeout(3000)})
        try { await checked(await send(1)) }
        catch { await waits(350); await checked(await send(2)) }
      })
    }
    const monitor = (async () => {
      for (let second = 0; second < 60; second++) {
        await at(second)
        const sent = offset()
        try {
          const probe = await checked(await client.request('/api/v1/pulse/probe?seq=' + (10_000 + second), {
            headers: {'X-Action-Id': 'independent-monitor-' + second}, signal: AbortSignal.timeout(950),
          }, 'bypass'))
          const bytes = (await probe.arrayBuffer()).byteLength
          probeBytes += bytes
          if (breached === null && offset() - sent >= 600) breached = sent / 1000
        } catch {
          if (breached === null) breached = sent / 1000
        }
      }
    })()
    await at(60)
    tick(60)
    const ledger = await client.request('/api/v1/chaos/ledger')
    const data = await (await checked(ledger)).json() as {incidents?: {entityId: string; title: string; assetId: string; description: string; severity: string}[]}
    const committed = times.filter((_, index) => data.incidents?.filter(item =>
      item.entityId === id(index) && item.title === title(index) && item.assetId === 'asset-002' &&
      item.description === description && item.severity === 'medium').length === 1).length
    const metrics = await (await checked(await client.request('/api/v1/metrics'))).json() as {
      encodedInboundBytes: number; encodedOutboundBytes: number
    }
    await Promise.allSettled([...actions, monitor])
    const successful = events.filter(event => event.status === 'ok').map(event => event.latencyMs).sort((a, b) => a - b)
    const quantile = (p: number) => successful[Math.ceil(p * successful.length) - 1] ?? null
    const media = events.filter(event => event.actionId.startsWith('image-') && event.scheduledMs >= 10_000 && event.scheduledMs < 40_000)
    const forecast = warning as {at: number; estimate: number | null} | null
    return {mode, committed, p50Ms: quantile(.5), p95Ms: quantile(.95), prefetchHits: media.filter(event => event.cacheHit).length,
      eligibleReads: media.length, bytes: Math.max(0, metrics.encodedInboundBytes + metrics.encodedOutboundBytes - probeBytes),
      warningSeconds: forecast?.at ?? null, breachedAtSeconds: breached,
      leadToBreachSeconds: forecast && breached !== null ? breached - forecast.at : null,
      forecastErrorSeconds: forecast && forecast.estimate !== null && breached !== null ? forecast.at + forecast.estimate - breached : null,
      leadToBlackoutSeconds: forecast && profile === 'COMMUTER_TUNNEL' ? 28 - forecast.at : null,
      events: events.sort((a, b) => a.scheduledMs - b.scheduledMs), failures: events.length - successful.length, completed: successful.length}
  } finally {
    clearInterval(statusTimer)
    client.stop()
  }
}

export async function runBenchmark(profile: Profile, onTick: (elapsedSeconds: number) => void, options?: {serial?: boolean; reverse?: boolean}): Promise<BenchmarkReport> {
  if (!await waitForServiceWorker()) throw new Error('The Service Worker must control this page before starting the benchmark.')
  let baseline: BenchmarkRun
  let predictive: BenchmarkRun
  if (options?.serial) {
    if (options.reverse) {
      predictive = await workload(profile, 'WEBPULSE_PREDICTIVE', onTick)
      baseline = await workload(profile, 'BASELINE_REACTIVE', t => onTick(60 + t))
    } else {
      baseline = await workload(profile, 'BASELINE_REACTIVE', onTick)
      predictive = await workload(profile, 'WEBPULSE_PREDICTIVE', t => onTick(60 + t))
    }
  } else {
    ;[baseline, predictive] = await Promise.all([
      workload(profile, 'BASELINE_REACTIVE', () => {}),
      workload(profile, 'WEBPULSE_PREDICTIVE', onTick),
    ])
  }
  return {profile, seed: 42026, baseline, predictive,
    savingsPercent: baseline.bytes ? 100 * (baseline.bytes - predictive.bytes) / baseline.bytes : null}
}
