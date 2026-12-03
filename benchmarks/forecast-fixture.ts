import {impairment} from '@webpulse/chaos-engine'
import type {Profile} from '@webpulse/chaos-engine'
import {Forecaster, NetworkController} from '@webpulse/pulse-core'

export function drive(profile: Profile) {
  const forecast = new Forecaster()
  const controller = new NetworkController()
  const events = []
  for (let atMs = 0; atMs < 60_000; atMs += 1000) {
    const sample = impairment(profile, atMs, 42026)
    const evidence = sample.blackout
      ? forecast.observe({atMs, probe: 'error'})
      : forecast.observe({atMs, probe: 'success', rttMs: Math.max(35, sample.rttMs),
        ...(sample.bitsPerSecond === null ? {} : {bps: sample.bitsPerSecond})})
    const event = controller.update(evidence, true)
    if (event) events.push(event)
  }
  return events
}

