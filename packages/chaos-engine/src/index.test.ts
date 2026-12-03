import { describe, expect, it } from 'vitest'
import { dropsRequest, impairment, nextBlackout, sample } from './index.js'

describe('versioned profiles', () => {
  it('ramps on the specified monotonic clock boundaries', () => {
    const at = (t: number) => impairment('COMMUTER_TUNNEL', t, 42026)
    expect(at(-1)).toEqual(at(10_000))
    expect(at(19_000)).toEqual({ rttMs: 717.5, bitsPerSecond: 25_040_000, dropProbability: 0, blackout: false })
    expect(at(27_999).blackout).toBe(false)
    expect(at(28_000)).toEqual({ rttMs: 1400, bitsPerSecond: 80_000, dropProbability: 0, blackout: true })
    expect(at(39_999).blackout).toBe(true)
    expect(at(40_000).blackout).toBe(false)
    expect(at(45_000)).toEqual(at(19_000))
    expect(at(60_000)).toEqual(at(0))
    expect(nextBlackout('COMMUTER_TUNNEL', 0)).toBe(28_000)
    expect(nextBlackout('COMMUTER_TUNNEL', 28_000)).toBe(Infinity)
  })
  it('has bounded keyed jitter and stable independent drop decisions', () => {
    const first = impairment('CONGESTED_CELL_3G', 1000, 7)
    expect(first).toEqual(impairment('CONGESTED_CELL_3G', 1249, 7))
    expect(first).not.toEqual(impairment('CONGESTED_CELL_3G', 1250, 7))
    expect(first.rttMs).toBeGreaterThanOrEqual(200)
    expect(first.rttMs).toBeLessThan(500)
    expect(first.bitsPerSecond).toBe(120_000)
    const outcomes = Array.from({ length: 5000 }, (_, i) => dropsRequest(42026, 1000, String(i), .15))
    const rate = outcomes.filter(Boolean).length / outcomes.length
    expect(rate).toBeGreaterThan(.12)
    expect(rate).toBeLessThan(.18)
    expect(dropsRequest(42026, 1000, '31', .15)).toBe(outcomes[31])
    expect(sample(1, 'same')).not.toBe(sample(2, 'same'))
  })
  it('starts and ends each micro-outage on a half-open interval', () => {
    for (const start of [12_000, 18_000, 24_000, 30_000, 36_000]) {
      expect(nextBlackout('ELEVATOR_FLAP', start - 1)).toBe(start)
      expect(impairment('ELEVATOR_FLAP', start - 1, 1).blackout).toBe(false)
      expect(impairment('ELEVATOR_FLAP', start, 1).blackout).toBe(true)
      expect(impairment('ELEVATOR_FLAP', start + 1000, 1).blackout).toBe(false)
    }
    expect(nextBlackout('ELEVATOR_FLAP', 36_000)).toBe(Infinity)
    expect(nextBlackout('CLEAN_FIBER', 0)).toBe(Infinity)
    expect(impairment('CLEAN_FIBER', 1000, 1)).toEqual({
      rttMs: 0, bitsPerSecond: null, dropProbability: 0, blackout: false,
    })
  })
})
