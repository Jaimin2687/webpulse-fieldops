import { Forecaster, NetworkController } from '@webpulse/pulse-core'
import type { Forecast, NetworkState, Observation, StateTransition } from '@webpulse/pulse-core'
import { z } from 'zod'

const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), runId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    operatorId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional() }),
  z.object({ type: z.literal('passive'), bps: z.number().positive().max(1e15) }),
  z.object({ type: z.literal('reconciled'), value: z.boolean() }),
  z.object({ type: z.literal('poke') }),
  z.object({ type: z.literal('stop') }),
])
export type TelemetryMessage = z.infer<typeof action>
export interface TelemetrySample {
  type: 'sample'
  state: NetworkState
  forecast: Forecast
  transition: StateTransition | null
}

const periods: Record<NetworkState, number> = {
  OPTIMAL: 1000, PRE_DEGRADATION: 2000, CONSTRAINED: 4000,
  OFFLINE_AUTONOMOUS: 3000, RECOVERY_SYNC: 1000,
}

let timer: ReturnType<typeof setTimeout> | undefined
let active: AbortController | undefined
let generation = 0
let tick: (() => Promise<void>) | undefined
let passive: { bps: number; received: number } | undefined
let reconciled = false

function stop() {
  generation++
  active?.abort()
  clearTimeout(timer)
  tick = undefined
  passive = undefined
  reconciled = false
}

function begin(runId: string, operatorId: string) {
  stop()
  const run = generation
  const forecaster = new Forecaster()
  const controller = new NetworkController()
  let sequence = 0
  let lastBucket = -1

  tick = async () => {
    if (active || generation !== run) return
    const beginAt = performance.now()
    const abort = new AbortController()
    active = abort
    const deadline = setTimeout(() => abort.abort(), 3000)
    const seq = ++sequence
    let evidence: Omit<Observation, 'atMs'> = { probe: 'error' }
    try {
      const response = await fetch('/api/v1/pulse/probe?seq=' + seq, {
        cache: 'no-store', signal: abort.signal, headers: { 'X-Run-Id': runId, 'X-Operator-Id': operatorId },
      })
      if (response.ok && (await response.arrayBuffer()).byteLength === 64) {
        evidence = { probe: 'success', rttMs: performance.now() - beginAt }
      } else if (response.headers.has('x-request-id') || response.status < 500) {
        // An HTTP response confirms link availability while counting a failed attempt.
        evidence = { outcomes: ['failure'] }
      }
    } catch {
      if (abort.signal.aborted) evidence = { probe: 'timeout' }
    } finally {
      clearTimeout(deadline)
      if (active === abort) active = undefined
    }
    if (generation !== run) return
    const now = performance.now()
    const bucket = Math.floor(now / 1000)
    if (bucket !== lastBucket) {
      const latest = passive
      passive = undefined
      const forecast = forecaster.observe({
        ...evidence, atMs: now,
        ...(latest && now - latest.received <= 6000 ? { bps: latest.bps } : {}),
      })
      const transition = controller.update(forecast, reconciled)
      const sample: TelemetrySample = { type: 'sample', state: controller.state, forecast, transition }
      self.postMessage(sample)
      lastBucket = bucket
    }
    const jitter = controller.state === 'OFFLINE_AUTONOMOUS' ? (seq % 5) * 50 : 0
    timer = setTimeout(() => { void tick?.() }, Math.max(50, beginAt + periods[controller.state] + jitter - now))
  }
  // The previous generation may still be unwinding a cancelled fetch.
  active = undefined
  void tick()
}

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  const parsed = action.safeParse(event.data)
  if (!parsed.success) return
  const message = parsed.data
  switch (message.type) {
    case 'start': begin(message.runId, message.operatorId ?? 'Operator-01'); break
    case 'passive': passive = { bps: message.bps, received: performance.now() }; break
    case 'reconciled': reconciled = message.value; break
    case 'poke':
      if (active) break
      clearTimeout(timer)
      void tick?.()
      break
    case 'stop': stop(); break
  }
})
