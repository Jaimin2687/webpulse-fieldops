import {expect, it, vi} from 'vitest'
import {Link} from '../src/transport/link.js'

it('shares burst credits and cancels an in-flight transfer at scheduled blackout', async () => {
  vi.useFakeTimers()
  const link = new Link('ELEVATOR_FLAP', 42026, {bitsPerSecond: 80000}, Date.now)
  try {
    await vi.advanceTimersByTimeAsync(11_990)
    const first = link.open('first')
    const second = link.open('second')
    for (let chunk = 0; chunk < 16; chunk++) {
      expect(await link.grant(250, first.signal)).toBe(250)
    }
    const waiting = link.grant(250, second.signal).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(20)
    expect(await waiting).toMatchObject({message: 'Transfer interrupted'})
    expect(first.signal.aborted && second.signal.aborted).toBe(true)
    expect(link.busy).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    link.close()
    vi.useRealTimers()
  }
})
