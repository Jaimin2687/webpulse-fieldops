import type { NetworkState } from '@webpulse/pulse-core'

export type Lane = 0 | 1 | 2 | 'P0' | 'P1' | 'P2'
type Priority = 0 | 1 | 2
const priorityOf = (lane: Lane): Priority => lane === 0 || lane === 'P0' ? 0 : lane === 1 || lane === 'P1' ? 1 : 2

export class SchedulerError extends Error {
  constructor(readonly reason: 'SHED' | 'FULL' | 'CIRCUIT_OPEN' | 'CLOSED') {
    super(reason)
  }
}

function isolated<T>(promise: Promise<T>): Promise<T> {
  return promise.then(value => value instanceof Response ? value.clone() as T : value)
}

interface Job {
  priority: Priority
  execute: () => void
  reject: (reason: unknown) => void
}
interface Breaker {
  failures: number
  until: number
  halfOpen: boolean
}
const laneCapacity = [1, 3, 1] as const
const queueCapacity = [16, 24, 8] as const

export class RequestScheduler {
  readonly #active = [new Set<AbortController>(), new Set<AbortController>(), new Set<AbortController>()] as const
  readonly #queue: Job[] = []
  readonly #shared = new Map<string, Promise<unknown>>()
  readonly #breakers = new Map<string, Breaker>()
  #state: NetworkState = 'OPTIMAL'
  #closed = false

  setState(state: NetworkState): void {
    this.#state = state
    if (state !== 'OPTIMAL') {
      for (const controller of this.#active[2]) controller.abort()
      for (let index = this.#queue.length - 1; index >= 0; index--) {
        const job = this.#queue[index]!
        if (job.priority === 2) {
          this.#queue.splice(index, 1)
          job.reject(new SchedulerError('SHED'))
        }
      }
    }
    this.#drain()
  }

  run<T>(lane: Lane, key: string | null, task: (signal: AbortSignal) => Promise<T>, circuit?: string): Promise<T> {
    const priority = priorityOf(lane)
    if (this.#closed) return Promise.reject(new SchedulerError('CLOSED'))
    if (priority === 2 && this.#state !== 'OPTIMAL') return Promise.reject(new SchedulerError('SHED'))
    const sharedKey = key === null ? null : priority + ':' + key
    if (sharedKey !== null) {
      const existing = this.#shared.get(sharedKey)
      if (existing) return isolated(existing as Promise<T>)
    }
    if (this.#queue.filter(job => job.priority === priority).length >= queueCapacity[priority]) {
      return Promise.reject(new SchedulerError('FULL'))
    }
    const promise = new Promise<T>((resolve, reject) => {
      this.#queue.push({
        priority, reject,
        execute: () => {
          const controller = new AbortController()
          this.#active[priority].add(controller)
          void this.#execute(circuit, task, controller).then(resolve, reject).finally(() => {
            this.#active[priority].delete(controller)
            this.#drain()
          })
        },
      })
    })
    if (sharedKey !== null) {
      this.#shared.set(sharedKey, promise)
      const forget = () => { this.#shared.delete(sharedKey) }
      void promise.then(forget, forget)
    }
    this.#drain()
    return sharedKey === null ? promise : isolated(promise)
  }

  async #execute<T>(circuit: string | undefined, task: (signal: AbortSignal) => Promise<T>, controller: AbortController) {
    const breaker = circuit === undefined ? undefined : this.#breaker(circuit)
    if (breaker && (breaker.halfOpen || breaker.until > performance.now())) throw new SchedulerError('CIRCUIT_OPEN')
    if (breaker && breaker.until > 0) breaker.halfOpen = true
    try {
      const result = await task(controller.signal)
      if (breaker && result instanceof Response && result.status >= 500) this.#fail(breaker)
      else if (breaker) {
        breaker.failures = 0
        breaker.until = 0
      }
      return result
    } catch (error) {
      if (breaker && !controller.signal.aborted) this.#fail(breaker)
      throw error
    } finally {
      if (breaker) breaker.halfOpen = false
    }
  }

  #breaker(circuit: string) {
    const found = this.#breakers.get(circuit)
    if (found) return found
    if (this.#breakers.size >= 32) return undefined
    const breaker: Breaker = { failures: 0, until: 0, halfOpen: false }
    this.#breakers.set(circuit, breaker)
    return breaker
  }

  #fail(breaker: Breaker) {
    breaker.failures++
    if (breaker.failures >= 3) {
      const interval = Math.min(15000, 500 * 2 ** Math.min(8, breaker.failures - 3))
      breaker.until = performance.now() + interval * (0.75 + 0.5 * Math.random())
    }
  }

  #drain() {
    if (this.#closed) return
    for (const priority of [0, 1, 2] as const) {
      while (this.#active[priority].size < laneCapacity[priority]) {
        const index = this.#queue.findIndex(job => job.priority === priority)
        if (index === -1) break
        this.#queue.splice(index, 1)[0]!.execute()
      }
    }
  }

  close() {
    this.#closed = true
    for (const lane of this.#active) for (const controller of lane) controller.abort()
    for (const job of this.#queue.splice(0)) job.reject(new SchedulerError('CLOSED'))
  }
}
