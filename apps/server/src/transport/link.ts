import { dropsRequest, impairment, nextBlackout, type Overrides, type Profile } from '@webpulse/chaos-engine'

const burst = 4096
const maxConcurrent = 64
const never = Number.POSITIVE_INFINITY

export class TransportError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
  }
}

interface Ticket {
  signal: AbortSignal
  readyAt: number
  bytes: number
  resolve: (bytes: number) => void
  reject: (error: Error) => void
}

/** One scheduler for latency deadlines, blackout onset and all download credits of a run. */
export class Link {
  readonly startedMs: number
  private credits = burst
  private lastTick: number
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly active = new Set<AbortController>()
  private queue: Ticket[] = []

  constructor(readonly profile: Profile, readonly seed: number, readonly overrides: Overrides = {},
    private readonly now = () => performance.now()) {
    this.startedMs = this.now()
    this.lastTick = this.startedMs
  }

  elapsed() { return this.now() - this.startedMs }
  settings() { return { ...impairment(this.profile, this.elapsed(), this.seed), ...this.overrides } }
  get busy() { return this.active.size > 0 }

  open(logicalId: string) {
    this.pump()
    const config = this.settings()
    if (config.blackout || dropsRequest(this.seed, this.elapsed(), logicalId, config.dropProbability)) {
      throw new TransportError(503, 'Link unavailable')
    }
    if (this.active.size >= maxConcurrent) throw new TransportError(429, 'Run concurrency limit')
    const controller = new AbortController()
    this.active.add(controller)
    controller.signal.addEventListener('abort', () => {
      this.active.delete(controller)
      this.queue = this.queue.filter(ticket => {
        if (ticket.signal !== controller.signal) return true
        ticket.reject(new TransportError(503, 'Transfer interrupted'))
        return false
      })
      this.schedule()
    }, { once: true })
    this.schedule()
    return controller
  }

  delay(ms: number, signal: AbortSignal) { return this.enqueue(0, this.now() + ms, signal) }
  grant(bytes: number, signal: AbortSignal) { return this.enqueue(bytes, 0, signal) }

  private enqueue(bytes: number, readyAt: number, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<number>((resolve, reject) => {
      this.queue.push({ signal, readyAt, bytes, resolve, reject })
      this.pump()
    })
  }

  private pump() {
    const now = this.now()
    const config = this.settings()
    const blackoutAt = this.startedMs + nextBlackout(this.profile, this.lastTick - this.startedMs)
    if (config.blackout || (this.overrides.blackout === undefined && blackoutAt <= now)) {
      for (const controller of this.active) controller.abort()
    }
    const rate = config.bitsPerSecond
    if (rate !== null) this.credits = Math.min(burst, this.credits + (now - this.lastTick) * rate / 8000)
    this.lastTick = now
    const remaining: Ticket[] = []
    let creditBlocked = false
    for (const ticket of this.queue) {
      if (ticket.readyAt > now) {
        remaining.push(ticket)
        continue
      }
      const count = this.chunk(ticket.bytes, rate)
      if (count > 0 && rate !== null && (creditBlocked || count > this.credits)) {
        remaining.push(ticket)
        creditBlocked = true
        continue
      }
      if (rate !== null) this.credits -= count
      ticket.resolve(count)
    }
    this.queue = remaining
    this.schedule()
  }

  private chunk(bytes: number, rate: number | null) {
    if (rate === null) return bytes
    return Math.min(bytes, burst, Math.max(1, Math.ceil(rate * 0.025 / 8)))
  }

  private schedule() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.busy) return
    const now = this.now()
    const rate = this.settings().bitsPerSecond
    let deadline = this.overrides.blackout === undefined
      ? this.startedMs + nextBlackout(this.profile, this.elapsed()) : never
    let nextGrant = false
    for (const ticket of this.queue) {
      if (ticket.bytes === 0) deadline = Math.min(deadline, ticket.readyAt)
      else if (!nextGrant) {
        const needed = this.chunk(ticket.bytes, rate) - this.credits
        deadline = Math.min(deadline, rate === null ? now : this.lastTick + Math.max(0, needed) * 8000 / rate)
        nextGrant = true
      }
    }
    if (Number.isFinite(deadline)) {
      this.timer = setTimeout(() => this.pump(), Math.max(1, Math.ceil(deadline - now)))
    }
  }

  close() {
    for (const controller of this.active) controller.abort()
    clearTimeout(this.timer)
  }
}
