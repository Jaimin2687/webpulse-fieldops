import {z} from 'zod'
import {buildServer} from './app.js'

const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.node)
const floors = new Map([[22, [23, 4]], [24, [22, 1]], [26, [12, 1]]])
const floor = floors.get(Number(match?.[1]))
const minor = Number(match?.[2])
const patch = Number(match?.[3])
if (!floor || minor < floor[0]! || (minor === floor[0] && patch < floor[1]!)) {
  throw new Error('Node.js ' + process.versions.node + ' fails the WebPulse CVE-2026-111497 runtime gate.')
}
const config = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  REDIS_URL: z.url({protocol: /^rediss?$/}).optional(),
}).parse(process.env)
const app = await buildServer({logger: true, ...(config.REDIS_URL ? {redisUrl: config.REDIS_URL} : {})})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close().catch(error => { app.log.error(error); process.exitCode = 1 }) })
}
await app.listen({port: config.PORT, host: config.HOST})
