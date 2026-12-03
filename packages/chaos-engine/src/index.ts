/** Revisions identify the mathematical fixture, independent of scheduler jitter. */
export const profileRevision = 1
export const profiles = ['CLEAN_FIBER', 'COMMUTER_TUNNEL', 'CONGESTED_CELL_3G', 'ELEVATOR_FLAP'] as const
export type Profile = (typeof profiles)[number]
export interface Impairment {
  readonly rttMs: number
  readonly bitsPerSecond: number | null
  readonly dropProbability: number
  readonly blackout: boolean
}

export type Overrides = Partial<Impairment>

const tunnelBefore = 10_000
const tunnelBlackout = 28_000
const tunnelRecovery = 40_000
const tunnelClear = 50_000
const elevatorStarts = [12_000, 18_000, 24_000, 30_000, 36_000]
const noImpairment: Impairment = Object.freeze({
  rttMs: 0, bitsPerSecond: null, dropProbability: 0, blackout: false,
})

/** Stateless Mulberry32 output keyed by a reproducible event instead of arrival order. */
export function sample(seed: number, key: string): number {
  let hash = (2166136261 ^ seed) >>> 0
  for (let i = 0; i < key.length; i++) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  }
  let value = (hash + 0x6d2b79f5) | 0
  value = Math.imul(value ^ (value >>> 15), value | 1)
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}

export function impairment(profile: Profile, elapsedMs: number, seed: number): Impairment {
  const t = Math.max(0, elapsedMs)
  switch (profile) {
    case 'CLEAN_FIBER':
      return noImpairment
    case 'COMMUTER_TUNNEL': {
      const rising = (t - tunnelBefore) / (tunnelBlackout - tunnelBefore)
      const falling = (tunnelClear - t) / (tunnelClear - tunnelRecovery)
      const severity = Math.max(0, Math.min(1, rising, falling))
      return {
        rttMs: 35 + 1365 * severity,
        bitsPerSecond: 50_000_000 - 49_920_000 * severity,
        dropProbability: 0,
        blackout: t >= tunnelBlackout && t < tunnelRecovery,
      }
    }
    case 'CONGESTED_CELL_3G':
      return {
        rttMs: 200 + 300 * sample(seed, 'jitter/' + Math.floor(t / 250)),
        bitsPerSecond: 120_000, dropProbability: 0.15, blackout: false,
      }
    case 'ELEVATOR_FLAP':
      return {
        rttMs: 100, bitsPerSecond: null, dropProbability: 0,
        blackout: elevatorStarts.some(start => t >= start && t < start + 1000),
      }
  }
}

export function nextBlackout(profile: Profile, afterMs: number): number {
  if (profile === 'COMMUTER_TUNNEL' && afterMs < tunnelBlackout) return tunnelBlackout
  if (profile === 'ELEVATOR_FLAP') return elevatorStarts.find(start => start > afterMs) ?? Infinity
  return Infinity
}

export function dropsRequest(seed: number, elapsedMs: number, logicalId: string, probability: number): boolean {
  return sample(seed, 'drop/' + Math.floor(elapsedMs / 250) + '/' + logicalId) < probability
}
