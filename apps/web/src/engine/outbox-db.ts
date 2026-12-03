import { AssetSchema, SeveritySchema } from '@webpulse/pulse-core'
import { z } from 'zod'

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/)
const inputSchema = z.strictObject({
  entityId: identifier, baseVersion: z.int().nonnegative(),
  op: z.enum(['create', 'update']),
  payload: z.strictObject({
    assetId: identifier.optional(), title: z.string().trim().min(1).max(160).optional(),
    description: z.string().max(4096).optional(), severity: SeveritySchema.optional(),
  }).refine(payload => Object.keys(payload).length > 0),
})
const intentSchema = inputSchema.extend({ operationKey: z.uuidv7(), clientSeq: z.int().positive() })
const entrySchema = intentSchema.extend({ status: z.enum(['pending', 'conflict']), currentVersion: z.int().nonnegative().optional() })
const snapshotSchema = z.strictObject({ snapshotVersion: z.int().nonnegative(), assets: z.array(AssetSchema).max(10_000) })
const stateSchema = z.strictObject({
  nextSeq: z.int().positive(),
  entries: z.array(entrySchema).max(1000),
  lease: z.object({ owner: z.string(), expiresAt: z.number() }).nullable(),
  snapshot: snapshotSchema.nullable(),
})

export type IntentInput = z.infer<typeof inputSchema>
export type ClientIntent = z.infer<typeof intentSchema>
export type OutboxEntry = z.infer<typeof entrySchema>
export type LocalSnapshot = z.infer<typeof snapshotSchema>
type State = z.infer<typeof stateSchema>

function empty(): State {
  return { nextSeq: 1, entries: [], lease: null, snapshot: null }
}

function makeUuidV7() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let timestamp = BigInt(Date.now())
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(timestamp & 255n)
    timestamp >>= 8n
  }
  bytes[6] = (bytes[6]! & 15) | 112
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('webpulse-fieldops', 1)
    request.onupgradeneeded = () => { request.result.createObjectStore('scope') }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Close older FieldOps tabs to open offline storage'))
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
  })
}

export class Outbox {
  readonly #database: Promise<IDBDatabase>
  constructor(readonly scope: string) {
    this.#database = openDatabase()
  }

  async #access<T>(mode: IDBTransactionMode, process: (state: State) => T): Promise<T> {
    const db = await this.#database
    return new Promise((resolve, reject) => {
      let transaction: IDBTransaction
      try {
        transaction = db.transaction('scope', mode, mode === 'readwrite' ? { durability: 'strict' } : undefined)
      } catch (error) {
        if (!(error instanceof TypeError)) throw error
        transaction = db.transaction('scope', mode)
      }
      const store = transaction.objectStore('scope')
      const request = store.get(this.scope)
      let value: T
      let failure: unknown
      request.onsuccess = () => {
        try {
          const state = request.result === undefined ? empty() : stateSchema.parse(request.result)
          value = process(state)
          if (mode === 'readwrite') store.put(state, this.scope)
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
      transaction.oncomplete = () => resolve(value)
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Offline storage transaction aborted'))
    })
  }

  save(value: IntentInput): Promise<OutboxEntry> {
    const input = inputSchema.parse(value)
    return this.#access('readwrite', state => {
      const entry: OutboxEntry = { ...input, operationKey: makeUuidV7(), clientSeq: state.nextSeq, status: 'pending' }
      state.entries.push(entry)
      if (state.entries.length > 1000 || new Blob([JSON.stringify(state.entries)]).size > 5 * 1024 * 1024) {
        throw new Error('Offline storage is full. Sync pending reports before saving another.')
      }
      state.nextSeq++
      return entry
    })
  }

  list(): Promise<OutboxEntry[]> {
    return this.#access('readonly', state => state.entries)
  }

  acknowledge(keys: readonly string[], owner?: string): Promise<void> {
    return this.#access('readwrite', state => {
      this.#assertLease(state, owner)
      const applied = new Set(keys)
      state.entries = state.entries.filter(entry => !applied.has(entry.operationKey))
    })
  }

  conflict(key: string, owner?: string, currentVersion?: number): Promise<void> {
    return this.#access('readwrite', state => {
      this.#assertLease(state, owner)
      const entry = state.entries.find(item => item.operationKey === key)
      if (entry) {
        entry.status = 'conflict'
        if (currentVersion !== undefined) entry.currentVersion = currentVersion
      }
    })
  }

  resolve(key: string, baseVersion: number | null): Promise<void> {
    return this.#access('readwrite', state => {
      const entry = state.entries.find(item => item.operationKey === key)
      if (!entry || entry.status !== 'conflict') return
      if (baseVersion === null) {
        state.entries = state.entries.filter(item => item !== entry)
      } else {
        entry.baseVersion = z.int().nonnegative().parse(baseVersion)
        entry.op = baseVersion === 0 ? 'create' : 'update'
        entry.operationKey = makeUuidV7()
        entry.status = 'pending'
        delete entry.currentVersion
      }
    })
  }

  #assertLease(state: State, owner: string | undefined) {
    if (owner !== undefined && (state.lease?.owner !== owner || state.lease.expiresAt <= Date.now())) {
      throw new Error('Another FieldOps connection now owns replay')
    }
  }

  lease(owner: string): Promise<boolean> {
    return this.#access('readwrite', state => {
      const now = Date.now()
      if (state.lease && state.lease.owner !== owner && state.lease.expiresAt > now) return false
      state.lease = { owner, expiresAt: now + 30_000 }
      return true
    })
  }

  release(owner: string): Promise<void> {
    return this.#access('readwrite', state => {
      if (state.lease?.owner === owner) state.lease = null
    })
  }

  getSnapshot(): Promise<LocalSnapshot | null> {
    return this.#access('readonly', state => state.snapshot)
  }

  putSnapshot(value: LocalSnapshot): Promise<void> {
    const snapshot = snapshotSchema.parse(value)
    return this.#access('readwrite', state => {
      if (!state.snapshot || snapshot.snapshotVersion >= state.snapshot.snapshotVersion) {
        state.snapshot = snapshot
      }
    })
  }

  async close(): Promise<void> {
    const db = await this.#database
    db.close()
  }
}
