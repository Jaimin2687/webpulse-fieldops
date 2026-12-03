import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { profileRevision, profiles } from '@webpulse/chaos-engine'
import { chooseCoding, encode } from './coding.js'
import { Link, TransportError } from './link.js'
import { Metrics } from './metrics.js'

const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
const settingsSchema = z.strictObject({
  rttMs: z.number().min(0).max(10_000).optional(),
  bitsPerSecond: z.number().int().min(1000).max(1_000_000_000).nullable().optional(),
  dropProbability: z.number().min(0).max(1).optional(),
  blackout: z.boolean().optional(),
})
const sessionSchema = z.strictObject({
  profile: z.enum(profiles), seed: z.number().int().min(0).max(0xffffffff),
  mode: z.enum(['BASELINE_REACTIVE', 'WEBPULSE_PREDICTIVE']),
  runId: identifier, overrides: settingsSchema.optional(),
})

type SessionConfig = z.infer<typeof sessionSchema>
interface Session {
  config: SessionConfig
  id: string
  touched: number
  link: Link
  metrics: Metrics
}
interface Context {
  session: Session
  start: number
  chaosMs: number
  controller?: AbortController
}
const contexts = new WeakMap<FastifyRequest, Context>()
const sessionRoute = '/api/v1/chaos/session'
const metricsRoute = '/api/v1/metrics'

export function recordReplay(request: FastifyRequest, count: number) {
  const ctx = contexts.get(request)
  if (ctx) ctx.session.metrics.replays += count
}

function scope(request: FastifyRequest) {
  const operator = identifier.safeParse(request.headers['x-operator-id'] ?? 'Operator-01')
  const run = identifier.safeParse(request.headers['x-run-id'] ?? 'default')
  if (!operator.success || !run.success) throw new TransportError(400, 'Invalid run or operator identifier')
  return { key: operator.data + ':' + run.data, runId: run.data }
}

function describe(session: Session) {
  return { ...session.config, sessionId: session.id, profileRevision,
    elapsedMs: session.link.elapsed(), serverStartMonotonicMs: session.link.startedMs, impairment: session.link.settings() }
}

/** Install on the same Fastify context as all data routes, before other parsing hooks. */
export function mountTransport(app: FastifyInstance) {
  const sessions = new Map<string, Session>()

  function create(key: string, config: SessionConfig) {
    const now = performance.now()
    for (const [id, existing] of sessions) {
      if (!existing.link.busy && now - existing.touched > 15 * 60_000) {
        existing.link.close()
        sessions.delete(id)
      }
    }
    if (sessions.size >= 64) throw new TransportError(429, 'Run capacity reached')
    const overrides = Object.fromEntries(Object.entries(config.overrides ?? {}).filter(([, value]) => value !== undefined))
    const session: Session = { config, id: randomUUID(), touched: now, metrics: new Metrics(),
      link: new Link(config.profile, config.seed, overrides) }
    sessions.set(key, session)
    return session
  }

  function lookup(request: FastifyRequest) {
    const { key, runId } = scope(request)
    const found = sessions.get(key)
    if (found) {
      found.touched = performance.now()
      return found
    }
    if (runId !== 'default') throw new TransportError(404, 'Unknown run')
    return create(key, { runId, profile: 'CLEAN_FIBER', seed: 42026, mode: 'WEBPULSE_PREDICTIVE' })
  }

  app.addHook('onClose', async () => {
    for (const session of sessions.values()) session.link.close()
    sessions.clear()
  })
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id)
    reply.header('Server-Timing', 'chaos;dur=0')
    reply.header('Timing-Allow-Origin', '*')
    const path = request.routeOptions.url
    if (path === sessionRoute || path === '/api/v1/chaos/ledger' || path === metricsRoute || path === '/api/metrics') return
    const session = lookup(request)
    const start = performance.now()
    const ctx: Context = { session, start, chaosMs: 0 }
    contexts.set(request, ctx)
    reply.header('X-WebPulse-Mode', session.config.mode)
    const logical = String(request.headers['x-action-id'] ?? request.url).slice(0, 1024)
    const attempt = String(request.headers['x-attempt'] ?? '1').slice(0, 16)
    let controller: AbortController
    try {
      controller = session.link.open(request.method + '/' + logical + '/' + attempt)
    } catch (error) {
      if (!(error instanceof TransportError) || error.statusCode !== 503) throw error
      session.metrics.interrupted++
      reply.hijack()
      reply.raw.destroy()
      return
    }
    ctx.controller = controller
    const sever = () => {
      if (!reply.raw.writableFinished && !reply.raw.destroyed) reply.raw.destroy()
    }
    controller.signal.addEventListener('abort', sever, { once: true })
    const closed = () => {
      request.raw.off('close', requestClosed)
      controller.signal.removeEventListener('abort', sever)
      controller.abort()
      if (!reply.raw.writableFinished) session.metrics.interrupted++
    }
    const requestClosed = () => { if (!request.raw.complete && request.raw.destroyed) sever() }
    request.raw.once('close', requestClosed)
    reply.raw.once('close', closed)
    try {
      await session.link.delay(session.link.settings().rttMs, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) throw error
      reply.hijack()
      return
    }
    ctx.chaosMs = performance.now() - start
  })

  app.addHook('preParsing', async (request, _reply, payload) => {
    const ctx = contexts.get(request)
    if (!ctx || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return payload
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        meter.receivedEncodedLength += chunk.length
        ctx.session.metrics.encodedInbound += chunk.length
        done(null, chunk)
      },
    }) as Transform & { receivedEncodedLength: number }
    meter.receivedEncodedLength = 0
    payload.once('error', (error: Error) => meter.destroy(error))
    return payload.pipe(meter)
  })

  app.addHook('onSend', async (request, reply, payload) => {
    const ctx = contexts.get(request)
    if (!ctx) return payload
    const before = performance.now()
    const mime = String(reply.getHeader('content-type') ?? '')
    const compressible = /^application\/(?:[^;]+\+)?json\b/.test(mime) || mime.startsWith('text/')
    const extra = String(reply.getHeader('server-timing') ?? '').split(',').filter(stage => stage && !stage.trim().startsWith('chaos;'))
    const timing = (encodeMs: number) => {
      reply.header('Server-Timing', [...extra, 'chaos;dur=' + ctx.chaosMs.toFixed(2),
        'handler;dur=' + Math.max(0, before - ctx.start - ctx.chaosMs).toFixed(2), 'encode;dur=' + encodeMs.toFixed(2),
        'run;desc="' + ctx.session.config.runId + '"'].join(', '))
    }
    timing(0)
    if (compressible || reply.statusCode === 304) {
      const previous = String(reply.getHeader('vary') ?? '').split(',').map(item => item.trim()).filter(Boolean)
      if (!previous.some(item => ['*', 'accept-encoding'].includes(item.toLowerCase()))) previous.push('Accept-Encoding')
      reply.header('Vary', previous.join(', '))
    }
    if (!ctx.controller || reply.statusCode === 304 || request.method === 'HEAD' || payload == null) return payload
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload
    const source = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
    const coding = chooseCoding(request.headers['accept-encoding'], compressible, source.length < 1024 || ctx.session.config.mode === 'BASELINE_REACTIVE')
    if (!coding) {
      reply.code(406).header('content-length', 0).removeHeader('etag')
      return null
    }
    const body = await encode(source, coding)
    if (coding !== 'identity') reply.header('Content-Encoding', coding)
    reply.header('Content-Length', body.length)
    timing(performance.now() - before)
    const { signal } = ctx.controller
    async function* slices() {
      let offset = 0
      while (offset < body.length) {
        const size = await ctx!.session.link.grant(body.length - offset, signal)
        signal.throwIfAborted()
        const end = offset + size
        ctx!.session.metrics.encodedOutbound += size
        ctx!.session.metrics.originalOutbound += Math.floor(source.length * end / body.length) - Math.floor(source.length * offset / body.length)
        yield body.subarray(offset, end)
        offset = end
      }
    }
    return Readable.from(slices(), { objectMode: false, highWaterMark: 1 })
  })
  app.addHook('onResponse', async (request, reply) => {
    const ctx = contexts.get(request)
    if (ctx && !reply.raw.destroyed || (ctx && reply.raw.writableFinished)) {
      ctx.session.metrics.finish(performance.now() - ctx.start, reply.statusCode)
    }
  })

  app.post(sessionRoute, async (request, reply) => {
    const parsed = sessionSchema.safeParse(request.body)
    if (!parsed.success) throw new TransportError(400, 'Invalid chaos session configuration')
    const config = parsed.data
    const { key, runId } = scope(request)
    if (config.runId !== runId) throw new TransportError(400, 'Session runId must match X-Run-Id')
    if (sessions.has(key)) throw new TransportError(409, 'Run already exists; choose a new runId')
    return reply.code(201).header('Cache-Control', 'no-store').send(describe(create(key, config)))
  })
  app.get(sessionRoute, async (request, reply) => reply.header('Cache-Control', 'no-store').send(describe(lookup(request))))
  for (const url of [metricsRoute, '/api/metrics']) {
    app.get(url, async (request, reply) => {
      const session = lookup(request)
      reply.header('Cache-Control', 'no-store').header('Vary', 'Accept')
      if (request.headers.accept?.includes('text/plain')) {
        return reply.type('text/plain; version=0.0.4; charset=utf-8').send(session.metrics.prometheus())
      }
      return reply.send({ session: describe(session), ...session.metrics.snapshot() })
    })
  }
}
