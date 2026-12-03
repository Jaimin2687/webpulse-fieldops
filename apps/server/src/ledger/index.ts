import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { recordReplay } from '../transport/index.js'
import { batchBody, directIntent, identifier, intent, LedgerError, operationKey } from './protocol.js'
import type { Intent, Ledger } from './protocol.js'
import { MemoryLedger } from './memory.js'
import { RedisLedger } from './redis.js'

export { LedgerError } from './protocol.js'
export type { Ledger, Snapshot, Incident } from './protocol.js'

const gunzipAsync = promisify(gunzip)
const wireLimit = 1024 * 1024
const inflatedLimit = 5 * wireLimit

export function ledgerScope(request: FastifyRequest) {
  const operator = identifier.safeParse(request.headers['x-operator-id'] ?? 'Operator-01')
  const run = identifier.safeParse(request.headers['x-run-id'] ?? 'default')
  if (!operator.success || !run.success) throw new LedgerError(400, 'INVALID_SCOPE')
  return operator.data + ':' + run.data
}

export async function mountLedger(app: FastifyInstance, options: {
  redisUrl?: string
  assetExists?: (id: string) => boolean
} = {}): Promise<Ledger> {
  const assetExists = options.assetExists ?? (() => true)
  const ledger: Ledger = options.redisUrl
    ? await RedisLedger.connect(options.redisUrl, assetExists, error => app.log.error({ err: error }, 'Redis ledger error'))
    : new MemoryLedger(assetExists)
  app.addHook('onClose', () => ledger.close())

  await app.register(async routes => {
    routes.removeContentTypeParser('application/json')
    routes.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: wireLimit },
      async (req: FastifyRequest, bytes: Buffer) => {
        const encoding = String(req.headers['content-encoding'] ?? 'identity').toLowerCase()
        let json = bytes
        if (encoding === 'gzip' && req.routeOptions.url === '/api/v1/sync/batch') {
          try {
            json = await gunzipAsync(bytes, { maxOutputLength: inflatedLimit })
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') {
              throw new LedgerError(413, 'INFLATED_BODY_LIMIT')
            }
            throw new LedgerError(400, 'INVALID_GZIP')
          }
        } else if (encoding !== 'identity') {
          throw new LedgerError(415, 'UNSUPPORTED_ENCODING')
        }
        try { return JSON.parse(json.toString('utf8')) as unknown }
        catch { throw new LedgerError(400, 'INVALID_JSON') }
      })
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof LedgerError) {
        if (error.statusCode === 503) reply.header('Retry-After', '1')
        return reply.code(error.statusCode).send({ error: error.code, ...error.detail })
      }
      if (error instanceof z.ZodError) return reply.code(400).send({ error: 'INVALID_INTENT', issues: error.issues })
      throw error
    })
    async function commit(request: FastifyRequest, items: Intent[]) {
      const result = await ledger.commit(ledgerScope(request), items)
      if (result.replays > 0) recordReplay(request, result.replays)
      return result
    }
    routes.post('/api/v1/sync/batch', async request => commit(request, batchBody.parse(request.body).items))
    for (const [method, url, op] of [
      ['POST', '/api/v1/incidents', 'create'], ['PATCH', '/api/v1/incidents/:id', 'update'],
    ] as const) {
      routes.route({
        method, url,
        async handler(request) {
          const body = directIntent.parse(request.body)
          if (op === 'update' && z.object({ id: identifier }).parse(request.params).id !== body.entityId) {
            throw new LedgerError(400, 'ENTITY_ID_MISMATCH')
          }
          const key = operationKey.parse(request.headers['x-idempotency-key'])
          const result = await commit(request, [intent.parse({ ...body, operationKey: key, op })])
          return result.receipts[0]
        },
      })
    }
    routes.get('/api/v1/chaos/ledger', async (request, reply) => reply.header('Cache-Control', 'no-store').send({ incidents: await ledger.list(ledgerScope(request)) }))
    routes.get('/api/v1/incidents', async request => ({ incidents: await ledger.list(ledgerScope(request)) }))
  })
  return ledger
}
