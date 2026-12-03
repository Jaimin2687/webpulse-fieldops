import { expect, it, vi } from 'vitest'
import { RequestScheduler } from './scheduler'

it('coalesces in-flight reads while giving each caller an independent body', async () => {
  const scheduler = new RequestScheduler()
  const task = vi.fn(async () => new Response('snapshot'))
  const responses = await Promise.all([scheduler.run(1, 'snapshot', task), scheduler.run(1, 'snapshot', task)])
  expect(task).toHaveBeenCalledTimes(1)
  expect(await Promise.all(responses.map(value => value.text()))).toEqual(['snapshot', 'snapshot'])
})

it('sheds pending and running background work without blocking critical flow', async () => {
  const scheduler = new RequestScheduler()
  const started = scheduler.run(2, null, signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  const queued = scheduler.run(2, null, async () => new Response())
  const outcomes = Promise.allSettled([started, queued])
  scheduler.setState('PRE_DEGRADATION')
  expect((await outcomes).map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
  await expect(scheduler.run(0, null, async () => 'saved')).resolves.toBe('saved')
})

it('opens a circuit after measured failures', async () => {
  const scheduler = new RequestScheduler()
  const bad = vi.fn(async () => new Response(null, { status: 503 }))
  for (let i = 0; i < 3; i++) {
    expect((await scheduler.run(0, null, bad, 'sync')).status).toBe(503)
  }
  await expect(scheduler.run(0, null, bad, 'sync')).rejects.toMatchObject({ reason: 'CIRCUIT_OPEN' })
  expect(bad).toHaveBeenCalledTimes(3)
})
