import { createHash, randomUUID } from 'node:crypto'
import { createClient } from 'redis'
import { z } from 'zod'
import { checkCursor, completed, incident, LedgerError, limits, plan } from './protocol.js'
import type { Intent, Ledger } from './protocol.js'

type Client = ReturnType<typeof createClient>
const prefix = 'webpulse:{fieldops-ledger-v1}'
const release = "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0"

// One script publishes all materialized records and receipts after JS stages and validates the
// batch under its lease. Every touched key uses the same cluster slot, including the scope cap.
const commit = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
if redis.call('SISMEMBER', KEYS[7], ARGV[5]) == 0 and redis.call('SCARD', KEYS[7]) >= tonumber(ARGV[6]) then return -2 end
local changes = cjson.decode(ARGV[2])
local clock = redis.call('TIME')
local expiry = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000) + tonumber(ARGV[3])
for i, row in ipairs(changes) do
  redis.call('HSET',KEYS[2],row.id,row.record)
  redis.call('SET',KEYS[7+i],row.completed,'PX',ARGV[3])
  redis.call('ZADD',KEYS[3],expiry,row.key)
  redis.call('RPUSH',KEYS[4],row.asset)
  if row.created then redis.call('HINCRBY',KEYS[5],row.asset,1) end
  redis.call('SET',KEYS[6],row.seq)
end
redis.call('LTRIM',KEYS[4],-tonumber(ARGV[4]),-1)
redis.call('SADD',KEYS[7],ARGV[5])
redis.call('DEL',KEYS[1])
return 1
`

const receiptCount = `
local clock = redis.call('TIME')
local now = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now)
return redis.call('ZCARD',KEYS[1])
`
const readSnapshot = `
return {redis.call('GET',KEYS[1]) or '0',redis.call('LRANGE',KEYS[2],0,-1),redis.call('HGETALL',KEYS[3])}
`
const snapshotFields = z.tuple([z.coerce.number().int().nonnegative(), z.array(z.string()), z.array(z.string())])

export class RedisLedger implements Ledger {
  private constructor(private readonly client: Client, private readonly assetExists: (id: string) => boolean) {}

  static async connect(url: string, assetExists: (id: string) => boolean, onError: (error: Error) => void) {
    const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 3000, reconnectStrategy: false } })
    client.on('error', onError)
    await client.connect()
    return new RedisLedger(client, assetExists)
  }

  private keys(scope: string) {
    const root = prefix + ':' + createHash('sha256').update(scope).digest('hex')
    return {
      root, lock: root + ':lease', records: root + ':records', expires: root + ':expires',
      history: root + ':changes', counts: root + ':counts', version: root + ':version',
      registry: prefix + ':scopes', receipt: (key: string) => root + ':receipt:' + key,
    }
  }

  async commit(scope: string, items: Intent[]) {
    const keys = this.keys(scope)
    const owner = randomUUID()
    if (!await this.client.set(keys.lock, owner, { NX: true, PX: limits.leaseMs })) {
      throw new LedgerError(503, 'LEDGER_BUSY')
    }
    try {
      const ids = [...new Set(items.map(item => item.entityId))]
      const operationKeys = [...new Set(items.map(item => item.operationKey))]
      const [records, completions, count, validReceipts, highWater] = await Promise.all([
        this.client.hmGet(keys.records, ids),
        this.client.mGet(operationKeys.map(keys.receipt)),
        this.client.hLen(keys.records),
        this.client.eval(receiptCount, { keys: [keys.expires] }),
        this.client.get(keys.version),
      ])
      const view: Parameters<typeof plan>[0] = {
        incidents: new Map(), completed: new Map(), incidentCount: count,
        receiptCount: Number(validReceipts), version: Number(highWater ?? 0),
      }
      for (const raw of records) {
        if (raw) {
          const entry = incident.parse(JSON.parse(raw))
          view.incidents.set(entry.entityId, entry)
        }
      }
      for (const raw of completions) {
        if (raw) {
          const entry = completed.parse(JSON.parse(raw))
          view.completed.set(entry.receipt.operationKey, entry)
        }
      }
      const { changes, result } = plan(view, items, this.assetExists)
      if (changes.length > 0) {
        const rows = changes.map(({ record, completed: entry, newIncident }) => ({
          id: record.entityId, record: JSON.stringify(record), asset: record.assetId,
          completed: JSON.stringify(entry), key: entry.receipt.operationKey,
          seq: entry.receipt.serverSeq, created: newIncident,
        }))
        const code = await this.client.eval(commit, {
          keys: [keys.lock, keys.records, keys.expires, keys.history, keys.counts,
            keys.version, keys.registry, ...rows.map(row => keys.receipt(row.key))],
          arguments: [owner, JSON.stringify(rows), String(limits.receiptTtlMs),
            String(limits.history), keys.root, String(limits.scopes)],
        })
        if (code === -1) throw new LedgerError(503, 'LEDGER_BUSY')
        if (code === -2) throw new LedgerError(503, 'LEDGER_CAPACITY')
      }
      return result
    } finally {
      await this.client.eval(release, { keys: [keys.lock], arguments: [owner] })
    }
  }

  async read(scope: string, sinceVersion?: number) {
    const keys = this.keys(scope)
    const [version, history, counts] = snapshotFields.parse(await this.client.eval(readSnapshot, {
      keys: [keys.version, keys.history, keys.counts],
    }))
    checkCursor(version, sinceVersion)
    const changed = sinceVersion === undefined ? [] : history.slice(history.length - (version - sinceVersion))
    const incidentCounts: Record<string, number> = Object.create(null)
    for (let i = 0; i < counts.length; i += 2) incidentCounts[counts[i]!] = Number(counts[i + 1])
    return { snapshotVersion: version, changedAssetIds: [...new Set(changed)], incidentCounts }
  }

  async list(scope: string) {
    return (await this.client.hVals(this.keys(scope).records)).map(row => incident.parse(JSON.parse(row)))
  }

  async close() { if (this.client.isOpen) await this.client.close() }
}
