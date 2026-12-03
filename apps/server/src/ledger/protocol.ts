import { createHash } from 'node:crypto'
import { z } from 'zod'

export const identifier = z.string().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
export const operationKey = z.uuidv7()
export const severity = z.enum(['low', 'medium', 'high', 'critical'])
export const payload = z.strictObject({
  assetId: identifier.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(4096).optional(),
  severity: severity.optional(),
}).refine(value => Object.keys(value).length > 0, 'At least one incident field is required')
export const directIntent = z.strictObject({
  entityId: identifier,
  clientSeq: z.int().positive(),
  baseVersion: z.int().nonnegative(),
  payload,
})
export const intent = directIntent.extend({
  operationKey,
  op: z.enum(['create', 'update']),
})
export const batchBody = z.strictObject({ items: z.array(intent).min(1).max(50) })
export type Intent = z.infer<typeof intent>
export const incident = z.strictObject({
  entityId: identifier, assetId: identifier, title: z.string(), description: z.string(),
  severity, entityVersion: z.int().positive(),
})
export type Incident = z.infer<typeof incident>
export const receipt = z.strictObject({
  operationKey, entityId: identifier, entityVersion: z.int().positive(), serverSeq: z.int().positive(),
})
export type Receipt = z.infer<typeof receipt>
export const completed = z.strictObject({ fingerprint: z.string(), receipt })
export type Completed = z.infer<typeof completed>

export class LedgerError extends Error {
  constructor(readonly statusCode: number, readonly code: string,
    readonly detail: Record<string, unknown> = {}) {
    super(code)
  }
}

export interface Snapshot {
  snapshotVersion: number
  changedAssetIds: string[]
  incidentCounts: Record<string, number>
}

export interface BatchResult {
  receipts: Receipt[]
  snapshotVersion: number
  replays: number
}

export interface Ledger {
  commit(scope: string, items: Intent[]): Promise<BatchResult>
  read(scope: string, sinceVersion?: number): Promise<Snapshot>
  list(scope: string): Promise<Incident[]>
  close(): Promise<void>
}

export const limits = {
  history: 256, receipts: 8192, incidents: 2048, scopes: 64,
  receiptTtlMs: 86400000, leaseMs: 5000,
}

export function checkCursor(version: number, since: number | undefined) {
  if (since === undefined) return
  if (!Number.isSafeInteger(since) || since < 0 || since > version) {
    throw new LedgerError(400, 'INVALID_CURSOR', { snapshotVersion: version })
  }
  if (since < version - limits.history) {
    throw new LedgerError(410, 'CURSOR_EXPIRED', { snapshotVersion: version })
  }
}

interface StateView {
  version: number
  incidents: Map<string, Incident>
  completed: Map<string, Completed>
  incidentCount: number
  receiptCount: number
}

interface Change {
  record: Incident
  completed: Completed
  newIncident: boolean
}

export interface Plan {
  changes: Change[]
  result: BatchResult
}

function intentFingerprint(item: Intent) {
  const { assetId, title, description, severity: level } = item.payload
  return createHash('sha256').update(JSON.stringify([
    item.op, item.entityId, item.baseVersion, item.clientSeq, assetId, title, description, level,
  ])).digest('hex')
}

export function plan(view: StateView, items: Intent[], assetExists: (id: string) => boolean): Plan {
  const changes: Change[] = []
  const receipts: Receipt[] = []
  const staged = new Map<string, Incident>()
  const completions = new Map<string, Completed>()
  const sequences = new Map<string, number>()
  let created = 0
  for (const item of items) {
    const fingerprint = intentFingerprint(item)
    const previous = completions.get(item.operationKey) ?? view.completed.get(item.operationKey)
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new LedgerError(409, 'IDEMPOTENCY_KEY_REUSED', { operationKey: item.operationKey })
      }
      receipts.push(previous.receipt)
      continue
    }
    if (item.clientSeq <= (sequences.get(item.entityId) ?? 0)) {
      throw new LedgerError(400, 'INVALID_CAUSAL_ORDER', { operationKey: item.operationKey })
    }
    sequences.set(item.entityId, item.clientSeq)
    const old = staged.get(item.entityId) ?? view.incidents.get(item.entityId)
    const version = old?.entityVersion ?? 0
    if (item.baseVersion !== version || (item.op === 'create') === Boolean(old)) {
      throw new LedgerError(409, 'VERSION_CONFLICT', {
        operationKey: item.operationKey, entityId: item.entityId,
        currentVersion: version, snapshot: old ?? null,
      })
    }
    const assetId = item.payload.assetId ?? old?.assetId
    const title = item.payload.title ?? old?.title
    if (!assetId || !title || !assetExists(assetId) || (old && assetId !== old.assetId)) {
      throw new LedgerError(400, 'INVALID_INCIDENT', { operationKey: item.operationKey })
    }
    const record: Incident = {
      entityId: item.entityId, assetId, title, entityVersion: version + 1,
      severity: item.payload.severity ?? old?.severity ?? 'medium',
      description: item.payload.description ?? old?.description ?? '',
    }
    const saved: Receipt = {
      operationKey: item.operationKey, entityId: item.entityId,
      entityVersion: record.entityVersion, serverSeq: view.version + changes.length + 1,
    }
    const entry = { fingerprint, receipt: saved }
    changes.push({ record, completed: entry, newIncident: !old })
    if (!old) created++
    staged.set(item.entityId, record)
    completions.set(item.operationKey, entry)
    receipts.push(saved)
  }
  if (view.incidentCount + created > limits.incidents || view.receiptCount + changes.length > limits.receipts) {
    throw new LedgerError(503, 'LEDGER_CAPACITY')
  }
  return { changes, result: { receipts, snapshotVersion: view.version + changes.length, replays: items.length - changes.length } }
}
