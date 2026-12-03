import {expect, it} from 'vitest'
import {drive} from './forecast-fixture.js'

it('warns 10–15 seconds before the deterministic tunnel blackout', () => {
  const events = drive('COMMUTER_TUNNEL')
  const warning = events.find(event => event.to === 'PRE_DEGRADATION')
  const lead = 28_000 - (warning?.atMs ?? Number.POSITIVE_INFINITY)
  expect(lead).toBeGreaterThanOrEqual(10_000)
  expect(lead).toBeLessThanOrEqual(15_000)
  expect(events.some(event => event.to === 'OFFLINE_AUTONOMOUS')).toBe(true)
})
it('holds steady under clean and isolated elevator micro-outage fixtures', () => {
  expect(drive('CLEAN_FIBER')).toEqual([])
  expect(drive('ELEVATOR_FLAP').map(event => event.to)).toEqual(['CONSTRAINED', 'RECOVERY_SYNC', 'OPTIMAL'])
})
