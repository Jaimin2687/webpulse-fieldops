import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import Fastify from 'fastify'
import type {FastifyReply, FastifyRequest} from 'fastify'
import {z} from 'zod'
import {sample} from '@webpulse/chaos-engine'
import {AssetQuerySchema, AssetSchema, canonicalJson, computeAssets} from '@webpulse/pulse-core'
import type {Asset} from '@webpulse/pulse-core'
import {ledgerScope, mountLedger, LedgerError} from './ledger/index.js'
import {mountTransport} from './transport/index.js'

const regions = ['Coastal', 'Central', 'North', 'West', 'Highlands'] as const
const assets = Array.from({length: 250}, (_, index): Asset => {
  const type = index < 100 ? 'transformer' : index < 190 ? 'substation' : 'turbine'
  const id = 'asset-' + String(index + 1).padStart(3, '0')
  const draw = (field: string, ceiling: number) => Math.floor(sample(42026, id + '/' + field) * ceiling)
  const anomalyScore = draw('anomaly', 1001)
  const region = regions[index % regions.length]!
  return AssetSchema.parse({
    id, name: region + ' ' + type + ' ' + (index + 1), type, region, anomalyScore,
    severity: anomalyScore < 250 ? 'low' : anomalyScore < 500 ? 'medium' : anomalyScore < 750 ? 'high' : 'critical',
    latitudeE6: 18_000_000 + draw('lat', 12_000_000),
    longitudeE6: 70_000_000 + draw('lon', 15_000_000),
    operatingMinutes: 150_000 + draw('minutes', 300_000), failureCount: draw('failures', 12),
    maintenanceHistory: ['Scheduled visual inspection', 'Preventive maintenance cycle ' + (1 + draw('visit', 8))],
  })
})
const assetById = new Map(assets.map(asset => [asset.id, asset]))
const unsignedQuery = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative())
const assetQuery = z.strictObject({
  region: AssetQuerySchema.shape.region, severity: AssetQuerySchema.shape.severity,
  minAnomalyScore: unsignedQuery.pipe(z.int().max(1000)).optional(),
  sinceVersion: unsignedQuery.optional(), compute: z.literal('server').optional(),
}).refine(query => query.compute ? query.sinceVersion === undefined
  : query.region === undefined && query.severity === undefined && query.minAnomalyScore === undefined)
const tiers = ['raw', 'balanced', 'micro'] as const
const mediaInfo = {
  raw: {file: 'raw.jpg', mime: 'image/jpeg', width: 2400, height: 1800},
  balanced: {file: 'balanced.webp', mime: 'image/webp', width: 1280, height: 960},
  micro: {file: 'micro.webp', mime: 'image/webp', width: 360, height: 270},
}
const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex')

function conditional(request: FastifyRequest, reply: FastifyReply, tag: string) {
  reply.header('ETag', tag)
  const asked = request.headers['if-none-match']?.split(',').map(item => item.trim().replace(/^W\//, ''))
  return asked?.some(item => item === '*' || item === tag.replace(/^W\//, '')) ?? false
}

export async function buildServer(options: {redisUrl?: string; logger?: boolean} = {}) {
  const media = await Promise.all(tiers.map(async tier => {
    const metadata = mediaInfo[tier]
    const body = await readFile(new URL('../media/' + metadata.file, import.meta.url))
    return [tier, {...metadata, body, sha256: digest(body)}] as const
  }))
  const mediaByTier = new Map(media)
  const app = Fastify({logger: options.logger ?? false, bodyLimit: 1024 * 1024})
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({error: 'INVALID_REQUEST', issues: error.issues})
    if (error instanceof LedgerError) return reply.code(error.statusCode).send({error: error.code, ...error.detail})
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 500
    if (status >= 500) app.log.error({err: error}, 'Request failed')
    return reply.code(status).send({error: status >= 500 || !(error instanceof Error) ? 'SERVICE_UNAVAILABLE' : error.message})
  })
  app.get('/healthz', (_request, reply) => reply.header('Cache-Control', 'no-store').send({status: 'ok'}))
  mountTransport(app)

  app.get('/api/v1/pulse/probe', (request, reply) => {
    const {seq} = z.strictObject({seq: unsignedQuery}).parse(request.query)
    return reply.header('Cache-Control', 'no-store').header('X-Probe-Seq', seq)
      .type('application/octet-stream').send(Buffer.alloc(64, 0x50))
  })

  app.get('/api/v1/assets', async (request, reply) => {
    const {compute, sinceVersion, ...query} = assetQuery.parse(request.query)
    const start = performance.now()
    const snapshot = await ledger.read(ledgerScope(request), sinceVersion)
    const {snapshotVersion, changedAssetIds, incidentCounts} = snapshot
    const overlay = (asset: Asset) => ({...asset, incidentCount: incidentCounts[asset.id] ?? 0})
    const result = compute ? computeAssets(assets, query, snapshotVersion) : undefined
    const body = result ? {...result, digest: digest(canonicalJson(result))}
      : sinceVersion === undefined ? {snapshotVersion, assets: assets.map(overlay)}
      : {fromVersion: sinceVersion, toVersion: snapshotVersion, upserts: changedAssetIds
        .map(id => assetById.get(id)).filter(asset => asset !== undefined).map(overlay), deletedIds: []}
    reply.header('Cache-Control', 'public, max-age=0, must-revalidate')
      .header('Vary', 'X-Operator-Id, X-Run-Id, Accept-Encoding')
      .header('Server-Timing', 'query;dur=' + (performance.now() - start).toFixed(2))
    if (conditional(request, reply, 'W/"' + digest(JSON.stringify(body)) + '"')) return reply.code(304).send()
    return reply.send(body)
  })

  app.get('/api/media/:assetId', (request, reply) => {
    const {assetId} = z.object({assetId: AssetSchema.shape.id}).parse(request.params)
    if (!assetById.has(assetId)) return reply.code(404).send({error: 'ASSET_NOT_FOUND'})
    const {tier, v} = z.strictObject({tier: z.enum(tiers), v: z.string().optional()}).parse(request.query)
    const representation = mediaByTier.get(tier)!
    if (v !== undefined && v !== representation.sha256) return reply.code(404).send({error: 'MEDIA_VERSION_NOT_FOUND'})
    reply.header('Cache-Control', v ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate')
      .header('X-Image-Width', representation.width).header('X-Image-Height', representation.height)
    if (conditional(request, reply, '"' + representation.sha256 + '"')) return reply.code(304).send()
    return reply.type(representation.mime).send(representation.body)
  })
  const ledger = await mountLedger(app, {...options, assetExists: id => assetById.has(id)})
  return app
}
